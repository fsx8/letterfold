<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { getBackend } from "./api";
import AgendaView from "./components/AgendaView.vue";
import ContactsView from "./components/ContactsView.vue";
import IconGlyph from "./components/IconGlyph.vue";
import CommandPalette from "./components/CommandPalette.vue";
import ConnectionBanner from "./components/ConnectionBanner.vue";
import MessageListPane from "./components/MessageListPane.vue";
import PhoneNav from "./components/PhoneNav.vue";
import ReaderPane from "./components/ReaderPane.vue";
import SettingsView from "./components/SettingsView.vue";
import ShortcutsHelp from "./components/ShortcutsHelp.vue";
import SidebarPane from "./components/SidebarPane.vue";
import ToastOutlet from "./components/ToastOutlet.vue";
import TopBar from "./components/TopBar.vue";
import {
  DRAWER_WIDTH_PX,
  drawerSwipeMove,
  drawerSwipeShouldCommit,
  initialDrawerSwipe,
  isInDrawerEdgeZone,
  type DrawerSwipeState,
} from "./composables/swipe";
import { useAppBadge } from "./composables/useAppBadge";
import { useDelayedFlag } from "./composables/pending";
import { loadBootSnapshot, persistBootSnapshot } from "./stores/boot";
import { useAccountsStore } from "./stores/accounts";
import { useComposeStore } from "./stores/compose";
import { isSessionExpiredError, useConnectionStore } from "./stores/connection";
import { useMailStore } from "./stores/mail";
import { useSettingsStore } from "./stores/settings";
import { useUiStore } from "./stores/ui";

// The composer carries Tiptap/ProseMirror (~half the bundle) — loaded on
// first open, off the boot-critical path (Round-2 perf discipline).
const ComposerSheet = defineAsyncComponent(() => import("./components/ComposerSheet.vue"));

const ui = useUiStore();
const mail = useMailStore();
const accounts = useAccountsStore();
const compose = useComposeStore();
const settings = useSettingsStore();

// WP 2.22: the PWA unread badge (feature-detected, opt-out, cosmetic).
useAppBadge();

// Second edition: the route loading bar — an indeterminate accent sweep
// that appears only when a register refresh genuinely outruns the
// fast-answer window (the same 300 ms discipline as the skeletons).
const routePending = useDelayedFlag(() => mail.listLoading);

/* ---- Android/mobile hardware Back button integration for overlays ----
 * Keeps transient overlays (drawer, selection mode, composer, command
 * palette, shortcuts help) on the history back-stack so hardware/gesture
 * Back pops the topmost layer instead of exiting the PWA. */
watch(
  () => ui.railDrawerOpen,
  (open) => {
    if (open) ui.pushOverlay("drawer");
    else ui.dismissOverlay("drawer");
  },
);
watch(
  () => mail.selectMode,
  (open) => {
    if (open) ui.pushOverlay("select");
    else ui.dismissOverlay("select");
  },
);
watch(
  () => compose.open && !compose.minimized,
  (open) => {
    if (open) ui.pushOverlay("composer");
    else ui.dismissOverlay("composer");
  },
);
watch(
  () => ui.paletteOpen,
  (open) => {
    if (open) ui.pushOverlay("palette");
    else ui.dismissOverlay("palette");
  },
);
watch(
  () => ui.shortcutsOpen,
  (open) => {
    if (open) ui.pushOverlay("shortcuts");
    else ui.dismissOverlay("shortcuts");
  },
);

/* ---- Mobile/tablet edge-swipe sidebar drawer (< lg) ----
 * Left-edge swipe right opens the rail drawer; swiping left on the open
 * drawer or its scrim closes it. Desktop (>= 1024px) never uses the drawer. */
const drawerSwipe = ref<DrawerSwipeState | null>(null);
let drawerTouchStart: { x: number; y: number } | null = null;

function isDrawerBreakpoint(): boolean {
  return typeof window !== "undefined" && !window.matchMedia("(min-width: 1024px)").matches;
}

