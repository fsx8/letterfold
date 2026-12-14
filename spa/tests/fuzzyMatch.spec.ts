/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { fuzzyScore } from "../src/composables/fuzzyMatch";
import {
  actionItems,
  densityItems,
  fallbackItems,
  rankedItems,
  staticPool,
} from "../src/composables/paletteItems";

/** WP 2.21: the palette's scorer — word-start ANCHORING and a score FLOOR
 *  (review round 2, finding 5: "density" used to rank unrelated themes),
 *  plus the palette-level pins: the real pool ranks the density commands
 *  above the themes for "density", "garden" lands the Garden theme, and a
 *  no-match query falls back to the actions + a register search. */

describe("fuzzyScore (WP 2.21, round-2 anchoring)", () => {
  it("matches subsequences in order and rejects broken ones", () => {
    expect(fuzzyScore("inv", "Invoices")).toBeGreaterThan(0);
    expect(fuzzyScore("inx", "Inbox")).toBeGreaterThan(0); // i-n-x subsequence
    expect(fuzzyScore("xni", "Inbox")).toBe(-1); // out of order
    expect(fuzzyScore("zzz", "Inbox")).toBe(-1);
  });

  it("anchors on word starts — a mid-word first landing is noise, not a match", () => {
    // the round-2 tightening: the bare subsequence scorer used to wake
    // unrelated labels through mid-word fragments
    expect(fuzzyScore("arc", "Archive")).toBeGreaterThan(0); // prefix
    expect(fuzzyScore("arc", "Schallarchiv")).toBe(-1); // a…r…c inside a word
    expect(fuzzyScore("sea", "Seaside folder")).toBeGreaterThan(0); // prefix
    expect(fuzzyScore("sea", "Unseasonal")).toBe(-1); // s…e…a inside a word
    expect(fuzzyScore("density", "Theme: Garden")).toBe(-1); // the finding's case
    expect(fuzzyScore("density", "Theme: Lemonade")).toBe(-1);
    expect(fuzzyScore("density", "Theme: Letterfold Day")).toBe(-1);
    // a later WORD-START landing still matches
    expect(fuzzyScore("den", "Theme: Garden — dense hedges")).toBeGreaterThan(
      0,
    );
  });

  it("rewards contiguous runs over gaps", () => {
    const contiguous = fuzzyScore("fil", "Filing");
    const gapped = fuzzyScore("fil", "Fail");
    expect(contiguous).toBeGreaterThan(gapped);
    expect(gapped).toBeGreaterThan(0);
  });

  it("prefers shorter labels at equal match quality (tie behavior)", () => {
    const short = fuzzyScore("log", "Logo");
    const long = fuzzyScore("log", "Logo refresh — archived variants of 2025");
    expect(short).toBeGreaterThan(long);
  });

  it("drops scattered-luck totals below the score floor", () => {
    // a single mid-label word-start letter scores under MIN_SCORE — the
    // source contributes nothing (the palette must not list 30 themes for "d")
    expect(fuzzyScore("d", "Theme: Letterfold Day")).toBe(-1);
    expect(fuzzyScore("d", "Density: Compact")).toBeGreaterThan(0); // a real hit
  });

  it("is case-insensitive and unicode-safe", () => {
    expect(fuzzyScore("RECH", "Rechnung 24816")).toBeGreaterThan(0);
    expect(fuzzyScore("druck", "Druckfreigabe für die Banner")).toBeGreaterThan(
      0,
    );
    expect(fuzzyScore("übe", "Überweisung")).toBeGreaterThan(0);
  });

  it("an empty query matches everything neutrally (the landing page)", () => {
    expect(fuzzyScore("", "Anything")).toBe(0);
    expect(fuzzyScore("", "Else")).toBe(0);
  });
});

describe("palette ranking (round 2, finding 5 — the REAL pool)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("'density' surfaces the density commands above every theme", () => {
    const results = rankedItems(staticPool(), "density");
    const labels = results.map((r) => r.label);
    const firstTheme = labels.findIndex((l) => l.startsWith("Theme:"));
    const firstDensity = labels.findIndex((l) => l.startsWith("Density:"));
    expect(firstDensity).toBe(0); // Density: Comfortable tops the list
    expect(firstTheme === -1 || firstDensity < firstTheme).toBe(true); // themes rank below (or absent)
    expect(results.filter((r) => r.label.startsWith("Density:")).length).toBe(
      2,
    );
  });

  it("'garden' lands the Garden theme", () => {
    const results = rankedItems(staticPool(), "garden");
    expect(results[0]?.label).toBe("Theme: Garden");
  });

  it("theme rows do not render the kind twice (Theme: Light … light)", () => {
    const light = staticPool().find((i) => i.label === "Theme: Light");
    expect(light?.hint).toBe("");
    const garden = staticPool().find((i) => i.label === "Theme: Garden");
    expect(garden?.hint).toBe("light");
  });

  it("a no-match query falls back to the actions + a register search", () => {
    const needle = "zzzqv";
    expect(rankedItems(staticPool(), needle)).toHaveLength(0);
    const fallback = fallbackItems(needle);
    const actionCount = actionItems().filter(
      (i) => i.section === "Actions",
    ).length;
    expect(fallback).toHaveLength(actionCount + 1);
    expect(fallback.at(-1)?.label).toBe(`Search mail for “${needle}”`);
    expect(
      fallback.every((i) => i.section === "Actions" || i.section === "Search"),
    ).toBe(true);
  });

  it("density items exist as commands (the source the pin needs)", () => {
    const labels = densityItems().map((i) => i.label);
    expect(labels).toEqual(["Density: Comfortable", "Density: Compact"]);
  });
});
