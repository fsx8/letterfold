/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The seam (Bulwark pattern): everything above this file — Pinia stores,
 * components — talks to a MailBackend and nothing else. Swapping the live
 * sidecar for the seeded demo register is one env var, never a component
 * change.
 */

import type {
  Account,
  AddressBook,
  AttachmentInfo,
  BackendKind,
  BootstrapData,
  CalendarInfo,
  CacheSnapshotInfo,
  ContactDetail,
  ContactSearchResult,
  EventInfo,
  Folder,
  HealthInfo,
  MailEventCallback,
  MessageDetail,
  MessageQuery,
  SearchResult,
  TaskInfo,
} from "./types";

/** One organized message: the record plus the folder it currently sits in. */
export interface MessageRef {
  id: string;
  folderPath: string;
}

/** One filter condition of a saved search (WP 3.2) — deliberately the
 *  minimal honest template: one folder scope, "subject contains value". */
export interface SavedSearchCondition {
  field: "subject";
  op: "contains";
  value: string;
}

/** What to change about the referenced messages (W1 organize tier). */
export interface MessagePatch {
  /** Set read (true) or unread (false). */
  read?: boolean;
  /** Set flag (true) or clear it (false). */
  flagged?: boolean;
  /** File the messages into this folder URI (from listFolders). */
  moveTo?: string;
  /** Tags to add, by label or key ("Important" / "$label1") — WP 4.1.
   *  Never combined with moveTo in one call (the IMAP tag/move ordering
   *  caveat; the patch builder refuses the mix). */
  addTags?: string[];
  /** Tags to remove, by label or key — WP 4.1. */
  removeTags?: string[];
  /** Move to Trash (WP 7.2) — schema-exclusive with moveTo; the patch
   *  builder refuses the mix. Rides the always-enabled updateMessage:
   *  reversible, Undo-able, no gate flip. */
  trash?: boolean;
}

/** Result of an updateMessage round-trip (addon payload, defensively mapped). */
export interface UpdateResult {
  /** How many of the referenced messages the addon reports touched. */
  updated: number;
  /** IDs the addon could not find (already moved, expunged…). */
  notFound: string[];
  /** Addon warnings (e.g. IMAP tag/move ordering) — surfaced in toasts. */
  warning?: string;
}

/** Result of createFolder — `path` is null while an IMAP server catches up. */
export interface CreateFolderResult {
  name: string;
  path: string | null;
}

/** Result of applyFilters (WP 4.2): a batch of reversible moves — the UI
 *  confirms with marginalia naming what ran and what was skipped. */
export interface FilterRunResult {
  ran: boolean;
  /** Rules configured but not run (not "Manually Run", …). */
  skipped?: string[];
  /** Addon warning/honest note (e.g. "no manually-run filters matched"). */
  warning?: string;
}

/** One incoming rule, read-only (WP 4.3). Defensive mapping — the wire
 *  shape is documented by example, not by contract. */
export interface FilterRule {
  name: string;
  enabled: boolean;
  /** The rule answers "Manually Run" (available to WP 4.2's button). */
  manual?: boolean;
  /** Human-readable condition lines. */
  conditions?: string[];
  /** Human-readable action lines. */
  actions?: string[];
}

/** Where the body of a truncated message continues (`bodyOffset` paging). */
export interface BodyChunk {
  text: string;
  nextBodyOffset?: number;
  bodyTruncated: boolean;
}

/** Exact bytes of the message's raw RFC 2822 source (.eml export). */
export interface MessageSource {
  bytes: Uint8Array;
}

/** Exact bytes of one attachment, ready for a Blob download. */
export interface AttachmentPayload {
  bytes: Uint8Array;
}

/* ---- Tier 1 reader upgrades ---- */

/** The unsubscribe routes a message advertises (List-Unsubscribe). */
export interface UnsubscribeInfo {
  /** A mailto: one-click address — Letterfold prefills a DRAFT, never sends. */
  mailto?: string;
  /** An https:// unsubscribe page (opens in a new tab). */
  https?: string;
  /** List-Unsubscribe-Post declares one-click POST support. */
  oneClick?: boolean;
}