function onDrawerTouchStart(event: TouchEvent) {
  drawerSwipe.value = null;
  drawerTouchStart = null;
  if (!isDrawerBreakpoint() || event.touches.length !== 1) return;
  if ((compose.open && !compose.minimized) || ui.paletteOpen || ui.shortcutsOpen) return;
  const touch = event.touches[0]!;
  if (ui.railDrawerOpen) {
    drawerTouchStart = { x: touch.clientX, y: touch.clientY };
    drawerSwipe.value = initialDrawerSwipe("close");
    return;
  }
  // Do not hijack left-edge swipes inside the phone reader view or modal dialogs.
  if (ui.isPhone && ui.phoneView === "reader" && ui.activeView === "mail") return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('[role="dialog"], [role="alertdialog"]')) return;
  if (!isInDrawerEdgeZone(touch.clientX, window.innerWidth)) return;
  drawerTouchStart = { x: touch.clientX, y: touch.clientY };
  drawerSwipe.value = initialDrawerSwipe("open");
}

function onDrawerTouchMove(event: TouchEvent) {
  if (!drawerSwipe.value || !drawerTouchStart || event.touches.length !== 1) return;
  const touch = event.touches[0]!;
  const dx = touch.clientX - drawerTouchStart.x;
  const dy = touch.clientY - drawerTouchStart.y;
  drawerSwipe.value = drawerSwipeMove(drawerSwipe.value, dx, dy, DRAWER_WIDTH_PX);
}

function finishDrawerTouch(committed: boolean) {
  const state = drawerSwipe.value;
  drawerSwipe.value = null;
  drawerTouchStart = null;
  if (!state || !committed || !drawerSwipeShouldCommit(state)) return;
  if (state.mode === "open") ui.openRailDrawer();
  else ui.closeRailDrawer();
}

function onDrawerTouchEnd() {
  finishDrawerTouch(true);
}

function onDrawerTouchCancel() {
  finishDrawerTouch(false);
}

const drawerDragging = computed(() => Boolean(drawerSwipe.value?.engaged));
const drawerVisible = computed(() => ui.railDrawerOpen || drawerDragging.value);
const drawerAsideStyle = computed(() => {
  const state = drawerSwipe.value;
  if (!state?.engaged) return undefined;
  const tx = state.mode === "open" ? state.dx - DRAWER_WIDTH_PX : state.dx;
  return { transform: `translateX(${tx}px)`, transition: "none" };
});
const drawerScrimStyle = computed(() => {
  const state = drawerSwipe.value;
  if (!state?.engaged) return undefined;
  const progress =
    state.mode === "open"
      ? state.dx / DRAWER_WIDTH_PX
      : 1 + state.dx / DRAWER_WIDTH_PX;
  return { opacity: String(Math.max(0, Math.min(1, progress))), transition: "none" };
});

let unsubscribe: (() => void) | null = null;
/** WP 2.12: the connection-stream subscription (unsubscribed on unmount). */
let unsubscribeConnection: (() => void) | null = null;

/* ---- Stage 2: the keyboard map (see ShortcutsHelp.vue) ---- */

/** g-chord state: "g" arms a ~1.2 s window for i/s/d/t. */
let chordTimer: ReturnType<typeof setTimeout> | null = null;
let chordArmed = false;

function armChord() {
  chordArmed = true;
  if (chordTimer) clearTimeout(chordTimer);
  chordTimer = setTimeout(() => {
    chordArmed = false;
  }, 1_200);
}

function disarmChord() {
  chordArmed = false;
  if (chordTimer) {
    clearTimeout(chordTimer);
    chordTimer = null;
  }
}

/** True when the user is selecting text (never hijack copy actions). */
function isSelectingText(): boolean {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && String(selection).length > 0;
}

/** Jump to the folder of a kind, preferring the visible selected account. */
function gotoFolder(kind: "inbox" | "sent" | "drafts") {
  const pool = (accountId: string | null) =>
    accountId ? (accounts.foldersByAccount[accountId] ?? []) : [];
  const preferred = pool(accounts.selectedAccountId).find((f) => f.kind === kind);
  const fallback = accounts.visibleAccounts
    .flatMap((a) => pool(a.id))
    .find((f) => f.kind === kind);
  const folder = preferred ?? fallback;
  if (!folder) return;
  ui.openView("mail");
  void accounts.selectScope(folder.path);
}

/** The Move menu of the active context: batch bar in select mode, else the sheet. */
function openMoveMenu() {
  // P5 item 20 (A10): a store signal instead of a DOM query — only the
  // active context's MoveMenu instance answers.
  ui.requestMoveMenu();
}

