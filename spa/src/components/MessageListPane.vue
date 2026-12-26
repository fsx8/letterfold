<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { useVirtualizer } from "@tanstack/vue-virtual";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import MessageRow from "./MessageRow.vue";
import MoveMenu from "./MoveMenu.vue";
import RowContextMenu from "./RowContextMenu.vue";
import TagPicker from "./TagPicker.vue";
import { groupCount } from "../composables/format";
import { vDismiss } from "../composables/dismiss";
import {
  INITIAL_PULL,
  pullMove,
  pullProgress,
  pullShouldCommit,
  type PullToRefreshState,
} from "../composables/pullToRefresh";
import { filterPage, quickFilterActive, type QuickFilterState } from "../composables/quickFilter";
import { groupedRegisterRows, type RegisterRow } from "../composables/registerRows";
import { isInDrawerEdgeZone, noteRegisterScroll } from "../composables/swipe";
import { useDelayedFlag } from "../composables/pending";
import type { DateRange, GroupRow, MessageSummary } from "../api/types";
import { getBackend } from "../api";
import { useAccountsStore } from "../stores/accounts";
import { useCapabilitiesStore } from "../stores/capabilities";
import { useComposeStore } from "../stores/compose";
import { useMailStore } from "../stores/mail";
import { useSettingsStore } from "../stores/settings";
import { useToastStore } from "../stores/toast";
import { useUiStore } from "../stores/ui";

const mail = useMailStore();
const ui = useUiStore();
const settings = useSettingsStore();

/* Second edition: the boot arrival stagger — rows rise in one by one for
 * the first paint only (the class drops before any later scope switch,
 * so navigating folders never re-animates the list). */
const bootStagger = ref(true);
onMounted(() => {
  setTimeout(() => {
    bootStagger.value = false;
  }, 1_400);
});
const accounts = useAccountsStore();
const compose = useComposeStore();

/* ---- the pending vocabulary (composables/pending.ts): both states only
 * PAINT once their wait has lasted 300 ms — the mock answers instantly,
 * a slow sidecar or IMAP walk earns the line. ---- */

/** Any register refresh (boot, scope switch, filter change): the pending
 *  line rides the head bar in the tally's slot; with nothing to show yet,
 *  the skeleton below mirrors the row rhythm. */
const listPending = useDelayedFlag(() => mail.listLoading);
/** The loadMore footer line, distinct from the "Load more" affordance. */
const appendingPending = useDelayedFlag(() => mail.listAppending);

/** The footer's honest noun: group rows are counts, not entries. */
const footNoun = computed(() =>
  mail.listMode === "entries" ? "messages" : mail.listMode === "senders" ? "senders" : "conversations",
);

const scrollRef = ref<HTMLElement | null>(null);

/* ---- Native-feeling pull-to-refresh (touch devices, scrollTop === 0) ----
 * Attaches a non-passive touchmove listener ONLY while a top-of-list pull
 * candidate is active (removed immediately on abandon/end/cancel) so normal
 * scrolling stays 100% passive and zero-latency. Zero flow height so WP 2.11
 * virtualizer scroll stability is completely untouched. */
const ptrState = ref<PullToRefreshState>(INITIAL_PULL);
const ptrRefreshing = ref(false);
const ptrSnapping = ref(false);
let ptrStart: { x: number; y: number } | null = null;
let ptrSnapTimer: ReturnType<typeof setTimeout> | null = null;
let ptrActiveEl: HTMLElement | null = null;

const PTR_RING_R = 9;
const PTR_RING_CIRCUMFERENCE = 2 * Math.PI * PTR_RING_R;

const ptrVisible = computed(() => ptrState.value.pullPx > 2 || ptrRefreshing.value);
const ptrProgress = computed(() => (ptrRefreshing.value ? 1 : pullProgress(ptrState.value.pullPx)));
const ptrIndicatorStyle = computed(() => {
  const y = ptrRefreshing.value ? 14 : Math.round(ptrState.value.pullPx - 32);
  const opacity = ptrRefreshing.value ? 1 : Math.min(1, ptrState.value.pullPx / 28);
  return {
    transform: `translate3d(-50%, ${y}px, 0)`,
    opacity: String(opacity),
    transition: ptrState.value.engaged
      ? "none"
      : "transform 220ms var(--ease-product), opacity 180ms var(--ease-product)",
  };
});
const ptrContentStyle = computed(() => {
  if (ptrState.value.engaged && ptrState.value.pullPx > 0) {
    return {
      transform: `translate3d(0, ${Math.round(ptrState.value.pullPx * 0.42)}px, 0)`,
      transition: "none",
    };
  }
  if (ptrRefreshing.value) {
    return {
      transform: "translate3d(0, 44px, 0)",
      transition: "transform 220ms var(--ease-product)",
    };
  }
  if (ptrSnapping.value) {
    return {
      transform: "translate3d(0, 0, 0)",
      transition: "transform 220ms var(--ease-product)",
    };
  }
  return undefined;
});
const ptrArcOffset = computed(() => {
  // Sweep from 10% to 82% of the circle as the user pulls to threshold.
  const arcFraction = 0.1 + ptrProgress.value * 0.72;
  return PTR_RING_CIRCUMFERENCE * (1 - arcFraction);
});
const ptrRingRotate = computed(() => `${Math.round(ptrProgress.value * 240)}deg`);

function detachPtrMove() {
  if (ptrActiveEl) {
    ptrActiveEl.removeEventListener("touchmove", onPtrTouchMove);
    ptrActiveEl = null;
  }
}

function triggerPtrSnap() {
  if (ptrSnapTimer) clearTimeout(ptrSnapTimer);
  ptrSnapping.value = true;
  ptrSnapTimer = setTimeout(() => {
    ptrSnapTimer = null;
    ptrSnapping.value = false;
  }, 240);
}

function onPtrTouchStart(event: TouchEvent) {
  detachPtrMove();
  ptrStart = null;
  if (
    !ui.useTouchUx ||
    ptrRefreshing.value ||
    mail.listSwitching ||
    mail.selectMode ||
    event.touches.length !== 1
  ) {
    return;
  }
  const el = scrollRef.value;
  if (!el || el.scrollTop > 0) return;
  const touch = event.touches[0]!;
  // Never fight the left-edge sidebar drawer gesture.
  if (isInDrawerEdgeZone(touch.clientX, window.innerWidth)) return;
  ptrStart = { x: touch.clientX, y: touch.clientY };
  ptrState.value = INITIAL_PULL;
  ptrSnapping.value = false;
  ptrActiveEl = el;
  el.addEventListener("touchmove", onPtrTouchMove, { passive: false });
}

function onPtrTouchMove(event: TouchEvent) {
  if (!ptrStart || event.touches.length !== 1) {
    detachPtrMove();
    return;
  }
  const el = scrollRef.value;
  if (!el || (!ptrState.value.engaged && el.scrollTop > 0)) {
    ptrStart = null;
    ptrState.value = INITIAL_PULL;
    detachPtrMove();
    return;
  }
  const touch = event.touches[0]!;
  const dx = touch.clientX - ptrStart.x;
  const dy = touch.clientY - ptrStart.y;
  const prevArmed = ptrState.value.armed;
  const next = pullMove(ptrState.value, dx, dy);
  ptrState.value = next;
  if (next.abandoned) {
    detachPtrMove();
    return;
  }
  if (next.engaged) {
    if (event.cancelable) event.preventDefault();
    if (next.armed && !prevArmed) {
      navigator.vibrate?.(10);
    }
  }
}

async function commitPullRefresh() {
  ptrRefreshing.value = true;
  try {
    await Promise.allSettled([mail.refresh(), accounts.refreshUnread()]);
  } finally {
    ptrRefreshing.value = false;
    triggerPtrSnap();
  }
}

function finishPtrTouch(allowCommit: boolean) {
  detachPtrMove();
  const state = ptrState.value;
  ptrStart = null;
  ptrState.value = INITIAL_PULL;
  if (!state.engaged) return;
  if (allowCommit && pullShouldCommit(state) && !ptrRefreshing.value) {
    void commitPullRefresh();
  } else {
    triggerPtrSnap();
  }
}

onBeforeUnmount(() => {
  detachPtrMove();
  if (ptrSnapTimer) {
    clearTimeout(ptrSnapTimer);
    ptrSnapTimer = null;
  }
});

/* ---- WP 2.4: the quick filter — local pane state, a view over the LOADED
 *  page, never a server query. SSE refreshes re-apply it (computed). ---- */

const quickFilter = ref<QuickFilterState>({ text: "", withAttachments: false });
const quickFilterInput = ref<HTMLInputElement | null>(null);
const quickFilterOn = computed(() => quickFilterActive(quickFilter.value));
/** The narrowed page's row count (message rows only — dividers are chrome). */
const filteredCount = computed(() => rows.value.filter((row) => row.kind === "message").length);

