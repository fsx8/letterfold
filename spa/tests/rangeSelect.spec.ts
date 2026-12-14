/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import type { MessageSummary } from "../src/api/types";
import { rangeIds, useMailStore } from "../src/stores/mail";

/** WP 2.7: shift-click range selection — the pure window, the anchor
 *  lifecycle, and the union semantics (shift-clicks never move the anchor). */

function row(id: string): MessageSummary {
  return {
    id,
    folderPath: "imap://demo@mail.example/INBOX",
    subject: id,
    author: "Ada Example <ada@example.de>",
    recipients: "",
    ccList: "",
    date: "2026-11-25T10:00:00Z",
    read: true,
    flagged: false,
    tags: [],
    preview: "",
  };
}

const page = [row("a"), row("b"), row("c"), row("d"), row("e")];

describe("rangeIds (WP 2.7)", () => {
  it("answers the inclusive window in page order, both directions", () => {
    expect(rangeIds(page, "a", "c")).toEqual(["a", "b", "c"]);
    expect(rangeIds(page, "d", "b")).toEqual(["b", "c", "d"]);
    expect(rangeIds(page, "c", "c")).toEqual(["c"]);
  });

  it("degrades honestly when an endpoint is missing", () => {
    expect(rangeIds(page, "zz", "d")).toEqual(["d"]); // unknown anchor → target alone
    expect(rangeIds(page, "b", "zz")).toEqual([]); // unknown target → nothing
  });
});

describe("store range selection (WP 2.7)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function storeWithPage() {
    const mail = useMailStore();
    mail.messages = [...page];
    return mail;
  }

  it("every plain check re-anchors; exitSelectMode clears the anchor", () => {
    const mail = storeWithPage();
    expect(mail.selectAnchorId).toBeNull();
    mail.toggleChecked("b");
    expect(mail.selectAnchorId).toBe("b");
    mail.toggleChecked("d");
    expect(mail.selectAnchorId).toBe("d");
    mail.exitSelectMode();
    expect(mail.selectAnchorId).toBeNull();
    expect(mail.checkedIds).toEqual([]);
  });

  it("checkRange unions the window into an existing selection and pins selectMode", () => {
    const mail = storeWithPage();
    mail.toggleSelectMode();
    mail.toggleChecked("a");
    mail.checkRange("d"); // anchor a → a..d
    expect(mail.checkedIds).toEqual(["a", "b", "c", "d"]);
    expect(mail.selectMode).toBe(true);
  });

  it("shift-clicks never move the anchor (continuation semantics)", () => {
    const mail = storeWithPage();
    mail.toggleChecked("b"); // anchor = b
    mail.checkRange("e"); // b..e
    expect(mail.selectAnchorId).toBe("b"); // unchanged
    mail.checkRange("a"); // a..b unioned — extends the other way
    expect(mail.checkedIds).toEqual(["a", "b", "c", "d", "e"]);
    expect(mail.selectAnchorId).toBe("b");
  });

  it("a range without an anchor falls back to a single toggle", () => {
    const mail = storeWithPage();
    mail.checkRange("c");
    expect(mail.checkedIds).toEqual(["c"]);
    expect(mail.selectAnchorId).toBe("c"); // checkRange fell through to toggleChecked
  });
});
