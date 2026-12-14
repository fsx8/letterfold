/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import type { Folder } from "../src/api/types";
import {
  folderToken,
  messageUrl,
  normalizeRouteState,
  parseUrl,
  resolveFolderToken,
  searchUrl,
  tokenMapFromFolders,
  urlForState,
  viewPath,
} from "../src/composables/links";

/** WP 2.1: the URL codec — token round-trips, collision fallback, and the
 *  boot parse of every URL shape (root, folder, message, search, views). */

function folder(path: string, accountId = "account1"): Folder {
  return {
    path,
    name: path,
    kind: "folder",
    accountId,
    total: 0,
    unread: 0,
    depth: 0,
    favorite: false,
  };
}

describe("folderToken codec", () => {
  it("yields 8-char base36 tokens, deterministic per URI", () => {
    const paths = [
      "imap://ada%40wernerstudio.de@mail.example/INBOX",
      "imap://ada%40wernerstudio.de@mail.example/Archive/2025",
      "imap://vorstand%40feldverein.org@mail.example/Rechnungen",
    ];
    for (const path of paths) {
      const token = folderToken(path);
      expect(token).toMatch(/^[0-9a-z]{8}$/);
      expect(folderToken(path)).toBe(token); // deterministic across calls
    }
  });

  it("maps distinct folder URIs to distinct tokens (realistic corpus)", () => {
    const paths = Array.from(
      { length: 200 },
      (_, i) => `imap://user@mail.example/Ordner-${i}`,
    );
    const tokens = new Set(paths.map(folderToken));
    expect(tokens.size).toBe(paths.length);
  });

  it("survives unicode and odd characters", () => {
    const token = folderToken(
      "imap://user@mail.example/Versicherung/Änderungen",
    );
    expect(token).toMatch(/^[0-9a-z]{8}$/);
    expect(
      folderToken("imap://user@mail.example/Versicherung/Änderungen"),
    ).toBe(token);
  });
});

describe("token map + resolution", () => {
  const folders = [
    folder("imap://a@mail.example/INBOX"),
    folder("imap://a@mail.example/Sent"),
    folder("imap://b@mail.example/INBOX", "account2"),
  ];

  it("resolves every known folder and keeps the map one-to-one", () => {
    const map = tokenMapFromFolders(folders);
    expect(map.size).toBe(3);
    for (const path of folders.map((f) => f.path)) {
      expect(resolveFolderToken(map, folderToken(path))).toBe(path);
    }
  });

  it("falls back to null on a miss — the caller falls back to All mail silently", () => {
    const map = tokenMapFromFolders(folders);
    expect(resolveFolderToken(map, "zzzzzzzz")).toBeNull();
    expect(resolveFolderToken(map, "00000000")).toBeNull();
  });

  it("duplicate paths fold into one entry; first insertion wins a collision", () => {
    const map = tokenMapFromFolders([
      folder("imap://a@mail.example/INBOX"),
      folder("imap://a@mail.example/INBOX"),
    ]);
    expect(map.size).toBe(1);
    expect(map.get(folderToken("imap://a@mail.example/INBOX"))).toBe(
      "imap://a@mail.example/INBOX",
    );
  });
});

describe("URL shapes", () => {
  const folderPath = "imap://ada%40wernerstudio.de@mail.example/INBOX";

  it("builds the view paths", () => {
    expect(viewPath("mail")).toBe("/");
    expect(viewPath("contacts")).toBe("/contacts");
    expect(viewPath("agenda")).toBe("/agenda");
    expect(viewPath("settings")).toBe("/settings");
  });

  it("builds folder, message and search URLs from resolved state", () => {
    expect(urlForState({ view: "mail", folderPath })).toBe(
      folderUrlShape(folderPath),
    );
    expect(urlForState({ view: "mail", folderPath, messageId: "m-101" })).toBe(
      messageUrl(folderToken(folderPath), "m-101"),
    );
    expect(urlForState({ view: "mail", q: "from:a b" })).toBe(
      searchUrl("from:a b"),
    );
    expect(urlForState({ view: "contacts" })).toBe("/contacts");
    expect(urlForState({})).toBe("/");
  });

  function folderUrlShape(path: string): string {
    return `/f/${folderToken(path)}`;
  }

  it("encodes query text safely (operators, quotes, unicode)", () => {
    const url = urlForState({
      view: "mail",
      q: 'subject:"Logo refresh" participant:@example.de',
    });
    expect(url).toContain("/search?q=");
    expect(url).not.toContain('"');
    expect(url).not.toContain(" ");
  });
});

