import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  countRemoteImages,
  extractAttachment,
  extractPartByContentId,
  isTrackingPixel,
  parseMimeParts,
} from "../src/api/mime";

/** A minimal RFC 822 message with one base64 attachment whose filename is
 *  RFC 2047 encoded — the client-side export/download path. */
const RAW = [
  "Message-ID: <m-1@studio.example>",
  "Subject: Rechnung",
  'Content-Type: multipart/mixed; boundary="BOUND"',
  "",
  "--BOUND",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Siehe Anhang.",
  "--BOUND",
  'Content-Type: application/pdf; name="=?UTF-8?Q?Rechnung=5F24816=2Epdf?="',
  "Content-Disposition: attachment; filename*=UTF-8''Rechnung%5F24816%2Epdf",
  "Content-Transfer-Encoding: base64",
  "",
  "JVBERi0xLjQKJUNsb3NlZCBvbiB0aGUgbWFzdGVy",
  "--BOUND--",
].join("\r\n");

describe("client-side MIME extraction (export/download tier)", () => {
  it("parses the multipart tree", () => {
    const parts = parseMimeParts(RAW);
    expect(parts.length).toBeGreaterThanOrEqual(2);
  });

  it("extracts the attachment by its RFC 2047 filename, bytes intact", () => {
    const bytes = extractAttachment(RAW, "Rechnung_24816.pdf");
    expect(bytes).not.toBeNull();
    const text = new TextDecoder().decode(bytes!);
    expect(text.startsWith("%PDF-1.4")).toBe(true);
  });

  it("returns null honestly for an unknown filename (no corrupt bytes)", () => {
    expect(extractAttachment(RAW, "does-not-exist.zip")).toBeNull();
  });
});

describe("remote-image consent gate", () => {
  it("counts only http(s) images in the body", () => {
    const html = `<p>Hi</p><img src="https://x.example/a.png"><img src="http://y.example/b.png"><img src="data:image/png;base64,AAAA">`;
    expect(countRemoteImages(html)).toBe(2);
  });

  it("flags ≤2px images as tracking pixels even when allowed", () => {
    const img = new Image();
    img.src = "https://track.example/pixel";
    img.setAttribute("width", "1");
    img.setAttribute("height", "1");
    expect(isTrackingPixel(img)).toBe(true);
  });

  it("a normal image is not a tracking pixel", () => {
    const img = new Image();
    img.src = "https://x.example/photo.png";
    img.setAttribute("width", "640");
    img.setAttribute("height", "480");
    expect(isTrackingPixel(img)).toBe(false);
  });
});

/** WP 2.1: inline (cid:) part extraction — both id forms, honest null. */
describe("extractPartByContentId (WP 2.1)", () => {
  const CID_RAW = [
    "Message-ID: <m-cid@studio.example>",
    'Content-Type: multipart/related; boundary="REL"; type="text/html"',
    "",
    "--REL",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>Banner:</p><img src="cid:banner@demo.example">',
    "--REL",
    "Content-Type: image/png",
    "Content-Transfer-Encoding: base64",
    "Content-ID: <banner@demo.example>",
    "",
    "iVBORw0KGgo=",
    "--REL",
    "Content-Type: image/png",
    "Content-Transfer-Encoding: base64",
    "Content-ID: bare@demo.example",
    "",
    "aGVsbG8=",
    "--REL--",
  ].join("\r\n");

  it("extracts by angle-bracket Content-ID from a cid: reference", () => {
    const bytes = extractPartByContentId(CID_RAW, "banner@demo.example");
    expect(bytes).not.toBeNull();
    expect(Array.from(bytes!)).toEqual(
      Array.from(base64ToBytes("iVBORw0KGgo=")),
    );
  });

  it("matches bare (unbracketed) Content-IDs too", () => {
    const bytes = extractPartByContentId(CID_RAW, "<bare@demo.example>");
    expect(bytes).not.toBeNull();
    expect(new TextDecoder().decode(bytes!)).toBe("hello");
  });

  it("returns null honestly for a missing part", () => {
    expect(extractPartByContentId(CID_RAW, "missing@demo.example")).toBeNull();
    expect(extractPartByContentId(CID_RAW, "")).toBeNull();
  });
});
