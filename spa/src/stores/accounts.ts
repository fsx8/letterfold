/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { getBackend } from "../api";
import type { Account, BootstrapData, Folder } from "../api/types";
import { sortFolders } from "../composables/folderOrder";
import { tokenMapFromFolders } from "../composables/links";
import { scheduleBootSnapshotPersist } from "./boot";
import { useMailStore } from "./mail";
import { useSettingsStore } from "./settings";
import { useToastStore } from "./toast";
import { useUiStore } from "./ui";

/**
 * The register rail: accounts with their color chips, folders with their
 * unread tallies, and the scope the list pane is currently filed under.
 * Stage 2 adds per-account visibility: hidden accounts drop out of the rail,
 * the folder tree, the tallies and the register — client-side only (the
 * backend keeps indexing them; the sidecar's global folio still counts them).
 * WP 1.7 (Tier 1) adds the Discarded posture: Trash and Junk render grouped
 * and muted, and their scopes hide the batch controls.
 */

/** Folder kinds the register treats as "Discarded" (WP 1.7): consultable,
 *  never offered as move targets (see MoveMenu.MOVABLE_KINDS), no batch
 *  controls, deletion stays with Thunderbird (WP 7.3 owns permanence). */
export const DISCARDED_KINDS: ReadonlySet<string> = new Set(["trash", "junk"]);

