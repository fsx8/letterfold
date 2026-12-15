#!/usr/bin/env node
/**
 * letterfold — unofficial Thunderbird web client, Phase 1 sidecar.
 *
 * Runs inside the thunderbird container's network namespace
 * (`network_mode: "service:thunderbird"`), where it can reach the commonpost
 * add-on's loopback-only JSON-RPC server (POST /, ports 8780 with failover
 * 8781–8789) and is itself reachable from the dockflare tunnel as
 * `http://thunderbird:8942`.
 *
 * Responsibilities (Phase 1 + Phase 4 + Round-2 perf):
 *   - GET  /health         — liveness + commonpost reachability probe
 *   - POST /api/tools/call — JSON-RPC `tools/call` proxy (Bearer + bridge header added here);
 *                            cacheable read tools answered from an in-memory TTL cache
 *                            with stale-while-revalidate (see cache.js); W1 write tools
 *                            (updateMessage, createFolder, applyFilters) pass through and
 *                            flush the mail-derived cache keys on success
 *   - POST /api/tools/list — JSON-RPC `tools/list` passthrough
 *   - GET  /api/bootstrap  — accounts + folders + recent first page + global unread in one
 *                            call, assembled from the cache; prewarmed on mail change + every 5 min
 *   - GET  /api/cache      — cache stats (tool names + ages, no payloads)
 *   - GET  /events         — SSE: heartbeat every 15 s, `mail` events on unread-count change
 *   - GET  /push/public-key · POST /push/subscribe|unsubscribe|test — VAPID web-push
 *   - GET  /*              — static files from public/ (index.html fallback for the SPA)
 *
 * SECURITY MODEL: no application-level auth by design — Cloudflare Access
 * (group `sf`) is the authentication gate, exactly like the thunderbird and
 * chromium selkies GUIs. The COMMONPOST token never leaves this process: it
 * is attached server-side to every upstream call and is never exposed to
 * the browser, neither via headers nor responses. The sidecar itself is not
 * published on the host; it is reachable only from the tunnel and from the
 * compose_default network.
 *
 * Upstream protocol facts (verified against commonpost v0.26.1 source):
 *   - Single endpoint `POST /`, JSON-RPC 2.0, `Authorization: Bearer <token>`
 *     on every request (missing/wrong => HTTP 403, body error code -32600).
 *   - The server is stateless: `initialize` is answered per request and
 *     `tools/call` does not require a prior initialize (it is MCP-client
 *     convention). We still initialize on every health probe so /health can
 *     report the real serverInfo.
 *   - `X-Commonpost-Bridge: "<X.Y.Z>; packaging=<mcpb|file>[; profile=<n>][; ro=<n>]"`:
 *     self-declared client version the add-on compares against its bridge
 *     thresholds (CURRENT 0.28.0).
 *     Sending the current bridge version suppresses the "update the bridge"
 *     notice the add-on would otherwise append as a trailing content item.
 *   - `tools/call` results are `{content:[{type:"text",text}, ...], isError?}`
 *     where content[0].text is the JSON-stringified payload. Extra trailing
 *     text items (bridge notices) are ignored by the parser. All other MCP
 *     results (tools/list, initialize) are plain objects, no content wrapper.
 */
import { createReadStream, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import * as push from './push.js';
import {
  cacheSnapshot,
  cachedCallMeta,
  flushAfterWrite,
  flushTool,
  flushWhere,
  WRITE_TOOLS,
} from './cache.js';
import { recentQueryArgs } from './recent-query.js';
import { messageDeepLink } from './folder-token.js';
import { bridgeStatus } from './bridge-status.js';
import { buildEnrichedPayload, deltaSearchArgs } from './push-payload.js';
import {
  coalesceBroadcast,
  helloPayload,
  helloStateChanged,
  journalProbeCall,
  journalWaitCall,
  parseJournalProbe,
  parseSinceAnswer,
  parseWaitAnswer,
  pollIntervalFor,
  scopeOverlaps,
  scopesFromChanges,
} from './journal.js';

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LISTEN_PORT = Number(process.env.PORT ?? 8942);
const LISTEN_HOST = process.env.HOST ?? '0.0.0.0';
const TOKEN = process.env.COMMONPOST_MCP_TOKEN ?? '';

/** Loopback ports the commonpost add-on may listen on (8780 stable, rest failover). */
const COMMONPOST_PORTS = parsePortRange(process.env.COMMONPOST_PORTS ?? '8780-8789');

/** Must mirror the current mcp-bridge.cjs release so the add-on stays silent (see file docblock). */
const BRIDGE_HEADER = process.env.LETTERFOLD_BRIDGE_HEADER ?? '0.28.0; packaging=file; ro=0';

/** MCP protocol version offered in initialize; commonpost v0.26.1 supports 2024-10-07…2025-11-25. */
const MCP_PROTOCOL_VERSION = process.env.LETTERFOLD_MCP_PROTOCOL ?? '2025-06-18';

const SSE_HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS ?? 15000);
const SSE_POLL_MS = Number(process.env.SSE_POLL_MS ?? 60000);
const HEALTH_CACHE_MS = Number(process.env.HEALTH_CACHE_MS ?? 5000);
const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS ?? 20000);
const BODY_LIMIT = Number(process.env.BODY_LIMIT ?? 8 * 1024 * 1024);

/** Sidecar package version (WP 4.7: /api/health surfaces it next to the
 *  SPA version in Settings About). Empty when package.json is unreadable —
 *  the SPA hides the line rather than guessing. */
const SIDECAR_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
})();

/** Deployed image tag (Dockerfile ARG → ENV). Empty outside an image build
 *  or when the build passes none — cosmetic only, never anything private. */
const IMAGE_TAG = process.env.LETTERFOLD_IMAGE_TAG ?? '';

/**
 * Cheap unread probe used by the SSE poller. `query: ""` matches all messages,
 * countOnly keeps the answer to a single integer. Override with
 * LETTERFOLD_POLL_ARGS (JSON), e.g. to scope to one folderPath.
 * @type {{name: string, arguments: Record<string, unknown>}}
 */
const POLL_CALL = /** @type {{name: string, arguments: Record<string, unknown>}} */ ({
  name: 'searchMessages',
  arguments: {
    query: '',
    unreadOnly: true,
    countOnly: true,
    maxResults: 1,
  },
});

