/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import type { Account, Folder } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";

/** WP 2.10: the Archive resolution — per account, honest null when the
 *  account has none (the action then says so via the error toast). */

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
    {
      path: "acc-1/Archive",
      name: "Archive",
      kind: "archive",
      accountId: "acc-1",
      total: 30,
      unread: 0,
      depth: 0,
      favorite: false,
    },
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
    {
      path: "acc-2/Trash",
      name: "Trash",
      kind: "trash",
      accountId: "acc-2",
      total: 1,
      unread: 0,
      depth: 0,
      favorite: false,
    },
  ],
};

describe("archiveOfFolderPath (WP 2.10)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot(accountsSeed, folders);
  });

  it("resolves the owning account's Archive folder", () => {
    const accounts = useAccountsStore();
    const archive = accounts.archiveOfFolderPath("acc-1/INBOX");
    expect(archive?.path).toBe("acc-1/Archive");
    expect(archive?.kind).toBe("archive");
  });

  it("answers null when the account has no Archive — the honest error path", () => {
    const accounts = useAccountsStore();
    expect(accounts.archiveOfFolderPath("acc-2/INBOX")).toBeNull();
    expect(accounts.archiveOfFolderPath("nowhere/INBOX")).toBeNull();
  });
});
