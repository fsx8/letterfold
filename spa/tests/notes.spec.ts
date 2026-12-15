/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_NOTES,
  NOTES_STORAGE_KEY,
  useNotesStore,
} from "../src/stores/notes";

/** Device-local message notes: set/get/clear, persistence, cleanup, cap. */
describe("notes store", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("answers empty for a message with no note", () => {
    const store = useNotesStore();
    expect(store.noteFor("m-1")).toBe("");
  });

  it("sets and reads back a note, verbatim", () => {
    const store = useNotesStore();
    store.setNote("m-1", "  Call Mareike about the logo  ");
    expect(store.noteFor("m-1")).toBe("  Call Mareike about the logo  ");
    expect(store.noteFor("m-2")).toBe("");
  });

  it("persists under letterfold.notes and survives a fresh store", () => {
    const store = useNotesStore();
    store.setNote("m-1", "first");
    store.setNote("m-2", "second");
    expect(JSON.parse(localStorage.getItem(NOTES_STORAGE_KEY) ?? "{}")).toEqual(
      {
        "m-1": "first",
        "m-2": "second",
      },
    );

    setActivePinia(createPinia());
    const fresh = useNotesStore();
    expect(fresh.noteFor("m-1")).toBe("first");
    expect(fresh.noteFor("m-2")).toBe("second");
  });

  it("overwrites an existing note for the same message", () => {
    const store = useNotesStore();
    store.setNote("m-1", "old");
    store.setNote("m-1", "new");
    expect(store.noteFor("m-1")).toBe("new");
  });

  it("clearNote removes the entry (and its persisted copy)", () => {
    const store = useNotesStore();
    store.setNote("m-1", "note");
    store.clearNote("m-1");
    expect(store.noteFor("m-1")).toBe("");
    expect(JSON.parse(localStorage.getItem(NOTES_STORAGE_KEY) ?? "{}")).toEqual(
      {},
    );
  });

  it("an empty (or whitespace-only) setNote cleans the entry up", () => {
    const store = useNotesStore();
    store.setNote("m-1", "note");
    store.setNote("m-1", "");
    expect(store.noteFor("m-1")).toBe("");
    expect(JSON.parse(localStorage.getItem(NOTES_STORAGE_KEY) ?? "{}")).toEqual(
      {},
    );

    store.setNote("m-2", "note");
    store.setNote("m-2", "   ");
    expect(store.noteFor("m-2")).toBe("");
    expect("m-2" in store.notes).toBe(false);
  });

  it("ignores empty ids", () => {
    const store = useNotesStore();
    store.setNote("", "orphan");
    store.clearNote("");
    expect(store.notes).toEqual({});
  });

  it("caps at 500 entries, evicting the oldest", () => {
    const store = useNotesStore();
    for (let i = 0; i < MAX_NOTES + 5; i += 1) {
      store.setNote(`m-${i}`, `note ${i}`);
    }
    expect(Object.keys(store.notes)).toHaveLength(MAX_NOTES);
    expect(store.noteFor("m-0")).toBe("");
    expect(store.noteFor("m-4")).toBe("");
    expect(store.noteFor("m-5")).toBe("note 5");
    expect(store.noteFor(`m-${MAX_NOTES + 4}`)).toBe(`note ${MAX_NOTES + 4}`);

    // The cap holds after a reload too.
    setActivePinia(createPinia());
    expect(useNotesStore().noteFor(`m-${MAX_NOTES + 4}`)).toBe(
      `note ${MAX_NOTES + 4}`,
    );
  });

  it("a re-saved note counts as newest for the cap", () => {
    const store = useNotesStore();
    for (let i = 0; i < MAX_NOTES; i += 1) store.setNote(`m-${i}`, `note ${i}`);
    store.setNote("m-0", "refreshed");
    store.setNote("m-new", "newest");
    expect(store.noteFor("m-0")).toBe("refreshed");
    expect(store.noteFor("m-1")).toBe("");
    expect(store.noteFor("m-new")).toBe("newest");
  });

  it("loads empty from corrupt or malformed storage", () => {
    localStorage.setItem(NOTES_STORAGE_KEY, "not json");
    setActivePinia(createPinia());
    expect(useNotesStore().notes).toEqual({});

    localStorage.setItem(
      NOTES_STORAGE_KEY,
      JSON.stringify({ "m-1": 42, "m-2": "kept", "m-3": "  " }),
    );
    setActivePinia(createPinia());
    const fresh = useNotesStore();
    expect(fresh.noteFor("m-1")).toBe("");
    expect(fresh.noteFor("m-2")).toBe("kept");
    expect(fresh.noteFor("m-3")).toBe("");
  });
});
