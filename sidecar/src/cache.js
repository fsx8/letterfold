/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * letterfold result cache (Round-2 perf).
 *
 * A small in-memory TTL cache with stale-while-revalidate for the MCP tool
 * calls that are safe to reuse: read-only list/search tools whose answers
 * only change when the mailbox does. The SSE poll tick flushes the mail
 * derived keys when it detects a change (index.js broadcastMail), so a
 * cache hit never outlives a known mail movement by more than one poll.
 *
 * Never cached: everything that reads an individual record or a person
 * (getMessage, getMessages, searchContacts, getContact) and every tool not
 * explicitly allowlisted — unknown tools always pass through to Thunderbird.
 * The SSE unread poll probe is deliberately NOT routed through this cache
 * either: its whole job is to observe the live count.
 *
 * Semantics:
 *   - fresh entry (age < TTL)   → answered from cache
 *   - stale entry (age >= TTL)  → answered from cache, refreshed in the
 *     background (stale-while-revalidate; concurrent callers share one
 *     refresh via single-flight). Reported `stale: false` — routine on a
 *     healthy bridge; it turns `stale: true` (degraded) only after a
 *     background refresh failed with 'down'/'forbidden'
 *   - flushed entry (a write or a mail change invalidated it)  → refreshed
 *     SYNCHRONOUSLY (the caller waits — post-write reads must not see the
 *     pre-write answer); when the refresh fails because the bridge is
 *     unreachable ('down'/'forbidden'), the last good value is served with
 *     `stale: true` instead of failing. This is the outage answer
 *     (outage-2026-11-28): during a bridge-down window the register keeps
 *     working on last-good data while writes fail honestly.
 *   - no entry                  → fetched, stored, answered; a failed
 *     initial fetch propagates to its caller and stores nothing (there is
 *     no last-good value to serve — the warm keys are kept warm by the
 *     prewarm tick, so this only hits cold scopes mid-outage)
 * Failures never poison the cache: a failed background refresh leaves the
 * stale entry in place; entries are only deleted when their TOTAL age
 * (fetch time, not flush time) passes MAX_STALE_MS — after that the data
 * is too old to present even as a degraded answer and the next caller gets
 * the honest failure.
 *
 * `stale: true` answers carry `at` = when the value was fetched upstream,
 * so callers can show "as of <time>" instead of silently aging data.
 */

/** Cacheable tools and their TTLs (ms). Anything absent = never cached. */
const TTL_MS = {
  searchMessages: 60_000,
  getRecentMessages: 60_000,
  listFolders: 60_000,
  listAccounts: 300_000,
  listCalendars: 300_000,
  listTasks: 300_000,
  listAddressBooks: 300_000,
};

/** Documented never-cache list — kept even though the allowlist above
 *  already excludes them, so the intent is greppable. Round-3 W1 adds the
 *  write tier: mutations must never be answered from a cache, and their
 *  success flushes the mail-derived keys (flushAfterWrite below). */
const NEVER_CACHE = new Set([
  'getMessage',
  'getMessages',
  'searchContacts',
  'getContact',
  'updateMessage',
  'createFolder',
  'applyFilters',
  'saveDraft',
  'replyToMessage',
  'forwardMessage',
  'deleteMessages',
]);

/** The write tier (Round 3 + Tier 1 send/delete group): W1 organize + W2
 *  drafts + WP 7.1 sendMail (probe-hidden until the Tier 3 gate flip) +
 *  WP 7.3 empties (probe-hidden likewise) — the write tools the sidecar
 *  proxies, so a successful write can flush the read caches it
 *  invalidates (a move/mark-read/draft-save/send/empty changes search
 *  results and folder tallies). replyToMessage and forwardMessage are
 *  listed for completeness but can never succeed through the proxy
 *  (blocked upstream-hang guard in index.js). sendMail/emptyTrash/
 *  emptyJunk stay inert until the server-side disabledTools flip lists
 *  them — the SPA probe-gates every affordance. */
export const WRITE_TOOLS = new Set([
  'updateMessage',
  'createFolder',
  'applyFilters',
  'saveDraft',
  'replyToMessage',
  'forwardMessage',
  'sendMail',
  'deleteMessages',
  'emptyTrash',
  'emptyJunk',
]);

