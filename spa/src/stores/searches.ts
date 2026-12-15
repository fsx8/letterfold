/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { useAccountsStore } from "./accounts";
import { useMailStore } from "./mail";
import { useUiStore } from "./ui";

/**
 * Saved searches (Stage 2): named, client-side query bookmarks, persisted
 * in localStorage via the same pattern as the settings store — typed,
 * validated on load, written back on every change. Server-side saved or
 * virtual folders do not exist in commonpost v0.26.1's listFolders, so this
 * is the honest MVP: the query text is stored, the scope is whatever the
 * user's Search-scope setting implies when it re-runs.
 *
 * WP 2.15: a saved search may also CAPTURE the filter toggles and the rail
 * scope it was saved under (optional fields — absent means "not captured",
 * which is exactly how old entries stay valid; there is no separate
 * migration). A run restores only what the entry captured, then refreshes
 * once. WP 2.14: the recent-query ring for the search suggestions.
 */

export interface SavedSearch {
  /** Short stable id (nanoid-style timestamp+random, no dependency). */
  id: string;
  name: string;
  /** The query text exactly as typed — operators pass through verbatim. */
  query: string;
  createdAt: string;
  /* ---- WP 2.15: the captured state a run restores. ----
   * - undefined = not captured: the run leaves the current toggle/scope
   *   untouched (old entries carry none of these — that IS the migration).
   * - scopeFolder: null = "All mail" captured explicitly. */
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  scopeFolder?: string | null;
}

/** The captured toggle/scope block of a save (WP 2.15). */
export interface SavedSearchCapture {
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  scopeFolder?: string | null;
}

const STORAGE_KEY = "letterfold.searches";
const MAX_SEARCHES = 30;

/* ---- WP 2.14: the recent-query ring ---- */

const RECENTS_KEY = "letterfold.search-recents";
const MAX_RECENTS = 8;

function loadRecents(): string[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      .slice(0, MAX_RECENTS);
  } catch {
    /* storage unavailable or corrupt — start empty */
    return [];
  }
}

function persistRecents(items: string[]) {
  try {
    localStorage.setItem(RECENTS_KEY, JSON.stringify(items));
  } catch {
    /* ignore */
  }
}

function isValidSnapshot(value: unknown): SavedSearch[] {
  if (!Array.isArray(value)) return [];
  const out: SavedSearch[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Partial<SavedSearch>;
    if (typeof row.id !== "string" || typeof row.query !== "string") continue;
    if (typeof row.name !== "string" || !row.name.trim()) continue;
    // WP 2.15: unknown fields normalize away; only well-typed captured
    // fields survive the load (write-back then persists exactly this).
    const captured: SavedSearch = {
      id: row.id,
      name: row.name.trim().slice(0, 60),
      query: row.query,
      createdAt:
        typeof row.createdAt === "string"
          ? row.createdAt
          : new Date().toISOString(),
    };
    if (row.unreadOnly === true || row.unreadOnly === false)
      captured.unreadOnly = row.unreadOnly;
    if (row.flaggedOnly === true || row.flaggedOnly === false)
      captured.flaggedOnly = row.flaggedOnly;
    if (row.scopeFolder === null || typeof row.scopeFolder === "string")
      captured.scopeFolder = row.scopeFolder;
    out.push(captured);
  }
  return out.slice(0, MAX_SEARCHES);
}

function load(): SavedSearch[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    return isValidSnapshot(JSON.parse(raw));
  } catch {
    /* storage unavailable or corrupt — start empty */
    return [];
  }
}

function persist(items: SavedSearch[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    /* ignore */
  }
}

function newId(): string {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export const useSearchesStore = defineStore("searches", {
  state: () => ({
    items: load() as SavedSearch[],
    /** WP 2.14: the recent-query ring (newest first, max 8, dedup). */
    recentQueries: loadRecents() as string[],
  }),

  getters: {
    /** Newest first — the rail lists the freshest bookmark on top. */
    sorted(state): SavedSearch[] {
      return [...state.items].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    },
  },

  actions: {
    /** Save (or rename-overwrite) a query under a display name. The
     *  optional capture rides both paths: a fresh entry stores it, and an
     *  existing same-query entry updates it (rename-overwrite semantics). */
    add(
      name: string,
      query: string,
      captured?: SavedSearchCapture,
    ): SavedSearch | null {
      const trimmedName = name.trim().slice(0, 60);
      const trimmedQuery = query.trim();
      if (!trimmedName || !trimmedQuery) return null;
      const existing = this.items.find((item) => item.query === trimmedQuery);
      if (existing) {
        existing.name = trimmedName;
        if (captured) {
          if (captured.unreadOnly !== undefined)
            existing.unreadOnly = captured.unreadOnly;
          if (captured.flaggedOnly !== undefined)
            existing.flaggedOnly = captured.flaggedOnly;
          if (captured.scopeFolder !== undefined)
            existing.scopeFolder = captured.scopeFolder;
        }
        persist(this.items);
        return existing;
      }
      if (this.items.length >= MAX_SEARCHES) this.items.shift(); // drop the oldest
      const entry: SavedSearch = {
        id: newId(),
        name: trimmedName,
        query: trimmedQuery,
        createdAt: new Date().toISOString(),
        ...(captured?.unreadOnly !== undefined
          ? { unreadOnly: captured.unreadOnly }
          : {}),
        ...(captured?.flaggedOnly !== undefined
          ? { flaggedOnly: captured.flaggedOnly }
          : {}),
        ...(captured?.scopeFolder !== undefined
          ? { scopeFolder: captured.scopeFolder }
          : {}),
      };
      this.items.push(entry);
      persist(this.items);
      return entry;
    },

    remove(id: string) {
      this.items = this.items.filter((item) => item.id !== id);
      persist(this.items);
    },

    /** WP 2.14: record a committed query (called from refresh, so debounce
     *  ghosts never persist). Dedup moves the query to the front; the ring
     *  caps at 8. */
    recordRecent(query: string) {
      const trimmed = query.trim();
      if (!trimmed) return;
      this.recentQueries = [
        trimmed,
        ...this.recentQueries.filter((q) => q !== trimmed),
      ].slice(0, MAX_RECENTS);
      persistRecents(this.recentQueries);
    },

    /** A short label for empty queries (defensive — saving is gated anyway). */
    displayName(entry: SavedSearch): string {
      return entry.name || entry.query.slice(0, 40);
    },

    /** WP 2.15: run a saved search — restore the captured toggles and the
     *  scope (only what the entry captured; old entries keep today's
     *  behavior), then land the query through the normal commit path (one
     *  debounced refresh, one URL commit). A scope the rail can no longer
     *  resolve degrades to All mail silently. Shared by the rail (WP 2.15)
     *  and the WP 2.21 command palette — no second write path. */
    run(id: string) {
      const entry = this.items.find((item) => item.id === id);
      if (!entry) return;
      const ui = useUiStore();
      const accounts = useAccountsStore();
      const mail = useMailStore();
      ui.openView("mail");
      if (entry.unreadOnly !== undefined) mail.unreadOnly = entry.unreadOnly;
      if (entry.flaggedOnly !== undefined) mail.flaggedOnly = entry.flaggedOnly;
      if (entry.scopeFolder !== undefined) {
        accounts.scopeFolder =
          entry.scopeFolder !== null && accounts.folderByPath(entry.scopeFolder)
            ? entry.scopeFolder
            : null;
      }
      mail.setSearchText(entry.query);
      ui.closeRailDrawer();
    },
  },
});
