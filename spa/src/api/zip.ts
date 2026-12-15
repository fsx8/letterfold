/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Minimal, zero-dependency ZIP writer (STORE / method 0): enough to bundle
 * a message's attachments into one `.zip` download without a compression
 * library. Filenames are UTF-8 (general-purpose flag 0x0800), each entry
 * carries its IEEE CRC-32, and duplicate names are deduplicated by
 * inserting " (2)", " (3)", … before the extension.
 */

export interface ZipFile {
  name: string;
  bytes: Uint8Array;
}

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const VERSION = 20;
const METHOD_STORE = 0;
/** Bit 11: filename/comment are UTF-8. */
const FLAG_UTF8 = 0x0800;
/** DOS date for 1980-01-01 (the earliest DOS date) — deterministic output. */
const DOS_DATE = 0x0021;
const DOS_TIME = 0;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** IEEE CRC-32 of `bytes` (the ZIP/PNG polynomial, reflected). */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Insert " (2)", " (3)", … before the extension until `name` is unused. */
function dedupeName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

/** Build a complete STORE-method ZIP archive from `files`, in order. */
export function buildZip(files: Array<ZipFile>): Uint8Array {
  const encoder = new TextEncoder();
  const used = new Set<string>();
  const entries = files.map((file) => {
    const rawName = file.name.trim() || "file";
    const name = dedupeName(rawName, used);
    const nameBytes = encoder.encode(name);
    return {
      nameBytes,
      bytes: file.bytes,
      crc: crc32(file.bytes),
    };
  });

  let localSize = 0;
  for (const entry of entries) {
    localSize += 30 + entry.nameBytes.length + entry.bytes.length;
  }
  const centralSize = entries.reduce(
    (sum, entry) => sum + 46 + entry.nameBytes.length,
    0,
  );
  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer);

  const central: Array<{
    nameBytes: Uint8Array;
    crc: number;
    size: number;
    offset: number;
  }> = [];
  let offset = 0;

  for (const entry of entries) {
    const size = entry.bytes.length;
    central.push({
      nameBytes: entry.nameBytes,
      crc: entry.crc,
      size,
      offset,
    });
    view.setUint32(offset, LOCAL_HEADER_SIG, true);
    view.setUint16(offset + 4, VERSION, true);
    view.setUint16(offset + 6, FLAG_UTF8, true);
    view.setUint16(offset + 8, METHOD_STORE, true);
    view.setUint16(offset + 10, DOS_TIME, true);
    view.setUint16(offset + 12, DOS_DATE, true);
    view.setUint32(offset + 14, entry.crc, true);
    view.setUint32(offset + 18, size, true);
    view.setUint32(offset + 22, size, true);
    view.setUint16(offset + 26, entry.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true);
    out.set(entry.nameBytes, offset + 30);
    out.set(entry.bytes, offset + 30 + entry.nameBytes.length);
    offset += 30 + entry.nameBytes.length + size;
  }

  const centralOffset = offset;
  for (const entry of central) {
    view.setUint32(offset, CENTRAL_HEADER_SIG, true);
    view.setUint16(offset + 4, VERSION, true);
    view.setUint16(offset + 6, VERSION, true);
    view.setUint16(offset + 8, FLAG_UTF8, true);
    view.setUint16(offset + 10, METHOD_STORE, true);
    view.setUint16(offset + 12, DOS_TIME, true);
    view.setUint16(offset + 14, DOS_DATE, true);
    view.setUint32(offset + 16, entry.crc, true);
    view.setUint32(offset + 20, entry.size, true);
    view.setUint16(offset + 24, entry.size, true);
    view.setUint16(offset + 28, entry.nameBytes.length, true);
    // extra field (30), comment (32), disk start (34),
    // internal attrs (36), external attrs (38) stay zero.
    view.setUint32(offset + 42, entry.offset, true);
    out.set(entry.nameBytes, offset + 46);
    offset += 46 + entry.nameBytes.length;
  }

  view.setUint32(offset, EOCD_SIG, true);
  // disk number / central-directory disk stay zero.
  view.setUint16(offset + 8, entries.length, true);
  view.setUint16(offset + 10, entries.length, true);
  view.setUint32(offset + 12, centralSize, true);
  view.setUint32(offset + 16, centralOffset, true);
  // comment length stays zero.

  return out;
}