/** How long a cached value stays servable as a degraded (`stale: true`)
 *  answer after its fetch, measured from `at` — not from the flush. The
 *  documented post-jam JSON-RPC windows ran 7 → 15 → 22 min; 15 min keeps
 *  the register readable through the observed windows without presenting
 *  half-hour-old mail as current. Beyond it the honest answer is failure.
 *  Tune with LETTERFOLD_MAX_STALE_MS. */
const parsedMaxStale = Number(process.env.LETTERFOLD_MAX_STALE_MS);
const MAX_STALE_MS =
  Number.isFinite(parsedMaxStale) && parsedMaxStale > 0 ? parsedMaxStale : 15 * 60_000;
const MAX_STORE_ENTRIES = 256;

/** @type {Map<string, {at: number, value: any, seq: number, flushedAt?: number, flushSeq?: number}>} cache key -> entry */
const store = new Map();
/** @type {Map<string, {promise: Promise<any>, seq: number}>} cache key -> in-flight fetch */
const inflight = new Map();
/** Monotonic ordering clock for fetch starts and flushes. Wall-clock ms
 *  cannot order a flush and a fetch start that land in the same tick. */
let clock = 0;
/** cache key -> the clock value of its newest flush. Kept separately from
 *  the entry because a flush can hit a key whose FIRST fetch is still in
 *  flight (no entry yet) — that fetch must not land as a fresh answer. */
const flushMarks = new Map();

/** @param {string} tool */
export function isCacheable(tool) {
  return TTL_MS[tool] !== undefined && !NEVER_CACHE.has(tool);
}

/**
 * Canonical JSON: object keys sorted, array order preserved, undefined
 * fields dropped — so the same logical call from different callers maps to
 * one cache key regardless of property order.
 * @param {any} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** @param {string} tool @param {Record<string, unknown>} args */
export function cacheKey(tool, args) {
  return `${tool}::${canonicalJson(args ?? {})}`;
}

/**
 * Fetch-through cache with stale-while-revalidate.
 * @param {string} tool
 * @param {Record<string, unknown>} args
 * @param {() => Promise<any>} fetcher resolves the parsed tool payload
 * @returns {Promise<any>} the (possibly stale) cached value
 */
export function cachedCall(tool, args, fetcher) {
  return cachedCallMeta(tool, args, fetcher).then((m) => m.value);
}

/**
 * Like cachedCall, but also reports the freshness of the value that was
 * served (Date.now() when it was fetched upstream) — /api/bootstrap uses it
 * so clients can tell how old the ingredients of an answer are — and
 * whether the answer is a degraded last-good one (`stale: true`, the
 * outage path; the envelope adds `dataAsOf` from `at`).
 * @param {string} tool
 * @param {Record<string, unknown>} args
 * @param {() => Promise<any>} fetcher
 * @returns {Promise<{value: any, at: number, cached: boolean, stale: boolean}>}
 */
export function cachedCallMeta(tool, args, fetcher) {
  if (!isCacheable(tool)) {
    return fetcher().then((value) => ({ value, at: Date.now(), cached: false, stale: false }));
  }
  const key = cacheKey(tool, args);
  const entry = store.get(key);
  if (entry && pastMaxStale(entry)) {
    store.delete(key); // too old to present even as degraded — honest failure below
    if (!inflight.has(key)) flushMarks.delete(key);
  }
  const current = store.get(key);
  if (current && !current.flushedAt && Date.now() - current.at < TTL_MS[tool]) {
    return Promise.resolve({
      value: current.value,
      at: current.at,
      cached: true,
      stale: false,
    });
  }
  if (current && !current.flushedAt) {
    // Stale-while-revalidate: serve the aged value now, refresh silently.
    // This is routine on a HEALTHY bridge (every read past its TTL), so it
    // is NOT a degraded answer: `stale: true` is reserved for "the bridge
    // could not be reached" — the SPA turns it into the "Thunderbird isn't
    // answering" banner. An entry earns the flag only once a background
    // refresh actually failed because the bridge is unreachable: it is then
    // marked flushed, so the next access retries synchronously, serves the
    // last good value as `stale: true` while the bridge stays down, and
    // heals the moment it answers (no extra degraded read after recovery).
    void refresh(key, fetcher).catch((err) => {
      const aged = store.get(key);
      if (aged && !aged.flushedAt && servesStaleOnFailure(err)) {
        aged.flushedAt = Date.now();
      }
    });
    return Promise.resolve({
      value: current.value,
      at: current.at,
      cached: true,
      stale: false,
    });
  }
  if (current && current.flushedAt) {
    // Flushed (a write / mail change invalidated it): refresh SYNCHRONOUSLY
    // so the caller never sees the pre-change answer on a working bridge.
    // When the bridge is unreachable, serve the last good value as a
    // degraded answer instead of failing — the register keeps working
    // while the bridge is down; recovery replaces the value on the next
    // access (the same single-flight refresh).
    return refresh(key, fetcher, current.flushSeq ?? 0).then(
      (value) => ({ value, at: Date.now(), cached: false, stale: false }),
      (err) => {
        if (!servesStaleOnFailure(err)) throw err;
        return { value: current.value, at: current.at, cached: true, stale: true };
      },
    );
  }
  return refresh(key, fetcher, flushMarks.get(key) ?? 0).then((value) => ({
    value,
    at: Date.now(),
    cached: false,
    stale: false,
  }));
}

