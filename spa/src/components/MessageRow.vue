<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, onBeforeUnmount, ref } from "vue";
import IconGlyph, { type IconName } from "./IconGlyph.vue";
import InitialAvatar from "./ui/InitialAvatar.vue";
import { listDate, parseAddress, selfRecipientKind, senderName } from "../composables/format";
import {
  INITIAL_SWIPE,
  LONG_PRESS_MS,
  canArmLongPress,
  isInDrawerEdgeZone,
  isInRowSwipeZone,
  lastRegisterScrollAt,
  onRegisterScroll,
  shouldCancelLongPress,
  swipeMove,
  swipeShouldCommit,
  swipeTravel,
} from "../composables/swipe";
import type { GroupRow, MessageSummary } from "../api";
import { useAccountsStore } from "../stores/accounts";
import { useMailStore } from "../stores/mail";
import { useSettingsStore } from "../stores/settings";
import { useUiStore } from "../stores/ui";

/**
 * One register row. W1 organize (Round 3): hover-revealed read/flag
 * toggles (overlay — the row grid never shifts, the virtualizer keeps its
 * measurements) and, in batch mode, a leading checkbox column. Stage 3:
 * drafts-folder rows file under the recipient's name — the author of a
 * draft is always you. WP 1.2/1.6 add the agate extras (matched attachment
 * names, ×N copies). WP 1.5 adds the compact group-row variant
 * (conversations/senders modes — a group is not a message: no hover
 * actions, no checkbox).
 */

const props = defineProps<{
  summary?: MessageSummary;
  group?: GroupRow;
  selected: boolean;
  derivedAttachments?: boolean;
}>();
const emit = defineEmits<{
  open: [];
  context: [payload: { x: number; y: number; phone: boolean }];
}>();

const mail = useMailStore();
const accounts = useAccountsStore();
const settings = useSettingsStore();
const ui = useUiStore();

/* ---- WP 2.5/2.20: the row's touch gesture — ONE classifier owns it.
 * Vertical scroll wins (touch-action: pan-y); ANY movement ≥8px or ANY
 * register scroll cancels the long-press timer immediately; braking a
 * momentum scroll never arms long-press; horizontal travel past 8px (1.2×
 * dominance) engages swipe; native mobile `contextmenu` is suppressed so
 * the scroll-aware long-press state machine is the sole mobile trigger. ---- */

let pressTimer: ReturnType<typeof setTimeout> | null = null;
let snapTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeScroll: (() => void) | null = null;
let lastTouchAt = 0;
let suppressClickUntil = 0;
let swipeAllowedForGesture = false;
const gestureStart = ref<{ x: number; y: number } | null>(null);

/** Touch gestures (swipe + Gmail-style long-press selection) govern on phones
 *  and touch-primary devices (tablets / landscape phones). */
const touchGesturesEnabled = computed(() => ui.useTouchUx);

/** Whether long-press can enter Gmail-style batch selection mode here. */
const selectAllowedForRow = computed(
  () =>
    !!props.summary &&
    mail.actionsVisible &&
    mail.listMode === "entries" &&
    !accounts.scopeIsDiscarded,
);

/** The swipe tier needs the organize gates: actions visible, not in batch
 *  selection, on a touch surface. */
const swipeActive = computed(
  () => touchGesturesEnabled.value && !mail.selectMode && mail.actionsVisible,
);

const swipe = ref(INITIAL_SWIPE);
const snappingBack = ref(false);

function cancelPressTimer() {
  if (pressTimer) {
    clearTimeout(pressTimer);
    pressTimer = null;
  }
  if (unsubscribeScroll) {
    unsubscribeScroll();
    unsubscribeScroll = null;
  }
}

function cancelSnapTimer() {
  if (snapTimer) {
    clearTimeout(snapTimer);
    snapTimer = null;
  }
}

