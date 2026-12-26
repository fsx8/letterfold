/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { ref } from "vue";
import { backendKind } from "../api";
import type { MessageSummary } from "../api/types";
import {
  normalizeRouteState,
  parseUrl,
  resolveFolderToken,
  urlForState,
  type RouteState,
  type RouteView,
} from "../composables/links";
import { useAccountsStore } from "./accounts";
import { useMailStore } from "./mail";

/**
 * Top-level view state + the WP 2.1 URL routing glue. Hand-rolled history
 * wiring (no vue-router): every store mutation that represents navigation
 * pushes or replaces an entry through `syncRoute`, and `popstate` applies
 * history entries back onto the stores. `history.state` always carries the
 * RESOLVED route — tokens are parsed exactly once, at boot.
 */

/** Top-level view behind the rail switcher: mail register, contacts, agenda, settings. */
export type ActiveView = RouteView;

/** A minimal stand-in summary for a deep-linked record that is not on the
 *  loaded page — enough for `mail.select` to run `getMessage`; a stale id
 *  then lands in the reader's honest error state. */
function minimalSummary(id: string, folderPath: string): MessageSummary {
  return {
    id,
    folderPath,
    subject: "",
    author: "",
    recipients: "",
    ccList: "",
    date: "",
    read: false,
    flagged: false,
    tags: [],
    preview: "",
  };
}

/** Reactive tick bumped whenever the phone-breakpoint or pointer-capability
 *  media queries flip, so Pinia's cached `isPhone` / `isTouchPrimary` getters
 *  re-evaluate on window resize, rotation, or input-device change. */
const viewportTick = ref(0);
if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  const bump = () => {
    viewportTick.value += 1;
  };
  for (const query of [
    "(max-width: 767px)",
    "(hover: none), (pointer: coarse)",
  ]) {
    const mql = window.matchMedia(query);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", bump);
    } else if (typeof mql.addListener === "function") {
      mql.addListener(bump);
    }
  }
}

