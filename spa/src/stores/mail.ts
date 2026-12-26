/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { BackendError, getBackend } from "../api";
import type {
  BodyChunk,
  MessageHeaders,
  MessageRef,
} from "../api/backend-interface";
import { evictMessageCache } from "../api/body-cache";
import type {
  BootstrapData,
  DateRange,
  Folder,
  GroupRow,
  MailEvent,
  MessageDetail,
  MessageSummary,
  SearchResult,
} from "../api/types";
import { parseAddress } from "../composables/format";
import { useAccountsStore } from "./accounts";
import { scheduleBootSnapshotPersist } from "./boot";
import {
  isRetryableError,
  isSessionExpiredError,
  useConnectionStore,
} from "./connection";
import { useSearchesStore } from "./searches";
import { useSettingsStore } from "./settings";
import { useToastStore } from "./toast";
import { useUiStore } from "./ui";
import {
  CONFIRM_WINDOW_MS,
  type IntentPatch,
  WriteIntents,
} from "./write-intents";

/**
 * The register page (message list) and the record sheet (reader).
 * Pagination = offset + hasMore from the sidecar; the detail cache is a
 * small LRU so flipping prev/next stays instant. Phase 4 adds the
 * conversation (thread) panel, cache-derived attachment hints, and
 * `bodyOffset`-paged body continuation. Round 3 (W1 organize) adds the
 * reversible write tier: read/unread, flag, move to folder, create folder
 * — all optimistic with rollback, all confirmed via marginalia toasts.
 * The 2026-12 polish pass replaces the global write gate with a FIFO
 * write queue: rapid actions queue their backend calls serially instead
 * of being silently dropped (bug A1); a failure rolls back only its own
 * captured state.
 */

const PAGE_SIZE = 50;

/**
 * WP 2.11: the arrival diff — ids absent before AND unread accumulate
 * behind the in-list banner. Runs AFTER the move-echo filter (a moved
 * row's new id is not an arrival) and dedups across refreshes. Read
 * arrivals and the connect-time hello never count (the hello never
 * reaches a refresh at all). Pure + exported for the tests.
 */
export function diffArrivals(
  before: MessageSummary[],
  after: MessageSummary[],
  pending: string[],
): string[] {
  const beforeIds = new Set(before.map((m) => m.id));
  const arrivals = new Set(pending);
  for (const row of after) {
    if (!beforeIds.has(row.id) && row.read === false) arrivals.add(row.id);
  }
  return [...arrivals];
}

const DETAIL_CACHE_MAX = 24;
/** Mark a record as read this long after opening it (settings-gated). */
const MARK_READ_DELAY_MS = 900;
/** How long a moved row stays locally suppressed AFTER the backend accepted
 *  the move — the same honest window as read/flag/tag changes
 *  (write-intents.ts). Before the ack (queued / in flight) the suppression
 *  has no end: a refresh while the move waits in the write queue must never
 *  resurrect the row (2026-12-14 — the old fixed 20 s window started at
 *  ENQUEUE and expired behind a busy queue). After the window, a row the
 *  server still files under its old folder shows again and the store says
 *  so (reportContradictions). */
const MOVE_ECHO_MS = CONFIRM_WINDOW_MS;

/** A pending move/delete: the old row stays hidden until `until`. */
export interface PendingMove {
  until: number;
  /** destination folder path */
  to: string;
  /** null while queued / in flight */
  ackedAt: number | null;
  /** a post-ack refresh no longer listed the row (or listed it under `to`) */
  confirmed: boolean;
}

/** The store's pending read/flag/tag intents (see write-intents.ts):
 *  re-applied over every incoming row while queued/in flight, and for at
 *  most CONFIRM_WINDOW_MS after the ack until the server agrees. Module
 *  level and non-reactive — the store mirrors its ids into `intentIds`. */
export const writeIntents = new WriteIntents();

/** Moves the server still contradicted after their window (drained by
 *  reportContradictions; non-reactive). */
let moveContradictions: Array<{
  id: string;
  folderPath: string;
  to: string;
}> = [];

/** The one timer that refreshes when the earliest confirmation window
 *  closes, so a contradiction surfaces on time even on an idle tab. */
let confirmTimer: ReturnType<typeof setTimeout> | null = null;

/** The honest label of a change (the contradiction toast names it). */
export function patchLabel(patch: IntentPatch): string {
  if (patch.read !== undefined)
    return patch.read ? "Marked read" : "Marked unread";
  if (patch.flagged !== undefined)
    return patch.flagged ? "Flagged" : "Flag cleared";
  return "Tags updated";
}
/** Letterfold's own per-call chunk (the addon has no schema cap; 50 keeps
 *  each round-trip snappy on slow links). */
const UPDATE_CHUNK_SIZE = 50;

/**
 * WP 4.2: does a scoped mail event touch the register's current scope?
 * The client-side mirror of the sidecar's scopeOverlaps (journal-ready):
 * an unknown scope (no `changed`) and All mail overlap everything —
 * today's whole-scope behavior; otherwise folder equality or containment
 * (an account-root scope contains its folders). Pure + exported.
 */
export function eventOverlapsScope(
  changed: Array<{ accountId: string; folderPath: string }>,
  scopeFolder: string | null,
): boolean {
  if (!changed || changed.length === 0) return true;
  if (!scopeFolder) return true; // All mail
  const under = scopeFolder.endsWith("/") ? scopeFolder : `${scopeFolder}/`;
  return changed.some(
    (change) =>
      change.folderPath === scopeFolder || change.folderPath.startsWith(under),
  );
}

/** WP 2.7: the inclusive anchor→target window over the loaded page, in
 *  page order. Pure + exported for the range-select tests. Missing ids
 *  degrade to the target alone (or nothing). */
export function rangeIds(
  messages: MessageSummary[],
  anchorId: string,
  targetId: string,
): string[] {
  const anchorIndex = messages.findIndex((m) => m.id === anchorId);
  const targetIndex = messages.findIndex((m) => m.id === targetId);
  if (targetIndex < 0) return [];
  if (anchorIndex < 0) return [targetId];
  const [from, to] =
    anchorIndex <= targetIndex
      ? [anchorIndex, targetIndex]
      : [targetIndex, anchorIndex];
  return messages.slice(from, to + 1).map((m) => m.id);
}

/** P2 item 7: the identity of the register query — everything that, when
 *  changed, starts a DIFFERENT page (scope, account, list mode, filters,
 *  search text, date range). Pure + exported for the tests. */
export function queryKeyOf(args: {
  text: string;
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  scopeFolder?: string | null;
  searchBody?: boolean;
  attachmentType?: "pdf" | "image";
  tag?: string;
  dateRange?: unknown;
  groupBy?: "sender" | "thread";
}): string {
  return JSON.stringify({
    text: args.text,
    unreadOnly: args.unreadOnly ?? false,
    flaggedOnly: args.flaggedOnly ?? false,
    scopeFolder: args.scopeFolder ?? null,
    searchBody: args.searchBody ?? false,
    attachmentType: args.attachmentType ?? null,
    tag: args.tag ?? null,
    dateRange: args.dateRange ?? null,
    groupBy: args.groupBy ?? null,
  });
}

/** P1 item 2: the neighbour the selection advances to when the open
 *  message leaves the list. Middle → next; last (or beyond) → previous;
 *  only row → nothing. Pure + exported for the tests. */
/** A read/flag/tag patch (the applyPatch shape). */
export type RowPatch = {
  read?: boolean;
  flagged?: boolean;
  addTags?: string[];
  removeTags?: string[];
};

/**
 * The undo of a patch, per item: each item gets the inverse that restores
 * ITS captured pre-patch state, items are grouped by identical inverse
 * (one write per group), and items the patch did not change (already
 * read, flag already set, tag already present) are left out entirely.
 * Pure + exported for the tests.
 */
export function undoGroupsOf(
  items: MessageRef[],
  before: Array<{
    row: { id: string };
    read: boolean;
    flagged: boolean;
    tags: string[];
  }>,
  patch: RowPatch,
): Array<{ items: MessageRef[]; patch: RowPatch }> {
  const groups = new Map<string, { items: MessageRef[]; patch: RowPatch }>();
  for (const item of items) {
    const prior = before.find((entry) => entry.row.id === item.id);
    if (!prior) continue; // never seen — nothing known to restore
    const inverse: RowPatch = {};
    if (patch.read !== undefined && prior.read !== patch.read)
      inverse.read = prior.read;
    if (patch.flagged !== undefined && prior.flagged !== patch.flagged)
      inverse.flagged = prior.flagged;
    const removeAgain = (patch.addTags ?? []).filter(
      (tag) => !prior.tags.includes(tag),
    );
    const addAgain = (patch.removeTags ?? []).filter((tag) =>
      prior.tags.includes(tag),
    );
    if (removeAgain.length) inverse.removeTags = removeAgain;
    if (addAgain.length) inverse.addTags = addAgain;
    if (Object.keys(inverse).length === 0) continue;
    const key = JSON.stringify(inverse);
    const group = groups.get(key) ?? { items: [], patch: inverse };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** The honest confirmation of an undo write — what the reversal DID. */
export function undoLabelOf(patch: RowPatch): string {
  if (patch.read !== undefined)
    return patch.read ? "Marked read again" : "Marked unread again";
  if (patch.flagged !== undefined)
    return patch.flagged ? "Flag restored" : "Flag removed";
  return "Tags restored";
}

export function afterMoveTargetId(
  messages: Array<{ id: string }>,
  removedId: string | null,
  mode: "next" | "previous" | "list",
): string | null {
  if (mode === "list" || removedId === null) return null;
  const index = messages.findIndex((m) => m.id === removedId);
  if (index < 0) return null;
  if (mode === "next") {
    const next = messages[index + 1] ?? messages[index - 1] ?? null;
    return next?.id ?? null;
  }
  const prev = messages[index - 1] ?? messages[index + 1] ?? null;
  return prev?.id ?? null;
}

/**
 * P1 item 1 (bug A1): the write queue. Rapid actions (e e e, f j f) must
 * not lose anything on a slow IMAP link: every action applies its
 * optimistic change immediately, enqueues its backend round-trip, and the
 * queue runs calls strictly in FIFO order. A failure rolls back only the
 * failed entry's own captured state.
 */
interface QueuedWrite {
  label: string;
  run: () => Promise<void>;
}

function createWriteQueue(onDrainChange: (pending: number) => void) {
  const queue: QueuedWrite[] = [];
  let draining = false;
  let pending = 0;

  function report() {
    onDrainChange(pending);
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const entry = queue.shift()!;
        try {
          await entry.run();
        } catch {
          /* each run owns its rollback + error surface */
        }
        pending = Math.max(0, pending - 1);
        report();
      }
    } finally {
      draining = false;
    }
  }

  return {
    push(label: string, run: () => Promise<void>) {
      pending += 1;
      report();
      queue.push({ label, run });
      void drain();
    },
    get pending() {
      return pending;
    },
    get size() {
      return queue.length + (draining ? 1 : 0);
    },
  };
}

/** P2 item 9 (bug A9): a batch whose chunk N failed while chunks
 *  1…N-1 already applied. Carries the ids that DID land so the caller
 *  rolls back only the unapplied rows. */
export class PartialUpdateError extends Error {
  readonly appliedIds: string[];
  constructor(message: string, appliedIds: string[]) {
    super(message);
    this.name = "PartialUpdateError";
    this.appliedIds = appliedIds;
  }
}

