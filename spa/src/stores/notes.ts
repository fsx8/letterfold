/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";

/**
 * Private, device-local message notes: free text keyed by message id,
 * persisted in localStorage on this device only — never sent to the
 * sidecar or Thunderbird. Capped at 500 entries (oldest evicted);
 * an empty/whitespace note clears its entry outright.
 */

export const NOTES_STORAGE_KEY = "letterfold.notes";
export const MAX_NOTES = 500;

function load(): Record<string, string> {
  try {
    const raw = localStorage.getItem(NOTES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [id, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!id || typeof value !== "string" || !value.trim()) continue;
      out[id] = value;
    }
    // Keep the newest MAX_NOTES (insertion order, oldest first).
    const ids = Object.keys(out);
    if (ids.length > MAX_NOTES) {
      for (const id of ids.slice(0, ids.length - MAX_NOTES)) delete out[id];
    }
    return out;
  } catch {
    /* storage unavailable or corrupt — start empty */
    return {};
  }
}

function persist(notes: Record<string, string>) {
  try {
    localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(notes));
  } catch {
    /* ignore */
  }
}

export const useNotesStore = defineStore("notes", {
  state: () => ({
    notes: load() as Record<string, string>,
  }),

  getters: {
    /** The note for a message id, or "" when there is none. */
    noteFor:
      (state) =>
      (id: string): string =>
        state.notes[id] ?? "",
  },

  actions: {
    /** Save a note (verbatim; whitespace-only/empty clears the entry).
     *  Re-saving an id moves it to the newest end of the cap order. */
    setNote(id: string, text: string) {
      if (!id) return;
      if (!text.trim()) {
        this.clearNote(id);
        return;
      }
      const next: Record<string, string> = { ...this.notes };
      // Delete-then-set so a refreshed note counts as newest for the cap.
      delete next[id];
      next[id] = text;
      const ids = Object.keys(next);
      if (ids.length > MAX_NOTES) {
        for (const old of ids.slice(0, ids.length - MAX_NOTES)) {
          delete next[old];
        }
      }
      this.notes = next;
      persist(this.notes);
    },

    clearNote(id: string) {
      if (!id || !(id in this.notes)) return;
      const next = { ...this.notes };
      delete next[id];
      this.notes = next;
      persist(this.notes);
    },
  },
});
