<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { vDismiss } from "../composables/dismiss";
import LogoMark from "./ui/LogoMark.vue";
import PushControl from "./PushControl.vue";
import SaveSearchControl from "./SaveSearchControl.vue";
import SearchOperatorHelp from "./SearchOperatorHelp.vue";
import ThemeMenu from "./ThemeMenu.vue";
import MoveMenu from "./MoveMenu.vue";
import TagPicker from "./TagPicker.vue";
import { clockTime, groupCount, listDate, senderName } from "../composables/format";
import { getBackend } from "../api";
import { connectionStatusLine, shortAge, startHealthPolling, useConnectionHealth } from "../composables/connectionHealth";
import { loadRecentDigest, trackLastVisit } from "../stores/boot";
import { useMailStore } from "../stores/mail";
import { useSearchesStore } from "../stores/searches";
import { useConnectionStore } from "../stores/connection";
import { useAccountsStore } from "../stores/accounts";
import { useComposeStore } from "../stores/compose";
import { useSettingsStore } from "../stores/settings";
import { useToastStore } from "../stores/toast";
import { useUiStore } from "../stores/ui";
import type { MessageSummary } from "../api/types";

const ui = useUiStore();
const mail = useMailStore();
const searches = useSearchesStore();
const connection = useConnectionStore();
const accounts = useAccountsStore();
const compose = useComposeStore();
const settings = useSettingsStore();
const toast = useToastStore();

/** P4 item 15 (B8): on phones inside the reader, the whole header
 *  collapses to a slim app bar: Back · truncated subject · ⋯ overflow.
 *  The PhoneNav bar owns prev/next; the reader's own ⋯ menu keeps the
 *  actions. Server chrome (logo/status/unread/theme/gear/search) hides. */
const phoneReaderChrome = computed(
  () => ui.isPhone && ui.phoneView === "reader" && ui.activeView === "mail",
);

/** P4 item 15: Back mirrors PhoneNav's history-aware walk. Deep-linked
 *  entries without `viaMessage` return cleanly to the list URL so reopening
 *  the same message pushes a fresh history entry. */
function readerBack() {
  const state = window.history.state as { viaMessage?: boolean } | null;
  if (state?.viaMessage) {
    window.history.back();
  } else {
    ui.backToList();
    mail.clearSelection();
    ui.syncRoute("replace", { messageId: undefined, viaMessage: undefined });
  }
}

/** The app bar's compact position ("2 / 33"). */
const positionLabel = computed(() =>
  mail.selectedIndex >= 0 ? `${mail.selectedIndex + 1} / ${groupCount(mail.messages.length)}` : "",
);

/* ---- part 3 phone app bar: the reader's write actions, mirrored here
 * because the app bar (back + archive/delete/more) is this component's
 * chrome on phones. Same gates as ReaderPane's toolbar: actionsVisible
 * for organize, canDelete + not-discarded for delete. The desktop kebab
 * in ReaderPane keeps Export/Source/Print; this menu mirrors Export and
 * Print (Message source stays a desktop surface — its overlay is the
 * reader's). ---- */
