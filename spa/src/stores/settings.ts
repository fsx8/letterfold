/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { purgeMessageCache } from "../api/body-cache";
import type { Account } from "../api/types";
import type { ProviderId } from "../composables/providerIcon";
import { normalizeWhitelistDomain } from "../composables/senderDomain";
import { resolveThemeId, themeEntry } from "../theming";

/**
 * User preferences (Round 2): theme, account-label mode, list density —
 * typed, with defaults, persisted in localStorage. Every consumer (rail
 * account rows, TopBar gear, Settings page) reads this store reactively.
 * Per-account overrides live in `accounts`: client-side preference only,
 * keyed by the backend's stable account id — an account absent from the
 * map runs on the global defaults.
 */

export type AccountLabelMode = "email" | "identity";
export type Density = "comfortable" | "compact";
/** Stage 2: the implicit scope a typed query is filed under. */
export type SearchScope = "all" | "account" | "folder";
/** WP 2.23: the reader prose size — the register never scales. */
export type ReaderTextScale = "s" | "m" | "l";
/** P1 item 2: where the selection lands after the open message moves away. */
export type AfterMoveSelect = "next" | "previous" | "list";
/** P4 item 17: the action a row's swipe commits, per direction. */
export type SwipeAction = "archive" | "delete" | "read" | "none";

/**
 * Per-account preference override (Settings → Accounts). Every field is
 * optional; only present fields change behavior. Stored on this device —
 * the sidecar keeps no per-account settings.
 */
export interface AccountOverride {
  /** Display-name override — wins everywhere the account name renders. */
  label?: string;
  /** Manual hue pin (0–5); absent = the auto-assigned colorIndex. */
  hue?: number;
  /** Provider glyph; absent = auto-detect from the address domain,
   *  "letter" = always the initial-on-chip avatar. */
  icon?: ProviderId | "letter";
  /** Per-account override of the global mark-as-read-on-open switch. */
  markReadOnOpen?: boolean;
}

/** WP 2.23: the painted token per preference ("m" = empty → the style.css default). */
const READER_PROSE_SIZE: Record<ReaderTextScale, string> = {
  s: "14.5px",
  m: "",
  l: "17px",
};

export interface SettingsSnapshot {
  /** "system" (OS preference) or a concrete theme id from the registry. */
  themeId: string;
  accountLabelMode: AccountLabelMode;
  density: Density;
  /** W1 organize: opening a message marks it read after a short delay. */
  markReadOnOpen: boolean;
  /** W1 organize: show the move/flag/read-unread controls at all. */
  showActions: boolean;
  /* ---- Stage 2 ---- */
  /** Implicit scope for typed searches (All mail / Current account / Current folder). */
  searchScope: SearchScope;
  /** Remote images: load for every message (default OFF — consent per message). */
  alwaysLoadRemoteImages: boolean;
  /** Remote images: keep stripping silently, hide the per-message button. */
  neverAskRemoteImages: boolean;
  /** Remote images: sender domains whose images load without asking
   *  (owner decision, item 7). Lowercased entries WITHOUT the @; exact
   *  matching only — a parent never covers its subdomains. */
  remoteImageDomains: string[];
  /** Accounts hidden from the rail, the register and the tallies (client-side). */
  hiddenAccountIds: string[];
  /* ---- Stage 3 (W2 drafts) ---- */
  /** Drafts composer: show the compose button and reply/forward entry points. */
  showComposer: boolean;
  /* ---- Tier 2 ---- */
  /** WP 2.22: mirror the folio unread onto the PWA app icon (feature-detected). */
  showAppBadge: boolean;
  /** WP 2.23: reading typography scale — only `.register-prose` consumes it. */
  readerTextScale: ReaderTextScale;
  /* ---- Tier 4 ---- */
  /** WP 4.3: opt-in push enrichment (sender + subject reach the lock
   *  screen). Default OFF — the count-only payload is the privacy default;
   *  posted at subscribe time and refreshed by re-subscribing. */
  richPush: boolean;
  /** Push quiet hours: suppress push fan-out during a local-time window. */
  pushQuietEnabled: boolean;
  pushQuietStart: string;
  pushQuietEnd: string;
  /** Account IDs allowed to trigger push (empty = all visible accounts). */
  pushAccountIds: string[];
  /** WP 4.5: keep opened records for offline (PWA on phones, flaky
   *  connections). Default OFF — bodies persist in the browser profile's
   *  disk storage (README + Settings privacy notice). */
  offlineBodyCache: boolean;
  /** Rail sections currently collapsed (device-local UI state; the ids:
   *  folders, virtual, searches, agenda). Default is expanded — the
   *  persisted array fills in as the user collapses sections. */
  railCollapsedSections: string[];
  /** Rail feature toggles (owner decision, default OFF): the Thunderbird
   *  virtual-folder section and the docked agenda widget render in the
   *  rail only while their switch is on. The Searches section and the
   *  account list are core and always render. */
  showRailVirtual: boolean;
  showRailAgenda: boolean;
  /** P1 item 2: after the open message leaves the list (move/delete/
   *  archive), select the next row (default), the previous one, or
   *  return to the list. */
  afterMoveSelect: AfterMoveSelect;
  /** P4 item 17: the row-swipe actions per direction (defaults mirror the
   *  classic behavior: left = archive, right = read/unread toggle). */
  swipeLeft: SwipeAction;
  swipeRight: SwipeAction;
  /** Client-side grace window (seconds) before sendMail fires (0 = immediate). */
  undoSendSeconds: 0 | 5 | 10;
  /** Desktop split-pane message list width in px (null = responsive default). */
  listWidth: number | null;
  /** Desktop rail collapsed to hidden/narrow state. */
  railCollapsed: boolean;
  /** Per-account overrides, keyed by the backend's account id. Unknown
   *  ids are harmless (they override nothing); the load validator drops
   *  unusable entries and clamps hues. */
  accounts: Record<string, AccountOverride>;
}

