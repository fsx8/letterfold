/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Letterfold domain types — the vocabulary of the UI, deliberately independent
 * of the wire format the sidecar speaks. `api/real-backend.ts` maps the
 * sidecar's tool payloads onto these; `api/mock-backend.ts` fabricates them
 * directly. Stores and components only ever see this file.
 */

export type BackendKind = "mock" | "real";

export interface AccountIdentity {
  id: string;
  email: string;
  name: string;
  isDefault: boolean;
}

export interface Account {
  /** Stable backend id (sidecar accountId, e.g. "account1"). */
  id: string;
  /** Human label shown in the register rail. */
  label: string;
  /** Primary address (first default identity, falling back to account name). */
  email: string;
  /** Backend account type — "imap", "pop3", "local", … informational only. */
  type: string;
  /** Stable color index for the account chip (from a fixed palette). */
  colorIndex: number;
  identities: AccountIdentity[];
}

export type FolderKind =
  | "inbox"
  | "sent"
  | "drafts"
  | "trash"
  | "junk"
  | "archive"
  | "outbox"
  | "folder"
  | "savedsearch";

export interface Folder {
  /** The sidecar's folder URI — the stable key used by every folder-scoped call. */
  path: string;
  name: string;
  kind: FolderKind;
  accountId: string;
  total: number;
  unread: number;
  depth: number;
  favorite: boolean;
}

/** One row of the register page (a message list line). */
export interface MessageSummary {
  id: string;
  folderPath: string;
  subject: string;
  /** Raw "Name <addr>" form; components parse it for display. */
  author: string;
  recipients: string;
  ccList: string;
  /** ISO 8601 date string as returned by the backend. */
  date: string;
  read: boolean;
  flagged: boolean;
  tags: string[];
  /** Truncated plain-text preview; always rendered as text, never as HTML. */
  preview: string;
  /** True only when the backend can tell us; absent rows simply show nothing. */
  hasAttachments?: boolean;
  /** The attachments that matched an attachmentName/attachmentType filter
   *  (the addon lists them per row); absent when no attachment query ran. */
  matchedAttachments?: AttachmentInfo[];
  /** Folders holding other copies of this message (dedupByMessageId) —
   *  only requested on explicit queries. */
  dupLocations?: string[];
}

/**
 * One row of the conversations/senders list modes (WP 1.5): one entry per
 * group, pointing at the newest non-draft member. Live-verified wire shape
 * (v0.26.1): sender rows carry `sender`, thread rows `subject`/`lastAuthor`.
 */
export interface GroupRow {
  kind: "sender" | "thread";
  /** The sender header (sender mode) or the thread subject (thread mode). */
  label: string;
  /** Newest member's subject (sender mode) / last author (thread mode). */
  detail: string;
  count: number;
  unread: number;
  /** Newest non-draft member — what activation opens. */
  latestId: string;
  latestFolderPath: string;
  latestDate: string;
  firstDate: string;
}

export interface AuthResult {
  result: string;
  domain?: string;
  /** DKIM selector, when the backend reports one. */
  selector?: string;
}

export interface MessageAuthentication {
  authservId?: string;
  spf?: AuthResult;
  /** DKIM can carry several signatures. */
  dkim?: AuthResult[];
  dmarc?: AuthResult;
}

export interface AttachmentInfo {
  name: string;
  /** Byte size when known. */
  size?: number;
  contentType?: string;
  part?: string;
}

/** The full record sheet for one message. */
export interface MessageDetail {
  id: string;
  folderPath: string;
  subject: string;
  author: string;
  recipients: string;
  ccList: string;
  date: string;
  tags: string[];
  /** Markdown (preferred), plain text, or raw HTML (`bodyIsHtml`) — HTML
   *  bodies pass through the reader's sanitizer, never straight to the DOM. */
  body: string;
  bodyFormat: "markdown" | "text" | "html";
  attachments: AttachmentInfo[];
  authentication?: MessageAuthentication;
  bodyTruncated: boolean;
  /** Offset to pass to continue a truncated body, when present. */
  nextBodyOffset?: number;
  bodyTotalChars?: number;
}

export interface SearchResult {
  messages: MessageSummary[];
  totalMatches: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  /** Grouped rows (groupBy queries) — mutually exclusive with messages. */
  groups?: GroupRow[];
  /** Addon warning surfaced beside the results (unknown tag, ignored short
   *  body-search terms, skipped attachments…) — never an error. */
  warning?: string;
  /** True when the corpus walk hit a read cap — the answer may be partial. */
  incomplete?: boolean;
}

/**
 * The register page's date scope (WP 1.3). "default" keeps the recent
 * 14-day view byte-identical to the sidecar's prewarmed bootstrap key;
 * "all" walks the whole corpus (may not complete); a range object is
 * hour-floored so repeats within the hour share one cache entry.
 */
export type DateRange =
  | "default"
  | "today"
  | "7d"
  | "30d"
  | "month"
  | "all"
  | { start: string; end: string };

