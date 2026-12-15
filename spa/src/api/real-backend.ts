/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Real backend: the sidecar, same-origin. Every MCP tool call goes
 * through POST /api/tools/call ({ name, arguments }) which answers
 * { ok: true, data } or { ok: false, error }; live changes arrive over
 * GET /events (SSE: hello / mail { unread, previous, ts } / heartbeats).
 * The COMMONPOST token never leaves the sidecar process — nothing here
 * authenticates, Cloudflare Access is the gate.
 */

import { PartialUpdateError } from "../stores/mail";
import { useSettingsStore } from "../stores/settings";
import type {
  CapabilityReport,
  MailBackend,
  AttachmentPayload,
  BodyChunk,
  ComposeTarget,
  CreateFolderResult,
  DraftFields,
  DraftResult,
  FilterRule,
  FilterRunResult,
  MessageHeaders,
  MessagePatch,
  MessageRef,
  MessageSource,
  PushBackend,
  RecentQuery,
  Recipient,
  SendFields,
  SendResult,
  UnsubscribeInfo,
  UpdateResult,
} from "./backend-interface";
import { fetchMessagePayload } from "./body-cache";
import {
  base64ToBytes,
  bytesToText,
  decodePart,
  extractAttachment,
  parseMimeParts,
} from "./mime";
import { createTabCoordinator, type TabCoordinator } from "./tab-coordination";
import type {
  Account,
  AddressBook,
  AttachmentInfo,
  BootstrapData,
  CalendarInfo,
  ContactDetail,
  ContactLine,
  ContactSearchResult,
  ContactSummary,
  DateRange,
  EventInfo,
  Folder,
  FolderKind,
  GroupRow,
  HealthInfo,
  MailEvent,
  MailEventCallback,
  MessageAuthentication,
  MessageDetail,
  MessageQuery,
  MessageSummary,
  SearchResult,
  TaskInfo,
} from "./types";

/** Every column the register page needs; the sidecar lets us ask for them. */
const ROW_FIELDS = [
  "date",
  "author",
  "recipients",
  "ccList",
  "subject",
  "read",
  "flagged",
  "tags",
  "preview",
] as const;

export type BackendErrorKind = "session" | "backend" | "tool";

export class BackendError extends Error {
  readonly retryable: boolean;
  readonly kind?: BackendErrorKind;
  constructor(message: string, retryable = false, kind?: BackendErrorKind) {
    super(message);
    this.name = "BackendError";
    this.retryable = retryable;
    this.kind = kind;
  }
}

/** The honest copy for the Access-session-expiry classification (outage
 *  2026-11-28, layer 4): the sidecar never saw the request — the edge's
 *  login page did. Exported so tests and surfaces pin the same string. */
export const SESSION_ERROR_TEXT =
  "Your session with the access gate expired — the sidecar never saw this request. " +
  "Open Letterfold in a new tab to sign in again.";

/**
 * True when the answer to an /api request is the access gate's login page,
 * not the sidecar. Primary signal: content-type text/html — the sidecar
 * answers every /api route with application/json and issues no redirects.
 * Secondary belt: fetch had to leave the origin to find the answer.
 * Known limit (documented, not engineered around): if the login redirect
 * answers without CORS headers the browser accepts, fetch throws TypeError
 * at the network layer — indistinguishable from a down sidecar, and the
 * error stays the retryable "unreachable" text. The production gate
 * echoes `access-control-allow-credentials: true`, so the classified
 * 200-with-HTML path is the one that fires in practice. `origin` is
 * injectable so the seam tests stay pure.
 */
export function isAccessLoginResponse(
  response: Response,
  origin = window.location.origin,
): boolean {
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (type.startsWith("text/html")) return true;
  return response.redirected && !response.url.startsWith(origin);
}

/**
 * The reader's honest voice for a failed raw-source read (download,
 * preview, save-all, .eml export, source viewer, inline images). Pure,
 * exported for the seam tests. The addon's known failure modes:
 * "Failed to read raw source" (no readable offline copy — Thunderbird
 * bug list: IMAP messages without one error out) and "Message has zero
 * size"; anything else passes through as the (already honest) text the
 * sidecar surfaced — but never raw JSON, which the sidecar no longer
 * produces for tool errors.
 */
export function rawSourceFailureText(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause ?? "");
  if (
    /failed to read raw source|zero size|no local copy|offline copy/i.test(text)
  ) {
    return (
      "Thunderbird has no readable copy of this message yet — the download may still be running. " +
      "Try again in a moment; if it keeps failing, open the message once in Thunderbird and retry."
    );
  }
  return text || "The message source could not be read.";
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: string;
  /** Stale-while-revalidate: the cached last-good answer served during a
   *  bridge-down window (sidecar cache.js). Honest marker — the register
   *  says "as of" when it renders stale data. */
  stale?: boolean;
  dataAsOf?: string;
}

async function call<T>(
  tool: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/api/tools/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: tool, arguments: args }),
    });
  } catch (cause) {
    throw new BackendError("The sidecar is unreachable from here.", true);
  }
  if (isAccessLoginResponse(response)) {
    throw new BackendError(SESSION_ERROR_TEXT, false, "session");
  }
  if (response.status === 502) {
    throw new BackendError(
      "The sidecar cannot reach Thunderbird right now.",
      true,
    );
  }
  let envelope: Envelope<T>;
  try {
    envelope = (await response.json()) as Envelope<T>;
  } catch {
    throw new BackendError(
      `The sidecar answered HTTP ${response.status} with no JSON.`,
      true,
    );
  }
  if (envelope.stale) {
    // Dynamic import: stores import the api at module load; going the other
    // way statically would cycle.
    const { useConnectionStore } = await import("../stores/connection");
    useConnectionStore().noteStaleRead(envelope.dataAsOf);
  }
  if (!envelope.ok) {
    const reason = envelope.error;
    throw new BackendError(
      typeof reason === "string" && reason
        ? reason
        : JSON.stringify(reason) || `The "${tool}" call failed on the sidecar.`,
    );
  }
  if (envelope.data === undefined || envelope.data === null) {
    throw new BackendError(`The "${tool}" call returned nothing.`);
  }
  return envelope.data;
}

/* ---- mappers: wire shapes → domain types (defensive, never trusting) ---- */

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function strArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

const FOLDER_KINDS: ReadonlySet<string> = new Set([
  "inbox",
  "sent",
  "drafts",
  "trash",
  "junk",
  "archive",
  "outbox",
  "folder",
  "savedsearch",
]);

function asFolderKind(value: unknown): FolderKind {
  const raw = str(value, "folder");
  return FOLDER_KINDS.has(raw) ? (raw as FolderKind) : "folder";
}

function mapAccount(raw: Record<string, unknown>, index: number): Account {
  const identities = Array.isArray(raw.identities)
    ? raw.identities
        .filter(
          (i): i is Record<string, unknown> =>
            typeof i === "object" && i !== null,
        )
        .map((i) => ({
          id: str(i.id),
          email: str(i.email),
          name: str(i.name),
          isDefault: bool(i.isDefault),
        }))
    : [];
  const email =
    identities.find((i) => i.isDefault)?.email ??
    identities[0]?.email ??
    str(raw.name);
  const displayName =
    identities.find((i) => i.isDefault)?.name ?? identities[0]?.name ?? "";
  return {
    id: str(raw.id),
    label: displayName || email || str(raw.name, "Account"),
    email,
    type: str(raw.type, "unknown"),
    colorIndex: index % ACCOUNT_PALETTE_SIZE,
    identities,
  };
}

function mapFolder(raw: Record<string, unknown>): Folder {
  return {
    path: str(raw.path),
    name: str(raw.name, "Folder"),
    kind: asFolderKind(raw.type),
    accountId: str(raw.accountId),
    total: num(raw.totalMessages),
    unread: num(raw.unreadMessages),
    depth: num(raw.depth),
    favorite: bool(raw.isFavorite),
  };
}

function mapSummary(raw: Record<string, unknown>): MessageSummary {
  const matched = Array.isArray(raw.matchedAttachments)
    ? raw.matchedAttachments
        .filter(
          (a): a is Record<string, unknown> =>
            typeof a === "object" && a !== null,
        )
        .map((a) => ({
          name: str(a.name ?? a.fileName ?? a.filename, "attachment"),
          size: typeof a.size === "number" && a.size > 0 ? a.size : undefined,
          contentType: str(a.contentType ?? a.mimeType) || undefined,
          part: str(a.part) || undefined,
        }))
    : undefined;
  const dupLocations = strArray(raw.dupLocations);
  return {
    id: str(raw.id),
    folderPath: str(raw.folderPath),
    subject: str(raw.subject, "(no subject)"),
    author: str(raw.author),
    recipients: str(raw.recipients),
    ccList: str(raw.ccList),
    date: str(raw.date),
    read: bool(raw.read),
    flagged: bool(raw.flagged),
    tags: strArray(raw.tags),
    preview: stripContentMarkers(str(raw.preview)),
    hasAttachments:
      typeof raw.hasAttachments === "boolean" ? raw.hasAttachments : undefined,
    ...(matched && matched.length > 0 ? { matchedAttachments: matched } : {}),
    ...(dupLocations.length > 0 ? { dupLocations } : {}),
  };
}

/**
 * The addon wraps free text (bodies, event titles, notes) in
 * `<email-content id="…">` markers. DOMPurify strips the tag for bodies, but
 * text rendered as plain text (agenda titles, contact notes) must be cleaned
 * at the mapper: unwrap the markers and trim the padding newlines.
 */