function onQuickFilterInput(event: Event) {
  quickFilter.value = { ...quickFilter.value, text: (event.target as HTMLInputElement).value };
}
function toggleQuickAttachments() {
  quickFilter.value = { ...quickFilter.value, withAttachments: !quickFilter.value.withAttachments };
}
function clearQuickFilter() {
  quickFilter.value = { text: "", withAttachments: false };
  quickFilterInput.value?.focus();
}

/** WP 2.3/2.4 pipeline: messages → filterPage → groupedRegisterRows →
 *  virtualizer. Group modes keep their flat group rows (dividers and the
 *  filter are entries-mode surfaces — a group is not a message). */
const rows = computed<Array<RegisterRow | { kind: "group"; group: GroupRow }>>(() => {
  if (mail.listMode !== "entries") {
    return mail.groupRows.map((group) => ({ kind: "group" as const, group }));
  }
  return groupedRegisterRows(filterPage(mail.messages, quickFilter.value));
});

/** WP 2.3: mail.messages index → row index (the scrollToIndex map). */
function rowIndexOfMessage(index: number): number {
  return rows.value.findIndex((row) => row.kind === "message" && row.index === index);
}

/** Typed row accessors — the template's three branches each bind their own
 *  row kind without cross-branch narrowing. */
function dividerAt(index: number): (RegisterRow & { kind: "divider" }) | undefined {
  const row = rows.value[index];
  return row?.kind === "divider" ? row : undefined;
}
/** The message summary behind a row index (entries mode). */
function entryOf(index: number): MessageSummary | undefined {
  const row = rows.value[index];
  return row?.kind === "message" ? row.summary : undefined;
}
function groupAt(index: number): GroupRow | undefined {
  const row = rows.value[index];
  return row?.kind === "group" ? row.group : undefined;
}

const virtualizer = useVirtualizer(
  computed(() => ({
    count: rows.value.length,
    getScrollElement: () => scrollRef.value,
    estimateSize: (index: number) => {
      if (rows.value[index]?.kind === "divider") return 34; // WP 2.3: agate divider
      return settings.density === "compact" ? 46 : 66;
    },
    overscan: 10,
    getItemKey: (index: number) => {
      const row = rows.value[index];
      if (!row) return `idx-${index}`;
      // WP 2.3: kind-prefixed keys — a bare message id would collide with
      // a divider key and break measureElement reuse.
      if (row.kind === "divider") return `d:${row.key}`;
      if (row.kind === "message") return `m:${row.summary.id}`;
      return `group:${row.group.kind}:${row.group.label}`;
    },
  })),
);

const virtualItems = computed(() => virtualizer.value.getVirtualItems());
const totalHeight = computed(() => virtualizer.value.getTotalSize());

/* ---- Mailflare parity (uplift item E): the active row stays in view. ----
 * Every selection change (keyboard j/k, a click, a scope arrival) scrolls
 * only when the row is genuinely out of view — scrolling on a plain click
 * would fight the user's own scroll. Keyboard walks additionally move DOM
 * focus onto the row, so Shift-tabbing and screen-cursor reading follow
 * the selection instead of drifting behind it. */

/** How far a row may sit from the viewport edge before walking scrolls. */
const EDGE_PAD = 1;

/** The last keyboardWalk bump this pane consumed. */
let seenKeyboardWalk = -1;

watch(
  () => [mail.selectedIndex, mail.keyboardWalk] as const,
  async ([index, walk]) => {
    // Focus rides ONLY the keyboard walk (review fix, Greptile P1 +
    // CodeRabbit): the old `previous >= 0 && selectedIndex === index`
    // heuristic also matched clicks, the reader's prev/next buttons and
    // background refreshes that shift the selected row's index — any of
    // them yanked the caret out of the search/quick-filter field. The
    // store bumps keyboardWalk on the j/k/arrows path alone.
    const keyboardStep = walk !== seenKeyboardWalk;
    seenKeyboardWalk = walk;
    if (index < 0) return;
    const rowIndex = rowIndexOfMessage(index);
    if (rowIndex < 0) return;
    const items = virtualizer.value.getVirtualItems();
    if (items.length === 0) return;
    const first = items[0]!.index;
    const last = items[items.length - 1]!.index;
    if (rowIndex < first + EDGE_PAD || rowIndex > last - EDGE_PAD) {
      virtualizer.value.scrollToIndex(rowIndex, { align: "auto" });
    }
    // Keyboard-driven walks carry focus with the selection (the w1 pin:
    // focus follows selection). Pointer clicks keep their own focus.
    if (!keyboardStep || !mail.selectedId) return;
    await nextTick();
    const row = scrollRef.value?.querySelector(`[data-row-id="${CSS.escape(mail.selectedId)}"]`);
    (row as HTMLElement | null)?.focus({ preventScroll: true });
  },
);

function onScroll() {
  noteRegisterScroll();
  const el = scrollRef.value;
  if (!el) return;
  // WP 2.11: reaching (or staying at) the top presents the arrivals —
  // the register is consulted, never moved.
  if (mail.pendingNewIds.length > 0 && el.scrollTop < 64) mail.clearPendingArrivals();
  if (!mail.hasMore || mail.listAppending || mail.listLoading) return;
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 480) {
    void mail.loadMore();
  }
}

/* ---- P2 item 7: a scope/query change starts a NEW page — scroll to top
 * and never diff arrivals across different queries (the diff gate lives
 * in the store's applyListResult, keyed on shownQueryKey). SSE and settle
 * refreshes of the SAME query keep the arrival-banner behaviour and never
 * yank the scroll position. The banner stays sticky and takes no flow
 * height (the tier2 2.11.scrollPreserved assertion pins it). ---- */
watch(
  () => [
    accounts.scopeFolder,
    accounts.selectedAccountId,
    mail.listMode,
    mail.searchText,
    mail.unreadOnly,
    mail.flaggedOnly,
    mail.tagFilter,
    mail.attachmentType,
    mail.dateRange,
  ] as const,
  () => {
    mail.loadMoreError = null; // a query change invalidates the old footer error
    const el = scrollRef.value;
    if (!el) return;
    el.scrollTop = 0;
    virtualizer.value.scrollToIndex(0, { align: "start" });
  },
);

/* ---- WP 2.11: the in-list arrival banner + scroll-safe refresh ---- */

/** Show the waiting entries: the list is already refreshed — jump to it. */
function showArrivals() {
  mail.clearPendingArrivals();
  scrollRef.value?.scrollTo({ top: 0 });
  virtualizer.value.scrollToIndex(0, { align: "start" });
}

// When a refresh swaps the page under a user scrolled well past the top,
// the arrivals wait behind the floating banner (which lives INSIDE the
// scroller and never shifts layout). Owner finding, 2026-12-05: the
// prepended arrival inflates the virtualizer's measured prefix by one
// row — the user's content visibly slides down even though scrollTop is
// nominally "preserved". Compensation by arithmetic keeps missing the
// virtualizer's async re-measure, so: let the swap SETTLE (double rAF +
// a beat), measure the anchor row's real drift, correct once. One-shot,
// no oscillation with the virtualizer's own adjustments.
watch(
  () => mail.messages,
  async () => {
    const el = scrollRef.value;
    if (!el) return;
    const saved = el.scrollTop;
    if (saved <= el.clientHeight) {
      if (mail.pendingNewIds.length > 0) mail.clearPendingArrivals();
      return;
    }
    // the topmost rendered row before the swap
    const anchor = el.querySelector<HTMLElement>("[data-row-id]");
    const anchorId = anchor?.getAttribute("data-row-id");
    const anchorTop = anchor?.getBoundingClientRect().top;
    if (!anchorId || anchorTop === undefined) return;
    // The compensation serves LAYOUT drift only (review fix, CodeRabbit):
    // a wheel or touch gesture during the settle wait is the user's own
    // scroll — correcting it away would fight the user. Programmatic
    // scrolls (the harnesses, scrollToIndex) never fire these, so the
    // real-arrival path keeps its anchor correction.
    let userScrolled = false;
    const markUserScroll = () => {
      userScrolled = true;
    };
    window.addEventListener("wheel", markUserScroll, { passive: true, capture: true });
    window.addEventListener("touchmove", markUserScroll, { passive: true, capture: true });
    try {
      // settle: nextTick (DOM swap) → two frames (virtualizer measure/adjust)
      await nextTick();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await new Promise((r) => setTimeout(r, 60));
      if (userScrolled) return;
      const scroller = scrollRef.value;
      if (!scroller) return;
      const moved = scroller.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(anchorId)}"]`);
      if (!moved) return;
      const delta = moved.getBoundingClientRect().top - anchorTop;
      if (Math.abs(delta) > 1) scroller.scrollTop += delta;
    } finally {
      window.removeEventListener("wheel", markUserScroll, { capture: true });
      window.removeEventListener("touchmove", markUserScroll, { capture: true });
    }
  },
);