function onTouchStart(event: TouchEvent) {
  lastTouchAt = Date.now();
  cancelPressTimer();
  cancelSnapTimer();
  snappingBack.value = false;
  swipe.value = INITIAL_SWIPE;
  gestureStart.value = null;
  swipeAllowedForGesture = false;
  if (!touchGesturesEnabled.value || event.touches.length !== 1) return;
  const touch = event.touches[0]!;
  gestureStart.value = { x: touch.clientX, y: touch.clientY };
  // Row quick-action swipe only engages inside the center 75% of the viewport
  // (never stealing left-edge sidebar drawer swipes or right-edge OS back swipes).
  const vw = window.innerWidth;
  swipeAllowedForGesture =
    swipeActive.value &&
    isInRowSwipeZone(touch.clientX, vw) &&
    !isInDrawerEdgeZone(touch.clientX, vw);
  // Never arm a long-press if the user just put a finger down to brake a
  // momentum scroll — resting a thumb to read after a flick must stay inert.
  if (!canArmLongPress(lastTouchAt, lastRegisterScrollAt())) return;
  const target = event.currentTarget as HTMLElement;
  unsubscribeScroll = onRegisterScroll(cancelPressTimer);
  pressTimer = setTimeout(() => {
    cancelPressTimer();
    suppressClickUntil = Date.now() + 700;
    navigator.vibrate?.(15);
    if (selectAllowedForRow.value && props.summary) {
      if (!mail.selectMode) mail.toggleSelectMode();
      mail.toggleChecked(props.summary.id);
      return;
    }
    const rect = target.getBoundingClientRect();
    emit("context", { x: rect.left + rect.width / 2, y: rect.bottom, phone: true });
  }, LONG_PRESS_MS);
}

function onTouchMove(event: TouchEvent) {
  lastTouchAt = Date.now();
  if (!gestureStart.value || event.touches.length !== 1) {
    cancelPressTimer();
    return;
  }
  const touch = event.touches[0]!;
  const dx = touch.clientX - gestureStart.value.x;
  const dy = touch.clientY - gestureStart.value.y;
  // Cancel long-press on ANY movement ≥8px (vertical scroll, diagonal drift,
  // or horizontal swipe), even when swipe itself is inactive (select/read-only).
  if (shouldCancelLongPress(dx, dy)) cancelPressTimer();
  if (!swipeAllowedForGesture || !swipeActive.value) return;
  const next = swipeMove(swipe.value, dx, dy);
  if (next.engaged && !swipe.value.engaged) {
    cancelPressTimer();
    suppressClickUntil = Date.now() + 500;
  }
  swipe.value = next;
}

function releaseSwipe(committed: boolean) {
  lastTouchAt = Date.now();
  const state = swipe.value;
  gestureStart.value = null;
  swipeAllowedForGesture = false;
  cancelPressTimer();
  if (state.engaged) suppressClickUntil = Date.now() + 400;
  if (state.engaged && swipeActive.value && committed && swipeShouldCommit(state.dx)) {
    commitSwipe(state.dx);
  } else if (state.engaged) {
    // Snap back cleanly along the product ease curve.
    snappingBack.value = true;
    snapTimer = setTimeout(() => {
      snapTimer = null;
      snappingBack.value = false;
    }, 220);
  }
  swipe.value = INITIAL_SWIPE;
}

/** P4 item 17: the swipe actions come from the settings (per direction;
 *  defaults mirror the classic behavior — right = read toggle, left =
 *  archive) and respect the probe gates (delete rides canDelete). */
function commitSwipe(dx: number) {
  if (!props.summary) return;
  const ref = { id: props.summary.id, folderPath: props.summary.folderPath };
  const action = dx > 0 ? settings.swipeRight : settings.swipeLeft;
  switch (action) {
    case "archive":
      void mail.archiveItems([ref]); // WP 2.10: fallback toast when no Archive
      break;
    case "delete":
      if (mail.canDelete) void mail.deleteItems([ref]);
      break;
    case "read":
      void mail.setRead([ref], !props.summary.read);
      break;
    default:
      break; // "none" — the gesture snaps back inert
  }
}

function onTouchEnd() {
  releaseSwipe(true);
}

function onTouchCancel() {
  releaseSwipe(false);
}