export function stripContentMarkers(text: string): string {
  return text
    .replace(/<email-content[^>]*>([\s\S]*?)<\/email-content[^>]*>/gi, "$1")
    .replace(/^\s*\n/, "")
    .replace(/\n\s*$/, "");
}

function mapAuthentication(
  raw: Record<string, unknown> | undefined,
): MessageAuthentication | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const auth: MessageAuthentication = {};
  if (raw.authservId !== undefined) auth.authservId = str(raw.authservId);
  if (raw.spf && typeof raw.spf === "object") {
    const spf = raw.spf as Record<string, unknown>;
    auth.spf = {
      result: str(spf.result, "unknown"),
      domain: str(spf.domain) || undefined,
    };
  }
  if (Array.isArray(raw.dkim)) {
    auth.dkim = raw.dkim
      .filter(
        (d): d is Record<string, unknown> =>
          typeof d === "object" && d !== null,
      )
      .map((d) => ({
        result: str(d.result, "unknown"),
        domain: str(d.domain) || undefined,
      }));
  }
  if (raw.dmarc && typeof raw.dmarc === "object") {
    const dmarc = raw.dmarc as Record<string, unknown>;
    auth.dmarc = {
      result: str(dmarc.result, "unknown"),
      domain: str(dmarc.domain) || undefined,
    };
  }
  return auth;
}

function mapAttachments(raw: unknown): AttachmentInfo[] {
  if (!Array.isArray(raw)) return [];
  return (
    raw
      .filter(
        (a): a is Record<string, unknown> =>
          typeof a === "object" && a !== null,
      )
      // commonpost v0.29.0 marks inline (pasted/cid) parts isInline: true —
      // they belong to the body, not the downloadable attachment list, so
      // they must not show up as attachments, join Save-all, or duplicate
      // on forward. isInline false/omitted (older add-ons) keeps the entry.
      .filter((a) => a.isInline !== true)
      .map((a) => ({
        name: str(a.name ?? a.fileName ?? a.filename, "attachment"),
        size: typeof a.size === "number" && a.size > 0 ? a.size : undefined,
        contentType: str(a.contentType ?? a.mimeType) || undefined,
        part: str(a.part) || undefined,
      }))
  );
}

/**
 * Map one addon getMessage/getMessages answer onto MessageDetail. The
 * requested wire format rides along because the answer itself cannot say
 * what happened: `bodyIsHtml` distinguishes raw HTML from everything else,
 * but a non-HTML body is the addon's RAW PLAIN TEXT when "html" was asked
 * (verified live 2026-11-26: a plain draft answers bodyIsHtml:false) and
 * the addon's markdown CONVERSION when "markdown" was asked. Collapsing
 * both to "markdown" (the old mapping) misrendered plain mail through GFM
 * and — worse — broke WP 5.3's format lock: compose detects a plain-text
 * draft via bodyFormat === "text", so a Thunderbird-authored text draft
 * reopened live came back as "markdown" and the update sent isHtml:true.
 * Pure + exported for the seam tests.
 */
export function mapDetail(
  raw: Record<string, unknown>,
  requested: "html" | "markdown" = "html",
): MessageDetail {
  const bodyFormat: MessageDetail["bodyFormat"] =
    raw.bodyIsHtml === true && typeof raw.body === "string"
      ? "html"
      : requested === "markdown"
        ? "markdown"
        : "text";
  return {
    id: str(raw.id),
    folderPath: str(raw.folderPath),
    subject: str(raw.subject, "(no subject)"),
    author: str(raw.author),
    recipients: str(raw.recipients),
    ccList: str(raw.ccList),
    date: str(raw.date),
    tags: strArray(raw.tags),
    body: stripContentMarkers(str(raw.body)),
    bodyFormat,
    attachments: mapAttachments(raw.attachments),
    authentication: mapAuthentication(
      raw.authentication as Record<string, unknown> | undefined,
    ),
    bodyTruncated: bool(raw.bodyTruncated),
    nextBodyOffset:
      typeof raw.nextBodyOffset === "number" && raw.nextBodyOffset > 0
        ? raw.nextBodyOffset
        : undefined,
    bodyTotalChars:
      typeof raw.bodyTotalChars === "number" ? raw.bodyTotalChars : undefined,
  };
}

/* ---- W2 drafts (Round 3, Stage 3): the addon's draft-save answer ---- */

function mapDraftResult(data: Record<string, unknown>): DraftResult {
  const result: DraftResult = { success: bool(data.success) };
  if (!result.success) {
    throw new BackendError(str(data.error) || "The draft could not be saved.");
  }
  if (typeof data.messageId === "string" && data.messageId)
    result.messageId = data.messageId;
  if (typeof data.folderPath === "string" && data.folderPath)
    result.folderPath = data.folderPath;
  for (const field of [
    "from",
    "to",
    "cc",
    "bcc",
    "subject",
    "warning",
  ] as const) {
    const value = data[field];
    if (typeof value === "string" && value) result[field] = value;
  }
  return result;
}

/* The account color palette lives here so mock and real agree. */
export const ACCOUNT_PALETTE_SIZE = 6;

/* ---- Phase 4 mappers ---- */

function mapAddressBook(raw: Record<string, unknown>): AddressBook {
  return {
    id: str(raw.addressBookId),
    name: str(raw.name, "Address book"),
    readOnly: bool(raw.readOnly),
    isDefault: bool(raw.default),
  };
}

function mapContactLine(value: unknown, typeFallback: string): ContactLine[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (v): v is Record<string, unknown> => typeof v === "object" && v !== null,
    )
    .map((v) => ({
      type: str(v.type, typeFallback),
      value: str(
        v.value ??
          v.number ??
          v.address ??
          [v.street, v.city, v.postalCode, v.country]
            .filter(Boolean)
            .join(", "),
      ),
    }))
    .filter((line) => line.value !== "");
}

function mapContactSummary(raw: Record<string, unknown>): ContactSummary {
  const emails = mapContactLine(raw.emails, "email");
  return {
    id: str(raw.id),
    addressBookId: str(raw.addressBookId),
    displayName: str(
      raw.displayName ??
        [raw.firstName, raw.lastName].filter(Boolean).join(" "),
      "(unnamed)",
    ),
    email: str(raw.email) || emails[0]?.value || "",
    organization: str(raw.organization),
  };
}

function mapContactDetail(raw: Record<string, unknown>): ContactDetail {
  const base = mapContactSummary(raw);
  return {
    ...base,
    firstName: str(raw.firstName),
    lastName: str(raw.lastName),
    emails: mapContactLine(raw.emails, "email"),
    phones: mapContactLine(raw.phones, "phone"),
    addresses: mapContactLine(raw.addresses, "address"),
    title: str(raw.title),
    note: stripContentMarkers(str(raw.note)),
    birthday: str(raw.birthday),
    addressBookName: str(raw.addressBook, "Address book"),
  };
}

function mapCalendar(
  raw: Record<string, unknown>,
  index: number,
): CalendarInfo {
  return {
    id: str(raw.id),
    name: str(raw.name, "Calendar"),
    readOnly: bool(raw.readOnly),
    disabled: bool(raw.disabled),
    supportsEvents:
      raw.supportsEvents === undefined ? true : bool(raw.supportsEvents),
    supportsTasks: bool(raw.supportsTasks),
    colorIndex: index % ACCOUNT_PALETTE_SIZE,
  };
}

function mapEvent(raw: Record<string, unknown>): EventInfo {
  const start = str(raw.startDate ?? raw.start);
  const end = str(raw.endDate ?? raw.end);
  const statusRaw = str(raw.status).toLowerCase();
  const status: EventInfo["status"] | undefined =
    statusRaw === "tentative" ||
    statusRaw === "confirmed" ||
    statusRaw === "cancelled"
      ? (statusRaw as EventInfo["status"])
      : undefined;
  const showAsRaw = str(raw.showAs ?? raw.freeBusy).toLowerCase();
  const showAs: EventInfo["showAs"] | undefined =
    showAsRaw === "busy" || showAsRaw === "free"
      ? (showAsRaw as EventInfo["showAs"])
      : undefined;
  const reminders = Array.isArray(raw.reminders)
    ? raw.reminders.filter(
        (r): r is number => typeof r === "number" && Number.isFinite(r),
      )
    : undefined;
  return {
    id: str(raw.id),
    calendarId: str(raw.calendarId),
    calendarName: str(raw.calendarName),
    title: stripContentMarkers(str(raw.title, "(untitled)")),
    startDate: start,
    endDate: end || start,
    // date-only (or midnight-to-midnight UTC) rows are all-day
    allDay:
      raw.allDay === undefined
        ? /T00:00:00/.test(start) && start === end
        : bool(raw.allDay),
    location: stripContentMarkers(str(raw.location)),
    isRecurring: bool(raw.isRecurring),
    ...(status ? { status } : {}),
    ...(showAs ? { showAs } : {}),
    ...(reminders && reminders.length > 0 ? { reminders } : {}),
  };
}

function mapTask(raw: Record<string, unknown>): TaskInfo {
  return {
    id: str(raw.id),
    calendarId: str(raw.calendarId),
    title: stripContentMarkers(str(raw.title, "(untitled)")),
    dueDate: str(raw.dueDate),
    completed: bool(raw.completed),
    priority: typeof raw.priority === "number" ? raw.priority : undefined,
  };
}

