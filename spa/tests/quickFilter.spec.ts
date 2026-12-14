/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import type { MessageSummary } from "../src/api/types";
import { filterPage, quickFilterActive } from "../src/composables/quickFilter";

/** WP 2.4: the loaded-page quick filter — substring hits across sender
 *  name/email, subject and preview; the paperclip keeps only known-true
 *  attachment rows (unknowns drop out). */

function row(partial: Partial<MessageSummary>): MessageSummary {
  return {
    id: partial.id ?? "m-1",
    folderPath: "imap://demo@mail.example/INBOX",
    subject: "",
    author: "",
    recipients: "",
    ccList: "",
    date: "2026-11-25T10:00:00Z",
    read: true,
    flagged: false,
    tags: [],
    preview: "",
    ...partial,
  };
}

const page: MessageSummary[] = [
  row({
    id: "m-1",
    author: "Mareike Sander <mareike@sander-bauhaus.de>",
    subject: "Logo refresh",
    preview: "Die neuen Entwürfe sind da",
  }),
  row({
    id: "m-2",
    author: "ada@example.de",
    subject: "Rechnung 24816",
    preview: "Anbei die Rechnung",
  }),
  row({
    id: "m-3",
    author: "Zeynep Aydın <zeynep@druckwerk-nk.de>",
    subject: "Druckfreigabe",
    preview: "Logo final",
    hasAttachments: true,
  }),
  row({
    id: "m-4",
    author: "GitHub <notifications@github.com>",
    subject: "[repo] PR merged",
    preview: "pushed to main",
    hasAttachments: false,
  }),
];

describe("filterPage (WP 2.4)", () => {
  it("matches the sender display name, case-insensitively", () => {
    const hits = filterPage(page, { text: "mareike", withAttachments: false });
    expect(hits.map((r) => r.id)).toEqual(["m-1"]);
  });

  it("matches the sender EMAIL when the name is bare", () => {
    expect(
      filterPage(page, { text: "ada@example", withAttachments: false }).map(
        (r) => r.id,
      ),
    ).toEqual(["m-2"]);
  });

  it("matches subject and preview fields", () => {
    expect(
      filterPage(page, { text: "rechnung", withAttachments: false }).map(
        (r) => r.id,
      ),
    ).toEqual(["m-2"]);
    expect(
      filterPage(page, { text: "entwürfe", withAttachments: false }).map(
        (r) => r.id,
      ),
    ).toEqual(["m-1"]);
  });

  it("the paperclip keeps only hasAttachments === true — unknowns drop out", () => {
    const unknown = row({ id: "m-5", subject: "no flag at all" });
    const hits = filterPage([...page, unknown], {
      text: "",
      withAttachments: true,
    });
    expect(hits.map((r) => r.id)).toEqual(["m-3"]); // m-4 is false, m-5 unknown
  });

  it("text and paperclip combine; empty state passes everything through", () => {
    expect(
      filterPage(page, { text: "logo", withAttachments: true }).map(
        (r) => r.id,
      ),
    ).toEqual(["m-3"]);
    expect(filterPage(page, { text: "", withAttachments: false })).toHaveLength(
      page.length,
    );
  });

  it("quickFilterActive reflects either lever", () => {
    expect(quickFilterActive({ text: "", withAttachments: false })).toBe(false);
    expect(quickFilterActive({ text: "  ", withAttachments: false })).toBe(
      false,
    );
    expect(quickFilterActive({ text: "a", withAttachments: false })).toBe(true);
    expect(quickFilterActive({ text: "", withAttachments: true })).toBe(true);
  });
});
