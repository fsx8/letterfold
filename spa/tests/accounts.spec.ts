import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Folder } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";
import { useSettingsStore } from "../src/stores/settings";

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

/** Per-account visibility (Stage 2): the rail guardrail + honest tallies.
 *  WP 1.7 (Tier 1): the Discarded grouping — Trash/Junk render muted and
 *  their scopes hide the batch controls. */
describe("account visibility", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot(accountsSeed, folders);
  });

  it("registerUnread counts every visible account, trash excluded", () => {
    const accounts = useAccountsStore();
    expect(accounts.registerUnread).toBe(7); // 4 + 3
  });

  it("hiding one account removes its unread from the register", () => {
    const settings = useSettingsStore();
    const accounts = useAccountsStore();
    expect(settings.setAccountHidden("acc-1", true, 2)).toBe(true);
    expect(accounts.registerUnread).toBe(3);
    expect(accounts.hasHiddenAccounts).toBe(true);
  });

  it("the guardrail refuses hiding the LAST visible account", () => {
    const settings = useSettingsStore();
    expect(settings.setAccountHidden("acc-1", true, 2)).toBe(true);
    expect(settings.setAccountHidden("acc-2", true, 2)).toBe(false);
    expect(
      accountsSeed.every(
        (a) => !settings.hiddenAccountIds.includes(a.id) || a.id === "acc-1",
      ),
    ).toBe(true);
  });

  it("hidden state persists across a fresh store", () => {
    const settings = useSettingsStore();
    settings.setAccountHidden("acc-1", true, 2);
    const fresh = useSettingsStore();
    expect(fresh.hiddenAccountIds).toEqual(["acc-1"]);
  });
});

/** WP 1.7: the muted Discarded kinds + the scope guard. */
describe("discarded folder posture (WP 1.7)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("classifies exactly trash and junk as discarded kinds", async () => {
    const { DISCARDED_KINDS } = await import("../src/stores/accounts");
    expect([...DISCARDED_KINDS].sort()).toEqual(["junk", "trash"]);
    for (const kind of [
      "inbox",
      "sent",
      "drafts",
      "archive",
      "folder",
      "savedsearch",
      "outbox",
    ]) {
      expect(DISCARDED_KINDS.has(kind)).toBe(false);
    }
  });

  it("scopeIsDiscarded is true only when the scope's folder is trash/junk", () => {
    const accounts = useAccountsStore();
    accounts.applySnapshot(accountsSeed, {
      ...folders,
      "acc-1": [
        ...folders["acc-1"]!,
        {
          path: "acc-1/Trash",
          name: "Trash",
          kind: "trash",
          accountId: "acc-1",
          total: 2,
          unread: 0,
          depth: 0,
          favorite: false,
        },
      ],
    });
    expect(accounts.scopeIsDiscarded).toBe(false);
    accounts.scopeFolder = "acc-1/Trash";
    expect(accounts.scopeIsDiscarded).toBe(true);
    accounts.scopeFolder = "acc-1/INBOX";
    expect(accounts.scopeIsDiscarded).toBe(false);
    accounts.scopeFolder = null;
    expect(accounts.scopeIsDiscarded).toBe(false);
  });
});