const pollCallOverride = process.env.LETTERFOLD_POLL_CALL;
if (pollCallOverride) {
  try {
    Object.assign(POLL_CALL, JSON.parse(pollCallOverride));
  } catch (err) {
    console.error(`[letterfold] LETTERFOLD_POLL_CALL is not valid JSON: ${err?.message ?? err}`);
    process.exit(1);
  }
}

/** Prewarm interval for the /api/bootstrap cache keys (Round-2 perf). */
const PREWARM_MS = Number(process.env.LETTERFOLD_PREWARM_MS ?? 300000);

/* WP 4.1: change-journal cadence knobs. The journal is fallback-first:
 * absent → today's 60 s poll, live → the poll demotes to a 5 min
 * reconciliation tick while the bounded listener loop feeds SSE. */
const JOURNAL_RECHECK_MS = Number(process.env.LETTERFOLD_JOURNAL_RECHECK_MS ?? 600_000);
const JOURNAL_MIN_BROADCAST_MS = Number(process.env.LETTERFOLD_JOURNAL_MIN_BROADCAST_MS ?? 3_000);
const JOURNAL_RECONCILE_MS = Number(process.env.LETTERFOLD_JOURNAL_RECONCILE_MS ?? 300_000);
/** Consecutive listener failures before the loop demotes itself to poll mode. */
const JOURNAL_MAX_FAILURES = Number(process.env.LETTERFOLD_JOURNAL_MAX_FAILURES ?? 3);

// Static root: default is the app's own public/ snapshot; deployments can
// point it at the live bind-mount (LETTERFOLD_PUBLIC_DIR=/app/public) so SPA
// builds go live without recreating the container.
const PUBLIC_DIR = process.env.LETTERFOLD_PUBLIC_DIR
  ? path.resolve(process.env.LETTERFOLD_PUBLIC_DIR)
  : path.join(APP_ROOT, 'public');

if (!TOKEN) {
  console.error('[letterfold] COMMONPOST_MCP_TOKEN is empty — refusing to start (fail-closed)');
  process.exit(1);
}

/** @param {string} spec "8780-8789" -> [8780..8789] */
function parsePortRange(spec) {
  const m = /^(\d+)-(\d+)$/.exec(spec.trim());
  if (!m) return [Number(spec)];
  const [lo, hi] = [Number(m[1]), Number(m[2])];
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

/* ------------------------------------------------------------------ */
/* commonpost JSON-RPC client (loopback, with port failover)           */
/* ------------------------------------------------------------------ */

let rpcSeq = 0;
/** Port that answered last; tried first. @type {number|null} */
let preferredPort = null;
/** serverInfo from the last successful initialize. @type {Record<string, unknown>|null} */
let serverInfo = null;

/**
 * One JSON-RPC POST against one candidate port.
 * @param {number} port
 * @param {string} method
 * @param {Record<string, unknown>|undefined} params
 * @returns {Promise<{status: number, body: any}>}
 */
async function rpcOnce(port, method, params, timeoutMs = RPC_TIMEOUT_MS) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: ++rpcSeq, method, params });
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      'x-commonpost-bridge': BRIDGE_HEADER,
    },
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

/**
 * JSON-RPC with failover across COMMONPOST_PORTS. Network errors (addon
 * restarted on another port) and 403s (stale server on the preferred port)
 * walk the whole list; a JSON-RPC *protocol* error (unknown tool, bad args)
 * is a valid answer from a working server and is returned as-is.
 * @param {string} method
 * @param {Record<string, unknown>|undefined} params
 * @returns {Promise<
 *   | {ok: true, result: any, port: number}
 *   | {ok: false, kind: 'down'|'forbidden'|'rpc', error: any, port?: number}>}
 */
async function rpc(method, params, timeoutMs = RPC_TIMEOUT_MS) {
  const order =
    preferredPort !== null && COMMONPOST_PORTS.includes(preferredPort)
      ? [preferredPort, ...COMMONPOST_PORTS.filter((p) => p !== preferredPort)]
      : [...COMMONPOST_PORTS];

  /** @type {{kind:'down'|'forbidden', error:any}|null} */
  let lastFailure = null;

  for (const port of order) {
    let res;
    try {
      res = await rpcOnce(port, method, params, timeoutMs);
    } catch {
      lastFailure = { kind: 'down', error: `no JSON-RPC server on 127.0.0.1:${port}` };
      continue; // ECONNREFUSED / timeout -> next port
    }
    if (res.status === 403) {
      lastFailure = { kind: 'forbidden', error: res.body?.error ?? 'invalid auth token' };
      continue; // token rejected -> re-probe the remaining ports
    }
    if (res.status !== 200 || !res.body || typeof res.body !== 'object') {
      lastFailure = { kind: 'down', error: `HTTP ${res.status} from 127.0.0.1:${port}` };
      continue;
    }
    preferredPort = port;
    if (res.body.error !== undefined && res.body.error !== null) {
      return { ok: false, kind: 'rpc', error: res.body.error, port };
    }
    return { ok: true, result: res.body.result, port };
  }
  return {
    ok: false,
    kind: lastFailure?.kind ?? 'down',
    error: lastFailure?.error ?? 'commonpost unreachable',
  };
}

/**
 * MCP `initialize` against the port range; remembers serverInfo.
 * @param {boolean} force bypass the cache
 * @returns {Promise<{reachable: boolean, port: number|null, serverInfo: Record<string, unknown>|null, error?: string}>}
 */
let healthCache = { at: 0, value: null };
/** Single-flight guard so overlapping 5 s timer ticks never pile up port scans. */
let probeInflight = null;
/** Last serverInfo.version seen by a successful probe (for the
 *  hot-update transition log). */