/** What the user expressed in the list pane; backends translate this. */
export interface MessageQuery {
  /** Free text — search operators (from:, subject:, participant:@domain, …)
   *  pass through untouched for the sidecar to interpret. */
  text: string;
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  /** Folder URI to scope to (with subfolders); null = whole register. */
  scopeFolder?: string | null;
  maxResults?: number;
  offset?: number;
  /** Full-text body search via the Gloda index (slower; needs non-empty
   *  text; terms under 3 characters are ignored). */
  searchBody?: boolean;
  /** The date scope; absent = the default recent view. */
  dateRange?: DateRange;
  /** Tag filter — label or key ("Important" / "$label1"). An unknown tag
   *  answers with a warning listing the known ones. */
  tag?: string;
  /** Attachment filters: filename substring ("rechnung") or a MIME prefix
   *  ("pdf" → application/pdf, "image" → image/). Mutually exclusive with
   *  searchBody — the addon refuses the combination. */
  attachmentName?: string;
  attachmentType?: "pdf" | "image";
  /** Conversations/senders list modes (WP 1.5); rows become GroupRow. */
  groupBy?: "sender" | "thread";
}

/** SSE event payload from the sidecar. `hello` is the connect-time (and
 *  reconnect) seed — it carries the authoritative global unread but must
 *  not schedule a refresh (Round-2 perf: the hello-triggered second boot
 *  search gated first paint behind a full re-scan). */
export interface MailEvent {
  unread: number;
  previous: number;
  ts: string;
  isHello?: boolean;
  /** WP 4.7: the sidecar's poll cadence from the `hello` seed — drives the
   *  honest feed-status line (rail footer + Settings). Absent = unknown. */
  pollMs?: number;
  /** WP 4.7: the sidecar's last poll error (`hello`); null = healthy. */
  pollError?: string | null;
  /** WP 4.2: the journal's changed scopes when known — absent means
   *  "scope unknown" and keeps today's whole-scope refresh behavior. */
  changed?: Array<{ accountId: string; folderPath: string }>;
}

/** WP 4.7: the sidecar's answer-cache stats (`GET /api/cache`) — tool names
 *  and ages only, never payloads. Rendered by the Settings About widget. */
export interface CacheSnapshotInfo {
  size: number;
  entries: Array<{ tool: string; ageMs: number }>;
}

/** One-call boot payload from `GET /api/bootstrap` (Round-2 perf): the
 *  sidecar assembles accounts, the flat folder list, the recent first page
 *  and the global unread from its TTL cache. */
export interface BootstrapData {
  accounts: Account[];
  folders: Folder[];
  recent: SearchResult;
  /** The sidecar's global unread (the SSE poll's baseline), if known. */
  unread: number | null;
  /** Freshness of the oldest cache ingredient that built this answer. */
  generatedAt: string;
}

export interface HealthInfo {
  ok: boolean;
  commonpost?: {
    reachable: boolean;
    port?: number;
    serverInfo?: { name?: string; version?: string };
  };
  uptime?: number;
  /** WP 4.7: sidecar package version (hidden when the sidecar doesn't say). */
  version?: string;
  /** WP 4.7: deployed image tag (Docker ARG → ENV; hidden when absent). */
  imageTag?: string;
  /** The tools/call path's own observation (outage 2026-11-28): health's
   *  initialize probe can stay green while the bridge is wedged. */
  bridge?: {
    status: "ok" | "down" | "starting";
    lastOkAt?: string;
    lastError?: string;
    lastErrorAt?: string;
  };
}

/** A synthetic demo arrival announced by the mock backend. */
export type MailEventCallback = (event: MailEvent) => void;

/* ---- Phase 4: contacts ---- */

export interface AddressBook {
  id: string;
  name: string;
  readOnly: boolean;
  isDefault: boolean;
}

/** A row of the contacts register; `searchContacts` returns these. */
export interface ContactSummary {
  id: string;
  addressBookId: string;
  displayName: string;
  /** Primary email, when the contact carries one. */
  email: string;
  organization: string;
}

/** One typed line of a contact card (email / phone / address). */
export interface ContactLine {
  type: string;
  value: string;
}

/** The full record card for one contact (`getContact`). */
export interface ContactDetail extends ContactSummary {
  firstName: string;
  lastName: string;
  emails: ContactLine[];
  phones: ContactLine[];
  addresses: ContactLine[];
  title: string;
  note: string;
  birthday: string;
  addressBookName: string;
}

export interface ContactSearchResult {
  contacts: ContactSummary[];
  hasMore: boolean;
  nextOffset?: number;
}

/* ---- Phase 4: agenda ---- */

export interface CalendarInfo {
  id: string;
  name: string;
  readOnly: boolean;
  disabled: boolean;
  supportsEvents: boolean;
  supportsTasks: boolean;
  /** Stable hue-chip index (from the fixed palette; TB colors are not exposed). */
  colorIndex: number;
}

export interface EventInfo {
  id: string;
  calendarId: string;
  calendarName: string;
  title: string;
  /** ISO 8601; date-only strings mean all-day. */
  startDate: string;
  endDate: string;
  allDay: boolean;
  location: string;
  /** True when this row is an occurrence of a recurring series. */
  isRecurring: boolean;
  /** WP 6.2: the confirmation state, when the backend reports one. */
  status?: "tentative" | "confirmed" | "cancelled";
  /** WP 6.2: free/busy transparency. */
  showAs?: "busy" | "free";
  /** WP 6.2: display reminders, minutes before start. */
  reminders?: number[];
}

export interface TaskInfo {
  id: string;
  calendarId: string;
  title: string;
  dueDate: string;
  completed: boolean;
  priority?: number;
}