/** The tracked translate + the snap-back transition (never while tracking). */
const swipeStyle = computed(() => {
  if (!swipe.value.engaged) return snappingBack.value ? { transition: "transform 200ms cubic-bezier(0.2, 0.8, 0.2, 1)" } : {};
  return { transform: `translateX(${swipeTravel(swipe.value.dx)}px)`, transition: "none" };
});

/** P4 item 17: the swipe reveal — icon + label + the action's own tint
 *  (archive = success, delete = error, read = primary), resolving from
 *  the per-direction setting. */
interface SwipeHint {
  icon: IconName;
  label: string;
  tint: string;
  armedTint: string;
}
const SWIPE_HINTS: Record<"archive" | "delete" | "read", SwipeHint> = {
  archive: {
    icon: "archive",
    label: "Archive",
    tint: "bg-[color-mix(in_oklab,var(--color-success)_18%,var(--color-base-100))] text-success",
    armedTint: "bg-success text-success-content",
  },
  delete: {
    icon: "trash",
    label: "Delete",
    tint: "bg-[color-mix(in_oklab,var(--color-error)_16%,var(--color-base-100))] text-error",
    armedTint: "bg-error text-error-content",
  },
  read: {
    icon: "mail-open",
    label: "Read",
    tint: "bg-[color-mix(in_oklab,var(--color-primary)_16%,var(--color-base-100))] text-primary",
    armedTint: "bg-primary text-primary-content",
  },
};
const swipeAction = computed<"archive" | "delete" | "read" | "none">(() => {
  if (!swipe.value.engaged) return "none";
  return swipe.value.dx > 0 ? settings.swipeRight : settings.swipeLeft;
});
const swipeHint = computed(() => {
  const action = swipeAction.value;
  if (action === "none") return null;
  return SWIPE_HINTS[action];
});

/** Armed: travel past the commit threshold — the hint scales up and takes
 *  its action tint so the thumb knows the gesture will land. */
const swipeArmed = computed(() => swipe.value.engaged && swipeShouldCommit(swipe.value.dx));

function onContextmenu(event: MouseEvent) {
  // Touch browsers synthesize a native `contextmenu` event (~450 ms) on
  // touch-hold, racing our scroll-aware long-press classifier and otherwise
  // opening a floating desktop menu mid-scroll. Always suppress native
  // touch contextmenu; desktop mouse right-click keeps the pointer menu.
  const pointerType = (event as PointerEvent).pointerType;
  if (
    pointerType === "touch" ||
    pointerType === "pen" ||
    touchGesturesEnabled.value ||
    gestureStart.value !== null ||
    Date.now() - lastTouchAt < 1_000
  ) {
    return;
  }
  (event.currentTarget as HTMLElement)?.focus?.();
  emit("context", { x: event.clientX, y: event.clientY, phone: false });
}

/** Keyboard: Shift+F10 or the Menu key opens on the focused row. */
function onRowKeydown(event: KeyboardEvent) {
  const menuKey = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
  if (!menuKey) return;
  event.preventDefault();
  const el = event.currentTarget as HTMLElement;
  el?.focus?.();
  const rect = el.getBoundingClientRect();
  emit("context", { x: rect.left + rect.width / 2, y: rect.bottom, phone: touchGesturesEnabled.value });
}

const isDraft = computed(() =>
  props.summary ? accounts.folderByPath(props.summary.folderPath)?.kind === "drafts" : false,
);

/* Second edition: the avatar IS the identity column — the hue-tinted
 * initial carries whose mail this is (the account hue rides it, so the
 * All-mail provenance chip retired). 2026-12-10 part 2: the unread mark
 * is ONE accent dot in the row's left gutter (weight + dot — never color
 * alone); the avatar stays clean identity, no badge speck. */