describe("parseUrl — boot parse of all shapes", () => {
  it("parses the root, the views, and unknown paths as the register", () => {
    expect(parseUrl("/", "")).toEqual({
      view: "mail",
      folderToken: null,
      messageId: null,
      q: null,
    });
    expect(parseUrl("/contacts", "")).toEqual({
      view: "contacts",
      folderToken: null,
      messageId: null,
      q: null,
    });
    expect(parseUrl("/agenda", "")).toEqual({
      view: "agenda",
      folderToken: null,
      messageId: null,
      q: null,
    });
    expect(parseUrl("/settings", "")).toEqual({
      view: "settings",
      folderToken: null,
      messageId: null,
      q: null,
    });
    // A stale bookmark or foreign path degrades to the register root.
    expect(parseUrl("/some/old/path", "")).toEqual({
      view: "mail",
      folderToken: null,
      messageId: null,
      q: null,
    });
  });

  it("parses folder and message URLs", () => {
    const token = folderToken("imap://a@mail.example/INBOX");
    expect(parseUrl(`/f/${token}`, "")).toEqual({
      view: "mail",
      folderToken: token,
      messageId: null,
      q: null,
    });
    expect(parseUrl(`/f/${token}/m-101`, "")).toEqual({
      view: "mail",
      folderToken: token,
      messageId: "m-101",
      q: null,
    });
    // Encoded ids decode back.
    expect(parseUrl(`/f/${token}/id%20with%20space`, "")).toEqual({
      view: "mail",
      folderToken: token,
      messageId: "id with space",
      q: null,
    });
  });

  it("parses the search shape with the query intact", () => {
    const parsed = parseUrl(
      "/search",
      `?q=${encodeURIComponent('from:"a b" participant:@x.de')}`,
    );
    expect(parsed.view).toBe("mail");
    expect(parsed.folderToken).toBeNull();
    expect(parsed.q).toBe('from:"a b" participant:@x.de');
  });

  it("round-trips urlForState → parseUrl for the folder and message shapes", () => {
    const folderPath = "imap://ada%40wernerstudio.de@mail.example/Archive/2025";
    const folderUrl = urlForState({ view: "mail", folderPath });
    const parsedFolder = parseUrl(folderUrl, "");
    expect(parsedFolder.view).toBe("mail");
    expect(
      resolveFolderToken(
        tokenMapFromFolders([folder(folderPath)]),
        parsedFolder.folderToken!,
      ),
    ).toBe(folderPath);

    const messageUrl = urlForState({
      view: "mail",
      folderPath,
      messageId: "m-42",
    });
    const parsedMessage = parseUrl(messageUrl, "");
    expect(parsedMessage.messageId).toBe("m-42");
    expect(
      resolveFolderToken(
        tokenMapFromFolders([folder(folderPath)]),
        parsedMessage.folderToken!,
      ),
    ).toBe(folderPath);

    const q = "from:a subject:b";
    const searchShape = urlForState({ view: "mail", q });
    expect(parseUrl("/search", searchShape.slice("/search".length)).q).toBe(q);
  });
});

describe("normalizeRouteState — validated history.state reads", () => {
  it("rejects garbage and empty objects", () => {
    expect(normalizeRouteState(null)).toBeNull();
    expect(normalizeRouteState("mail")).toBeNull();
    expect(normalizeRouteState(42)).toBeNull();
    expect(normalizeRouteState({})).toBeNull();
    expect(normalizeRouteState({ view: "banking" })).toBeNull(); // unknown view dropped → empty
  });

  it("keeps the known fields and ignores the rest", () => {
    expect(
      normalizeRouteState({
        view: "mail",
        folderPath: null,
        messageId: "m-1",
        q: "x",
        viaMessage: true,
        junk: 1,
      }),
    ).toEqual({
      view: "mail",
      folderPath: null,
      messageId: "m-1",
      q: "x",
      viaMessage: true,
    });
    // viaMessage only survives as true (honest flag, never a lie).
    expect(normalizeRouteState({ view: "mail", viaMessage: false })).toEqual({
      view: "mail",
    });
    expect(
      normalizeRouteState({ folderPath: "imap://a@mail.example/INBOX" }),
    ).toEqual({
      folderPath: "imap://a@mail.example/INBOX",
    });
  });
});