const phoneCurrentRef = computed(() => {
  const detail = mail.selectedDetail;
  if (!detail) return [];
  return [{ id: detail.id, folderPath: mail.selectedSummary?.folderPath || detail.folderPath }];
});
const phoneCurrentRow = computed(() => {
  const id = mail.selectedDetail?.id;
  if (!id) return null;
  return mail.messages.find((m) => m.id === id) ?? mail.threadSummaries.find((m) => m.id === id) ?? null;
});
const phoneIsRead = computed(() => phoneCurrentRow.value?.read ?? false);
const phoneIsFlagged = computed(() => phoneCurrentRow.value?.flagged ?? false);
function phoneToggleRead() {
  void mail.setRead(phoneCurrentRef.value, !phoneIsRead.value);
}
function phoneToggleFlag() {
  void mail.setFlagged(phoneCurrentRef.value, !phoneIsFlagged.value);
}
const phoneCanExport = computed(() => typeof getBackend().getMessageSource === "function");
const phoneMoreMenu = ref<HTMLDetailsElement | null>(null);
function phoneFromMore(action: () => void) {
  phoneMoreMenu.value?.removeAttribute("open");
  action();
}
function phonePrint() {
  window.print();
}
async function phoneExportEml() {
  const detail = mail.selectedDetail;
  if (!detail || !phoneCanExport.value) return;
  try {
    const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
    const { bytes } = await getBackend().getMessageSource!(detail.id, folderPath);
    const name = `${detail.subject.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "message"}${detail.date ? ` — ${detail.date.slice(0, 10)}` : ""}.eml`;
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    const url = URL.createObjectURL(new Blob([buffer], { type: "message/rfc822" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    toast.ok(`Exported as ${name}`);
  } catch (cause) {
    toast.err(cause instanceof Error ? cause.message : "The export failed.");
  }
}

/* The shared health probe (composables/connectionHealth.ts): the status
 * chip here and anything else read the same module-level answer. The
 * probe's first fire lives in SidebarPane's mount (the rail is the boot
 * surface); a click on the chip re-runs it. */
const { health, checking: healthChecking, lastOkAt, checkHealth } = useConnectionHealth();

/** The compact status line — exact copy parity with the old rail footer
 *  (session-expired and stale-read states included). */
const statusLine = computed(() => connectionStatusLine(connection, health.value));

/** The pill is permanent on desktop since 2026-12-14 (owner request): green
 *  + "Connected · 2m ago" while healthy, so a quiet header never has to be
 *  read as "all is well" by inference. Before the first probe lands
 *  (health null, nothing in flight) it stays hidden rather than flashing a
 *  false "Not connected". The ConnectionBanner still owns the named
 *  failure states below the header. */
const showStatusChip = computed(
  () => healthChecking.value || health.value !== null,
);

/** The age ticks on its own clock so "2m ago" moves without a probe. */
const ageNow = ref(Date.now());
let ageTimer: ReturnType<typeof setInterval> | null = null;
let stopHealthPolling: (() => void) | null = null;
onMounted(() => {
  ageTimer = setInterval(() => (ageNow.value = Date.now()), 15_000);
  stopHealthPolling = startHealthPolling();
});
onBeforeUnmount(() => {
  if (ageTimer) clearInterval(ageTimer);
  stopHealthPolling?.();
});

/** The pill's visible text: the healthy line carries the probe's age; every
 *  other state keeps its own copy. */
const pillText = computed(() => {
  if (healthChecking.value) return "Checking…";
  if (statusLine.value.ok && lastOkAt.value !== null) {
    return `Connected · ${shortAge(lastOkAt.value, ageNow.value)}`;
  }
  return statusLine.value.label;
});

/* ---- WP 2.14: the search suggestions (combobox behavior on the single
 *  every-breakpoint search field). Order: saved searches, recents, then
 *  contact completions for from:/to:/cc: prefixes (RecipientField's
 *  debounced, seq-guarded pattern). ---- */

interface Suggestion {
  kind: "saved" | "recent" | "contact";
  label: string;
  detail: string;
  insert: string;
}

const suggestOpen = ref(false);
const suggestIndex = ref(-1);
const suggestContacts = ref<Suggestion[]>([]);
/** Whether the (single, every-breakpoint) search field owns the panel. */
const searchActive = ref(false);

const suggestions = computed<Suggestion[]>(() => {
  const query = mail.searchText.trim();
  const needle = query.toLowerCase();
  const out: Suggestion[] = [];
  if (!query) {
    for (const recent of searches.recentQueries.slice(0, 4)) {
      out.push({ kind: "recent", label: recent, detail: "recent", insert: recent });
    }
    for (const entry of searches.sorted.slice(0, 4)) {
      if (out.length >= 6) break;
      if (!out.some((s) => s.insert === entry.query)) {
        out.push({ kind: "saved", label: searches.displayName(entry), detail: "saved search", insert: entry.query });
      }
    }
    return out;
  }
  for (const entry of searches.sorted) {
    if (out.length >= 8) break;
    const name = searches.displayName(entry).toLowerCase();
    if (name.includes(needle) || entry.query.toLowerCase().includes(needle)) {
      out.push({ kind: "saved", label: searches.displayName(entry), detail: "saved search", insert: entry.query });
    }
  }
  for (const recent of searches.recentQueries) {
    if (out.length >= 8) break;
    const recentLower = recent.trim().toLowerCase();
    if (
      recentLower !== needle &&
      recentLower.includes(needle) &&
      !out.some((s) => s.insert === recent)
    ) {
      out.push({ kind: "recent", label: recent, detail: "recent", insert: recent });
    }
  }
  for (const contact of suggestContacts.value) {
    if (out.length >= 8) break;
    if (!out.some((s) => s.insert === contact.insert)) out.push(contact);
  }
  return out;
});

/* contact completions — only while the user is typing in a field; external
 * text changes (context menu, saved search run) never fetch */
const OPERATOR_PREFIX = /^(from|to|cc):(.*)$/i;
let suggestTimer: ReturnType<typeof setTimeout> | null = null;
let suggestSeq = 0;

watch(
  () => mail.searchText,
  (text) => {
    if (!searchActive.value) {
      suggestOpen.value = false;
      suggestContacts.value = [];
      return;
    }
    const match = text.match(OPERATOR_PREFIX);
    if (!match || match[2]!.trim().length < 2) {
      suggestContacts.value = [];
      return;
    }
    const operator = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    if (suggestTimer) clearTimeout(suggestTimer);
    const seq = ++suggestSeq;
    suggestTimer = setTimeout(async () => {
      try {
        const result = await getBackend().searchContacts(rest, 0);
        if (seq !== suggestSeq || !searchActive.value) return;
        suggestContacts.value = result.contacts.slice(0, 5).map((c) => ({
          kind: "contact" as const,
          label: c.displayName,
          detail: c.email,
          insert: `${operator}:"${c.email}"`,
        }));
        suggestOpen.value = true;
      } catch {
        if (seq === suggestSeq) suggestContacts.value = [];
      }
    }, 300);
  },
);

function onSearchInput(event: Event) {
  searchActive.value = true;
  const input = event.target as HTMLInputElement;
  mail.setSearchText(input.value);
  suggestOpen.value = (input.value ?? "").trim().length > 0;
  suggestIndex.value = -1;
  syncSearchScroll();
}

const searchBackdrop = ref<HTMLElement | null>(null);
const SEARCH_OP_RE =
  /((?:^|\s)-?(?:from|to|cc|bcc|subject|participant|has|is|in|tag|before|after):)/gi;

const searchTokens = computed<Array<{ text: string; op: boolean }>>(() => {
  const text = mail.searchText;
  if (!text) return [];
  const tokens: Array<{ text: string; op: boolean }> = [];
  let last = 0;
  for (const match of text.matchAll(SEARCH_OP_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const leadWs = raw.match(/^\s+/)?.[0] ?? "";
    const opStart = start + leadWs.length;
    if (opStart > last) {
      tokens.push({ text: text.slice(last, opStart), op: false });
    }
    tokens.push({ text: text.slice(opStart, start + raw.length), op: true });
    last = start + raw.length;
  }
  if (last < text.length) {
    tokens.push({ text: text.slice(last), op: false });
  }
  return tokens;
});

function syncSearchScroll() {
  if (searchBackdrop.value && searchInput.value) {
    searchBackdrop.value.scrollLeft = searchInput.value.scrollLeft;
  }
}

function onFocusSearchField() {
  searchActive.value = true;
  if (mail.searchText.trim() || searches.recentQueries.length > 0 || searches.sorted.length > 0) {
    suggestOpen.value = true;
    suggestIndex.value = -1;
  }
}

function onBlurSearchField() {
  // Picks use @mousedown.prevent, so a click lands before the blur closes.
  searchActive.value = false;
  closeSuggest();
}

/** WP 2.14: any pointerdown outside the search field closes the panel —
 *  it unmounts BEFORE the click lands, so it never eats a click meant for
 *  the register underneath (the panel overlays the list's first rows). */
function onDocumentPointerdown(event: PointerEvent) {
  if (!searchActive.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('[aria-label="Search mail"], [data-testid="search-suggest"]')) return;
  searchActive.value = false;
  closeSuggest();
}

onMounted(() => {
  trackLastVisit();
  document.addEventListener("pointerdown", onDocumentPointerdown, true);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentPointerdown, true);
  if (suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = null;
  }
});

function closeSuggest() {
  suggestOpen.value = false;
  suggestIndex.value = -1;
  suggestContacts.value = [];
  if (suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = null;
  }
  suggestSeq += 1;
}

function pickSuggestion(suggestion: Suggestion) {
  searchActive.value = false;
  closeSuggest();
  mail.setSearchText(suggestion.insert);
}

/** Combobox keys — Arrow/Enter walk and pick, Escape closes the panel
 *  first and only then clears the search. */
function onSearchKeydown(event: KeyboardEvent) {
  if (suggestOpen.value && suggestions.value.length > 0) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      suggestIndex.value = Math.min(suggestIndex.value + 1, suggestions.value.length - 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      suggestIndex.value = Math.max(suggestIndex.value - 1, 0);
      return;
    }
    if (event.key === "Enter" && suggestIndex.value >= 0) {
      event.preventDefault();
      pickSuggestion(suggestions.value[suggestIndex.value]!);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      searchActive.value = false;
      closeSuggest();
      return;
    }
  }
  // Enter COMMITS the search (R0-04): close the suggest panel and drop
  // active suggestion ownership so the committed query (or any delayed
  // contact completion / searchText update) cannot reopen it over the
  // register header.
  if (event.key === "Enter") {
    event.preventDefault();
    searchActive.value = false;
    closeSuggest();
    return;
  }
  if (event.key === "Escape") {
    searchActive.value = false;
    closeSuggest();
    clearSearch();
  }
}

/* ---- WP 1.9: the "new since last visit" digest (marginalia popover) ---- */

const digest = ref<{ rows: MessageSummary[]; lastVisit: string | null; capped: boolean }>({
  rows: [],
  lastVisit: null,
  capped: false,
});
/** The digest panel element — v-dismiss owns dismissal (outside pointer,
 *  Escape with focus return, view/scope changes); the summary toggles it
 *  natively. The auto-open below just marks it open. */
const digestMenu = ref<HTMLDetailsElement | null>(null);

const digestHeading = computed(() => {
  const d = digest.value;
  if (!d.lastVisit || d.rows.length === 0) return "";
  const count = `${d.rows.length} new since ${d.capped ? "your last visit (newest 30 days)" : listDate(d.lastVisit)}`;
  return count;
});

onMounted(() => {
  trackLastVisit();
  void loadRecentDigest().then(async (d) => {
    digest.value = d;
    if (d.rows.length > 0) {
      await nextTick();
      // WP 1.9: the marginalia popover announces itself open; from here the
      // summary toggles natively and v-dismiss owns every other close path.
      if (digestMenu.value) digestMenu.value.open = true;
    }
  });
});

function openDigestRow(row: MessageSummary) {
  if (digestMenu.value) digestMenu.value.open = false;
  void mail.select(row.id, row);
}

const searchInput = ref<HTMLInputElement | null>(null);

/** P3 item 11: platform-aware modifier badge — ⌘K on Apple platforms,
 *  Ctrl K elsewhere (feature-detected once at setup). */
const isApplePlatform = (() => {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (nav.userAgentData?.platform ?? nav.platform ?? "").toLowerCase();
  return /mac|iphone|ipad|ipod/.test(platform);
})();
const paletteBadge = isApplePlatform ? "⌘K" : "Ctrl K";

/* 2026-12-10: the global unread pill is retired — the rail's All-mail /
 * account / folder rows carry the counts (live-reconciled there). The
 * late-arrival stamp below stays: it is a transient, never a tally. */

/** The arrival flip: the last SSE arrival shows as a stamped correction for a while. */
const lateEntryVisible = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => mail.lastMailEventAt,
  (at) => {
    if (!at) return;
    lateEntryVisible.value = true;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      lateEntryVisible.value = false;
    }, 12_000);
  },
);

