/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { createMockBackend } from "../src/api/mock-backend";
import type { ContactDetail } from "../src/api/types";
import { foldVcardLine, vcardOf } from "../src/composables/vcard";
import { useContactsStore } from "../src/stores/contacts";

/** WP 2.18: the vCard export — structure, escaping, RFC 6350 folding at
 *  75 octets, honest omission of empty fields — and the contacts store
 *  threading the addressBookId through the seam. */

function detail(partial: Partial<ContactDetail>): ContactDetail {
  return {
    id: "c-1",
    addressBookId: "book-1",
    displayName: "Brigitte Pietsch",
    email: "brigitte@example.de",
    organization: "Bauhaus Medien GmbH",
    firstName: "Brigitte",
    lastName: "Pietsch",
    emails: [{ type: "primary", value: "brigitte@example.de" }],
    phones: [{ type: "cell", value: "+49 170 1234567" }],
    addresses: [{ type: "home", value: "Feldstraße 12, 12043 Berlin" }],
    title: "Geschäftsführung",
    note: "",
    birthday: "1978-03-14",
    addressBookName: "Collected",
    ...partial,
  };
}

describe("vcardOf (WP 2.18)", () => {
  it("builds a VERSION:4.0 card with the contract fields", () => {
    const card = vcardOf(detail({}));
    expect(card.startsWith("BEGIN:VCARD\r\n")).toBe(true);
    expect(card).toContain("VERSION:4.0");
    expect(card).toContain("FN:Brigitte Pietsch");
    expect(card).toContain("N:Pietsch;Brigitte;;;");
    expect(card).toContain("ORG:Bauhaus Medien GmbH");
    expect(card).toContain("TITLE:Geschäftsführung");
    expect(card).toContain("EMAIL;TYPE=INTERNET,PRIMARY:brigitte@example.de");
    expect(card).toContain("TEL;TYPE=VOICE,CELL:+49 170 1234567");
    expect(card).toContain("ADR;TYPE=HOME:;;Feldstraße 12\\, 12043 Berlin;;;;");
    expect(card).toContain("BDAY:1978-03-14");
    expect(card).toContain("UID:c-1");
    expect(card.endsWith("END:VCARD\r\n")).toBe(true);
  });

  it("escapes separators, commas and newlines in TEXT values", () => {
    const card = vcardOf(
      detail({
        organization: "Pietsch & Partner; GmbH",
        note: "line one\nline two, with; separators",
      }),
    );
    expect(card).toContain("ORG:Pietsch & Partner\\; GmbH");
    expect(card).toContain("NOTE:line one\\nline two\\, with\\; separators");
  });

  it("empty fields produce no lines — an export says exactly what is held", () => {
    const card = vcardOf(
      detail({
        organization: "",
        title: "",
        note: "",
        birthday: "",
        phones: [],
        addresses: [],
        emails: [],
      }),
    );
    expect(card).not.toContain("ORG:");
    expect(card).not.toContain("TITLE:");
    expect(card).not.toContain("NOTE:");
    expect(card).not.toContain("BDAY:");
    expect(card).not.toContain("TEL:");
    expect(card).not.toContain("ADR:");
    expect(card).toContain("FN:Brigitte Pietsch");
  });

  it("falls back through displayName → first+last → placeholder for FN", () => {
    expect(
      vcardOf(detail({ displayName: "", firstName: "A", lastName: "B" })),
    ).toContain("FN:A B");
    expect(
      vcardOf(detail({ displayName: "", firstName: "", lastName: "" })),
    ).toContain("FN:(unnamed)");
  });
});

describe("foldVcardLine (WP 2.18)", () => {
  it("leaves short lines alone", () => {
    expect(foldVcardLine("FN:Short Name")).toBe("FN:Short Name");
  });

  it("folds at 75 octets and unfolds losslessly", () => {
    const line = `NOTE:${"X".repeat(200)}`;
    const folded = foldVcardLine(line);
    const parts = folded.split("\r\n");
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
    }
    expect(folded.replaceAll("\r\n ", "")).toBe(line);
  });

  it("folds UTF-8 without splitting a multibyte character", () => {
    const line = `NOTE:${"ä".repeat(60)}`; // 120 octets
    const folded = foldVcardLine(line);
    for (const part of folded.split("\r\n")) {
      expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75);
    }
    expect(folded.replaceAll("\r\n ", "")).toBe(line);
    // Every continuation begins with exactly one space; no lone bytes.
    expect(folded).not.toMatch(/\r\n {2}/);
  });
});

describe("contacts store — the addressBookId thread (WP 2.18)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("the seam scopes the search when a book is pinned (and restores on All)", async () => {
    const backend = createMockBackend();
    const books = await backend.listAddressBooks();
    expect(books.length).toBeGreaterThan(1);
    const everyBook = await backend.searchContacts("", 0);
    const pinned = await backend.searchContacts("", 0, books[0]!.id);
    expect(pinned.contacts.length).toBeGreaterThan(0);
    expect(pinned.contacts.length).toBeLessThan(everyBook.contacts.length);
    expect(pinned.contacts.every((c) => c.addressBookId === books[0]!.id)).toBe(
      true,
    );
  });

  it("setBook re-runs the current query against the pinned book", async () => {
    const contacts = useContactsStore();
    await contacts.load();
    const total = contacts.contacts.length;
    expect(contacts.books.length).toBeGreaterThan(1);
    await contacts.setBook(contacts.books[0]!.id);
    expect(contacts.activeBook).toBe(contacts.books[0]!.id);
    expect(contacts.contacts.length).toBeLessThan(total);
    expect(
      contacts.contacts.every((c) => c.addressBookId === contacts.books[0]!.id),
    ).toBe(true);
    await contacts.setBook(null);
    expect(contacts.contacts.length).toBe(total);
  });
});