/** WP 3.3 (Tier 1): rail tree collapse — visibleFolders filtering. */
describe("rail tree collapse (WP 3.3)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot(accountsSeed, {
      ...folders,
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
        {
          path: "acc-1/Clients",
          name: "Clients",
          kind: "folder",
          accountId: "acc-1",
          total: 3,
          unread: 0,
          depth: 0,
          favorite: false,
        },
        {
          path: "acc-1/Clients/Bauhaus",
          name: "Bauhaus",
          kind: "folder",
          accountId: "acc-1",
          total: 2,
          unread: 0,
          depth: 1,
          favorite: false,
        },
        {
          path: "acc-1/Clients/Bauhaus/Deep",
          name: "Deep",
          kind: "folder",
          accountId: "acc-1",
          total: 1,
          unread: 0,
          depth: 2,
          favorite: false,
        },
      ],
    });
  });

  it("collapsed branches hide their children, the parent stays", () => {
    const accounts = useAccountsStore();
    expect(accounts.visibleFolders.map((f) => f.path)).toEqual([
      "acc-1/INBOX",
      "acc-1/Clients",
      "acc-1/Clients/Bauhaus",
      "acc-1/Clients/Bauhaus/Deep",
    ]);
    accounts.toggleCollapsed("acc-1/Clients");
    expect(accounts.visibleFolders.map((f) => f.name)).toEqual([
      "Inbox",
      "Clients",
    ]);
    accounts.toggleCollapsed("acc-1/Clients");
    expect(accounts.visibleFolders.length).toBe(4);
  });

  it("folderHasChildren detects parents honestly", () => {
    const accounts = useAccountsStore();
    expect(accounts.folderHasChildren("acc-1/Clients")).toBe(true);
    expect(accounts.folderHasChildren("acc-1/Clients/Bauhaus/Deep")).toBe(
      false,
    );
  });
});

/** WP 3.1 (Tier 1): the Sync-now pending→done state machine + mock arrival. */
describe("syncFolder (WP 3.1, mock seam)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot(accountsSeed, folders);
  });

  it("goes pending → done and tolerates failure", async () => {
    // The app singleton is the mock backend; spy on ITS instance method.
    // The path must be a REAL demo fixture path (refreshFolder refuses
    // unknown folders — honest).
    const api = await import("../src/api");
    const backend = api.getBackend();
    const demoPath = (await backend.listFolders(null))[0]!.path;
    const spy = vi
      .spyOn(backend, "refreshFolder")
      .mockRejectedValueOnce(new Error("IMAP timeout"));
    const accounts = useAccountsStore();
    const pending = accounts.syncFolder(demoPath);
    expect(accounts.isSyncing(demoPath)).toBe(true);
    expect(await pending).toBe(false); // failure tolerated, spinner cleared
    expect(accounts.isSyncing(demoPath)).toBe(false);
    spy.mockRestore();
    // The happy path resolves true (the mock resolves after ~300 ms).
    expect(await accounts.syncFolder(demoPath)).toBe(true);
    expect(accounts.isSyncing(demoPath)).toBe(false);
  });
});

/** WP 3.2 (Tier 1): virtual folders — listing, creation, scoped query-rerun. */
describe("saved searches via the backend seam (WP 3.2)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("mock lists two seeded virtual folders with kind savedsearch", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend();
    const saved = await backend.listSavedSearches!();
    expect(saved.length).toBe(2);
    expect(saved.every((f) => f.kind === "savedsearch")).toBe(true);
  });

  it("createSavedSearch validates the required args and appears in the list", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend();
    await expect(
      backend.createSavedSearch!(
        "Empty",
        [],
        [{ field: "subject", op: "contains", value: "x" }],
      ),
    ).rejects.toThrow();
    await expect(
      backend.createSavedSearch!("Empty", ["imap://demo/Inbox"], []),
    ).rejects.toThrow();
    const created = await backend.createSavedSearch!(
      "Bahn",
      ["imap://ada%40wernerstudio.de@mail.example/Inbox"],
      [{ field: "subject", op: "contains", value: "Bahn" }],
    );
    expect(created.path).toBeTruthy();
    const saved = await backend.listSavedSearches!();
    expect(saved.map((f) => f.name)).toContain("Bahn");
  });

  it("scoping the register to a virtual folder re-runs its conditions", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend();
    const saved = await backend.listSavedSearches!();
    const invoices = saved.find((f) => f.name === "Invoices")!;
    const result = await backend.searchMessages({
      text: "",
      scopeFolder: invoices.path,
    });
    expect(result.totalMatches).toBeGreaterThan(0);
    expect(
      result.messages.every((m) =>
        m.subject.toLowerCase().includes("rechnung"),
      ),
    ).toBe(true);
  });
});
