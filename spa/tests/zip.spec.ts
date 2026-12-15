/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { buildZip, crc32 } from "../src/api/zip";

/** Parse a STORE zip back apart (independent of the writer's internals). */
function parseZip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const locals: Array<{
    name: string;
    crc: number;
    compressed: number;
    size: number;
    method: number;
    flags: number;
    data: Uint8Array;
  }> = [];
  let offset = 0;
  while (
    offset + 4 <= bytes.length &&
    view.getUint32(offset, true) === 0x04034b50
  ) {
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const crc = view.getUint32(offset + 14, true);
    const compressed = view.getUint32(offset + 18, true);
    const size = view.getUint32(offset + 22, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    locals.push({
      name: decoder.decode(bytes.subarray(nameStart, nameStart + nameLen)),
      crc,
      compressed,
      size,
      method,
      flags,
      data: bytes.subarray(dataStart, dataStart + size),
    });
    offset = dataStart + size;
  }
  const centralStart = offset;
  const centrals: Array<{
    name: string;
    crc: number;
    flags: number;
    offset: number;
  }> = [];
  while (
    offset + 4 <= bytes.length &&
    view.getUint32(offset, true) === 0x02014b50
  ) {
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    centrals.push({
      name: decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen)),
      crc: view.getUint32(offset + 16, true),
      flags: view.getUint16(offset + 8, true),
      offset: view.getUint32(offset + 42, true),
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  const eocd = offset;
  return {
    locals,
    centrals,
    centralStart,
    eocdSig: view.getUint32(eocd, true),
    diskEntries: view.getUint16(eocd + 8, true),
    totalEntries: view.getUint16(eocd + 10, true),
    centralSize: view.getUint32(eocd + 12, true),
    centralOffset: view.getUint32(eocd + 16, true),
    commentLen: view.getUint16(eocd + 20, true),
    eocdEnd: eocd + 22,
  };
}

const enc = (text: string) => new TextEncoder().encode(text);

describe("crc32", () => {
  it("matches the IEEE check value", () => {
    expect(crc32(enc("123456789"))).toBe(0xcbf43926);
    expect(crc32(enc(""))).toBe(0);
    expect(crc32(enc("hello"))).toBe(0x3610a686);
  });
});

describe("buildZip", () => {
  it("writes PKZIP signatures and a consistent EOCD for one file", () => {
    const bytes = buildZip([{ name: "hello.txt", bytes: enc("hello") }]);
    expect(bytes.subarray(0, 4)).toEqual(
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    );
    const parsed = parseZip(bytes);
    expect(parsed.locals).toHaveLength(1);
    expect(parsed.locals[0]!.name).toBe("hello.txt");
    expect(parsed.locals[0]!.method).toBe(0);
    expect(parsed.locals[0]!.flags & 0x0800).toBe(0x0800);
    expect(parsed.locals[0]!.crc).toBe(crc32(enc("hello")));
    expect(parsed.locals[0]!.compressed).toBe(5);
    expect(decoderText(parsed.locals[0]!.data)).toBe("hello");
    expect(parsed.centrals).toHaveLength(1);
    expect(parsed.centrals[0]!.flags & 0x0800).toBe(0x0800);
    expect(parsed.centrals[0]!.offset).toBe(0);
    expect(parsed.eocdSig).toBe(0x06054b50);
    expect(parsed.totalEntries).toBe(1);
    expect(parsed.diskEntries).toBe(1);
    expect(parsed.centralOffset).toBe(parsed.centralStart);
    expect(parsed.centralSize).toBe(46 + "hello.txt".length);
    expect(parsed.eocdEnd).toBe(bytes.length);
    expect(parsed.commentLen).toBe(0);
  });

  it("bundles multiple files in order with their bytes intact", () => {
    const bytes = buildZip([
      { name: "a.txt", bytes: enc("alpha") },
      { name: "b.bin", bytes: new Uint8Array([0, 1, 2, 255]) },
      { name: "empty", bytes: new Uint8Array(0) },
    ]);
    const parsed = parseZip(bytes);
    expect(parsed.locals.map((f) => f.name)).toEqual([
      "a.txt",
      "b.bin",
      "empty",
    ]);
    expect(decoderText(parsed.locals[0]!.data)).toBe("alpha");
    expect(parsed.locals[1]!.data).toEqual(new Uint8Array([0, 1, 2, 255]));
    expect(parsed.locals[1]!.crc).toBe(crc32(new Uint8Array([0, 1, 2, 255])));
    expect(parsed.locals[2]!.size).toBe(0);
    expect(parsed.locals[2]!.crc).toBe(0);
    expect(parsed.centrals.map((c) => c.name)).toEqual([
      "a.txt",
      "b.bin",
      "empty",
    ]);
    // Central offsets point at each local header.
    expect(parsed.centrals[1]!.offset).toBe(30 + 5 + 5);
    expect(parsed.totalEntries).toBe(3);
  });

  it("deduplicates duplicate filenames before the extension", () => {
    const bytes = buildZip([
      { name: "report.pdf", bytes: enc("one") },
      { name: "report.pdf", bytes: enc("two") },
      { name: "report.pdf", bytes: enc("three") },
      { name: "report (2).pdf", bytes: enc("four") },
      { name: "README", bytes: enc("a") },
      { name: "README", bytes: enc("b") },
    ]);
    const parsed = parseZip(bytes);
    expect(parsed.locals.map((f) => f.name)).toEqual([
      "report.pdf",
      "report (2).pdf",
      "report (3).pdf",
      "report (2) (2).pdf",
      "README",
      "README (2)",
    ]);
    // No content is lost to the rename.
    expect(parsed.locals.map((f) => decoderText(f.data))).toEqual([
      "one",
      "two",
      "three",
      "four",
      "a",
      "b",
    ]);
  });

  it("carries UTF-8 filenames", () => {
    const bytes = buildZip([{ name: "café — Rechnung.pdf", bytes: enc("x") }]);
    const parsed = parseZip(bytes);
    expect(parsed.locals[0]!.name).toBe("café — Rechnung.pdf");
    expect(parsed.centrals[0]!.name).toBe("café — Rechnung.pdf");
  });

  it("builds a valid empty archive (EOCD only)", () => {
    const bytes = buildZip([]);
    expect(bytes.length).toBe(22);
    const parsed = parseZip(bytes);
    expect(parsed.locals).toEqual([]);
    expect(parsed.eocdSig).toBe(0x06054b50);
    expect(parsed.totalEntries).toBe(0);
    expect(parsed.centralSize).toBe(0);
    expect(parsed.centralOffset).toBe(0);
  });
});

function decoderText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