/** P5 item 18: `z` runs the most recent undo slip's action while it lives. */
function undoShortcut() {
  ui.runUndo();
}

function toggleFlagShortcut() {
  if (!mail.actionsVisible) return;
  const summary = mail.selectedSummary;
  if (!summary) return;
  void mail.setFlagged([{ id: summary.id, folderPath: summary.folderPath }], !summary.flagged);
}

function toggleSelectShortcut() {
  if (!mail.actionsVisible) return;
  const summary = mail.selectedSummary;
  if (!summary) return;
  if (!mail.selectMode) mail.toggleSelectMode();
  mail.toggleChecked(summary.id);
}

/** WP 7.2: delete the open record to Trash (the summary carries the folder). */
function deleteShortcut() {
  if (!mail.canDelete) return;
  const summary = mail.selectedSummary;
  if (!summary) return;
  void mail.deleteItems([{ id: summary.id, folderPath: summary.folderPath }]);
}

/** WP 2.10: archive the open record — or the checked batch in select mode
 *  (consistent with `m`). The honest error toast covers Archive-less
 *  accounts. */
function archiveShortcut() {
  if (!mail.actionsVisible) return;
  if (mail.selectMode && mail.checkedCount > 0) {
    void mail.archiveItems(mail.checkedItems);
    return;
  }
  const summary = mail.selectedSummary;
  if (!summary) return;
  void mail.archiveItems([{ id: summary.id, folderPath: summary.folderPath }]);
}

function focusSearch() {
  document.getElementById("letterfold-search")?.focus();
}

/* ---- Stage 3 (W2 drafts): compose keys ---- */

function newComposeShortcut() {
  if (!compose.entryVisible) return;
  compose.openNew();
}

/** Reply / reply-all / forward on the open record (needs its detail). The
 *  composer is a full-screen overlay, so the phone reader needs no opening. */
function replyShortcut(all: boolean) {
  if (!compose.entryVisible) return;
  const summary = mail.selectedSummary;
  if (!summary || mail.detailById.get(summary.id) === undefined) return;
  compose.openReply(all);
}

function forwardShortcut() {
  if (!compose.entryVisible) return;
  const summary = mail.selectedSummary;
  if (!summary || mail.detailById.get(summary.id) === undefined) return;
  compose.openForward();
}