let healthVersion = null;
async function probeCommonpost(force = false) {
  const now = Date.now();
  if (!force && healthCache.value && now - healthCache.at < HEALTH_CACHE_MS) {
    return healthCache.value;
  }
  if (probeInflight) return probeInflight;
  probeInflight = (async () => {
    const r = await rpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'letterfold', version: '0.1.0' },
    });
    let value;
    if (r.ok && r.result && typeof r.result === 'object') {
      serverInfo = /** @type {Record<string, unknown>} */ (r.result.serverInfo ?? null);
      const prevVersion = typeof healthVersion === 'string' ? healthVersion : null;
      const nextVersion =
        serverInfo && typeof (/** @type {any} */ (serverInfo).version) === 'string'
          ? /** @type {any} */ (serverInfo).version
          : null;
      if (prevVersion && nextVersion && prevVersion !== nextVersion) {
        console.log(
          `[letterfold] addon version changed: ${prevVersion} -> ${nextVersion} (hot update?)`,
        );
      }
      healthVersion = nextVersion;
      value = { reachable: true, port: r.port, serverInfo };
    } else {
      value = { reachable: false, port: null, serverInfo, error: String(r.error ?? 'unreachable') };
    }
    healthCache = { at: Date.now(), value };
    return value;
  })().finally(() => {
    probeInflight = null;
  });
  return probeInflight;
}

/* ------------------------------------------------------------------ */
/* tools/call response parsing                                         */
/* ------------------------------------------------------------------ */

/**
 * The honest text of a tool-level error. The addon's failures arrive as
 * payloads shaped `{ error: "..." }` (or JSON-RPC `{ message }`) — the
 * caller gets the addon's own sentence, never a stringified JSON object
 * (a raw `{"error":...}` dump in a toast is dishonest UX; observed live
 * 2026-11-26 with `getMessage rawSource` on an IMAP message whose offline
 * copy was missing).
 * @param {unknown} error
 * @returns {string | null}
 */
function toolErrorText(error) {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const text = /** @type {any} */ (error).message ?? /** @type {any} */ (error).error;
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  return null;
}

/**
 * One proxied tool call, parsed: the data payload or a thrown Error whose
 * `kind` mirrors rpc's failure kinds ('rpc' = tool-level failure, i.e. a
 * valid proxied answer that should surface as HTTP 200 ok:false).
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @returns {Promise<any>}
 */
async function callToolData(name, args) {
  // Draft appends on rate-limiting IMAP providers can take a minute+;
  // giving writes a wider window lets a slow append answer honestly
  // ("Draft saved") instead of surfacing a misleading 502 while the
  // append is still in flight. Aborting earlier risks leaving the
  // addon's compose queue stuck (observed 2026-11-24). listFolders with
  // refresh:true fetches the folder from the IMAP server (the addon
  // waits up to 20 s) — 30 s keeps the failover walk alive. Reads of a
  // large message's raw source get the write tier's window too: the
  // attachment download/preview path pages `getMessage rawSource`, and a
  // 25 MB offline copy must not die mid-pages on the 20 s default
  // (owner-reported PDF download failure, 2026-11-26).
  const timeoutMs =
    name === 'saveDraft' ||
    name === 'updateMessage' ||
    name === 'sendMail' ||
    name === 'deleteMessages' ||
    name === 'emptyTrash' ||
    name === 'emptyJunk'
      ? 90_000
      : name === 'getMessage' && args?.rawSource
        ? 90_000
        : name === 'listFolders' && args?.refresh
          ? 30_000
          : RPC_TIMEOUT_MS;
  const r = await rpc('tools/call', { name, arguments: args }, timeoutMs);
  if (!r.ok) {
    const err = new Error(toolErrorText(r.error) ?? `${name} failed`);
    /** @type {any} */ (err).kind = r.kind;
    throw err;
  }
  const parsed = parseToolResult(r.result);
  if (!parsed.ok) {
    const err = new Error(toolErrorText(parsed.error) ?? `${name} returned an unusable payload`);
    /** @type {any} */ (err).kind = 'rpc'; // tool-level: keep the 200 ok:false envelope
    throw err;
  }
  return parsed.data;
}

/**
 * Extract the payload from a JSON-RPC result. tools/call results are
 * `{content:[{type:"text",text},...], isError?}` where content[0].text is the
 * JSON-stringified payload; tolerate a "bridge outdated" notice (extra
 * trailing text items, or a notice glued after the JSON) by taking the first
 * balanced JSON value. Every other MCP result (tools/list, initialize) is a
 * plain object and is passed through as-is.
 * @param {any} result
 * @returns {{ok: true, data: any} | {ok: false, error: any}}
 */
function parseToolResult(result) {
  if (Array.isArray(result?.content)) {
    const texts = result.content.filter((i) => i?.type === 'text').map((i) => String(i.text ?? ''));
    const primary = texts[0] ?? '';
    let data;
    try {
      data = JSON.parse(primary);
    } catch {
      data = tryExtractJson(primary);
      if (data === undefined) data = primary; // plain-text payload
    }
    return result.isError ? { ok: false, error: data } : { ok: true, data };
  }
  if (result && typeof result === 'object') return { ok: true, data: result };
  if (typeof result === 'string') {
    try {
      return { ok: true, data: JSON.parse(result) };
    } catch {
      /* fall through */
    }
  }
  return { ok: false, error: `unexpected result shape: ${JSON.stringify(result)?.slice(0, 200)}` };
}

/**
 * Find and parse the first balanced JSON object/array in a string
 * (string-escape aware). Returns undefined when nothing parses.
 * @param {string} s
 * @returns {any}
 */
function tryExtractJson(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '{' && c !== '[') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(s.slice(i, j + 1));
          } catch {
            break; // not a JSON prefix after all; try the next opener
          }
        }
      }
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* SSE hub + polling MVP                                               */
/* ------------------------------------------------------------------ */

/** @type {Set<import('node:http').ServerResponse>} */
const sseClients = new Set();
let lastUnread = null; // first observation only sets the baseline
let lastPollError = null;
/** When lastPollError was observed — pairs with lastPollAt (the last
 *  SUCCESS) in /api/health's bridge status (outage-2026-11-28). */
let lastPollErrorAt = null;
/** WP 4.3: when the previous poll observed its count — the delta search's
 *  new-since bound. */
let lastPollAt = 0;

/* ---- WP 4.1: the change-journal client (fallback-first) ----
 * Boot probe → (when live) a bounded waitForNewMail listener loop whose
 * wake-ups reconcile getChangesSince, flush the mail-derived cache keys
 * INCLUDING getRecentMessages, and broadcast at most once per
 * JOURNAL_MIN_BROADCAST_MS. Absent/down → exactly today's behavior. */

