import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, beforeEach } from "vitest";
import { getBackend } from "../src/api";
import type { Account, Folder } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";
import { eventOverlapsScope, useMailStore } from "../src/stores/mail";

/**
 * WP 4.2: the SPA's journal-ready scoped refresh. A scoped mail event
 * re-runs the current query only when it overlaps; otherwise it patches
 * the folder tallies alone. An event WITHOUT `changed` keeps today's
 * full behavior (register + tallies).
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
      total: 10,
      unread: 4,
      depth: 0,
      favorite: false,
    },
    {
      path: "acc-1/Sent",
      name: "Sent",
      kind: "sent",
      accountId: "acc-1",
      total: 6,
      unread: 0,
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

const ARRIVAL_SCOPE = { accountId: "acc-1", folderPath: "acc-1/INBOX" };

/** Spy on the mock backend's reads (the singleton the store uses). */
function spyOnReads() {
  const backend = getBackend();
  const counts = { searches: 0, folders: 0 };
  const origSearch = backend.searchMessages.bind(backend);
  const origFolders = backend.listFolders.bind(backend);
  backend.searchMessages = async (query) => {
    counts.searches += 1;
    return origSearch(query);
  };
  backend.listFolders = async (accountId) => {
    counts.folders += 1;
    return origFolders(accountId);
  };
  return counts;
}

const settle = (ms = 1_600) =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("eventOverlapsScope (WP 4.2, pure)", () => {
  it("unknown scope and All mail overlap everything", () => {
    expect(eventOverlapsScope([], "acc-1/INBOX")).toBe(true);
    expect(eventOverlapsScope(ARRIVAL_SCOPE ? [ARRIVAL_SCOPE] : [], null)).toBe(
      true,
    );
  });

  it("equality and containment overlap; disjoint does not", () => {
    expect(eventOverlapsScope([ARRIVAL_SCOPE], "acc-1/INBOX")).toBe(true);
    expect(eventOverlapsScope([ARRIVAL_SCOPE], "acc-1")).toBe(true); // account root
    expect(eventOverlapsScope([ARRIVAL_SCOPE], "acc-1/Sent")).toBe(false);
    expect(eventOverlapsScope([ARRIVAL_SCOPE], "acc-2/INBOX")).toBe(false);
  });
});

describe("scoped refresh decisions (WP 4.2, store)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const accounts = useAccountsStore();
    accounts.applySnapshot(accountsSeed, folders);
  });

  it("a non-overlapping scoped event patches tallies WITHOUT re-running the query", async () => {
    const counts = spyOnReads();
    const accounts = useAccountsStore();
    const mail = useMailStore();
    accounts.scopeFolder = "acc-1/Sent"; // the arrival lands in acc-1/INBOX
    mail.onMailEvent({
      unread: 5,
      previous: 4,
      ts: new Date().toISOString(),
      changed: [ARRIVAL_SCOPE],
    });
    await settle();
    expect(counts.searches).toBe(0); // the register's scope was untouched
    expect(counts.folders).toBeGreaterThanOrEqual(1); // tallies patched
  });

  it("an overlapping scoped event re-runs the current query", async () => {
    const counts = spyOnReads();
    const accounts = useAccountsStore();
    const mail = useMailStore();
    accounts.scopeFolder = "acc-1/INBOX"; // the arrival's exact scope
    mail.onMailEvent({
      unread: 5,
      previous: 4,
      ts: new Date().toISOString(),
      changed: [ARRIVAL_SCOPE],
    });
    await settle();
    expect(counts.searches).toBe(1);
  });

  it("an account-root scope catches arrivals under its folders", async () => {
    const counts = spyOnReads();
    const accounts = useAccountsStore();
    const mail = useMailStore();
    accounts.scopeFolder = "acc-1"; // the rail's account root
    mail.onMailEvent({
      unread: 5,
      previous: 4,
      ts: new Date().toISOString(),
      changed: [ARRIVAL_SCOPE],
    });
    await settle();
    expect(counts.searches).toBe(1);
  });

  it("an event without `changed` keeps today's full behavior", async () => {
    const counts = spyOnReads();
    const accounts = useAccountsStore();
    const mail = useMailStore();
    accounts.scopeFolder = "acc-1/Sent"; // would NOT overlap — but scope unknown
    mail.onMailEvent({ unread: 5, previous: 4, ts: new Date().toISOString() });
    await settle();
    expect(counts.searches).toBe(1);
    expect(counts.folders).toBeGreaterThanOrEqual(1);
  });
});