/**
 * Whether a cache entry's TOTAL age (since fetch) still allows serving it
 * as a degraded answer; entries past the cap are deleted on access.
 * @param {{at: number}} entry
 * @returns {boolean}
 */
function pastMaxStale(entry) {
  return Date.now() - entry.at > MAX_STALE_MS;
}

/** Bound cache memory over long uptimes: sweep expired entries and trim
 *  the oldest keys if arbitrary search queries push the store past the cap. */
function pruneStore() {
  for (const [k, entry] of store) {
    if (pastMaxStale(entry)) {
      store.delete(k);
      if (!inflight.has(k)) flushMarks.delete(k);
    }
  }
  if (store.size > MAX_STORE_ENTRIES) {
    const excess = store.size - MAX_STORE_ENTRIES;
    const keys = [...store.keys()];
    for (let i = 0; i < excess; i++) {
      const k = keys[i];
      store.delete(k);
      if (!inflight.has(k)) flushMarks.delete(k);
    }
  }
  if (flushMarks.size > MAX_STORE_ENTRIES * 2) {
    for (const k of flushMarks.keys()) {
      if (!store.has(k) && !inflight.has(k)) flushMarks.delete(k);
    }
  }
}

/**
 * Which fetch failures let a flushed entry answer from its last good
 * value: 'down' (no JSON-RPC server anywhere in the range / timeout) and
 * 'forbidden' (token rejected — a server is up but this sidecar cannot
 * talk to it) both mean the sidecar cannot know better; a tool-level
 * 'rpc' error is a VALID answer from a working server and must surface.
 * Fetchers that carry no kind (internal errors) also propagate.
 * @param {any} err
 * @returns {boolean}
 */
function servesStaleOnFailure(err) {
  return err?.kind === 'down' || err?.kind === 'forbidden';
}

/**
 * Single-flight fetch-and-store for one key.
 *
 * Write ordering (2026-12-14, the "mark read, then it turns unread again"
 * report): a fetch that STARTED before a flush answers pre-write data. It
 * must neither be joined by a post-flush caller (`notBefore` = the flush's
 * clock value) nor land in the store as a fresh entry — it is stored still
 * marked flushed, so the next read refetches. An older fetch finishing
 * after a newer one never overwrites it.
 * @param {string} key
 * @param {() => Promise<any>} fetcher
 * @param {number} [notBefore] only join an in-flight fetch started after this clock value
 * @returns {Promise<any>}
 */