/** The message's raw headers (`getMessages headersOnly`) + parsed
 *  List-Unsubscribe routes. `headers` renders as escaped text only. */
export interface MessageHeaders {
  headers: string;
  unsubscribe?: UnsubscribeInfo;
}

/** Inline (cid:) images of one message, keyed by their Content-ID —
 *  parts of the message, NOT remote fetches: they render outside the
 *  remote-image consent gate. */
export interface InlineImages {
  images: Record<string, Uint8Array>;
}

/* ---- W2 drafts composer (Round 3, Stage 3) ---- */

/** Result of a draft save (addon payload, defensively mapped). The addon
 *  answers `{success, messageId, folderPath, message?}` — messageId is the
 *  saved draft's id (usable as `draftId` for updates), folderPath the
 *  identity's Drafts folder URI. Reply/forward drafts also carry the
 *  authoritative from/to/cc/bcc/replyTo and subject Thunderbird computed. */
export interface DraftResult {
  success: boolean;
  /** The saved draft's message id — pass as `draftId` to update it. */
  messageId?: string;
  /** The Drafts folder URI the draft was filed under. */
  folderPath?: string;
  /** Authoritative recipients/subject of the saved draft (reply/forward). */
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  /** Addon warning (e.g. an old draft version that could not be removed). */
  warning?: string;
}

/** One recipient line of the composer, parsed from "Name <addr>". */
export interface Recipient {
  name: string;
  email: string;
}

/** The composer fields a send carries (WP 7.1). Field names mirror the
 *  saveDraft conventions; the exact wire mapping is confirmed from the
 *  live sendMail inputSchema only AFTER the Tier 3 gate flip lists the
 *  tool — until then the mapping is best-effort and the UI hides the
 *  Send affordance entirely (probe-honest). */
export interface SendFields {
  from?: string;
  to?: Recipient[];
  cc?: Recipient[];
  bcc?: Recipient[];
  subject: string;
  body: string;
  isHtml?: boolean;
  attachments?: DraftAttachment[];
}

/** Result of a send (WP 7.1). The addon is stateless: success is
 *  "accepted", never durable — the Sent-folder read-back is an L3 matter. */
export interface SendResult {
  success: boolean;
  warning?: string;
  error?: string;
}

/** One draft attachment (WP 5.1): base64, no data: prefix. The seam type —
 *  the wire mapping lives in the backends. */
export interface DraftAttachment {
  name: string;
  contentType?: string;
  /** File content, base64. */
  content: string;
}

/** The composer fields a draft save carries. `to`/`cc`/`bcc` are joined
 *  comma-separated on the wire; body HTML passes as-is (isHtml: true) —
 *  what the editor shows is exactly what the draft stores. On the draftId
 *  update path an undefined field is OMITTED from the call, which the addon
 *  reads as "keep what the draft has" (the subject-only rewrite relies on
 *  this: it must not touch Thunderbird's computed recipients or body).
 *  WP 5.1: `attachments` ride inline base64; WP 5.3: `isHtml` is sent only
 *  when true (a plain-text draft omits it — the addon defaults to text). */
export interface DraftFields {
  from?: string;
  to?: Recipient[];
  cc?: Recipient[];
  bcc?: Recipient[];
  subject?: string;
  body?: string;
  attachments?: DraftAttachment[];
  isHtml?: boolean;
}

/** A reference to the message being replied to / forwarded. */
export interface ComposeTarget {
  id: string;
  folderPath: string;
}

/**
 * Browser web-push plumbing. Only the real backend provides it — in mock
 * mode the UI hides the push control entirely (there is nothing to subscribe
 * to). All methods resolve to `null`/false-y values instead of throwing when
 * the sidecar or the browser lacks the capability.
 */
export interface PushQuietHours {
  start: string;
  end: string;
  timeZone?: string;
}