function openRow(id: string) {
  void mail.select(id);
  // A Drafts-folder row re-opens in the composer (draftId update path) —
  // reading material and writing material are the same sheet there.
  const summary = mail.messages.find((m) => m.id === id);
  if (summary && compose.entryVisible && mail.selectedIsDraft && mail.selectedId === id) {
    void compose.openDraft(id);
    return;
  }
  if (ui.isPhone) ui.openReader();
}

function retry() {
  void mail.refresh();
}

/* ---- WP 2.5: the row context menu (host) ---- */

const contextTarget = ref<{ summary: MessageSummary; x: number; y: number; phone: boolean } | null>(null);

function openContextMenu(summary: MessageSummary, payload: { x: number; y: number; phone: boolean }) {
  contextTarget.value = { summary, ...payload };
}
function closeContextMenu() {
  contextTarget.value = null;
}

/* ---- WP 1.2 / 1.4 / 1.5 head-bar controls ---- */

const listModes = [
  { value: "entries", label: "Messages", hint: "One row per message" },
  { value: "senders", label: "Senders", hint: "One row per sender" },
  { value: "conversations", label: "Conversations", hint: "One row per conversation" },
] as const;

const viewMenu = ref<HTMLDetailsElement | null>(null);
const viewMenuOpen = ref(false);

function onViewMenuToggle(event: Event) {
  viewMenuOpen.value = (event.currentTarget as HTMLDetailsElement).open;
}

function closeViewMenu() {
  viewMenu.value?.removeAttribute("open");
  viewMenuOpen.value = false;
}

function chooseMode(mode: (typeof listModes)[number]["value"]) {
  mail.setListMode(mode);
  closeViewMenu();
}

/** 2026-12-10 part 2: density joins the View menu (the setting itself is
 *  unchanged — Settings → Appearance still owns the same switch). */
const densities = [
  { value: "comfortable", label: "Comfortable", hint: "Roomier rows" },
  { value: "compact", label: "Compact", hint: "Denser rows, no preview" },
] as const;

function chooseDensity(density: (typeof densities)[number]["value"]) {
  settings.setDensity(density);
  closeViewMenu();
}

/** WP 1.7: batch controls stay out of the Discarded scopes, and group rows
 *  are not messages — Select only exists in entries mode on normal scopes. */
const selectAllowed = computed(
  () => mail.actionsVisible && mail.listMode === "entries" && !accounts.scopeIsDiscarded,
);

/** WP 3.1: Sync-now rides the refreshFolder seam. */
const canSync = computed(() => typeof getBackend().refreshFolder === "function");
/** WP 4.2: Run-filters rides the runFilters seam. */
const canRunFilters = computed(() => typeof getBackend().runFilters === "function");

/* ---- WP 7.3: Empty Trash/Junk — the one confirm dialog ---- */

const canEmptySeam = computed(() => typeof getBackend().emptyFolder === "function");
const capabilities = useCapabilitiesStore();
void capabilities.ensureProbed();

const emptyTarget = computed<"trash" | "junk" | null>(() => {
  if (!accounts.scopeIsDiscarded || !accounts.scopeFolder) return null;
  const folder = accounts.folderByPath(accounts.scopeFolder);
  if (!folder || (folder.kind !== "trash" && folder.kind !== "junk")) return null;
  // Probe-gated per kind: emptyTrash / emptyJunk are gate tools — the
  // affordance exists only where the tools/list probe lists the tool.
  const tool = folder.kind === "trash" ? "emptyTrash" : "emptyJunk";
  return capabilities.hasTool(tool) ? folder.kind : null;
});

const emptyDialogOpen = ref(false);
const emptyCount = ref<number | null>(null);
const emptyBusy = ref(false);

/** The dialog's count comes from a FRESH countOnly call — never a stale
 *  tally (an irreversible action deserves a current number). */
async function openEmptyDialog() {
  if (!accounts.scopeFolder || !emptyTarget.value) return;
  emptyDialogOpen.value = true;
  emptyCount.value = null;
  try {
    const counted = await getBackend().countMessages?.(
      mail.buildArgs({ maxResults: 1, offset: 0 }),
    );
    emptyCount.value = counted?.count ?? null;
  } catch {
    emptyCount.value = null;
  }
}

async function confirmEmpty() {
  const backend = getBackend();
  const path = accounts.scopeFolder;
  if (!path || !canEmptySeam.value || emptyBusy.value) return;
  emptyBusy.value = true;
  try {
    await backend.emptyFolder!(path);
    useToastStore().ok(`Emptied ${mail.scopeLabel}`);
    emptyDialogOpen.value = false;
    void mail.refresh();
    void accounts.refreshUnread();
  } catch (cause) {
    useToastStore().err(cause instanceof Error ? cause.message : "The folder could not be emptied.");
  } finally {
    emptyBusy.value = false;
  }
}

function cancelEmpty() {
  emptyDialogOpen.value = false;
  emptyCount.value = null;
}

/* ---- WP 4.5: apply to every match of the current query ---- */

const matchAllAllowed = computed(
  () => mail.canOrganize && mail.listMode === "entries" && !accounts.scopeIsDiscarded,
);

const matchAllLabel = computed(() => {
  if (mail.matchAllBusy) return mail.matchAllProgress || "Applying…";
  const count = mail.matchCount;
  return count !== null ? `Match all (${groupCount(count)})` : "Match all";
});

/* ---- 2026-12-10 part 2: the register head. Row 1: select-all checkbox,
 *      scope title + tally, ONE View menu. Row 2: labelled filter chips
 *      (Unread / Flagged / Attachments). The View menu holds the display
 *      controls (filter-this-page, date range, list mode, density) plus
 *      the remaining filters (attachment type, tags) and the head's
 *      write-leaning actions (sync, run filters, empty, match all) —
 *      the old Filter disclosure, mode menu, range menu and head kebab
 *      are gone; one dismissal (v-dismiss) owns all of it. ---- */

/** P1 item 3: select-all checkbox state over the LOADED rows. */
const allVisibleChecked = computed(
  () => mail.messages.length > 0 && mail.checkedIds.length >= mail.messages.length,
);
const someVisibleChecked = computed(
  () => mail.checkedIds.length > 0 && mail.checkedIds.length < mail.messages.length,
);

function toggleAllVisible() {
  if (allVisibleChecked.value) mail.checkedIds = [];
  else mail.checkAllVisible();
}

/** P2 item 12 (B5): the scope chip never repeats the title — when the
 *  typed scope equals the list's own scope label, hide the chip. */
const scopeChipLabel = computed(() => {
  const label = mail.typedScopeLabel;
  if (!label) return null;
  return label === mail.scopeLabel ? null : label;
});

/** P1 item 3: every loaded row is checked and the query has more — the
 *  one-line escalation to the match-all path (same Trash/Junk exclusions
 *  as matchAllAllowed). */
const canSelectAllMatching = computed(
  () => mail.listMode === "entries" && !accounts.scopeIsDiscarded && mail.actionsVisible,
);
const allLoadedSelected = computed(
  () =>
    canSelectAllMatching.value &&
    mail.messages.length > 0 &&
    mail.checkedIds.length >= mail.messages.length &&
    (mail.hasMore || mail.totalMatches > mail.messages.length),
);

/** The escalation routes to the existing match-all path (read/flag are the
 *  batch verbs there) — scope and count are named in the link itself. */
function selectAllMatching() {
  void mail.applyToAllMatching({ read: true });
  mail.exitSelectMode();
}

const hasHeadStatus = computed(
  () =>
    (!mail.listLoading && quickFilterOn.value && mail.listMode === "entries") ||
    Boolean(mail.searchText && mail.listMode === "entries") ||
    Boolean(scopeChipLabel.value),
);

/** Filters that live ONLY inside the View menu (attachment type, tag) —
 *  the Unread/Flagged/Attachments chips show their own state on the chips
 *  row, and an active page filter shows in the tally note, so the badge
 *  counts just these. The accessible name says what it counts. */
const menuActiveCount = computed(
  () => (mail.attachmentType ? 1 : 0) + (mail.tagFilter ? 1 : 0),
);
const viewTriggerLabel = computed(() => {
  const count = menuActiveCount.value;
  return count > 0 ? `View and filters — ${count} active` : "View and filters";
});

/** Attachment-type rows for the View menu: clicking the active type
 *  toggles it OFF (the old menuitemcheckbox contract — the row is a
 *  toggle, not a sticky radio); "Any" clears whichever type is on. */
function setAttachmentType(type: "pdf" | "image" | null) {
  if (type === null) {
    if (mail.attachmentType) mail.toggleAttachmentType(mail.attachmentType);
    return;
  }
  mail.toggleAttachmentType(type);
}

function matchAllRead() {
  void mail.applyToAllMatching({ read: true });
}

/** The count trails the query, debounced — the register's own number stays
 *  the authoritative page figure. */
let countTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  () => [mail.searchText, mail.unreadOnly, mail.flaggedOnly, mail.tagFilter, mail.attachmentType, mail.dateRange, accounts.scopeFolder],
  () => {
    if (countTimer) clearTimeout(countTimer);
    countTimer = setTimeout(() => void mail.refreshMatchCount(), 300);
  },
  { immediate: true },
);

// A scope switch into Trash/Junk (or a group mode) must not leave a stale
// selection bar behind.
watch(selectAllowed, (allowed) => {
  if (!allowed && mail.selectMode) mail.exitSelectMode();
});

/* ---- WP 1.3: the date-range presets ---- */

interface RangePreset {
  value: Exclude<DateRange, { start: string; end: string }> | "custom";
  label: string;
  hint: string;
}

const rangePresets: RangePreset[] = [
  { value: "default", label: "Recent", hint: "The last 14 days — the default page" },
  { value: "today", label: "Today", hint: "Arrived today" },
  { value: "7d", label: "7 days", hint: "The last seven days" },
  { value: "30d", label: "30 days", hint: "The last thirty days" },
  { value: "month", label: "This month", hint: "Since the 1st of the month" },
  { value: "all", label: "All time", hint: "The whole mailbox — slower, may be partial" },
];

const customStart = ref("");
const customEnd = ref("");

const activeRangeLabel = computed(() => {
  if (mail.dateRange === "default") return "Recent";
  if (mail.dateRange === "all") return "All time";
  if (typeof mail.dateRange === "string") {
    return rangePresets.find((p) => p.value === mail.dateRange)?.label ?? "Range";
  }
  return "Custom";
});

function applyCustomRange() {
  if (!customStart.value && !customEnd.value) return;
  mail.setDateRange({ start: customStart.value, end: customEnd.value });
  closeViewMenu();
}

function setRange(preset: RangePreset) {
  if (preset.value === "custom") return; // the custom inputs live below
  mail.setDateRange(preset.value);
  closeViewMenu();
}

/* ---- W1 organize: batch selection ---- */

const checkedRows = computed(() => mail.messages.filter((m) => mail.checkedIds.includes(m.id)));
const allCheckedRead = computed(
  () => checkedRows.value.length > 0 && checkedRows.value.every((m) => m.read),
);
const allCheckedFlagged = computed(
  () => checkedRows.value.length > 0 && checkedRows.value.every((m) => m.flagged),
);

function batchRead() {
  void mail.setRead(mail.checkedItems, !allCheckedRead.value);
}
function batchFlag() {
  void mail.setFlagged(mail.checkedItems, !allCheckedFlagged.value);
}

/** Desktop split-pane resizer: drag the right edge of the list panel to
 *  resize (double-click resets to default width). */