function refresh(key, fetcher, notBefore = 0) {
  const existing = inflight.get(key);
  if (existing && existing.seq > notBefore) return existing.promise;
  const seq = ++clock;
  const slot = { seq, promise: /** @type {Promise<any>} */ (Promise.resolve()) };
  slot.promise = (async () => {
    try {
      const value = await fetcher();
      const current = store.get(key);
      if (!current || current.seq <= seq) {
        /** @type {{at: number, value: any, seq: number, flushedAt?: number, flushSeq?: number}} */
        const entry = { at: Date.now(), value, seq };
        const mark = flushMarks.get(key) ?? 0;
        if (mark > seq) {
          // Flushed while this fetch was in flight: keep the answer as a
          // last-good value, but never as a fresh one.
          entry.flushedAt = current?.flushedAt ?? Date.now();
          entry.flushSeq = mark;
        } else {
          flushMarks.delete(key);
        }
        store.set(key, entry);
        pruneStore();
      }
      return value;
    } finally {
      if (inflight.get(key) === slot) inflight.delete(key);
    }
  })();
  inflight.set(key, slot);
  return slot.promise;
}

/**
 * Mark one key flushed (entry and/or in-flight fetch).
 * @param {string} key
 */
function markFlushed(key) {
  const seq = ++clock;
  flushMarks.set(key, seq);
  const entry = store.get(key);
  if (entry) {
    if (!entry.flushedAt) entry.flushedAt = Date.now();
    entry.flushSeq = seq;
  }
}

/**
 * Keys of one tool across the store and the in-flight fetches.
 * @param {string} tool
 * @returns {Set<string>}
 */
function keysOf(tool) {
  const prefix = `${tool}::`;
  const keys = new Set();
  for (const key of store.keys()) if (key.startsWith(prefix)) keys.add(key);
  for (const key of inflight.keys()) if (key.startsWith(prefix)) keys.add(key);
  return keys;
}

/**
 * Invalidate every cache entry of one tool (called when the SSE poll detects a
 * mail change — search results and folder tallies may be stale from here on).
 * Entries are MARKED flushed, not deleted: on a working bridge the next
 * access refreshes synchronously (identical observable behavior to a
 * delete); on a bridge-down window the marked entry serves as the last
 * good answer with `stale: true` (outage-2026-11-28).
 * @param {string} tool
 */
export function flushTool(tool) {
  for (const key of keysOf(tool)) markFlushed(key);
}

/**
 * The parsed arguments behind one cache key (`tool::canonicalJson(args)`).
 * @param {string} key
 * @returns {Record<string, unknown>}
 */
export function argsFromKey(key) {
  const idx = key.indexOf('::');
  if (idx < 0) return {};
  try {
    const args = JSON.parse(key.slice(idx + 2));
    return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  } catch {
    return {};
  }
}

/**
 * Scope-aware flush (WP 4.2, journal-ready): invalidate every entry of one
 * tool whose arguments match a predicate — e.g. only the keys whose query was
 * scoped to the folder/account that actually changed. Marking semantics as
 * in flushTool. The predicate is guarded: a throwing or falsy answer KEEPS
 * the entry untouched (fail towards the conservative side).
 * @param {string} tool
 * @param {(args: Record<string, unknown>, key: string) => boolean} predicate
 */
export function flushWhere(tool, predicate) {
  for (const key of keysOf(tool)) {
    let drop = false;
    try {
      drop = predicate(argsFromKey(key), key) === true;
    } catch {
      drop = false;
    }
    if (drop) markFlushed(key);
  }
}

/**
 * Flush the mail-derived keys after a successful W1 write: search results,
 * the recent page and folder tallies can all change behind a move, a
 * read/flag change, a new folder or a filter run. Called from the
 * /api/tools/call handler BEFORE the answer is sent, so a client that
 * refetches on the write's heels cannot hit a stale entry.
 */
export function flushAfterWrite() {
  flushTool('searchMessages');
  flushTool('getRecentMessages');
  flushTool('listFolders');
}

/** Entries with tool name, age and degraded-serving state — no payloads
 *  (for /api/cache stats). `stale` = TTL-aged or flushed: the next access
 *  either refreshes or serves this entry as a degraded answer. */
export function cacheSnapshot() {
  const now = Date.now();
  const entries = [];
  for (const [key, entry] of store) {
    const tool = key.slice(0, key.indexOf('::'));
    const ttl = TTL_MS[key.slice(0, key.indexOf('::'))];
    entries.push({
      tool,
      ageMs: now - entry.at,
      stale: Boolean(entry.flushedAt) || now - entry.at >= ttl,
    });
  }
  entries.sort((a, b) => a.tool.localeCompare(b.tool) || a.ageMs - b.ageMs);
  return { size: store.size, entries };
}
