/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { sanitizeInlineStyle, sanitizeMailHtml } from "../src/api/sanitize";

/**
 * Owner feedback item 8 (2026-11-26): remote-image consent is not the
 * whole story — GitHub notification mails "look nothing like the GitHub
 * design in Thunderbird". Root cause: the reader stripped `style`
 * ATTRIBUTES outright, collapsing the sender's nested-table design. The
 * new policy: the attribute passes, its CONTENT is sanitized — safe
 * declarations survive; expression(), javascript: targets, non-http(s)
 * url() loads and position:fixed/absolute overlays are stripped.
 * Everything else stays exactly as strict as before.
 *
 * Note on the test DOM: DOMPurify's element output in happy-dom is not
 * identical to Chrome's — most prominently the FIRST element of the
 * input gets unwrapped there (verified 2026-11-26), and bare <p> tags
 * never survive. Every gate test therefore leads with a <span></span>
 * sentinel that absorbs the artifact, keeping the assertions stable.
 * The full-gate proof for a real mail runs in the actual browser
 * (docs/local/screenshots/uf — the GitHub before/after pair).
 */

/** happy-dom's DOMPurify unwraps the input's first element — absorb it. */
const SENTINEL = "<span></span>";

describe("sanitizeInlineStyle — the style-attribute content gate", () => {
  it("keeps safe design declarations verbatim (modulo separator spacing)", () => {
    const out = sanitizeInlineStyle(
      "background-color:#f6f8fa;padding:16px;font-size:14px;border-radius:6px",
    );
    expect(out).toBe(
      "background-color:#f6f8fa; padding:16px; font-size:14px; border-radius:6px",
    );
  });

  it("keeps table-layout declarations (the email-design vocabulary)", () => {
    const css = "width:600px;max-width:100%;vertical-align:top;color:#0969da";
    expect(sanitizeInlineStyle(css)).toBe(
      "width:600px; max-width:100%; vertical-align:top; color:#0969da",
    );
  });

  it("strips expression() script hosts", () => {
    const out = sanitizeInlineStyle("width:expression(alert(1));color:#111");
    expect(out).toBe("color:#111");
  });

  it("strips javascript: url() targets", () => {
    const out = sanitizeInlineStyle(
      "background:url(javascript:alert(1));color:#111",
    );
    expect(out).toBe("color:#111");
  });

  it("strips non-http(s) url() loads (data:/vbscript:/unknown schemes)", () => {
    const out = sanitizeInlineStyle(
      "background:url(data:text/html,<script>);list-style:url(vbscript:x)",
    );
    expect(out).toBe("");
    expect(
      sanitizeInlineStyle("background:url(https://example.com/i.png)"),
    ).toContain("https://example.com");
    expect(sanitizeInlineStyle("background:url(/local.png)")).toContain(
      "/local.png",
    );
    expect(sanitizeInlineStyle("background:url(#anchor)")).toContain("#anchor");
  });

  it("strips position:fixed and position:absolute overlays (declaration-level)", () => {
    expect(
      sanitizeInlineStyle(
        "position:fixed;top:0;left:0;width:100vw;height:100vh",
      ),
    ).toBe("top:0; left:0; width:100vw; height:100vh");
    expect(sanitizeInlineStyle("position:absolute;top:0")).toBe("top:0");
    expect(sanitizeInlineStyle("position:relative")).toContain(
      "position:relative",
    );
  });

  it("strips -moz-binding and behavior", () => {
    expect(sanitizeInlineStyle("-moz-binding:url(http://x/x.xml)#y")).toBe("");
    expect(sanitizeInlineStyle("behavior:url(script.htc)")).toBe("");
  });

  it("drops empty declarations, never mangles half-ones", () => {
    expect(sanitizeInlineStyle("color:#111;;padding:0")).toBe(
      "color:#111; padding:0",
    );
  });
});

describe("sanitizeMailHtml — the reader body gate (stable subset)", () => {
  it("style attributes SURVIVE with their content sanitized", () => {
    const html = `${SENTINEL}<table><tbody><tr><td style="background-color:#f6f8fa;padding:12px">x</td></tr></tbody></table>`;
    const out = sanitizeMailHtml(html);
    expect(out).toContain("background-color:#f6f8fa");
    expect(out).toContain("padding:12px");
  });

  it("style attributes carrying overlays come back without the overlay", () => {
    const out = sanitizeMailHtml(
      `${SENTINEL}<div style="position:fixed;top:0;color:#111">x</div>`,
    );
    expect(out).toContain("color:#111");
    expect(out).not.toContain("position:fixed");
    expect(out).toContain("<div"); // the element itself survives
  });

  it("an entirely dangerous style attribute is removed, not emptied", () => {
    const out = sanitizeMailHtml(
      `${SENTINEL}<div style="position:fixed">x</div>`,
    );
    expect(out).not.toContain("style=");
    expect(out).toContain("<div");
  });

  it("classic email-table attributes survive (bgcolor/width/align/valign)", () => {
    const html = `${SENTINEL}<table width="600" bgcolor="#f6f8fa" cellpadding="0" cellspacing="0" border="0"><tbody><tr><td align="center" valign="top" height="48">x</td></tr></tbody></table>`;
    const out = sanitizeMailHtml(html);
    expect(out).toContain("bgcolor");
    expect(out).toContain('width="600"');
    expect(out).toContain('align="center"');
    expect(out).toContain('valign="top"');
    expect(out).toContain('cellpadding="0"');
    expect(out).toContain('cellspacing="0"');
  });

  it("remote images pass the SANITIZER (the consent gate decides downstream)", () => {
    const out = sanitizeMailHtml(
      `${SENTINEL}<div><img src="https://tracking.example/pixel.png"></div>`,
    );
    expect(out).toContain("https://tracking.example/pixel.png");
  });

  it("anchors get the reader hygiene (target/_blank, noopener)", () => {
    const out = sanitizeMailHtml(
      `${SENTINEL}<a href="https://x.example">l</a>`,
    );
    expect(out).toContain('target="_blank"');
    expect(out).toContain("noopener noreferrer");
  });

  it("images get the privacy hygiene (lazy, no referrer)", () => {
    const out = sanitizeMailHtml(
      `${SENTINEL}<div><img src="https://a.example/i.png"></div>`,
    );
    expect(out).toContain('referrerpolicy="no-referrer"');
    expect(out).toContain('loading="lazy"');
  });

  it("out-of-range CSS hex escapes (\\ffffff) never throw or bypass sibling checks", () => {
    const out = sanitizeMailHtml(
      `${SENTINEL}<div style="color:\\ffffff;background:url(//tracker.evil/px.gif);position:/*x*/fixed"><a href="https://x.example">link</a></div>`,
    );
    expect(out).not.toContain("tracker.evil");
    expect(out).not.toContain("fixed");
    expect(out).toContain("noopener noreferrer");
  });
});
