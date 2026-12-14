/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import type { MessageSummary } from "../src/api/types";
import { diffArrivals } from "../src/stores/mail";

/** WP 2.11: the arrival diff — new unread ids accumulate (deduped), read
 *  arrivals never count, and already-present ids are not arrivals. */

function row(id: string, read: boolean): MessageSummary {
  return {
    id,
    folderPath: "imap://demo@mail.example/INBOX",
    subject: id,
    author: "Ada Example <ada@example.de>",
    recipients: "",
    ccList: "",
    date: "2026-11-25T10:00:00Z",
    read,
    flagged: false,
    tags: [],
    preview: "",
  };
}

describe("diffArrivals (WP 2.11)", () => {
  it("counts new UNREAD ids only", () => {
    const before = [row("a", true)];
    const after = [row("new-1", false), row("new-2", true), before[0]!];
    expect(diffArrivals(before, after, [])).toEqual(["new-1"]);
  });

  it("dedups across refreshes — a pending id is never counted twice", () => {
    const before = [row("a", true)];
    const after = [row("new-1", false), before[0]!];
    const first = diffArrivals(before, after, []);
    expect(
      diffArrivals(
        [row("a", true)],
        [row("new-1", false), row("a", true)],
        first,
      ),
    ).toEqual(first);
  });

  it("already-present ids never become arrivals, even when unread", () => {
    const page = [row("a", false), row("b", false)];
    expect(diffArrivals(page, page, [])).toEqual([]);
  });

  it("keeps the accumulated set across an empty diff", () => {
    const pending = ["x"];
    expect(diffArrivals([row("a", true)], [row("a", true)], pending)).toEqual([
      "x",
    ]);
  });
});