const lateDelta = computed(() => {
  const event = mail.lastMailEvent;
  if (!event) return 0;
  return Math.max(0, event.unread - event.previous);
});

function clearSearch() {
  mail.setSearchText("");
  searchInput.value?.focus();
}

/** Review #15: the phone overflow's body-search row — toggles the mode and
 *  closes the little menu (the trigger element closes its own dropdown). */
function toggleBodySearchFromMenu(event: Event) {
  mail.toggleBodySearch();
  (event.currentTarget as HTMLElement).closest("details")?.removeAttribute("open");
}
</script>

<template>
  <header class="relative z-40 pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]" role="banner">
    <!-- P4 item 15 (B8): the slim reader app bar (phone reader only) —
         Back · truncated subject · the existing reader ⋯ overflow lives in
         the sheet, so this bar stays a pure navigation chrome. -->
    <!-- part 3: ONE phone app bar — back · prev/next · position ·
         archive · delete · more. No subject here (the reader prints it
         once); no separate Back/Prev/Next bar below (PhoneNav steps
         aside while reading; the reader's labelled bottom bar owns
         Reply/Reply all/Forward). -->
    <nav v-if="phoneReaderChrome" class="flex h-12 items-center gap-0.5 px-[var(--inset)]" aria-label="Reader">
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-circle flex-none touch-target"
        aria-label="Back to the list"
        title="Back"
        @click="readerBack"
      >
        <IconGlyph name="arrow-left" :size="18" />
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-circle flex-none touch-target disabled:opacity-40"
        :disabled="!mail.prevId"
        aria-label="Previous message"
        title="Previous message"
        @click="mail.selectPrev()"
      >
        <IconGlyph name="chevron-left" :size="17" />
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm btn-circle flex-none touch-target disabled:opacity-40"
        :disabled="!mail.nextId"
        aria-label="Next message"
        title="Next message"
        @click="mail.selectNext()"
      >
        <IconGlyph name="chevron-right" :size="17" />
      </button>
      <span v-if="positionLabel" class="agate min-w-0 flex-1 text-center tabular" aria-hidden="true">{{ positionLabel }}</span>
      <span v-else class="flex-1" aria-hidden="true" />
      <template v-if="mail.actionsVisible && mail.selectedDetail">
        <button
          type="button"
          class="btn btn-ghost btn-sm btn-circle flex-none touch-target text-base-content/80 disabled:opacity-40"
          aria-label="Archive this message"
          title="Archive — moves to this account's Archive folder"
          data-testid="phone-archive-button"
          :disabled="mail.writeBusy"
          @click="mail.archiveItems(phoneCurrentRef)"
        >
          <IconGlyph name="archive" :size="17" />
        </button>
        <button
          v-if="mail.canDelete && !accounts.scopeIsDiscarded"
          type="button"
          class="btn btn-ghost btn-sm btn-circle flex-none touch-target text-base-content/80 hover:text-error disabled:opacity-40"
          aria-label="Delete this message (moves to Trash)"
          title="Delete — moves to Trash"
          :disabled="mail.writeBusy"
          @click="mail.deleteItems(phoneCurrentRef)"
        >
          <IconGlyph name="trash" :size="17" />
        </button>
      </template>
      <details v-if="mail.selectedDetail" ref="phoneMoreMenu" v-dismiss class="dropdown dropdown-end flex-none">
        <summary
          class="btn btn-ghost btn-sm btn-circle touch-target text-base-content/80"
          aria-label="More actions"
          title="More actions"
        >
          <IconGlyph name="dots" :size="17" />
        </summary>
        <div class="dropdown-content z-40 mt-1 w-60 rounded-[var(--radius-box)] border border-base-300 bg-base-100 p-1.5 shadow-[0_8px_28px_var(--sheet-shadow)]" role="menu" aria-label="More message actions">
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60 disabled:opacity-40"
            role="menuitem"
            :disabled="!mail.prevId"
            @click.prevent="phoneFromMore(() => mail.selectPrev())"
          >
            <IconGlyph name="chevron-left" :size="14" />
            Previous message
          </button>
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60 disabled:opacity-40"
            role="menuitem"
            :disabled="!mail.nextId"
            @click.prevent="phoneFromMore(() => mail.selectNext())"
          >
            <IconGlyph name="chevron-right" :size="14" />
            Next message
          </button>
          <template v-if="mail.actionsVisible">
            <button
              type="button"
              class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
              role="menuitem"
              @click.prevent="phoneFromMore(phoneToggleRead)"
            >
              <IconGlyph :name="phoneIsRead ? 'mail' : 'mail-open'" :size="14" />
              {{ phoneIsRead ? "Mark unread" : "Mark read" }}
            </button>
            <button
              type="button"
              class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
              role="menuitem"
              @click.prevent="phoneFromMore(phoneToggleFlag)"
            >
              <IconGlyph name="flag" :size="14" />
              {{ phoneIsFlagged ? "Remove flag" : "Flag" }}
            </button>
            <div class="flex items-center px-1 py-0.5">
              <MoveMenu :items="phoneCurrentRef" label="Move" align="end" />
            </div>
            <div class="flex items-center px-1 py-0.5">
              <TagPicker :items="phoneCurrentRef" :disabled="mail.writeBusy" />
            </div>
          </template>
          <button
            v-if="phoneCanExport"
            type="button"
            class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
            role="menuitem"
            @click.prevent="phoneFromMore(phoneExportEml)"
          >
            <IconGlyph name="download" :size="14" />
            Export as .eml
          </button>
          <button
            type="button"
            class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
            role="menuitem"
            @click.prevent="phoneFromMore(phonePrint)"
          >
            <IconGlyph name="print" :size="14" />
            Print
          </button>
        </div>
      </details>
    </nav>
    <nav v-else class="flex h-14 items-center gap-2 px-[var(--inset)] md:h-16 md:gap-3">
      <!-- the rail drawer toggle (the rail owns folders below lg) -->
      <button
        class="btn btn-ghost btn-sm btn-circle touch-target flex-none lg:hidden"
        :aria-label="ui.railDrawerOpen ? 'Close folders' : 'Open folders'"
        :title="ui.railDrawerOpen ? 'Close folders' : 'Open folders'"
        @click="ui.toggleRailDrawer()"
      >
        <IconGlyph :name="ui.railDrawerOpen ? 'close' : 'menu'" :size="18" class="text-base-content/70" />
      </button>

      <!-- the wordmark block occupies the rail's width at lg+ (--rail-width),
           so the header and the shell's left column share one vertical
           rule. Hidden on phones: the row there is menu + search pill. -->
      <div class="hidden flex-none items-center gap-2 md:flex lg:w-[var(--rail-width)]">
        <button
          type="button"
          class="btn btn-ghost btn-sm btn-circle hidden flex-none text-base-content/70 lg:inline-flex"
          :aria-label="settings.railCollapsed ? 'Show sidebar' : 'Hide sidebar'"
          :title="settings.railCollapsed ? 'Show sidebar' : 'Hide sidebar'"
          :aria-pressed="settings.railCollapsed"
          @click="settings.toggleRailCollapsed()"
        >
          <IconGlyph name="menu" :size="16" />
        </button>
        <div class="flex items-center gap-2.5" aria-hidden="true">
          <LogoMark :size="26" />
          <span class="text-[16px] font-bold leading-none tracking-tight">Letterfold</span>
        </div>
        <button
          v-if="settings.railCollapsed && compose.entryVisible"
          type="button"
          class="btn btn-primary btn-sm ml-auto hidden h-8 gap-1.5 px-3 lg:inline-flex"
          title="Compose (C)"
          aria-label="Compose — new message"
          @click="compose.openNew()"
        >
          <IconGlyph name="compose" :size="14" />
          <span>Compose</span>
        </button>
      </div>

      <!-- Compose carries no header button any more (2026-12-10): the
           rail's solid primary owns it at lg+, the drawer at md–lg, and
           the phone FAB (App.vue) below md. -->

      <!-- search: ONE pill at every breakpoint — menu + pill + gear on a
           phone, wordmark + pill + theme/gear on desktop. Operators pass
           through to the sidecar; `/` focuses, ⌘K is the palette's badge.
           `relative` anchors the suggestion panel to THIS wrapper (review
           fix, Greptile P2: without it `inset-x-0 top-full` stretched the
           panel across the whole header). The pill is a div, not a label:
           the trailing controls are real buttons/popovers, and a label
           would forward their clicks into the input. -->
      <div class="relative min-w-0 max-w-[720px] flex-1">
        <div
          class="input search-pill relative h-11 w-full min-w-0 items-center gap-1 rounded-full border-transparent bg-base-300/45 pr-1.5 shadow-none transition-colors"
        >
          <IconGlyph
            name="search"
            :size="16"
            class="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-base-content/55"
          />
          <div class="relative flex h-full min-w-0 flex-1 items-center overflow-hidden">
            <div
              v-if="mail.searchText"
              ref="searchBackdrop"
              aria-hidden="true"
              class="search-backdrop pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-pre pl-8 pr-1 text-[14px]"
            >
              <template v-for="(tok, idx) in searchTokens" :key="idx">
                <span
                  v-if="tok.op"
                  class="rounded-[3px] bg-primary/15 text-primary shadow-[0_0_0_1px_color-mix(in_oklab,var(--color-primary)_22%,transparent)]"
                >{{ tok.text }}</span>
                <span v-else class="text-base-content">{{ tok.text }}</span>
              </template>
            </div>
            <input
              id="letterfold-search"
              ref="searchInput"
              type="search"
              spellcheck="false"
              autocomplete="off"
              class="search-input relative z-[1] h-full w-full min-w-0 bg-transparent pl-8 pr-1 text-[14px] caret-base-content placeholder:text-base-content/65"
              :class="mail.searchText ? 'text-transparent selection:bg-primary/20' : 'text-base-content'"
              placeholder="Search mail"
              aria-label="Search mail"
              role="combobox"
              aria-autocomplete="list"
              :aria-expanded="searchActive && suggestOpen && suggestions.length > 0"
              :value="mail.searchText"
              @input="onSearchInput($event)"
              @scroll="syncSearchScroll"
              @keyup="syncSearchScroll"
              @focus="onFocusSearchField()"
              @blur="onBlurSearchField"
              @keydown="onSearchKeydown"
            />
          </div>
          <!-- the trailing cluster, INSIDE the field: keep-search (only
               with a query), operator help (md+), the phone body-search
               overflow (only with a query), clear — or the palette
               badge when the field is idle -->
          <span v-if="mail.searchText.trim()" class="flex flex-none items-center">
            <SaveSearchControl />
          </span>
          <span class="hidden flex-none items-center md:flex">
            <SearchOperatorHelp />
          </span>
          <details v-if="mail.searchText" v-dismiss class="dropdown dropdown-end flex-none md:hidden">
            <summary
              class="btn btn-ghost btn-sm btn-circle m-0.5 list-none [&::-webkit-details-marker]:hidden"
              aria-label="More search options"
              title="More search options"
            >
              <IconGlyph name="menu" :size="14" />
            </summary>
            <div class="dropdown-content z-30 mt-1 w-56 rounded-box border border-base-300 bg-base-100 p-1.5 shadow-[0_8px_28px_var(--sheet-shadow)]" role="menu" aria-label="Search options">
              <button
                type="button"
                class="flex w-full items-center gap-2 rounded-field px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
                :class="mail.bodySearch ? 'bg-primary/10 font-medium' : 'text-base-content/70'"
                role="menuitemcheckbox"
                :aria-checked="mail.bodySearch"
                title="Search message bodies — via the index; slower"
                @click.prevent="toggleBodySearchFromMenu"
              >
                <IconGlyph name="search" :size="13" />
                Search message bodies
              </button>
            </div>
          </details>
          <button
            v-if="mail.searchText"
            class="btn btn-ghost btn-xs btn-circle touch-target flex-none [--hit-inset:-6px]"
            aria-label="Clear search"
            @click="clearSearch"
          >
            <IconGlyph name="close" :size="13" />
          </button>
          <span v-else class="kbd kbd-sm pointer-events-none mr-1.5 hidden flex-none font-sans text-xs lg:inline-flex">{{ paletteBadge }}</span>
        </div>
        <!-- WP 2.14: the suggestion panel (combobox listbox) -->
        <div
          v-if="searchActive && suggestOpen && suggestions.length > 0"
          class="absolute inset-x-0 top-full z-30 overflow-hidden rounded-box border border-base-300 bg-base-100 py-1 shadow-[0_8px_28px_var(--sheet-shadow)]"
          role="listbox"
          aria-label="Search suggestions"
          data-testid="search-suggest"
        >
          <button
            v-for="(suggestion, index) in suggestions"
            :key="suggestion.kind + suggestion.insert"
            type="button"
            role="option"
            :aria-selected="index === suggestIndex"
            class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
            :class="index === suggestIndex ? 'bg-base-300/60' : ''"
            @mousedown.prevent="pickSuggestion(suggestion)"
            @mousemove="suggestIndex = index"
          >
            <IconGlyph
              :name="suggestion.kind === 'contact' ? 'people' : suggestion.kind === 'saved' ? 'bookmark' : 'search'"
              :size="12"
              class="flex-none text-base-content/55"
            />
            <span class="min-w-0 flex-1 truncate">{{ suggestion.label }}</span>
            <span class="agate max-w-[40ch] flex-none truncate text-base-content/65">{{ suggestion.detail }}</span>
          </button>
        </div>
      </div>

      <!-- right cluster (md+ only — on phones PhoneNav owns Settings, so the
           phone header stays cleanly menu + search pill): theme + settings are
           the permanent residents; everything else here is conditional (the
           digest only when new mail arrived since the last visit, the
           late-arrival stamp for 12 s). The body-search toggle lives as a
           labelled chip in the list head while a query is active (P3 item 12);
           on phones its overflow rides inside the search pill instead. -->
      <div class="ml-auto hidden min-w-0 flex-none items-center gap-1.5 md:flex md:gap-2">
        <!-- item C: the connection status pill — permanent on desktop since
             2026-12-14 (it was conditional 2026-12-10…14): green with the
             probe's age while healthy, red with the named state otherwise.
             The age rides a silent 60 s background probe. Desktop only; on
             phones the ConnectionBanner below the header names the
             failure states. -->
        <span
          v-if="showStatusChip"
          class="hidden min-w-0 flex-none items-center gap-1.5 rounded-full border border-base-300 bg-base-100 px-2 py-1 md:flex"
          :title="statusLine.ok && lastOkAt !== null ? `Connected to Thunderbird — last verified ${shortAge(lastOkAt, ageNow)}` : statusLine.label"
          data-testid="status-chip"
          role="status"
        >
          <span
            class="status flex-none"
            :class="healthChecking ? 'status-neutral' : statusLine.ok ? 'status-success' : 'status-error'"
            aria-hidden="true"
          />
          <span class="agate hidden max-w-[22ch] truncate lg:inline">{{ pillText }}</span>
          <span class="sr-only">{{ pillText }}</span>
          <button
            type="button"
            class="btn btn-ghost btn-xs btn-circle flex-none touch-target [--hit-inset:-6px]"
            :aria-label="healthChecking ? 'Checking backend' : 'Check backend status'"
            :title="healthChecking ? 'Checking…' : 'Check status'"
            @click="checkHealth()"
          >
            <IconGlyph name="refresh" :size="12" :class="healthChecking ? 'animate-spin' : ''" />
          </button>
        </span>
        <!-- P3 item 11 (B3/A13): the posture badge retired — the
             capability story lives in Settings → Diagnostics only. -->
        <!-- WP 1.9: the "new since last visit" slip (md+ only — the phone
             header row is menu + search + gear, nothing else) -->
        <details v-if="digest.rows.length > 0" ref="digestMenu" v-dismiss class="dropdown dropdown-end hidden md:block">
          <summary
            class="badge badge-soft badge-primary agate cursor-pointer list-none gap-1 !font-semibold"
            :aria-label="`${digest.rows.length} messages arrived since your last visit`"
          >
            <IconGlyph name="bell" :size="12" />
            {{ digest.rows.length }} new
          </summary>
          <div class="dropdown-content z-40 mt-2 w-80 rounded-box border border-base-300 bg-base-100 p-1.5 shadow-[0_8px_28px_var(--sheet-shadow)]" role="menu" aria-label="New since last visit">
            <p class="agate px-2 pb-1 pt-0.5 font-semibold">{{ digestHeading }}</p>
            <button
              v-for="row in digest.rows.slice(0, 8)"
              :key="row.id"
              type="button"
              class="flex w-full items-center gap-2 rounded-field px-2 py-1.5 text-left hover:bg-base-300/60"
              @click.prevent="openDigestRow(row)"
            >
              <span v-if="!row.read" class="unread-dot flex-none" aria-hidden="true" />
              <span class="min-w-0 flex-1">
                <span class="block truncate text-[12.5px]">{{ row.subject }}</span>
                <span class="agate block truncate">{{ senderName(row.author) }} · {{ clockTime(row.date) }}</span>
              </span>
            </button>
            <p v-if="digest.rows.length > 8" class="agate px-2 pb-1 pt-1 text-base-content/65">
              and {{ digest.rows.length - 8 }} more — newest first in the list.
            </p>
          </div>
        </details>
        <span
          v-if="lateEntryVisible && lateDelta > 0"
          :key="mail.lastMailEventAt"
          class="badge badge-soft badge-primary agate flip-step hidden gap-1 !font-semibold md:inline-flex"
          aria-live="polite"
        >
          <IconGlyph name="mail" :size="12" />
          +{{ lateDelta }} · {{ clockTime(mail.lastMailEvent!.ts) }}
        </span>
        <PushControl class="hidden md:inline-flex" />
        <!-- P3 item 11: the theme button is desktop-only chrome —
             phones reach Theme in Settings (and the palette). -->
        <ThemeMenu class="hidden md:block" />
        <!-- the gear: desktop & tablet (md+); on phones PhoneNav owns Settings (R0-09). -->
        <button
          type="button"
          class="btn btn-ghost btn-sm btn-square touch-target hidden h-9 w-9 flex-none rounded-full [--hit-inset:-4px] md:inline-flex"
          :class="ui.activeView === 'settings' ? 'bg-primary/10 text-primary' : 'text-base-content/70'"
          :aria-current="ui.activeView === 'settings' ? 'page' : undefined"
          aria-label="Settings"
          title="Settings"
          @click="ui.openView('settings')"
        >
          <IconGlyph name="gear" :size="16" />
        </button>
      </div>
    </nav>
  </header>
</template>
