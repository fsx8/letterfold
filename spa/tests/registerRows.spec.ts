/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import type { MessageSummary } from "../src/api/types";
import { bucketOf, groupedRegisterRows } from "../src/composables/registerRows";

/** WP 2.3: date-divider row pipeline — bucket boundaries, key stability
 *  across appends, and the index mapping the scrollToIndex watcher uses. */

function summary(id: string, date: string, read = true): MessageSummary {
  return {
    id,
    folderPath: "imap://demo@mail.example/INBOX",
    subject: `Subject ${id}`,
    author: "Ada Example <ada@example.de>",
    recipients: "ada@example.de",
    ccList: "",
    date,
    read,
    flagged: false,
    tags: [],
    preview: "",
  };
}

/** A fixed "now": 2026-11-25, a Wednesday, 12:00 local. */
function now(): Date {
  return new Date(2026, 10, 25, 12, 0, 0);
}

describe("bucketOf (WP 2.3)", () => {
  it("buckets the local day boundaries honestly", () => {
    const base = now();
    expect(bucketOf(new Date(2026, 10, 25, 0, 1).toISOString(), base)).toBe(
      "today",
    );
    expect(bucketOf(new Date(2026, 10, 25, 23, 59).toISOString(), base)).toBe(
      "today",
    );
    expect(bucketOf(new Date(2026, 10, 24, 23, 59).toISOString(), base)).toBe(
      "yesterday",
    );
    expect(bucketOf(new Date(2026, 10, 24, 0, 0).toISOString(), base)).toBe(
      "yesterday",
    );
    // Six days back is still "this week"; seven is "earlier".
    expect(bucketOf(new Date(2026, 10, 19, 12, 0).toISOString(), base)).toBe(
      "week",
    );
    expect(bucketOf(new Date(2026, 10, 18, 12, 0).toISOString(), base)).toBe(
      "earlier",
    );
    expect(bucketOf(new Date(2025, 0, 1).toISOString(), base)).toBe("earlier");
  });

  it("degrades an unparseable date to 'earlier' — never a bogus label", () => {
    expect(bucketOf("not-a-date", now())).toBe("earlier");
  });
});

describe("groupedRegisterRows (WP 2.3)", () => {
  it("alternates dividers and messages, newest bucket first", () => {
    const rows = groupedRegisterRows(
      [
        summary("m-1", new Date(2026, 10, 25, 9, 0).toISOString()),
        summary("m-2", new Date(2026, 10, 25, 8, 0).toISOString()),
        summary("m-3", new Date(2026, 10, 24, 8, 0).toISOString()),
        summary("m-4", new Date(2026, 10, 20, 8, 0).toISOString()),
        summary("m-5", new Date(2026, 9, 2, 8, 0).toISOString()),
      ],
      now(),
    );
    expect(rows.map((r) => r.kind)).toEqual([
      "divider",
      "message",
      "message",
      "divider",
      "message",
      "divider",
      "message",
      "divider",
      "message",
    ]);
    const labels = rows
      .filter((r) => r.kind === "divider")
      .map((r) => (r as { label: string }).label);
    expect(labels).toEqual(["Today", "Yesterday", "This week", "Earlier"]);
  });

  it("carries the ORIGINAL messages index on every message row", () => {
    const messages = [
      summary("m-1", new Date(2026, 10, 25, 9, 0).toISOString()),
      summary("m-2", new Date(2026, 10, 20, 8, 0).toISOString()),
      summary("m-3", new Date(2025, 0, 2, 8, 0).toISOString()),
    ];
    const rows = groupedRegisterRows(messages, now());
    const indexes = rows
      .filter((r) => r.kind === "message")
      .map((r) => (r as { index: number }).index);
    expect(indexes).toEqual([0, 1, 2]);
  });

  it("keys stay stable when loadMore appends older entries", () => {
    const page1 = [
      summary("m-1", new Date(2026, 10, 25, 9, 0).toISOString()),
      summary("m-2", new Date(2026, 10, 24, 8, 0).toISOString()),
    ];
    const page2 = [
      ...page1,
      summary("m-3", new Date(2025, 0, 2, 8, 0).toISOString()),
    ];
    const keysOf = (rows: ReturnType<typeof groupedRegisterRows>) =>
      rows.map((r) =>
        r.kind === "divider" ? `d:${r.key}` : `m:${r.summary.id}`,
      );
    const first = keysOf(groupedRegisterRows(page1, now()));
    const second = keysOf(groupedRegisterRows(page2, now()));
    // Every key of the first page keeps its position — the virtualizer's
    // measureElement reuse depends on it.
    expect(second.slice(0, first.length)).toEqual(first);
    expect(second).toEqual([...first, "d:earlier", "m:m-3"]);
  });

  it("an empty page yields no rows (no floating divider)", () => {
    expect(groupedRegisterRows([], now())).toEqual([]);
  });

  it("a single bucket yields exactly one divider", () => {
    const rows = groupedRegisterRows(
      [
        summary("m-1", new Date(2026, 10, 25, 9, 0).toISOString()),
        summary("m-2", new Date(2026, 10, 25, 8, 0).toISOString()),
      ],
      now(),
    );
    expect(rows.filter((r) => r.kind === "divider")).toHaveLength(1);
  });
});