const journal = {
  /** @type {'unprobed' | 'live' | 'absent' | 'down'} */
  state: 'unprobed',
  token: null,
  failures: 0,
  lastBroadcastAt: 0,
  /** Coalesced-scope bookkeeping (≤1 broadcast per interval). */
  pendingScopes: /** @type {Array<{accountId: string, folderPath: string}>} */ ([]),
  pendingFullFlush: false,
  broadcastTimer: null,
  probeTimer: null,
  loopRunning: false,
};

let pollTimer = null;
/** The ACTIVE poll interval (60 s poll mode, or the journal's 5 min
 *  reconciliation tick) — what the hello reports and what a hello-state
 *  broadcast compares against. The constant lied when the journal demoted
 *  the poll: clients showed "live feed: 60 s poll" for a 5 min cadence. */
let activePollMs = SSE_POLL_MS;

/** (Re)start the unread poll at `ms` — 60 s in poll mode, a 5 min
 *  reconciliation tick once the journal is live. Connected clients hear
 *  about the move through the hello-state broadcast (below). */
function startPollTimer(ms) {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollUnread, ms);
  pollTimer.unref?.();
  const previous = activePollMs;
  activePollMs = ms;
  if (
    sseClients.size > 0 &&
    helloStateChanged(
      { pollMs: previous, pollError: lastPollError },
      { pollMs: ms, pollError: lastPollError },
    )
  ) {
    broadcastHelloState();
  }
}

/**
 * Push the current hello payload to every connected client — the same
 * shape the connect-time hello carries, so a pollError transition (or a
 * poll-interval move) reaches live clients instead of only the next
 * reconnect. Only called on real transitions (helloStateChanged gates the
 * callers): a quiet feed never sees extra events.
 */
