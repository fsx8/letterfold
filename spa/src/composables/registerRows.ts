/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 2.3: the register's date dividers — Today / Yesterday / This week /
 * Earlier, computed as a pure row pipeline the virtualizer can consume.
 *
 * Rows alternate dividers and messages; message rows carry their ORIGINAL
 * index in `mail.messages` (the scrollToIndex map and every selection
 * action keep walking `mail.messages` — dividers never enter selection).
 * Keys are stable across appends: `d:<bucket>` / `m:<id>` (`getItemKey`
 * must never reuse a key across kinds or measureElement breaks).
 */

import type { MessageSummary } from "../api/types";

export type RegisterRow =
  | { kind: "divider"; key: string; label: string }
  | { kind: "message"; summary: MessageSummary; index: number };

interface Bucket {
  id: string;
  label: string;
}

const BUCKETS: Bucket[] = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "week", label: "This week" },
  { id: "earlier", label: "Earlier" },
];

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** The bucket a record's local date falls into ("today" | "yesterday" |
 *  "week" | "earlier"). An unparseable date degrades to "earlier" — never
 *  a bogus label. Exported pure for the bucket-boundary tests. */
export function bucketOf(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "earlier";
  const key = localDayKey(date);
  if (key === localDayKey(now)) return "today";
  const yesterday = new Date(now.getTime() - 86_400_000);
  if (key === localDayKey(yesterday)) return "yesterday";
  // "This week" = the last seven local days (matching the listDate
  // formatter's weekday range), minus today and yesterday.
  const weekStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 6,
  );
  return date >= weekStart ? "week" : "earlier";
}

/**
 * The register's rows: one divider whenever the date bucket changes,
 * messages in their given order with their original index attached. The
 * input is trusted to be newest-first (the backend answers sorted); the
 * function never re-sorts — the virtualizer's index map depends on order.
 */
export function groupedRegisterRows(
  messages: MessageSummary[],
  now = new Date(),
): RegisterRow[] {
  const rows: RegisterRow[] = [];
  let current: string | null = null;
  for (let index = 0; index < messages.length; index++) {
    const summary = messages[index]!;
    const bucket = bucketOf(summary.date, now);
    if (bucket !== current) {
      current = bucket;
      const meta = BUCKETS.find((b) => b.id === bucket) ?? BUCKETS[3]!;
      rows.push({ kind: "divider", key: meta.id, label: meta.label });
    }
    rows.push({ kind: "message", summary, index });
  }
  return rows;
}
