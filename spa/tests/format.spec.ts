/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import {
  byteSize,
  clockTime,
  fullDate,
  initials,
  listDate,
  parseAddress,
  senderName,
} from "../src/composables/format";

/**
 * Display-format pure logic the sender/avatar/list surfaces lean on.
 * parseAddress/initials/byteSize are locale-free and pinned exactly;
 * the Intl-backed date helpers are pinned by branch (same-day vs weekday
 * vs day-month) rather than by locale-specific rendering.
 */

describe("parseAddress", () => {
  it("parses display-name and quoted forms", () => {
    expect(parseAddress("Ada Example <ada@example.de>")).toEqual({
      name: "Ada Example",
      email: "ada@example.de",
    });
    expect(parseAddress('"Ada Example" <ada@example.de>')).toEqual({
      name: "Ada Example",
      email: "ada@example.de",
    });
  });

  it("falls back to the address as the name when no name is given", () => {
    expect(parseAddress("<ada@example.de>")).toEqual({
      name: "ada@example.de",
      email: "ada@example.de",
    });
    expect(parseAddress("  ada@example.de  ")).toEqual({
      name: "ada@example.de",
      email: "ada@example.de",
    });
  });

  it("keeps bare non-address text as the name with an empty email", () => {
    expect(parseAddress("Ada")).toEqual({ name: "Ada", email: "" });
    expect(parseAddress("Ada <>")).toEqual({ name: "Ada <>", email: "" });
  });

  it("never trusts empty input", () => {
    expect(parseAddress("")).toEqual({ name: "(unknown)", email: "" });
    expect(parseAddress("   ")).toEqual({ name: "(unknown)", email: "" });
    expect(senderName("<ada@example.de>")).toBe("ada@example.de");
  });
});

describe("initials", () => {
  it("takes the first letters of the first two parts", () => {
    expect(initials("Ada Example")).toBe("AE");
    expect(initials("Jean-Luc Picard")).toBe("JL");
    expect(initials("ada@example.de")).toBe("AE");
  });

  it("uses two characters for a single part", () => {
    expect(initials("Ada")).toBe("AD");
    expect(initials("x")).toBe("X");
  });

  it("keeps unicode letters and digits, strips punctuation", () => {
    expect(initials("Ömer Yilmaz")).toBe("ÖY");
    expect(initials("123")).toBe("12");
    expect(initials("A! B?")).toBe("AB");
  });

  it("falls back to ? when nothing usable remains", () => {
    expect(initials("")).toBe("?");
    expect(initials("!!!")).toBe("?");
  });
});

describe("byteSize", () => {
  it("formats bytes, kB (one decimal under 10), and MB", () => {
    expect(byteSize(0)).toBe("0 B");
    expect(byteSize(512)).toBe("512 B");
    expect(byteSize(1023)).toBe("1023 B");
    expect(byteSize(1024)).toBe("1.0 kB");
    expect(byteSize(1536)).toBe("1.5 kB");
    expect(byteSize(10240)).toBe("10 kB");
    expect(byteSize(1024 * 1024)).toBe("1.0 MB");
    expect(byteSize(Math.round(2.4 * 1024 * 1024))).toBe("2.4 MB");
  });

  it("renders nothing for missing or non-finite sizes", () => {
    expect(byteSize(undefined)).toBe("");
    expect(byteSize(Number.NaN)).toBe("");
    expect(byteSize(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("date branches", () => {
  const now = new Date(2026, 11, 15, 12, 0);
  const iso = (d: Date) => d.toISOString();

  it("listDate: same day → clock time, <6 days → weekday, older → day-month", () => {
    const sameDay = new Date(2026, 11, 15, 9, 30);
    expect(listDate(iso(sameDay), now)).toMatch(/^\d{1,2}:\d{2}(\s?[AP]M)?$/i);

    const threeDaysAgo = new Date(2026, 11, 12, 9, 30);
    expect(listDate(iso(threeDaysAgo), now)).toBe(
      new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(
        threeDaysAgo,
      ),
    );

    const older = new Date(2026, 10, 1, 9, 30);
    expect(listDate(iso(older), now)).toBe(
      new Intl.DateTimeFormat(undefined, {
        day: "numeric",
        month: "short",
      }).format(older),
    );
  });

  it("listDate/clockTime render empty for garbage input", () => {
    expect(listDate("not-a-date", now)).toBe("");
    expect(listDate("", now)).toBe("");
    expect(clockTime("not-a-date")).toBe("");
  });

  it("fullDate returns the raw string for unparseable input, a stamp otherwise", () => {
    expect(fullDate("not-a-date")).toBe("not-a-date");
    expect(fullDate(iso(new Date(2026, 11, 15, 9, 30)))).toMatch(/2026/);
  });
});
