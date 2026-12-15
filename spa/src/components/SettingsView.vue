<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import AccountIcon from "./AccountIcon.vue";
import IconGlyph from "./IconGlyph.vue";
import ThemePicker from "./ThemePicker.vue";
import { getBackend } from "../api";
import type { CacheSnapshotInfo, FilterRule } from "../api";
import type { Account } from "../api/types";
import { PICKABLE_PROVIDERS, PROVIDER_GLYPH, PROVIDER_NAMES, type ProviderId } from "../composables/providerIcon";
import { useConnectionHealth } from "../composables/connectionHealth";
import { useAccountsStore } from "../stores/accounts";
import { useCapabilitiesStore } from "../stores/capabilities";
import { useComposeStore } from "../stores/compose";
import { useMailStore } from "../stores/mail";
import { useToastStore } from "../stores/toast";
import { useSettingsStore, type AccountLabelMode, type AfterMoveSelect, type Density, type ReaderTextScale, type SearchScope, type SwipeAction } from "../stores/settings";
import { isSessionExpiredError, useConnectionStore } from "../stores/connection";
import { useUiStore } from "../stores/ui";

/**
 * Settings (Round 2): Appearance (theme, account labels, density) and
 * About & status (app version, sidecar/commonpost health, poll cadence,
 * the read-only notice). Preferences persist via the settings store.
 * Round 3 (W1 organize) adds the Actions section. Stage 2 adds Search
 * (typed-query scope), Privacy (remote-image consent) and Accounts
 * (per-account visibility, client-side). Stage 3 (W2 drafts) adds the
 * drafts-composer switch to Actions.
 */

const settings = useSettingsStore();
const ui = useUiStore();
const mail = useMailStore();
const accounts = useAccountsStore();
const toast = useToastStore();
const compose = useComposeStore();

const appVersion = __APP_VERSION__;

/* ---- Stale-shell escape hatch (2026-12-07 stale-PWA incident) ---- */

/** True while the wipe is running (the button disables itself). */
const resettingShell = ref(false);

/**
 * The one-button repair for a wedged installed PWA: unregister this
 * origin's service workers, drop every CacheStorage entry, clear
 * localStorage/sessionStorage, then hand the user to a fresh tab where
 * the Access gate can actually show its login page (no worker is
 * registered there yet) and the current version installs cleanly.
 */
async function resetAppShell() {
  if (resettingShell.value) return;
  resettingShell.value = true;
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.allSettled(regs.map((reg) => reg.unregister()));
    }
    if ("caches" in window) {
      const names = await caches.keys();
      await Promise.allSettled(names.map((name) => caches.delete(name)));
    }
    try {
      localStorage.clear();
      sessionStorage.clear();
      toast.ok("App shell reset — the fresh tab signs in and installs current.");
    } catch {
      /* storage unavailable: the worker + caches wipe already happened */
    }
  } catch {
    toast.err("Reset failed part-way — reloading anyway.");
  }
  // Best-effort fresh tab for re-auth (user gesture, so no popup block);
  // then this tab reloads into its plain, worker-free state.
  window.open(window.location.origin, "_blank", "noopener");
  setTimeout(() => window.location.reload(), 600);
}

/* the sticky section nav (second edition): ids match the panel cards
 * below; jumpToSection scrolls the settings scroll container to them.
 * The rules entry rides its card's availability (review fix, Greptile P2
 * + CodeRabbit): when listFilters is unavailable or the read failed,
 * filterRules stays null, the card never renders — a nav entry that only
 * highlights would do nothing. */
const settingsSections = computed(() =>
  [
    { id: "settings-appearance", label: "Appearance" },
    { id: "settings-reading", label: "Reading & mail" },
    { id: "settings-notifications", label: "Notifications" },
    { id: "settings-search", label: "Search" },
    { id: "settings-privacy", label: "Privacy" },
    { id: "settings-rules", label: "Incoming rules" },
    { id: "settings-accounts", label: "Accounts" },
    { id: "settings-diagnostics", label: "Diagnostics" },
  ].filter((section) => section.id !== "settings-rules" || filterRules.value !== null),
);

const activeSection = ref<string>("settings-appearance");

