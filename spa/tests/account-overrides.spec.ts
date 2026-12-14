/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Folder, MessageSummary } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";
import { useMailStore } from "../src/stores/mail";
import { useSettingsStore } from "../src/stores/settings";

/**
 * Per-account overrides (Settings → Accounts): the typed-snapshot
 * normalization (valid shapes kept, invalid dropped, hues clamped,
 * empty entries pruned), the label/hue getters, and the
 * mark-as-read-on-open precedence — the per-account value wins, then
 * the global switch, then its default.
 */

const accountsSeed: Account[] = [
  {
    id: "acc-1",
    label: "Ada",
    email: "ada@wernerstudio.example",
    type: "imap",
    colorIndex: 0,
    identities: [
      {
        id: "id1",
        email: "ada@wernerstudio.example",
        name: "Ada",
        isDefault: true,
      },
    ],
    favorite: false,
  },
  {
    id: "acc-2",
    label: "Feldverein",
    email: "vorstand@feldverein.example",
    type: "imap",
    colorIndex: 1,
    identities: [
      {
        id: "id2",
        email: "vorstand@feldverein.example",
        name: "Feldverein",
        isDefault: true,
      },
    ],
    favorite: false,
  },
];

const folders: Record<string, Folder[]> = {
  "acc-1": [
    {
      path: "acc-1/INBOX",
      name: "Inbox",
      kind: "inbox",
      accountId: "acc-1",
      total: 9,
      unread: 4,
      depth: 0,
      favorite: false,
    },
  ],
  "acc-2": [
    {
      path: "acc-2/INBOX",
      name: "Inbox",
      kind: "inbox",
      accountId: "acc-2",
      total: 6,
      unread: 3,
      depth: 0,
      favorite: false,
    },
  ],
};

function unreadRow(id: string, folderPath: string): MessageSummary {
  return {
    id,
    folderPath,
    subject: "Hallo",
    author: "Sender <sender@example.org>",
    recipients: "ada@wernerstudio.example",
    ccList: "",
    date: "2026-11-28T09:00:00Z",
    read: false,
    flagged: false,
    tags: [],
    preview: "Erste Zeile",
  };
}

/** A fresh settings store reading whatever the test stashed in storage. */
function settingsFromStorage(): ReturnType<typeof useSettingsStore> {
  setActivePinia(createPinia());
  return useSettingsStore();
}

describe("account overrides — load normalization", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("keeps a fully valid override (label trimmed)", () => {
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({
        accounts: {
          "acc-1": {
            label: "  Werkstatt  ",
            hue: 3,
            icon: "gmail",
            markReadOnOpen: false,
          },
        },
      }),
    );
    const settings = settingsFromStorage();
    expect(settings.accounts["acc-1"]).toEqual({
      label: "Werkstatt",
      hue: 3,
      icon: "gmail",
      markReadOnOpen: false,
    });
  });

  it("drops unusable roots and entries (non-object shapes)", () => {
    for (const accounts of [
      "nope",
      42,
      [],
      null,
      { a: null, b: "x", c: [], d: 3 },
    ]) {
      localStorage.setItem("letterfold.settings", JSON.stringify({ accounts }));
      expect(settingsFromStorage().accounts).toEqual({});
    }
  });

  it("clamps hues to 0–5 (rounding) and drops non-numeric hues", () => {
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({
        accounts: {
          a: { hue: 9 },
          b: { hue: -3 },
          c: { hue: 2.6 },
          d: { hue: "2" },
        },
      }),
    );
    const accounts = settingsFromStorage().accounts;
    expect(accounts.a?.hue).toBe(5);
    expect(accounts.b?.hue).toBe(0);
    expect(accounts.c?.hue).toBe(3);
    expect(accounts.d?.hue).toBeUndefined();
    expect(accounts.d).toBeUndefined(); // nothing usable left → pruned
  });

  it("prunes entries with no usable field and invalid icons", () => {
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({
        accounts: {
          empty: {},
          badIcon: { icon: "notaprovider" },
          good: { icon: "letter" },
          local: { icon: "local" },
          badFlag: { markReadOnOpen: "yes" },
        },
      }),
    );
    const accounts = settingsFromStorage().accounts;
    expect(accounts.empty).toBeUndefined();
    expect(accounts.badIcon).toBeUndefined();
    expect(accounts.good).toEqual({ icon: "letter" });
    expect(accounts.local).toEqual({ icon: "local" });
    expect(accounts.badFlag).toBeUndefined();
  });

  it("tolerates ids without a live account — they override nothing", () => {
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({
        accounts: { ghost: { markReadOnOpen: false } },
      }),
    );
    const settings = settingsFromStorage();
    expect(settings.accounts.ghost).toEqual({ markReadOnOpen: false });
    // no real account carries the override → the global switch rules
    expect(settings.markReadOnOpenFor("acc-1")).toBe(settings.markReadOnOpen);
  });
});