/**
 * The default register view (no text, no scope, no filter) is bounded to the
 * last 14 days — an unbounded all-account search walks the whole ~10k-message
 * corpus (~2.5 s of header enumeration + per-row MIME decode on TB's main
 * thread, Round-2 deep-dive), while the date filter rejects rows before they
 * are built (~0.2 s). Explicit text/scope/filter queries keep full-corpus
 * behavior.
 *
 * The timestamp is floored to the hour so that identical arguments — and
 * therefore identical sidecar cache keys and /api/bootstrap `recent`
 * prewarm coverage — stay stable within the hour. The sync with the
 * sidecar's `recentStartDate` (sidecar/src/recent-query.js) is ENFORCED
 * by the computed-value test in tests/query-args.spec.ts (WP 4.4) —
 * not by comment discipline.
 */
export function recentQueryArguments(now = Date.now()): string {
  return new Date(
    Math.floor((now - 14 * 86_400_000) / 3_600_000) * 3_600_000,
  ).toISOString();
}

/** Floor an ISO instant to the hour — user ranges stay cache-stable within
 *  the hour (the same rule the default view's formula applies). */
export function floorToHour(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return recentQueryArguments();
  return new Date(Math.floor(time / 3_600_000) * 3_600_000).toISOString();
}

/** Map a DateRange onto the wire's startDate/endDate pair. "default" keeps
 *  the frozen 14-day formula; "all" omits both args (full-corpus walk);
 *  presets are computed from now and hour-floored. */
export function dateRangeToArgs(
  range: DateRange,
  now = Date.now(),
): { startDate?: string; endDate?: string } {
  if (range === "default" || range === undefined)
    return { startDate: recentQueryArguments(now) };
  if (range === "all") return {};
  const DAY = 86_400_000;
  if (range === "today") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const end = new Date(now);
    end.setHours(24, 0, 0, 0);
    return {
      startDate: floorToHour(start.toISOString()),
      endDate: floorToHour(end.toISOString()),
    };
  }
  if (range === "7d" || range === "30d") {
    const days = range === "7d" ? 7 : 30;
    return { startDate: floorToHour(new Date(now - days * DAY).toISOString()) };
  }
  if (range === "month") {
    const start = new Date(now);
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    return { startDate: floorToHour(start.toISOString()) };
  }
  // A custom { start, end } range — hour-floored on both ends.
  const args: { startDate?: string; endDate?: string } = {};
  if (range.start) args.startDate = floorToHour(range.start);
  if (range.end) args.endDate = floorToHour(range.end);
  return args;
}

/**
 * WP 4.4: unscoped typed queries still get a `startDate` bound so the
 * full-corpus walk (~2.5 s of header enumeration) stays opt-in — the
 * explicit "All time" range remains the only way to ask for it. The bound
 * defaults wide (a year: beyond any realistic register window) and is
 * hour-floored so repeated keystroke queries share one sidecar cache key
 * within the hour. Scoped typed queries (settings.searchScope or an
 * explicit folder chip) carry `folderPath` instead and stay unbounded —
 * a folder walk is cheap by construction.
 */
export const TYPED_QUERY_MAX_DAYS = 365;

/** The wide unscoped-typed-query bound, hour-floored. Pure + exported. */
export function typedQueryStartDate(now = Date.now()): string {
  return new Date(
    Math.floor((now - TYPED_QUERY_MAX_DAYS * 86_400_000) / 3_600_000) *
      3_600_000,
  ).toISOString();
}

/**
 * Single choke-point builder for every searchMessages/countOnly call —
 * pure, exported for the cache-key tripwire tests (WP 1.3/1.8). The
 * default-view branch MUST stay byte-identical to the sidecar's
 * `recentQueryArgs()` (sidecar/src/recent-query.js, enforced by the
 * computed-value sync test in tests/query-args.spec.ts) or bootstrap
 * prewarm and the default view diverge into two cache entries.
 */
export function searchArgs(query: MessageQuery): Record<string, unknown> {
  const args: Record<string, unknown> = {
    query: query.text ?? "",
    maxResults: query.maxResults ?? 50,
    offset: query.offset ?? 0,
  };
  const isDefaultView =
    !query.text &&
    !query.scopeFolder &&
    !query.unreadOnly &&
    !query.flaggedOnly &&
    !query.searchBody &&
    !query.tag &&
    !query.attachmentName &&
    !query.attachmentType &&
    !query.groupBy;
  const isGrouped = query.groupBy === "sender" || query.groupBy === "thread";
  // fields is not allowed with groupBy; explicit queries additionally ask
  // for dupLocations (WP 1.6). The default view keeps ROW_FIELDS so its
  // cache key stays byte-identical to the prewarmed bootstrap entry.
  if (isGrouped) {
    args.groupBy = query.groupBy;
  } else if (isDefaultView) {
    args.fields = [...ROW_FIELDS];
  } else {
    args.fields = [...ROW_FIELDS, "dupLocations"];
  }
  if (query.scopeFolder) args.folderPath = query.scopeFolder;
  if (query.unreadOnly) args.unreadOnly = true;
  if (query.flaggedOnly) args.flaggedOnly = true;
  // Attachment filters win over body search — the addon refuses the pair.
  if (query.attachmentName) {
    args.attachmentName = query.attachmentName;
  } else if (query.attachmentType) {
    args.attachmentType =
      query.attachmentType === "pdf" ? "application/pdf" : "image/";
  } else if (query.searchBody) {
    args.searchBody = true;
  }
  if (query.tag) args.tag = query.tag;
  const range = query.dateRange ?? "default";
  if (range === "default") {
    if (isDefaultView) args.startDate = recentQueryArguments();
    // WP 4.4: unscoped typed (entries-mode) queries stay date-bounded so
    // the full-corpus walk stays opt-in; scoped queries carry folderPath
    // and are cheap as-is. Grouped modes keep their previous behavior.
    else if (!isGrouped && !query.scopeFolder && query.text) {
      args.startDate = typedQueryStartDate();
    }
  } else {
    Object.assign(args, dateRangeToArgs(range));
  }
  return args;
}

/** Map one grouped-search row (live capture, v0.26.1) onto a GroupRow.
 *  Sender rows: { sender, latestSubject, … }; thread rows:
 *  { subject, lastAuthor, … }. */
function mapGroupRow(
  raw: Record<string, unknown>,
  kind: "sender" | "thread",
): GroupRow {
  return {
    kind,
    label: str(raw.sender ?? raw.subject, "(unknown)"),
    detail: str(kind === "sender" ? raw.latestSubject : raw.lastAuthor),
    count: num(raw.count),
    unread: num(raw.unread),
    latestId: str(raw.latestId),
    latestFolderPath: str(raw.latestFolderPath),
    latestDate: str(raw.lastDate ?? raw.latestDate),
    firstDate: str(raw.firstDate),
  };
}

/** Sibling of mapSearchEnvelope for groupBy answers (WP 1.5). */
function mapGroupEnvelope(
  data: Record<string, unknown>,
  fallbackLimit: number,
  kind: "sender" | "thread",
): SearchResult {
  const rows = Array.isArray(data.groups)
    ? data.groups.filter(
        (g): g is Record<string, unknown> =>
          typeof g === "object" && g !== null,
      )
    : [];
  const warning = str(data.warning) || undefined;
  const incomplete = data.incomplete === true ? true : undefined;
  return {
    messages: [],
    groups: rows.map((row) => mapGroupRow(row, kind)),
    totalMatches: num(data.totalGroups ?? data.totalMatches, rows.length),
    offset: num(data.offset),
    limit: num(data.limit, fallbackLimit),
    hasMore: bool(data.hasMore),
    ...(warning ? { warning } : {}),
    ...(incomplete ? { incomplete } : {}),
  };
}

/**
 * The countOnly variant (WP 1.8): fields is an invalid combo with
 * countOnly, so the builder strips them and pins a 1-row page. Pure,
 * exported for the seam tests.
 */
export function countArgs(query: MessageQuery): Record<string, unknown> {
  const base = searchArgs(query);
  const args: Record<string, unknown> = {
    query: base.query,
    maxResults: 1,
    offset: 0,
    countOnly: true,
  };
  for (const key of [
    "folderPath",
    "unreadOnly",
    "flaggedOnly",
    "searchBody",
    "startDate",
    "endDate",
    "tag",
    "attachmentName",
    "attachmentType",
  ] as const) {
    if (base[key] !== undefined) args[key] = base[key];
  }
  return args;
}

/** Rows/envelope shared by searchMessages, getThread and bootstrap.recent. */
function mapSearchEnvelope(
  data: Record<string, unknown>,
  fallbackLimit: number,
): SearchResult {
  const rows = Array.isArray(data.messages)
    ? data.messages.filter(
        (m): m is Record<string, unknown> =>
          typeof m === "object" && m !== null,
      )
    : [];
  const warning = str(data.warning) || undefined;
  const incomplete = data.incomplete === true ? true : undefined;
  return {
    messages: rows.map(mapSummary),
    totalMatches: num(data.totalMatches, rows.length),
    offset: num(data.offset),
    limit: num(data.limit, fallbackLimit),
    hasMore: bool(data.hasMore),
    ...(warning ? { warning } : {}),
    ...(incomplete ? { incomplete } : {}),
  };
}

/* ---- Tier 1 reader: raw headers + List-Unsubscribe (WP 2.2/2.3) ---- */