function jumpToSection(id: string) {
  activeSection.value = id;
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

/* ---- WP 4.7: the answer-cache widget (feature-detected) ---- */

const canCacheInfo = typeof getBackend().getCacheSnapshot === "function";
const cacheInfo = ref<CacheSnapshotInfo | null>(null);
const cacheChecking = ref(false);

async function refreshCacheInfo() {
  cacheChecking.value = true;
  try {
    cacheInfo.value = (await getBackend().getCacheSnapshot?.()) ?? null;
  } catch (cause) {
    if (isSessionExpiredError(cause)) useConnectionStore().noteSessionExpired();
    cacheInfo.value = null;
  } finally {
    cacheChecking.value = false;
  }
}

/** Human "oldest cached answer" for the widget line (null when empty). */
const cacheOldestSeconds = computed(() => {
  const ages = cacheInfo.value?.entries.map((e) => e.ageMs) ?? [];
  return ages.length > 0 ? Math.round(Math.max(...ages) / 1000) : null;
});

/* ---- WP 4.3: the read-only incoming-rules card ---- */

const filterRules = ref<FilterRule[] | null>(null);

onMounted(() => {
  void checkHealth();
  // the plain-language "checked N s ago" line stays current
  healthAgeTimer = setInterval(tickHealthAge, 10_000);
  // WP 4.7: the cache widget refreshes once here and on demand (button).
  if (canCacheInfo) void refreshCacheInfo();
  // Feature-detected; an errored read hides the card (never a lie).
  const backend = getBackend();
  if (typeof backend.listFilters !== "function") return;
  backend
    .listFilters!()
    .then((rules) => {
      filterRules.value = rules;
    })
    .catch(() => {
      filterRules.value = null;
    });
});

onBeforeUnmount(() => {
  if (healthAgeTimer) clearInterval(healthAgeTimer);
});

/* ---- WP 6.1: the capability matrix ---- */

const capabilities = useCapabilitiesStore();

/** One lazily-probed report drives the matrix; failure renders nothing. */
void capabilities.ensureProbed();

interface ToolRow {
  name: string;
  label: string;
  /** The disabled rows Letterfold knows the addon gates off (named honestly). */
  disabledLabel?: string;
}

const TOOL_GROUPS: Array<{ label: string; rows: ToolRow[] }> = [
  {
    label: "Reads",
    rows: [
      { name: "listAccounts", label: "List accounts" },
      { name: "listFolders", label: "List folders" },
      { name: "searchMessages", label: "Search messages" },
      { name: "getMessage", label: "Read a message" },
      { name: "getMessages", label: "Batch-read messages" },
      { name: "getRecentMessages", label: "Recent messages digest" },
      { name: "getAccountAccess", label: "Account access" },
    ],
  },
  {
    label: "Organize",
    rows: [
      { name: "updateMessage", label: "Mark read / flag / move / tag" },
      { name: "createFolder", label: "Create folders & saved searches" },
      { name: "applyFilters", label: "Run mail filters" },
      { name: "listFilters", label: "List mail filters" },
    ],
  },
  {
    label: "Compose",
    rows: [
      { name: "saveDraft", label: "Save drafts" },
      { name: "replyToMessage", label: "Reply (server-side)", disabledLabel: "refused by the sidecar — replies are composed client-side" },
      { name: "forwardMessage", label: "Forward (server-side)", disabledLabel: "refused by the sidecar — forwards are composed client-side" },
      { name: "sendMail", label: "Send mail", disabledLabel: "disabled in Thunderbird's add-on settings" },
    ],
  },
  {
    // Review fix: delete/permanence tools are not calendar or contacts —
    // they get their own group (presentation stays probe-gated).
    label: "Send & permanence",
    rows: [
      { name: "deleteMessages", label: "Delete messages", disabledLabel: "disabled in Thunderbird's add-on settings" },
      { name: "emptyTrash", label: "Empty Trash", disabledLabel: "disabled in Thunderbird's add-on settings" },
      { name: "emptyJunk", label: "Empty Junk", disabledLabel: "disabled in Thunderbird's add-on settings" },
      { name: "displayMessage", label: "Open in Thunderbird's window", disabledLabel: "disabled in Thunderbird's add-on settings" },
    ],
  },
  {
    label: "Calendar & contacts",
    rows: [
      { name: "listCalendars", label: "List calendars" },
      { name: "listEvents", label: "List events" },
      { name: "listTasks", label: "List tasks" },
      { name: "listCategories", label: "List categories" },
      { name: "listAddressBooks", label: "List address books" },
      { name: "searchContacts", label: "Search contacts" },
      { name: "getContact", label: "Read a contact" },
    ],
  },
];

/* ---- Review #19: Diagnostics — engineer-facing facts live in ONE
 * collapsed section, opened onto plain language. ---- */

const healthAge = ref("");
let healthAgeTimer: ReturnType<typeof setInterval> | null = null;

/* The shared health probe (composables/connectionHealth.ts) — the header
 * chip and the rail already read it; Diagnostics joins instead of polling
 * a second time. The completion timestamp rides the SHARED result
 * (`checkedAt`, review fix, CodeRabbit): a probe the top bar ran later
 * must not pair its fresh answer with this component's stale local age. */
const {
  health,
  checking: healthChecking,
  checkedAt: healthCheckedAt,
  addonUpdate,
  dismissAddonUpdate,
  checkHealth: probeHealth,
} = useConnectionHealth();

/** Diagnostics' own stamp: run the shared probe, then refresh the age line. */
async function checkHealth() {
  await probeHealth();
  tickHealthAge();
}

function tickHealthAge() {
  if (healthCheckedAt.value === null) {
    healthAge.value = "";
    return;
  }
  const seconds = Math.max(0, Math.round((Date.now() - healthCheckedAt.value) / 1000));
  healthAge.value = seconds < 5 ? "just now" : seconds < 90 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago`;
}

const diagnosticsSummary = computed(() => {
  void healthAge.value;
  const connection = useConnectionStore();
  if (connection.sessionExpired) return "Session expired — sign in again from a new tab";
  if (healthChecking.value) return "Checking the connection…";
  if (health.value === null) return "Not checked yet";
  const ok = Boolean(health.value.commonpost?.reachable) && health.value.bridge?.status !== "down";
  return ok ? `Connection healthy — checked ${healthAge.value}` : `Connection problem — checked ${healthAge.value}`;
});

/** Plain-language feed cadence for the diagnostics block (the rail footer
 *  carries the same fact; the "live feed: 60 s poll" jargon is gone). */
const feedCadenceLine = computed(() => {
  if (mail.feedPollError) return mail.feedLine;
  if (mail.feedPollMs !== null) return `New-mail checks run every ${Math.round(mail.feedPollMs / 1000)} s.`;
  return "New-mail checks follow the sidecar's live feed.";
});

const isMock = computed(() => ui.backendKind === "mock");

const labelModes: Array<{ value: AccountLabelMode; label: string; hint: string }> = [
  {
    value: "email",
    label: "Email address",
    hint: "Distinct even where several accounts share one identity name — the default",
  },
  {
    value: "identity",
    label: "Identity name",
    hint: "The display name of each account's default identity",
  },
];

const densities: Array<{ value: Density; label: string; hint: string }> = [
  { value: "comfortable", label: "Comfortable", hint: "Full rows with preview lines" },
  { value: "compact", label: "Compact", hint: "Tighter rows, previews hidden" },
];

/* ---- P1 item 2: after-move selection + P4 item 17: swipe actions ---- */

const afterMoveModes: Array<{ value: AfterMoveSelect; label: string; hint: string }> = [
  { value: "next", label: "Next message", hint: "Walk down the list as you triage (at the end: the previous row)" },
  { value: "previous", label: "Previous message", hint: "Walk upward after acting" },
  { value: "list", label: "Back to the list", hint: "Close the reader after acting" },
];

const swipeActions: Array<{ value: SwipeAction; label: string }> = [
  { value: "archive", label: "Archive" },
  { value: "delete", label: "Delete (Trash)" },
  { value: "read", label: "Read / unread" },
  { value: "none", label: "Nothing" },
];

/* ---- Tier 2 (WP 2.23) ---- */

const proseScales: Array<{ value: ReaderTextScale; label: string; hint: string }> = [
  { value: "s", label: "Small", hint: "14.5 px" },
  { value: "m", label: "Default", hint: "15.5 px" },
  { value: "l", label: "Large", hint: "17 px" },
];

/* ---- Stage 2 ---- */

const scopeModes: Array<{ value: SearchScope; label: string; hint: string }> = [
  { value: "all", label: "All mail", hint: "Every visible account — Trash and Junk skipped. The default." },
  { value: "account", label: "Current account", hint: "Whatever the rail has selected" },
  { value: "folder", label: "Current folder", hint: "The folder the rail shows (All mail when none)" },
];

/* ---- Push notifications (on/off, test, content, quiet hours, accounts) ---- */

const pushBackend = getBackend().push;
const canRichPush = pushBackend !== undefined;
const pushState = ref<"off" | "subscribed" | "denied" | "unsupported" | "unconfigured" | "busy">(
  pushBackend ? "off" : "unsupported",
);
const pushTestBusy = ref(false);

async function refreshPushState() {
  if (!pushBackend) {
    pushState.value = "unsupported";
    return;
  }
  if (!pushBackend.isSupported()) {
    pushState.value = "unsupported";
    return;
  }
  const key = await pushBackend.getPublicKey();
  if (!key) {
    pushState.value = "unconfigured";
    return;
  }
  pushState.value = await pushBackend.currentState();
}

void refreshPushState();

async function toggleDevicePush() {
  if (!pushBackend || pushState.value === "busy") return;
  if (pushState.value === "subscribed") {
    pushState.value = "busy";
    await pushBackend.disable();
    pushState.value = "off";
    toast.ok("Push notifications turned off on this device");
    return;
  }
  if (pushState.value !== "off") return;
  pushState.value = "busy";
  const result = await pushBackend.enable();
  pushState.value = result === "subscribed" ? "subscribed" : result === "denied" ? "denied" : "off";
  if (pushState.value === "subscribed") toast.ok("Push notifications enabled");
  else if (pushState.value === "denied") toast.err("Browser blocked notifications for this site.");
  else toast.err("Could not enable push notifications.");
}

async function sendTestPush() {
  if (!pushBackend?.sendTest || pushTestBusy.value) return;
  pushTestBusy.value = true;
  try {
    const res = await pushBackend.sendTest();
    if (res.ok && (res.sent ?? 0) > 0) toast.ok("Test notification sent");
    else toast.err(res.skipped ? `Test skipped: ${res.skipped}` : "Test notification failed.");
  } finally {
    pushTestBusy.value = false;
  }
}

const pushStatusHint = computed(() => {
  if (!pushBackend) return "Unavailable in demo mode — connect to a live sidecar to enable web push.";
  switch (pushState.value) {
    case "subscribed":
      return "Enabled on this browser. New mail alerts arrive even when the tab is closed.";
    case "denied":
      return "Blocked in your browser's site settings — allow notifications there to enable.";
    case "unsupported":
      return "This browser does not support service-worker web push.";
    case "unconfigured":
      return "Web push is not configured on the sidecar (VAPID keys missing).";
    case "busy":
      return "Updating push subscription…";
    default:
      return "Off on this device. Turn on to receive browser notifications when new mail arrives.";
  }
});

const localTimeZone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
})();

const pushAccountFilterMode = computed<"all" | "selected">(() =>
  settings.pushAccountIds.length > 0 ? "selected" : "all",
);

function setPushAccountFilterMode(mode: "all" | "selected") {
  if (mode === "all") {
    settings.setPushAccountIds([]);
    return;
  }
  const visible = accounts.visibleAccounts.map((a) => a.id);
  settings.setPushAccountIds(visible.length > 0 ? visible : accounts.accounts.map((a) => a.id));
}

function togglePushAccount(accountId: string, checked: boolean) {
  const current = new Set(settings.pushAccountIds);
  if (checked) current.add(accountId);
  else current.delete(accountId);
  if (current.size === 0) {
    toast.err("Keep at least one account selected, or turn push off.");
    return;
  }
  settings.setPushAccountIds([...current]);
}

/** Hide one account client-side; guardrail refuses the last visible one. */
function toggleAccountHidden(accountId: string, event: Event) {
  // The toggle's checked state means VISIBLE — hidden is its negation.
  const hidden = !(event.target as HTMLInputElement).checked;
  const ok = settings.setAccountHidden(accountId, hidden, accounts.accounts.length);
  if (!ok) {
    // Refused: the checkbox must snap back to its true state (still visible).
    (event.target as HTMLInputElement).checked = true;
    toast.err("At least one account must stay visible.");
    return;
  }
  accounts.reconcileVisibility();
  if (mail.messages.length > 0) void mail.refresh();
}

/* ---- Per-account editors: label, hue, provider icon, mark-as-read.
 *      Everything is client-side preference — the sidecar keeps no
 *      per-account settings, and the copy says so. ---- */

/** One editor open at a time (the row's chevron toggles it). */
const openAccountId = ref<string | null>(null);

function toggleAccountEditor(accountId: string) {
  openAccountId.value = openAccountId.value === accountId ? null : accountId;
}

const accountEditorOpen = (accountId: string): boolean => openAccountId.value === accountId;

/** The typed display name (empty = the Thunderbird name). */
const overrideLabel = (account: Account): string => settings.accountOverride(account.id)?.label ?? "";

function onLabelInput(account: Account, event: Event) {
  const value = (event.target as HTMLInputElement).value;
  settings.setAccountOverride(account.id, { label: value.trim() ? value : undefined });
}

/** The pinned hue — undefined = the auto palette index. */
const overrideHue = (account: Account): number | undefined => settings.accountOverride(account.id)?.hue;

/** The chosen glyph — undefined = auto-detect from the address. */
const overrideIcon = (account: Account): ProviderId | "letter" | undefined =>
  settings.accountOverride(account.id)?.icon;

function setIcon(account: Account, provider: ProviderId | "letter") {
  settings.setAccountOverride(account.id, { icon: overrideIcon(account) === provider ? undefined : provider });
}

/** The three honest states of the mark-as-read override. */
type MarkReadState = "default" | "on" | "off";

const MARK_READ_STATES: ReadonlyArray<MarkReadState> = ["default", "on", "off"];

function markReadState(account: Account): MarkReadState {
  const value = settings.accountOverride(account.id)?.markReadOnOpen;
  return value === true ? "on" : value === false ? "off" : "default";
}

function setMarkRead(account: Account, state: MarkReadState) {
  settings.setAccountOverride(account.id, { markReadOnOpen: state === "default" ? undefined : state === "on" });
}

/** The honest posture line in About & status, per the active tier. WP 7.1:
 *  a send-enabled state when the sendMail probe passed. */
const posture = computed<"read-only" | "organize" | "organize-drafts" | "organize-hidden" | "send-enabled">(() => {
  if (compose.canSend) return "send-enabled";
  if (!mail.canOrganize) return "read-only";
  if (!settings.showActions) return "organize-hidden";
  return compose.available && settings.showComposer ? "organize-drafts" : "organize";
});

/* ---- P5 item 19 (B7): Appearance renders EXPANDED like its sibling
 *  cards (the collapsed-with-summary pattern is retired). ---- */

/** P3 item 11: the one-line capability headline (was the header badge's
 *  sr-only text; phase4 pins its new home here). */
const postureLine = computed(() => {
  if (compose.canSend) return "Session posture: send enabled — the composer can send directly; organize and drafts remain available.";
  if (mail.actionsVisible && compose.entryVisible) return "Session posture: drafts enabled — compose, reply, reply-all and forward save drafts; sending stays in Thunderbird.";
  if (mail.actionsVisible) return "Session posture: organize enabled — mark read/unread, flag, move, create folder; send and drafts stay in Thunderbird.";
  return "Session posture: read-only view — organize, drafts and send stay in Thunderbird.";
});

</script>

<template>
  <section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Settings">
    <!-- page head -->
    <div class="flex min-h-12 flex-none items-center gap-2 border-b border-base-300 px-[var(--inset)]">
      <button
        type="button"
        class="btn btn-ghost btn-sm gap-1 px-2 lg:hidden"
        aria-label="Back to mail"
        @click="ui.openView('mail')"
      >
        <IconGlyph name="arrow-left" :size="14" />
      </button>
      <h2 class="flex-none text-[18px] font-semibold tracking-[-0.01em]">Settings</h2>
      <span class="badge badge-ghost badge-sm agate ml-auto font-normal">
        v{{ appVersion }}
      </span>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-smooth">
      <div class="flex w-full gap-4 px-[var(--inset)] pb-10 pt-4 lg:gap-6">
        <!-- the sticky section nav (second edition): sections are titled
             panels, the nav answers "where can I what?" at a glance.
             P5 item 19 (B7): the nav hugs the panel's left padding (no
             extra 400 px gutter at 1440); content runs ~720px wide. -->
        <nav class="sticky top-4 hidden h-fit w-40 flex-none flex-col gap-0.5 lg:flex" aria-label="Settings sections">
          <button
            v-for="section in settingsSections"
            :key="section.id"
            type="button"
            class="rounded-full px-3 py-1.5 text-left text-[13px] transition-colors"
            :class="activeSection === section.id ? 'bg-primary/10 font-semibold text-base-content' : 'text-base-content/70 hover:bg-base-300/50'"
            @click="jumpToSection(section.id)"
          >
            {{ section.label }}
          </button>
        </nav>
        <div class="flex w-full min-w-0 max-w-[880px] flex-col">
        <!-- Appearance — flat section inside the outer Settings panel -->
        <div id="settings-appearance" class="scroll-mt-4 space-y-5 pb-6" data-testid="appearance-group">
          <h3 class="text-[15px] font-semibold">Appearance</h3>
          <div class="space-y-4">
            <!-- theme -->
            <fieldset class="space-y-2">
              <legend class="text-[12.5px] font-medium">Theme</legend>
              <ThemePicker />
            </fieldset>

            <hr class="border-base-300" />

            <!-- account labels -->
            <fieldset class="space-y-2">
              <legend class="text-[12.5px] font-medium">Account labels</legend>
              <p class="agate">How accounts are named in the rail.</p>
              <div class="space-y-1.5">
                <label
                  v-for="mode in labelModes"
                  :key="mode.value"
                  class="flex cursor-pointer items-start gap-2.5 rounded-field border px-3 py-2 transition-colors"
                  :class="
                    settings.accountLabelMode === mode.value
                      ? 'border-base-300 bg-primary/10'
                      : 'border-base-300 hover:bg-base-300/50'
                  "
                >
                  <input
                    class="radio radio-primary radio-sm mt-0.5"
                    type="radio"
                    name="letterfold-account-label-mode"
                    :value="mode.value"
                    :checked="settings.accountLabelMode === mode.value"
                    @change="settings.setAccountLabelMode(mode.value)"
                  />
                  <span class="min-w-0">
                    <span class="block text-[12.5px] font-medium">{{ mode.label }}</span>
                    <span class="agate block">{{ mode.hint }}</span>
                  </span>
                </label>
              </div>
            </fieldset>

            <hr class="border-base-300" />

            <!-- density -->
            <fieldset class="space-y-2">
              <legend class="text-[12.5px] font-medium">List density</legend>
              <div class="flex flex-wrap gap-2">
                <label
                  v-for="option in densities"
                  :key="option.value"
                  class="flex cursor-pointer items-center gap-2.5 rounded-field border px-3 py-2 transition-colors"
                  :class="
                    settings.density === option.value
                      ? 'border-base-300 bg-primary/10'
                      : 'border-base-300 hover:bg-base-300/50'
                  "
                >
                  <input
                    class="radio radio-primary radio-sm"
                    type="radio"
                    name="letterfold-density"
                    :value="option.value"
                    :checked="settings.density === option.value"
                    @change="settings.setDensity(option.value)"
                  />
                  <span class="min-w-0">
                    <span class="block text-[12.5px] font-medium">{{ option.label }}</span>
                    <span class="agate block">{{ option.hint }}</span>
                  </span>
                </label>
              </div>
            </fieldset>

            <hr class="border-base-300" />

            <!-- Item A: the rail feature toggles (both DEFAULT OFF). When
                 off, the virtual-folder section / the docked agenda widget
                 do not render in the rail at all — the Searches section and
                 the account list are core and stay. -->
            <fieldset class="space-y-2" data-testid="rail-group">
              <legend class="text-[12.5px] font-medium">Rail</legend>
              <label
                class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
              >
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Virtual folders in the rail</span>
                  <span class="agate block">Show the Thunderbird virtual folders (and the small create form) as a rail section below the folder tree. Off keeps them out of the rail entirely.</span>
                </span>
                <input
                  class="toggle toggle-primary toggle-sm flex-none"
                  type="checkbox"
                  :checked="settings.showRailVirtual"
                  :aria-label="settings.showRailVirtual ? 'Virtual folders are shown in the rail' : 'Virtual folders are hidden from the rail'"
                  data-testid="rail-virtual-toggle"
                  @change="settings.setShowRailVirtual(($event.target as HTMLInputElement).checked)"
                />
              </label>
              <label
                class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
              >
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Upcoming agenda in the rail</span>
                  <span class="agate block">Dock the next seven days at the bottom of the rail. The Agenda page is always available from the view switcher regardless of this switch.</span>
                </span>
                <input
                  class="toggle toggle-primary toggle-sm flex-none"
                  type="checkbox"
                  :checked="settings.showRailAgenda"
                  :aria-label="settings.showRailAgenda ? 'The agenda is docked in the rail' : 'The agenda is not docked in the rail'"
                  data-testid="rail-agenda-toggle"
                  @change="settings.setShowRailAgenda(($event.target as HTMLInputElement).checked)"
                />
              </label>
            </fieldset>

            <hr class="border-base-300" />

            <!-- WP 2.22: the PWA app-icon badge (feature-detected; the
                 control stays, the API quietly does nothing where absent) -->
            <label
              class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
            >
              <span class="min-w-0">
                <span class="block text-[12.5px] font-medium">Unread badge on the app icon</span>
                <span class="agate block">Mirrors the folio count onto the installed app's icon where the browser supports it. Purely cosmetic.</span>
              </span>
              <input
                class="toggle toggle-primary toggle-sm flex-none"
                type="checkbox"
                :checked="settings.showAppBadge"
                :aria-label="settings.showAppBadge ? 'The app icon badge is on' : 'The app icon badge is off'"
                data-testid="app-badge-toggle"
                @change="settings.setShowAppBadge(($event.target as HTMLInputElement).checked)"
              />
            </label>
          </div>
        </div>

        <!-- Reading & mail (item 6): the reader and the actions the
             register offers, one group. -->
        <div id="settings-reading" class="mt-2 scroll-mt-4 border-t border-base-300/70 pt-6 pb-6">
          <div class="space-y-4">
            <h3 class="text-[15px] font-semibold">Reading &amp; mail</h3>

            <!-- WP 2.23: the reader's prose scale — the register never scales -->
            <fieldset class="space-y-2">
              <legend class="text-[12.5px] font-medium">Reading text size</legend>
              <p class="agate">Scales the reader and composer body only — the message list keeps its size.</p>
              <div class="flex flex-wrap gap-2">
                <label
                  v-for="option in proseScales"
                  :key="option.value"
                  class="flex cursor-pointer items-center gap-2.5 rounded-field border px-3 py-2 transition-colors"
                  :class="
                    settings.readerTextScale === option.value
                      ? 'border-base-300 bg-primary/10'
                      : 'border-base-300 hover:bg-base-300/50'
                  "
                >
                  <input
                    class="radio radio-primary radio-sm"
                    type="radio"
                    name="letterfold-reader-text-scale"
                    :value="option.value"
                    :checked="settings.readerTextScale === option.value"
                    @change="settings.setReaderTextScale(option.value)"
                  />
                  <span class="min-w-0">
                    <span class="block text-[12.5px] font-medium">{{ option.label }}</span>
                    <span class="agate block">{{ option.hint }}</span>
                  </span>
                </label>
              </div>
            </fieldset>

            <hr class="border-base-300" />

            <!-- P1 item 2: where the selection lands after the open message
                 moves away (move / delete / archive). -->
            <fieldset class="space-y-2">
              <legend class="text-[12.5px] font-medium">After moving or deleting the open message</legend>
              <p class="agate">What the reader shows next — the neighbour keeps the triage going.</p>
              <div class="space-y-1.5">
                <label
                  v-for="mode in afterMoveModes"
                  :key="mode.value"
                  class="flex cursor-pointer items-start gap-2.5 rounded-field border px-3 py-2 transition-colors"
                  :class="
                    settings.afterMoveSelect === mode.value
                      ? 'border-base-300 bg-primary/10'
                      : 'border-base-300 hover:bg-base-300/50'
                  "
                >
                  <input
                    class="radio radio-primary radio-sm mt-0.5"
                    type="radio"
                    name="letterfold-after-move-select"
                    :value="mode.value"
                    :checked="settings.afterMoveSelect === mode.value"
                    @change="settings.setAfterMoveSelect(mode.value)"
                  />
                  <span class="min-w-0">
                    <span class="block text-[12.5px] font-medium">{{ mode.label }}</span>
                    <span class="agate block">{{ mode.hint }}</span>
                  </span>
                </label>
              </div>
            </fieldset>

            <hr class="border-base-300" />

            <!-- Client-side Undo Send grace window -->
            <fieldset class="space-y-2">
              <legend class="text-[12.5px] font-medium">Undo send delay</legend>
              <p class="agate">Hold outgoing messages briefly in the browser so you can cancel and keep editing.</p>
              <div class="flex flex-wrap gap-2">
                <label
                  v-for="opt in ([{ value: 0, label: 'Off' }, { value: 5, label: '5 seconds' }, { value: 10, label: '10 seconds' }] as const)"
                  :key="opt.value"
                  class="flex cursor-pointer items-center gap-2 rounded-field border px-3 py-1.5 text-[12.5px] transition-colors"
                  :class="
                    settings.undoSendSeconds === opt.value
                      ? 'border-base-300 bg-primary/10 font-medium'
                      : 'border-base-300 hover:bg-base-300/50'
                  "
                >
                  <input
                    class="radio radio-primary radio-sm"
                    type="radio"
                    name="letterfold-undo-send"
                    :value="opt.value"
                    :checked="settings.undoSendSeconds === opt.value"
                    @change="settings.setUndoSendSeconds(opt.value)"
                  />
                  <span>{{ opt.label }}</span>
                </label>
              </div>
            </fieldset>

            <hr class="border-base-300" />

            <fieldset class="space-y-2" :disabled="!mail.canOrganize">
              <legend class="sr-only">Organize actions</legend>

              <label
                class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
              >
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Mark as read on open</span>
                  <span class="agate block">Opened messages are marked read after a moment; if that fails they stay unread.</span>
                </span>
                <input
                  class="toggle toggle-primary toggle-sm flex-none"
                  type="checkbox"
                  :checked="settings.markReadOnOpen"
                  :aria-label="settings.markReadOnOpen ? 'Mark as read on open is on' : 'Mark as read on open is off'"
                  @change="settings.setMarkReadOnOpen(($event.target as HTMLInputElement).checked)"
                />
              </label>

              <label
                class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
              >
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Show move &amp; organize controls</span>
                  <span class="agate block">Read/unread, flag, move to folder, new folder. Turn off to return to a pure reading view — the Thunderbird add-on keeps its tools enabled either way; this switch hides the controls only.</span>
                </span>
                <input
                  class="toggle toggle-primary toggle-sm flex-none"
                  type="checkbox"
                  :checked="settings.showActions"
                  :aria-label="settings.showActions ? 'Organize controls are shown' : 'Organize controls are hidden'"
                  @change="settings.setShowActions(($event.target as HTMLInputElement).checked)"
                />
              </label>

              <label
                class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
              >
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Drafts composer</span>
                  <span class="agate block" data-testid="composer-toggle-copy">
                    {{
                      capabilities.hasTool("sendMail")
                        ? "Compose, reply, reply-all and forward — every path saves into the Drafts folder, and Send hands the message to Thunderbird directly (the Sent copy is the durable one). Off hides the compose entry points, Send included."
                        : "Compose, reply, reply-all and forward — every path saves into the Drafts folder. Sending follows the add-on's capability probe: where sendMail is not listed, the footer says where sending happens instead."
                    }}
                  </span>
                </span>
                <input
                  class="toggle toggle-primary toggle-sm flex-none"
                  type="checkbox"
                  :checked="settings.showComposer"
                  :aria-label="settings.showComposer ? 'The drafts composer is shown' : 'The drafts composer is hidden'"
                  @change="settings.setShowComposer(($event.target as HTMLInputElement).checked)"
                />
              </label>

              <!-- P4 item 17: the phone swipe actions, per direction. -->
              <div class="flex flex-wrap items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2">
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Swipe left (archive by default)</span>
                  <span class="agate block">The action a phone row's left swipe commits.</span>
                </span>
                <select
                  class="select select-sm h-8 w-44 flex-none border-base-300"
                  :value="settings.swipeLeft"
                  aria-label="Swipe left action"
                  @change="settings.setSwipeAction('swipeLeft', (($event.target as HTMLSelectElement).value) as SwipeAction)"
                >
                  <option v-for="action in swipeActions" :key="action.value" :value="action.value">{{ action.label }}</option>
                </select>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2">
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Swipe right (read/unread by default)</span>
                  <span class="agate block">The action a phone row's right swipe commits.</span>
                </span>
                <select
                  class="select select-sm h-8 w-44 flex-none border-base-300"
                  :value="settings.swipeRight"
                  aria-label="Swipe right action"
                  @change="settings.setSwipeAction('swipeRight', (($event.target as HTMLSelectElement).value) as SwipeAction)"
                >
                  <option v-for="action in swipeActions" :key="action.value" :value="action.value">{{ action.label }}</option>
                </select>
              </div>
            </fieldset>

            <div v-if="!mail.canOrganize" class="alert alert-soft py-2.5" role="note">
              <IconGlyph name="book" :size="16" class="text-base-content/55" />
              <span class="text-[12.5px]">
                This backend offers no organize capability — the actions stay off.
              </span>
            </div>

            <!-- P5 item 19: the redundant "Organize and drafts are on…"
                 callout retired — the three toggles say what they do. -->
          </div>
        </div>

        <!-- Notifications: device toggle + test, content, quiet hours, accounts -->
        <div id="settings-notifications" class="mt-2 scroll-mt-4 border-t border-base-300/70 pt-6 pb-6">
          <div class="space-y-4">
            <h3 class="text-[15px] font-semibold">Notifications</h3>

            <!-- 1. Device push toggle + Send test -->
            <div class="-mx-2 flex flex-wrap items-center justify-between gap-3 rounded-field px-2 py-2">
              <span class="min-w-0 flex-1">
                <span class="block text-[12.5px] font-medium">Push notifications on this device</span>
                <span class="agate block">{{ pushStatusHint }}</span>
              </span>
              <div class="flex flex-none items-center gap-2">
                <button
                  v-if="pushState === 'subscribed' && pushBackend?.sendTest"
                  type="button"
                  class="btn btn-outline btn-xs"
                  :disabled="pushTestBusy"
                  data-testid="push-test-button"
                  @click="sendTestPush"
                >
                  {{ pushTestBusy ? "Sending…" : "Send test" }}
                </button>
                <input
                  class="toggle toggle-primary toggle-sm flex-none"
                  type="checkbox"
                  :checked="pushState === 'subscribed'"
                  :disabled="!pushBackend || pushState === 'denied' || pushState === 'unsupported' || pushState === 'unconfigured' || pushState === 'busy'"
                  aria-label="Push notifications on this device"
                  data-testid="push-device-toggle"
                  @change="toggleDevicePush"
                />
              </div>
            </div>

            <!-- 2. Content: count only vs sender & subject (WP 4.3) -->
            <label
              v-if="canRichPush"
              class="-mx-2 flex cursor-pointer items-center justify-between gap-3 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
            >
              <span class="min-w-0">
                <span class="block text-[12.5px] font-medium">Sender and subject in push notifications</span>
                <span class="agate block">Default is unread count only. Turn this on to include the sender and subject on the lock screen; clicking opens that message.</span>
              </span>
              <input
                class="toggle toggle-primary toggle-sm flex-none"
                type="checkbox"
                :checked="settings.richPush"
                :aria-label="settings.richPush ? 'Push notifications include sender and subject' : 'Push notifications carry an unread count only'"
                data-testid="rich-push-toggle"
                @change="settings.setRichPush(($event.target as HTMLInputElement).checked)"
              />
            </label>

            <hr class="border-base-300/70" />

            <!-- 3. Quiet hours -->
            <div class="space-y-2">
              <label class="-mx-2 flex cursor-pointer items-center justify-between gap-3 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35">
                <span class="min-w-0">
                  <span class="block text-[12.5px] font-medium">Quiet hours</span>
                  <span class="agate block">Pause push alerts during a daily window ({{ localTimeZone }}). Live inbox updates stay unaffected.</span>
                </span>
                <input
                  class="toggle toggle-primary toggle-sm flex-none"
                  type="checkbox"
                  :checked="settings.pushQuietEnabled"
                  aria-label="Pause push notifications during quiet hours"
                  data-testid="push-quiet-toggle"
                  @change="settings.setPushQuiet(($event.target as HTMLInputElement).checked)"
                />
              </label>
              <div v-if="settings.pushQuietEnabled" class="flex flex-wrap items-center gap-3 pl-1">
                <label class="flex items-center gap-2 text-[12.5px]">
                  <span class="text-base-content/70">From</span>
                  <input
                    type="time"
                    class="input input-sm h-8 w-28 border-base-300 text-[12.5px]"
                    :value="settings.pushQuietStart"
                    aria-label="Quiet hours start"
                    @change="settings.setPushQuiet(true, ($event.target as HTMLInputElement).value, settings.pushQuietEnd)"
                  />
                </label>
                <label class="flex items-center gap-2 text-[12.5px]">
                  <span class="text-base-content/70">To</span>
                  <input
                    type="time"
                    class="input input-sm h-8 w-28 border-base-300 text-[12.5px]"
                    :value="settings.pushQuietEnd"
                    aria-label="Quiet hours end"
                    @change="settings.setPushQuiet(true, settings.pushQuietStart, ($event.target as HTMLInputElement).value)"
                  />
                </label>
              </div>
            </div>

            <hr class="border-base-300/70" />

            <!-- 4. Accounts to notify -->
            <fieldset v-if="accounts.accounts.length > 1" class="space-y-2">
              <legend class="text-[12.5px] font-medium">Accounts that trigger push</legend>
              <div class="flex flex-wrap gap-2">
                <label
                  class="flex cursor-pointer items-center gap-2 rounded-field border px-3 py-1.5 text-[12.5px] transition-colors"
                  :class="pushAccountFilterMode === 'all' ? 'border-base-300 bg-primary/10 font-medium' : 'border-base-300 hover:bg-base-300/50'"
                >
                  <input
                    class="radio radio-primary radio-sm"
                    type="radio"
                    name="letterfold-push-accounts-mode"
                    value="all"
                    :checked="pushAccountFilterMode === 'all'"
                    @change="setPushAccountFilterMode('all')"
                  />
                  <span>All accounts</span>
                </label>
                <label
                  class="flex cursor-pointer items-center gap-2 rounded-field border px-3 py-1.5 text-[12.5px] transition-colors"
                  :class="pushAccountFilterMode === 'selected' ? 'border-base-300 bg-primary/10 font-medium' : 'border-base-300 hover:bg-base-300/50'"
                >
                  <input
                    class="radio radio-primary radio-sm"
                    type="radio"
                    name="letterfold-push-accounts-mode"
                    value="selected"
                    :checked="pushAccountFilterMode === 'selected'"
                    @change="setPushAccountFilterMode('selected')"
                  />
                  <span>Selected accounts</span>
                </label>
              </div>
              <div v-if="pushAccountFilterMode === 'selected'" class="space-y-1 pt-1">
                <label
                  v-for="account in accounts.accounts"
                  :key="account.id"
                  class="-mx-2 flex cursor-pointer items-center gap-2.5 rounded-field px-2 py-1.5 transition-colors hover:bg-base-300/35"
                >
                  <input
                    type="checkbox"
                    class="checkbox checkbox-primary checkbox-sm flex-none"
                    :checked="settings.pushAccountIds.includes(account.id)"
                    @change="togglePushAccount(account.id, ($event.target as HTMLInputElement).checked)"
                  />
                  <AccountIcon :account="account" :size="16" />
                  <span class="min-w-0 truncate text-[12.5px]">{{ settings.accountLabel(account) }}</span>
                </label>
              </div>
            </fieldset>
          </div>
        </div>


        <!-- Search (Stage 2): the implicit scope of typed queries -->
        <div id="settings-search" class="mt-2 scroll-mt-4 border-t border-base-300/70 pt-6 pb-6">
          <div class="space-y-4">
            <h3 class="text-[15px] font-semibold">Search</h3>

            <fieldset class="space-y-2">
              <legend class="text-[12.5px] font-medium">Search scope</legend>
              <p class="agate">Where searches look — the chip next to the results shows it.</p>
              <div class="space-y-1.5">
                <label
                  v-for="mode in scopeModes"
                  :key="mode.value"
                  class="flex cursor-pointer items-start gap-2.5 rounded-field border px-3 py-2 transition-colors"
                  :class="
                    settings.searchScope === mode.value
                      ? 'border-base-300 bg-primary/10'
                      : 'border-base-300 hover:bg-base-300/50'
                  "
                >
                  <input
                    class="radio radio-primary radio-sm mt-0.5"
                    type="radio"
                    name="letterfold-search-scope"
                    :value="mode.value"
                    :checked="settings.searchScope === mode.value"
                    @change="settings.setSearchScope(mode.value)"
                  />
                  <span class="min-w-0">
                    <span class="block text-[12.5px] font-medium">{{ mode.label }}</span>
                    <span class="agate block">{{ mode.hint }}</span>
                  </span>
                </label>
              </div>
            </fieldset>

            <p class="agate">
              Searches you keep from the search field live in this browser (“Searches” in the
              rail, right-click removes). Virtual folders created in Thunderbird — or the
              minimal subject-contains ones created in the rail — appear under “Virtual folders”.
            </p>
          </div>
        </div>

        <!-- Privacy (Stage 2): the remote-image consent gate -->
        <div id="settings-privacy" class="mt-2 scroll-mt-4 border-t border-base-300/70 pt-6 pb-6">
          <div class="space-y-3">
            <h3 class="text-[15px] font-semibold">Privacy</h3>

            <label
              class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
            >
              <span class="min-w-0">
                <span class="block text-[12.5px] font-medium">Always load remote images</span>
                <span class="agate block">Render external images in every message without asking. Tracking pixels declared at 2 px or smaller are never requested; pixels that only reveal their size on load are removed from the message.</span>
              </span>
              <input
                class="toggle toggle-primary toggle-sm flex-none"
                type="checkbox"
                :checked="settings.alwaysLoadRemoteImages"
                :aria-label="settings.alwaysLoadRemoteImages ? 'Remote images always load' : 'Remote images load per message'"
                @change="settings.setAlwaysLoadRemoteImages(($event.target as HTMLInputElement).checked)"
              />
            </label>

            <label
              class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
            >
              <span class="min-w-0">
                <span class="block text-[12.5px] font-medium">Never ask</span>
                <span class="agate block">Keep remote images stripped silently — no placeholder card, no per-message “Load images”.</span>
              </span>
              <input
                class="toggle toggle-primary toggle-sm flex-none"
                type="checkbox"
                :checked="settings.neverAskRemoteImages"
                :aria-label="settings.neverAskRemoteImages ? 'Remote images never load, no prompt' : 'Remote images ask per message'"
                @change="settings.setNeverAskRemoteImages(($event.target as HTMLInputElement).checked)"
              />
            </label>

            <p class="agate">
              Default: images are blocked per message with a “Load images” button —
              consent lasts for the session, then the message asks again.
            </p>

            <!-- Owner decision (item 7): the per-sender-domain whitelist —
                 "Always allow from <domain>" from the consent card lands here;
                 entries load images WITHOUT asking, tracked pixels included. -->
            <div
              v-if="settings.remoteImageDomains.length"
              class="space-y-1.5"
              data-testid="remote-image-whitelist"
            >
              <h4 class="agate font-semibold uppercase tracking-[0.08em] text-base-content/65">
                Senders whose images always load
              </h4>
              <div
                v-for="domain in settings.remoteImageDomains"
                :key="domain"
                class="flex items-center gap-2 rounded-field border border-base-300 px-3 py-1.5"
              >
                <IconGlyph name="image" :size="13" class="flex-none text-base-content/55" />
                <span class="min-w-0 flex-1 truncate text-[12.5px]">{{ domain }}</span>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs btn-circle flex-none"
                  :aria-label="`Forget ${domain} — ask for consent again`"
                  :title="`Forget ${domain}`"
                  @click="settings.removeSenderDomain(domain)"
                >
                  <IconGlyph name="close" :size="12" />
                </button>
              </div>
              <p class="agate text-base-content/65">
                Exact domain match only — github.com never covers mail.github.com.
                Removing a domain asks for consent again on the next message.
              </p>
            </div>
            <p v-else class="agate text-base-content/65">
              No sender is remembered yet — “Always allow from …” in the message view
              adds a domain here. Its images then load without asking, tracked pixels
              included; remove a domain to ask again.
            </p>

            <!-- WP 4.5: the offline body cache opt-in (privacy: bodies
                 persist in the browser profile's disk storage) -->
            <hr class="border-base-300" />
            <label
              class="flex cursor-pointer items-center justify-between gap-3 -mx-2 rounded-field px-2 py-2 transition-colors hover:bg-base-300/35"
            >
              <span class="min-w-0">
                <span class="block text-[12.5px] font-medium">Keep opened messages for offline</span>
                <span class="agate block">Opened messages stay readable without a connection (PWA on a phone, flaky links). The message texts persist in this browser's profile storage — up to 100 messages, oldest evicted. Moving or deleting a message clears its copy; switching this off clears all of them.</span>
              </span>
              <input
                class="toggle toggle-primary toggle-sm flex-none"
                type="checkbox"
                :checked="settings.offlineBodyCache"
                :aria-label="settings.offlineBodyCache ? 'Opened messages are kept for offline' : 'Opened messages are not kept offline'"
                data-testid="offline-body-toggle"
                @change="settings.setOfflineBodyCache(($event.target as HTMLInputElement).checked)"
              />
            </label>
            <p class="agate">
              Default: off — messages always come from the server. The cache holds the
              records as Thunderbird stored them; image consent still applies on every
              render, online and offline.
            </p>
          </div>
        </div>

        <!-- WP 4.3: Incoming rules (read-only) — sits between Privacy and
             Accounts; hidden when the seam lacks the read or it errored -->
        <div v-if="filterRules !== null" id="settings-rules" class="mt-2 scroll-mt-4 border-t border-base-300/70 pt-6 pb-6">
          <div class="space-y-4">
            <h3 class="text-[15px] font-semibold">Incoming rules</h3>
            <p class="agate">
              The mail filters Thunderbird applies on arrival — the ones marked
              “manual” answer the list head’s “Run filters” button.
            </p>

            <div class="overflow-x-auto">
              <table class="table table-sm">
                <thead>
                  <tr class="agate">
                    <th>Rule</th>
                    <th>Status</th>
                    <th>Runs on button</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="rule in filterRules" :key="rule.name">
                    <td class="max-w-[22ch]">
                      <span class="block truncate text-[12.5px] font-medium">{{ rule.name }}</span>
                      <span v-if="rule.conditions?.length" class="agate block truncate">{{ rule.conditions.join(" · ") }}</span>
                    </td>
                    <td>
                      <span class="flex items-center gap-1.5">
                        <span class="status" :class="rule.enabled ? 'status-success' : 'status-neutral'" aria-hidden="true" />
                        <span class="agate">{{ rule.enabled ? "enabled" : "disabled" }}</span>
                      </span>
                    </td>
                    <td>
                      <span v-if="rule.manual" class="badge badge-outline badge-sm agate !h-auto !py-0.5 !font-normal">manual</span>
                      <span v-else class="agate text-base-content/65">on arrival</span>
                    </td>
                    <td class="max-w-[18ch]">
                      <span class="agate block truncate">{{ rule.actions?.join(" · ") || "—" }}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div class="alert alert-soft py-2.5" role="note">
              <IconGlyph name="eye-off" :size="16" class="text-base-content/55" />
              <span class="text-[12.5px]">
                Rules are edited in Thunderbird — nothing here writes.
              </span>
            </div>
          </div>
        </div>

        <!-- Accounts (Stage 2): per-account visibility + per-account
             preference editors (display name, hue, provider glyph,
             mark-as-read). Everything here is client-side preference —
             the intro says so honestly. -->
        <div id="settings-accounts" class="mt-2 scroll-mt-4 border-t border-base-300/70 pt-6 pb-6">
          <div class="space-y-4">
            <h3 class="text-[15px] font-semibold">Accounts</h3>
            <p class="agate">
              Hidden accounts drop out of the rail, the message list and the tallies —
              in this browser only. Thunderbird keeps indexing them; a search or
              the live tally can still surface their mail elsewhere. Every
              per-account choice below is stored on this device — the sidecar
              keeps no per-account settings.
            </p>

            <div class="space-y-1.5">
              <div
                v-for="account in accounts.accounts"
                :key="account.id"
                class="rounded-field border transition-colors"
                :class="
                  settings.hiddenAccountIds.includes(account.id)
                    ? 'border-base-300 bg-base-300/40 opacity-75'
                    : 'border-base-300'
                "
              >
                <!-- row head: mark + honest identity + the visibility
                     toggle (a real label — clicking the name toggles
                     visibility, as before) + the editor chevron -->
                <div class="flex items-center gap-2 px-3 py-2">
                  <AccountIcon :account="account" :size="15" />
                  <label class="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-3 [contain:inline-size]">
                    <span class="min-w-0">
                      <span class="block truncate text-[12.5px] font-medium">{{ settings.accountLabel(account) }}</span>
                      <span class="agate block truncate">{{ account.email }} · {{ accounts.accountUnread(account.id) }} unread</span>
                    </span>
                    <input
                      class="toggle toggle-sm flex-none"
                      type="checkbox"
                      :checked="!settings.hiddenAccountIds.includes(account.id)"
                      :aria-label="settings.hiddenAccountIds.includes(account.id) ? `Show ${account.email}` : `Hide ${account.email}`"
                      @change="toggleAccountHidden(account.id, $event)"
                    />
                  </label>
                  <button
                    type="button"
                    class="btn btn-ghost btn-xs btn-circle flex-none touch-target"
                    :aria-expanded="accountEditorOpen(account.id)"
                    :aria-label="`${accountEditorOpen(account.id) ? 'Close' : 'Edit'} preferences for ${settings.accountLabel(account)}`"
                    :title="accountEditorOpen(account.id) ? 'Close' : 'Edit display name, color, icon, mark-as-read'"
                    @click="toggleAccountEditor(account.id)"
                  >
                    <IconGlyph name="chevron-down" :size="12" :class="accountEditorOpen(account.id) ? '' : '-rotate-90'" class="text-base-content/55 transition-transform" />
                  </button>
                </div>

                <!-- editor body: quiet agate fieldsets, tint choices —
                     never solid-primary "selected" states -->
                <div v-if="accountEditorOpen(account.id)" class="space-y-3 border-t border-base-300 px-3 pb-3 pt-3" data-testid="account-editor">
                  <label class="block space-y-1">
                    <span class="agate block font-semibold uppercase tracking-[0.08em] text-base-content/65">Display name</span>
                    <input
                      class="input input-sm h-8 w-full text-[12.5px]"
                      type="text"
                      :value="overrideLabel(account)"
                      :placeholder="account.label"
                      :aria-label="`Display name for ${account.email}`"
                      @input="onLabelInput(account, $event)"
                    />
                    <span class="agate block">Empty shows the name from Thunderbird.</span>
                  </label>

                  <div class="space-y-1">
                    <span class="agate block font-semibold uppercase tracking-[0.08em] text-base-content/65">Color</span>
                    <div class="flex flex-wrap items-center gap-1.5">
                      <button
                        v-for="hue in 6"
                        :key="hue - 1"
                        type="button"
                        class="h-5 w-5 rounded-sm"
                        :style="{ background: `var(--acct-${hue - 1})` }"
                        :aria-label="`Accent color ${hue} for ${settings.accountLabel(account)}`"
                        :aria-pressed="overrideHue(account) === hue - 1"
                        :class="overrideHue(account) === hue - 1 ? 'ring-2 ring-base-content/70 ring-offset-2 ring-offset-base-100' : 'opacity-75 hover:opacity-100'"
                        @click="settings.setAccountOverride(account.id, { hue: overrideHue(account) === hue - 1 ? undefined : hue - 1 })"
                      />
                      <button
                        type="button"
                        class="btn btn-ghost btn-xs h-5 agate"
                        :aria-pressed="overrideHue(account) === undefined"
                        :class="overrideHue(account) === undefined ? 'bg-primary/10 font-medium' : 'text-base-content/70'"
                        title="Auto — the palette color this account was assigned"
                        @click="settings.setAccountOverride(account.id, { hue: undefined })"
                      >
                        Auto
                      </button>
                    </div>
                  </div>

                  <div class="space-y-1">
                    <span class="agate block font-semibold uppercase tracking-[0.08em] text-base-content/65">Icon</span>
                    <div class="flex flex-wrap items-center gap-1" role="group" :aria-label="`Provider icon for ${settings.accountLabel(account)}`">
                      <button
                        type="button"
                        class="btn btn-ghost btn-xs h-7 agate"
                        :aria-pressed="!overrideIcon(account)"
                        :class="!overrideIcon(account) ? 'bg-primary/10 font-medium' : 'text-base-content/70'"
                        title="Auto — detect the provider from the address"
                        @click="settings.setAccountOverride(account.id, { icon: undefined })"
                      >
                        Auto
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost btn-xs h-7 agate"
                        :aria-pressed="overrideIcon(account) === 'letter'"
                        :class="overrideIcon(account) === 'letter' ? 'bg-primary/10 font-medium' : 'text-base-content/70'"
                        title="Always the initial letter on the color chip"
                        @click="settings.setAccountOverride(account.id, { icon: 'letter' })"
                      >
                        Letter
                      </button>
                      <button
                        v-for="provider in PICKABLE_PROVIDERS"
                        :key="provider"
                        type="button"
                        class="btn btn-ghost btn-xs h-7 w-7 p-0"
                        :aria-pressed="overrideIcon(account) === provider"
                        :aria-label="`${PROVIDER_NAMES[provider]} icon for ${settings.accountLabel(account)}`"
                        :class="overrideIcon(account) === provider ? 'bg-primary/10' : ''"
                        :title="PROVIDER_NAMES[provider]"
                        @click="setIcon(account, provider)"
                      >
                        <IconGlyph :name="PROVIDER_GLYPH[provider]" :size="14" />
                      </button>
                    </div>
                  </div>

                  <div class="flex items-center justify-between gap-3">
                    <span class="min-w-0">
                      <span class="block text-[12.5px] font-medium">Mark as read on open</span>
                      <span class="agate block">“Default” follows the global switch, which is {{ settings.markReadOnOpen ? "on" : "off" }}.</span>
                    </span>
                    <div class="join flex-none" role="group" :aria-label="`Mark as read on open for ${settings.accountLabel(account)}`">
                      <button
                        v-for="state in MARK_READ_STATES"
                        :key="state"
                        type="button"
                        class="btn btn-xs join-item agate"
                        :aria-pressed="markReadState(account) === state"
                        :class="markReadState(account) === state ? 'bg-primary/10 font-medium' : 'text-base-content/70'"
                        @click="setMarkRead(account, state)"
                      >
                        {{ state === "default" ? "Default" : state === "on" ? "On" : "Off" }}
                      </button>
                    </div>
                  </div>

                  <div class="flex items-center justify-between gap-3">
                    <span class="agate">Stored on this device.</span>
                    <button
                      v-if="settings.accountOverride(account.id)"
                      type="button"
                      class="btn btn-ghost btn-xs flex-none"
                      @click="settings.resetAccountOverride(account.id)"
                    >
                      Reset to defaults
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div v-if="accounts.hasHiddenAccounts" class="alert alert-soft py-2.5" role="note">
              <IconGlyph name="eye-off" :size="16" class="text-base-content/55" />
              <span class="text-[12.5px]">
                {{ settings.hiddenAccountIds.length }} of {{ accounts.accounts.length }} accounts hidden.
                The folio in the top bar counts visible accounts only; the sidecar’s
                live feed still sees everything.
              </span>
            </div>
          </div>
        </div>

        <!-- Review #19: ONE collapsed Diagnostics section holds the
             engineer-facing facts — connection, capability matrix, the
             posture notes — with plain language on the summary line. -->
        <details id="settings-diagnostics" class="mt-2 scroll-mt-4 border-t border-base-300/70 pt-6 pb-6">
          <summary
            class="cursor-pointer list-none py-1 [&::-webkit-details-marker]:hidden"
            aria-label="Diagnostics — expand or collapse"
          >
            <div class="flex items-center gap-2">
              <IconGlyph name="chevron-down" :size="13" class="text-base-content/55 transition-transform" />
              <h3 class="flex-1 text-[15px] font-semibold">Diagnostics</h3>
              <span
                class="status flex-none"
                :class="(health?.commonpost?.reachable ?? false) ? 'status-success' : 'status-error'"
                aria-hidden="true"
              />
              <span class="agate flex-none" data-testid="diagnostics-summary">{{ diagnosticsSummary }}</span>
            </div>
          </summary>

          <div class="mt-4 space-y-4">
            <div
              v-if="addonUpdate"
              class="alert alert-soft py-2.5"
              role="note"
              data-testid="addon-update-notice"
            >
              <span class="text-[12.5px]">
                Thunderbird addon updated ({{ addonUpdate.from }} → {{ addonUpdate.to }})
              </span>
              <button
                type="button"
                class="btn btn-ghost btn-xs flex-none"
                data-testid="addon-update-dismiss"
                @click="dismissAddonUpdate"
              >
                Dismiss
              </button>
            </div>
            <!-- connection, in plain language -->
            <div class="space-y-1.5">
              <div class="flex items-center gap-2">
                <span
                  class="status flex-none"
                  :class="(health?.commonpost?.reachable ?? false) ? 'status-success' : 'status-error'"
                  aria-hidden="true"
                />
                <span class="min-w-0 flex-1 text-[12.5px]">
                  <template v-if="isMock">
                    Demo data — the mail lives in this browser tab's memory; nothing
                    talks to Thunderbird.
                  </template>
                  <template v-else-if="health?.commonpost?.reachable">
                    The Thunderbird bridge answers. <span class="tabular text-base-content/70">Checked {{ healthAge }}.</span>
                  </template>
                  <template v-else-if="health">The Thunderbird bridge is not answering — saved copies are shown where they exist.</template>
                  <template v-else>Checking the connection…</template>
                </span>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs btn-circle"
                  :aria-label="healthChecking ? 'Checking backend' : 'Check backend status'"
                  :title="healthChecking ? 'Checking…' : 'Check status'"
                  @click="checkHealth"
                >
                  <IconGlyph name="refresh" :size="12" :class="healthChecking ? 'animate-spin' : ''" />
                </button>
              </div>
              <!-- versions + uptime: the register's plumbing, named once -->
              <dl class="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1 pl-5">
                <template v-if="health?.version">
                  <dt class="agate w-24 text-right">Sidecar</dt>
                  <dd class="min-w-0 text-[12.5px] tabular">
                    v{{ health.version }}
                    <template v-if="health.imageTag"> · image {{ health.imageTag }}</template>
                  </dd>
                </template>

                <dt class="agate w-24 text-right">Bridge</dt>
                <dd class="min-w-0 text-[12.5px]">
                  <template v-if="health?.commonpost?.serverInfo?.name">
                    {{ health.commonpost.serverInfo.name }}
                    <template v-if="health.commonpost.serverInfo?.version">
                      v{{ health.commonpost.serverInfo.version }}</template>
                  </template>
                  <template v-else>—</template>
                </dd>

                <dt class="agate w-24 text-right">Write path</dt>
                <dd class="min-w-0 text-[12.5px]">
                  <!-- outage 2026-11-28: the initialize probe can stay green
                       while the tools/call bridge is wedged — say both. -->
                  <template v-if="health?.bridge">{{ health.bridge.status === "ok" ? "ok" : health.bridge.status === "starting" ? "starting" : "down — retries continue" }}</template>
                  <template v-else>—</template>
                </dd>

                <dt class="agate w-24 text-right">Uptime</dt>
                <dd class="min-w-0 text-[12.5px] tabular">
                  <template v-if="health?.uptime">running for {{ Math.round(health.uptime / 60) }} min</template>
                  <template v-else>—</template>
                </dd>

                <dt class="agate w-24 text-right">Live updates</dt>
                <dd class="min-w-0 text-[12.5px]" data-testid="feed-status">{{ feedCadenceLine }}</dd>
              </dl>
            </div>

            <!-- WP 4.7: what the sidecar currently holds cached answers for
                 (tool names + ages, refreshed on demand — never payloads) -->
            <div v-if="canCacheInfo" class="space-y-1">
              <div class="flex items-center gap-2">
                <h4 class="agate flex-1 font-semibold uppercase tracking-[0.08em] text-base-content/65">Cached answers</h4>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs btn-circle"
                  :aria-label="cacheChecking ? 'Reading cache stats' : 'Refresh cache stats'"
                  :title="cacheChecking ? 'Reading…' : 'Refresh'"
                  @click="refreshCacheInfo"
                >
                  <IconGlyph name="refresh" :size="12" :class="cacheChecking ? 'animate-spin' : ''" />
                </button>
              </div>
              <p v-if="cacheInfo" class="agate pl-5" data-testid="cache-widget">
                {{ cacheInfo.size }} answers<template v-if="cacheOldestSeconds !== null"> · oldest {{ cacheOldestSeconds }} s</template>
              </p>
              <p v-else-if="useConnectionStore().sessionExpired" class="agate pl-5" role="status">
                Cache stats sit behind the expired session too — sign in from a new tab.
              </p>
              <p v-else class="agate pl-5" role="status">Reading the cache stats…</p>
            </div>

            <hr class="border-base-300" />

            <!-- WP 6.1: the capability matrix — what this register may do,
                 straight from the probes. Plain intro; the details are the
                 honest tool names (review #19: no tier codes, no jargon
                 chips — the top bar's posture chip is the one legend). -->
            <div>
              <h3 class="mb-1 text-[13px] font-semibold">What this session may do</h3>
              <p class="agate mb-2">
                Read, organize, compose and delete — each row lights up when the
                Thunderbird add-on lists the tool. Anything turned off there stays off here.
              </p>

              <template v-if="capabilities.report">
                <div class="grid gap-x-6 gap-y-3 md:grid-cols-2">
                  <div v-for="group in TOOL_GROUPS" :key="group.label">
                    <h4 class="agate mb-1 font-semibold uppercase tracking-[0.08em] text-base-content/65">{{ group.label }}</h4>
                    <ul class="space-y-0.5">
                      <li
                        v-for="row in group.rows"
                        :key="row.name"
                        class="flex items-center gap-2 rounded-sm px-1 py-0.5 text-[12.5px]"
                      >
                        <span
                          class="status flex-none"
                          :class="capabilities.hasTool(row.name) ? 'status-success' : 'status-neutral'"
                          aria-hidden="true"
                        />
                        <span
                          class="min-w-0 flex-1 truncate"
                          :class="capabilities.hasTool(row.name) ? '' : 'text-base-content/65'"
                          :title="`${row.name} — ${capabilities.hasTool(row.name) ? 'enabled' : row.disabledLabel ?? 'not enabled'}`"
                        >
                          {{ row.label }}
                        </span>
                        <span
                          v-if="!capabilities.hasTool(row.name)"
                          class="agate flex-none max-w-[18ch] truncate text-right text-base-content/65"
                          :title="row.disabledLabel ?? 'not enabled'"
                        >
                          {{ row.disabledLabel ?? "not enabled" }}
                        </span>
                      </li>
                    </ul>
                  </div>
                </div>

                <div v-if="capabilities.report.accounts.length" class="space-y-1">
                  <h4 class="agate font-semibold uppercase tracking-[0.08em] text-base-content/65">Account access</h4>
                  <p v-for="account in capabilities.report.accounts" :key="account.id" class="agate">
                    {{ account.name }} · {{ account.type.toUpperCase() }}
                  </p>
                </div>
              </template>
              <p v-else-if="capabilities.probeFailed" class="agate">
                The capability probe could not be read — the matrix stays empty rather than guessing.
              </p>
              <p v-else class="agate" role="status">Checking what Thunderbird allows…</p>
            </div>

            <hr class="border-base-300" />

            <!-- P3 item 11: the header's posture badge retired — the
                 session's capability headline lives HERE (one place). -->
            <div class="space-y-1">
              <p class="agate" data-testid="diagnostics-posture">
                {{ postureLine }}
              </p>
            </div>

            <!-- the honest posture notes (the About card, folded in; the
                 version badge lives in the page head) -->
            <div class="alert alert-soft py-2.5" role="note">
              <IconGlyph name="book" :size="16" class="text-base-content/60" />
              <span v-if="posture === 'send-enabled'" class="text-[12.5px]">
                <strong class="font-semibold">Send + organize + drafts.</strong>
                The add-on lists sendMail — the composer's Send button hands the
                message to Thunderbird's outbox (replies sent this way carry no
                threading headers yet). Organize, drafts and the delete-to-Trash
                flow keep their documented behavior.
              </span>
              <span v-else-if="posture === 'organize-drafts'" class="text-[12.5px]">
                <strong class="font-semibold">Organize + drafts.</strong>
                Read/unread, flag, move, folder creation and draft-only composition
                (reply, reply-all, forward, new mail) are enabled. Sending is not part
                of Letterfold — drafts wait in your mailbox for Thunderbird or your phone.
                Deletion stays in Thunderbird.
              </span>
              <span v-else-if="posture === 'organize'" class="text-[12.5px]">
                <strong class="font-semibold">Organize.</strong>
                Mark read/unread, flag, move and folder creation are enabled
                server-side and in this view. Compose, drafts and every kind of
                deletion stay in Thunderbird.
              </span>
              <span v-else-if="posture === 'organize-hidden'" class="text-[12.5px]">
                <strong class="font-semibold">Reading view.</strong>
                The organize controls are hidden (Actions, above); send, drafts
                and deletion stay in Thunderbird regardless.
              </span>
              <span v-else class="text-[12.5px]">
                <strong class="font-semibold">Read-only view.</strong>
                Every write tool is disabled server-side. Reading, searching and
                filing views only — compose, move and delete stay in Thunderbird.
              </span>
            </div>

            <hr class="border-base-300" />

            <!-- Stale-shell escape hatch (2026-12-07 stale-PWA incident):
                 a PWA whose update path wedged (e.g. the worker intercepted
                 a login redirect era) can only be repaired from the inside.
                 One button: unregister the worker, drop every cache +
                 storage, hand the user to a fresh tab that re-authenticates
                 and installs the current version cleanly. -->
            <div class="space-y-1.5">
              <h3 class="text-[13px] font-semibold">App shell</h3>
              <p class="agate">
                If the app ever renders a weeks-old version — or stays broken across
                reloads — this wipes the installed copy: service worker, caches and
                stored settings. The page reloads into a plain browser tab that signs
                in and installs the current version fresh. Preferences (themes,
                labels, searches) are reset too.
              </p>
              <button
                type="button"
                class="btn btn-outline btn-error btn-sm"
                :disabled="resettingShell"
                data-testid="reset-app-shell"
                @click="resetAppShell"
              >
                <IconGlyph name="refresh" :size="13" />
                Reset app shell
              </button>
            </div>
          </div>
        </details>
        </div>
      </div>
    </div>
  </section>
</template>