export interface PushPreferences {
  rich?: boolean;
  quietHours?: PushQuietHours | null;
  accountIds?: string[];
}

export interface PushBackend {
  /** The sidecar's VAPID public key, or null when push is unconfigured. */
  getPublicKey(): Promise<string | null>;
  /** Whether this browser can subscribe at all (service worker + pushManager). */
  isSupported(): boolean;
  /** Current permission + subscription state, resolved without prompting. */
  currentState(): Promise<"off" | "subscribed" | "denied">;
  /** Ask permission, subscribe via the SW pushManager, POST to the sidecar. */
  enable(): Promise<"subscribed" | "denied" | "error">;
  /** Unsubscribe in the browser and drop the record server-side. */
  disable(): Promise<void>;
  /** WP 4.3: refresh the stored record's rich flag (re-POST of the
   *  existing subscription). False when there is nothing to refresh —
   *  the next enable() posts the flag anyway. Optional (feature-detect:
   *  mock mode has no push surface at all). */
  setRich?(rich: boolean): Promise<boolean>;
  /** Refresh all push preferences (rich, quietHours, accountIds) on the
   *  stored subscription. */
  updatePreferences?(prefs: PushPreferences): Promise<boolean>;
  /** Trigger POST /push/test to verify push delivery on this device. */
  sendTest?(): Promise<{ ok: boolean; sent?: number; skipped?: string }>;
}

/** WP 1.9: the "new since last visit" digest query — same rows/envelope as
 *  searchMessages, cheaper path (the tool is TTL-cached). */
export interface RecentQuery {
  daysBack?: number;
  unreadOnly?: boolean;
  maxResults?: number;
  offset?: number;
}

/** The register's capability report (WP 6.1): the enabled tools plus the
 *  account-access answer, exactly what the live probes expose. */
export interface AccountAccessRow {
  id: string;
  name: string;
  type: string;
}

export interface CapabilityReport {
  /** The enabled tools' names (probeable via tools/list). */
  tools: string[];
  /** getAccountAccess's mode (e.g. "read-write" as reported by the addon). */
  mode: string;
  accounts: AccountAccessRow[];
}

