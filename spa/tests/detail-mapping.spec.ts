/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { mapDetail } from "../src/api/real-backend";

/**
 * The getMessage/getMessages answer mapping (review fix: plain-text draft
 * detection broken on the real backend). The addon's answer cannot say what
 * happened to the body — only `bodyIsHtml` distinguishes raw HTML — so the
 * REQUESTED wire format must ride along:
 *   - bodyIsHtml true → "html" (raw markup, sanitized at render);
 *   - requested "html", bodyIsHtml false → "text" (the raw plain part —
 *     what a Thunderbird-authored text draft answers; verified live
 *     2026-11-26, v0.26.2);
 *   - requested "markdown", bodyIsHtml false → "markdown" (the addon's
 *     conversion — thread batch reads).
 * The old collapse ("everything non-HTML is markdown") rendered plain mail
 * through GFM and broke WP 5.3's format lock: compose detects a plain-text
 * draft via bodyFormat === "text", so a text draft reopened live updated
 * with isHtml: true.
 */

const raw = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  id: "m-1",
  folderPath: "imap://ada@wernerstudio.example/INBOX",
  subject: "S",
  author: "Ada <ada@wernerstudio.example>",
  recipients: "",
  ccList: "",
  date: "2026-11-26T10:00:00Z",
  tags: [],
  body: "plain body",
  bodyIsHtml: false,
  attachments: [],
  bodyTruncated: false,
  ...overrides,
});

describe("mapDetail — bodyFormat honesty (requested format rides along)", () => {
  it("raw HTML answers html regardless of the requested format", () => {
    expect(
      mapDetail(raw({ bodyIsHtml: true, body: "<p>hi</p>" })).bodyFormat,
    ).toBe("html");
    expect(
      mapDetail(raw({ bodyIsHtml: true, body: "<p>hi</p>" }), "markdown")
        .bodyFormat,
    ).toBe("html");
  });

  it("a 'html'-requested non-HTML body is plain TEXT (the draft format lock)", () => {
    expect(mapDetail(raw({})).bodyFormat).toBe("text");
    expect(mapDetail(raw({}), "html").bodyFormat).toBe("text");
  });

  it("a 'markdown'-requested non-HTML body is the addon's markdown conversion", () => {
    expect(mapDetail(raw({}), "markdown").bodyFormat).toBe("markdown");
  });

  it("the text mapping keeps the body verbatim (no conversion, no markers)", () => {
    const detail = mapDetail(
      raw({ body: "Line one.\nLine two — **not bold**." }),
    );
    expect(detail.body).toBe("Line one.\nLine two — **not bold**.");
    expect(detail.bodyFormat).toBe("text");
  });

  it("a bodyIsHtml-less answer (absent flag) is not HTML either", () => {
    const { bodyIsHtml, ...flagless } = raw({});
    void bodyIsHtml;
    expect(mapDetail(flagless, "html").bodyFormat).toBe("text");
  });
});

describe("mapDetail — inline attachments (commonpost v0.29.0 isInline)", () => {
  it("filters isInline:true entries, keeps isInline:false and omitted", () => {
    const detail = mapDetail(
      raw({
        attachments: [
          {
            name: "inline-photo.png",
            isInline: true,
            contentType: "image/png",
          },
          {
            name: "report.pdf",
            isInline: false,
            contentType: "application/pdf",
          },
          { name: "photo.png", contentType: "image/png" },
        ],
      }),
    );
    expect(detail.attachments.map((a) => a.name)).toEqual([
      "report.pdf",
      "photo.png",
    ]);
  });
});
