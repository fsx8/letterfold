/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 2.18: the vCard 4.0 export — a pure builder from a ContactDetail
 * (VERSION:4.0, FN/N/ORG/EMAIL/TEL/ADR/NOTE/BDAY), with honest RFC 6350
 * line folding at 75 octets. Empty fields simply don't produce lines.
 * The download rides the same Blob pattern as the reader's .eml export.
 */

import type { ContactDetail } from "../api/types";

/** The single text escape of RFC 6350 for TEXT property values. */
function escapeVcard(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replaceAll("\r\n", "\\n")
    .replaceAll("\n", "\\n");
}

/** One content line, folded at 75 octets (CRLF + one space continuation). */
export function foldVcardLine(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const out: string[] = [];
  let current = "";
  let width = 0;
  for (const char of line) {
    const charWidth = encoder.encode(char).length;
    if (width + charWidth > 75) {
      out.push(current);
      current = ` ${char}`;
      width = 1 + charWidth;
      continue;
    }
    current += char;
    width += charWidth;
  }
  if (current) out.push(current);
  return out.join("\r\n");
}

function joinLines(lines: string[]): string {
  return `${lines.map(foldVcardLine).join("\r\n")}\r\n`;
}

/** The property line for a simple TEXT value, omitted when empty. */
function textLine(name: string, value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return `${name}:${escapeVcard(trimmed)}`;
}

/** N is structured: Last;First;Middle;Prefix;Suffix — escaped per part. */
function structuredName(detail: ContactDetail): string {
  return `N:${escapeVcard(detail.lastName)};${escapeVcard(detail.firstName)};;;`;
}

/** ADR is structured: post office box;extended address;street;locality;
 *  region;postal code;country — we hold one joined value, filed as street. */
function addressLines(detail: ContactDetail): string[] {
  const lines: string[] = [];
  for (const address of detail.addresses) {
    const value = address.value.trim();
    if (!value) continue;
    lines.push(
      `ADR;TYPE=${address.type.toUpperCase()}:;;${escapeVcard(value)};;;;`,
    );
  }
  return lines;
}

/**
 * The full vCard 4.0 document. Missing/empty fields produce no lines —
 * an export says exactly what the register holds, never placeholders.
 */
export function vcardOf(detail: ContactDetail): string {
  const lines: string[] = ["BEGIN:VCARD", "VERSION:4.0"];
  const displayName =
    detail.displayName.trim() ||
    [detail.firstName, detail.lastName].filter(Boolean).join(" ").trim() ||
    "(unnamed)";
  lines.push(`FN:${escapeVcard(displayName)}`);
  lines.push(structuredName(detail));
  const org = textLine("ORG", detail.organization);
  if (org) lines.push(org);
  const title = textLine("TITLE", detail.title);
  if (title) lines.push(title);
  for (const email of detail.emails) {
    const line = textLine("EMAIL;TYPE=INTERNET", email.value);
    if (line)
      lines.push(
        line.replace(
          "EMAIL;TYPE=INTERNET:",
          `EMAIL;TYPE=INTERNET,${email.type.toUpperCase()}:`,
        ),
      );
  }
  for (const phone of detail.phones) {
    const line = textLine("TEL;TYPE=VOICE", phone.value);
    if (line)
      lines.push(
        line.replace(
          "TEL;TYPE=VOICE:",
          `TEL;TYPE=VOICE,${phone.type.toUpperCase()}:`,
        ),
      );
  }
  lines.push(...addressLines(detail));
  const note = textLine("NOTE", detail.note);
  if (note) lines.push(note);
  const birthday = detail.birthday.trim();
  if (birthday && !Number.isNaN(new Date(birthday).getTime())) {
    // BDAY is a DATE value — no text escaping, ISO date only.
    lines.push(`BDAY:${birthday.slice(0, 10)}`);
  }
  lines.push(`UID:${detail.id}`);
  lines.push("END:VCARD");
  return joinLines(lines);
}

/** The Blob download (same pattern as the reader's .eml export). */
export function downloadVcard(detail: ContactDetail): void {
  const blob = new Blob([vcardOf(detail)], {
    type: "text/vcard;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  const safeName =
    detail.displayName.replace(/[^\p{L}\p{N} .-]/gu, "").trim() || "contact";
  anchor.download = `${safeName}.vcf`;
  anchor.click();
  URL.revokeObjectURL(url);
}
