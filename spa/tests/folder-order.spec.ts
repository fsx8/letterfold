/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import type { Folder } from "../src/api/types";
import { compareFolders, sortFolders } from "../src/composables/folderOrder";

/**
 * Owner feedback items 2 + 4 (2026-11-26): folders sorted "randomly"
 * (server order). Classic ordering instead — specials first (inbox,
 * drafts, sent, outbox, archive), then ALL custom folders alphabetically
 * (case-insensitive), then junk and trash LAST; the Discarded section
 * folds back into the list as ordinary bottom rows. The same comparator
 * orders the move picker's groups.
 */

function folder(
  path: string,
  name: string,
  kind: Folder["kind"],
  depth = 0,
): Folder {
  return {
    path,
    name,
    kind,
    accountId: "a1",
    total: 0,
    unread: 0,
    depth,
    favorite: false,
  };
}

const SCHEME = "imap://user@example.org/";

describe("sortFolders — the classic order", () => {
  it("specials first in the fixed priority, custom alphabetically, junk/trash last", () => {
    const sorted = sortFolders([
      folder(`${SCHEME}Papierkorb`, "Papierkorb", "trash", 0),
      folder(`${SCHEME}Projekte`, "Projekte", "folder", 0),
      folder(`${SCHEME}Spam`, "Spam", "junk", 0),
      folder(`${SCHEME}Gesendet`, "Gesendet", "sent", 0),
      folder(`${SCHEME}INBOX`, "INBOX", "inbox", 0),
      folder(`${SCHEME}altes zeug`, "altes zeug", "archive", 0),
      folder(`${SCHEME}Entwürfe`, "Entwürfe", "drafts", 0),
      folder(`${SCHEME}Arbeit`, "Arbeit", "folder", 0),
      folder(`${SCHEME}Ausgang`, "Ausgang", "outbox", 0),
    ]);
    expect(sorted.map((f) => f.name)).toEqual([
      "INBOX",
      "Entwürfe",
      "Gesendet",
      "Ausgang",
      "altes zeug",
      "Arbeit",
      "Projekte",
      "Spam",
      "Papierkorb",
    ]);
  });

  it("custom folders sort case-insensitively", () => {
    const sorted = sortFolders([
      folder(`${SCHEME}projekte`, "projekte", "folder", 0),
      folder(`${SCHEME}Arbeit`, "Arbeit", "folder", 0),
      folder(`${SCHEME}Beratung`, "Beratung", "folder", 0),
    ]);
    expect(sorted.map((f) => f.name)).toEqual([
      "Arbeit",
      "Beratung",
      "projekte",
    ]);
  });

  it("junk and trash land at the BOTTOM even when the server nests them", () => {
    const root = folder(`${SCHEME}[Google Mail]`, "[Google Mail]", "folder", 0);
    const sorted = sortFolders([
      folder(`${SCHEME}[Google Mail]/Papierkorb`, "Papierkorb", "trash", 1),
      root,
      folder(`${SCHEME}[Google Mail]/Wichtig`, "Wichtig", "folder", 1),
      folder(`${SCHEME}INBOX`, "INBOX", "inbox", 0),
      folder(`${SCHEME}[Google Mail]/Spam`, "Spam", "junk", 1),
      folder(
        `${SCHEME}[Google Mail]/Alle Nachrichten`,
        "Alle Nachrichten",
        "folder",
        1,
      ),
    ]);
    expect(sorted.map((f) => f.name)).toEqual([
      "INBOX",
      "[Google Mail]",
      "Alle Nachrichten",
      "Wichtig",
      "Spam",
      "Papierkorb",
    ]);
  });

  it("a subtree stays coherent: children follow their parent root", () => {
    const sorted = sortFolders([
      folder(`${SCHEME}Projekte/2027`, "2027", "folder", 1),
      folder(`${SCHEME}Arbeit`, "Arbeit", "folder", 0),
      folder(`${SCHEME}Projekte`, "Projekte", "folder", 0),
      folder(`${SCHEME}Projekte/Alt`, "Alt", "folder", 1),
    ]);
    expect(sorted.map((f) => f.name)).toEqual([
      "Arbeit",
      "Projekte",
      "2027",
      "Alt",
    ]);
  });

  it("drafts before sent before archive (the owner's fixed priority)", () => {
    const sorted = sortFolders([
      folder(`${SCHEME}Archiv`, "Archiv", "archive", 0),
      folder(`${SCHEME}Gesendet`, "Gesendet", "sent", 0),
      folder(`${SCHEME}Entwürfe`, "Entwürfe", "drafts", 0),
    ]);
    expect(sorted.map((f) => f.kind)).toEqual(["drafts", "sent", "archive"]);
  });

  it("does not mutate the input array", () => {
    const input = [
      folder(`${SCHEME}Papierkorb`, "Papierkorb", "trash", 0),
      folder(`${SCHEME}INBOX`, "INBOX", "inbox", 0),
    ];
    const snapshot = [...input];
    sortFolders(input);
    expect(input.map((f) => f.name)).toEqual(snapshot.map((f) => f.name));
  });
});

describe("compareFolders — the shared comparator (rail + move picker)", () => {
  it("agrees with sortFolders pairwise (the picker groups use it directly)", () => {
    const folders = [
      folder(`${SCHEME}Papierkorb`, "Papierkorb", "trash", 0),
      folder(`${SCHEME}INBOX`, "INBOX", "inbox", 0),
      folder(`${SCHEME}Arbeit`, "Arbeit", "folder", 0),
    ];
    const sorted = sortFolders(folders);
    for (let i = 0; i < sorted.length - 1; i++) {
      expect(compareFolders(sorted[i]!, sorted[i + 1]!)).toBeLessThanOrEqual(0);
    }
  });
});