function onKeydown(event: KeyboardEvent) {
  // WP 2.21: the palette chord answers BEFORE the typing guard — a palette
  // is exactly the thing you summon while typing elsewhere.
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (ui.paletteOpen) ui.closePalette();
    else ui.openPalette();
    return;
  }
  const target = event.target as HTMLElement | null;
  // Text entry swallows the single-key shortcuts; a focused checkbox (the
  // batch selection) does not — Escape must still leave selection mode.
  const toggleInput =
    target?.tagName === "INPUT" && ["checkbox", "radio"].includes((target as HTMLInputElement).type);
  if (target && ((target.tagName === "INPUT" && !toggleInput) || target.tagName === "TEXTAREA" || target.isContentEditable)) {
    return;
  }
  // Activation keys on focused controls belong to the control: Enter on a
  // button (e.g. the saved-search ✕) must click it, not re-file the register.
  if (
    target &&
    (toggleInput || target.tagName === "BUTTON" || target.tagName === "A" || target.tagName === "SELECT" || target.tagName === "SUMMARY") &&
    (event.key === "Enter" || event.key === " ")
  ) {
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  if (event.key === "Escape") {
    // The composer sits on top of everything; it answers first, and its
    // close path saves the draft (or asks when the save fails).
    if (compose.open && !compose.minimized) {
      if (compose.confirm) {
        compose.cancelConfirm();
      } else {
        void compose.attemptClose();
      }
      return;
    }
    if (ui.paletteOpen) {
      ui.closePalette();
    } else if (ui.shortcutsOpen) {
      ui.closeShortcuts();
    } else if (ui.railDrawerOpen) {
      ui.closeRailDrawer();
    } else if (ui.phoneView === "reader") {
      ui.backToList();
    } else if (mail.selectMode) {
      mail.exitSelectMode(); // the selection toggle's keyboard twin
    } else if (mail.selectedId) {
      mail.clearSelection();
    }
    return;
  }

  // The composer owns the keyboard while open (its fields are guarded above;
  // anything reaching here is a body-level key) — no hijacks behind the sheet.
  if (compose.open && !compose.minimized) return;
  // The overlays own the keyboard while open.
  if (ui.paletteOpen) return;
  if (ui.shortcutsOpen) return;
  // Don't hijack text selection inside the record sheet.
  if (isSelectingText()) return;

  if (event.key === "?") {
    event.preventDefault();
    ui.openShortcuts();
    return;
  }

  // The g-chord goes to views/folders; everything else is single-key.
  if (chordArmed) {
    const key = event.key.toLowerCase();
    if (key === "i") {
      disarmChord();
      event.preventDefault();
      gotoFolder("inbox");
      return;
    }
    if (key === "s") {
      disarmChord();
      event.preventDefault();
      gotoFolder("sent");
      return;
    }
    if (key === "d") {
      disarmChord();
      event.preventDefault();
      gotoFolder("drafts");
      return;
    }
    if (key === "t") {
      disarmChord();
      event.preventDefault();
      ui.openView("agenda");
      return;
    }
    disarmChord(); // any other key cancels the chord
  }

  const inMailView = ui.activeView === "mail";

  if (event.key === "/") {
    event.preventDefault();
    focusSearch();
    return;
  }
  if (event.key.toLowerCase() === "c") {
    event.preventDefault();
    newComposeShortcut();
    return;
  }
  if (event.key.toLowerCase() === "g") {
    event.preventDefault();
    armChord();
    return;
  }
  if (!inMailView) return;

  if (event.key === "ArrowDown" || event.key.toLowerCase() === "j") {
    event.preventDefault();
    if (mail.selectedId) {
      mail.selectNext({ keyboard: true }); // the register pane carries DOM focus with the walk
    } else if (mail.selectFirstUnread() && ui.isPhone) {
      ui.openReader();
    }
  } else if (event.key === "ArrowUp" || event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (mail.selectedId) {
      mail.selectPrev({ keyboard: true });
    } else if (mail.selectFirstUnread() && ui.isPhone) {
      ui.openReader();
    }
  } else if (event.key === "Enter" || event.key.toLowerCase() === "o") {
    event.preventDefault();
    if (!mail.selectedId) return;
    // A Drafts-folder row re-opens in the composer, not the reader.
    const summary = mail.selectedSummary;
    if (summary && compose.entryVisible && mail.selectedIsDraft) {
      void compose.openDraft(summary.id);
      return;
    }
    if (ui.isPhone) ui.openReader();
  } else if (event.key.toLowerCase() === "x") {
    event.preventDefault();
    toggleSelectShortcut();
  } else if (event.key === "f") {
    // exactly f — F (shift) is forward, the Stage-3 compose key
    event.preventDefault();
    toggleFlagShortcut();
  } else if (event.key === "F") {
    event.preventDefault();
    forwardShortcut();
  } else if (event.key.toLowerCase() === "r") {
    event.preventDefault();
    replyShortcut(false);
  } else if (event.key === "a" || (event.key === "A" && event.shiftKey)) {
    event.preventDefault();
    replyShortcut(true);
  } else if (event.key.toLowerCase() === "m") {
    event.preventDefault();
    openMoveMenu();
  } else if (event.key.toLowerCase() === "z") {
    // P5 item 18: run the most recent undo slip's action, if still live.
    event.preventDefault();
    undoShortcut();
  } else if (event.key.toLowerCase() === "e") {
    // WP 2.10: archive the open record / the checked batch.
    event.preventDefault();
    archiveShortcut();
  } else if (event.key === "#" || event.key === "Delete") {
    // WP 7.2: Trash-semantics delete — reversible via the undo slip.
    event.preventDefault();
    deleteShortcut();
  }
}