function broadcastHelloState() {
  const payload = helloPayload({
    unread: lastUnread,
    pollMs: activePollMs,
    heartbeatMs: SSE_HEARTBEAT_MS,
    pollError: lastPollError,
    ts: new Date().toISOString(),
    journalState: journal.state,
  });
  for (const res of sseClients) {
    try {
      sseSend(res, 'hello', payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

/**
 * One cheap getChangesSince against the addon. Absent is cached for the
 * process lifetime (never re-probe-spam); down is retried at the low
 * floor — the addon may simply not be up yet at boot.
 */
async function probeJournal() {
  if (journal.state === 'absent' || journal.state === 'live') return;
  const call = journalProbeCall();
  try {
    const r = await rpc('tools/call', { name: call.name, arguments: call.arguments });
    if (!r.ok) {
      const decision = parseJournalProbe(r);
      setJournalState(decision.state, decision.token, decision.reason);
      return;
    }
    const parsed = parseToolResult(r.result);
    const decision = parsed.ok
      ? parseJournalProbe({ ok: true, data: parsed.data })
      : { state: /** @type {const} */ ('absent'), token: null, reason: 'unusable probe answer' };
    setJournalState(decision.state, decision.token, decision.reason);
  } catch (err) {
    setJournalState('down', null, String(err?.message ?? err));
  }
}

/**
 * Transition the journal state; live starts the listener loop and demotes
 * the poll to the reconciliation tick; everything else guarantees the
 * 60 s poll (fallback must be indistinguishable from today).
 * @param {'live' | 'absent' | 'down'} state
 * @param {string | null} token
 * @param {string} reason
 */
function setJournalState(state, token, reason) {
  if (state === journal.state) return;
  journal.state = state;
  journal.token = state === 'live' ? (token ?? journal.token) : null;
  journal.failures = 0;
  console.log(
    `[letterfold] journal ${state}${journal.token ? ' (token acquired)' : ''}: ${reason}`,
  );
  if (state === 'live') {
    startPollTimer(pollIntervalFor(state, SSE_POLL_MS, JOURNAL_RECONCILE_MS));
    if (!journal.loopRunning) void journalListenerLoop();
  } else {
    startPollTimer(pollIntervalFor(state, SSE_POLL_MS, JOURNAL_RECONCILE_MS));
    if (state === 'down' && !journal.probeTimer) {
      // Low-floor retry: the addon may simply not be up yet at boot.
      // Resetting to 'unprobed' lets the next probe's outcome transition
      // again (the guard above ignores same-state no-ops).
      journal.probeTimer = setTimeout(() => {
        journal.probeTimer = null;
        journal.state = 'unprobed';
        void probeJournal();
      }, JOURNAL_RECHECK_MS);
      journal.probeTimer.unref?.();
    }
  }
}

/**
 * The bounded listener loop. Each iteration blocks ≤ ~10 s inside
 * waitForNewMail (a long-poll that RETURNS, inside the 20 s RPC window);
 * wake-ups reconcile and broadcast through the coalescing gate. Three
 * consecutive failures demote to poll mode (the fallback must never be
 * worse than not having the loop at all).
 */
async function journalListenerLoop() {
  journal.loopRunning = true;
  try {
    while (journal.state === 'live') {
      const wait = journalWaitCall();
      try {
        const r = await rpc('tools/call', { name: wait.name, arguments: wait.arguments });
        if (!r.ok) throw new Error(String(r.error?.message ?? r.error));
        const parsed = parseToolResult(r.result);
        if (!parsed.ok) throw new Error(JSON.stringify(parsed.error)?.slice(0, 200));
        const answer = parseWaitAnswer(parsed.data);
        journal.failures = 0;
        if (answer.woke) await reconcileJournal();
      } catch (err) {
        journal.failures += 1;
        console.warn(
          `[letterfold] journal listener failure ${journal.failures}/${JOURNAL_MAX_FAILURES}: ${String(err?.message ?? err).slice(0, 120)}`,
        );
        if (journal.failures >= JOURNAL_MAX_FAILURES) {
          setJournalState('down', null, 'listener kept failing — poll mode');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  } finally {
    journal.loopRunning = false;
  }
}

/**
 * Reconcile one wake-up: advance the token, flush the affected keys
 * (resyncRequired → full flush), re-read the authoritative unread via
 * the poll probe and broadcast through the coalescing gate.
 */
async function reconcileJournal() {
  const r = await rpc('tools/call', {
    name: 'getChangesSince',
    arguments: journal.token ? { token: journal.token } : {},
  });
  if (!r.ok) throw new Error(String(r.error?.message ?? r.error));
  const parsed = parseToolResult(r.result);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error)?.slice(0, 200));
  const answer = parseSinceAnswer(parsed.data);
  journal.token = answer.token ?? journal.token;
  // resyncRequired → the token chain is broken: fall back to a FULL
  // refresh (empty scope = whole-tool flush, no `changed` payload).
  queueJournalBroadcast(answer.resyncRequired ? [] : scopesFromChanges(answer.changes));
}

/**
 * Merge a wake's scopes into the pending set and broadcast at most once
 * per JOURNAL_MIN_BROADCAST_MS: immediately when the gate is open,
 * otherwise one merged broadcast when the interval elapses. A
 * resyncRequired answer arrives as an empty scope → the merged broadcast
 * falls back to the whole-scope flush (today's behavior).
 * @param {Array<{accountId: string, folderPath: string}>} scopes
 */
function queueJournalBroadcast(scopes) {
  if (scopes.length === 0) {
    journal.pendingFullFlush = true;
    journal.pendingScopes = [];
  } else if (!journal.pendingFullFlush) {
    const merged = new Map(
      journal.pendingScopes.map((s) => [`${s.accountId}\n${s.folderPath}`, s]),
    );
    for (const scope of scopes) merged.set(`${scope.accountId}\n${scope.folderPath}`, scope);
    journal.pendingScopes = [...merged.values()];
  }
  const now = Date.now();
  const gate = coalesceBroadcast(now, journal.lastBroadcastAt, JOURNAL_MIN_BROADCAST_MS);
  if (gate.broadcastNow) {
    broadcastJournalPending();
    return;
  }
  if (journal.broadcastTimer) return; // a merged broadcast is already scheduled
  journal.broadcastTimer = setTimeout(() => {
    journal.broadcastTimer = null;
    broadcastJournalPending();
  }, gate.delayMs);
  journal.broadcastTimer.unref?.();
}

/** The merged broadcast: the authoritative unread via the poll probe. */
async function broadcastJournalPending() {
  journal.lastBroadcastAt = Date.now();
  const changed = journal.pendingFullFlush ? [] : journal.pendingScopes;
  journal.pendingScopes = [];
  journal.pendingFullFlush = false;
  await pollUnread(changed);
}

/** @param {import('node:http').ServerResponse} res @param {string} event @param {unknown} data */
function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sseHeartbeat() {
  const ts = new Date().toISOString();
  for (const res of sseClients) {
    try {
      res.write(`: hb ${ts}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastMail(
  count,
  changed = null,
  richPayload = undefined,
  changedAccountIds = undefined,
) {
  const prev = lastUnread;
  lastUnread = count;
  // WP 4.2: the journal's scope rides along when known — unknown scope
  // keeps the payload byte-identical to today's (whole-scope behavior).
  const payload = {
    unread: count,
    previous: prev,
    ts: new Date().toISOString(),
    ...(changed && changed.length > 0 ? { changed } : {}),
  };
  for (const res of sseClients) {
    try {
      sseSend(res, 'mail', payload);
    } catch {
      sseClients.delete(res);
    }
  }
  // Phase 4: fan new-mail notifications out to stored web-push subscriptions
  // ONLY when the unread count actually increased (reading/deleting mail on
  // another device should still update live SSE clients, never buzz phones).
  if (typeof prev === 'number' && typeof count === 'number' && count > prev) {
    const accountIds =
      changedAccountIds && changedAccountIds.length > 0
        ? changedAccountIds
        : Array.isArray(changed) && changed.length > 0
          ? [...new Set(changed.map((c) => c.accountId).filter(Boolean))]
          : undefined;
    void push.notifyAll({ unread: count, ts: payload.ts }, richPayload, {
      changedAccountIds: accountIds,
    });
  }
}

/**
 * WP 4.3: identify the new message(s) with ONE cheap search read —
 * new-since-last-poll scope, minimal fields — and shape the enriched
 * payload + changed account IDs from the returned rows. Runs ONLY when at
 * least one stored subscription asked for rich payloads or account filters.
 * @param {number} sinceMs epoch ms of the previous poll observation
 * @param {{unread: number | null, ts: string}} base the count-only payload
 * @returns {Promise<{rich?: Record<string, unknown>, accountIds?: string[]}>}
 */
async function buildRichPayload(sinceMs, base) {
  try {
    const wantRich = push.hasRichSubscriptions();
    const wantAccounts = push.hasAccountFilteredSubscriptions();
    if (!wantRich && !wantAccounts) return {};
    const args = deltaSearchArgs(sinceMs);
    const r = await rpc('tools/call', { name: 'searchMessages', arguments: args });
    if (!r.ok) return {};
    const parsed = parseToolResult(r.result);
    if (!parsed.ok) return {};
    const rows = Array.isArray(parsed.data?.messages) ? parsed.data.messages : [];
    const row = rows.find((m) => m && typeof m === 'object');
    const accountIds = [
      ...new Set(
        rows.map((m) => (typeof m?.accountId === 'string' ? m.accountId : '')).filter(Boolean),
      ),
    ];
    return {
      rich: wantRich ? buildEnrichedPayload(base, row, messageDeepLink) : undefined,
      accountIds: accountIds.length > 0 ? accountIds : undefined,
    };
  } catch {
    return {}; // the delta read must never take the broadcast down
  }
}

let pollInflight = null;
/** Scopes queued while a poll is already in flight — never dropped. */
let pollQueued = false;
let pollQueuedFull = false;
/** @type {Array<{accountId: string, folderPath: string}>} */
let pollQueuedScopes = [];

async function pollUnread(changed = null) {
  if (pollInflight) {
    if (changed !== null) {
      pollQueued = true;
      if (changed.length === 0) {
        pollQueuedFull = true;
        pollQueuedScopes = [];
      } else if (!pollQueuedFull) {
        const merged = new Map(pollQueuedScopes.map((s) => [`${s.accountId}\n${s.folderPath}`, s]));
        for (const s of changed) merged.set(`${s.accountId}\n${s.folderPath}`, s);
        pollQueuedScopes = [...merged.values()];
      }
    }
    return pollInflight;
  }
  pollInflight = (async () => {
    try {
      // The poll probe goes straight to rpc(), never through the cache: its
      // whole job is to observe the live count (a cached answer would never
      // detect a change).
      const r = await rpc('tools/call', { name: POLL_CALL.name, arguments: POLL_CALL.arguments });
      if (!r.ok) {
        throw new Error(
          r.kind === 'rpc'
            ? String(r.error?.message ?? r.error)
            : `commonpost unreachable (${String(r.error?.message ?? r.error)})`,
        );
      }
      const parsed = parseToolResult(r.result);
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
      const d = parsed.data;
      const count =
        typeof d?.count === 'number'
          ? d.count
          : typeof d?.totalMatches === 'number'
            ? d.totalMatches
            : null;
      if (count === null)
        throw new Error(`unexpected poll payload: ${JSON.stringify(d).slice(0, 200)}`);
      const errorCleared = helloStateChanged(
        { pollMs: activePollMs, pollError: lastPollError },
        { pollMs: activePollMs, pollError: null },
      );
      lastPollError = null;
      lastPollErrorAt = null;
      if (errorCleared) broadcastHelloState(); // recovered — tell the live clients
      const now = Date.now();
      const journalTriggered = changed !== null;
      if (lastUnread === null) {
        lastUnread = count; // baseline, no event
        lastPollAt = now;
        console.log(`[letterfold] unread baseline: ${count}`);
      } else if (count !== lastUnread || journalTriggered) {
        const unreadIncreased = count > lastUnread;
        if (count !== lastUnread) {
          console.log(`[letterfold] unread changed: ${lastUnread} -> ${count}`);
        }
        const ts = new Date().toISOString();
        const delta = unreadIncreased
          ? await buildRichPayload(lastPollAt, { unread: count, ts })
          : {};
        lastPollAt = now;
        flushMailScopes(changed);
        broadcastMail(count, changed, delta.rich, delta.accountIds);
        prewarmBootstrap();
      } else {
        lastPollAt = now;
      }
    } catch (err) {
      const degraded = helloStateChanged(
        { pollMs: activePollMs, pollError: lastPollError },
        { pollMs: activePollMs, pollError: String(err?.message ?? err) },
      );
      lastPollError = String(err?.message ?? err);
      lastPollErrorAt = Date.now();
      console.warn(`[letterfold] poll failed: ${lastPollError}`);
      if (degraded) broadcastHelloState(); // degraded — tell the live clients
    }
  })().finally(() => {
    pollInflight = null;
    if (pollQueued) {
      const nextChanged = pollQueuedFull ? [] : pollQueuedScopes;
      pollQueued = false;
      pollQueuedFull = false;
      pollQueuedScopes = [];
      void pollUnread(nextChanged);
    }
  });
  return pollInflight;
}

/**
 * Flush the mail-derived keys for one change: scoped when the journal
 * told us which account/folder moved, the whole-tool flush of today when
 * the scope is unknown. getRecentMessages is included either way — the
 * 60 s poller never flushed it and the digest would go stale.
 * @param {Array<{accountId: string, folderPath: string}> | null} changed
 */
function flushMailScopes(changed) {
  if (!changed || changed.length === 0) {
    flushTool('searchMessages');
    flushTool('getRecentMessages');
    flushTool('listFolders');
    return;
  }
  flushWhere('searchMessages', (args) => scopeOverlaps(args, changed));
  flushWhere('getRecentMessages', (args) => scopeOverlaps(args, changed));
  flushWhere('listFolders', (args) => scopeOverlaps(args, changed));
}

/**
 * Refresh the cached keys /api/bootstrap assembles from, without awaiting:
 * called when a mail change was detected and on a fixed interval, so the
 * bootstrap answer is always warm even hours after the last visitor.
 */
function prewarmBootstrap() {
  const recentArgs = recentQueryArgs();
  void cachedCallMeta('listAccounts', {}, () => callToolData('listAccounts', {})).catch(() => {});
  void cachedCallMeta('listFolders', {}, () => callToolData('listFolders', {})).catch(() => {});
  void cachedCallMeta('searchMessages', recentArgs, () =>
    callToolData('searchMessages', recentArgs),
  ).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Static file serving (public/, SPA fallback for extension-less GETs) */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

/**
 * @param {import('fastify').FastifyRequest} req
 * @param {import('fastify').FastifyReply} reply
 */
async function serveStatic(req, reply) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    return reply.code(400).send('bad request');
  }
  if (pathname.includes('\0')) return reply.code(400).send('bad request');
  // API namespaces are never served statically (no SPA fallback for /api/* or /push/*)
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return reply.code(404).send({ ok: false, error: `not found: ${req.method} ${pathname}` });
  }
  if (pathname === '/push' || pathname.startsWith('/push/')) {
    return reply.code(404).send({ ok: false, error: `not found: ${req.method} ${pathname}` });
  }

  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return reply.code(403).send('forbidden');
  }

  let target = filePath;
  try {
    const st = statSync(target);
    if (st.isDirectory()) target = path.join(target, 'index.html');
  } catch {
    /* not there — maybe SPA fallback below */
  }

  let ext = path.extname(target).toLowerCase();
  // SPA fallback is for ROUTES only: extension-less paths (routing is
  // the SPA's own ui-store model) and /f/... deep links, whose encoded
  // message id may itself contain a dot. A missing file-like path
  // outside those (e.g. /pwa-999.png, /favicon.ico, a stale hashed
  // asset) is an honest 404 — answering 200 text/html there masked
  // missing assets as if the shell had been requested.
  const looksLikeSpaRoute = !path.extname(pathname) || pathname.startsWith('/f/');
  if (!statSyncSafe(target) && looksLikeSpaRoute) {
    const fallback = path.join(PUBLIC_DIR, 'index.html');
    if (statSyncSafe(fallback)) {
      target = fallback;
      ext = '.html';
    }
  }
  if (!statSyncSafe(target)) return reply.code(404).send('not found');

  // sw.js must ALWAYS be revalidated: browsers discover service worker
  // updates by refetching the script, so a freshable cached copy delays
  // every update by its whole freshness window (Safari clamps rechecks to
  // the HTTP TTL). index.html is the precache fallback and gets no-cache
  // too; hashed assets keep their max-age. push-sw.js joins them: it is
  // importScripts'd by sw.js, and the SPA registers the worker with
  // updateViaCache "none" — the HTTP cache must never stand between the
  // worker and its scripts (stale-PWA incident 2026-12-07).
  const basename = path.basename(target).toLowerCase();
  return reply
    .code(200)
    .header('content-type', MIME[ext] ?? 'application/octet-stream')
    .header(
      'cache-control',
      ['sw.js', 'push-sw.js'].includes(basename) || ext === '.html'
        ? 'no-cache'
        : 'public, max-age=3600',
    )
    .send(createReadStream(target));
}

/** @param {string} p */
function statSyncSafe(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Fastify app                                                         */
/* ------------------------------------------------------------------ */

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
  bodyLimit: BODY_LIMIT,
  trustProxy: true,
});

app.get('/health', async () => healthPayload(await probeCommonpost()));
app.get('/api/health', async () => healthPayload(await probeCommonpost()));

/**
 * The WP 4.7 health answer: liveness + the commonpost probe, plus the
 * sidecar version and image tag when known (Settings About reads them).
 * `bridge` is the tools/call path's status derived from the SSE poller's
 * own observations (outage-2026-11-28): the initialize probe above can
 * stay green while tools/call is wedged — the split-brain that made the
 * documented post-jam windows unreadable ("health green, register 502").
 *
 * Scope note (outage layer 4, same day): `bridge` detects BRIDGE death
 * only. An expired Cloudflare Access session never reaches these routes —
 * Access answers 302 → its login page at the edge, before the tunnel — so
 * the sidecar cannot see session death, let alone report it. A
 * `text/html` login answer observed by the SPA is the client-observable
 * signature (spec: docs/local/spa-spec-session-expiry.md); the remedy is
 * a fresh tab, not this endpoint.
 * Absent fields stay absent — the SPA hides what the sidecar doesn't say.
 * @param {{reachable: boolean, port: number|null, serverInfo: Record<string, unknown>|null, error?: string}} commonpost
 */
function healthPayload(commonpost) {
  return {
    ok: true,
    commonpost,
    bridge: bridgeStatus({
      pollMs: activePollMs,
      lastOkAt: lastPollAt > 0 ? lastPollAt : null,
      lastError: lastPollError,
      lastErrorAt: lastPollErrorAt,
    }),
    uptime: process.uptime(),
    ...(SIDECAR_VERSION ? { version: SIDECAR_VERSION } : {}),
    ...(IMAGE_TAG ? { imageTag: IMAGE_TAG } : {}),
  };
}

app.post('/api/tools/call', async (req, reply) => {
  const body = /** @type {any} */ (req.body ?? {});
  if (typeof body.name !== 'string' || !body.name) {
    return reply
      .code(400)
      .send({ ok: false, error: 'body must be JSON {name: string, arguments?: object}' });
  }
  // Guard: the addon's quote-carrying compose tools hang deterministically
  // on IMAP (commonpost v0.26.1) and the hang wedges TB's whole compose
  // service — even plain saveDraft stops answering until Thunderbird
  // restarts. The SPA composes reply/forward drafts client-side via
  // saveDraft; refuse these here so no path can re-trigger the wedge.
  // Remove this block (and restore the store's replyDraft/forwardDraft
  // routing) once upstream fixes the compose tools.
  if (body.name === 'replyToMessage' || body.name === 'forwardMessage') {
    return reply.code(200).send({
      ok: false,
      error:
        "Disabled: the add-on's compose tools hang on IMAP (upstream bug) and wedge compose for every client. Letterfold composes reply/forward drafts client-side instead.",
    });
  }
  const args = body.arguments ?? {};
  try {
    // Cacheable read tools (searchMessages/listFolders/listAccounts/…)
    // answer from the sidecar's TTL cache with stale-while-revalidate;
    // everything else (getMessage(s), contacts, writes, unknown tools)
    // passes straight through. The SSE poll probe never routes through here.
    // listFolders with refresh:true ALSO bypasses the cache: its whole job
    // is pulling new mail — a cached answer (two Sync-now within one TTL
    // window) would silently do nothing.
    const meta =
      body.name === 'listFolders' && args?.refresh
        ? await (async () => {
            const value = await callToolData(body.name, args);
            return { value, at: Date.now(), stale: false };
          })()
        : await cachedCallMeta(body.name, args, () => callToolData(body.name, args));
    // W1 organize (Round 3): a successful write changes what the read
    // caches hold (moves change search results + folder tallies, folder
    // creation changes listFolders) — drop those entries before the answer
    // goes out so the client's refetch sees fresh data. WP 3.1: a folder
    // refresh pulls NEW mail from the server — the read caches are stale
    // by definition once it succeeds.
    if (WRITE_TOOLS.has(body.name) || (body.name === 'listFolders' && args?.refresh)) {
      flushAfterWrite();
    }
    // Outage-2026-11-28: a degraded (`stale: true`) answer rides with its
    // fetch time so clients can say "as of <time>" instead of silently
    // aging the register. Absent when fresh — the envelope stays
    // byte-compatible for every client that ignores unknown fields.
    return reply.send({
      ok: true,
      data: meta.value,
      ...(meta.stale ? { stale: true, dataAsOf: new Date(meta.at).toISOString() } : {}),
    });
  } catch (err) {
    const kind = /** @type {any} */ (err)?.kind;
    const code = kind === 'rpc' ? 200 : 502; // tool-level failure is a valid proxied answer
    return reply.code(code).send({ ok: false, error: err?.message ?? String(err) });
  }
});

app.post('/api/tools/list', async (req, reply) => {
  const r = await rpc('tools/list', {});
  if (!r.ok)
    return reply
      .code(r.kind === 'rpc' ? 200 : 502)
      .send({ ok: false, error: r.error?.message ?? r.error });
  const parsed = parseToolResult(r.result);
  if (!parsed.ok) return reply.send({ ok: false, error: parsed.error });
  return reply.send({ ok: true, data: parsed.data });
});

app.get('/api/bootstrap', async (req, reply) => {
  // One call for the SPA's boot: accounts + folders + recent first page +
  // the global unread, assembled from the sidecar cache (missing keys are
  // fetched in parallel; single-flight dedupes concurrent bootstraps).
  // generatedAt = freshness of the OLDEST cache ingredient that built this
  // answer, so clients can tell whether the payload predates their snapshot.
  const recentArgs = recentQueryArgs();
  try {
    const [accounts, folders, recent] = await Promise.all([
      cachedCallMeta('listAccounts', {}, () => callToolData('listAccounts', {})),
      cachedCallMeta('listFolders', {}, () => callToolData('listFolders', {})),
      cachedCallMeta('searchMessages', recentArgs, () =>
        callToolData('searchMessages', recentArgs),
      ),
    ]);
    const oldest = Math.min(accounts.at, folders.at, recent.at);
    return {
      ok: true,
      accounts: accounts.value,
      folders: folders.value,
      recent: recent.value,
      unread: lastUnread,
      generatedAt: new Date(oldest).toISOString(),
      // Outage-2026-11-28: true when ANY ingredient is a degraded last-good
      // answer (bridge was unreachable at assembly time). The SPA follow-up
      // surfaces it next to the feed-degraded rail line.
      ...(accounts.stale || folders.stale || recent.stale ? { stale: true } : {}),
    };
  } catch (err) {
    return reply.code(502).send({ ok: false, error: err?.message ?? String(err) });
  }
});

app.get('/api/cache', async () => {
  // Ops/stats: which tools are cached and how old — no payloads.
  return { ok: true, ...cacheSnapshot() };
});

/**
 * WP 4.5: the offline body cache's GET endpoint — a query string, NOT a
 * path segment (IMAP folder URIs contain / and %2F through proxies is
 * fragile). The upstream args are PINNED here: bodyFormat html (the
 * schema default markdown drops remote images) and maxBodyChars 200 000
 * mirroring the SPA (+ bodyOffset paging) — otherwise the browser cache
 * would silently store truncated bodies. The ADDON's payload is served
 * as received: sanitization stays client-side on every render, so the
 * remote-image consent keeps working offline and cached bytes never
 * diverge from what a consent change should show. Workbox runtime-caches
 * this path (CacheFirst) in the SPA's service worker.
 */
app.get('/api/message', async (req, reply) => {
  const query = /** @type {Record<string, unknown>} */ (req.query ?? {});
  const folder = typeof query.folder === 'string' ? query.folder : '';
  const id = typeof query.id === 'string' ? query.id : '';
  if (!folder || !id) {
    return reply
      .code(400)
      .send({ ok: false, error: 'body must be ?folder=<encoded>&id=<encoded>[&offset=<n>]' });
  }
  const offset = Number(query.offset ?? 0);
  const args = {
    messageId: id,
    folderPath: folder,
    bodyFormat: 'html',
    maxBodyChars: 200_000,
    ...(Number.isFinite(offset) && offset > 0 ? { bodyOffset: offset } : {}),
  };
  try {
    const value = await callToolData('getMessage', args);
    return reply
      .header('cache-control', 'private, max-age=1209600')
      .send({ ok: true, data: value });
  } catch (err) {
    // Non-2xx on ANY failure: the SPA's workbox runtime cache (CacheFirst,
    // cacheableResponse statuses [200]) must never store an error answer —
    // a transient tool failure answered as 200 {ok:false} would be cached
    // until LRU eviction and the record would lose its offline replay. The
    // JSON body stays so the SPA's error surface keeps its message.
    return reply.code(502).send({ ok: false, error: err?.message ?? String(err) });
  }
});

app.get('/events', (req, reply) => {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 5000\n\n');
  sseSend(
    res,
    'hello',
    helloPayload({
      unread: lastUnread,
      pollMs: activePollMs, // the ACTIVE interval — 60 s poll or the journal's tick
      heartbeatMs: SSE_HEARTBEAT_MS,
      pollError: lastPollError,
      ts: new Date().toISOString(),
      journalState: journal.state,
    }),
  );
  sseClients.add(res);
  req.raw.on('close', () => sseClients.delete(res));
  res.on('error', () => sseClients.delete(res));
});

/* ------------------------------------------------------------------ */
/* web-push (Phase 4): public key, subscriptions, test send            */
/* ------------------------------------------------------------------ */

app.get('/push/public-key', async () => {
  return { ok: true, publicKey: push.getPublicKey() };
});

app.post('/push/subscribe', async (req, reply) => {
  const result = push.addSubscription(req.body);
  return reply
    .code(result.ok ? 200 : 400)
    .send(result.ok ? { ok: true, stored: push.subscriptionCount() } : result);
});

app.post('/push/unsubscribe', async (req, reply) => {
  const body = /** @type {any} */ (req.body ?? {});
  const result = push.removeSubscription(body.endpoint);
  return reply.code(result.ok ? 200 : 400).send(result);
});

app.post('/push/test', async (req, reply) => {
  const result = await push.notifyAll({
    unread: lastUnread,
    ts: new Date().toISOString(),
    test: true,
  });
  return reply.send({ ok: true, ...result });
});

app.get('/*', serveStatic);
app.setNotFoundHandler((req, reply) => {
  reply.code(404).send({ ok: false, error: `not found: ${req.method} ${req.url}` });
});
app.setErrorHandler((err, req, reply) => {
  const code = err.statusCode ?? 500;
  if (code >= 500) req.log.error(err);
  reply.code(code).send({ ok: false, error: err.message });
});

/* ------------------------------------------------------------------ */

const healthTimer = setInterval(() => void probeCommonpost(true), HEALTH_CACHE_MS);
const heartbeatTimer = setInterval(sseHeartbeat, SSE_HEARTBEAT_MS);
startPollTimer(SSE_POLL_MS); // WP 4.1: 60 s now; 5 min if the journal wakes up
const prewarmTimer = setInterval(prewarmBootstrap, PREWARM_MS);
for (const t of [healthTimer, heartbeatTimer, pollTimer, prewarmTimer]) t.unref?.();

async function main() {
  // Baselines before accepting traffic: health + initial unread count.
  push.initPush();
  const cp = await probeCommonpost(true);
  console.log(
    `[letterfold] commonpost ${cp.reachable ? `reachable on 127.0.0.1:${cp.port}` : 'UNREACHABLE'} serverInfo=${JSON.stringify(cp.serverInfo)}`,
  );
  void probeJournal(); // WP 4.1: silent when absent — the poll keeps running
  await pollUnread();
  prewarmBootstrap(); // the first visitor of the day gets a warm bootstrap

  await app.listen({ port: LISTEN_PORT, host: LISTEN_HOST });
  console.log(`[letterfold] listening on ${LISTEN_HOST}:${LISTEN_PORT} (static: ${PUBLIC_DIR})`);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[letterfold] ${sig} received, shutting down`);
    app
      .close()
      .catch(() => {})
      .finally(() => process.exit(0));
  });
}

main().catch((err) => {
  console.error('[letterfold] fatal:', err);
  process.exit(1);
});