const avatarName = computed(() => {
  if (props.group) return props.group.label;
  if (!props.summary) return "?";
  if (isDraft.value) {
    const first = props.summary.recipients.split(/[,;]+/)[0]?.trim();
    return first ? parseAddress(first).name : "?";
  }
  return senderName(props.summary.author);
});
const avatarHue = computed<number | null>(() => {
  if (!props.summary) return 1;
  // Scoped views file under one account — the hue would carry no
  // provenance (second edition intent, review fix: it was never actually
  // enforced; the disc stays, hue-less). The tier2 avatar probe pins it.
  if (accounts.scopeFolder !== null) return null;
  const accountId = accounts.accountOfFolder(props.summary.folderPath);
  const account = accounts.accounts.find((a) => a.id === accountId);
  return account ? settings.accountHue(account) : 1;
});

/** A change to this row is not confirmed by Thunderbird yet (queued, in
 *  flight, or accepted and inside its confirmation window). */
const syncing = computed(() => !!props.summary && mail.syncingIds.has(props.summary.id));

/** Checked for the batch (select mode) — tinted like the open row. */
const checked = computed(
  () => !!props.summary && mail.selectMode && mail.checkedIds.includes(props.summary.id),
);

/** The hover quick-actions overlay is desktop-only (fine pointer + hover):
 *  never mounted on phones or touch-primary devices, where touch taps and
 *  scrolling otherwise flash sticky hover/focus pills over the row. */
const showRowActions = computed(
  () =>
    !touchGesturesEnabled.value &&
    mail.actionsVisible &&
    !accounts.scopeIsDiscarded &&
    !mail.selectMode,
);

/** Row clicks (2026-12-14 selection overhaul):
 *  - select mode: plain click toggles the row (and re-anchors), Shift-click
 *    checks the anchor→row range;
 *  - outside it: Cmd/Ctrl-click enters select mode with the open message
 *    and this row checked, Shift-click enters it with the open message →
 *    this row range (the desktop mail-client gestures); a plain click opens.
 *  Shift-click also suppresses the browser's text-range selection. */
function onRowClick(event: MouseEvent) {
  if (Date.now() < suppressClickUntil) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!props.summary) return;
  const id = props.summary.id;
  const canBatch = mail.selectMode || (mail.actionsVisible && !touchGesturesEnabled.value);
  if (mail.selectMode) {
    if (event.shiftKey && mail.selectAnchorId) mail.checkRange(id);
    else mail.toggleChecked(id);
    return;
  }
  if (canBatch && (event.shiftKey || event.metaKey || event.ctrlKey)) {
    const open = mail.selectedId && mail.messages.some((m) => m.id === mail.selectedId) ? mail.selectedId : null;
    mail.toggleSelectMode();
    if (open && open !== id) mail.toggleChecked(open);
    if (event.shiftKey && open) mail.checkRange(id);
    else mail.toggleChecked(id);
    return;
  }
  emit("open");
}

/** Keep Shift-click from painting a text selection across the rows. */
function onRowMousedown(event: MouseEvent) {
  if (event.shiftKey) event.preventDefault();
}

/** WP 2.7: shift-click on the checkbox checks the anchor→clicked range.
 *  The click event (which carries shiftKey) fires BEFORE the change event —
 *  remember the modifier there, act on the store in the change handler, and
 *  let the store-driven :checked paint the result. */
let checkboxShift = false;
function onCheckboxClick(event: MouseEvent) {
  if (Date.now() < suppressClickUntil) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  checkboxShift = event.shiftKey;
}
function onCheckboxChange(event: Event) {
  if (!props.summary) return;
  if (Date.now() < suppressClickUntil) {
    (event.target as HTMLInputElement).checked = mail.checkedIds.includes(props.summary.id);
    return;
  }
  if (checkboxShift && mail.selectAnchorId) mail.checkRange(props.summary.id);
  else mail.toggleChecked(props.summary.id);
}

/** WP 2.2: the provenance chip — only in the unified All-mail view with
 *  more than one visible account; drafts rows skip it (they are yours). */
const accountChip = computed(() => {
  if (!props.summary || isDraft.value) return null;
  if (accounts.scopeFolder !== null || accounts.visibleAccounts.length <= 1) return null;
  const accountId = accounts.accountOfFolder(props.summary.folderPath);
  return accounts.accounts.find((a) => a.id === accountId) ?? null;
});