const STORAGE_KEY = "letterfold.settings";
const LEGACY_THEME_KEY = "letterfold.theme";

const DEFAULTS: SettingsSnapshot = {
  themeId: "system",
  accountLabelMode: "email",
  density: "comfortable",
  markReadOnOpen: true,
  showActions: true,
  searchScope: "all",
  alwaysLoadRemoteImages: false,
  neverAskRemoteImages: false,
  remoteImageDomains: [],
  hiddenAccountIds: [],
  showComposer: true,
  showAppBadge: true,
  readerTextScale: "m",
  richPush: false,
  pushQuietEnabled: false,
  pushQuietStart: "22:00",
  pushQuietEnd: "07:00",
  pushAccountIds: [],
  offlineBodyCache: false,
  railCollapsedSections: [],
  showRailVirtual: false,
  showRailAgenda: false,
  afterMoveSelect: "next",
  swipeLeft: "archive",
  swipeRight: "read",
  undoSendSeconds: 0,
  listWidth: null,
  railCollapsed: false,
  accounts: {},
};

/** Icon values the validator accepts (the ProviderId union + "letter"). */
const OVERRIDE_ICONS: ReadonlySet<string> = new Set([
  "gmail",
  "outlook",
  "yahoo",
  "apple",
  "proton",
  "gmx",
  "webde",
  "fastmail",
  "zoho",
  "local",
  "letter",
]);

/** Per-account overrides: valid shapes kept, everything else dropped —
 *  non-object values and unusable entries are pruned, labels trimmed
 *  (empty → dropped), hues clamped to 0–5, icons whitelist-checked.
 *  Ids without a live account are kept (absent account = defaults;
 *  they override nothing), so a stale snapshot can never break a load. */
function normalizeAccountOverrides(
  raw: unknown,
): Record<string, AccountOverride> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, AccountOverride> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !id ||
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      continue;
    const v = value as Record<string, unknown>;
    const entry: AccountOverride = {};
    if (typeof v.label === "string" && v.label.trim())
      entry.label = v.label.trim();
    if (typeof v.hue === "number" && Number.isFinite(v.hue)) {
      entry.hue = Math.min(5, Math.max(0, Math.round(v.hue)));
    }
    if (typeof v.icon === "string" && OVERRIDE_ICONS.has(v.icon)) {
      entry.icon = v.icon as ProviderId | "letter";
    }
    if (typeof v.markReadOnOpen === "boolean")
      entry.markReadOnOpen = v.markReadOnOpen;
    if (Object.keys(entry).length > 0) out[id] = entry;
  }
  return out;
}

function isValidThemeId(id: unknown): id is string {
  return (
    typeof id === "string" && (id === "system" || themeEntry(id) !== undefined)
  );
}