describe("account overrides — labels, hues, actions", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot(accountsSeed, folders);
  });

  it("the label override wins in both label modes", () => {
    const settings = useSettingsStore();
    settings.setAccountOverride("acc-1", { label: "Werkstatt" });
    settings.setAccountLabelMode("email");
    expect(settings.accountLabel(accountsSeed[0]!)).toBe("Werkstatt");
    settings.setAccountLabelMode("identity");
    expect(settings.accountLabel(accountsSeed[0]!)).toBe("Werkstatt");
    // the untouched account follows the active mode (identity → name)
    expect(settings.accountLabel(accountsSeed[1]!)).toBe("Feldverein");
    settings.setAccountLabelMode("email");
    expect(settings.accountLabel(accountsSeed[1]!)).toBe(
      "vorstand@feldverein.example",
    );
  });

  it("the hue pin wins; accounts without one keep the palette index", () => {
    const settings = useSettingsStore();
    expect(settings.accountHue(accountsSeed[0]!)).toBe(0);
    settings.setAccountOverride("acc-1", { hue: 4 });
    expect(settings.accountHue(accountsSeed[0]!)).toBe(4);
    expect(settings.accountHue(accountsSeed[1]!)).toBe(1);
  });

  it("an explicit undefined drops the field; an emptied override removes itself", () => {
    const settings = useSettingsStore();
    settings.setAccountOverride("acc-1", { label: "Werk", hue: 2 });
    settings.setAccountOverride("acc-1", { label: undefined }); // drop label, keep hue
    expect(settings.accounts["acc-1"]).toEqual({ hue: 2 });
    settings.setAccountOverride("acc-1", { hue: undefined });
    expect(settings.accounts["acc-1"]).toBeUndefined(); // absent = full defaults
  });

  it("resetAccountOverride drops the record and persists the reset", () => {
    const settings = useSettingsStore();
    settings.setAccountOverride("acc-1", {
      label: "Werk",
      hue: 2,
      markReadOnOpen: false,
    });
    settings.resetAccountOverride("acc-1");
    expect(settings.accounts["acc-1"]).toBeUndefined();
    // a fresh store reads the persisted snapshot — still reset
    expect(useSettingsStore().accounts["acc-1"]).toBeUndefined();
    // resetting an account without an override is a quiet no-op
    expect(() => settings.resetAccountOverride("acc-1")).not.toThrow();
  });

  it("markReadOnOpenFor: the override beats the global, absent = global", () => {
    const settings = useSettingsStore();
    settings.setMarkReadOnOpen(true);
    settings.setAccountOverride("acc-1", { markReadOnOpen: false });
    settings.setAccountOverride("acc-2", { markReadOnOpen: true });
    expect(settings.markReadOnOpenFor("acc-1")).toBe(false); // per-account wins
    settings.setMarkReadOnOpen(false);
    expect(settings.markReadOnOpenFor("acc-2")).toBe(true); // …in both directions
    expect(settings.markReadOnOpenFor(null)).toBe(false); // no account → global
  });
});

describe("account overrides — mark-as-read precedence in the mail store", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot(accountsSeed, folders);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Seed one unread row under the OPEN selection and arm the timer. */
  function armMarkRead(row: MessageSummary) {
    const mail = useMailStore();
    mail.messages = [row];
    mail.selectedId = row.id; // the timer only fires while the record stays open
    mail.scheduleMarkRead(row.id);
    return mail;
  }

  it("per-account ON beats global OFF — the record is marked read", async () => {
    const api = await import("../src/api");
    const backend = api.getBackend();
    const spy = vi.spyOn(backend, "updateMessages");
    const settings = useSettingsStore();
    settings.setMarkReadOnOpen(false);
    settings.setAccountOverride("acc-1", { markReadOnOpen: true });
    vi.useFakeTimers();
    armMarkRead(unreadRow("m1", "acc-1/INBOX"));
    vi.advanceTimersByTime(1_000);
    expect(spy).toHaveBeenCalled();
  });

  it("per-account OFF beats global ON — the record stays unread", async () => {
    const api = await import("../src/api");
    const backend = api.getBackend();
    const spy = vi.spyOn(backend, "updateMessages");
    const settings = useSettingsStore();
    settings.setMarkReadOnOpen(true); // also the default
    settings.setAccountOverride("acc-1", { markReadOnOpen: false });
    vi.useFakeTimers();
    armMarkRead(unreadRow("m1", "acc-1/INBOX"));
    vi.advanceTimersByTime(1_000);
    expect(spy).not.toHaveBeenCalled();
  });

  it("no override → the global switch rules (off stays off)", async () => {
    const api = await import("../src/api");
    const backend = api.getBackend();
    const spy = vi.spyOn(backend, "updateMessages");
    const settings = useSettingsStore();
    settings.setMarkReadOnOpen(false);
    vi.useFakeTimers();
    armMarkRead(unreadRow("m1", "acc-1/INBOX"));
    vi.advanceTimersByTime(1_000);
    expect(spy).not.toHaveBeenCalled();
  });

  it("an override on ANOTHER account never touches this record", async () => {
    const api = await import("../src/api");
    const backend = api.getBackend();
    const spy = vi.spyOn(backend, "updateMessages");
    const settings = useSettingsStore();
    settings.setMarkReadOnOpen(true);
    settings.setAccountOverride("acc-2", { markReadOnOpen: false }); // not acc-1
    vi.useFakeTimers();
    armMarkRead(unreadRow("m1", "acc-1/INBOX"));
    vi.advanceTimersByTime(1_000);
    expect(spy).toHaveBeenCalled();
  });
});