/**
 * Parse the List-Unsubscribe routes out of a raw header block. Tolerates
 * the comma/space separated `<url>` forms and the List-Unsubscribe-Post
 * one-click declaration. Pure, exported — the mock uses it for parity.
 */
export function parseUnsubscribeInfo(
  headers: string,
): UnsubscribeInfo | undefined {
  if (!headers) return undefined;
  const unfold = headers.replace(/\r?\n[ \t]+/g, " ");
  const headerValue = (name: string): string | undefined => {
    const match = unfold.match(new RegExp(`^${name}:\\s*(.*)$`, "im"));
    return match?.[1]?.trim();
  };
  const list = headerValue("List-Unsubscribe");
  const post = headerValue("List-Unsubscribe-Post");
  if (!list && !post) return undefined;
  const info: UnsubscribeInfo = {};
  if (post && /List-Unsubscribe\s*=\s*One-Click/i.test(post))
    info.oneClick = true;
  for (const match of list?.matchAll(/<(mailto:[^>]+|https?:\/\/[^>]+)>/gi) ??
    []) {
    const url = match[1]!;
    if (/^mailto:/i.test(url)) info.mailto ??= url;
    else info.https ??= url;
  }
  return info.mailto || info.https || info.oneClick ? info : undefined;
}

/** Map one `getMessages headersOnly` answer onto MessageHeaders. */
function mapHeaders(row: Record<string, unknown>): MessageHeaders {
  const headers = str(row.headers);
  return { headers, unsubscribe: parseUnsubscribeInfo(headers) };
}

/* ---- W1 organize (Round 3): the write tier ---- */

/** updateMessage takes one folderPath per call — group by source folder,
 *  and never more than 50 ids per call (addon + IMAP comfort limit). */
function groupByFolder(items: MessageRef[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const ids = groups.get(item.folderPath) ?? [];
    if (ids.length === 0) groups.set(item.folderPath, ids);
    if (!ids.includes(item.id)) ids.push(item.id);
  }
  return groups;
}

/** A moved+tagged single call can drop tags on IMAP copies; the UI never
 *  mixes the two — and the builder refuses it outright for callers.
 *  trash (WP 7.2) is schema-exclusive with moveTo for the same reason.
 *  Exported pure for the seam tests (WP 4.1/7.2). */
export function patchOf(patch: MessagePatch): Record<string, unknown> {
  const tagsRequested =
    (patch.addTags?.length ?? 0) > 0 || (patch.removeTags?.length ?? 0) > 0;
  if (patch.moveTo !== undefined && patch.trash !== undefined) {
    throw new BackendError(
      "trash and moveTo are mutually exclusive — pick one destination.",
    );
  }
  if (
    (patch.moveTo !== undefined || patch.trash !== undefined) &&
    tagsRequested
  ) {
    throw new BackendError(
      "Tags and a move must not be combined in one call — apply them separately.",
    );
  }
  const args: Record<string, unknown> = {};
  if (patch.read !== undefined) args.read = patch.read;
  if (patch.flagged !== undefined) args.flagged = patch.flagged;
  if (patch.moveTo !== undefined) args.moveTo = patch.moveTo;
  if (patch.trash !== undefined) args.trash = patch.trash;
  if (patch.addTags?.length) args.addTags = patch.addTags;
  if (patch.removeTags?.length) args.removeTags = patch.removeTags;
  return args;
}

/** Single-call per chunk limit; the addon handles up to a folder's worth,
 *  50 keeps each round-trip snappy on slow IMAP links. */
const UPDATE_CHUNK = 50;

/* ---- W2 drafts composer (Round 3, Stage 3) ----
 * All three calls file into the identity's Drafts folder — never sent.
 * Bodies pass as HTML (isHtml: true): the editor's output is the draft's
 * content. saveDraft keeps its format once created, so a plain-text draft
 * edited here would keep text format — Letterfold drafts are HTML from the
 * first save, and updates carry keepQuote per call site (see below). */

/** Recipient header for a field — undefined fields are omitted entirely
 *  (the addon keeps omitted fields on the draftId update path). */
function recipientsHeader(recipients?: Recipient[]): string | undefined {
  if (recipients === undefined) return undefined;
  return recipients
    .filter((r) => r.email)
    .map((r) =>
      r.name && r.name !== r.email ? `${r.name} <${r.email}>` : r.email,
    )
    .join(", ");
}

/** Pure wire-shape builder for saveDraft (exported for the composer tests,
 *  WP 5.1/5.3). Wire facts from the live inputSchema (v0.26.1):
 *  - attachments: inline objects { name, contentType?, base64 } (≤ 20);
 *  - keepAttachments (default true) — with draftId new attachments are
 *    ADDED to the draft's existing set, so a full-replace save must send
 *    keepAttachments: false alongside the complete list (WYSIWYG);
 *  - isHtml defaults FALSE on the addon: sent only when true. A plain-text
 *    draft's first save omits it (→ text format), and updates of a text
 *    draft send none ("the draft keeps its format" per the schema).
 * @param fields the composer fields
 * @param draftId present on the update path
 * @param keepQuote true replaces only the typed text (autosave)
 */
export function draftCallArgs(
  fields: DraftFields,
  draftId: string | undefined,
  keepQuote: boolean,
): Record<string, unknown> {
  const to = recipientsHeader(fields.to);
  const cc = recipientsHeader(fields.cc);
  const bcc = recipientsHeader(fields.bcc);
  const attachments = fields.attachments ?? [];
  const replacingAttachments =
    Boolean(draftId) && fields.attachments !== undefined;
  return {
    ...(to !== undefined ? { to } : {}),
    ...(cc !== undefined ? { cc } : {}),
    ...(bcc !== undefined ? { bcc } : {}),
    ...(fields.subject !== undefined ? { subject: fields.subject } : {}),
    ...(fields.body !== undefined
      ? { body: fields.body, ...(fields.isHtml ? { isHtml: true } : {}) }
      : {}),
    ...(fields.from ? { from: fields.from } : {}),
    ...(attachments.length > 0
      ? {
          attachments: attachments.map((a) => ({
            name: a.name,
            ...(a.contentType ? { contentType: a.contentType } : {}),
            base64: a.content,
          })),
        }
      : {}),
    ...(replacingAttachments ? { keepAttachments: false } : {}),
    // keepQuote true (default): with draftId the addon replaces only the
    // typed text and keeps cite line, quote and signature — the autosave
    // of a reply/forward draft. false: full body replace (WYSIWYG).
    ...(draftId ? { draftId, keepQuote } : {}),
  };
}

async function saveDraftCall(
  fields: DraftFields,
  draftId: string | undefined,
  keepQuote: boolean,
): Promise<DraftResult> {
  const data = await call<Record<string, unknown>>(
    "saveDraft",
    draftCallArgs(fields, draftId, keepQuote),
  );
  return mapDraftResult(data);
}

/** Pure wire-shape builder for sendMail (exported for the composer tests,
 *  WP 7.1 — mirrors draftCallArgs). Wire facts from the LIVE inputSchema
 *  (v0.26.1, confirmed at the Tier 3 gate flip, 2026-11-25):
 *  - to, subject and body are REQUIRED; `to` is one comma-joined string
 *    (saveDraft's header convention);
 *  - isHtml defaults FALSE on the addon — the composer body is HTML, so it
 *    is always sent;
 *  - skipReview defaults FALSE, which opens Thunderbird's compose window
 *    for review on the host. Direct send — the decided feature (WP 3.6) —
 *    passes the flag explicitly; the addon honors it only while its
 *    Send-Safety block ("Block skipReview") is off, which the flip set.
 *  - attachments: inline objects { name, contentType?, base64 } (≤ 20);
 *    the schema's file-path string form is never sent;
 *  - dryRun exists for a validation-only pass (unused for now);
 *  - the schema also accepts `content` as an older alias of `base64`.
 * @param fields the composer fields
 */
export function sendCallArgs(fields: SendFields): Record<string, unknown> {
  const to = recipientsHeader(fields.to);
  const cc = recipientsHeader(fields.cc);
  const bcc = recipientsHeader(fields.bcc);
  return {
    ...(to ? { to } : {}),
    ...(cc ? { cc } : {}),
    ...(bcc ? { bcc } : {}),
    subject: fields.subject,
    body: fields.body,
    isHtml: fields.isHtml ?? true,
    skipReview: true,
    ...(fields.attachments?.length
      ? {
          attachments: fields.attachments.map((a) => ({
            name: a.name,
            ...(a.contentType ? { contentType: a.contentType } : {}),
            base64: a.content,
          })),
        }
      : {}),
    ...(fields.from ? { from: fields.from } : {}),
  };
}

/** Pure tool mapping for the Discarded empties (exported for the seam
 *  tests, WP 7.3). Live schema (v0.26.1, confirmed at the Tier 3 gate
 *  flip): emptyTrash/emptyJunk take an OPTIONAL accountId — and an
 *  OMITTED accountId empties every accessible account's folder. The UI
 *  scope is always one folder, so the folder's account must resolve;
 *  this builder refuses rather than ever produce the blanket default.
 * @param kind the folder kind ("trash" | "junk" — anything else refuses)
 * @param accountId the folder's account, resolved by the caller
 */
export function emptyCallArgs(
  kind: string,
  accountId: string | undefined,
): { tool: "emptyTrash" | "emptyJunk"; args: Record<string, unknown> } {
  const tool =
    kind === "trash" ? "emptyTrash" : kind === "junk" ? "emptyJunk" : null;
  if (!tool) {
    throw new BackendError("Only Trash or Junk can be emptied.");
  }
  if (!accountId) {
    throw new BackendError(
      "The folder's account could not be resolved — refusing to empty.",
    );
  }
  return { tool, args: { accountId } };
}