export const useAccountsStore = defineStore("accounts", {
  state: () => ({
    accounts: [] as Account[],
    foldersByAccount: {} as Record<string, Folder[]>,
    selectedAccountId: null as string | null,
    /** null = the whole register (all accounts, server skips Trash/Junk). */
    scopeFolder: null as string | null,
    loading: false,
    error: null as string | null,
    /* ---- WP 3.1: per-folder Sync-now ---- */
    /** Folder paths with a refresh in flight (per-folder spinner, never a
     *  global block). */
    syncingPaths: new Set<string>(),
    /* ---- WP 3.2: the account's Thunderbird virtual folders ---- */
    savedSearches: [] as Folder[],
    savedSearchesLoaded: false,
    /* ---- WP 3.3: rail tree collapse (session state, never persisted) ---- */
    collapsedPaths: new Set<string>(),
  }),

  getters: {
    selectedAccount(state): Account | null {
      return (
        state.accounts.find((a) => a.id === state.selectedAccountId) ?? null
      );
    },
    /** The account's inbox folder — its DEFAULT view (owner feedback
     *  item 1: selecting an account scopes the register to the inbox,
     *  not to All mail). Null when the account carries none. */
    inboxOfAccount(state): (accountId: string) => Folder | null {
      return (accountId: string): Folder | null =>
        (state.foldersByAccount[accountId] ?? []).find(
          (f) => f.kind === "inbox",
        ) ?? null;
    },
    /** Accounts that pass the per-account visibility filter (Stage 2). */
    visibleAccounts(state): Account[] {
      const hidden = new Set(useSettingsStore().hiddenAccountIds);
      if (hidden.size === 0) return state.accounts;
      const visible = state.accounts.filter((a) => !hidden.has(a.id));
      // Guardrail backstop: never blank the rail entirely (e.g. a stale
      // settings snapshot naming accounts that no longer exist).
      return visible.length > 0 ? visible : state.accounts;
    },
    /** folderPath → accountId, visible accounts only (register filtering). */
    visibleFolderPathAccount(state): Map<string, string> {
      const map = new Map<string, string>();
      for (const account of this.visibleAccounts) {
        for (const folder of state.foldersByAccount[account.id] ?? []) {
          if (!map.has(folder.path)) map.set(folder.path, account.id);
        }
      }
      return map;
    },
    /** The account a folder URI belongs to (visible accounts only), or null. */
    accountOfFolder(): (folderPath: string) => string | null {
      const map = this.visibleFolderPathAccount;
      return (folderPath: string): string | null => {
        let best: string | null = null;
        let bestLen = -1;
        for (const [path, accountId] of map) {
          if (folderPath.startsWith(path) && path.length > bestLen) {
            best = accountId;
            bestLen = path.length;
          }
        }
        return best;
      };
    },
    /** The account root URI (a depth-0 path minus its last segment) — the
     *  scope for "Current account" typed searches and inline folder creation. */
    accountRootPath(state): (accountId: string | null) => string | null {
      return (accountId: string | null): string | null => {
        if (!accountId) return null;
        const top = (state.foldersByAccount[accountId] ?? []).find(
          (f) => f.depth === 0,
        );
        return top ? top.path.slice(0, top.path.lastIndexOf("/")) : null;
      };
    },
    /** The folder object for a URI, across every account (or null). */
    folderByPath(state): (path: string) => Folder | null {
      return (path: string): Folder | null => {
        for (const folders of Object.values(state.foldersByAccount)) {
          const hit = folders.find((f) => f.path === path);
          if (hit) return hit;
        }
        return null;
      };
    },
    /** The current scope sits in the Discarded section (Trash/Junk) — the
     *  list pane hides Select and the batch controls there (WP 1.7). */
    scopeIsDiscarded(state): boolean {
      if (!state.scopeFolder) return false;
      const folder = this.folderByPath(state.scopeFolder);
      return folder ? DISCARDED_KINDS.has(folder.kind) : false;
    },
    /** The Trash folder of the account a folder URI belongs to (or null). */
    trashOfFolderPath(): (folderPath: string) => Folder | null {
      return (folderPath: string): Folder | null => {
        const accountId = this.accountOfFolder(folderPath);
        if (!accountId) return null;
        return (
          (this.foldersByAccount[accountId] ?? []).find(
            (f) => f.kind === "trash",
          ) ?? null
        );
      };
    },
    /** WP 2.10: the Archive folder of the account a folder URI belongs to
     *  (or null — the archive action then says so honestly). */
    archiveOfFolderPath(): (folderPath: string) => Folder | null {
      return (folderPath: string): Folder | null => {
        const accountId = this.accountOfFolder(folderPath);
        if (!accountId) return null;
        return (
          (this.foldersByAccount[accountId] ?? []).find(
            (f) => f.kind === "archive",
          ) ?? null
        );
      };
    },
    /** Every identity address of every visible account — "self" for reply-all. */
    selfAddresses(): Set<string> {
      const addresses = new Set<string>();
      for (const account of this.visibleAccounts) {
        for (const identity of account.identities) {
          if (identity.email) addresses.add(identity.email.toLowerCase());
        }
        if (account.email) addresses.add(account.email.toLowerCase());
      }
      return addresses;
    },
    folders(state): Folder[] {
      if (!state.selectedAccountId) return [];
      // Item 2: classic order — specials first, custom alphabetically,
      // junk/trash last. One comparator for the rail and the move picker.
      return sortFolders(state.foldersByAccount[state.selectedAccountId] ?? []);
    },
    /** Unread across every non-trash/junk folder of every visible account. */
    registerUnread(state): number {
      const visible = new Set(this.visibleAccounts.map((a) => a.id));
      let unread = 0;
      for (const [accountId, folders] of Object.entries(
        state.foldersByAccount,
      )) {
        if (!visible.has(accountId)) continue;
        for (const folder of folders) {
          if (folder.kind === "trash" || folder.kind === "junk") continue;
          unread += folder.unread;
        }
      }
      return unread;
    },
    /** True when at least one account is filtered out (folio honesty: the
     *  SSE global unread then overcounts — the rail tally is authoritative). */
    hasHiddenAccounts(state): boolean {
      return this.visibleAccounts.length < state.accounts.length;
    },
    accountUnread(state) {
      return (accountId: string): number => {
        let unread = 0;
        for (const folder of state.foldersByAccount[accountId] ?? []) {
          if (folder.kind === "trash" || folder.kind === "junk") continue;
          unread += folder.unread;
        }
        return unread;
      };
    },
    /** The selected account's folders with collapsed branches cut (WP 3.3).
     *  Children of a collapsed path drop out; the path itself stays so the
     *  chevron can reopen it. */
    /** The selected account's folders with collapsed branches cut (WP 3.3).
     *  Children of a collapsed path drop out; the path itself stays so the
     *  chevron can reopen it. Ordered by the classic comparator (item 2) —
     *  the Discarded kinds no longer carry their own section (item 4);
     *  they land at the list's bottom as ordinary, muted rows. */
    visibleFolders(state): Folder[] {
      const folders = state.selectedAccountId
        ? (state.foldersByAccount[state.selectedAccountId] ?? [])
        : [];
      const kept = folders.filter((folder) => {
        for (const collapsed of state.collapsedPaths) {
          if (folder.path.startsWith(`${collapsed}/`)) return false;
        }
        return true;
      });
      return sortFolders(kept);
    },
    /** WP 2.1: token → folder URI over every known folder. Reactive —
     *  rebuilt on boot and after every loadFolders without extra wiring. */
    folderTokenMap(state): Map<string, string> {
      const all: Folder[] = [];
      for (const folders of Object.values(state.foldersByAccount))
        all.push(...folders);
      return tokenMapFromFolders(all);
    },
    /** True when a folder has at least one direct child (the rail shows a
     *  collapse chevron only then). */
    folderHasChildren(state): (path: string) => boolean {
      const map = state.foldersByAccount;
      return (path: string): boolean => {
        for (const folders of Object.values(map)) {
          if (folders.some((f) => f.path.startsWith(`${path}/`))) return true;
        }
        return false;
      };
    },
  },

  actions: {
    async load() {
      this.loading = true;
      this.error = null;
      try {
        const backend = getBackend();
        // The flat folder list carries accountId — accounts are not needed
        // first, so both boot calls run concurrently (Round-2 perf).
        const [accounts] = await Promise.all([
          backend.listAccounts(),
          this.loadFolders(),
        ]);
        this.accounts = accounts;
        if (!this.selectedAccountId && this.accounts.length > 0) {
          this.selectedAccountId = this.accounts[0]!.id;
        }
      } catch (cause) {
        this.error =
          cause instanceof Error
            ? cause.message
            : "Loading the accounts failed.";
        const { isSessionExpiredError, useConnectionStore } =
          await import("./connection");
        if (isSessionExpiredError(cause))
          useConnectionStore().noteSessionExpired();
      } finally {
        this.loading = false;
      }
    },

    /** One call returns every account's folders (sidecar contract) — grouped
     *  client-side so the rail carries true per-account unread tallies. */
    async loadFolders() {
      const backend = getBackend();
      const folders = await backend.listFolders(null);
      const grouped: Record<string, Folder[]> = {};
      for (const folder of folders) {
        (grouped[folder.accountId] ??= []).push(folder);
      }
      this.foldersByAccount = grouped;
      scheduleBootSnapshotPersist();
    },

    /** Hydrate from a /api/bootstrap answer (Round-2 perf): same wire data
     *  the individual calls would map — stores can't tell the paths apart. */
    applyBoot(boot: Pick<BootstrapData, "accounts" | "folders">) {
      this.accounts = boot.accounts;
      const grouped: Record<string, Folder[]> = {};
      for (const folder of boot.folders) {
        (grouped[folder.accountId] ??= []).push(folder);
      }
      this.foldersByAccount = grouped;
      if (!this.selectedAccountId && this.accounts.length > 0) {
        this.selectedAccountId = this.accounts[0]!.id;
      }
      this.error = null;
      this.loading = false;
    },

    /** Render the persisted snapshot instantly (pre-bootstrap paint). */
    applySnapshot(
      accounts: Account[],
      foldersByAccount: Record<string, Folder[]>,
    ) {
      this.accounts = accounts;
      this.foldersByAccount = foldersByAccount;
      if (!this.selectedAccountId && this.accounts.length > 0) {
        this.selectedAccountId = this.accounts[0]!.id;
      }
    },

    /** Components close the rail drawer (ui store) alongside these. */
    async selectAccount(id: string) {
      // Scope-switch fix (owner report, mock-verified 2026-12-05): the boot
      // walk auto-assigns `selectedAccountId` (account 1) for the folder
      // tree while the register stays on All mail — the old
      // `selectedAccountId === id` early-return made a click on that row
      // dead-end on "All mail" with the row already marked current. Guard
      // on the SCOPE instead: skip only when this account's INBOX is
      // already the register's scope.
      const inbox = this.inboxOfAccount(id);
      const inboxPath = inbox?.path ?? null;
      if (this.selectedAccountId === id && this.scopeFolder === inboxPath)
        return;
      this.selectedAccountId = id;
      // Item 1: an account's DEFAULT view is its inbox — the register
      // scopes there (All mail stays reachable as its own row). The URL
      // follows: the scope rides the /f/<token> folder route, so a
      // reload restores account + inbox exactly.
      this.scopeFolder = inboxPath;
      const mail = useMailStore();
      if (mail.selectedId) {
        mail.cancelMarkRead();
        mail.selectedId = null;
      }
      useUiStore().syncRoute("push", {
        messageId: undefined,
        viaMessage: undefined,
      });
      await mail.refresh();
    },

    async selectScope(scope: "all" | string) {
      const nextScope = scope === "all" ? null : scope;
      const scopeChanged = nextScope !== this.scopeFolder;
      this.scopeFolder = nextScope;
      // Item 1: a scope into another account's folder tree selects that
      // account (the rail's tree follows the register's scope).
      if (this.scopeFolder) {
        const owner = this.accountOfFolder(this.scopeFolder);
        if (owner && owner !== this.selectedAccountId)
          this.selectedAccountId = owner;
      }
      const mail = useMailStore();
      if (scopeChanged && mail.selectedId) {
        mail.cancelMarkRead();
        mail.selectedId = null;
      }
      // WP 2.1: the scope rides the URL as a folder token.
      useUiStore().syncRoute("push", {
        messageId: undefined,
        viaMessage: undefined,
      });
      await mail.refresh();
    },

    async refreshUnread() {
      try {
        // Folder objects carry the unread tallies; one call per account is
        // cheap (headers only). Refresh only the visible account.
        await this.loadFolders();
      } catch {
        /* a failed tally refresh is silent; the next event retries */
      }
    },

    /* ---- WP 3.1: per-folder Sync-now ---- */

    /** Pull one folder's new mail from the server, then resync the rail and
     *  the register. Per-folder pending state — never a global block. */
    async syncFolder(path: string): Promise<boolean> {
      const backend = getBackend();
      if (
        typeof backend.refreshFolder !== "function" ||
        this.syncingPaths.has(path)
      )
        return false;
      const mail = useMailStore();
      const toast = useToastStore();
      this.syncingPaths.add(path);
      try {
        await backend.refreshFolder(path);
        await this.loadFolders();
        void mail.refresh();
        const name = this.folderByPath(path)?.name ?? "folder";
        toast.ok(`Checked ${name} for new mail`);
        return true;
      } catch (cause) {
        toast.err(
          cause instanceof Error
            ? cause.message
            : "The folder could not be refreshed.",
        );
        return false;
      } finally {
        this.syncingPaths.delete(path);
      }
    },

    /** True while a folder's refresh is in flight (the rail's spinner). */
    isSyncing(path: string): boolean {
      return this.syncingPaths.has(path);
    },

    /* ---- WP 3.2: Thunderbird virtual folders ---- */

    /** One cheap listFolders savedSearches call; absent on old sidecars —
     *  the rail simply skips the section then. */
    async loadSavedSearches() {
      const backend = getBackend();
      if (typeof backend.listSavedSearches !== "function") return;
      try {
        this.savedSearches = await backend.listSavedSearches();
        this.savedSearchesLoaded = true;
      } catch {
        /* an errored read renders no section — never a lie */
        this.savedSearchesLoaded = true;
      }
    },

    /* ---- WP 3.3: rail tree collapse ---- */

    toggleCollapsed(path: string) {
      const next = new Set(this.collapsedPaths);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      this.collapsedPaths = next;
    },

    setError(message: string | null) {
      this.error = message;
    },

    /** Stage 2: after a per-account visibility change, drop a hidden
     *  selected account or scope so the rail never points into the dark. */
    reconcileVisibility() {
      if (
        this.selectedAccountId &&
        !this.visibleAccounts.some((a) => a.id === this.selectedAccountId)
      ) {
        this.selectedAccountId = this.visibleAccounts[0]?.id ?? null;
      }
      if (this.scopeFolder && !this.accountOfFolder(this.scopeFolder)) {
        // The scope's owner is hidden — fall back to All mail.
        this.scopeFolder = null;
        void useMailStore().refresh();
      }
    },
  },
});