/** WP 2.9 (amended by review #21): only the NON-OBVIOUS self case carries
 *  a badge — "Cc me" is information ("why am I on this?"); "To me" on
 *  eight of ten rows was noise. The matcher keeps its to/cc/none shape
 *  (selfMatch.spec pins it); the row shows the cc case only. */
const selfCc = computed(() => {
  if (!props.summary || isDraft.value) return false;
  return selfRecipientKind(props.summary.recipients, props.summary.ccList, accounts.selfAddresses) === "cc";
});
const line1 = computed(() => {
  if (props.group) return props.group.label;
  if (!props.summary) return "";
  if (isDraft.value) {
    const to = props.summary.recipients.trim();
    return to ? `To: ${parseAddress(to.split(/[,;]+/)[0]!.trim()).name}` : "To: (no recipient)";
  }
  return senderName(props.summary.author);
});

/** The row option's accessible NAME (review fix): sender/subject/state
 *  only. Without an explicit label the name accumulated every descendant —
 *  including the hover action cluster ("Delete entry (moves to Trash) Flag
 *  Mark read…"). The visuals keep their own texts; this names the row. */
const rowAriaLabel = computed(() => {
  if (!props.summary) return "";
  const state = [
    props.summary.read ? null : "unread",
    props.summary.flagged ? "flagged" : null,
    hasClip.value ? "has attachments" : null,
  ]
    .filter(Boolean)
    .join(", ");
  const subject = props.summary.subject || "(no subject)";
  return state ? `${line1.value} — ${subject} (${state})` : `${line1.value} — ${subject}`;
});
const dateLabel = computed(() => listDate(props.group?.latestDate ?? props.summary?.date ?? ""));
const hasClip = computed(() =>
  props.summary ? (props.summary.hasAttachments ?? props.derivedAttachments) : false,
);

/** WP 1.6: where the other copies live, resolved to folder names. */
const copiesLabel = computed(() => {
  const locs = props.summary?.dupLocations;
  if (!locs || locs.length === 0) return null;
  const names = locs.map((p) => accounts.folderByPath(p)?.name ?? p);
  return { count: locs.length, names: names.join(", ") };
});

/* ---- WP 2.6: the drag payload — the row alone, or the whole checked
 *  batch when the dragged row is itself checked (select mode). Carries
 *  MessageRef pairs as application/x-letterfold-rows with a text/plain
 *  fallback; the rail's drop targets resolve and gate them. ---- */
function onDragstart(event: DragEvent) {
  if (!props.summary || touchGesturesEnabled.value) return;
  const draggedChecked = mail.checkedItems.some((item) => item.id === props.summary!.id);
  const items = mail.selectMode && draggedChecked
    ? mail.checkedItems
    : [{ id: props.summary.id, folderPath: props.summary.folderPath }];
  const payload = JSON.stringify({ items });
  event.dataTransfer?.setData("application/x-letterfold-rows", payload);
  event.dataTransfer?.setData("text/plain", payload);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}

function toggleRead() {
  if (!props.summary) return;
  mail.setRead([{ id: props.summary.id, folderPath: props.summary.folderPath }], !props.summary.read);
}
function toggleFlag() {
  if (!props.summary) return;
  mail.setFlagged([{ id: props.summary.id, folderPath: props.summary.folderPath }], !props.summary.flagged);
}

/* ---- Second edition: prefetch on intent. A desktop hover/focus dwell of
 *  250 ms fires the detail fetch into the mail store's cache, so opening
 *  the row is instant (the reader shows the skeleton only when the answer
 *  genuinely outran the pointer). Never on touch — no hover there. ---- */
let prefetchTimer: ReturnType<typeof setTimeout> | null = null;

/** Leaving the row before the dwell cancels the pending fetch (review
 *  fix, Greptile P2 + CodeRabbit): a fast pointer sweep across many rows
 *  used to fire every body it crossed, 250 ms after each entry. */
function cancelPrefetch() {
  if (prefetchTimer) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
}
onBeforeUnmount(() => {
  cancelPrefetch();
  cancelPressTimer();
  cancelSnapTimer();
});