export const useMailStore = defineStore("mail", {
  state: () => ({
    messages: [] as MessageSummary[],
    totalMatches: 0,
    hasMore: false,
    pageSize: PAGE_SIZE,
    listLoading: false,
    /** True while a scope/account/folder/query switch is in flight (as opposed
     *  to a same-key background refresh) so the UI swaps to skeleton rows
     *  immediately instead of showing stale rows from the previous scope. */
    listSwitching: false,
    listAppending: false,
    listError: null as string | null,
    failedSelectTarget: null as { id: string; via?: MessageSummary } | null,
    /** The text of the search field; operators pass through verbatim. */
    searchText: "",
    unreadOnly: false,
    flaggedOnly: false,
    /** WP 1.1: full-text body search (Gloda; slower; needs a non-empty term). */
    bodySearch: false,
    /** WP 1.2: attachment type chip ("pdf" | "image"); null = off. Wins
     *  over body search — the addon refuses the combination. */
    attachmentType: null as "pdf" | "image" | null,
    /** WP 1.4: tag chip filter (label or key); null = off. */
    tagFilter: null as string | null,
    /** WP 1.3: the register's date scope; "default" = the recent 14-day view. */
    dateRange: "default" as DateRange,
    /** WP 1.3: honest "this answer may be partial" state for the footer. */
    listIncomplete: false,
    /** WP 1.5: entries (register rows) / senders / conversations modes. */
    listMode: "entries" as "entries" | "senders" | "conversations",
    /** Grouped rows for the senders/conversations modes (WP 1.5). */
    groupRows: [] as GroupRow[],
    /** Known tags for the chips + the tag picker (WP 1.4); grown at runtime
     *  from updateMessage warnings (the addon lists known tags there). */
    knownTags: ["Important", "Work", "Personal", "To Do", "Later"] as string[],
    /** WP 4.5: the honest count of the CURRENT query (countOnly), or null
     *  when the seam can't count. Never mixed with totalMatches. */
    matchCount: null as number | null,
    /** WP 4.5: the count's own generation counter — a slow countOnly from a
     *  query the user already left must never land (same pattern as
     *  refreshSeq, but a count landing must not cancel a list load). */
    matchCountSeq: 0,
    /** WP 4.5: batch apply in flight + its head-bar progress. */
    matchAllBusy: false,
    matchAllProgress: "" as string,

    selectedId: null as string | null,
    detailById: new Map<string, MessageDetail>(),
    detailOrder: [] as string[],
    detailLoading: false,
    /** Monotonic open counter: each select() claims one; async
     *  continuations refuse to touch state when a newer open superseded
     *  them (review fix, Greptile P1 — stuck-loading reader). */
    openSeq: 0,
    detailError: null as string | null,
    /** Body continuation state for truncated messages. */
    loadingMoreBody: false,
    bodyError: null as string | null,

    /** Derived attachment knowledge: filled whenever a full record passes
     *  through the caches (open message, preloaded neighbours, thread).
     *  true/false = known; missing = unknown (rows show nothing). */
    attachmentsKnown: new Map<string, boolean>(),

    /** The conversation panel under the record sheet. */
    threadSummaries: [] as MessageSummary[],
    threadDetails: new Map<string, MessageDetail>(),
    threadLoading: false,
    threadError: null as string | null,
    threadExpanded: false,

    /** Live SSE state — the folio in the top bar reads this. */
    lastMailEvent: null as MailEvent | null,
    lastMailEventAt: 0,
    /** WP 4.7: the sidecar feed's honest status, seeded by the `hello`
     *  event's poll cadence/error (mock mode: the demo hello announces its
     *  simulated cadence). Null = not announced yet — the UI hides it. */
    feedPollMs: null as number | null,
    feedPollError: null as string | null,

    /** Monotonic guard: responses of superseded queries are dropped, so a
     *  slow whole-register scan can never overwrite a fresher result. */
    refreshSeq: 0,

    /** P2 item 7: the query identity this refresh serves. A refresh whose
     *  key differs from the SHOWN page's key must not diff arrivals
     *  across different queries (and its page reset scrolls to top). */
    shownQueryKey: "" as string,
    /** The in-flight refresh's query key — captured at refresh() entry. */
    refreshQueryKey: "" as string,

    /** P2 item 6: loadMore's honest failure state — one transient 502 must
     *  not end the list (hasMore stays; the footer offers Retry). */
    loadMoreError: null as string | null,

    refreshTimer: null as ReturnType<typeof setTimeout> | null,
    /** WP 2.1/2.11: the pending refresh's deadline — a later nudge never
     *  postpones an earlier scheduled refresh (scheduleRefresh). */
    refreshDeadline: 0,
    /** WP 2.1: set by setSearchText — the debounced refresh that lands it
     *  also commits the URL (/search?q=… or the folder path). SSE/move
     *  refreshes never set this, so history only gains search commits. */
    urlCommitPending: false,
    /** WP 2.11: arrived-but-not-yet-shown unread ids (the banner's count).
     *  Cleared by Show, by scrolling back to the top, or by j from the top. */
    pendingNewIds: [] as string[],

    /* ---- W1 organize (Round 3) ---- */
    /** Batch-selection mode: the register shows checkboxes, the head a bar. */
    selectMode: false,
    checkedIds: [] as string[],
    /** WP 2.7: the shift-range anchor — the last PLAIN check. Shift-clicks
     *  never move it (continuation semantics); exitSelectMode clears it. */
    selectAnchorId: null as string | null,
    /** Long batch paths only (applyToAllMatching, runFilters, createFolder,
     *  undo loops) — re-entry guards, NOT a rapid-action gate (bug A1:
     *  the old writeBusy early-returns silently dropped every action
     *  after the first; the write queue below owns serialization now). */
    writeBusy: false,
    /** P1 item 1: queued write round-trips in flight (UI spinners read
     *  this; 0 = everything settled). */
    pendingWrites: 0,
    /** The open-then-mark-read timer for the current selection. */
    markReadTimer: null as ReturnType<typeof setTimeout> | null,
    /** The rows the optimistic read-flip flipped (rolled back on every
     *  non-accepting exit — see armReadFlip/scheduleMarkRead). */
    markReadFlipped: [] as MessageSummary[],
    /** The write-intent token of the optimistic read-flip (0 = none). */
    markReadToken: 0,
    /** Reactive mirror of writeIntents.ids() — rows with an unconfirmed
     *  read/flag/tag change carry the "syncing" mark. */
    intentIds: [] as string[],
    /** Bumped by every EXPLICIT read-state write (applyPatch with a read
     *  patch). The automatic mark-read binds the seq it was armed under and
     *  refuses to complete over a newer explicit write — the user's hand
     *  owns the flag from that moment (review fix). */
    readPatchSeq: 0,
    /** Bumped ONLY by the keyboard walk (App.vue's j/k/arrows →
     *  selectPrev/selectNext({ keyboard })). The register pane reads it to
     *  move DOM focus with the selection — clicks, the reader's prev/next
     *  buttons and background refreshes must never steal focus (review
     *  fix: focus was inferred from the selected index before). */
    keyboardWalk: 0,
    /** Rows moved out of a folder, suppressed until an IMAP echo settles:
     *  id → { until, to } — the row stays hidden while the register still
     *  shows it under its OLD folder. */
    pendingMoves: new Map<string, PendingMove>(),

    /* ---- Stage 2 ---- */
    /** Remote-image consent: message ids the user explicitly allowed this
     *  session (never persisted — consent is per message, per session). */
    remoteImagesAllowed: new Set<string>(),

    /* ---- WP 2.2/2.3: raw headers, one lazy entry per opened record ---- */
    headersById: new Map<string, MessageHeaders>(),
  }),
  getters: {
    selectedIndex(state): number {
      return state.messages.findIndex((m) => m.id === state.selectedId);
    },
    selectedSummary(state): MessageSummary | null {
      return state.messages.find((m) => m.id === state.selectedId) ?? null;
    },
    selectedDetail(state): MessageDetail | null {
      return state.selectedId
        ? (state.detailById.get(state.selectedId) ?? null)
        : null;
    },
    /** The conversation in chronological order, bodies when fetched. */
    thread(state): Array<{
      summary: MessageSummary;
      detail: MessageDetail | null;
      isCurrent: boolean;
    }> {
      return state.threadSummaries.map((summary) => ({
        summary,
        detail: state.threadDetails.get(summary.id) ?? null,
        isCurrent: summary.id === state.selectedId,
      }));
    },
    prevId(state): string | null {
      const index = state.messages.findIndex((m) => m.id === state.selectedId);
      return index > 0 ? (state.messages[index - 1]?.id ?? null) : null;
    },
    nextId(state): string | null {
      const index = state.messages.findIndex((m) => m.id === state.selectedId);
      return index >= 0 && index < state.messages.length - 1
        ? (state.messages[index + 1]?.id ?? null)
        : null;
    },
    scopeLabel(): string {
      const accounts = useAccountsStore();
      if (!accounts.scopeFolder) return "All mail";
      for (const folders of Object.values(accounts.foldersByAccount)) {
        const folder = folders.find((f) => f.path === accounts.scopeFolder);
        if (folder) return folder.name;
      }
      // WP 3.2: a virtual folder is scoped by its saved-search path.
      const saved = accounts.savedSearches.find(
        (f) => f.path === accounts.scopeFolder,
      );
      return saved?.name ?? "Folder";
    },
    /** Paperclip hint for a row: true/false when known, undefined when not. */
    derivedAttachments(state) {
      return (id: string): boolean | undefined =>
        state.attachmentsKnown.get(id);
    },
    /** The backend carries a write tier (real sidecar post-W1, mock demo). */
    canOrganize(): boolean {
      return getBackend().updateMessages !== undefined;
    },
    /** WP 7.2: delete rides the always-enabled updateMessage trash flag —
     *  no probe needed; this SPA-side flag is the only gate for it. */
    canDelete(): boolean {
      return this.actionsVisible && getBackend().updateMessages !== undefined;
    },
    /** The combined switch: affordances show only when both gates are open. */
    actionsVisible(): boolean {
      return useSettingsStore().showActions && this.canOrganize;
    },
    /** The open record sits in a Drafts folder (the composer owns those). */
    selectedIsDraft(): boolean {
      const summary = this.selectedSummary;
      if (!summary) return false;
      return (
        useAccountsStore().folderByPath(summary.folderPath)?.kind === "drafts"
      );
    },
    checkedCount(state): number {
      return state.checkedIds.length;
    },
    /** Ids whose change is not confirmed by the server yet (queued, in
     *  flight, or accepted and inside its confirmation window). */
    syncingIds(state): Set<string> {
      const ids = new Set(state.intentIds);
      for (const [id, move] of state.pendingMoves)
        if (!move.confirmed) ids.add(id);
      return ids;
    },
    syncingCount(): number {
      return this.syncingIds.size;
    },
    /** WP 4.7: the quiet agate feed-status line ("live feed: 60 s poll"),
     *  or the degraded form ("feed degraded: <pollError> — retrying").
     *  Null when the feed never announced a cadence (hide, don't guess). */
    feedLine(state): string | null {
      if (state.feedPollError)
        return `feed degraded: ${state.feedPollError} — retrying`;
      if (state.feedPollMs !== null)
        return `live feed: ${Math.round(state.feedPollMs / 1000)} s poll`;
      return null;
    },
    /** The checked rows that are actually on the loaded pages. */
    checkedItems(state): MessageRef[] {
      const refs: MessageRef[] = [];
      for (const row of state.messages) {
        if (state.checkedIds.includes(row.id))
          refs.push({ id: row.id, folderPath: row.folderPath });
      }
      return refs;
    },
    /** The scope a TYPED query is implicitly filed under (Stage 2 search
     * scoping — the metaphor stays in code): All mail → null (the server
     * skips Trash/Junk), Current account → the account's root URI, Current
     * folder → the rail's scope. Untyped browsing keeps the rail's
     * explicit scope untouched.
     */
    typedScopeFolder(state): string | null {
      const accounts = useAccountsStore();
      const settings = useSettingsStore();
      if (!state.searchText) return accounts.scopeFolder;
      switch (settings.searchScope) {
        case "account": {
          const root = accounts.accountRootPath(accounts.selectedAccountId);
          return root ?? null;
        }
        case "folder":
          return accounts.scopeFolder;
        default:
          return null;
      }
    },
    /** Human label of the effective typed scope — the chip next to results. */
    typedScopeLabel(state): string | null {
      const accounts = useAccountsStore();
      const settings = useSettingsStore();
      if (!state.searchText) return null;
      const scope = this.typedScopeFolder;
      if (!scope) return "All mail";
      for (const account of accounts.accounts) {
        const folders = accounts.foldersByAccount[account.id] ?? [];
        const root = accounts.accountRootPath(account.id);
        if (root && scope === root) return settings.accountLabel(account);
        const hit = folders.find((f) => f.path === scope);
        if (hit) return hit.name;
      }
      return "Folder";
    },
  },

  actions: {
    buildArgs(extra: { maxResults?: number; offset?: number }) {
      // Attachment filters win over body search (the addon refuses the
      // combination); group modes drop body search too.
      const attachmentActive = this.attachmentType !== null;
      return {
        text: this.searchText,
        unreadOnly: this.unreadOnly || undefined,
        flaggedOnly: this.flaggedOnly || undefined,
        // Typed queries carry the implicit Search-scope setting; untyped
        // browsing keeps the rail's explicit folder scope.
        scopeFolder: this.typedScopeFolder,
        searchBody:
          (!attachmentActive &&
            this.listMode === "entries" &&
            this.bodySearch) ||
          undefined,
        attachmentType: this.attachmentType ?? undefined,
        tag: this.tagFilter ?? undefined,
        dateRange: this.dateRange !== "default" ? this.dateRange : undefined,
        groupBy:
          this.listMode === "senders"
            ? ("sender" as const)
            : this.listMode === "conversations"
              ? ("thread" as const)
              : undefined,
        ...extra,
      };
    },

    /** The one query branch point: entries page the register, group modes
     *  fill `groupRows` instead (messages stays empty so batch selection
     *  never sees group rows). `diffArrivals` runs ONLY when the refresh
     *  serves the same query as the page on screen (P2 item 7) — a scope
     *  switch must never read arrivals across two different queries. */
    applyListResult(result: SearchResult, append: boolean, sameQuery = true) {
      if (result.groups) {
        this.groupRows = append
          ? [...this.groupRows, ...result.groups]
          : result.groups;
        if (!append) this.messages = [];
      } else {
        const incoming = this.ingestRows(result.messages, true);
        // WP 2.11: diff AFTER the echo filter — a moved row's new id is
        // not an arrival; only new UNREAD rows accumulate behind the
        // banner. A different query than the shown page resets arrivals
        // instead of diffing (nothing "arrived" — the query changed).
        if (sameQuery) {
          this.pendingNewIds = diffArrivals(
            this.messages,
            incoming,
            this.pendingNewIds,
          );
        } else {
          this.pendingNewIds = [];
        }
        this.messages = incoming;
        this.groupRows = [];
      }
      this.totalMatches = result.totalMatches;
      this.hasMore = result.hasMore;
      this.listIncomplete = result.incomplete === true;
      if (result.warning) useToastStore().err(`Note: ${result.warning}`);
    },

    /** WP 2.11: the register is consulted, never moved — Show (or reaching
     *  the top) is how arrivals present themselves. */
    clearPendingArrivals() {
      this.pendingNewIds = [];
    },

    async refresh() {
      const seq = ++this.refreshSeq;
      const staleMark = useConnectionStore().staleSeq;
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
      // P2 item 7: capture the query identity this refresh serves, and
      // remember whether the page currently on screen is the same query.
      const key = queryKeyOf(this.buildArgs({}));
      const switching =
        (this.shownQueryKey !== "" && key !== this.shownQueryKey) ||
        (this.listSwitching &&
          this.messages.length === 0 &&
          this.groupRows.length === 0);
      const sameQuery = !switching;
      this.refreshQueryKey = key;
      this.listSwitching = switching;
      if (switching) {
        // Scope/account/folder/query changed: clear stale rows immediately so
        // the previous scope never lingers under the new scope's heading.
        this.messages = [];
        this.groupRows = [];
        this.totalMatches = 0;
        this.hasMore = false;
        this.listIncomplete = false;
        this.pendingNewIds = [];
        this.shownQueryKey = "";
        if (this.selectMode) this.exitSelectMode();
      }
      // WP 2.1: a search commit lands its URL with the debounced refresh —
      // not per keystroke, and never from SSE/move/settle refreshes.
      if (this.urlCommitPending) {
        this.urlCommitPending = false;
        useUiStore().syncRoute("push", {
          messageId: undefined,
          viaMessage: undefined,
        });
      }
      // WP 2.14: committed queries feed the suggestion ring (debounce
      // ghosts never persist — recording rides the committed refresh).
      if (this.searchText.trim())
        useSearchesStore().recordRecent(this.searchText);
      this.listLoading = true;
      this.listError = null;
      this.loadMoreError = null;
      try {
        const result = await getBackend().searchMessages(
          this.buildArgs({ maxResults: this.pageSize, offset: 0 }),
        );
        // A newer query superseded this one (search typing, SSE refresh) —
        // drop the stale page instead of clobbering the newer result.
        if (seq !== this.refreshSeq) return;
        this.applyListResult(result, false, sameQuery);
        this.shownQueryKey = key;
        // Keep the selection when the message survives the refresh; else drop it.
        if (
          this.selectedId &&
          !this.messages.some((m) => m.id === this.selectedId) &&
          !result.groups
        ) {
          this.clearSelection();
        }
        // Keep threadSummaries' read/flag/tag state in sync with refreshed rows.
        if (this.threadSummaries.length > 0) {
          const byId = new Map(this.messages.map((m) => [m.id, m]));
          this.threadSummaries = this.threadSummaries.map((row) => {
            const live = byId.get(row.id);
            return live
              ? {
                  ...row,
                  read: live.read,
                  flagged: live.flagged,
                  tags: live.tags,
                }
              : row;
          });
        }
        // WP 2.12: a successful query decays the banner's failure count.
        // A degraded (last-good cache) answer must not wipe its own
        // saved-data banner: pass the mark taken before the request.
        useConnectionStore().noteSuccess(staleMark);
        // Only persist the boot snapshot from the default unscoped "All mail"
        // view — never let Trash or a search query overwrite the boot cache.
        const accounts = useAccountsStore();
        if (
          accounts.scopeFolder === null &&
          !this.searchText.trim() &&
          !this.unreadOnly &&
          !this.flaggedOnly &&
          !this.attachmentType &&
          !this.tagFilter &&
          this.dateRange === "default" &&
          this.listMode === "entries"
        ) {
          scheduleBootSnapshotPersist(); // keep the repeat-visit snapshot fresh
        }
      } catch (cause) {
        if (seq !== this.refreshSeq) return;
        this.listError =
          cause instanceof Error
            ? cause.message
            : "The message list could not be loaded.";
        // WP 2.12: retryable failures feed the connection banner; an
        // access-session expiry is sticky and outranks the counter.
        if (isRetryableError(cause)) useConnectionStore().noteFailure();
        if (isSessionExpiredError(cause))
          useConnectionStore().noteSessionExpired();
      } finally {
        if (seq === this.refreshSeq) {
          this.listLoading = false;
          this.listSwitching = false;
          this.listAppending = false;
        }
      }
    },

    async loadMore() {
      if (!this.hasMore || this.listLoading || this.listAppending) return;
      const seq = this.refreshSeq;
      this.listAppending = true;
      this.loadMoreError = null;
      try {
        const result = await getBackend().searchMessages(
          this.buildArgs({
            maxResults: this.pageSize,
            offset:
              this.listMode === "entries"
                ? this.messages.length
                : this.groupRows.length,
          }),
        );
        if (seq !== this.refreshSeq) return; // superseded mid-flight
        if (result.groups) {
          const seen = new Set(
            this.groupRows.map((g) => `${g.kind}:${g.label}`),
          );
          const fresh = result.groups.filter(
            (g) => !seen.has(`${g.kind}:${g.label}`),
          );
          this.groupRows.push(...fresh);
          this.totalMatches = result.totalMatches;
          this.hasMore = result.hasMore;
        } else {
          const seen = new Set(this.messages.map((m) => m.id));
          const fresh = this.ingestRows(result.messages).filter(
            (m) => !seen.has(m.id),
          );
          this.messages.push(...fresh);
          this.totalMatches = result.totalMatches;
          this.hasMore = result.hasMore;
        }
        if (result.warning) useToastStore().err(`Note: ${result.warning}`);
      } catch (cause) {
        if (seq !== this.refreshSeq) return;
        // P2 item 6 (bug A6): one transient 502 must not end the list for
        // good — hasMore stays, the footer offers an inline Retry. A
        // refresh or a scope/query change clears this.
        this.loadMoreError =
          cause instanceof Error
            ? cause.message
            : "Loading more messages failed.";
      } finally {
        if (seq === this.refreshSeq) this.listAppending = false;
      }
    },

    /** P2 item 6: the footer's Retry — clears the error and re-fetches. */
    async retryLoadMore() {
      this.loadMoreError = null;
      await this.loadMore();
    },

    setSearchText(text: string) {
      this.searchText = text;
      // The body-search chip requires a non-empty term — reset it with the
      // search (the addon refuses searchBody without a query).
      if (!text) this.bodySearch = false;
      // WP 2.1: the URL commits with the debounced refresh, not per keystroke.
      this.urlCommitPending = true;
      this.scheduleRefresh();
    },

    toggleUnreadFilter() {
      this.unreadOnly = !this.unreadOnly;
      void this.refresh();
    },

    toggleFlaggedFilter() {
      this.flaggedOnly = !this.flaggedOnly;
      void this.refresh();
    },

    /** WP 1.1: the "Full text" chip (needs a non-empty search term — the
     *  addon refuses searchBody without a query). */
    toggleBodySearch() {
      this.bodySearch = !this.bodySearch;
      this.scheduleRefresh();
    },

    /** WP 1.2: the attachment chips (PDF / images). Attachment filters win
     *  over body search — the addon refuses the combination; a one-time
     *  note says so. */
    toggleAttachmentType(type: "pdf" | "image") {
      this.attachmentType = this.attachmentType === type ? null : type;
      if (this.attachmentType && this.bodySearch) {
        this.bodySearch = false;
        useToastStore().err(
          "Note: body search dropped — attachment filter replaces it.",
        );
      }
      this.scheduleRefresh();
    },

    /** WP 1.4: the tag chip filter; an unknown tag is answered with the
     *  addon's warning (toasted by refresh) and matched as a raw keyword. */
    toggleTagFilter(tag: string) {
      this.tagFilter = this.tagFilter === tag ? null : tag;
      void this.refresh();
    },

    /** WP 1.5: the list-mode switch (entries / senders / conversations).
     *  Group rows are not messages, so selection state never survives. */
    setListMode(mode: "entries" | "senders" | "conversations") {
      if (this.listMode === mode) return;
      this.listMode = mode;
      this.exitSelectMode();
      this.clearSelection();
      void this.refresh();
    },

    /** Senders mode activation: re-run as a from:-scoped entries query. */
    openSender(label: string) {
      const address =
        label.match(/<([^>]+)>/)?.[1] ?? label.split(/\s+/).pop() ?? label;
      this.setListMode("entries");
      this.setSearchText(`from:${address}`);
    },

    /** Conversations mode activation: open the newest member's record. */
    openGroupLatest(row: GroupRow) {
      if (row.kind === "sender") {
        this.openSender(row.label);
        return;
      }
      void this.select(row.latestId);
    },

    /** WP 1.3: switch the register's date scope and refile the page. */
    setDateRange(range: DateRange) {
      this.dateRange = range;
      void this.refresh();
    },

    /** Debounce keystroke searches; SSE refreshes share the same path.
     *  A pending refresh is never postponed: if one is already scheduled
     *  for earlier, a later nudge (SSE poll, settle pass) keeps the
     *  earlier deadline — the user's query must not wait for the pipe. */
    scheduleRefresh(delay = 300) {
      const deadline = Date.now() + delay;
      if (this.refreshTimer && this.refreshDeadline <= deadline) return;
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
      this.refreshDeadline = deadline;
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        this.refreshDeadline = 0;
        void this.refresh();
      }, delay);
    },

    /** One-shot extra refresh that does NOT clear the debounce timer (used
     *  after moves, so a settle pass can't be swallowed by scheduleRefresh). */
    scheduleSettleRefresh(delay: number) {
      setTimeout(() => {
        if (this.listLoading || this.listAppending) return;
        void this.refresh();
      }, delay);
    },

    async select(
      id: string,
      via?: MessageSummary,
      opts: {
        route?: "push" | "replace" | "none";
        keyboard?: boolean;
        force?: boolean;
      } = {},
    ) {
      if (this.selectedId === id && !opts.force) return;
      const previous = this.selectedId;
      // Ownership token for this open: every async continuation (fetch,
      // catch, finally) below refuses to touch state if a newer open (or a
      // cached open) superseded it (review fix, Greptile P1 — a stale
      // fetch's finally skipped clearing detailLoading, wedging the reader
      // on the skeleton while a cached message showed).
      const open = ++this.openSeq;
      this.cancelMarkRead(); // a new selection abandons the previous open's timer
      this.selectedId = id;
      this.failedSelectTarget = null;
      this.loadingMoreBody = false;
      if (opts.keyboard) this.keyboardWalk++; // the ONLY focus-carrying signal (see MessageListPane)
      this.detailError = null;
      this.bodyError = null;
      this.resetThread();
      // Second edition: the optimistic read-flip fires BEFORE the fetch —
      // an unread row reads as read instantly; every failure path below
      // rolls it back via cancelMarkRead.
      this.armReadFlip(id);
      // WP 2.1: the URL follows the open record — push by default, replace
      // on prev/next walks (no history spam), "none" when a popstate or
      // boot restore applied the route itself.
      const route = opts.route ?? "push";
      if (route !== "none") {
        const folderPath =
          this.messages.find((m) => m.id === id)?.folderPath ??
          this.fromGroupRow(id)?.folderPath ??
          via?.folderPath ??
          this.detailById.get(id)?.folderPath ??
          null;
        if (folderPath)
          useUiStore().syncRoute(route, {
            messageId: id,
            folderPath,
            ...(route === "push" ? { viaMessage: true } : {}),
          });
      }
      if (!this.detailById.has(id)) {
        // The register (entries), a group row (conversations mode) or an
        // explicit ref (digest popover) may be the referrer.
        const summary =
          this.messages.find((m) => m.id === id) ??
          this.fromGroupRow(id) ??
          via ??
          null;
        if (!summary) return;
        this.detailLoading = true;
        try {
          const detail = await getBackend().getMessage(
            summary.id,
            summary.folderPath,
          );
          this.cacheDetail(this.withFolderPath(detail, summary.folderPath));
          // Preload the neighbours so prev/next flips are instant (raise from
          // the vertical-feed challenger: the next record is one flip away).
          void this.preloadNeighbours(summary.id);
        } catch (cause) {
          // A stale open's FAILURE must not hijack the newer selection
          // (review fix): no error line, no route revert, no flip rollback —
          // the newer open owns all of that state now.
          if (this.selectedId !== id) return;
          this.failedSelectTarget = { id, via: summary };
          this.detailError =
            cause instanceof BackendError || cause instanceof Error
              ? cause.message
              : "Opening the message failed.";
          this.selectedId = previous;
          // URL and selection must agree (review fix): the deep link was
          // already pushed for the record that failed to open — replace it
          // with the reverted selection (the plain list when nothing was
          // selected before).
          useUiStore().syncRoute("replace");
          this.cancelMarkRead(); // the open failed — the flip rolls back
          return;
        } finally {
          // detailLoading belongs to the LATEST open (openSeq) — a stale
          // fetch never clears the newer open's flag, and the latest open
          // always clears its own (review fix, Greptile P1).
          if (this.openSeq === open) this.detailLoading = false;
        }
        // Stale open: the fetch landed for an open the user abandoned —
        // the cached detail stays (prefetch value), but the read handling
        // below belongs to the newer selection (review fix: abandoned
        // records must never get marked read).
        if (this.selectedId !== id) return;
      } else {
        // A cached answer never shows a skeleton: clear a stale in-flight
        // flag left by a superseded open (review fix, Greptile P1).
        this.detailLoading = false;
        void this.preloadNeighbours(id);
      }
      // Drafts are the composer's material, not reading material: no
      // mark-as-read on open, no conversation panel.
      if (this.selectedIsDraft) {
        this.cancelMarkRead();
        return;
      }
      this.scheduleMarkRead(id);
      void this.loadThread();
      // WP 2.2: the raw headers trail the open (one lazy call per record);
      // failures stay silent — the headers viewer simply doesn't appear.
      void this.loadHeaders(id, via ?? this.fromGroupRow(id) ?? undefined);
    },

    /** Prefetch on intent (second edition): a row hover/focus fires the
     *  detail fetch into the cache without selecting — opening a
     *  prefetched record is instant. Silent by contract: a failed prefetch
     *  means nothing, the real open fetches (and reports) honestly.
     *  P1 item 1: prefetch is a READ — it no longer defers to the write
     *  queue (writes queue their own calls; reads never block them). */
    async prefetch(row: MessageRef) {
      if (this.detailById.has(row.id) || this.selectedId === row.id) return;
      try {
        const detail = await getBackend().getMessage(row.id, row.folderPath);
        this.cacheDetail(this.withFolderPath(detail, row.folderPath));
      } catch {
        /* nothing owed — the open path owns the error surface */
      }
    },

    /** Fire-and-forget headers fetch (List-Unsubscribe + raw viewer). */
    async loadHeaders(id: string, via?: MessageSummary) {
      const backend = getBackend();
      if (
        typeof backend.getMessageHeaders !== "function" ||
        this.headersById.has(id)
      )
        return;
      const summary =
        this.messages.find((m) => m.id === id) ?? this.fromGroupRow(id) ?? via;
      if (!summary) return;
      try {
        this.headersById.set(
          id,
          await backend.getMessageHeaders(id, summary.folderPath),
        );
      } catch {
        /* an errored headers read renders nothing — never a lie */
      }
    },

    headersFor(id: string | null): MessageHeaders | undefined {
      return id ? this.headersById.get(id) : undefined;
    },

    /* ---- W1 organize (Round 3): mark-as-read on open ---- */

    /** The optimistic read-flip (second edition): the opened row READS as
     *  read the moment it opens — the perceived-speed win. All gates
     *  (actions visible, actually unread, not a draft, per-account
     *  mark-on-open pref) are checked synchronously; the WRITE still waits
     *  for the dwell delay in scheduleMarkRead. Every exit path rolls the
     *  flip back honestly — a row never stays visually read that the
     *  backend did not accept. */
    armReadFlip(id: string) {
      const settings = useSettingsStore();
      const accounts = useAccountsStore();
      const summary = this.messages.find((m) => m.id === id);
      if (!summary || summary.read) return;
      if (!this.actionsVisible) return;
      if (accounts.folderByPath(summary.folderPath)?.kind === "drafts") return;
      if (
        !settings.markReadOnOpenFor(
          accounts.accountOfFolder(summary.folderPath),
        )
      )
        return;
      this.markReadFlipped = this.rowsById(id).filter((row) => !row.read);
      for (const row of this.markReadFlipped) row.read = true;
      // The flip survives a refresh during the dwell (and the write's
      // round-trip after it): cancelMarkRead drops it, the write acks it.
      if (this.markReadToken) writeIntents.drop(this.markReadToken);
      this.markReadToken = writeIntents.record([id], { read: true });
    },

    /** Arm the delayed mark-as-read write for the opened record. If the
     *  optimistic flip hasn't happened yet (this is the only entry point —
     *  the unit-tested seam), it flips here under the same gates. The addon
     *  is stateless — "accepted" is not durability; the next folder refresh
     *  reconciles. A refused write rolls the flip back silently (the entry
     *  returns to unread; the honest state wins).
     *
     *  OWNERSHIP (review fix — CodeRabbit major + two Greptile P1s): the
     *  write binds to THIS open operation — the selection snapshot, the
     *  flip rows it armed, and the record it serves. A selection that moved
     *  on cancels (and un-flips) via cancelMarkRead; the fired timer
     *  re-verifies ownership before writing, so an abandoned open can never
     *  mark a record read, and an explicit read write (readPatchSeq) always
     *  outranks the automatic one. */
    scheduleMarkRead(id: string) {
      // A stale open's fetch must not arm (or re-arm) an auto-read for a
      // record the user has since abandoned (review fix, Greptile P1 —
      // "Abandoned emails get marked read").
      if (this.selectedId !== id) return;
      if (!this.actionsVisible || this.markReadFlipped.length === 0)
        this.armReadFlip(id);
      if (!this.actionsVisible || this.markReadFlipped.length === 0) return;
      if (this.markReadTimer) clearTimeout(this.markReadTimer); // one live auto-read at a time
      const owner = this.selectedId;
      const seq = this.readPatchSeq;
      const rows = [...this.markReadFlipped];
      const token = this.markReadToken;
      const target =
        this.messages.find((m) => m.id === id) ?? this.selectedSummary ?? null;
      const unflip = () => {
        writeIntents.drop(token);
        for (const row of this.rowsById(id)) row.read = false;
        for (const row of rows) row.read = false;
      };
      this.markReadTimer = setTimeout(async () => {
        this.markReadTimer = null;
        // the write now owns the flip — a later cancel must not un-flip it
        this.markReadFlipped = [];
        if (this.markReadToken === token) this.markReadToken = 0;
        if (this.selectedId !== owner) return; // stale — the newer cancel already un-flipped
        if (!target) {
          unflip();
          return;
        }
        if (this.readPatchSeq !== seq) {
          writeIntents.drop(token); // an explicit read write owns the flag now
          return;
        }
        // NOTE: target.read is true by now — that is OUR OWN optimistic
        // flip, not a reason to skip the write. (cancelMarkRead is the path
        // that undoes a flip whose open was abandoned; reaching a fired
        // timer means the open held.)
        const backend = getBackend();
        if (typeof backend.updateMessages !== "function") {
          unflip();
          return;
        }
        try {
          const result = await backend.updateMessages(
            [{ id: target.id, folderPath: target.folderPath }],
            { read: true },
          );
          if (result.notFound.length > 0) {
            // gone or moved between open and write — un-flip honestly
            // (unless an explicit read write owns the rows now)
            if (this.readPatchSeq === seq) unflip();
            else writeIntents.drop(token);
          } else if (this.readPatchSeq === seq) {
            writeIntents.ack(token);
            this.armConfirmTimer();
            // Reconcile the CURRENT copies at write time (review fix): a
            // thread load or register replacement that landed after the
            // flip carries its own unread row object — the success updates
            // it through rowsById, and a later refresh cannot undo this.
            for (const row of this.rowsById(target.id)) row.read = true;
          } else writeIntents.drop(token);
          void useAccountsStore().refreshUnread();
        } catch {
          if (this.readPatchSeq === seq) unflip();
          else writeIntents.drop(token);
        }
      }, MARK_READ_DELAY_MS);
    },

    cancelMarkRead() {
      if (this.markReadTimer) {
        clearTimeout(this.markReadTimer);
        this.markReadTimer = null;
      }
      // an abandoned open un-flips — the write never happened
      if (this.markReadToken) {
        writeIntents.drop(this.markReadToken);
        this.markReadToken = 0;
      }
      if (this.markReadFlipped.length > 0) {
        for (const row of this.markReadFlipped) row.read = false;
        this.markReadFlipped = [];
      }
    },

    resetThread() {
      this.threadSummaries = [];
      this.threadDetails = new Map();
      this.threadError = null;
      this.threadExpanded = false;
    },

    /** getMessage answers carry no folderPath — always pair a record with
     *  the folder path of the summary it was opened from. */
    withFolderPath(detail: MessageDetail, fallback: string): MessageDetail {
      return detail.folderPath ? detail : { ...detail, folderPath: fallback };
    },

    /** A minimal ref for a group row's newest member (conversations mode:
     *  the register carries no message rows to find it in). */
    fromGroupRow(id: string): MessageSummary | null {
      const group = this.groupRows.find((g) => g.latestId === id);
      if (!group) return null;
      return {
        id,
        folderPath: group.latestFolderPath,
        subject: group.kind === "thread" ? group.label : group.detail,
        author: group.kind === "thread" ? group.detail : group.label,
        recipients: "",
        ccList: "",
        date: group.latestDate,
        read: group.unread === 0,
        flagged: false,
        tags: [],
        preview: "",
      };
    },

    /** Load the conversation the selected message belongs to. Both awaits
     *  are guarded by the open-seq/selection check (P2 item 8, bug A7): a
     *  superseded load's continuation must not write, and its finally must
     *  not clear the newer load's flag. */
    async loadThread() {
      const detail = this.selectedDetail;
      if (!detail) return;
      const summary = this.selectedSummary;
      const folderPath = summary?.folderPath || detail.folderPath;
      const open = this.openSeq;
      const id = detail.id;
      this.threadLoading = true;
      this.threadError = null;
      try {
        const result = await getBackend().getThread(detail.id, folderPath);
        if (this.selectedId !== id || this.openSeq !== open) return; // selection moved on meanwhile
        this.threadSummaries = writeIntents.overlay(result.messages);
        this.reportContradictions();
        if (result.messages.length > 1) {
          const missing = result.messages
            .filter(
              (m) =>
                !this.threadDetails.has(m.id) && !this.detailById.has(m.id),
            )
            .map((m) => ({ id: m.id, folderPath: m.folderPath }));
          if (missing.length > 0) {
            const details = await getBackend().getMessages(missing);
            if (this.selectedId !== id || this.openSeq !== open) return;
            for (const d of details) {
              this.threadDetails.set(d.id, d);
              this.noteAttachments(d);
            }
          }
          // Reuse already-cached details (selected + preloaded neighbours).
          for (const m of result.messages) {
            const cached = this.detailById.get(m.id);
            if (cached && !this.threadDetails.has(m.id))
              this.threadDetails.set(m.id, cached);
          }
        }
      } catch (cause) {
        if (this.selectedId !== id || this.openSeq !== open) return;
        this.threadError =
          cause instanceof Error
            ? cause.message
            : "The conversation could not be loaded.";
      } finally {
        // threadLoading belongs to the CURRENT load only — a stale load's
        // finally never clears a newer one's flag (P2 item 8).
        if (this.selectedId === id && this.openSeq === open)
          this.threadLoading = false;
      }
    },

    toggleThreadExpanded() {
      this.threadExpanded = !this.threadExpanded;
    },

    async preloadNeighbours(id: string) {
      const index = this.messages.findIndex((m) => m.id === id);
      for (const offset of [-1, 1]) {
        const neighbour = this.messages[index + offset];
        if (neighbour && !this.detailById.has(neighbour.id)) {
          try {
            const detail = await getBackend().getMessage(
              neighbour.id,
              neighbour.folderPath,
            );
            this.cacheDetail(this.withFolderPath(detail, neighbour.folderPath));
          } catch {
            /* preload failures are silent — the row loads on demand */
          }
        }
      }
    },

    noteAttachments(detail: MessageDetail) {
      this.attachmentsKnown.set(detail.id, detail.attachments.length > 0);
    },

    cacheDetail(detail: MessageDetail) {
      this.detailById.set(detail.id, detail);
      if (!this.detailOrder.includes(detail.id))
        this.detailOrder.push(detail.id);
      while (this.detailOrder.length > DETAIL_CACHE_MAX) {
        const evicted = this.detailOrder.shift();
        if (evicted && evicted !== this.selectedId)
          this.detailById.delete(evicted);
      }
      this.noteAttachments(detail);
    },

    /** Retry the most recent failed open (ReaderPane "Try again" button). */
    retryFailedSelect() {
      const target = this.failedSelectTarget;
      if (target) {
        void this.select(target.id, target.via, { force: true });
        return;
      }
      const summary = this.selectedSummary;
      if (summary) {
        void this.select(summary.id, summary, { force: true });
      }
    },

    /** Fetch the rest of a truncated body via `bodyOffset` paging and splice
     *  it into the cached record — no full refetch needed. */
    async loadMoreBody() {
      const detail = this.selectedDetail;
      if (!detail || !detail.bodyTruncated || this.loadingMoreBody) return;
      const open = this.openSeq;
      const id = detail.id;
      this.loadingMoreBody = true;
      this.bodyError = null;
      try {
        const backend = getBackend();
        const summary = this.selectedSummary;
        const folderPath = summary?.folderPath || detail.folderPath;
        let body = detail.body;
        let next: number | undefined = detail.nextBodyOffset;
        let truncated: boolean = detail.bodyTruncated;
        let guard = 0;
        while (truncated && next && guard++ < 20) {
          const chunk: BodyChunk = await backend.getMessageBodyChunk(
            detail.id,
            folderPath,
            next,
          );
          if (this.selectedId !== id || this.openSeq !== open) return;
          body += chunk.text;
          next = chunk.nextBodyOffset;
          truncated = chunk.bodyTruncated;
        }
        this.cacheDetail({
          ...detail,
          body,
          bodyTruncated: truncated,
          nextBodyOffset: next,
        });
      } catch {
        if (this.selectedId !== id || this.openSeq !== open) return;
        this.bodyError = "Loading the rest of this message failed.";
      } finally {
        if (this.selectedId === id && this.openSeq === open) {
          this.loadingMoreBody = false;
        }
      }
    },

    selectPrev(opts: { keyboard?: boolean } = {}) {
      const prev = this.prevId;
      // WP 2.1: walking prev/next replaces the entry — history keeps the
      // step before the first open, not every j/k.
      if (prev)
        void this.select(prev, undefined, {
          route: "replace",
          keyboard: opts.keyboard,
        });
    },
    selectNext(opts: { keyboard?: boolean } = {}) {
      const next = this.nextId;
      if (next)
        void this.select(next, undefined, {
          route: "replace",
          keyboard: opts.keyboard,
        });
    },
    clearSelection() {
      this.cancelMarkRead();
      this.selectedId = null;
      // WP 2.1: keep the URL honest (replace — Escape is not a navigation).
      useUiStore().syncRoute("replace", {
        messageId: undefined,
        viaMessage: undefined,
      });
    },

    /* ---- W1 organize (Round 3): the reversible write tier ---- */

    /** P1 item 1: the FIFO write queue — every action's backend round-trip
     *  runs serially, in call order, and `pendingWrites` tracks the count. */
    enqueueWrite(label: string, run: () => Promise<void>) {
      getWriteQueue().push(label, run);
    },

    /** Resolves when the write queue is drained (tests + the harnesses'
     *  settle passes; UI code never needs it — state is reactive). */
    async whenWritesSettle(): Promise<void> {
      const queue = getWriteQueue();
      // The counter decrements BEFORE a drained entry's finally-block
      // refreshes run — one extra beat lets those land too.
      while (queue.pending > 0 || queue.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    },

    /** Every server row enters the register through here: move echoes
     *  dropped, hidden accounts dropped, pending read/flag/tag intents
     *  re-applied (a refresh must never paint pre-write state back), and
     *  changes the server contradicted past their window reported.
     *  `complete` = the answer is a whole first page of the current query
     *  (refresh/boot) — only then does a missing moved row count as
     *  confirmed; a loadMore page proves nothing about absent rows. */
    ingestRows(rows: MessageSummary[], complete = false): MessageSummary[] {
      const out = writeIntents.overlay(
        this.filterHiddenAccounts(this.filterMoveEchoes(rows, complete)),
      );
      this.reportContradictions();
      return out;
    },

    /** The backend accepted a move: open each id's confirmation window
     *  (ids the backend did not find were never moved — un-suppress). */
    ackMoves(ids: string[], notFound: string[]) {
      const now = Date.now();
      const missing = new Set(notFound);
      for (const id of ids) {
        const entry = this.pendingMoves.get(id);
        if (!entry) continue;
        if (missing.has(id)) {
          this.pendingMoves.delete(id);
        } else {
          entry.ackedAt = now;
          entry.until = now + MOVE_ECHO_MS;
        }
      }
      this.armConfirmTimer();
    },

    /**
     * Hide rows the server still echoes under their OLD folder after a
     * move (IMAP copies settle asynchronously): unconditionally while the
     * move is queued/in flight, for MOVE_ECHO_MS after the ack. A row that
     * shows up under its new home is kept (and confirms the move). A row
     * still under its old folder after the window shows again and is
     * reported — the server's state wins, and the user is told.
     */
    filterMoveEchoes(
      rows: MessageSummary[],
      complete = false,
    ): MessageSummary[] {
      if (this.pendingMoves.size === 0) return rows;
      const now = Date.now();
      const present = new Set(rows.map((m) => m.id));
      const out = rows.filter((m) => {
        const pending = this.pendingMoves.get(m.id);
        if (!pending) return true;
        if (m.folderPath === pending.to) {
          pending.confirmed = true;
          return true;
        }
        if (now < pending.until) return false;
        this.pendingMoves.delete(m.id);
        moveContradictions.push({
          id: m.id,
          folderPath: m.folderPath,
          to: pending.to,
        });
        return true;
      });
      for (const [id, pending] of this.pendingMoves) {
        if (pending.ackedAt === null) continue;
        if (complete && !present.has(id)) pending.confirmed = true;
        if (now >= pending.until && !present.has(id))
          this.pendingMoves.delete(id);
      }
      return out;
    },

    /** One toast for every change the server contradicted past its
     *  confirmation window — the register already shows the server's
     *  state; Retry re-sends the change through the normal write path. */
    reportContradictions() {
      const intents = writeIntents.takeContradictions();
      const moves = moveContradictions;
      moveContradictions = [];
      const count = intents.length + moves.length;
      if (count === 0) return;
      const accounts = useAccountsStore();
      const moveLabel = (to: string) => {
        const folder = accounts.folderByPath(to);
        return folder?.kind === "trash"
          ? "Moved to Trash"
          : `Moved to ${folder?.name ?? "folder"}`;
      };
      const label =
        count === 1
          ? `“${intents[0] ? patchLabel(intents[0].patch) : moveLabel(moves[0]!.to)}”`
          : `${count} changes`;
      const retry = () => {
        const byPatch = new Map<
          string,
          { patch: IntentPatch; items: MessageRef[] }
        >();
        for (const c of intents) {
          const key = JSON.stringify(c.patch);
          const group = byPatch.get(key) ?? { patch: c.patch, items: [] };
          group.items.push({ id: c.id, folderPath: c.folderPath });
          byPatch.set(key, group);
        }
        for (const { patch, items } of byPatch.values())
          void this.applyPatch(items, patch, { undo: true }, patchLabel(patch));
        const byTarget = new Map<string, MessageRef[]>();
        for (const m of moves) {
          const refs = byTarget.get(m.to) ?? [];
          refs.push({ id: m.id, folderPath: m.folderPath });
          byTarget.set(m.to, refs);
        }
        for (const [to, refs] of byTarget) {
          const folder = accounts.folderByPath(to);
          if (folder) void this.moveTo(refs, folder, { undoable: false });
        }
      };
      useToastStore().push({
        kind: "err",
        text: `Thunderbird hasn't applied ${label} yet — showing its current state.`,
        action: { label: "Retry", run: retry },
      });
    },

    /** Refresh when the earliest open confirmation window closes (+1 s),
     *  so an unapplied change is surfaced even if nothing else refreshes;
     *  re-arms for the next window afterwards. */
    armConfirmTimer() {
      if (confirmTimer) {
        clearTimeout(confirmTimer);
        confirmTimer = null;
      }
      let next = writeIntents.nextDeadline();
      for (const move of this.pendingMoves.values()) {
        if (move.ackedAt === null || move.confirmed) continue;
        if (next === null || move.until < next) next = move.until;
      }
      if (next === null) return;
      const delay = Math.max(5_000, next - Date.now() + 1_000);
      confirmTimer = setTimeout(() => {
        confirmTimer = null;
        void this.refresh().finally(() => {
          // Whatever the refresh could not see retires silently (no
          // evidence either way) — and a failed refresh must not spin.
          const now = Date.now();
          writeIntents.sweep(now);
          for (const [id, move] of this.pendingMoves)
            if (move.ackedAt !== null && now >= move.until)
              this.pendingMoves.delete(id);
          this.armConfirmTimer();
        });
      }, delay);
    },

    /** Optimistic read/unread change with rollback; confirms via an
     *  Undo slip (P5 item 18) unless silent — the auto mark-read-on-open
     *  degrades quietly and never carries a slip. */
    async setRead(
      items: MessageRef[],
      read: boolean,
      opts: { silent?: boolean } = {},
    ) {
      await this.applyPatch(
        items,
        { read },
        opts,
        read ? "Marked read" : "Marked unread",
      );
    },
    /** Optimistic flag change with rollback; reversible → Undo slip. */
    async setFlagged(items: MessageRef[], flagged: boolean) {
      await this.applyPatch(
        items,
        { flagged },
        {},
        flagged ? "Flagged" : "Flag cleared",
      );
    },

    /** WP 4.1: optimistic tag add/remove with rollback; the addon's
     *  known-tags warning surfaces via the same path. */
    async setTags(
      items: MessageRef[],
      change: { add?: string[]; remove?: string[] },
      okLabel = "Tags updated",
    ) {
      await this.applyPatch(
        items,
        { addTags: change.add, removeTags: change.remove },
        {},
        okLabel,
      );
    },

    /** Shared optimistic patch: flip rows (and the open record's summaries)
     *  immediately, then enqueue the backend round-trip on the write
     *  queue (P1 item 1 — rapid actions never drop); any failure restores
     *  THIS patch's captured values only and reports via toast.
     *  P5 item 18: every non-silent patch confirms via an Undo-bearing
     *  slip whose reversal re-enters through the write queue. Pass
     *  `undo: true` to opt OUT of the slip (a caller that already shows
     *  its own confirmation). */
    /** P5 item 18: run an undo's per-item groups (see undoGroupsOf). Each
     *  group is a plain queued patch with `undo: true` — it confirms what
     *  it did and offers no further Undo. */
    async undoPatchGroups(
      groups: Array<{ items: MessageRef[]; patch: RowPatch }>,
    ) {
      for (const group of groups) {
        await this.applyPatch(
          group.items,
          group.patch,
          { undo: true },
          undoLabelOf(group.patch),
        );
      }
    },

    async applyPatch(
      items: MessageRef[],
      patch: {
        read?: boolean;
        flagged?: boolean;
        addTags?: string[];
        removeTags?: string[];
      },
      opts: { silent?: boolean; undo?: boolean } = {},
      okLabel: string,
    ) {
      const backend = getBackend();
      // An explicit read-state write cancels the pending automatic mark-read
      // (review fix, Greptile P1): from this moment the user's hand owns the
      // flag — the auto-read must never overwrite an explicit mark-unread
      // that lands inside the 900 ms dwell. Cancel BEFORE the busy gate so
      // even a refused patch retires the timer.
      if (patch.read !== undefined && this.markReadTimer !== null) {
        // An explicit read write cancels the pending automatic mark-read —
        // but ONLY when the write touches the open message itself (review
        // fix, Greptile P1 — "Other rows cancel automatic read"): marking a
        // different row during the dwell must not cancel the record the
        // user is actually reading.
        const touchesOpen = items.some((item) => item.id === this.selectedId);
        if (touchesOpen) {
          this.readPatchSeq++;
          this.cancelMarkRead();
        }
      }
      if (!backend.updateMessages || items.length === 0) return;
      const toast = useToastStore();
      // Capture + optimistic flip on every visible copy of each row — the
      // register/thread summaries AND the cached record sheets (the reader's
      // tag chips render from the detail).
      const before: Array<{
        row: MessageSummary;
        read: boolean;
        flagged: boolean;
        tags: string[];
      }> = [];
      const beforeDetails: Array<{ detail: MessageDetail; tags: string[] }> =
        [];
      for (const item of items) {
        const detail =
          this.detailById.get(item.id) ?? this.threadDetails.get(item.id);
        if (detail) beforeDetails.push({ detail, tags: [...detail.tags] });
        for (const row of this.rowsById(item.id)) {
          before.push({
            row,
            read: row.read,
            flagged: row.flagged,
            tags: [...row.tags],
          });
          if (patch.read !== undefined) row.read = patch.read;
          if (patch.flagged !== undefined) row.flagged = patch.flagged;
          if (patch.addTags?.length || patch.removeTags?.length) {
            const tags = new Set(row.tags);
            for (const tag of patch.addTags ?? []) tags.add(tag);
            for (const tag of patch.removeTags ?? []) tags.delete(tag);
            row.tags = [...tags];
          }
        }
      }
      for (const entry of beforeDetails) {
        if (patch.addTags?.length || patch.removeTags?.length) {
          const tags = new Set(entry.detail.tags);
          for (const tag of patch.addTags ?? []) tags.add(tag);
          for (const tag of patch.removeTags ?? []) tags.delete(tag);
          entry.detail.tags = [...tags];
        }
      }
      // The captured values for the undo reversal (the optimistic flip is
      // what a successful write would overturn — undo restores `before`).
      // The undo restores each item's OWN captured state (a mixed batch
      // must not come back uniform): items are grouped by their inverse
      // patch; items the patch didn't change are left alone. The reversal
      // confirms with its own honest label and carries no further Undo.
      const undoPatch = () => {
        void this.undoPatchGroups(undoGroupsOf(items, before, patch));
      };
      // 2026-12-14: the intent outlives the row objects — every refresh
      // until the server agrees re-applies it (write-intents.ts).
      const intentToken = writeIntents.record(
        items.map((item) => item.id),
        patch,
      );
      this.enqueueWrite(okLabel, async () => {
        try {
          const result = await backend.updateMessages!(items, patch);
          writeIntents.drop(intentToken, result.notFound);
          writeIntents.ack(intentToken);
          // Confirmation: an early look (the add-on usually applies flags
          // at once) plus the timer at the window's end.
          this.scheduleRefresh(2_000);
          this.armConfirmTimer();
          if (result.notFound.length > 0 && !opts.silent) {
            toast.ok(
              `${okLabel} · ${result.notFound.length} of ${items.length} not found (already moved?)`,
            );
          } else if (!opts.silent && !opts.undo) {
            // P5 item 18: flag/read/tag writes confirm with an Undo slip —
            // the patch reversal re-enters through the write queue.
            toast.okWithAction(
              items.length > 1 ? `${okLabel} · ${result.updated}` : okLabel,
              {
                label: "Undo",
                run: undoPatch,
              },
            );
          } else if (!opts.silent) {
            toast.ok(
              items.length > 1 ? `${okLabel} · ${result.updated}` : okLabel,
            );
          }
          if (result.warning) {
            toast.err(`Note: ${result.warning}`);
            // Session-cache growth: anything the seam just applied is by
            // definition a known tag on this account — the picker offers it.
            const known = new Set(this.knownTags);
            let grew = false;
            for (const tag of [...(patch.addTags ?? [])]) {
              if (!known.has(tag)) {
                known.add(tag);
                grew = true;
              }
            }
            if (grew) this.knownTags = [...known];
          }
          void useAccountsStore().refreshUnread();
        } catch (cause) {
          // A PartialUpdateError names the ids that DID land — those keep
          // their optimistic state (server truth), only the UNAPPLIED rows
          // roll back (P2 item 9). Any other failure rolls back everything.
          const appliedSet =
            cause instanceof PartialUpdateError
              ? new Set(cause.appliedIds)
              : null;
          if (appliedSet) {
            writeIntents.ack(intentToken, Date.now(), appliedSet);
            this.armConfirmTimer();
          }
          writeIntents.drop(
            intentToken,
            items.map((item) => item.id).filter((id) => !appliedSet?.has(id)),
          );
          for (const entry of before) {
            if (appliedSet?.has(entry.row.id)) continue;
            entry.row.read = entry.read;
            entry.row.flagged = entry.flagged;
            entry.row.tags = entry.tags;
          }
          for (const entry of beforeDetails) {
            if (appliedSet?.has(entry.detail.id)) continue;
            entry.detail.tags = entry.tags;
          }
          if (!opts.silent) {
            toast.err(
              cause instanceof Error
                ? cause.message
                : "The change was rolled back.",
            );
          }
        }
      });
    },

    /**
     * Drop rows filed under a hidden account (Stage 2 per-account
     * visibility — client-side filtering; the backend keeps indexing the
     * account, so a folder-scoped refresh is still authoritative).
     */
    filterHiddenAccounts(rows: MessageSummary[]): MessageSummary[] {
      const accounts = useAccountsStore();
      if (!accounts.hasHiddenAccounts) return rows;
      return rows.filter(
        (m) => accounts.accountOfFolder(m.folderPath) !== null,
      );
    },

    /** Select the first unread row (keyboard j/k with no selection, phone). */
    selectFirstUnread(): boolean {
      const target = this.messages.find((m) => !m.read) ?? this.messages[0];
      if (!target) return false;
      void this.select(target.id);
      return true;
    },

    /* ---- Stage 2: remote-image consent ---- */

    /** The open message may render remote images for the rest of the session. */
    allowRemoteImages(id: string) {
      this.remoteImagesAllowed.add(id);
    },

    remoteImagesAllowedFor(id: string | null): boolean {
      return id !== null && this.remoteImagesAllowed.has(id);
    },

    /** Every visible copy of a row: the register, the thread panel. */
    rowsById(id: string): MessageSummary[] {
      const rows: MessageSummary[] = [];
      const main = this.messages.find((m) => m.id === id);
      if (main) rows.push(main);
      const thread = this.threadSummaries.find((m) => m.id === id);
      if (thread) rows.push(thread);
      return rows;
    },

    /**
     * Move entries to a folder: optimistic removal from the register (with
     * a local echo-suppression window), the backend round-trip enqueued on
     * the write queue (P1 item 1), refresh + tally on success, re-insert +
     * refresh on failure. No confirmation dialog — the picker click IS the
     * confirmation, and moves are reversible. WP 4.4: the settled slip
     * carries an Undo action (7 s) unless the caller declines (the
     * composer's discard is final by design).
     * P1 item 2: when the OPEN message is among the moved, the selection
     * advances to the configured neighbour (afterMoveSelect) instead of
     * clearing — computed BEFORE the optimistic removal.
     */
    async moveTo(
      items: MessageRef[],
      target: Folder,
      opts: { undoable?: boolean } = {},
    ) {
      const backend = getBackend();
      if (!backend.updateMessages || items.length === 0) return;
      const toast = useToastStore();
      const moving = new Set(items.map((i) => i.id));
      // P1 item 2: the advance target is computed from the page BEFORE the
      // optimistic removal, and the old selection is abandoned without its
      // clearSelection route churn (the advance's own select() re-routes).
      const openMovesAway =
        this.selectedId !== null && moving.has(this.selectedId);
      const advanceId = openMovesAway
        ? afterMoveTargetId(
            this.messages,
            this.selectedId,
            useSettingsStore().afterMoveSelect,
          )
        : null;
      if (openMovesAway) this.cancelMarkRead();
      if (this.selectMode) this.exitSelectMode();

      // Optimistic removal (descending so the captured indexes stay valid).
      const originals: Array<{ index: number; row: MessageSummary }> = [];
      for (let i = this.messages.length - 1; i >= 0; i--) {
        const row = this.messages[i]!;
        if (moving.has(row.id) && row.folderPath !== target.path) {
          originals.push({ index: i, row });
          this.messages.splice(i, 1);
        }
      }
      for (const item of items) {
        if (!originals.some((o) => o.row.id === item.id)) continue;
        this.pendingMoves.set(item.id, {
          until: Number.POSITIVE_INFINITY, // acked → ackMoves opens the window
          to: target.path,
          ackedAt: null,
          confirmed: false,
        });
      }
      this.totalMatches = Math.max(0, this.totalMatches - originals.length);

      // P1 item 2: land the advance selection (replace — a triage step, not
      // a history event). "list" (or nothing to advance to) restores the
      // plain list URL without opening anything.
      if (openMovesAway) {
        this.selectedId = null;
        this.resetThread();
        if (advanceId && advanceId !== this.selectedId) {
          void this.select(advanceId, undefined, { route: "replace" });
        } else {
          useUiStore().syncRoute("replace", {
            messageId: undefined,
            viaMessage: undefined,
          });
        }
      }

      // WP 4.4: the origin folder per moved id — the undo map.
      const origins = new Map<string, string>();
      for (const item of items) {
        const origin = items.find((i) => i.id === item.id)?.folderPath;
        if (origin) origins.set(item.id, origin);
      }

      this.enqueueWrite(`move → ${target.name}`, async () => {
        try {
          const result = await backend.updateMessages!(items, {
            moveTo: target.path,
          });
          this.ackMoves(
            items.map((item) => item.id),
            result.notFound,
          );
          const moved = result.updated - result.notFound.length;
          if (moved > 0) {
            // WP 4.5: the moved bodies are stale in the offline cache —
            // evicted by id (the captured ids are what the cache holds).
            void evictMessageCache(items.map((item) => item.id));
            const label = `Moved ${moved > 1 ? `${moved} messages` : "message"} to ${target.name}`;
            if (opts.undoable === false) {
              toast.ok(label);
            } else {
              toast.okWithAction(label, {
                label: "Undo",
                run: () => this.undoMove(origins, target.path),
              });
            }
          }
          if (result.notFound.length > 0) {
            toast.err(`${result.notFound.length} not found — already moved?`);
          }
          if (result.warning) toast.err(`Note: ${result.warning}`);
        } catch (cause) {
          // Roll back: re-insert at the captured positions (ascending).
          for (const { index, row } of originals.reverse()) {
            this.messages.splice(index, 0, row);
          }
          this.totalMatches += originals.length;
          for (const item of items) this.pendingMoves.delete(item.id);
          toast.err(
            cause instanceof Error
              ? cause.message
              : "The move was rolled back.",
          );
        } finally {
          // Resync with the server's view (IMAP moves settle asynchronously)
          // and refresh the tallies — both flow through refreshSeq, so a
          // pending user query still wins. IMAP copies can take tens of
          // seconds to land (and arrive under a NEW message id), so two
          // settle passes catch the server's view without the user doing
          // anything.
          void this.refresh();
          this.scheduleRefresh(5_000);
          this.scheduleSettleRefresh(20_000);
          void useAccountsStore().refreshUnread();
        }
      });
    },

    /**
     * WP 4.4: undo the last move — re-file the touched ids from the
     * destination back to their origin folders. The moved ids are the
     * CAPTURED ids (IMAP copies settle under new ids; the captured ones
     * still point at the rows we moved). pendingMoves entries for the
     * destination are deleted, else the echo suppression would hide
     * the restored rows. Failure toasts honestly and leaves rows moved.
     */
    async undoMove(origins: Map<string, string>, movedTo: string) {
      const backend = getBackend();
      if (!backend.updateMessages) return;
      const toast = useToastStore();
      // Group by origin folder (updateMessage takes one folderPath per call).
      const byOrigin = new Map<string, string[]>();
      for (const [id, origin] of origins) {
        if (!origin) continue;
        const ids = byOrigin.get(origin) ?? [];
        if (!ids.includes(id)) ids.push(id);
        byOrigin.set(origin, ids);
      }
      this.writeBusy = true;
      this.enqueueWrite("undo move", async () => {
        try {
          for (const [origin, ids] of byOrigin) {
            await backend.updateMessages!(
              ids.map((id) => ({ id, folderPath: movedTo })),
              { moveTo: origin },
            );
            for (const id of ids) {
              this.pendingMoves.delete(id);
            }
          }
          // WP 4.5: the restored bodies re-validate under their origins —
          // evict so the next open re-reads.
          void evictMessageCache([...origins.keys()]);
          toast.ok("Move undone");
        } catch (cause) {
          toast.err(
            cause instanceof Error
              ? cause.message
              : "The undo failed — the messages stay where they are.",
          );
        } finally {
          this.writeBusy = false;
          void this.refresh();
          this.scheduleRefresh(5_000);
          this.scheduleSettleRefresh(20_000);
          void useAccountsStore().refreshUnread();
        }
      });
    },

    /** WP 2.10: file the entries into their account's Archive — one move
     *  per distinct archive, the proven moveTo path wholesale. An account
     *  without an Archive answers with the honest error toast; mixed
     *  batches move what can move and say what stayed. */
    async archiveItems(items: MessageRef[]) {
      const accounts = useAccountsStore();
      const toast = useToastStore();
      if (!this.actionsVisible || items.length === 0) return;
      const byArchive = new Map<
        string,
        { folder: Folder; batch: MessageRef[] }
      >();
      const missing: MessageRef[] = [];
      for (const item of items) {
        const archive = accounts.archiveOfFolderPath(item.folderPath);
        if (!archive) {
          missing.push(item);
          continue;
        }
        const entry = byArchive.get(archive.path) ?? {
          folder: archive,
          batch: [],
        };
        entry.batch.push(item);
        byArchive.set(archive.path, entry);
      }
      if (missing.length === items.length) {
        toast.err(
          "No Archive folder in this account — file it in Thunderbird.",
        );
        return;
      }
      for (const { folder, batch } of byArchive.values()) {
        await this.moveTo(batch, folder);
      }
      if (missing.length > 0) {
        toast.err(
          `No Archive folder for ${missing.length} of ${items.length} — those ${missing.length === 1 ? "message stays" : "messages stay"} where they are.`,
        );
      }
    },

    /* ---- WP 7.2: delete to Trash (rides the always-enabled trash flag) ---- */

    /**
     * Delete entries: Trash semantics via updateMessage { trash: true } —
     * moved to Trash, recoverable via the undo slip. Optimistic removal
     * mirroring moveTo, with the same echo suppression and settle passes,
     * and the same write-queue serialization (P1 item 1). Refused inside
     * the Discarded scopes (WP 1.7) — now with an honest toast instead of
     * silence (P1 item 4); permanence there belongs to the explicit
     * Empty dialog. P1 item 2: the open row advances to its neighbour
     * like a move.
     */
    async deleteItems(items: MessageRef[], opts: { undoable?: boolean } = {}) {
      const backend = getBackend();
      const accounts = useAccountsStore();
      if (!backend.updateMessages || items.length === 0) return;
      if (accounts.scopeIsDiscarded) {
        useToastStore().err(
          `Already in ${this.scopeLabel === "Folder" ? "Trash" : this.scopeLabel} — empty the folder to remove ${items.length === 1 ? "it" : "them"} permanently.`,
        );
        return;
      }
      const toast = useToastStore();
      const accountsOf = items.map((item) => ({
        item,
        trash: accounts.trashOfFolderPath(item.folderPath),
      }));
      const unknownTrash = accountsOf.filter((entry) => !entry.trash);
      if (unknownTrash.length === items.length) {
        toast.err(
          "This account's Trash folder is unknown — delete it in Thunderbird.",
        );
        return;
      }
      const deleting = new Set(items.map((i) => i.id));
      const openDeletes =
        this.selectedId !== null && deleting.has(this.selectedId);
      const advanceId = openDeletes
        ? afterMoveTargetId(
            this.messages,
            this.selectedId,
            useSettingsStore().afterMoveSelect,
          )
        : null;
      if (openDeletes) this.cancelMarkRead();
      if (this.selectMode) this.exitSelectMode();

      // Optimistic removal (descending so the captured indexes stay valid).
      const originals: Array<{ index: number; row: MessageSummary }> = [];
      for (let i = this.messages.length - 1; i >= 0; i--) {
        const row = this.messages[i]!;
        const trashPath = accountsOf.find((e) => e.item.id === row.id)?.trash
          ?.path;
        if (deleting.has(row.id) && trashPath && row.folderPath !== trashPath) {
          originals.push({ index: i, row });
          this.messages.splice(i, 1);
        }
      }
      const sentToTrash: MessageRef[] = [];
      const origins = new Map<string, string>();
      for (const entry of accountsOf) {
        if (!entry.trash) continue;
        sentToTrash.push(entry.item);
        origins.set(entry.item.id, entry.item.folderPath);
        this.pendingMoves.set(entry.item.id, {
          until: Number.POSITIVE_INFINITY, // acked → ackMoves opens the window
          to: entry.trash.path,
          ackedAt: null,
          confirmed: false,
        });
      }
      this.totalMatches = Math.max(0, this.totalMatches - originals.length);

      // P1 item 2: advance like a move (see moveTo).
      if (openDeletes) {
        this.selectedId = null;
        this.resetThread();
        if (advanceId) {
          void this.select(advanceId, undefined, { route: "replace" });
        } else {
          useUiStore().syncRoute("replace", {
            messageId: undefined,
            viaMessage: undefined,
          });
        }
      }

      this.enqueueWrite("delete → Trash", async () => {
        try {
          const result = await backend.updateMessages!(sentToTrash, {
            trash: true,
          });
          this.ackMoves(
            sentToTrash.map((item) => item.id),
            result.notFound,
          );
          const deleted = result.updated - result.notFound.length;
          if (deleted > 0) {
            // WP 4.5: deleted bodies are stale in the offline cache.
            void evictMessageCache(sentToTrash.map((item) => item.id));
            const label = `Moved ${deleted > 1 ? `${deleted} messages` : "message"} to Trash`;
            if (opts.undoable === false) {
              toast.ok(label);
            } else {
              toast.okWithAction(label, {
                label: "Undo",
                run: () => this.undoDelete(origins),
              });
            }
          }
          if (result.notFound.length > 0) {
            toast.err(`${result.notFound.length} not found — already moved?`);
          }
          if (result.warning) toast.err(`Note: ${result.warning}`);
        } catch (cause) {
          for (const { index, row } of originals.reverse()) {
            this.messages.splice(index, 0, row);
          }
          this.totalMatches += originals.length;
          for (const item of items) this.pendingMoves.delete(item.id);
          toast.err(
            cause instanceof Error
              ? cause.message
              : "The delete was rolled back.",
          );
        } finally {
          // Same settle discipline as a move: IMAP deletes settle async.
          void this.refresh();
          this.scheduleRefresh(5_000);
          this.scheduleSettleRefresh(20_000);
          void accounts.refreshUnread();
        }
      });
    },

    /** WP 7.2 undo: re-file the deleted ids from Trash back to their origin
     *  folders (plain moveTo — the Trash copy is the source of truth). */
    async undoDelete(origins: Map<string, string>) {
      const backend = getBackend();
      const accounts = useAccountsStore();
      if (!backend.updateMessages) return;
      const toast = useToastStore();
      const byOrigin = new Map<string, string[]>();
      for (const [id, origin] of origins) {
        if (!origin) continue;
        const trash = accounts.trashOfFolderPath(origin);
        if (!trash) continue;
        const ids = byOrigin.get(`${trash.path}\n${origin}`) ?? [];
        if (!ids.includes(id)) ids.push(id);
        byOrigin.set(`${trash.path}\n${origin}`, ids);
      }
      this.writeBusy = true;
      this.enqueueWrite("undo delete", async () => {
        try {
          for (const [key, ids] of byOrigin) {
            const [trashPath, origin] = key.split("\n");
            await backend.updateMessages!(
              ids.map((id) => ({ id, folderPath: trashPath! })),
              { moveTo: origin! },
            );
            for (const id of ids) this.pendingMoves.delete(id);
          }
          // WP 4.5: the restored bodies re-validate under their origins.
          void evictMessageCache([...origins.keys()]);
          toast.ok("Delete undone");
        } catch (cause) {
          toast.err(
            cause instanceof Error
              ? cause.message
              : "The undo failed — the messages stay in Trash.",
          );
        } finally {
          this.writeBusy = false;
          void this.refresh();
          this.scheduleRefresh(5_000);
          this.scheduleSettleRefresh(20_000);
          void accounts.refreshUnread();
        }
      });
    },

    /** Create a folder inline from the move picker; the tree refetches and
     *  the folder appears once the server confirms (null path = pending). */
    async createFolderUnder(
      parentPath: string,
      name: string,
    ): Promise<boolean> {
      const backend = getBackend();
      if (!backend.createFolder || this.writeBusy) return false;
      const toast = useToastStore();
      const trimmed = name.trim();
      if (!trimmed) return false;
      this.writeBusy = true;
      return new Promise<boolean>((resolve) => {
        this.enqueueWrite(`create folder ${trimmed}`, async () => {
          try {
            const result = await backend.createFolder!(parentPath, trimmed);
            await useAccountsStore().loadFolders();
            toast.ok(
              result.path
                ? `Folder ${trimmed} created`
                : `Folder ${trimmed} requested — appears when the server confirms`,
            );
            resolve(true);
          } catch (cause) {
            toast.err(
              cause instanceof Error
                ? cause.message
                : "The folder could not be created.",
            );
            resolve(false);
          } finally {
            this.writeBusy = false;
          }
        });
      });
    },

    /* ---- WP 4.2: run the account's manually-run filters on the scope ---- */

    /** Batch consequence = reversible moves → marginalia with an explicit
     *  verb (DESIGN.md posture), never a dialog. */
    async runFilters() {
      const backend = getBackend();
      const accounts = useAccountsStore();
      const toast = useToastStore();
      const folderPath = accounts.scopeFolder;
      if (
        typeof backend.runFilters !== "function" ||
        !folderPath ||
        this.writeBusy
      )
        return;
      this.writeBusy = true;
      this.enqueueWrite("run filters", async () => {
        try {
          const result = await backend.runFilters!(folderPath);
          const name = accounts.folderByPath(folderPath)?.name ?? "the folder";
          if (result.warning) {
            toast.err(`Note: ${result.warning}`);
          } else {
            const skipped = result.skipped?.length ?? 0;
            toast.ok(
              skipped > 0
                ? `Filters ran on ${name} · ${skipped} rule${skipped === 1 ? "" : "s"} skipped — ${result.skipped!.slice(0, 2).join("; ")}`
                : `Filters ran on ${name}`,
            );
          }
          void this.refresh();
          void accounts.refreshUnread();
        } catch (cause) {
          toast.err(
            cause instanceof Error ? cause.message : "The filter run failed.",
          );
        } finally {
          this.writeBusy = false;
        }
      });
    },

    /* ---- WP 4.5: apply read/flag to EVERY match of the current query ---- */

    /** The honest count beside the "Match all" button (countOnly totals,
     *  debounced, never during a load — a different shape than the register
     *  page's own number, and never mixed with it). */
    async refreshMatchCount() {
      const backend = getBackend();
      if (typeof backend.countMessages !== "function") {
        this.matchCount = null;
        return;
      }
      if (this.listLoading || this.listAppending) return;
      const seq = ++this.matchCountSeq;
      try {
        const { count } = await backend.countMessages(
          this.buildArgs({ maxResults: 1, offset: 0 }),
        );
        // Only a count from the CURRENT query generation may land — a slow
        // count for a query the user already left is dropped (the comment
        // used to claim this guard; now the code has it).
        if (seq !== this.matchCountSeq) return;
        this.matchCount = count;
      } catch {
        if (seq !== this.matchCountSeq) return;
        this.matchCount = null;
      }
    },

    /**
     * Page through every match of the current query (cap 2 000 with an
     * honest stop), applying one patch in UPDATE_CHUNK-sized batches with
     * progress in the head bar. Reversible — the undo of record is a
     * second click (mark unread), so no dialog.
     */
    async collectAllMatching(cap = 2_000): Promise<MessageRef[]> {
      const collected: MessageRef[] = [];
      let offset = 0;
      while (offset < cap) {
        const result = await getBackend().searchMessages(
          this.buildArgs({ maxResults: 200, offset }),
        );
        for (const row of result.messages)
          collected.push({ id: row.id, folderPath: row.folderPath });
        if (!result.hasMore || result.messages.length === 0) break;
        offset += result.messages.length;
      }
      if (collected.length >= cap) {
        useToastStore().err(
          `Stopped at ${cap.toLocaleString()} — narrow the query.`,
        );
      }
      return collected.slice(0, cap);
    },

    /** Mark every match read/flagged (or reverse it), chunked + progress. */
    async applyToAllMatching(patch: { read?: boolean; flagged?: boolean }) {
      const backend = getBackend();
      if (!backend.updateMessages || this.writeBusy || this.matchAllBusy)
        return;
      const accounts = useAccountsStore();
      // WP 1.7 discipline: bulk writes stay out of the Discarded scopes.
      if (accounts.scopeIsDiscarded) return;
      const toast = useToastStore();
      this.matchAllBusy = true;
      try {
        const all = await this.collectAllMatching();
        if (all.length === 0) {
          toast.ok("Nothing matched");
          return;
        }
        let done = 0;
        for (let i = 0; i < all.length; i += UPDATE_CHUNK_SIZE) {
          const chunk = all.slice(i, i + UPDATE_CHUNK_SIZE);
          await backend.updateMessages(chunk, patch);
          done += chunk.length;
          this.matchAllProgress = `${done.toLocaleString()} of ${all.length.toLocaleString()}`;
        }
        const okLabel =
          patch.read === false
            ? "Marked unread"
            : patch.read
              ? "Marked read"
              : patch.flagged === false
                ? "Flag cleared"
                : "Flagged";
        toast.ok(`${okLabel} · ${all.length.toLocaleString()} messages`);
        void this.refresh();
        this.scheduleSettleRefresh(5_000);
        void accounts.refreshUnread();
      } catch (cause) {
        toast.err(
          cause instanceof Error
            ? cause.message
            : "The batch change failed part-way — refresh to see what stuck.",
        );
        void this.refresh();
      } finally {
        this.matchAllBusy = false;
        this.matchAllProgress = "";
      }
    },

    /* ---- W1 organize: batch selection mode ---- */

    toggleSelectMode() {
      this.selectMode = !this.selectMode;
      if (!this.selectMode) {
        this.checkedIds = [];
        this.selectAnchorId = null;
      }
    },
    exitSelectMode() {
      this.selectMode = false;
      this.checkedIds = [];
      this.selectAnchorId = null;
    },
    toggleChecked(id: string) {
      this.checkedIds = this.checkedIds.includes(id)
        ? this.checkedIds.filter((c) => c !== id)
        : [...this.checkedIds, id];
      // WP 2.7: every plain check re-anchors the range.
      this.selectAnchorId = id;
    },
    /** WP 2.7: shift-click — union the anchor→target window into the
     *  selection WITHOUT moving the anchor (continuation semantics). */
    checkRange(targetId: string) {
      if (!this.selectMode) this.toggleSelectMode();
      const anchor = this.selectAnchorId;
      if (!anchor) {
        this.toggleChecked(targetId);
        return;
      }
      const union = new Set(this.checkedIds);
      for (const id of rangeIds(this.messages, anchor, targetId)) union.add(id);
      // Page order — the batch bar reads the selection like the register does.
      this.checkedIds = this.messages
        .filter((m) => union.has(m.id))
        .map((m) => m.id);
    },
    /** WP 2.8: check every LOADED row from one sender (honest label — the
     *  beyond-page escalation stays the "Load more … of N" affordance). */
    checkAllFrom(email: string) {
      const target = email.toLowerCase();
      if (!this.selectMode) this.toggleSelectMode();
      const union = new Set(this.checkedIds);
      for (const row of this.messages) {
        if (parseAddress(row.author).email.toLowerCase() === target)
          union.add(row.id);
      }
      this.checkedIds = this.messages
        .filter((m) => union.has(m.id))
        .map((m) => m.id);
    },
    checkAllVisible() {
      this.checkedIds = this.messages.map((m) => m.id);
    },

    /** Hydrate from a /api/bootstrap answer (Round-2 perf): the recent first
     *  page + the sidecar's global unread for the folio. */
    applyBoot(boot: Pick<BootstrapData, "recent" | "unread" | "generatedAt">) {
      this.applyRecentPage(boot.recent);
      if (boot.unread !== null) this.seedFolio(boot.unread, boot.generatedAt);
    },

    /** Render the persisted snapshot instantly (pre-bootstrap paint). */
    applySnapshot(
      recent: SearchResult,
      unread: number | null,
      generatedAt: string,
    ) {
      this.applyRecentPage(recent);
      if (unread !== null) this.seedFolio(unread, generatedAt);
    },

    applyRecentPage(result: SearchResult) {
      this.messages = this.ingestRows(result.messages, true);
      this.groupRows = [];
      this.totalMatches = result.totalMatches;
      this.hasMore = result.hasMore;
      this.listIncomplete = result.incomplete === true;
      this.listError = null;
      this.listLoading = false;
      this.listSwitching = false;
      this.listAppending = false;
      // Boot/snapshot hydration renders in place at the top — no banner.
      // The page's query identity is the boot query (the default recent
      // view); the next refresh recomputes its key and compares.
      this.shownQueryKey = queryKeyOf(this.buildArgs({}));
      this.pendingNewIds = [];
    },

    /** Seed the folio from bootstrap/snapshot data (same device as the SSE
     *  hello: folder tallies alone undercount until the first mail event). */
    seedFolio(unread: number, ts: string) {
      const previous = this.lastMailEvent?.unread ?? unread;
      this.lastMailEvent = { unread, previous, ts };
      this.lastMailEventAt = Date.now();
    },

    onMailEvent(event: MailEvent) {
      this.lastMailEvent = event;
      this.lastMailEventAt = Date.now();
      // WP 4.7: the hello's feed status lands here once, then rides every
      // reconnect (and, later, the leader rebroadcast in multi-tab mode).
      if (event.pollMs !== undefined) this.feedPollMs = event.pollMs;
      if (event.pollError !== undefined) this.feedPollError = event.pollError;
      // The connect-time hello (and every SSE reconnect) only seeds the
      // folio — refreshing the register on it duplicated the boot search
      // and gated first paint behind a second full scan (Round-2 perf fix).
      // The tallies ARE re-checked though (headers-only, cheap): the SSE
      // baseline must reconcile into the rail, which the folio now reads.
      if (event.isHello) {
        void useAccountsStore().refreshUnread();
        return;
      }
      // WP 4.2: a SCOPED event refreshes only what it touches — the
      // current query (typed scope, or the rail's folder scope when
      // browsing) when it overlaps, the folder tallies otherwise. An
      // event without `changed` keeps today's full behavior.
      if (event.changed) {
        const accounts = useAccountsStore();
        const scope =
          (this.searchText ? this.typedScopeFolder : accounts.scopeFolder) ??
          null;
        if (eventOverlapsScope(event.changed, scope)) {
          this.scheduleRefresh(1_200);
          void accounts.refreshUnread();
        } else {
          void accounts.refreshUnread();
        }
        return;
      }
      // Re-file the current page promptly; the sidecar's own poll already
      // throttled the change, so this only costs one search call.
      this.scheduleRefresh(1_200);
      void useAccountsStore().refreshUnread();
    },

    reset() {
      this.messages = [];
      this.groupRows = [];
      this.totalMatches = 0;
      this.hasMore = false;
      this.selectedId = null;
      this.listError = null;
      this.listSwitching = false;
      this.listIncomplete = false;
      this.attachmentType = null;
      this.tagFilter = null;
      this.urlCommitPending = false;
      this.pendingNewIds = [];
      this.resetThread();
      this.cancelMarkRead();
      this.exitSelectMode();
      this.pendingMoves.clear();
      writeIntents.clear();
      moveContradictions = [];
      if (confirmTimer) {
        clearTimeout(confirmTimer);
        confirmTimer = null;
      }
    },
  },
});

/**
 * The store's write queue (module-level — one FIFO per app instance,
 * created lazily so Pinia is active when the pending counter lands).
 */
let writeQueue: ReturnType<typeof createWriteQueue> | null = null;

// The rows' "syncing" mark reads the store's reactive mirror of the ledger.
writeIntents.onChange = () => {
  try {
    useMailStore().intentIds = writeIntents.ids();
  } catch {
    /* no active Pinia yet (early module evaluation in tests) */
  }
};

function getWriteQueue(): ReturnType<typeof createWriteQueue> {
  if (!writeQueue) {
    writeQueue = createWriteQueue((pending) => {
      try {
        useMailStore().pendingWrites = pending;
      } catch {
        /* the store may not exist yet in early tests — the count catches up */
      }
    });
  }
  return writeQueue;
}
