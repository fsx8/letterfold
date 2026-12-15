/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Read-only .ics invite summary (WP 2.7): the four properties the reader's
 * invite card shows — summary, start, end, location, plus a recurring
 * marker. Deliberately tiny and forgiving: unfold per RFC 5545, take the
 * FIRST VEVENT, and never throw (a parse failure renders the generic
 * attachment row instead). No calendar write, no RSVP.
 */

export interface IcsSummary {
  summary?: string;
  dtStart?: string;
  dtEnd?: string;
  location?: string;
  recurring?: boolean;
}

/** Unfold continuation lines (CRLF + space/tab) and split properties. */
function unfoldIcs(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Unescape the per-character escapes TEXT values use (\\, \, \n, \;). */
function unescapeIcsText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_, ch: string) =>
    ch === "n" || ch === "N" ? " " : ch,
  );
}

/**
 * Parse the summary card out of .ics bytes. Returns null when the bytes
 * hold no VEVENT at all (or don't parse) — callers fall back to the
 * generic attachment row.
 */
export function parseIcsSummary(bytes: Uint8Array): IcsSummary | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const lines = unfoldIcs(text);
    const out: IcsSummary = {};
    let inEvent = false;
    let inSubcomponent = false;
    let sawEvent = false;
    for (const line of lines) {
      if (/^BEGIN:VEVENT$/i.test(line)) {
        inEvent = true;
        inSubcomponent = false;
        sawEvent = true;
        continue;
      }
      if (/^END:VEVENT$/i.test(line)) {
        break; // first VEVENT wins
      }
      if (!inEvent) continue;
      if (/^BEGIN:/i.test(line)) {
        inSubcomponent = true;
        continue;
      }
      if (/^END:/i.test(line)) {
        inSubcomponent = false;
        continue;
      }
      if (inSubcomponent) continue;
      const sep = line.indexOf(":");
      if (sep <= 0) continue;
      const rawKey = line.slice(0, sep);
      const paramIdx = rawKey.indexOf(";");
      const prop = (
        paramIdx >= 0 ? rawKey.slice(0, paramIdx) : rawKey
      ).toUpperCase();
      const value = line.slice(sep + 1).trim();
      if (prop === "SUMMARY") out.summary = unescapeIcsText(value);
      else if (prop === "DTSTART") out.dtStart = value;
      else if (prop === "DTEND" || prop === "DUE") out.dtEnd = value;
      else if (prop === "LOCATION") out.location = unescapeIcsText(value);
      else if (prop === "RRULE") out.recurring = true;
    }
    if (!sawEvent) return null;
    return out.summary || out.dtStart || out.location || out.recurring
      ? out
      : {};
  } catch {
    return null;
  }
}