export const useUiStore = defineStore("ui", {
  state: () => ({
    backendKind: backendKind(),
    /** Which view owns the content panes (switcher in the rail, gear in the top bar). */
    activeView: "mail" as ActiveView,
    /** Phone-only: which stacked view owns the screen. */
    phoneView: "list" as "list" | "reader",
    /** Tablet/phone: the register rail opens as a drawer. */
    railDrawerOpen: false,
    /** Stage 2: the keyboard-shortcuts help overlay. */
    shortcutsOpen: false,
    /** WP 2.21: the command palette (Ctrl/Cmd+K). */
    paletteOpen: false,
    /** P5 item 20 (A10): the `m` key's move-menu request — a bump counter
     *  the MoveMenu instances watch; only the active context's instance
     *  opens (no DOM queries from App.vue). */
    moveMenuRequest: 0,
    /** P5 item 18: the `z` key's undo request — bumped with the live undo
     *  runner; the toast store owns the lifetime. */
    lastUndoRun: null as (() => void) | null,
  }),
  getters: {
    isPhone(state): boolean {
      void state;
      void viewportTick.value;
      return window.matchMedia("(max-width: 767px)").matches;
    },
    /** True when the primary input cannot hover or is coarse (phones, tablets). */
    isTouchPrimary(state): boolean {
      void state;
      void viewportTick.value;
      return window.matchMedia("(hover: none), (pointer: coarse)").matches;
    },
    /** True whenever mobile/touch interaction rules should govern (phone
     *  viewport OR touch-primary device such as a landscape phone / tablet):
     *  desktop hover-only quick-action pills stay unmounted and touch gestures
     *  own row interactions. */
    useTouchUx(): boolean {
      return this.isPhone || this.isTouchPrimary;
    },
  },
  actions: {
    /* ---- WP 2.1: URL routing & deep links ---- */

    /** The resolved route the stores currently describe. */
    routeState(): RouteState {
      const accounts = useAccountsStore();
      const mail = useMailStore();
      const messageId = mail.selectedId ?? undefined;
      let folderPath: string | null | undefined =
        this.activeView === "mail" ? accounts.scopeFolder : undefined;
      if (messageId) {
        // The open record's own folder wins over the register scope — the
        // URL token must resolve to where the record is filed.
        folderPath =
          mail.selectedSummary?.folderPath ??
          mail.detailById.get(messageId)?.folderPath ??
          folderPath;
      }
      return {
        view: this.activeView,
        folderPath,
        messageId,
        q: mail.searchText || undefined,
      };
    },

    /** Write the URL for the current store state. No-op when the URL already
     *  matches. `extra` overrides individual fields (e.g. a scope switch
     *  drops the messageId; an open record sets its own folder). viaMessage
     *  carries over from the current entry unless overridden — a prev/next
     *  replace must not break PhoneNav's Back. */
    syncRoute(mode: "push" | "replace", extra: RouteState = {}) {
      const current = normalizeRouteState(window.history.state);
      const state: RouteState = {
        ...this.routeState(),
        ...(current?.viaMessage ? { viaMessage: true } : {}),
        ...extra,
      };
      const url = urlForState(state);
      if (window.location.pathname + window.location.search === url) return;
      if (mode === "push") window.history.pushState(state, "", url);
      else window.history.replaceState(state, "", url);
    },

    /** Deep-link + back/forward support. The sidecar's SPA fallback serves
     *  index.html for extension-less paths. `popstate` reads the RESOLVED
     *  route from history.state; only entries without one (external nav)
     *  fall back to parsing the URL. */
    initViewRouting() {
      window.addEventListener("popstate", () => {
        const state = normalizeRouteState(window.history.state);
        if (state) {
          void this.applyRouteState(state);
          return;
        }
        const accounts = useAccountsStore();
        const parsed = parseUrl(
          window.location.pathname,
          window.location.search,
        );
        const folderPath = parsed.folderToken
          ? resolveFolderToken(accounts.folderTokenMap, parsed.folderToken)
          : null;
        void this.applyRouteState({
          view: parsed.view,
          folderPath,
          messageId: parsed.messageId ?? undefined,
          q: parsed.q ?? undefined,
        });
      });
    },

    /** Apply a route onto the stores — popstate and boot restore share this
     *  path. Writes NO history: the entry is already current. */
    async applyRouteState(state: RouteState) {
      const accounts = useAccountsStore();
      const mail = useMailStore();
      this.activeView = state.view ?? "mail";
      this.railDrawerOpen = false;
      if (this.activeView !== "mail") return;
      // Folder scope: the token was already resolved upstream (a miss
      // arrived as null = All mail, silently — never an error).
      const targetScope =
        state.folderPath === undefined
          ? accounts.scopeFolder
          : state.folderPath;
      const targetQ = state.q ?? "";
      const scopeChanged = targetScope !== accounts.scopeFolder;
      const qChanged = targetQ !== mail.searchText;
      if (scopeChanged) accounts.scopeFolder = targetScope;
      if (qChanged) mail.searchText = targetQ;
      // Item 1: a resolved scope implies its owning account — a reload
      // of /f/<inbox-token> restores the rail tree to that account.
      if (targetScope) {
        const owner = accounts.accountOfFolder(targetScope);
        if (owner && owner !== accounts.selectedAccountId)
          accounts.selectedAccountId = owner;
      }
      const targetMessage = state.messageId ?? null;
      if (!targetMessage && mail.selectedId) mail.clearSelection();
      this.phoneView = targetMessage ? "reader" : "list";
      if (scopeChanged || qChanged) {
        const expected = mail.refreshSeq + 1;
        await mail.refresh();
        if (mail.refreshSeq !== expected) return; // a newer query won — stale restore
      }
      if (targetMessage && targetMessage !== mail.selectedId) {
        const summary =
          mail.messages.find((m) => m.id === targetMessage) ??
          (targetScope ? minimalSummary(targetMessage, targetScope) : null);
        if (summary)
          void mail.select(targetMessage, summary, { route: "none" });
      }
    },

    /** Boot restore: parse the location ONCE, resolve the folder token,
     *  apply without pushing, and stamp history.state so popstate never
     *  re-parses. Returns true when the restore ran the register refresh
     *  itself (the caller skips its own first fetch then). */
    async restoreFromLocation(): Promise<boolean> {
      const accounts = useAccountsStore();
      const parsed = parseUrl(window.location.pathname, window.location.search);
      const folderPath = parsed.folderToken
        ? resolveFolderToken(accounts.folderTokenMap, parsed.folderToken)
        : parsed.view === "mail"
          ? null
          : undefined;
      const state: RouteState = {
        view: parsed.view,
        folderPath,
        messageId: parsed.messageId ?? undefined,
        q: parsed.q ?? undefined,
      };
      window.history.replaceState(
        state,
        "",
        window.location.pathname + window.location.search,
      );
      const mail = useMailStore();
      const willRefresh =
        state.view === "mail" &&
        ((state.folderPath !== undefined &&
          state.folderPath !== accounts.scopeFolder) ||
          (state.q ?? "") !== mail.searchText ||
          state.messageId !== undefined);
      await this.applyRouteState(state);
      return willRefresh;
    },

    openReader() {
      this.phoneView = "reader";
      this.railDrawerOpen = false;
    },
    backToList() {
      this.phoneView = "list";
    },
    openView(view: ActiveView) {
      if (this.activeView !== view) {
        this.activeView = view;
        this.syncRoute("push");
      }
      this.railDrawerOpen = false;
    },
    toggleRailDrawer() {
      this.railDrawerOpen = !this.railDrawerOpen;
    },
    closeRailDrawer() {
      this.railDrawerOpen = false;
    },
    openShortcuts() {
      this.shortcutsOpen = true;
    },
    closeShortcuts() {
      this.shortcutsOpen = false;
    },
    openPalette() {
      this.paletteOpen = true;
      this.railDrawerOpen = false;
    },
    closePalette() {
      this.paletteOpen = false;
    },
    /** P5 item 20 (A10): request the active context's move menu. */
    requestMoveMenu() {
      this.moveMenuRequest += 1;
    },
    /** P5 item 18: remember the most recent undoable slip's runner (the
     *  toast store keeps it alive; `z` runs it while it lives). */
    rememberUndo(run: (() => void) | null) {
      this.lastUndoRun = run;
    },
    runUndo() {
      const run = this.lastUndoRun;
      if (!run) return;
      this.lastUndoRun = null; // one shot per slip
      run();
    },
  },
});