const SWIPE_ACTIONS: ReadonlySet<string> = new Set([
  "archive",
  "delete",
  "read",
  "none",
]);

function isSwipeAction(value: unknown): value is SwipeAction {
  return typeof value === "string" && SWIPE_ACTIONS.has(value);
}

function load(): SettingsSnapshot {
  try {
    // Round-1 migration: the old key held light|dark|system with no theme
    // system — map it onto the Letterfold identities once, then remove it.
    if (!localStorage.getItem(STORAGE_KEY)) {
      const legacy = localStorage.getItem(LEGACY_THEME_KEY);
      if (legacy === "light" || legacy === "dark" || legacy === "system") {
        const migrated: SettingsSnapshot = {
          ...DEFAULTS,
          accounts: {},
          themeId:
            legacy === "light"
              ? "letterfold-light"
              : legacy === "dark"
                ? "letterfold-dark"
                : "system",
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
        localStorage.removeItem(LEGACY_THEME_KEY);
        return migrated;
      }
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SettingsSnapshot>;
      return {
        themeId: isValidThemeId(parsed.themeId)
          ? parsed.themeId
          : DEFAULTS.themeId,
        accountLabelMode:
          parsed.accountLabelMode === "identity"
            ? "identity"
            : DEFAULTS.accountLabelMode,
        density: parsed.density === "compact" ? "compact" : DEFAULTS.density,
        markReadOnOpen:
          parsed.markReadOnOpen === undefined
            ? DEFAULTS.markReadOnOpen
            : parsed.markReadOnOpen === true,
        showActions:
          parsed.showActions === undefined
            ? DEFAULTS.showActions
            : parsed.showActions === true,
        searchScope:
          parsed.searchScope === "account" || parsed.searchScope === "folder"
            ? parsed.searchScope
            : DEFAULTS.searchScope,
        alwaysLoadRemoteImages:
          parsed.alwaysLoadRemoteImages === undefined
            ? DEFAULTS.alwaysLoadRemoteImages
            : parsed.alwaysLoadRemoteImages === true,
        neverAskRemoteImages:
          parsed.neverAskRemoteImages === undefined
            ? DEFAULTS.neverAskRemoteImages
            : parsed.neverAskRemoteImages === true,
        remoteImageDomains: Array.isArray(parsed.remoteImageDomains)
          ? [
              // Dedupe on the normalized form; normalizeWhitelistDomain drops
              // unusable entries (empty, spaced, no dot) from old snapshots.
              ...new Set(
                parsed.remoteImageDomains
                  .filter((d): d is string => typeof d === "string")
                  .map(normalizeWhitelistDomain)
                  .filter((d): d is string => d !== null),
              ),
            ]
          : DEFAULTS.remoteImageDomains,
        hiddenAccountIds: Array.isArray(parsed.hiddenAccountIds)
          ? parsed.hiddenAccountIds.filter(
              (id): id is string => typeof id === "string",
            )
          : DEFAULTS.hiddenAccountIds,
        showComposer:
          parsed.showComposer === undefined
            ? DEFAULTS.showComposer
            : parsed.showComposer === true,
        showAppBadge:
          parsed.showAppBadge === undefined
            ? DEFAULTS.showAppBadge
            : parsed.showAppBadge === true,
        readerTextScale:
          parsed.readerTextScale === "s" || parsed.readerTextScale === "l"
            ? parsed.readerTextScale
            : DEFAULTS.readerTextScale,
        richPush:
          parsed.richPush === undefined
            ? DEFAULTS.richPush
            : parsed.richPush === true,
        pushQuietEnabled: parsed.pushQuietEnabled === true,
        pushQuietStart:
          typeof parsed.pushQuietStart === "string" &&
          /^([01]\d|2[0-3]):([0-5]\d)$/.test(parsed.pushQuietStart)
            ? parsed.pushQuietStart
            : DEFAULTS.pushQuietStart,
        pushQuietEnd:
          typeof parsed.pushQuietEnd === "string" &&
          /^([01]\d|2[0-3]):([0-5]\d)$/.test(parsed.pushQuietEnd)
            ? parsed.pushQuietEnd
            : DEFAULTS.pushQuietEnd,
        pushAccountIds: Array.isArray(parsed.pushAccountIds)
          ? parsed.pushAccountIds.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            )
          : DEFAULTS.pushAccountIds,
        offlineBodyCache:
          parsed.offlineBodyCache === undefined
            ? DEFAULTS.offlineBodyCache
            : parsed.offlineBodyCache === true,
        railCollapsedSections: Array.isArray(parsed.railCollapsedSections)
          ? parsed.railCollapsedSections.filter(
              (s): s is string => typeof s === "string",
            )
          : DEFAULTS.railCollapsedSections,
        showRailVirtual:
          parsed.showRailVirtual === undefined
            ? DEFAULTS.showRailVirtual
            : parsed.showRailVirtual === true,
        showRailAgenda:
          parsed.showRailAgenda === undefined
            ? DEFAULTS.showRailAgenda
            : parsed.showRailAgenda === true,
        afterMoveSelect:
          parsed.afterMoveSelect === "next" ||
          parsed.afterMoveSelect === "previous" ||
          parsed.afterMoveSelect === "list"
            ? parsed.afterMoveSelect
            : DEFAULTS.afterMoveSelect,
        swipeLeft: isSwipeAction(parsed.swipeLeft)
          ? parsed.swipeLeft
          : DEFAULTS.swipeLeft,
        swipeRight: isSwipeAction(parsed.swipeRight)
          ? parsed.swipeRight
          : DEFAULTS.swipeRight,
        accounts: normalizeAccountOverrides(parsed.accounts),
        undoSendSeconds:
          parsed.undoSendSeconds === 0 ||
          parsed.undoSendSeconds === 5 ||
          parsed.undoSendSeconds === 10
            ? parsed.undoSendSeconds
            : DEFAULTS.undoSendSeconds,
        listWidth:
          typeof parsed.listWidth === "number" &&
          Number.isFinite(parsed.listWidth) &&
          parsed.listWidth >= 280 &&
          parsed.listWidth <= 620
            ? Math.round(parsed.listWidth)
            : DEFAULTS.listWidth,
        railCollapsed: parsed.railCollapsed === true,
      };
    }
  } catch {
    /* storage unavailable or corrupt — defaults */
  }
  // A FRESH accounts map every call — DEFAULTS.accounts is shared module
  // state, and a shallow spread would hand every store the same object
  // (the first override write would pollute all later stores).
  return { ...DEFAULTS, accounts: {} };
}