function startListResize(event: PointerEvent) {
  if (event.button !== 0) return;
  const handle = event.currentTarget as HTMLElement;
  const section = handle.parentElement;
  const shell = section?.closest<HTMLElement>(".app-shell");
  if (!section || !shell) return;
  const startX = event.clientX;
  const startWidth = section.getBoundingClientRect().width;
  const maxWidth = Math.min(620, Math.max(320, window.innerWidth - 520));
  let latestWidth = Math.round(startWidth);
  handle.setPointerCapture?.(event.pointerId);
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  const onMove = (e: PointerEvent) => {
    latestWidth = Math.min(maxWidth, Math.max(280, Math.round(startWidth + (e.clientX - startX))));
    shell.style.setProperty("--list-width", `${latestWidth}px`);
  };
  const finish = () => {
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    settings.setListWidth(latestWidth);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", finish);
  window.addEventListener("pointercancel", finish);
}
</script>

<template>
  <section class="relative flex min-h-0 flex-1 flex-col" aria-label="Message list">
    <!-- Desktop split-pane resize handle (double-click to reset) -->
    <div
      class="absolute inset-y-0 right-0 z-20 hidden w-1.5 cursor-col-resize transition-colors hover:bg-primary/25 active:bg-primary/40 focus-visible:bg-primary/40 lg:block"
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      aria-label="Resize message list"
      :aria-valuemin="280"
      :aria-valuemax="620"
      :aria-valuenow="settings.listWidth ?? 390"
      title="Drag to resize · Double-click to reset"
      @pointerdown.prevent="startListResize"
      @dblclick="settings.setListWidth(null)"
      @keydown.left.prevent="settings.setListWidth((settings.listWidth ?? 390) - 20)"
      @keydown.right.prevent="settings.setListWidth((settings.listWidth ?? 390) + 20)"
    />
    <!-- page head: scope, tally, filters — or the batch bar in select mode.
         Wraps when the pane runs narrow so no control (Done!) ever leaves
         the pane — leaving selection mode must work on a phone. -->
    <!-- page head (2026-12-10 part 2): row 1 — select-all checkbox, scope
         title + tally, ONE View menu holding the display controls and the
         remaining filters; row 2 — labelled filter chips. In select mode
         row 1 becomes the batch bar and the chips row folds away. Wraps
         when the pane runs narrow so no control (Done!) ever leaves the
         pane — leaving selection mode must work on a phone. -->
    <div data-testid="register-head" class="flex-none border-b border-base-300">
      <div
        class="flex min-h-12 flex-col justify-center gap-1.5 px-[var(--inset)] py-2 transition-colors"
        :class="mail.selectMode && selectAllowed ? 'bg-primary/10' : ''"
      >
        <!-- batch bar (selection mode): Gmail-style top bar with back/exit,
             selected count, Select all toggle, and full ≥44px touch targets
             on every batch action -->
        <template v-if="mail.selectMode && selectAllowed">
          <div class="flex w-full items-center gap-2">
            <button
              type="button"
              class="btn btn-ghost btn-sm btn-circle h-9 w-9 flex-none touch-target text-base-content/80 hover:text-base-content"
              aria-label="Leave selection mode"
              title="Leave selection mode (Esc)"
              data-testid="select-mode-toggle"
              @click="mail.exitSelectMode()"
            >
              <IconGlyph name="arrow-left" :size="17" />
            </button>
            <span
              class="flex-none text-[15px] font-semibold tabular"
              :class="mail.checkedCount > 0 ? 'text-base-content' : 'text-base-content/70'"
              aria-live="polite"
            >
              {{ mail.checkedCount }} selected
            </span>
            <!-- select-all over the LOADED rows, circular to match the
                 row checkboxes below (indeterminate when partial) -->
            <label class="ml-auto flex cursor-pointer items-center gap-2 rounded-full px-2 py-1 text-[12.5px] font-medium text-base-content/80 hover:bg-base-100/60">
              <input
                type="checkbox"
                class="checkbox checkbox-sm checkbox-primary !rounded-full"
                :checked="allVisibleChecked"
                :indeterminate.prop="someVisibleChecked"
                :aria-label="allVisibleChecked ? 'Clear the selection' : 'Select all loaded messages'"
                :title="allVisibleChecked ? 'Clear the selection' : 'Select all loaded messages'"
                data-testid="select-all-visible"
                @change="toggleAllVisible"
              />
              <span>{{ allVisibleChecked ? "Clear all" : "Select all" }}</span>
            </label>
          </div>
          <div class="flex w-full flex-wrap items-center gap-1">
            <MoveMenu :items="mail.checkedItems" :disabled="mail.checkedCount === 0" label="Move to" />
            <!-- batch tag editing, mirroring Move (start-aligned so it never
                 clips off the left edge of a 390px phone screen) -->
            <TagPicker :items="mail.checkedItems" :disabled="mail.checkedCount === 0 || mail.writeBusy" align="start" />
            <button
              class="btn btn-ghost btn-sm h-9 w-9 px-0 touch-target [--hit-inset:-4px] text-base-content/75 disabled:pointer-events-none disabled:bg-transparent disabled:opacity-35"
              :disabled="mail.checkedCount === 0 || mail.writeBusy"
              :aria-label="allCheckedRead ? 'Mark selected unread' : 'Mark selected read'"
              :title="allCheckedRead ? 'Mark selected unread' : 'Mark selected read'"
              @click="batchRead"
            >
              <IconGlyph
                :name="allCheckedRead ? 'mail' : 'mail-open'"
                :size="16"
                :class="mail.checkedCount > 0 && !allCheckedRead ? 'text-primary' : ''"
              />
            </button>
            <button
              class="btn btn-ghost btn-sm h-9 w-9 px-0 touch-target [--hit-inset:-4px] text-base-content/75 disabled:pointer-events-none disabled:bg-transparent disabled:opacity-35"
              :disabled="mail.checkedCount === 0 || mail.writeBusy"
              :aria-label="allCheckedFlagged ? 'Unflag selected' : 'Flag selected'"
              :title="allCheckedFlagged ? 'Unflag selected' : 'Flag selected'"
              @click="batchFlag"
            >
              <IconGlyph
                name="flag"
                :size="16"
                :class="mail.checkedCount > 0 && allCheckedFlagged ? 'text-warning' : ''"
              />
            </button>
            <!-- batch Archive — parity with the reader's Archive -->
            <button
              class="btn btn-ghost btn-sm h-9 w-9 px-0 touch-target [--hit-inset:-4px] text-base-content/75 disabled:pointer-events-none disabled:bg-transparent disabled:opacity-35"
              :disabled="mail.checkedCount === 0 || mail.writeBusy"
              aria-label="Archive selected — moves to the account's Archive folder"
              title="Archive selected"
              @click="mail.archiveItems(mail.checkedItems)"
            >
              <IconGlyph name="archive" :size="16" />
            </button>
            <!-- batch delete to Trash (undo from the slip; error tint) -->
            <button
              v-if="mail.canDelete"
              class="btn btn-ghost btn-sm h-9 w-9 px-0 touch-target [--hit-inset:-4px] text-base-content/75 hover:text-error disabled:pointer-events-none disabled:bg-transparent disabled:opacity-35"
              :disabled="mail.checkedCount === 0 || mail.writeBusy"
              aria-label="Delete selected — moves to Trash"
              title="Delete selected — moves to Trash"
              @click="mail.deleteItems(mail.checkedItems)"
            >
              <IconGlyph name="trash" :size="16" />
            </button>
          </div>
        </template>

        <template v-else>
          <div class="flex w-full min-w-0 items-center gap-2">
            <!-- the selection-mode toggle (2026-12-14 owner request): an icon
                 button that shows the row checkboxes with NOTHING checked —
                 select-all only appears once the mode is on -->
            <button
              v-if="selectAllowed"
              class="btn btn-ghost btn-sm h-8 w-8 flex-none px-0 text-base-content/70"
              aria-label="Select messages for batch actions"
              title="Select messages — click rows to check them, Shift-click for a range"
              data-testid="select-mode-toggle"
              @click="mail.toggleSelectMode()"
            >
              <IconGlyph name="check-square" :size="16" />
            </button>
            <h2 class="min-w-0 max-w-[24ch] shrink truncate text-[16px] font-semibold tracking-[-0.01em]">{{ mail.scopeLabel }}</h2>
            <!-- the pending line rides the tally's slot while a refresh walks
                 (boot, scope switch, filter change) — the stale page stays
                 visible below; nothing renders inside the 300 ms window -->
            <span
              v-if="listPending"
              class="pending-line flex-none whitespace-nowrap"
              role="status"
              data-testid="register-pending"
            >
              Loading…
            </span>
            <span v-else-if="!mail.listLoading && !(quickFilterOn && mail.listMode === 'entries')" class="agate flex-none whitespace-nowrap">
              {{ groupCount(mail.totalMatches) }}
            </span>
            <!-- 2026-12-14: changes Thunderbird has not confirmed yet (moved or
                 deleted rows are gone from the list — this is where they stay
                 visible as pending). Kept inline on row 1 beside the tally so
                 opening or flagging a message causes zero vertical jump. -->
            <span
              v-if="mail.syncingCount > 0"
              class="agate inline-flex flex-none items-center gap-1 whitespace-nowrap text-base-content/70"
              role="status"
              data-testid="syncing-count"
              title="Shown already, not confirmed by Thunderbird yet. If Thunderbird does not apply a change within 90 seconds, the list goes back to its state and tells you."
            >
              <IconGlyph name="refresh" :size="11" class="animate-pulse" />
              {{ mail.syncingCount }} syncing
            </span>

            <!-- THE View menu: display controls (filter this page, date
                 range, list mode, density), the remaining filters
                 (attachment type, tags) and the head's write-leaning
                 actions (sync, run filters, empty, match all). One menu at
                 every width; the badge counts only what lives inside it. -->
            <div class="ml-auto flex min-w-0 flex-none items-center">
              <details ref="viewMenu" v-dismiss class="dropdown dropdown-end" @toggle="onViewMenuToggle">
                <summary
                  class="btn btn-sm h-8 gap-1.5 px-2.5"
                  :class="[
                    menuActiveCount > 0 ? 'bg-primary/10 !text-current font-medium' : 'btn-ghost text-base-content/70',
                    viewMenuOpen ? 'max-md:relative max-md:z-[45] max-md:bg-base-100' : '',
                  ]"
                  :aria-label="viewTriggerLabel"
                  title="View and filters — filter this page, date range, list mode, density"
                  data-testid="view-menu"
                >
                  <IconGlyph name="filter" :size="13" />
                  <span class="text-[12.5px] font-medium">View</span>
                  <span
                    v-if="menuActiveCount > 0"
                    class="badge badge-soft badge-primary badge-sm h-4 min-h-4 px-1.5 tabular"
                    aria-hidden="true"
                  >{{ menuActiveCount }}</span>
                </summary>
                <!-- mobile backdrop scrim (< md) so the popover reads clearly
                     over the message list, TopBar, PhoneNav and Compose FAB
                     and taps outside dismiss cleanly -->
                <div
                  v-if="viewMenuOpen"
                  class="fixed inset-0 z-40 bg-black/30 md:hidden"
                  aria-hidden="true"
                  @click.prevent.stop="closeViewMenu"
                />
                <div
                  class="dropdown-content z-40 mt-1.5 max-h-[min(74dvh,calc(100dvh-6rem))] w-[19.5rem] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-[var(--radius-box)] border border-base-300 bg-base-100 p-3 shadow-[0_8px_28px_var(--sheet-shadow)] max-md:z-[45] max-md:w-[calc(100vw-2rem)]"
                  role="menu"
                  aria-label="View and filters"
                  data-testid="view-menu-panel"
                >
                  <!-- filter this page: narrows the LOADED page (local state;
                       the search field stays the mailbox-wide query) -->
                  <template v-if="mail.listMode === 'entries'">
                    <p class="agate mb-1.5 px-0.5 font-semibold uppercase tracking-[0.08em]">Filter this page</p>
                    <div v-if="!mail.searchText" class="pb-1">
                      <input
                        ref="quickFilterInput"
                        :value="quickFilter.text"
                        type="text"
                        class="input input-ghost input-sm h-8 w-full min-h-8 border border-base-300 px-2.5 text-[13px]"
                        placeholder="Sender, subject or preview…"
                        aria-label="Filter the loaded page"
                        title="Filters the loaded page only — use the search field for the whole mailbox"
                        data-testid="quick-filter"
                        @input="onQuickFilterInput"
                        @keydown.escape.prevent="clearQuickFilter"
                      />
                    </div>
                    <p v-else class="agate px-0.5 pb-1">A search is running — clear it to filter this page.</p>
                    <div class="my-2.5 border-t border-base-300" />
                  </template>

                  <!-- date range: unified segmented track, no redundant value echo -->
                  <p class="agate mb-1.5 flex items-baseline px-0.5 font-semibold uppercase tracking-[0.08em]">
                    <span class="flex-1">Date range</span>
                    <span
                      :class="typeof mail.dateRange === 'object' ? 'font-medium normal-case tracking-normal text-primary' : 'sr-only'"
                      data-testid="date-range-value"
                    >{{ activeRangeLabel }}</span>
                  </p>
                  <div class="grid grid-cols-3 gap-0.5 rounded-lg bg-base-200 p-0.5" role="group" aria-label="Date range">
                    <button
                      v-for="preset in rangePresets"
                      :key="preset.value"
                      type="button"
                      class="rounded-[6px] px-2 py-1.5 text-center text-[12px] leading-tight transition-colors"
                      :class="mail.dateRange === preset.value ? 'bg-base-100 font-semibold text-primary shadow-[0_1px_2px_var(--sheet-shadow)] ring-1 ring-base-300/70' : 'text-base-content/70 hover:text-base-content'"
                      :title="preset.hint"
                      role="menuitem"
                      @click.prevent="setRange(preset)"
                    >
                      {{ preset.label }}
                    </button>
                  </div>
                  <div class="mt-2 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5">
                    <input
                      v-model="customStart"
                      type="date"
                      class="input input-ghost input-xs h-7 min-h-7 w-full min-w-0 border border-base-300 bg-base-100 px-1.5 text-[12px]"
                      aria-label="Custom range start"
                    />
                    <span class="agate flex-none text-base-content/65">–</span>
                    <input
                      v-model="customEnd"
                      type="date"
                      class="input input-ghost input-xs h-7 min-h-7 w-full min-w-0 border border-base-300 bg-base-100 px-1.5 text-[12px]"
                      aria-label="Custom range end"
                    />
                  </div>
                  <div class="mt-1.5 flex justify-end">
                    <button
                      type="button"
                      class="btn btn-outline btn-xs h-7 border-base-300 px-3 text-[12px] text-base-content/80 disabled:pointer-events-none disabled:border-base-300/60 disabled:bg-transparent disabled:text-base-content/45"
                      aria-label="Apply custom range"
                      title="Apply range"
                      :disabled="!customStart && !customEnd"
                      @click.prevent="applyCustomRange"
                    >
                      Apply
                    </button>
                  </div>
                  <div class="my-2.5 border-t border-base-300" />

                  <!-- list mode + density: unified segmented tracks -->
                  <p class="agate mb-1.5 flex items-baseline px-0.5 font-semibold uppercase tracking-[0.08em]">
                    <span class="flex-1">List mode</span>
                    <span class="sr-only" data-testid="list-mode-value">{{ listModes.find((m) => m.value === mail.listMode)?.label }}</span>
                  </p>
                  <div class="grid grid-cols-3 gap-0.5 rounded-lg bg-base-200 p-0.5" role="group" aria-label="List mode">
                    <button
                      v-for="mode in listModes"
                      :key="mode.value"
                      type="button"
                      class="truncate rounded-[6px] px-1.5 py-1.5 text-center text-[12px] leading-tight transition-colors"
                      :class="mail.listMode === mode.value ? 'bg-base-100 font-semibold text-primary shadow-[0_1px_2px_var(--sheet-shadow)] ring-1 ring-base-300/70' : 'text-base-content/70 hover:text-base-content'"
                      :title="mode.hint"
                      role="menuitem"
                      @click.prevent="chooseMode(mode.value)"
                    >
                      {{ mode.label }}
                    </button>
                  </div>
                  <p v-if="mail.listMode !== 'entries'" class="agate px-0.5 pt-1 text-base-content/65" title="Group rows are not messages — selection is off.">
                    Selection is off in group modes.
                  </p>

                  <p class="agate mb-1.5 mt-2.5 flex items-baseline px-0.5 font-semibold uppercase tracking-[0.08em]">
                    <span class="flex-1">Density</span>
                    <span class="sr-only" data-testid="density-value">{{ densities.find((d) => d.value === settings.density)?.label }}</span>
                  </p>
                  <div class="grid grid-cols-2 gap-0.5 rounded-lg bg-base-200 p-0.5" role="group" aria-label="Density">
                    <button
                      v-for="density in densities"
                      :key="density.value"
                      type="button"
                      class="rounded-[6px] px-2 py-1.5 text-center text-[12px] leading-tight transition-colors"
                      :class="settings.density === density.value ? 'bg-base-100 font-semibold text-primary shadow-[0_1px_2px_var(--sheet-shadow)] ring-1 ring-base-300/70' : 'text-base-content/70 hover:text-base-content'"
                      :title="density.hint"
                      role="menuitem"
                      @click.prevent="chooseDensity(density.value)"
                    >
                      {{ density.label }}
                    </button>
                  </div>
                  <div class="my-2.5 border-t border-base-300" />

                  <!-- attachment type (server-side kinds; the generic
                       has-attachments narrowing is the Attachments chip) -->
                  <p class="agate mb-1.5 flex items-baseline px-0.5 font-semibold uppercase tracking-[0.08em]">
                    <span class="flex-1">Attachment type</span>
                    <span class="sr-only" data-testid="attachment-type-value">{{ mail.attachmentType === 'pdf' ? 'PDF' : mail.attachmentType === 'image' ? 'Images' : 'Any' }}</span>
                  </p>
                  <div class="grid grid-cols-3 gap-0.5 rounded-lg bg-base-200 p-0.5" role="group" aria-label="Attachment type">
                    <button
                      type="button"
                      class="flex items-center justify-center gap-1 rounded-[6px] px-2 py-1.5 text-center text-[12px] leading-tight transition-colors"
                      :class="!mail.attachmentType ? 'bg-base-100 font-semibold text-primary shadow-[0_1px_2px_var(--sheet-shadow)] ring-1 ring-base-300/70' : 'text-base-content/70 hover:text-base-content'"
                      role="menuitemcheckbox"
                      :aria-checked="!mail.attachmentType"
                      aria-label="Any attachment state"
                      title="Every message, with or without attachments"
                      @click.prevent="setAttachmentType(null)"
                    >
                      <IconGlyph name="paperclip" :size="12" />
                      Any
                    </button>
                    <button
                      type="button"
                      class="flex items-center justify-center gap-1 rounded-[6px] px-2 py-1.5 text-center text-[12px] leading-tight transition-colors"
                      :class="mail.attachmentType === 'pdf' ? 'bg-base-100 font-semibold text-primary shadow-[0_1px_2px_var(--sheet-shadow)] ring-1 ring-base-300/70' : 'text-base-content/70 hover:text-base-content'"
                      role="menuitemcheckbox"
                      :aria-checked="mail.attachmentType === 'pdf'"
                      aria-label="PDF attachments"
                      title="Messages with a PDF attachment — scans the last 500 attachments"
                      @click.prevent="setAttachmentType('pdf')"
                    >
                      <IconGlyph name="file-text" :size="12" />
                      PDF
                    </button>
                    <button
                      type="button"
                      class="flex items-center justify-center gap-1 rounded-[6px] px-2 py-1.5 text-center text-[12px] leading-tight transition-colors"
                      :class="mail.attachmentType === 'image' ? 'bg-base-100 font-semibold text-primary shadow-[0_1px_2px_var(--sheet-shadow)] ring-1 ring-base-300/70' : 'text-base-content/70 hover:text-base-content'"
                      role="menuitemcheckbox"
                      :aria-checked="mail.attachmentType === 'image'"
                      aria-label="Image attachments"
                      title="Messages with an image attachment — scans the last 500 attachments"
                      @click.prevent="setAttachmentType('image')"
                    >
                      <IconGlyph name="image" :size="12" />
                      Images
                    </button>
                  </div>

                  <!-- known tags -->
                  <template v-if="mail.knownTags.length > 0">
                    <p class="agate mb-1.5 mt-2.5 px-0.5 font-semibold uppercase tracking-[0.08em]">Tags</p>
                    <div class="flex flex-wrap gap-1 px-0.5 pb-1">
                      <button
                        v-for="tag in mail.knownTags"
                        :key="tag"
                        class="badge tag-chip badge-sm h-6 cursor-pointer px-2 text-[12px]"
                        :class="mail.tagFilter === tag ? 'tag-chip-on font-medium' : 'text-base-content/70'"
                        :aria-pressed="mail.tagFilter === tag"
                        :title="`Only messages tagged ${tag}`"
                        @click.prevent="mail.toggleTagFilter(tag)"
                      >
                        {{ tag }}
                      </button>
                    </div>
                  </template>

                  <div class="my-2.5 border-t border-base-300" />
                  <!-- Sync now — check the scoped folder for new mail -->
                  <button
                    v-if="canSync && accounts.scopeFolder"
                    type="button"
                    class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] text-base-content/70 hover:bg-base-200 hover:text-base-content"
                    :disabled="accounts.isSyncing(accounts.scopeFolder)"
                    :title="accounts.isSyncing(accounts.scopeFolder) ? 'Checking the folder…' : `Sync now — check ${mail.scopeLabel} for new mail`"
                    aria-label="Sync now: check the scoped folder for new mail"
                    @click.prevent="accounts.syncFolder(accounts.scopeFolder); closeViewMenu()"
                  >
                    <IconGlyph name="refresh" :size="13" :class="accounts.isSyncing(accounts.scopeFolder) ? 'animate-spin' : ''" />
                    Sync this folder now
                  </button>
                  <!-- Run filters — the account's manually-run filters on the scope -->
                  <button
                    v-if="canRunFilters && accounts.scopeFolder && mail.actionsVisible"
                    type="button"
                    class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] text-base-content/70 hover:bg-base-200 hover:text-base-content"
                    :disabled="mail.writeBusy"
                    title="Run this account's manually-run filters on the scoped folder — a batch of reversible moves"
                    aria-label="Run filters"
                    @click.prevent="mail.runFilters(); closeViewMenu()"
                  >
                    <IconGlyph name="filter" :size="13" />
                    Run filters
                  </button>
                  <!-- Empty Trash/Junk — probe-gated per kind, scoped folder only -->
                  <button
                    v-if="canEmptySeam && accounts.scopeIsDiscarded && emptyTarget"
                    type="button"
                    class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] text-error/80 hover:bg-base-200 hover:text-error"
                    :disabled="emptyBusy"
                    :title="`Empty ${mail.scopeLabel} — permanent`"
                    :aria-label="`Empty ${mail.scopeLabel} — permanent`"
                    @click.prevent="closeViewMenu(); openEmptyDialog()"
                  >
                    <IconGlyph name="trash" :size="13" />
                    Empty {{ mail.scopeLabel }} — permanent
                  </button>
                  <!-- Match all — apply the page's query to every match;
                       scope and count named in the control itself -->
                  <template v-if="matchAllAllowed">
                    <button
                      type="button"
                      class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] text-base-content/70 hover:bg-base-200 hover:text-base-content"
                      :disabled="mail.writeBusy || mail.matchAllBusy"
                      :title="mail.matchAllBusy ? 'Applying to every match…' : 'Mark every match of this query as read — the control names the scope and count'"
                      @click.prevent="matchAllRead(); closeViewMenu()"
                    >
                      <IconGlyph :name="mail.matchAllBusy ? 'refresh' : 'check'" :size="13" :class="mail.matchAllBusy ? 'animate-spin' : ''" />
                      <span>{{ matchAllLabel }}</span>
                    </button>
                  </template>
                </div>
              </details>
            </div>
          </div>

          <!-- transient status strip (search-bodies, scope chip,
               page-filter tally): keeps row 1 clean and prevents cramping
               or clipping when multiple indicators appear together -->
          <div
            v-if="hasHeadStatus"
            class="flex w-full flex-wrap items-center gap-x-2 gap-y-1.5"
          >
            <!-- while the page filter narrows, the tally says what it counts
                 — the loaded page only, never the server's total -->
            <span
              v-if="!mail.listLoading && quickFilterOn && mail.listMode === 'entries'"
              class="agate flex-none"
              role="status"
              :title="quickFilter.withAttachments ? 'Loaded page only — messages with unknown attachment state drop out of the Attachments chip.' : 'Filters the loaded page only — use the search field for the whole mailbox.'"
            >
              {{ groupCount(filteredCount) }} of {{ groupCount(mail.messages.length) }} shown — filters the loaded page only
            </span>
            <!-- the body-search toggle as a labelled chip while a query is
                 active (aria-pressed; needs a term) -->
            <button
              v-if="mail.searchText && mail.listMode === 'entries'"
              type="button"
              class="badge badge-ghost badge-sm agate h-6 flex-none cursor-pointer gap-1 whitespace-nowrap !font-normal"
              :class="mail.bodySearch ? 'bg-primary/10 !text-current font-medium' : ''"
              :aria-pressed="mail.bodySearch"
              aria-label="Search message bodies"
              title="Search message bodies — via the index; slower"
              data-testid="body-search-chip"
              @click="mail.toggleBodySearch()"
            >
              <IconGlyph name="file-text" :size="11" class="flex-none" />
              <span>Search bodies</span>
            </button>
            <!-- the scope chip names the search's scope — hidden when it
                 would repeat the title (typed scope === list scope) -->
            <span
              v-if="scopeChipLabel"
              class="badge badge-ghost badge-sm agate max-w-[14ch] flex-none gap-1 truncate !font-normal"
              :title="`Search scoped to ${scopeChipLabel} (Settings → Search → Search scope)`"
            >
              <IconGlyph name="folder" :size="11" />
              <span class="truncate">{{ scopeChipLabel }}</span>
            </span>
          </div>
        </template>
      </div>

      <!-- labelled filter chips (server filters + the page-local
           Attachments chip); active = primary tint + ring + heavier ink -->
      <div
        v-if="!(mail.selectMode && selectAllowed)"
        class="flex flex-wrap items-center gap-1.5 px-[var(--inset)] pb-2"
        role="group"
        aria-label="Filters"
      >
        <button
          type="button"
          class="btn btn-sm h-7 gap-1.5 rounded-full px-3 text-[12.5px]"
          :class="mail.unreadOnly ? 'bg-primary/10 font-medium text-base-content ring-1 ring-primary/50' : 'btn-ghost text-base-content/75 ring-1 ring-base-300'"
          :aria-pressed="mail.unreadOnly"
          aria-label="Only unread messages"
          title="Only unread messages"
          data-testid="chip-unread"
          @click="mail.toggleUnreadFilter()"
        >
          <IconGlyph name="mail-open" :size="12" :class="mail.unreadOnly ? 'text-primary' : ''" />
          <span>Unread</span>
        </button>
        <button
          type="button"
          class="btn btn-sm h-7 gap-1.5 rounded-full px-3 text-[12.5px]"
          :class="mail.flaggedOnly ? 'bg-primary/10 font-medium text-base-content ring-1 ring-primary/50' : 'btn-ghost text-base-content/75 ring-1 ring-base-300'"
          :aria-pressed="mail.flaggedOnly"
          aria-label="Only flagged messages"
          title="Only flagged messages"
          data-testid="chip-flagged"
          @click="mail.toggleFlaggedFilter()"
        >
          <IconGlyph name="flag" :size="12" :class="mail.flaggedOnly ? 'text-primary' : ''" />
          <span>Flagged</span>
        </button>
        <button
          v-if="mail.listMode === 'entries'"
          type="button"
          class="btn btn-sm h-7 gap-1.5 rounded-full px-3 text-[12.5px]"
          :class="quickFilter.withAttachments ? 'bg-primary/10 font-medium text-base-content ring-1 ring-primary/50' : 'btn-ghost text-base-content/75 ring-1 ring-base-300'"
          :aria-pressed="quickFilter.withAttachments"
          aria-label="Has attachments"
          title="Has attachments — loaded page only"
          data-testid="chip-attachments"
          @click="toggleQuickAttachments()"
        >
          <IconGlyph name="paperclip" :size="12" :class="quickFilter.withAttachments ? 'text-primary' : ''" />
          <span>Attachments</span>
        </button>
      </div>
    </div>

    <!-- WP 2.11's in-flow arrival banner retired: it sat ABOVE the scroller,
         stole viewport height, and the virtualizer's re-measure turned that
         into a reading-position drift (owner finding, 2026-12-05). The
         banner now rides the scroller's visible top edge (sticky, inside
         the row stack — see below). -->

    <!-- the register page. The arrival banner FLOATS over the visible top
         edge of this scroller instead of sitting in flow above it — new
         mail must never shift the reading position (owner finding,
         2026-12-05: the in-flow banner stole viewport height and the
         virtualizer's re-measure turned that into a drift no scroll patch
         could match). It shows only while the user is scrolled away from
         the top — where it auto-clears anyway. -->
    <div
      ref="scrollRef"
      class="relative min-h-0 flex-1 overflow-y-auto overscroll-contain pb-24 lg:pb-2"
      data-testid="register-scroll"
      @scroll.passive="onScroll"
      @touchstart.passive="onPtrTouchStart"
      @touchend.passive="finishPtrTouch(true)"
      @touchcancel.passive="finishPtrTouch(false)"
    >
      <!-- floating pull-to-refresh indicator: zero flow height so WP 2.11
           scroll stability is preserved; rotates with pull distance and
           snaps into a gentle spin while refreshing -->
      <div
        v-if="ptrVisible"
        class="pointer-events-none absolute left-1/2 top-0 z-20 flex h-9 w-9 items-center justify-center rounded-full border border-base-300 bg-base-100 shadow-[0_2px_10px_var(--sheet-shadow)]"
        :class="ptrState.armed || ptrRefreshing ? 'text-primary' : 'text-base-content/70'"
        :style="ptrIndicatorStyle"
        role="status"
        :aria-label="ptrRefreshing ? 'Refreshing messages' : ptrState.armed ? 'Release to refresh' : 'Pull to refresh'"
        data-testid="pull-to-refresh"
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          :class="ptrRefreshing ? 'animate-spin' : ''"
          :style="ptrRefreshing ? undefined : { transform: `rotate(${ptrRingRotate})` }"
          aria-hidden="true"
        >
          <circle
            cx="12"
            cy="12"
            :r="PTR_RING_R"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            :stroke-dasharray="PTR_RING_CIRCUMFERENCE"
            :stroke-dashoffset="ptrRefreshing ? PTR_RING_CIRCUMFERENCE * 0.28 : ptrArcOffset"
            transform="rotate(-90 12 12)"
          />
        </svg>
      </div>

      <!-- rubber-band pull wrapper (idle = no transform, zero layout cost) -->
      <div :style="ptrContentStyle" class="min-h-full">
      <!-- loading skeleton: shown IMMEDIATELY on scope/account/folder/query
           switches so stale rows never linger under a new heading, and after
           the 300 ms delay on cold boot; same-key refreshes keep rows visible -->
      <div
        v-if="(mail.listSwitching && mail.listLoading) || (listPending && rows.length === 0)"
        class="space-y-5 px-[var(--inset)] py-5"
        aria-hidden="true"
        data-testid="register-skeleton"
      >
        <div v-for="i in 7" :key="i" class="grid grid-cols-[38px_1fr] gap-x-3">
          <span class="skeleton h-[34px] w-[34px] !rounded-full" />
          <span class="space-y-1.5 pt-0.5">
            <span class="skeleton h-3" :style="{ width: `${30 + ((i * 17) % 30)}%` }" />
            <span class="skeleton h-3" :style="{ width: `${55 + ((i * 13) % 30)}%` }" />
            <span class="skeleton h-2.5 w-2/3" />
          </span>
        </div>
        <span class="sr-only">Loading messages…</span>
      </div>

      <!-- error -->
      <div v-else-if="mail.listError && rows.length === 0" class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <IconGlyph name="alert" :size="26" class="text-base-content/55" />
        <p class="max-w-[36ch] text-[13px] text-base-content/70">{{ mail.listError }}</p>
        <button class="btn btn-neutral btn-sm" @click="retry">
          Try again
        </button>
      </div>

      <!-- empty -->
      <div v-else-if="!mail.listLoading && rows.length === 0" class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <IconGlyph name="inbox" :size="26" class="text-base-content/55" />
        <p class="text-[13px] font-semibold">
          {{ quickFilterOn ? "Nothing on this page matches the filter" : mail.searchText ? "No results" : `Nothing in ${mail.scopeLabel} yet` }}
        </p>
        <p class="max-w-[34ch] text-[12.5px] text-base-content/65">
          {{
            quickFilterOn
              ? "The filter narrows the loaded page only — clear it to see every message."
              : mail.searchText
                ? "Check the spelling, or try fewer words — operators like from: or participant:@domain work here."
                : mail.unreadOnly || mail.flaggedOnly || mail.tagFilter || mail.attachmentType
                  ? "A filter is active — turn it off to see the full page."
                  : "New messages appear here as they arrive."
          }}
        </p>
        <button
          v-if="quickFilterOn"
          class="btn btn-outline btn-sm text-base-content/70"
          @click="clearQuickFilter"
        >
          Clear filter
        </button>
        <button
          v-else-if="mail.searchText"
          class="btn btn-outline btn-sm text-base-content/70"
          @click="mail.setSearchText('')"
        >
          Clear search
        </button>
      </div>

      <!-- rows (virtualized; entries or group rows per list mode). On the
           first paint after boot the rows arrive with a 20ms-per-row
           stagger (capped at 12 rows); the class drops after the moment
           passes so later scope switches never re-animate. -->
      <div
        v-else
        class="relative w-full"
        :class="bootStagger ? 'boot-stagger' : ''"
        :style="{ height: `${totalHeight}px` }"
        :data-density="settings.density"
        role="listbox"
        aria-label="Messages"
      >
        <!-- WP 2.11: the arrival banner rides the VISIBLE top edge —
             sticky at the scroller's top for the whole scroll range. It
             takes its layout height HERE inside the stack wrapper, but the
             rows are absolutely positioned, so mounting or unmounting it
             never shifts the reading position (the tier2 2.11 anchor
             assertion gates the zero drift). -->
        <div
          v-if="mail.pendingNewIds.length > 0"
          class="sticky top-0 z-10 flex items-center gap-2 border-b border-base-300 bg-[color-mix(in_oklab,var(--color-primary)_10%,var(--color-base-100))] px-4 py-2 shadow-[0_2px_8px_var(--sheet-shadow)]"
          role="status"
          data-testid="arrival-banner"
        >
          <span class="agate flex-1 truncate">
            {{ mail.pendingNewIds.length }} new {{ mail.pendingNewIds.length === 1 ? "message" : "messages" }} — waiting at the top of the page
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-xs h-6 flex-none text-[12px]"
            aria-label="Show the new messages"
            data-testid="arrival-show"
            @click="showArrivals"
          >
            Show
          </button>
        </div>
        <div
          v-for="item in virtualItems"
          :key="String(item.key)"
          :data-index="item.index"
          :ref="(el) => virtualizer.measureElement(el as Element | null)"
          class="absolute left-0 top-0 w-full"
          :style="{ transform: `translateY(${item.start}px)`, '--row-i': item.index }"
        >
          <MessageRow
            v-if="entryOf(item.index)"
            :summary="entryOf(item.index)!"
            :selected="entryOf(item.index)!.id === mail.selectedId"
            :derived-attachments="mail.derivedAttachments(entryOf(item.index)!.id)"
            @open="openRow(entryOf(item.index)!.id)"
            @context="(payload) => openContextMenu(entryOf(item.index)!, payload)"
          />
          <MessageRow
            v-else-if="groupAt(item.index)"
            :group="groupAt(item.index)"
            :selected="false"
          />
          <!-- WP 2.3: the agate date divider — presentation-only chrome,
               never part of selection or mail.messages; first divider
               relies on pure whitespace under the filter bar's rule,
               subsequent dividers add one quiet trailing hairline -->
          <div
            v-else-if="dividerAt(item.index)"
            role="presentation"
            class="flex items-center gap-3 px-[var(--inset)] pb-1"
            :class="item.index === 0 ? 'pt-2.5' : 'pt-4'"
            data-testid="date-divider"
          >
            <span class="text-xs font-medium uppercase tracking-wide text-base-content/65">{{ dividerAt(item.index)!.label }}</span>
            <span v-if="item.index > 0" class="h-px flex-1 bg-base-300/60" aria-hidden="true" />
          </div>
        </div>
      </div>

      <!-- pagination foot (group modes carry it too — their rows are the
           register's page just the same) -->
      <div v-if="mail.messages.length > 0 || mail.groupRows.length > 0" class="px-3 pb-4 pt-1 text-center">
        <p v-if="appendingPending" class="pending-line" role="status" data-testid="footer-pending">
          Loading more messages…
        </p>
        <!-- P2 item 6: a failed page-append is a footer line with a Retry —
             never the end of the list (hasMore survives) -->
        <div v-else-if="mail.loadMoreError" class="flex items-center justify-center gap-2" role="status" data-testid="load-more-error">
          <span class="agate text-error">Couldn't load more</span>
          <button
            class="btn btn-ghost btn-xs underline"
            data-testid="load-more-retry"
            @click="mail.retryLoadMore()"
          >
            Retry
          </button>
        </div>
        <!-- P1 item 3: every loaded row checked + more exist → the one-line
             escalation (same Trash/Junk exclusions as the match-all path) -->
        <button
          v-else-if="allLoadedSelected"
          type="button"
          class="btn btn-ghost btn-xs agate underline"
          data-testid="select-all-matching"
          @click="selectAllMatching()"
        >
          Select all {{ groupCount(mail.totalMatches) }} matching — mark read
        </button>
        <button
          v-else-if="mail.hasMore"
          class="btn btn-outline btn-sm text-base-content/70"
          @click="mail.loadMore()"
        >
          Load more
          <span class="agate ml-1">of {{ groupCount(mail.totalMatches) }}</span>
        </button>
        <p v-else class="agate" role="status">End of the page · {{ groupCount(mail.totalMatches) }} {{ footNoun }}</p>
        <p v-if="mail.listIncomplete && !mail.listAppending" class="agate mt-1 text-warning" role="status">
          Incomplete — the mailbox walk stopped early. Narrow the range or the query.
        </p>
        <!-- WP 1.2: the honest scan note while an attachment filter runs -->
        <p v-if="mail.attachmentType || mail.listMode !== 'entries'" class="agate mt-1 text-base-content/65" role="note">
          {{
            mail.attachmentType
              ? "Matched among the last 500 messages with attachments — encrypted, oversize and not-offline copies skipped."
              : "Group rows are counts, not messages — open one to list its mail."
          }}
        </p>
      </div>

      <!-- WP 2.5: the row context menu (right-click / long-press) -->
      <RowContextMenu :target="contextTarget" @close="closeContextMenu" />
      </div>

      <!-- WP 7.3: the one confirm dialog in the app — its count comes from
           a fresh countOnly call, never a stale tally. The Teleport sits
           INSIDE the section so the component keeps a single root and
           App's layout class keeps inheriting. -->
      <Teleport to="body">
        <div
          v-if="emptyDialogOpen"
          class="fixed inset-0 z-[60] flex items-center justify-center bg-[rgba(8,14,22,0.45)] p-4 print:hidden"
          role="alertdialog"
          aria-modal="true"
          :aria-label="`Empty ${mail.scopeLabel}`"
          @click.self="cancelEmpty"
          @keydown.esc.prevent.stop="cancelEmpty"
        >
          <div class="w-full max-w-[380px] rounded-field border border-base-300 bg-base-100 p-4 shadow-[0_16px_48px_var(--sheet-shadow)]">
            <h3 class="text-[13px] font-semibold">Empty {{ mail.scopeLabel }}?</h3>
            <p class="mt-1 text-[12.5px] leading-snug text-base-content/70">
              {{
                emptyCount !== null
                  ? `${groupCount(emptyCount)} ${emptyCount === 1 ? "message" : "messages"} — permanently deleted. Nothing in this view recovers them.`
                  : "The messages are permanently deleted. Nothing in this view recovers them."
              }}
            </p>
            <div class="mt-3 flex justify-end gap-2">
              <button type="button" class="btn btn-ghost btn-sm" @click="cancelEmpty">Keep them</button>
              <button
                type="button"
                class="btn btn-error btn-sm"
                :disabled="emptyBusy"
                @click="confirmEmpty"
              >
                <IconGlyph :name="emptyBusy ? 'refresh' : 'trash'" :size="13" :class="emptyBusy ? 'animate-spin' : ''" />
                {{ emptyBusy ? "Emptying…" : emptyCount !== null ? `Empty ${emptyCount === 1 ? "message" : `${groupCount(emptyCount)} messages`}` : "Empty folder" }}
              </button>
            </div>
          </div>
        </div>
      </Teleport>
    </div>
  </section>
</template>
