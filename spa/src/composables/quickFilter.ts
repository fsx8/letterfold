/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 2.4: the quick filter — type-to-narrow WITHIN the loaded page (sender,
 * subject, preview substring) plus a has-attachment toggle. A view over the
 * page, never a server query: local pane state, applied in the pipeline
 * `messages → filterPage → groupedRegisterRows → virtualizer`.
 */

import type { MessageSummary } from "../api/types";
import { parseAddress } from "./format";

export interface QuickFilterState {
  /** Case-insensitive substring over the parsed sender name/email, the
   *  subject and the preview. Empty = off. */
  text: string;
  /** Keep only rows the backend marked `hasAttachments: true` — unknown
   *  attachment states drop out (the honest note in the pane says so). */
  withAttachments: boolean;
}

export function quickFilterActive(state: QuickFilterState): boolean {
  return state.text.trim().length > 0 || state.withAttachments;
}

/** The loaded page, narrowed. Pure — recomputed on every refresh, so SSE
 *  arrivals re-apply the filter without extra wiring. */
export function filterPage(
  rows: MessageSummary[],
  state: QuickFilterState,
): MessageSummary[] {
  const needle = state.text.trim().toLowerCase();
  return rows.filter((row) => {
    if (state.withAttachments && row.hasAttachments !== true) return false;
    if (!needle) return true;
    const author = parseAddress(row.author);
    return (
      author.name.toLowerCase().includes(needle) ||
      author.email.toLowerCase().includes(needle) ||
      row.subject.toLowerCase().includes(needle) ||
      row.preview.toLowerCase().includes(needle)
    );
  });
}