export interface MailBackend {
  readonly kind: BackendKind;
  listAccounts(): Promise<Account[]>;
  /** Folders of one account, or every account when `accountId` is null. */
  listFolders(accountId: string | null): Promise<Folder[]>;
  searchMessages(query: MessageQuery): Promise<SearchResult>;
  /** Cheap scoped counters (WP 1.8): `countOnly` totals without rows —
   *  `{ count, incomplete }`, never totalMatches. Optional: consumers
   *  feature-detect and fall back to an honest "—" instead. */
  countMessages?(
    query: MessageQuery,
  ): Promise<{ count: number; incomplete: boolean }>;
  /** The recents digest (WP 1.9): same envelope/rows as searchMessages,
   *  from the addon's getRecentMessages (TTL-cached, write-flushed).
   *  Optional — the digest popover hides when absent. */
  getRecentMessages?(query: RecentQuery): Promise<SearchResult>;
  getMessage(id: string, folderPath: string): Promise<MessageDetail>;
  /** The full conversation a message belongs to (flat, chronological-ready). */
  getThread(id: string, folderPath: string): Promise<SearchResult>;
  /** Batch-read full records; per-item failures are tolerated. */
  getMessages(
    items: Array<{ id: string; folderPath: string }>,
  ): Promise<MessageDetail[]>;
  /** Fetch the continuation of a truncated body (`bodyOffset` paging). */
  getMessageBodyChunk(
    id: string,
    folderPath: string,
    offset: number,
  ): Promise<BodyChunk>;
  /* ---- Stage 2: read-for-export tier (no server-side write, no new tools) ----
   * Both methods page the addon's `getMessage rawSource` answer client-side;
   * present only when the backend can serve it (real sidecar + honest mock).
   * Components hide export/download affordances when absent. */
  /** The full raw RFC 2822 source of one message (.eml export). */
  getMessageSource?(id: string, folderPath: string): Promise<MessageSource>;
  /** One attachment's exact bytes (extracted from the raw source). */
  getAttachment?(
    id: string,
    folderPath: string,
    attachment: AttachmentInfo,
  ): Promise<AttachmentPayload>;
  /** The message's raw headers + parsed unsubscribe routes (WP 2.2/2.3).
   *  One lazy call per open; consumers feature-detect. */
  getMessageHeaders?(id: string, folderPath: string): Promise<MessageHeaders>;
  /** The message's inline (cid:) images as a Content-ID → bytes map
   *  (WP 2.1). Optional; the reader splices blob URLs post-sanitize. */
  getMessageInlineImages?(
    id: string,
    folderPath: string,
  ): Promise<InlineImages["images"]>;
  listAddressBooks(): Promise<AddressBook[]>;
  /** Search the address books. `addressBookId` (WP 2.18, optional) scopes
   *  the search to one book — the addon tool arg is `addressBookId`
   *  (confirmed against the live tools/list); backends pass it through
   *  when present and search every book when absent. */
  searchContacts(
    query: string,
    offset?: number,
    addressBookId?: string,
  ): Promise<ContactSearchResult>;
  getContact(id: string): Promise<ContactDetail>;
  listCalendars(): Promise<CalendarInfo[]>;
  /** Events in a start/end ISO range (inclusive), recurring already expanded. */
  listEvents(range: { start: string; end: string }): Promise<EventInfo[]>;
  /** Open (incomplete) tasks; the docked agenda only needs the count. */
  listTasks(): Promise<TaskInfo[]>;
  /**
   * One-call boot (Round-2 perf): accounts + folders + recent first page +
   * global unread from the sidecar's cache. Optional — backends without it
   * boot through the individual calls instead (mock backend, legacy sidecar).
   */
  getBootstrap?(): Promise<BootstrapData>;
  /* ---- W1 organize (Round 3): optional write tier ----
   * Present only when the backend can write; components hide the controls
   * when absent. Moves/tags/folders are reversible by design. Since the
   * Tier 3 flip the permanent tier crosses this seam too (sendMail,
   * emptyFolder below) — each gated TWICE: the addon's disabledTools list
   * in the TB profile's user.js, and the UI's tools/list probe (the
   * affordance renders only where the probe lists the tool; the mock
   * implements the same moves in memory). */
  /** Set read/flag on, or move, one or more messages. Batched ≤ 50 ids per call. */
  updateMessages?(
    items: MessageRef[],
    patch: MessagePatch,
  ): Promise<UpdateResult>;
  /** Create a subfolder under `parentPath`; `path` is null until IMAP confirms. */
  createFolder?(parentPath: string, name: string): Promise<CreateFolderResult>;
  /** Pull one folder's new mail from the server (listFolders refresh —
   *  the addon waits up to 20 s). Optional; the rail hides Sync-now when
   *  absent. */
  refreshFolder?(folderPath: string): Promise<void>;
  /** Run the account's "Manually Run" mail filters on one folder (WP 4.2).
   *  The tool is enabled server-side; the result names skipped rules. */
  runFilters?(folderPath: string): Promise<FilterRunResult>;
  /** The account's incoming mail-filter rules, read-only (WP 4.3). Writes
   *  stay out of the seam entirely — rules are edited in Thunderbird. */
  listFilters?(): Promise<FilterRule[]>;
  /** The account's Thunderbird virtual folders (WP 3.2) — answered INSTEAD
   *  of the regular folder list by the addon's savedSearches flag. */
  listSavedSearches?(): Promise<Folder[]>;
  /** Create a saved search (virtual folder) — one scope folder + one
   *  "subject contains" condition, the honest minimal template. */
  createSavedSearch?(
    name: string,
    scopePaths: string[],
    conditions: SavedSearchCondition[],
  ): Promise<CreateFolderResult>;
  /* ---- W2 drafts composer (Round 3, Stage 3) ----
   * Every compose path files into the identity's Drafts folder via
   * saveDraft (the addon's reply/forward compose tools are refused by the
   * sidecar — mode:"draft" hangs on IMAP and wedges TB's compose service;
   * quotes are composed client-side). Sending is the SEPARATE probe-gated
   * sendMail below (Tier 3 flip): the Send affordance exists only where
   * the tools/list probe lists the tool. Components hide the composer when
   * saveDraft is absent. */
  /** Save (or, with draftId, rewrite) a draft in the identity's Drafts folder.
   *  `keepQuote` only applies with draftId: false replaces the whole body
   *  (WYSIWYG), true replaces just the typed text and keeps Thunderbird's
   *  cite line, quote and signature (autosave of reply/forward drafts). */
  saveDraft?(
    fields: DraftFields,
    draftId?: string,
    keepQuote?: boolean,
  ): Promise<DraftResult>;
  /** Save a reply to a message as a draft (replyAll widens the recipients).
   *  DORMANT against the real backend: the addon's replyToMessage
   *  mode:"draft" hangs on IMAP (like forwardMessage) and wedges the whole
   *  compose service — the composer saves replies client-side via
   *  saveDraft instead. Kept for when the addon fixes its compose tools. */
  replyDraft?(
    target: ComposeTarget,
    fields: DraftFields,
    replyAll: boolean,
  ): Promise<DraftResult>;
  /** Save a forward of a message as a draft (original content + attachments added by Thunderbird).
   *  DORMANT against the real backend — same upstream hang as replyDraft. */
  forwardDraft?(
    target: ComposeTarget,
    fields: DraftFields,
  ): Promise<DraftResult>;
  /** Whether the backend actually serves the draft tier (lazy probe, cached by the caller). */
  hasComposeTools?(): Promise<boolean>;
  /** The capability report (WP 6.1): enabled tools + account access, from
   *  the same probes the posture chip reads. Optional; consumers
   *  feature-detect. */
  getCapabilityReport?(): Promise<CapabilityReport>;
  /** Direct send (WP 7.1, owner decision 2026-11-24; flipped live at Tier 3,
   *  2026-11-25). PROBE-GATED: the Send affordance renders only where the
   *  tools/list probe lists sendMail — a rollback of the server gate
   *  re-hides it without an error surface. The seam carries the method so a
   *  post-flip build can call it without a redeploy of the seam itself. */
  sendMail?(fields: SendFields): Promise<SendResult>;
  /** Empty a Discarded folder permanently (WP 7.3; flipped live at Tier 3).
   *  PROBE-GATED the same way (emptyTrash/emptyJunk in tools/list) — the
   *  affordance is the app's one confirm dialog, offered ONLY when the
   *  register is scoped to that folder. The backend maps the folder kind
   *  onto the tool. */
  emptyFolder?(folderPath: string): Promise<{ ok: boolean }>;
  /** Resolves the sidecar's health, or THROWS a session-kind BackendError
   *  when an access-gate login page answered instead (real mode only —
   *  the mock always resolves). Callers wrap in try/catch. */
  getHealth(): Promise<HealthInfo>;
  /** WP 4.7: the sidecar's answer-cache stats (no payloads) for the
   *  Settings About widget. Optional — consumers feature-detect and hide
   *  the widget where the backend doesn't answer. */
  getCacheSnapshot?(): Promise<CacheSnapshotInfo | null>;
  /** Subscribe to new-mail events; returns an unsubscribe function. */
  onMailEvent(callback: MailEventCallback): () => void;
  /** WP 2.12: honest connection state for the live-update stream —
   *  `false` when the stream is down, `true` when it (re)opened. Optional:
   *  backends without a stream omit it and the banner leans on the
   *  failed-call counter alone. The browser owns reconnects; this only
   *  says what is true. */
  onConnectionChange?(cb: (up: boolean) => void): () => void;
  /** Present only when the backend can actually deliver browser push. */
  push?: PushBackend;
  dispose?(): void;
}