function persist(snapshot: SettingsSnapshot) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    /* ignore */
  }
}

export const useSettingsStore = defineStore("settings", {
  state: () => ({ ...load() }),

  getters: {
    /** The concrete theme id behind the preference (system → Letterfold). */
    resolvedThemeId(state): string {
      return resolveThemeId(state.themeId);
    },
    isDark(state): boolean {
      const entry = themeEntry(
        state.themeId === "system" ? this.resolvedThemeId : state.themeId,
      );
      return entry?.scheme === "dark";
    },
    /** The raw per-account override, or null when the account runs on
     *  the global defaults. */
    accountOverride(state): (accountId: string) => AccountOverride | null {
      return (accountId: string): AccountOverride | null =>
        state.accounts[accountId] ?? null;
    },
    /** The hue an account's chip paints with: the manual pin when
     *  present, else the auto-assigned palette index. */
    accountHue(state): (account: Account) => number {
      return (account: Account): number => {
        const hue = state.accounts[account.id]?.hue;
        return typeof hue === "number" ? hue : account.colorIndex;
      };
    },
    /** Mark-as-read-on-open, resolved per account: the override when the
     *  account carries one, the global switch otherwise. */
    /** Effective push preferences payload synced to the sidecar subscription. */
    pushPrefs(state): {
      rich: boolean;
      quietHours: { start: string; end: string; timeZone?: string } | null;
      accountIds: string[];
    } {
      let timeZone: string | undefined;
      try {
        timeZone =
          Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
      } catch {
        timeZone = undefined;
      }
      return {
        rich: state.richPush,
        quietHours: state.pushQuietEnabled
          ? { start: state.pushQuietStart, end: state.pushQuietEnd, timeZone }
          : null,
        accountIds: [...state.pushAccountIds],
      };
    },
    markReadOnOpenFor(state): (accountId: string | null) => boolean {
      return (accountId: string | null): boolean => {
        if (accountId) {
          const override = state.accounts[accountId];
          if (override && typeof override.markReadOnOpen === "boolean")
            return override.markReadOnOpen;
        }
        return state.markReadOnOpen;
      };
    },
  },

  actions: {
    init() {
      this.apply();
      // While on "system", follow the OS preference live.
      window
        .matchMedia("(prefers-color-scheme: dark)")
        .addEventListener("change", () => {
          if (this.themeId === "system") this.apply();
        });
    },

    /** Paint-side application: data-theme + density on <html>, browser chrome color,
     *  and the WP 2.23 reader prose token. */
    apply() {
      document.documentElement.dataset.theme = this.resolvedThemeId;
      document.documentElement.dataset.density = this.density;
      // WP 2.23: only .register-prose consumes this — rows and agate never scale.
      const proseSize = READER_PROSE_SIZE[this.readerTextScale];
      if (proseSize) {
        document.documentElement.style.setProperty(
          "--register-prose-size",
          proseSize,
        );
      } else {
        document.documentElement.style.removeProperty("--register-prose-size");
      }
      requestAnimationFrame(() => {
        try {
          const styles = getComputedStyle(document.documentElement);
          const ground =
            styles.getPropertyValue("--color-canvas").trim() ||
            styles.getPropertyValue("--color-base-200").trim();
          if (ground) {
            for (const meta of document.querySelectorAll(
              'meta[name="theme-color"]',
            )) {
              meta.setAttribute("content", ground);
            }
          }
        } catch {
          /* cosmetic only */
        }
      });
    },

    snapshot(): SettingsSnapshot {
      return {
        themeId: this.themeId,
        accountLabelMode: this.accountLabelMode,
        density: this.density,
        markReadOnOpen: this.markReadOnOpen,
        showActions: this.showActions,
        searchScope: this.searchScope,
        alwaysLoadRemoteImages: this.alwaysLoadRemoteImages,
        neverAskRemoteImages: this.neverAskRemoteImages,
        remoteImageDomains: [...this.remoteImageDomains],
        hiddenAccountIds: [...this.hiddenAccountIds],
        showComposer: this.showComposer,
        showAppBadge: this.showAppBadge,
        readerTextScale: this.readerTextScale,
        richPush: this.richPush,
        pushQuietEnabled: this.pushQuietEnabled,
        pushQuietStart: this.pushQuietStart,
        pushQuietEnd: this.pushQuietEnd,
        pushAccountIds: [...this.pushAccountIds],
        offlineBodyCache: this.offlineBodyCache,
        railCollapsedSections: [...this.railCollapsedSections],
        showRailVirtual: this.showRailVirtual,
        showRailAgenda: this.showRailAgenda,
        afterMoveSelect: this.afterMoveSelect,
        swipeLeft: this.swipeLeft,
        swipeRight: this.swipeRight,
        undoSendSeconds: this.undoSendSeconds,
        listWidth: this.listWidth,
        railCollapsed: this.railCollapsed,
        // Deep-copy each entry — callers mutating a snapshot must never
        // alias live state.
        accounts: Object.fromEntries(
          Object.entries(this.accounts).map(([id, override]) => [
            id,
            { ...override },
          ]),
        ),
      };
    },

    setTheme(id: string) {
      if (!isValidThemeId(id)) return;
      this.themeId = id;
      persist(this.snapshot());
      this.apply();
    },

    setAccountLabelMode(mode: AccountLabelMode) {
      this.accountLabelMode = mode;
      persist(this.snapshot());
    },

    setDensity(density: Density) {
      this.density = density;
      persist(this.snapshot());
      this.apply();
    },

    setUndoSendSeconds(seconds: 0 | 5 | 10) {
      this.undoSendSeconds = seconds;
      persist(this.snapshot());
    },

    syncPushPrefs() {
      void import("../api").then(({ getBackend }) => {
        const push = getBackend().push;
        if (push?.updatePreferences) {
          void push.updatePreferences(this.pushPrefs);
        } else if (push?.setRich) {
          void push.setRich(this.richPush);
        }
      });
    },

    setPushQuiet(enabled: boolean, start?: string, end?: string) {
      this.pushQuietEnabled = enabled;
      if (start && /^([01]\d|2[0-3]):([0-5]\d)$/.test(start))
        this.pushQuietStart = start;
      if (end && /^([01]\d|2[0-3]):([0-5]\d)$/.test(end))
        this.pushQuietEnd = end;
      persist(this.snapshot());
      this.syncPushPrefs();
    },

    setPushAccountIds(ids: string[]) {
      this.pushAccountIds = [...new Set(ids.filter(Boolean))];
      persist(this.snapshot());
      this.syncPushPrefs();
    },

    setListWidth(width: number | null) {
      this.listWidth =
        width === null ? null : Math.min(620, Math.max(280, Math.round(width)));
      persist(this.snapshot());
    },

    toggleRailCollapsed() {
      this.railCollapsed = !this.railCollapsed;
      persist(this.snapshot());
    },

    /** W1 organize: mark a freshly opened record as read after a beat. */
    setMarkReadOnOpen(on: boolean) {
      this.markReadOnOpen = on;
      persist(this.snapshot());
    },

    /** W1 organize: show or hide every move/flag/read-unread control
     *  (client-side only — the add-on keeps its tools enabled either way,
     *  so this is a courtesy switch, not a safety boundary). */
    setShowActions(on: boolean) {
      this.showActions = on;
      persist(this.snapshot());
    },

    /* ---- Stage 2 ---- */

    /** The implicit scope typed queries are filed under. */
    setSearchScope(scope: SearchScope) {
      this.searchScope = scope;
      persist(this.snapshot());
    },

    /* ---- Stage 3 (W2 drafts) ---- */

    /** Show or hide the drafts composer entry points (a courtesy switch —
     *  the add-on keeps its draft tools enabled either way). */
    setShowComposer(on: boolean) {
      this.showComposer = on;
      persist(this.snapshot());
    },

    /** WP 2.22: mirror the folio unread onto the PWA app icon. */
    setShowAppBadge(on: boolean) {
      this.showAppBadge = on;
      persist(this.snapshot());
    },

    /** WP 2.23: the reader prose scale (repaints immediately). */
    setReaderTextScale(scale: ReaderTextScale) {
      this.readerTextScale = scale;
      persist(this.snapshot());
      this.apply();
    },

    /** WP 4.5: the offline body cache opt-in. Turning it OFF purges the
     *  cached bodies: the toggle's promise ("records are not kept offline")
     *  must hold for copies earlier sessions cached, not only for future
     *  writes (the GET route is skipped when the flag is off — that alone
     *  would leave the old entries on disk). */
    setOfflineBodyCache(on: boolean) {
      this.offlineBodyCache = on;
      persist(this.snapshot());
      if (!on) void purgeMessageCache();
    },

    /** Rail section collapse (device-local): toggling one section never
     *  touches the others; the array holds the collapsed ids only. */
    setRailSectionCollapsed(section: string, collapsed: boolean) {
      const next = new Set(this.railCollapsedSections);
      if (collapsed) next.add(section);
      else next.delete(section);
      if (
        next.size === this.railCollapsedSections.length &&
        [...next].every((s) => this.railCollapsedSections.includes(s))
      )
        return;
      this.railCollapsedSections = [...next];
      persist(this.snapshot());
    },

    isRailSectionCollapsed(section: string): boolean {
      return this.railCollapsedSections.includes(section);
    },

    /** Rail feature toggles (default OFF — the sections render only when on). */
    setShowRailVirtual(on: boolean) {
      this.showRailVirtual = on;
      persist(this.snapshot());
    },

    setShowRailAgenda(on: boolean) {
      this.showRailAgenda = on;
      persist(this.snapshot());
    },

    /** P1 item 2: where the selection goes after the open message moves. */
    setAfterMoveSelect(mode: AfterMoveSelect) {
      this.afterMoveSelect = mode;
      persist(this.snapshot());
    },

    /** P4 item 17: the row-swipe action per direction. */
    setSwipeAction(side: "swipeLeft" | "swipeRight", action: SwipeAction) {
      this[side] = action;
      persist(this.snapshot());
    },

    /** WP 4.3: the opt-in push enrichment. When a subscription exists, the
     *  stored record is refreshed by re-POSTing it (the backend's
     *  addSubscription rewrites the record with the new flag). The backend
     *  import stays lazy — the settings store must not close a module
     *  cycle with the api layer. */
    async setRichPush(on: boolean) {
      this.richPush = on;
      persist(this.snapshot());
      try {
        const { getBackend } = await import("../api");
        const push = getBackend()?.push;
        if (typeof push?.setRich === "function") {
          await push.setRich(on);
        }
      } catch {
        /* a failed refresh re-POSTs on the next subscribe; the flag is stored */
      }
    },

    /** Consent gate for remote images (tracking pixels are always stripped). */
    setAlwaysLoadRemoteImages(on: boolean) {
      this.alwaysLoadRemoteImages = on;
      persist(this.snapshot());
    },

    /** "Never ask": keep stripping silently and hide the per-message button. */
    setNeverAskRemoteImages(on: boolean) {
      this.neverAskRemoteImages = on;
      persist(this.snapshot());
    },

    /** Remote images: remember a sender's domain (normalized, lowercased,
     *  without the @). Idempotent; a subdomain is its own entry. */
    allowSenderDomain(raw: string) {
      const domain = normalizeWhitelistDomain(raw);
      if (!domain) return;
      if (this.remoteImageDomains.some((entry) => entry === domain)) return;
      this.remoteImageDomains = [...this.remoteImageDomains, domain];
      persist(this.snapshot());
    },

    /** Remote images: forget one sender domain (by exact stored entry or
     *  any spelling that normalizes to it). */
    removeSenderDomain(raw: string) {
      const domain = normalizeWhitelistDomain(raw);
      const next = this.remoteImageDomains.filter(
        (entry) =>
          entry !== domain && entry !== raw.toLowerCase().replace(/^@+/, ""),
      );
      if (next.length === this.remoteImageDomains.length) return;
      this.remoteImageDomains = next;
      persist(this.snapshot());
    },

    /**
     * Hide or re-show one account (client-side filtering only — the backend
     * keeps indexing it). Guardrail: at least one account must stay visible,
     * so the caller passes the registered account count. Returns false when
     * the hide was refused (it would hide the last one).
     */
    setAccountHidden(
      accountId: string,
      hidden: boolean,
      totalAccounts: number,
    ): boolean {
      const next = new Set(this.hiddenAccountIds);
      if (hidden) next.add(accountId);
      else next.delete(accountId);
      if (hidden && next.size >= Math.max(totalAccounts, 1)) return false;
      this.hiddenAccountIds = [...next];
      persist(this.snapshot());
      return true;
    },

    /** The rail label for an account, per the label mode (the Round-2 fix:
     *  email addresses are distinct where identity names collide). A
     *  per-account display-name override wins over both. */
    accountLabel(account: Account): string {
      const override = this.accounts[account.id]?.label;
      if (override) return override;
      if (this.accountLabelMode === "email")
        return account.email || account.label;
      return account.label || account.email;
    },

    /* ---- Per-account overrides (Settings → Accounts) ---- */

    /**
     * Merge one field-batch into an account's override and persist.
     * Absent fields keep their current value; a field set to EXPLICIT
     * `undefined` drops back to the default; an override that ends up
     * empty removes itself entirely (absent account = full defaults).
     */
    setAccountOverride(
      accountId: string,
      patch: {
        label?: string | undefined;
        hue?: number | undefined;
        icon?: ProviderId | "letter" | undefined;
        markReadOnOpen?: boolean | undefined;
      },
    ) {
      const next: AccountOverride = { ...this.accounts[accountId] };
      if (Object.hasOwn(patch, "label")) {
        if (patch.label === undefined) delete next.label;
        else next.label = patch.label;
      }
      if (Object.hasOwn(patch, "hue")) {
        if (patch.hue === undefined) delete next.hue;
        else next.hue = patch.hue;
      }
      if (Object.hasOwn(patch, "icon")) {
        if (patch.icon === undefined) delete next.icon;
        else next.icon = patch.icon;
      }
      if (Object.hasOwn(patch, "markReadOnOpen")) {
        if (patch.markReadOnOpen === undefined) delete next.markReadOnOpen;
        else next.markReadOnOpen = patch.markReadOnOpen;
      }
      if (Object.keys(next).length === 0) {
        const { [accountId]: _dropped, ...rest } = this.accounts;
        this.accounts = rest;
      } else {
        // Copy-on-write: never mutate the map another store may share.
        this.accounts = { ...this.accounts, [accountId]: next };
      }
      persist(this.snapshot());
    },

    /** Reset one account to full defaults — the override record is
     *  dropped outright. No-op for an account without one. */
    resetAccountOverride(accountId: string) {
      if (!(accountId in this.accounts)) return;
      const next = { ...this.accounts };
      delete next[accountId];
      this.accounts = next;
      persist(this.snapshot());
    },
  },
});
