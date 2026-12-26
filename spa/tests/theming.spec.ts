/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_THEMES,
  LETTERFOLD_THEMES,
  THEME_GROUPS,
  resolveThemeId,
  themeEntry,
} from "../src/theming";

/**
 * The theme registry is the single source the README's "37 themes" claim
 * rests on — pin the count, uniqueness, and the system-resolution rule so
 * a registry edit cannot silently drift from the docs (or double-register
 * an id, which would make two picker entries fight over one data-theme).
 */

describe("theme registry", () => {
  it("offers exactly 37 themes (README claim), all with unique ids", () => {
    expect(ALL_THEMES).toHaveLength(37);
    const ids = ALL_THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every entry carries a name and a light/dark scheme", () => {
    for (const theme of ALL_THEMES) {
      expect(theme.name.trim()).not.toBe("");
      expect(["light", "dark"]).toContain(theme.scheme);
    }
  });

  it("the two Letterfold identities lead the registry as their own group", () => {
    expect(LETTERFOLD_THEMES.map((t) => t.id)).toEqual([
      "letterfold-light",
      "letterfold-dark",
    ]);
    expect(LETTERFOLD_THEMES.map((t) => t.scheme)).toEqual(["light", "dark"]);
    expect(THEME_GROUPS[0]?.label).toBe("Letterfold");
    expect(THEME_GROUPS[0]?.entries).toEqual(LETTERFOLD_THEMES);
    for (const theme of LETTERFOLD_THEMES) {
      expect(ALL_THEMES).toContainEqual(theme);
    }
  });

  it("groups cover the whole registry exactly once", () => {
    const grouped = THEME_GROUPS.flatMap((g) => g.entries.map((t) => t.id));
    expect(grouped.sort()).toEqual(ALL_THEMES.map((t) => t.id).sort());
  });

  it("themeEntry resolves known ids and misses unknown ones", () => {
    expect(themeEntry("letterfold-dark")?.scheme).toBe("dark");
    expect(themeEntry("cupcake")?.scheme).toBe("light");
    expect(themeEntry("no-such-theme")).toBeUndefined();
    expect(themeEntry("")).toBeUndefined();
  });
});

describe("resolveThemeId", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes a concrete theme preference through unchanged", () => {
    expect(resolveThemeId("letterfold-dark")).toBe("letterfold-dark");
    expect(resolveThemeId("midnight")).toBe("midnight");
  });

  it("resolves system through prefers-color-scheme onto the Letterfold identities", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    expect(resolveThemeId("system")).toBe("letterfold-dark");
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(resolveThemeId("system")).toBe("letterfold-light");
  });
});