onMounted(async () => {
  window.addEventListener("keydown", onKeydown);
  window.addEventListener("touchstart", onDrawerTouchStart, { passive: true });
  window.addEventListener("touchmove", onDrawerTouchMove, { passive: true });
  window.addEventListener("touchend", onDrawerTouchEnd, { passive: true });
  window.addEventListener("touchcancel", onDrawerTouchCancel, { passive: true });
  const backend = getBackend();
  unsubscribe = backend.onMailEvent((event) => mail.onMailEvent(event));
  // WP 2.12: the honest connection state feeds the banner (real backend
  // only — the mock's stream never drops).
  unsubscribeConnection = useConnectionStore().init();
  // The composer entry points need to know whether the add-on serves the
  // draft tier — one lazy probe, refreshed on the next full reload.
  compose.ensureProbed();
  // WP 2.1: history wiring first — popstate applies entries onto the
  // stores from here on; the URL itself is restored once folders exist.
  ui.initViewRouting();

  // Round-2 perf boot: paint instantly from the persisted snapshot, then
  // re-validate with ONE bootstrap call. The snapshot is hand-rolled (not
  // @tanstack/vue-query) by design — no new dependency, Pinia stays the
  // sole server-state owner. `refreshSeq` remains the single ordering
  // guard: hydration writes state directly, every fetch path seq-guards.
  const snapshot = loadBootSnapshot();
  if (snapshot) {
    accounts.applySnapshot(snapshot.accounts, snapshot.foldersByAccount);
    mail.applySnapshot(snapshot.recent, snapshot.unread, snapshot.generatedAt);
  }

  if (typeof backend.getBootstrap !== "function") {
    // Mock backend (or a pre-bootstrap sidecar): boot through the classic
    // per-call path. The WP 2.1 restore needs the folder map, so it runs
    // after load(); when it refreshed the register itself (deep link), the
    // plain first fetch is skipped.
    await accounts.load();
    const restored = await ui.restoreFromLocation();
    if (!restored) await mail.refresh();
    return;
  }
  try {
    const boot = await backend.getBootstrap();
    accounts.applyBoot(boot);
    mail.applyBoot(boot);
    persistBootSnapshot();
    // WP 2.1: apply the URL onto the boot page — refreshes only when the
    // deep link differs from the default recent page.
    await ui.restoreFromLocation();
    // The bootstrap answer is built from the sidecar's cache — if its
    // oldest ingredient predates what we just rendered (multi-client
    // skew, sidecar restart), quietly refetch the live data.
    if (snapshot && Date.parse(boot.generatedAt) < Date.parse(snapshot.generatedAt)) {
      void accounts.refreshUnread();
      void mail.refresh();
    }
  } catch (cause) {
    // An expired access session answers the bootstrap with the login page
    // (outage 2026-11-28, layer 4) — name it before the classic-burst
    // fallback, whose own failures classify the same way.
    if (isSessionExpiredError(cause)) useConnectionStore().noteSessionExpired();
    // No bootstrap (transient 502, old sidecar): fall back to the classic
    // boot burst — the snapshot, if any, is already on screen.
    await accounts.load().catch(() => {});
    const restored = await ui.restoreFromLocation();
    if (!restored) await mail.refresh();
    persistBootSnapshot();
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
  window.removeEventListener("touchstart", onDrawerTouchStart);
  window.removeEventListener("touchmove", onDrawerTouchMove);
  window.removeEventListener("touchend", onDrawerTouchEnd);
  window.removeEventListener("touchcancel", onDrawerTouchCancel);
  disarmChord();
  unsubscribe?.();
  unsubscribeConnection?.();
});
</script>

<template>
  <!-- the route loading bar (second edition): earned past 300 ms, hidden
       under reduced motion (style.css) -->
  <div v-if="routePending" class="route-loading-bar" role="progressbar" aria-label="Loading the register" />

  <TopBar />

  <!-- WP 2.12: the honest connection strip (only when the stream is down
       or calls keep failing) -->
  <ConnectionBanner />

  <div
    class="app-shell gap-[var(--shell-gap)] px-[var(--shell-gap)] pb-[var(--shell-gap)] pt-1 max-md:gap-0 max-md:p-0"
    :class="ui.activeView === 'mail' ? 'phone-mail-shell' : ''"
    :data-rail-collapsed="settings.railCollapsed ? 'true' : undefined"
    :style="settings.listWidth ? { '--list-width': `${settings.listWidth}px` } : undefined"
  >
    <!-- Register rail: persistent pane on desktop, drawer below 1024px.
         Second edition: every pane is an elevated panel on the canvas. -->
    <aside
      class="letterfold-panel flex min-h-0 flex-col overflow-hidden max-lg:pt-[env(safe-area-inset-top)] max-lg:pb-[env(safe-area-inset-bottom)] max-lg:pl-[env(safe-area-inset-left)] max-lg:transition-transform max-lg:duration-[220ms] max-lg:[transition-timing-function:var(--ease-product)]"
      :class="
        drawerVisible
          ? 'max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-40 max-lg:w-72 max-lg:shadow-[0_0_28px_var(--sheet-shadow)] max-lg:rounded-r-2xl'
          : settings.railCollapsed
            ? 'hidden'
            : 'max-lg:hidden lg:flex'
      "
      :style="drawerAsideStyle"
      aria-label="Accounts and folders"
    >
      <SidebarPane />
    </aside>

    <div
      v-if="drawerVisible"
      class="fixed inset-0 z-30 bg-[rgba(8,14,22,0.42)] transition-opacity duration-[220ms] lg:hidden"
      :style="drawerScrimStyle"
      aria-hidden="true"
      @click="ui.closeRailDrawer()"
    />

    <!-- mail register: list + reader, each its own panel. On phones (< md)
         the two panes stack in one cell so opening/closing a message slides
         smoothly on translate3d while keeping the list's scroll intact. -->
    <template v-if="ui.activeView === 'mail'">
      <MessageListPane
        class="letterfold-panel phone-list-pane flex min-h-0 flex-col overflow-hidden"
        :class="ui.phoneView === 'reader' ? 'is-under-reader' : ''"
        :aria-hidden="ui.isPhone && ui.phoneView === 'reader' ? 'true' : undefined"
        :inert="ui.isPhone && ui.phoneView === 'reader'"
      />

      <ReaderPane
        class="letterfold-panel phone-reader-pane flex min-h-0 flex-col overflow-hidden"
        :class="ui.phoneView === 'reader' ? 'is-reader-open' : 'is-reader-closed'"
        :aria-hidden="ui.isPhone && ui.phoneView !== 'reader' ? 'true' : undefined"
        :inert="ui.isPhone && ui.phoneView !== 'reader'"
      />
    </template>

    <!-- contacts register: search + cards (spans list + reader columns on md+) -->
    <ContactsView v-else-if="ui.activeView === 'contacts'" class="letterfold-panel arrive-step min-h-0 flex-col overflow-hidden md:col-span-2" />

    <!-- the week on one page -->
    <AgendaView v-else-if="ui.activeView === 'agenda'" class="letterfold-panel arrive-step min-h-0 flex-col overflow-hidden md:col-span-2" />

    <!-- preferences (routed: /settings) -->
    <SettingsView v-else class="letterfold-panel arrive-step min-h-0 flex-col overflow-hidden md:col-span-2" />
  </div>

  <!-- review #27/#28: the phone nav is on every view (views only — the
       hamburger owns folders, search stays in the top bar) and steps
       aside while the rail drawer is open, so the scrim covers the whole
       screen and nothing under the drawer stays tappable -->
  <PhoneNav v-if="!ui.railDrawerOpen" />

  <!-- the phone + tablet compose FAB (2026-12-10, R0-01/R0-03): floating
       bottom-right below lg (above PhoneNav on phones, tucked into the
       corner on tablets), mail view only — hidden while reading on phones,
       in select mode, while the rail drawer is open, or when the composer
       is already open -->
  <button
    v-if="compose.entryVisible && !compose.open && ui.activeView === 'mail' && !(ui.isPhone && ui.phoneView === 'reader') && !ui.railDrawerOpen && !mail.selectMode"
    type="button"
    class="btn btn-primary btn-circle fixed bottom-[calc(env(safe-area-inset-bottom)+4.5rem)] right-[max(1rem,env(safe-area-inset-right))] z-20 h-14 w-14 shadow-[0_8px_24px_var(--sheet-shadow)] transition-transform duration-100 active:scale-[0.94] md:bottom-[calc(env(safe-area-inset-bottom)+1.5rem)] md:right-[max(1.5rem,env(safe-area-inset-right))] lg:hidden"
    aria-label="Compose — new message"
    title="New message — saves as a draft (C)"
    @click="compose.openNew()"
  >
    <IconGlyph name="compose" :size="22" />
  </button>

  <!-- write-action confirmations (W1 organize) -->
  <ToastOutlet />

  <!-- the drafts composer (W2, Stage 3) -->
  <ComposerSheet />

  <!-- the command palette (WP 2.21, Ctrl/Cmd+K) -->
  <CommandPalette />

  <!-- the keyboard map (? key, Stage 2) -->
  <ShortcutsHelp />
</template>