function queuePrefetch(event: PointerEvent | FocusEvent) {
  if (!props.summary || touchGesturesEnabled.value) return;
  if ("pointerType" in event && event.pointerType === "touch") return;
  if (prefetchTimer) clearTimeout(prefetchTimer);
  const row = { id: props.summary.id, folderPath: props.summary.folderPath };
  prefetchTimer = setTimeout(() => {
    prefetchTimer = null;
    void mail.prefetch(row);
  }, 250);
}
</script>

<template>
  <!-- group row (WP 1.5): avatar · label · count · unread · latest date -->
  <button
    v-if="group"
    class="register-row relative grid w-full grid-cols-[38px_1fr] gap-x-3 px-[var(--inset)] text-left transition-colors"
    :class="selected ? 'bg-[color-mix(in_oklab,var(--color-primary)_10%,var(--color-base-100))]' : 'bg-base-100 hover:bg-[color-mix(in_oklab,var(--color-base-200)_60%,var(--color-base-100))]'"
    role="option"
    :aria-selected="selected"
    @click="mail.openGroupLatest(group)"
  >
    <span v-if="group.unread > 0" class="unread-dot absolute left-[5px] top-[calc(var(--row-pad-y)+8px)]" aria-hidden="true" />
    <span class="flex justify-center pt-[2px]" aria-hidden="true">
      <InitialAvatar :name="avatarName" :hue="1" size="md" />
    </span>
    <span class="min-w-0">
      <span class="flex items-baseline gap-2">
        <span
          class="min-w-0 flex-1 truncate text-[14px] leading-[1.45]"
          :class="group.unread > 0 ? 'font-medium' : 'font-normal text-base-content/70'"
        >{{ group.label }}</span>
        <span class="badge badge-ghost badge-sm agate flex-none gap-1 !font-normal" :title="`${group.count} messages in this group`">
          {{ group.count }}
        </span>
        <time class="agate flex-none" :datetime="group.latestDate">{{ dateLabel }}</time>
      </span>
      <span class="mt-0.5 block truncate text-[12.5px] leading-[1.4] text-base-content/65">{{ group.detail }}</span>
    </span>
  </button>

  <div
    v-else-if="summary"
    class="group/row relative overflow-hidden select-none"
    role="option"
    :aria-selected="selected"
    :aria-label="rowAriaLabel"
  >
    <!-- static swipe reveal layer (behind the 100% opaque foreground row):
         clipped by the row's overflow-hidden, so foreground text and
         action icon/label never overlap or bleed through each other. -->
    <div
      v-if="swipeHint"
      class="pointer-events-none absolute inset-0 z-0 flex items-center px-4 transition-colors duration-150"
      :class="[
        swipe.dx > 0 ? 'justify-start' : 'justify-end',
        swipeArmed ? swipeHint.armedTint : swipeHint.tint,
      ]"
      data-testid="swipe-reveal"
      aria-hidden="true"
    >
      <span
        class="flex items-center gap-1.5 transition-transform duration-150"
        :class="[swipe.dx < 0 ? 'flex-row-reverse' : '', swipeArmed ? 'scale-105' : '']"
      >
        <IconGlyph :name="swipeHint.icon" :size="16" class="flex-none" />
        <span class="text-[12px] font-semibold">{{ swipeHint.label }}</span>
      </span>
    </div>
    <button
      class="register-row relative z-[1] grid w-full grid-cols-[38px_1fr] gap-x-3 px-[var(--inset)] text-left transition-colors"
      :class="[
        selected || checked
          ? 'bg-[color-mix(in_oklab,var(--color-primary)_10%,var(--color-base-100))]'
          : swipe.engaged
            ? 'bg-base-100'
            : touchGesturesEnabled
              ? 'bg-base-100 active:bg-base-200 active:duration-0'
              : 'bg-base-100 group-hover/row:bg-[color-mix(in_oklab,var(--color-base-200)_60%,var(--color-base-100))]',
        swipe.engaged ? 'shadow-[0_0_12px_var(--sheet-shadow)]' : '',
      ]"
      :data-row-id="summary.id"
      :data-folder-path="summary.folderPath"
      :data-sender-email="parseAddress(summary.author).email"
      :draggable="!touchGesturesEnabled"
      :style="swipeStyle"
      @click="onRowClick"
      @mousedown="onRowMousedown"
      @contextmenu.prevent="onContextmenu"
      @keydown="onRowKeydown"
      @dragstart="onDragstart"
      @pointerenter="queuePrefetch"
      @pointerleave="cancelPrefetch"
      @focus="queuePrefetch"
      @blur="cancelPrefetch"
      @touchstart.passive="onTouchStart"
      @touchend.passive="onTouchEnd()"
      @touchmove.passive="onTouchMove"
      @touchcancel.passive="onTouchCancel()"
    >
      <!-- the unread mark: ONE accent dot in the left gutter, level with
           the sender line (bold ink carries the rest — never color alone) -->
      <span v-if="!summary.read" class="unread-dot absolute left-[5px] top-[calc(var(--row-pad-y)+8px)]" aria-hidden="true" />

      <!-- in select mode, swap the InitialAvatar slot in-place for a
           circular selection checkbox so row text stays horizontally locked
           with zero jump and phone rows stay uncrowded -->
      <span
        v-if="mail.selectMode"
        class="mt-[2px] flex h-[34px] w-[34px] items-center justify-center justify-self-center"
        @click.stop.prevent="onRowClick"
      >
        <input
          type="checkbox"
          class="checkbox checkbox-sm checkbox-primary !rounded-full"
          :checked="mail.checkedIds.includes(summary.id)"
          :aria-label="mail.checkedIds.includes(summary.id) ? 'Remove from selection' : 'Add to selection'"
          @click.stop="onCheckboxClick"
          @change.stop="onCheckboxChange"
        />
      </span>

      <!-- the avatar column: hue-tinted identity disc (clean — the unread
           dot no longer sits on it) -->
      <span
        v-else
        class="flex justify-center pt-[2px]"
        :data-account-chip="accountChip ? accountChip.id : null"
        :title="accountChip ? `In ${settings.accountLabel(accountChip)}` : undefined"
      >
        <InitialAvatar :name="avatarName" :hue="avatarHue" size="md" />
      </span>

      <span class="min-w-0">
        <!-- line 1: sender [draft chip] [cc-me] · glyphs · date -->
        <span class="flex items-baseline gap-2">
          <span
            class="min-w-0 flex-1 truncate text-[14px] leading-[1.5]"
            :class="summary.read ? 'font-normal text-base-content/70' : 'font-semibold'"
          >{{ line1 }}</span>
          <span
            v-if="isDraft"
            class="flex-none text-[12px] font-semibold text-warning"
            title="A draft — opening it opens the composer"
          >
            Draft
          </span>
          <span
            v-if="selfCc"
            class="badge badge-ghost badge-sm agate flex-none !font-normal"
            title="Your address is on the Cc line"
          >
            Cc me
          </span>
          <span
            class="flex flex-none items-center gap-1.5"
            :class="showRowActions ? 'transition-opacity duration-[160ms] [transition-timing-function:var(--ease-product)] group-has-[:focus-visible]/row:opacity-0 group-hover/row:opacity-0' : ''"
          >
            <!-- 2026-12-14: the change shows at once but is not confirmed
                 by the server yet — say so instead of pretending -->
            <span
              v-if="syncing"
              class="flex animate-pulse text-base-content/45"
              data-testid="row-syncing"
              title="Syncing with Thunderbird — not confirmed yet"
              role="img"
              aria-label="Syncing with Thunderbird"
            >
              <IconGlyph name="refresh" :size="12" />
            </span>
            <IconGlyph
              v-if="summary.flagged"
              name="flag"
              :size="13"
              class="text-warning"
              aria-label="Flagged"
            />
            <IconGlyph
              v-if="hasClip"
              name="paperclip"
              :size="13"
              class="text-base-content/55"
              aria-label="Has attachments"
            />
            <time class="agate" :datetime="summary.date">{{ dateLabel }}</time>
          </span>
        </span>

        <!-- line 2: subject (semibold when unread) -->
        <span
          class="mt-1 block truncate text-[14px] leading-[1.5]"
          :class="summary.read ? 'font-normal text-base-content/85' : 'font-semibold'"
        >{{ summary.subject }}</span>

        <!-- line 3: preview (+ matched attachments / copies, WP 1.2/1.6) -->
        <span class="row-preview mt-1 block truncate text-[12.5px] leading-[1.5] text-base-content/65">
          <template v-if="summary.matchedAttachments && summary.matchedAttachments.length > 0">
            <IconGlyph name="paperclip" :size="11" class="mr-0.5 inline align-[-1px] text-base-content/55" />
            Matched: {{ summary.matchedAttachments.map((a) => a.name).join(", ") }} — {{ summary.preview }}
          </template>
          <template v-else>{{ summary.preview }}</template>
        </span>

        <!-- WP 1.6 copies (explicit queries only — the field is not
             requested on the default view, keeping its cache key):
             2026-12-10 part 2 — a small badge, the full sentence in its
             tooltip, instead of a whole extra line of agate. -->
        <span v-if="copiesLabel" class="mt-1 block">
          <span
            class="badge badge-ghost badge-sm agate max-w-full gap-1 !font-normal"
            :title="`Also in: ${copiesLabel.names} — ×${copiesLabel.count + 1} copies`"
            data-testid="copies-badge"
          >
            <span class="flex-none">×{{ copiesLabel.count + 1 }}</span>
            <span class="truncate">also in {{ copiesLabel.names }}</span>
          </span>
        </span>
      </span>
    </button>

    <!-- quick actions: hover overlay pinned to line 1's right side on an
         opaque surface matching the row's exact ground (no detached cutout
         ring or drop shadow), swapping cleanly with the faded meta cluster
         and leaving crisp breathing room above the subject line.
         Desktop-only (!ui.useTouchUx + coarse-pointer CSS guard). -->
    <div
      v-if="showRowActions"
      class="row-actions pointer-events-none absolute right-[var(--inset)] top-[max(2px,calc(var(--row-pad-y)-3.5px))] z-[2] flex items-center gap-0.5 rounded-full pl-1.5 opacity-0 transition-opacity duration-[160ms] [transition-timing-function:var(--ease-product)] group-has-[:focus-visible]/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100"
      :class="selected || checked ? 'bg-[color-mix(in_oklab,var(--color-primary)_10%,var(--color-base-100))]' : 'bg-base-100 group-hover/row:bg-[color-mix(in_oklab,var(--color-base-200)_60%,var(--color-base-100))]'"
    >
      <button
        v-if="mail.canDelete"
        type="button"
        class="btn btn-ghost btn-circle h-7 w-7 min-h-7 touch-target [--hit-inset:-6px] text-base-content/65 hover:text-error"
        title="Delete — moves to Trash (undo from the slip)"
        aria-label="Delete (moves to Trash)"
        @click.stop="mail.deleteItems([{ id: summary.id, folderPath: summary.folderPath }])"
      >
        <IconGlyph name="trash" :size="14" />
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-circle h-7 w-7 min-h-7 touch-target [--hit-inset:-6px]"
        :class="summary.flagged ? 'text-warning' : 'text-base-content/65'"
        :title="summary.flagged ? 'Remove flag' : 'Flag'"
        :aria-label="summary.flagged ? 'Remove flag' : 'Flag'"
        @click.stop="toggleFlag"
      >
        <IconGlyph name="flag" :size="14" />
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-circle h-7 w-7 min-h-7 touch-target [--hit-inset:-6px]"
        :class="summary.read ? 'text-base-content/65' : 'text-primary'"
        :title="summary.read ? 'Mark unread' : 'Mark read'"
        :aria-label="summary.read ? 'Mark unread' : 'Mark read'"
        @click.stop="toggleRead"
      >
        <IconGlyph :name="summary.read ? 'mail' : 'mail-open'" :size="14" />
      </button>
    </div>
  </div>
</template>
