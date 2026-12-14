import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, beforeEach } from "vitest";
import type { Account, Folder } from "../src/api/types";
import SidebarPane from "../src/components/SidebarPane.vue";
import { useAccountsStore } from "../src/stores/accounts";
import { useMailStore } from "../src/stores/mail";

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
      path: "acc-1/Trash",
      name: "Trash",
      kind: "trash",
      accountId: "acc-1",
      total: 2,
      unread: 9,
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

/**
 * The unread tally (2026-12-10 overhaul): the header's global pill is
 * retired — the number lives on the rail's All-mail row, reading the
 * locally reconciled tally (trash excluded). The SSE value seeds and
 * stamps, it never overrides; local read toggles land immediately.
 */
describe("rail unread tally (the folio's new home)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const accounts = useAccountsStore();
    accounts.applySnapshot(accountsSeed, folders);
  });

  function mountRail() {
    return mount(SidebarPane, {
      global: { stubs: { IconGlyph: true, AgendaWidget: true } },
    });
  }

  function allMailTally(wrapper: ReturnType<typeof mountRail>): string {
    const btn = wrapper
      .findAll("button")
      .find((b) => b.text().trim().startsWith("All mail"));
    if (!btn) throw new Error("All mail row not rendered");
    return btn.text();
  }

  it("shows the reconciled rail tally (trash excluded)", () => {
    const wrapper = mountRail();
    expect(allMailTally(wrapper)).toContain("7"); // 4 + 3, Trash's 9 ignored
  });

  it("an SSE event with a divergent number never overrides the rail", async () => {
    const wrapper = mountRail();
    const mail = useMailStore();
    mail.lastMailEvent = {
      unread: 999,
      previous: 4,
      ts: new Date().toISOString(),
      isHello: true,
    };
    await wrapper.vm.$nextTick();
    expect(allMailTally(wrapper)).toContain("7");
  });

  it("follows local reconciliation after read toggles", async () => {
    const wrapper = mountRail();
    const accounts = useAccountsStore();
    accounts.foldersByAccount["acc-1"]![0]!.unread = 1; // 3 read locally
    await wrapper.vm.$nextTick();
    expect(allMailTally(wrapper)).toContain("4"); // 1 + 3
  });
});
