/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import DOMPurify from "dompurify";

/**
 * The reader's HTML gate (owner feedback item 8, 2026-11-26): email bodies
 * — GitHub notifications especially — are table-and-inline-style designs.
 * Stripping `style` attributes outright collapsed them into bare nested
 * table skeletons ("looks nothing like the GitHub design in Thunderbird").
 *
 * Policy from this change on:
 * - Inline `style` ATTRIBUTES pass the sanitizer, but their CONTENT is
 *   re-sanitized (see `sanitizeInlineStyle`): safe declarations survive,
 *   `expression()`, `javascript:`/non-http(s) `url()` targets,
 *   `-moz-binding`/`behavior`, and `position: fixed/absolute` overlays
 *   are stripped. (The position/overlay rule is ours — phishing panels.)
 * - `<style>` TAGS stay forbidden (a body must never restyle the app).
 * - Everything else stays exactly as strict as before: scripts, event
 *   handlers, forms, `srcset` dead; URIs limited to http(s)/mailto/cid.
 * - Remote images are NOT decided here — the consent gate (Stage 2) and
 *   the sender-domain whitelist (owner decision, item 7) run on the
 *   sanitized HTML downstream.
 *
 * Classic email-table attributes (bgcolor, width, height, align, valign,
 * border, cellpadding, cellspacing) are in DOMPurify's default allow-list
 * and survive unchanged.
 *
 * The style/anchor/image hardening runs as a DOMParser post-pass rather
 * than a DOMPurify hook: DOMPurify 3.5 + happy-dom 21 drops elements once
 * a hook is registered (vitest-side), and a string-in/string-out pass is
 * what the consent pass below ReaderPane already does — one pattern for
 * both. In the browser both paths behave identically.
 */

/** Declarations that must never survive an inline style attribute. */
const DANGEROUS_DECLARATION = [
  // overlay/phishing panels (a mail must not pin itself to the viewport)
  /position\s*:\s*(?:fixed|absolute)\b/i,
  // legacy IE script hosts
  /expression\s*\(/i,
  /-(?:moz|ms|o|webkit)-binding/i,
  /\bbehaviou?r\s*:/i,
  // script-ish url targets — only http(s) and in-document anchors may load
  /url\s*\(\s*["']?\s*(?!["']?(?:https?:|[/#]))[^)]*\)/i,
  /javascript\s*:/i,
] as const;

/**
 * Sanitize the CONTENT of one inline style attribute: safe declarations
 * survive verbatim, dangerous ones drop (whole declaration each — never
 * a mangled half-declaration). Pure; exported for the sanitizer tests.
 */
export function sanitizeInlineStyle(css: string): string {
  return css
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => {
      if (!declaration) return false;
      return !DANGEROUS_DECLARATION.some((pattern) =>
        pattern.test(declaration),
      );
    })
    .join("; ")
    .trim();
}

/** The hardening pass: style contents, anchor hygiene, image hygiene. */
function hardenPass(html: string): string {
  if (!html) return html;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const el of [...doc.body.querySelectorAll<HTMLElement>("*[style]")]) {
      const clean = sanitizeInlineStyle(el.getAttribute("style") ?? "");
      if (clean) el.setAttribute("style", clean);
      else el.removeAttribute("style");
    }
    for (const a of [...doc.body.querySelectorAll("a")]) {
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
    }
    for (const img of [...doc.body.querySelectorAll("img")]) {
      // Privacy hygiene: lazy, no Referer leak, no janky decode.
      img.setAttribute("loading", "lazy");
      img.setAttribute("decoding", "async");
      img.setAttribute("referrerpolicy", "no-referrer");
    }
    return doc.body.innerHTML;
  } catch {
    return html;
  }
}

/**
 * The reader's body gate: mail HTML in, hardened sanitized mail HTML out.
 * Pure of the consent gate — remote-image consent and the whitelist run
 * later, on this output.
 */
export function sanitizeMailHtml(raw: string): string {
  return hardenPass(
    DOMPurify.sanitize(raw, {
      // img passes the sanitizer; the consent pass downstream strips every
      // non-cid image when remote images are not allowed. cid: URIs are
      // only meaningful on img src — hrefs are cleaned in the same pass.
      // style is NOT forbidden: the attribute survives, its content is
      // sanitized by the harden pass (item 8).
      FORBID_TAGS: ["style", "form", "input"],
      FORBID_ATTR: ["srcset"],
      ALLOWED_URI_REGEXP: /^(?:https?|mailto|cid):/i,
    }),
  );
}