async function replyDraftCall(
  target: ComposeTarget,
  fields: DraftFields,
  replyAll: boolean,
): Promise<DraftResult> {
  const data = await call<Record<string, unknown>>("replyToMessage", {
    messageId: target.id,
    folderPath: target.folderPath,
    body: fields.body ?? "",
    replyAll: replyAll || undefined,
    mode: "draft",
    isHtml: true,
    from: fields.from || undefined,
    to: recipientsHeader(fields.to) || undefined,
    cc: recipientsHeader(fields.cc) || undefined,
    bcc: recipientsHeader(fields.bcc) || undefined,
  });
  return mapDraftResult(data);
}

async function forwardDraftCall(
  target: ComposeTarget,
  fields: DraftFields,
): Promise<DraftResult> {
  const data = await call<Record<string, unknown>>("forwardMessage", {
    messageId: target.id,
    folderPath: target.folderPath,
    body: fields.body ?? "",
    mode: "draft",
    isHtml: true,
    from: fields.from || undefined,
    to: recipientsHeader(fields.to) || undefined,
    cc: recipientsHeader(fields.cc) || undefined,
    bcc: recipientsHeader(fields.bcc) || undefined,
  });
  return mapDraftResult(data);
}

export function createRealBackend(): MailBackend {
  const listeners = new Set<MailEventCallback>();
  /** WP 2.12: connection-state registry — shares the mail stream with a
   *  JOINT close condition (the source closes only when both registries
   *  are empty), so the second registry can neither leak the stream nor
   *  close it under live subscribers. */
  const connectionListeners = new Set<(up: boolean) => void>();
  /** WP 4.6: only the elected tab owns an EventSource; the rest are fed
   *  by its BroadcastChannel rebroadcast. */
  let source: EventSource | null = null;
  let coordinator: TabCoordinator | null = null;

  /** The normalized connect-time hello (WP 4.7 fields included). Pure and
   *  idempotent — the leader and its followers both pass through here. */
  function helloEventOf(payload: MailEvent): MailEvent {
    return {
      unread: payload.unread,
      previous: payload.unread,
      ts: payload.ts,
      isHello: true,
      ...(typeof payload.pollMs === "number" ? { pollMs: payload.pollMs } : {}),
      ...(payload.pollError !== undefined
        ? { pollError: payload.pollError }
        : {}),
    };
  }

  function feedHello(payload: MailEvent) {
    const event = helloEventOf(payload);
    for (const listener of listeners) listener(event);
  }

  function feedMail(payload: MailEvent) {
    for (const listener of listeners) listener(payload);
  }

  function feedConnection(up: boolean) {
    for (const cb of connectionListeners) cb(up);
  }

  /** One shared EventSource for both registries — opened by the leader
   *  tab only (WP 4.6); followers receive rebroadcasts instead. */
  function ensureCoordination() {
    if (coordinator) return;
    coordinator = createTabCoordinator({
      openStream() {
        source = new EventSource("/events");
        source.addEventListener("hello", (event) => {
          // The sidecar's authoritative global unread seeds the folio at
          // connect time (folder tallies alone would undercount until the
          // first mail event). `isHello` lets the store skip the refresh
          // burst — a hello is not a change (Round-2 perf).
          try {
            const payload = JSON.parse(
              (event as MessageEvent).data,
            ) as MailEvent;
            coordinator?.broadcastEvent("hello", payload);
            feedHello(payload);
          } catch {
            /* malformed hello — the next mail event re-syncs us */
          }
        });
        source.addEventListener("mail", (event) => {
          try {
            const payload = JSON.parse(
              (event as MessageEvent).data,
            ) as MailEvent;
            coordinator?.broadcastEvent("mail", payload);
            feedMail(payload);
          } catch {
            /* a malformed event is dropped; the next one re-syncs us */
          }
        });
        // WP 2.12: the browser owns reconnects (the server sends `retry:`);
        // the banner only says what is true — down on error, up on every
        // (re)open. WP 4.6: the leader shares both with the followers.
        source.onopen = () => {
          coordinator?.broadcastState(true);
          feedConnection(true);
        };
        source.onerror = () => {
          coordinator?.broadcastState(false);
          feedConnection(false);
        };
      },
      closeStream() {
        source?.close();
        source = null;
      },
      onLedEvent(channel, payload) {
        if (channel === "hello") feedHello(payload as MailEvent);
        else feedMail(payload as MailEvent);
      },
      onLedState(up) {
        feedConnection(up);
      },
    });
  }

  /** Joint close: when both registries are empty, this tab leaves the
   *  election (bye + stream close) — a waiting peer promotes at once. */
  function maybeDisposeCoordination() {
    if (listeners.size === 0 && connectionListeners.size === 0) {
      coordinator?.dispose();
      coordinator = null;
      source = null;
    }
  }

  /* ---- Stage 2: read-for-export (.eml source, attachment bytes) ---- */

  /** One-entry cache of the paged raw source: a mail with several
   *  attachments pages the source once, not once per attachment. */
  let rawCache: { key: string; bytes: Uint8Array } | null = null;

  /**
   * Page the message's raw RFC 2822 source (`getMessage rawSource`,
   * `rawEncoding: "base64"` for exact bytes — 200 000 chars max per call,
   * `bodyOffset` advances; with base64 every page starts and ends on a
   * 4-character group, so pages concatenate before one decode).
   *
   * Failures arrive in the app's own voice (honest text + retry hint),
   * never as a raw JSON or addon-internal dump: the addon answers
   * "Failed to read raw source" when Thunderbird has no readable offline
   * copy of an IMAP message (owner-reported PDF download failure,
   * 2026-11-26) — that state can heal on its own, so the copy says so.
   */
  async function pagedRawSource(
    id: string,
    folderPath: string,
  ): Promise<Uint8Array> {
    const key = `${folderPath}\n${id}`;
    if (rawCache && rawCache.key === key) return rawCache.bytes;
    const chunks: string[] = [];
    let offset = 0;
    let guard = 0;
    try {
      while (guard++ < 250) {
        const data = await call<Record<string, unknown>>("getMessage", {
          messageId: id,
          folderPath,
          rawSource: true,
          rawEncoding: "base64",
          maxBodyChars: 200_000,
          ...(offset > 0 ? { bodyOffset: offset } : {}),
        });
        // The addon wraps free text — the raw source too — in <email-content>
        // markers; their TAG LETTERS are valid base64 alphabet, so they must be
        // unwrapped per page before stripping whitespace (learned live).
        chunks.push(
          stripContentMarkers(str(data.rawSource ?? data.body)).replace(
            /\s+/g,
            "",
          ),
        );
        const next =
          typeof data.nextBodyOffset === "number"
            ? data.nextBodyOffset
            : undefined;
        if (!bool(data.bodyTruncated) || next === undefined || next <= offset)
          break;
        offset = next;
      }
    } catch (cause) {
      throw new BackendError(rawSourceFailureText(cause), true);
    }
    let joined = chunks.join("");
    // A trailing group of 1 can only come from a corrupt page — drop it.
    const overhang = joined.length % 4;
    if (overhang === 1) joined = joined.slice(0, -1);
    const bytes = base64ToBytes(joined);
    rawCache = { key, bytes };
    return bytes;
  }

  /* ---- browser web-push (Phase 4) ---- */

  function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
    const padding = "=".repeat((4 - (base64.length % 4)) % 4);
    const base64Url = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(base64Url);
    const output = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    return output;
  }

  const push: PushBackend = {
    isSupported() {
      return (
        typeof window !== "undefined" &&
        "serviceWorker" in navigator &&
        "PushManager" in window &&
        "Notification" in window
      );
    },

    async getPublicKey() {
      try {
        const response = await fetch("/push/public-key");
        const payload = (await response.json()) as {
          ok?: boolean;
          publicKey?: string | null;
        };
        return payload.ok ? (payload.publicKey ?? null) : null;
      } catch {
        return null;
      }
    },

    async currentState() {
      if (!push.isSupported() || Notification.permission === "denied") {
        return Notification.permission === "denied" ? "denied" : "off";
      }
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        return subscription ? "subscribed" : "off";
      } catch {
        return "off";
      }
    },

    async enable() {
      if (!push.isSupported()) return "error";
      const key = await push.getPublicKey();
      if (!key) return "error";
      const permission = await Notification.requestPermission();
      if (permission !== "granted")
        return permission === "denied" ? "denied" : "error";
      try {
        const registration = await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();
        const subscription =
          existing ??
          (await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(key),
          }));
        // WP 4.3 + push prefs: rich, quietHours, accountIds ride the subscribe POST.
        const prefs = useSettingsStore().pushPrefs;
        const response = await fetch("/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...subscription.toJSON(), ...prefs }),
        });
        if (!response.ok || isAccessLoginResponse(response)) return "error";
        return "subscribed";
      } catch {
        return "error";
      }
    },

    /** Refresh all push preferences on the stored subscription record. */
    async updatePreferences(prefs) {
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (!subscription) return false;
        const response = await fetch("/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...subscription.toJSON(), ...prefs }),
        });
        return response.ok && !isAccessLoginResponse(response);
      } catch {
        return false;
      }
    },

    /** WP 4.3: refresh the stored record's rich flag without clobbering other prefs. */
    async setRich(rich: boolean) {
      return push.updatePreferences!({ ...useSettingsStore().pushPrefs, rich });
    },

    /** Trigger a test push notification via POST /push/test. */
    async sendTest() {
      try {
        const response = await fetch("/push/test", { method: "POST" });
        if (!response.ok || isAccessLoginResponse(response))
          return { ok: false };
        const data = (await response.json()) as {
          ok?: boolean;
          sent?: number;
          skipped?: string;
        };
        return { ok: Boolean(data.ok), sent: data.sent, skipped: data.skipped };
      } catch {
        return { ok: false };
      }
    },

    async disable() {
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (subscription) {
          await fetch("/push/unsubscribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: subscription.endpoint }),
          });
          await subscription.unsubscribe();
        }
      } catch {
        /* a failed unsubscribe leaves the UI state as-is; the next toggle retries */
      }
    },
  };

  return {
    kind: "real",

    async listAccounts() {
      const data = await call<unknown>("listAccounts");
      const list = Array.isArray(data)
        ? data.filter(
            (a): a is Record<string, unknown> =>
              typeof a === "object" && a !== null,
          )
        : [];
      return list.map((a, i) => mapAccount(a, i));
    },

    async listFolders(accountId) {
      const args: Record<string, unknown> = {};
      if (accountId) args.accountId = accountId;
      const data = await call<unknown>("listFolders", args);
      const list = Array.isArray(data)
        ? data.filter(
            (f): f is Record<string, unknown> =>
              typeof f === "object" && f !== null,
          )
        : [];
      return list.map(mapFolder);
    },

    async searchMessages(query: MessageQuery): Promise<SearchResult> {
      const data = await call<Record<string, unknown>>(
        "searchMessages",
        searchArgs(query),
      );
      if (query.groupBy === "sender" || query.groupBy === "thread") {
        return mapGroupEnvelope(data, query.maxResults ?? 50, query.groupBy);
      }
      return mapSearchEnvelope(data, query.maxResults ?? 50);
    },

    /**
     * Cheap scoped counters (WP 1.8): `countOnly: true` answers
     * `{ count, incomplete }` — a different shape than totalMatches, and
     * `fields` is an invalid combo with it, so the builder is bypassed
     * here deliberately.
     */
    async countMessages(
      query: MessageQuery,
    ): Promise<{ count: number; incomplete: boolean }> {
      const data = await call<Record<string, unknown>>(
        "searchMessages",
        countArgs(query),
      );
      return { count: num(data.count), incomplete: data.incomplete === true };
    },

    /**
     * The recents digest (WP 1.9): the addon's getRecentMessages with the
     * register's row fields. TTL-cached server-side, flushed on writes.
     */
    async getRecentMessages(query: RecentQuery): Promise<SearchResult> {
      const args: Record<string, unknown> = {
        maxResults: query.maxResults ?? 50,
        offset: query.offset ?? 0,
        fields: [...ROW_FIELDS],
      };
      if (query.daysBack) args.daysBack = query.daysBack;
      if (query.unreadOnly) args.unreadOnly = true;
      const data = await call<Record<string, unknown>>(
        "getRecentMessages",
        args,
      );
      return mapSearchEnvelope(data, query.maxResults ?? 50);
    },

    /**
     * One call for the whole boot (Round-2 perf): GET /api/bootstrap
     * assembles accounts + folders + the recent first page + the global
     * unread from the sidecar's TTL cache — mapped here with the exact
     * mappers the individual calls use, so stores can't tell the paths
     * apart.
     */
    async getBootstrap(): Promise<BootstrapData> {
      let response: Response;
      try {
        response = await fetch("/api/bootstrap");
      } catch {
        throw new BackendError("The sidecar is unreachable from here.", true);
      }
      if (isAccessLoginResponse(response)) {
        throw new BackendError(SESSION_ERROR_TEXT, false, "session");
      }
      if (response.status === 502 || response.status === 503) {
        throw new BackendError(
          "The sidecar cannot reach Thunderbird right now.",
          true,
        );
      }
      let payload: Record<string, unknown>;
      try {
        payload = (await response.json()) as Record<string, unknown>;
      } catch {
        throw new BackendError(
          `Bootstrap answered HTTP ${response.status} with no JSON.`,
          true,
        );
      }
      if (!payload.ok) {
        throw new BackendError(
          str(payload.error) || "The bootstrap call failed on the sidecar.",
        );
      }
      if (payload.stale === true) {
        const { useConnectionStore } = await import("../stores/connection");
        useConnectionStore().noteStaleRead(
          typeof payload.dataAsOf === "string"
            ? payload.dataAsOf
            : typeof payload.generatedAt === "string"
              ? payload.generatedAt
              : undefined,
        );
      }
      const list = (value: unknown): Record<string, unknown>[] =>
        Array.isArray(value)
          ? value.filter(
              (v): v is Record<string, unknown> =>
                typeof v === "object" && v !== null,
            )
          : [];
      const recent =
        payload.recent && typeof payload.recent === "object"
          ? mapSearchEnvelope(payload.recent as Record<string, unknown>, 50)
          : {
              messages: [],
              totalMatches: 0,
              offset: 0,
              limit: 50,
              hasMore: false,
            };
      return {
        accounts: list(payload.accounts).map((a, i) => mapAccount(a, i)),
        folders: list(payload.folders).map(mapFolder),
        recent,
        unread:
          typeof payload.unread === "number" && Number.isFinite(payload.unread)
            ? payload.unread
            : null,
        generatedAt: str(payload.generatedAt, new Date().toISOString()),
      };
    },

    async getMessage(id, folderPath) {
      // WP 4.5: with the offline opt-in, bodies ride the GET route the
      // workbox runtime cache intercepts (CacheFirst) — opened records
      // replay offline. The payload is the addon's as received; mapping
      // and sanitization stay client-side. Any cache-path failure falls
      // back to the POST proxy below.
      if (useSettingsStore().offlineBodyCache) {
        // The GET route pins bodyFormat html (see the sidecar's /api/message) —
        // the cached payload maps with the same requested format.
        const cached = await fetchMessagePayload(folderPath, id);
        if (cached) return mapDetail(cached, "html");
      }
      // HTML bodies come through raw (bodyIsHtml → bodyFormat "html") so the
      // reader's sanitizer can see remote images for the consent gate — the
      // server-side markdown conversion silently drops them.
      const data = await call<Record<string, unknown>>("getMessage", {
        messageId: id,
        folderPath,
        bodyFormat: "html",
        maxBodyChars: 200_000,
      });
      return mapDetail(data);
    },

    async getThread(id, folderPath): Promise<SearchResult> {
      // threadOf is cross-folder: the answer carries rows from INBOX and Sent
      // alike. The query is required by the tool even for a pure thread read.
      const data = await call<Record<string, unknown>>("searchMessages", {
        query: "",
        threadOf: { messageId: id, folderPath },
        maxResults: 50,
        fields: [...ROW_FIELDS],
      });
      return mapSearchEnvelope(data, 50);
    },

    async getMessages(items): Promise<MessageDetail[]> {
      // getMessages reads up to 10 records per call; chunk the list.
      const details: MessageDetail[] = [];
      for (let i = 0; i < items.length; i += 10) {
        const slice = items.slice(i, i + 10);
        const data = await call<Record<string, unknown>>("getMessages", {
          messages: slice.map((item) => ({
            messageId: item.id,
            folderPath: item.folderPath,
          })),
          bodyFormat: "markdown",
          maxBodyChars: 60_000,
        });
        const rows = Array.isArray(data?.messages) ? data.messages : [];
        for (const row of rows) {
          if (typeof row === "object" && row !== null && !("error" in row)) {
            // requested bodyFormat markdown: a non-HTML body IS the addon's
            // markdown conversion — map it as markdown (not raw text).
            details.push(mapDetail(row as Record<string, unknown>, "markdown"));
          }
        }
      }
      return details;
    },

    async getMessageBodyChunk(id, folderPath, offset): Promise<BodyChunk> {
      // Same format as getMessage (html) so continuation chunks splice into
      // the cached body without a format seam. WP 4.5: the cached route
      // carries the offset as a query param when the offline opt-in is on.
      if (useSettingsStore().offlineBodyCache) {
        const cached = await fetchMessagePayload(folderPath, id, offset);
        if (cached) {
          return {
            text: stripContentMarkers(str(cached.body)),
            nextBodyOffset:
              typeof cached.nextBodyOffset === "number" &&
              cached.nextBodyOffset > offset
                ? cached.nextBodyOffset
                : undefined,
            bodyTruncated: bool(cached.bodyTruncated),
          };
        }
      }
      const data = await call<Record<string, unknown>>("getMessage", {
        messageId: id,
        folderPath,
        bodyFormat: "html",
        maxBodyChars: 200_000,
        bodyOffset: offset,
      });
      return {
        text: stripContentMarkers(str(data.body)),
        nextBodyOffset:
          typeof data.nextBodyOffset === "number" &&
          data.nextBodyOffset > offset
            ? data.nextBodyOffset
            : undefined,
        bodyTruncated: bool(data.bodyTruncated),
      };
    },

    async getMessageSource(id, folderPath): Promise<MessageSource> {
      return { bytes: await pagedRawSource(id, folderPath) };
    },

    /** WP 2.2: the raw headers via `getMessages headersOnly` (one row).
     *  Never cached by the sidecar; lazy one-call-per-open keeps the cost
     *  off the open path. */
    async getMessageHeaders(id, folderPath): Promise<MessageHeaders> {
      const data = await call<Record<string, unknown>>("getMessages", {
        messages: [{ messageId: id, folderPath }],
        headersOnly: true,
      });
      const rows = Array.isArray(data?.messages) ? data.messages : [];
      const row = rows.find((r) => typeof r === "object" && r !== null) as
        | Record<string, unknown>
        | undefined;
      if (!row)
        throw new BackendError("The headers of this record could not be read.");
      return mapHeaders(row);
    },

    /** WP 2.1: the inline (cid:) images from the cached raw source — the
     *  raw is already paged and cached for attachments, so this costs no
     *  extra fetch for a mail opened after its neighbours. */
    async getMessageInlineImages(
      id,
      folderPath,
    ): Promise<Record<string, Uint8Array>> {
      const raw = bytesToText(await pagedRawSource(id, folderPath));
      const images: Record<string, Uint8Array> = {};
      for (const part of parseMimeParts(raw)) {
        const contentId = part.headers.get("content-id");
        if (!contentId) continue;
        const cid = contentId.trim().replace(/^<|>$/g, "");
        if (cid) images[cid] = decodePart(part);
      }
      return images;
    },

    async getAttachment(
      id,
      folderPath,
      attachment,
    ): Promise<AttachmentPayload> {
      const raw = bytesToText(await pagedRawSource(id, folderPath));
      const bytes = extractAttachment(raw, attachment.name);
      if (!bytes) {
        throw new BackendError(
          `The attachment “${attachment.name}” could not be extracted from this message — open it in Thunderbird.`,
        );
      }
      return { bytes };
    },

    /* ---- W1 organize (Round 3) ---- */

    async updateMessages(items, patch): Promise<UpdateResult> {
      const patchArgs = patchOf(patch);
      if (Object.keys(patchArgs).length === 0)
        return { updated: 0, notFound: [] };
      let updated = 0;
      const notFound: string[] = [];
      let warning: string | undefined;
      // P2 item 9 (bug A9): the ids whose chunks already landed — a throw
      // on chunk N must not discard the knowledge that 1…N-1 applied. The
      // PartialUpdateError carries them; the store rolls back only the rest.
      const appliedIds: string[] = [];
      let failure: Error | null = null;
      outer: for (const [folderPath, ids] of groupByFolder(items)) {
        for (let i = 0; i < ids.length; i += UPDATE_CHUNK) {
          const chunk = ids.slice(i, i + UPDATE_CHUNK);
          let data: Record<string, unknown>;
          try {
            data = await call<Record<string, unknown>>("updateMessage", {
              folderPath,
              messageIds: chunk,
              ...patchArgs,
            });
          } catch (cause) {
            if (appliedIds.length > 0) {
              const message =
                cause instanceof Error
                  ? cause.message
                  : `The update of ${chunk.length} message(s) failed.`;
              throw new PartialUpdateError(message, appliedIds);
            }
            throw cause;
          }
          if (bool(data.success)) {
            updated += num(data.updated);
            if (Array.isArray(data.notFound)) {
              notFound.push(
                ...data.notFound.filter(
                  (n): n is string => typeof n === "string",
                ),
              );
            }
            const warn = str(data.warning);
            if (warn) warning = warning ? `${warning} ${warn}` : warn;
            for (const id of chunk) {
              if (!notFound.includes(id)) appliedIds.push(id);
            }
          } else {
            failure = new BackendError(
              // commonpost v0.29.0: a bulk change above the add-on's
              // confirmBulkMessageChanges threshold parks here until the
              // user approves the dialog in Thunderbird — say so plainly
              // instead of the generic failure line.
              data.status === "pending_user_confirmation"
                ? "Waiting for bulk-action confirmation in Thunderbird — approve the dialog there and refresh."
                : str(data.error) ||
                    `The update of ${chunk.length} message(s) failed.`,
            );
            break outer;
          }
        }
      }
      if (failure) {
        throw new PartialUpdateError(failure.message, appliedIds);
      }
      return { updated, notFound, warning: warning || undefined };
    },

    async createFolder(parentPath, name): Promise<CreateFolderResult> {
      const data = await call<Record<string, unknown>>("createFolder", {
        parentFolderPath: parentPath,
        name,
      });
      if (!bool(data.success)) {
        throw new BackendError(
          str(data.error) || "The folder could not be created.",
        );
      }
      return { name, path: typeof data.path === "string" ? data.path : null };
    },

    /** WP 4.2: run the account's manually-run filters on one folder.
     *  applyFilters needs the accountId — resolved from the cached folder
     *  list (the same list the rail shows). */
    async runFilters(folderPath): Promise<FilterRunResult> {
      const folders = await call<unknown>("listFolders", {});
      const list = Array.isArray(folders)
        ? folders.filter(
            (f): f is Record<string, unknown> =>
              typeof f === "object" && f !== null,
          )
        : [];
      const accountId = list.find((f) => f.path === folderPath)?.accountId;
      if (typeof accountId !== "string" || !accountId) {
        throw new BackendError("The folder's account could not be determined.");
      }
      const data = await call<Record<string, unknown>>("applyFilters", {
        accountId,
        folderPath,
      });
      const skipped = Array.isArray(data.skipped)
        ? data.skipped.filter((s): s is string => typeof s === "string")
        : [];
      const warning = str(data.warning) || undefined;
      return {
        ran:
          data.ran === undefined ? bool(data.success, true) : data.ran === true,
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(warning ? { warning } : {}),
      };
    },

    /** WP 4.3: the incoming rules, defensively mapped (shape documented by
     *  example only). Read-only — nothing here writes. */
    async listFilters(): Promise<FilterRule[]> {
      const data = await call<unknown>("listFilters", {});
      const rows = Array.isArray(data)
        ? data
        : Array.isArray((data as Record<string, unknown>)?.filters)
          ? (data as Record<string, unknown>).filters
          : [];
      return (rows as unknown[])
        .filter(
          (r): r is Record<string, unknown> =>
            typeof r === "object" && r !== null,
        )
        .map((r) => {
          const asStrings = (value: unknown): string[] => {
            if (!Array.isArray(value)) return [];
            return value
              .map((entry) =>
                typeof entry === "string"
                  ? entry
                  : entry && typeof entry === "object"
                    ? Object.values(entry as Record<string, unknown>)
                        .filter((v) => typeof v === "string")
                        .join(" ")
                    : "",
              )
              .filter(Boolean);
          };
          return {
            name: str(r.name, "(unnamed rule)"),
            enabled: bool(r.enabled, true),
            manual:
              /manually/i.test(str(r.manualRun ?? r.manual)) ||
              r.manual === true ||
              undefined,
            conditions: asStrings(r.conditions ?? r.conditionList),
            actions: asStrings(r.actions ?? r.actionList),
          };
        });
    },

    /**
     * WP 3.1: pull one folder's new mail (listFolders refresh:true — the
     * addon waits up to 20 s; the sidecar widens its own window to 30 s
     * and flushes the read caches after a success). The refreshed list
     * itself is ignored — the store re-reads listFolders() afterwards.
     */
    async refreshFolder(folderPath): Promise<void> {
      const data = await call<Record<string, unknown>>("listFolders", {
        folderPath,
        refresh: true,
      });
      // The addon answers { refresh, folders } — folders stay unmapped;
      // loadFolders() is the authoritative read right after.
      void data;
    },

    /** WP 3.2: the account's virtual folders (savedSearches answer). */
    async listSavedSearches(): Promise<Folder[]> {
      const data = await call<unknown>("listFolders", { savedSearches: true });
      const list = Array.isArray(data)
        ? data.filter(
            (f): f is Record<string, unknown> =>
              typeof f === "object" && f !== null,
          )
        : [];
      return list.map((raw) => ({
        ...mapFolder(raw),
        kind: "savedsearch",
      }));
    },

    /**
     * WP 3.2: create a saved search. The live schema (createFolder
     * savedSearch) requires searchFolderPaths + conditions; the minimal
     * Letterfold template is ONE scope folder + ONE "subject contains"
     * condition, mapped onto the addon's term shape. The parent folder is
     * the first scope path — where Thunderbird files the virtual folder.
     */
    async createSavedSearch(
      name,
      scopePaths,
      conditions,
    ): Promise<CreateFolderResult> {
      const parentPath = scopePaths[0];
      if (!parentPath)
        throw new BackendError("A saved search needs a folder to live under.");
      const data = await call<Record<string, unknown>>("createFolder", {
        parentFolderPath: parentPath,
        name,
        savedSearch: {
          searchFolderPaths: scopePaths,
          conditions: conditions.map((c) => ({
            type: c.field,
            operation: c.op,
            value: c.value,
          })),
          searchOnline: false,
        },
      });
      if (!bool(data.success)) {
        throw new BackendError(
          str(data.error) || "The saved search could not be created.",
        );
      }
      return { name, path: typeof data.path === "string" ? data.path : null };
    },

    /* ---- W2 drafts composer (Round 3, Stage 3) ---- */

    async saveDraft(
      fields: DraftFields,
      draftId?: string,
      keepQuote = true,
    ): Promise<DraftResult> {
      return saveDraftCall(fields, draftId, keepQuote);
    },

    async replyDraft(
      target: ComposeTarget,
      fields: DraftFields,
      replyAll: boolean,
    ): Promise<DraftResult> {
      return replyDraftCall(target, fields, replyAll);
    },

    async forwardDraft(
      target: ComposeTarget,
      fields: DraftFields,
    ): Promise<DraftResult> {
      return forwardDraftCall(target, fields);
    },

    /**
     * Whether the add-on actually serves the draft tier (saveDraft +
     * replyToMessage + forwardMessage enabled). One POST /api/tools/list,
     * asked lazily once per session — the honest gate for the composer
     * entry points (a rolled-back add-on hides them instead of erroring).
     */
    async hasComposeTools(): Promise<boolean> {
      // Deliberately unclassified: an expired access session answers false
      // here and self-heals on the next reload — no session banner from a
      // probe that runs on every boot.
      let response: Response;
      try {
        response = await fetch("/api/tools/list", { method: "POST" });
      } catch {
        return false;
      }
      try {
        const payload = (await response.json()) as {
          ok?: boolean;
          data?: { tools?: Array<{ name?: unknown }> };
        };
        const names = (payload.data?.tools ?? [])
          .map((t) => (typeof t?.name === "string" ? t.name : ""))
          .filter(Boolean);
        return names.includes("saveDraft");
      } catch {
        return false;
      }
    },

    /**
     * WP 6.1: the capability report — one POST /api/tools/list (the same
     * probe the posture chip reads) + one getAccountAccess call mapped to
     * the LIVE row shape { id, name, type }.
     */
    async getCapabilityReport(): Promise<CapabilityReport> {
      let response: Response;
      try {
        response = await fetch("/api/tools/list", { method: "POST" });
      } catch {
        throw new BackendError("The sidecar is unreachable from here.", true);
      }
      if (isAccessLoginResponse(response)) {
        throw new BackendError(SESSION_ERROR_TEXT, false, "session");
      }
      const payload = (await response.json().catch(() => null)) as {
        ok?: boolean;
        data?: { tools?: Array<{ name?: unknown }> };
      } | null;
      const tools = (payload?.data?.tools ?? [])
        .map((t) => (typeof t?.name === "string" ? t.name : ""))
        .filter(Boolean);
      const access = await call<Record<string, unknown>>(
        "getAccountAccess",
        {},
      );
      const accounts = Array.isArray(access.accounts)
        ? access.accounts
            .filter(
              (a): a is Record<string, unknown> =>
                typeof a === "object" && a !== null,
            )
            .map((a) => ({
              id: str(a.id),
              name: str(a.name),
              type: str(a.type, "unknown"),
            }))
        : [];
      return {
        tools,
        mode: str(access.mode, "unknown"),
        accounts,
      };
    },

    /**
     * WP 7.1: direct send. The wire mapping mirrors saveDraft's
     * conventions (recipients joined comma-separated, body + isHtml,
     * attachments as {name, contentType, base64}). The inputSchema was
     * confirmed from the live tools/list at the Tier 3 flip (2026-11-25,
     * v0.26.1) — see sendCallArgs for the resolved facts. Threading
     * headers are lost (no In-Reply-To/References parameter) — the
     * composer says so in reply/forward modes until WP 7.4 restores
     * proper threading.
     */
    async sendMail(fields: SendFields): Promise<SendResult> {
      const data = await call<Record<string, unknown>>(
        "sendMail",
        sendCallArgs(fields),
      );
      const result: SendResult = { success: data.success === true };
      if (!result.success) {
        result.error = str(data.error) || "The send failed.";
        return result;
      }
      const warning = str(data.warning) || undefined;
      return { success: true, ...(warning ? { warning } : {}) };
    },

    /**
     * WP 7.3: empty a Discarded folder. The tool is chosen by the folder's
     * kind and the call is scoped to that folder's ACCOUNT — the live
     * schema (confirmed at the Tier 3 flip) takes accountId, and an
     * omitted accountId would empty EVERY accessible account's folder.
     * See emptyCallArgs; the UI probe-gates the affordance and confirms
     * in a dialog with a fresh count.
     */
    async emptyFolder(folderPath): Promise<{ ok: boolean }> {
      const folders = await call<unknown>("listFolders", {});
      const list = Array.isArray(folders)
        ? folders.filter(
            (f): f is Record<string, unknown> =>
              typeof f === "object" && f !== null,
          )
        : [];
      const found = list.find((f) => f.path === folderPath);
      const { tool, args } = emptyCallArgs(
        str(found?.type),
        str(found?.accountId) || undefined,
      );
      const data = await call<Record<string, unknown>>(tool, args);
      return { ok: data.success === true || data.ok === true };
    },

    async listAddressBooks() {
      const data = await call<unknown>("listAddressBooks");
      const list = Array.isArray(data)
        ? data.filter(
            (b): b is Record<string, unknown> =>
              typeof b === "object" && b !== null,
          )
        : [];
      return list.map(mapAddressBook);
    },

    async searchContacts(
      query,
      offset = 0,
      addressBookId?: string,
    ): Promise<ContactSearchResult> {
      const args: Record<string, unknown> = {
        query: query ?? "",
        maxResults: 50,
      };
      if (offset > 0) args.offset = offset;
      // WP 2.18: scope to one address book when the caller pins one (the
      // addon arg is `addressBookId`; the generic proxy passes it through).
      if (addressBookId) args.addressBookId = addressBookId;
      const data = await call<Record<string, unknown>>("searchContacts", args);
      const rows = Array.isArray(data.contacts)
        ? data.contacts.filter(
            (c): c is Record<string, unknown> =>
              typeof c === "object" && c !== null,
          )
        : [];
      return {
        contacts: rows.map(mapContactSummary),
        hasMore: bool(data.hasMore),
        nextOffset:
          typeof data.nextOffset === "number" ? data.nextOffset : undefined,
      };
    },

    async getContact(id) {
      const data = await call<Record<string, unknown>>("getContact", {
        contactId: id,
      });
      return mapContactDetail(data);
    },

    async listCalendars() {
      const data = await call<unknown>("listCalendars");
      const list = Array.isArray(data)
        ? data.filter(
            (c): c is Record<string, unknown> =>
              typeof c === "object" && c !== null,
          )
        : [];
      return list.map((c, i) => mapCalendar(c, i));
    },

    async listEvents(range): Promise<EventInfo[]> {
      const data = await call<unknown>("listEvents", {
        startDate: range.start,
        endDate: range.end,
        maxResults: 100,
      });
      const list = Array.isArray(data)
        ? data.filter(
            (e): e is Record<string, unknown> =>
              typeof e === "object" && e !== null,
          )
        : [];
      return list.map(mapEvent);
    },

    async listTasks(): Promise<TaskInfo[]> {
      const data = await call<unknown>("listTasks", { maxResults: 200 });
      const list = Array.isArray(data)
        ? data.filter(
            (t): t is Record<string, unknown> =>
              typeof t === "object" && t !== null,
          )
        : [];
      return list.filter((t) => !bool(t.completed)).map(mapTask);
    },

    async getHealth(): Promise<HealthInfo> {
      const response = await fetch("/api/health");
      // An expired access session answers the health probe with the login
      // page — throw the session classification so the status surfaces can
      // name it (both callers wrap in try/catch). Other failures keep the
      // honest { ok: false }.
      if (isAccessLoginResponse(response)) {
        throw new BackendError(SESSION_ERROR_TEXT, false, "session");
      }
      if (!response.ok) {
        return { ok: false };
      }
      return (await response.json()) as HealthInfo;
    },

    /** WP 4.7: the sidecar's answer-cache stats (GET /api/cache — tool
     *  names + ages, no payloads). Null on any failure: the widget hides
     *  rather than guessing. */
    async getCacheSnapshot() {
      try {
        const response = await fetch("/api/cache");
        if (isAccessLoginResponse(response)) {
          throw new BackendError(SESSION_ERROR_TEXT, false, "session");
        }
        const payload = (await response.json()) as {
          ok?: boolean;
          size?: unknown;
          entries?: unknown;
        };
        if (!payload.ok) return null;
        const entries = Array.isArray(payload.entries)
          ? payload.entries
              .filter(
                (e): e is Record<string, unknown> =>
                  typeof e === "object" && e !== null,
              )
              .filter(
                (e) =>
                  typeof e.tool === "string" && typeof e.ageMs === "number",
              )
              .map((e) => ({
                tool: e.tool as string,
                ageMs: e.ageMs as number,
              }))
          : [];
        return {
          size:
            typeof payload.size === "number" ? payload.size : entries.length,
          entries,
        };
      } catch {
        return null;
      }
    },

    onMailEvent(callback: MailEventCallback) {
      listeners.add(callback);
      ensureCoordination();
      return () => {
        listeners.delete(callback);
        // WP 2.12: the stream closes only when BOTH registries are empty —
        // a live connection listener must neither leak the source nor see
        // it closed under its feet. WP 4.6: the closer also LEAVES the
        // election, so a waiting peer tab promotes immediately.
        maybeDisposeCoordination();
      };
    },

    /** WP 2.12: honest connection state. Shares the mail EventSource (one
     *  stream, two registries, joint close condition above) — and, since
     *  WP 4.6, the leader election around it. */
    onConnectionChange(cb: (up: boolean) => void) {
      connectionListeners.add(cb);
      ensureCoordination();
      return () => {
        connectionListeners.delete(cb);
        maybeDisposeCoordination();
      };
    },

    push,

    dispose() {
      coordinator?.dispose();
      coordinator = null;
      source = null;
      listeners.clear();
      connectionListeners.clear();
    },
  };
}
