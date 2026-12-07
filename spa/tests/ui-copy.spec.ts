import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * P3 item 10 (copy sweep): the register metaphor ("the Registrar") stays in
 * code and docs — never in UI copy. Every component template and every
 * toast string is scanned for the banned nouns; the allow-list carries the
 * few legitimate technical uses (file format names, the virtual-folder
 * "filed" search suffix wording is gone too — see the sweep).
 */

const COMPONENTS = join(__dirname, "../src/components");
const STORES = join(__dirname, "../src/stores");

/** Matches user-visible text: >text<, attribute="value" for title/aria-*/
/* label/placeholder/aria-* , and toast string literals in stores. */
const BANNED = /\b(entry|entries|register|record|filed)\b/i;

/** The few contexts where the words are legitimate (kept tiny + explicit). */
const ALLOW = [
  // <input> is an HTML element name, not our noun; these files carry none
  // of the banned nouns in USER-VISIBLE copy — whole-file exemptions would
  // rot, so this list stays literal-string-scoped.
  "record-sheet", // the CSS class of the reader surface (code, not copy)
];

function visibleTextOf(source: string): string[] {
  const out: string[] = [];
  // Only the template section carries user-visible copy.
  const template = source.match(/<template>([\s\S]*)<\/template>/)?.[1] ?? "";
  // strip comments
  const noComments = template
    .replace(/<!--[\s\S]*?-->/g, "");
  // interpolations are code, not copy — drop {{ … }}
  const noInterp = noComments.replace(/\{\{[\s\S]*?\}\}/g, " ");
  // visible text nodes
  for (const match of noInterp.matchAll(/>([^<>]+)</g)) {
    const text = match[1]!.trim();
    if (text) out.push(text);
  }
  // label-bearing attributes (aria-label, title, placeholder) — literal
  // values only; bound values (:attr="expr") are code
  for (const match of noInterp.matchAll(/(?:\s)(aria-label|title|placeholder)="([^"]*)"/g)) {
    out.push(match[2]!);
  }
  return out;
}

function toastStringsOf(source: string): string[] {
  const out: string[] = [];
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const match of code.matchAll(/toast\.(?:ok|err|okWithAction)\(\s*(`[^`]*`|"[^"]*"|'[^']*')/g)) {
    const literal = match[1]!;
    // strip template ${…} parts and quotes
    out.push(literal.replace(/\$\{[^}]*\}/g, " ").replace(/^[`"']|[`"']$/g, ""));
  }
  return out;
}

describe("ui copy sweep (P3 item 10)", () => {
  it("component templates carry no register-metaphor nouns", () => {
    const violations: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name.endsWith(".vue")) {
          const source = readFileSync(path, "utf-8");
          for (const text of visibleTextOf(source)) {
            if (BANNED.test(text) && !ALLOW.some((a) => text.includes(a))) {
              violations.push(`${path}: "${text.slice(0, 80)}"`);
            }
          }
        } else if (!name.includes(".")) {
          walk(path);
        }
      }
    };
    walk(COMPONENTS);
    expect(violations, violations.join("\n")).toEqual([]);
  });

  it("store toasts carry no register-metaphor nouns", () => {
    const violations: string[] = [];
    for (const name of readdirSync(STORES)) {
      if (!name.endsWith(".ts")) continue;
      const source = readFileSync(join(STORES, name), "utf-8");
      for (const text of toastStringsOf(source)) {
        if (BANNED.test(text)) {
          violations.push(`src/stores/${name}: "${text.slice(0, 80)}"`);
        }
      }
    }
    expect(violations, violations.join("\n")).toEqual([]);
  });
});
