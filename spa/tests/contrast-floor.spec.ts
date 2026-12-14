/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Review #13 (2026-11-28): the meta-text ink floor. The light theme's
 * quiet text lived at `text-base-content/55` — measured 3.6:1 against the
 * paper grounds, below the 4.5:1 AA floor for normal text at agate sizes.
 * The floor moved to /65 for TEXT (icons may stay at /55); this spec pins
 * the arithmetic against the real theme tokens in style.css so the floor
 * cannot silently regress.
 *
 * Model: Tailwind's `text-base-content/65` is the ink alpha-composited
 * over the surface; channel-wise sRGB compositing reproduces the
 * reviewer's live DOM measurements (/55 → 3.58–3.64, /60 → ~4.2,
 * /65 → ~4.8–5.0) to within a hundredth.
 *
 * Second edition (2026-11-30): the meta floor moved from 11.5px to 12px —
 * 12px is still normal text (AA 4.5:1 applies; the large-text exception
 * starts at 18.66px bold). The new canvas ground (`--color-canvas`) is a
 * third light surface text can sit on, so it joins the pinned grounds.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** sRGB channel → linear. */
function linear(channel: number): number {
  const v = channel / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)!);
  return (
    0.2126 * linear(c[0]!) + 0.7152 * linear(c[1]!) + 0.0722 * linear(c[2]!)
  );
}

/** Ink at alpha `a` over a light ground (channel-wise composite). */
function composite(fg: string, bg: string, a: number): string {
  return (
    "#" +
    [1, 3, 5]
      .map((i) =>
        Math.round(
          parseInt(fg.slice(i, i + 2), 16)! * a +
            parseInt(bg.slice(i, i + 2), 16)! * (1 - a),
        ),
      )
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
  );
}

function contrast(a: string, b: string): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/** The two tokens a text color sits on in the light identity. */
function lightThemeTokens(): {
  ink: string;
  paper: string;
  ground: string;
  canvas: string;
} {
  const css = readFileSync(join(__dirname, "../src/style.css"), "utf-8");
  const block = css.slice(
    css.indexOf('name: "letterfold-light"'),
    css.indexOf('name: "letterfold-dark"'),
  );
  const token = (name: string) => {
    const m = block.match(new RegExp(`--color-${name}: (#[0-9a-f]{6})`));
    if (!m)
      throw new Error(
        `token --color-${name} not found in the letterfold-light block`,
      );
    return m[1]!;
  };
  // the canvas lives in :root (theme-independent, dark remaps by selector)
  const canvasMatch = css.match(/--color-canvas: (#[0-9a-f]{6})/);
  if (!canvasMatch)
    throw new Error("token --color-canvas not found in style.css :root");
  return {
    ink: token("base-content"),
    paper: token("base-100"),
    ground: token("base-200"),
    canvas: canvasMatch[1]!,
  };
}

describe("contrast floor (review #13)", () => {
  const { ink, paper, ground, canvas } = lightThemeTokens();

  it("reads the real light-theme tokens from style.css", () => {
    expect(ink).toMatch(/^#[0-9a-f]{6}$/);
    expect(paper).toMatch(/^#[0-9a-f]{6}$/);
    expect(canvas).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("the /65 text floor passes AA (≥ 4.5:1) over paper, base-200 and the canvas", () => {
    expect(contrast(composite(ink, paper, 0.65), paper)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(
      contrast(composite(ink, ground, 0.65), ground),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(composite(ink, canvas, 0.65), canvas),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("the retired /55 floor fails AA — why the floor moved (pinned)", () => {
    expect(contrast(composite(ink, paper, 0.55), paper)).toBeLessThan(4.5);
    expect(contrast(composite(ink, ground, 0.55), ground)).toBeLessThan(4.5);
  });

  it(".agate's 66% ink passes AA (the agate meta line keeps its own floor)", () => {
    expect(contrast(composite(ink, paper, 0.66), paper)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(
      contrast(composite(ink, ground, 0.66), ground),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("components no longer carry /55 or /60 on text (icons excepted)", () => {
    // A cheap tripwire: count text usages in the components. IconGlyph
    // elements may keep /55; everything else must sit at /65 or higher.
    const { readdirSync, statSync } = require("node:fs") as {
      readdirSync: (p: string) => string[];
      statSync: (p: string) => { isDirectory(): boolean };
    };
    const root = join(__dirname, "../src/components");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.endsWith(".vue")) continue;
        const src = readFileSync(full, "utf-8");
        // strip every (multi-line) IconGlyph element before scanning
        const sansIcons = src.replace(/<IconGlyph\b[^>]*?\/>/gs, "");
        for (const m of sansIcons.matchAll(/text-base-content\/(?:55|60)\b/g)) {
          offenders.push(`${entry}: ${m[0]}`);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
