/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The write-intent ledger — optimistic, but honest (2026-12-14).
 *
 * The bug it fixes: an optimistic change lived only on the row objects on
 * screen, so any list refresh answered with PRE-write data (the write still
 * queued behind a slow IMAP move, in flight, or accepted by the add-on but
 * not applied yet) painted the old state back — "I marked it read and it
 * turned unread again".
 *
 * The owner's rule for how far the optimism may go:
 *   - queued / in flight → the change shows unconditionally. A failure
 *     rolls back with an error toast (the write queue's own path), so this
 *     phase never lies.
 *   - accepted ("acked") → the add-on said yes, the server may still be
 *     behind. The change keeps showing for at most CONFIRM_WINDOW_MS; the
 *     row carries a "syncing" mark the whole time (until confirmed).
 *       · a server answer that AGREES confirms it → the intent retires and
 *         the server's own row speaks from then on;
 *       · a server answer that still DISAGREES after the window → the
 *         intent retires, the server's state shows, and the contradiction
 *         is reported (the store toasts "Thunderbird hasn't applied … yet"
 *         with a Retry) — nothing silently flips back, nothing stays
 *         masked for long;
 *       · never seen again within the window (scope moved on) → retires
 *         silently (no evidence either way).
 *   - dropped → the write failed; the overlay disappears with the rollback.
 * A newer intent on the same field replaces the older one (last hand wins).
 */

import type { MessageSummary } from "../api/types";

export interface IntentPatch {
  read?: boolean;
  flagged?: boolean;
  addTags?: string[];
  removeTags?: string[];
}

/** How long an ACCEPTED change may be shown before the server must agree
 *  (owner decision 2026-12-14: 60–90 s, then show the server's truth and
 *  say so). */
export const CONFIRM_WINDOW_MS = 90_000;

/** A change the server still contradicted after the window. */
export interface Contradiction {
  id: string;
  folderPath: string;
  patch: IntentPatch;
}

interface FieldIntent<T> {
  value: T;
  token: number;
  ackedAt: number | null;
}

interface RowIntents {
  read?: FieldIntent<boolean>;
  flagged?: FieldIntent<boolean>;
  /** tag → present (true = added, false = removed) */
  tags: Map<string, FieldIntent<boolean>>;
}

type Verdict = "apply" | "keep" | "confirmed" | "contradicted" | "none";

export class WriteIntents {
  private byId = new Map<string, RowIntents>();
  private nextToken = 1;
  private contradictions: Contradiction[] = [];
  /** Called after every change of the pending id set (the store mirrors it
   *  into reactive state for the rows' "syncing" mark). */
  onChange: (() => void) | null = null;

  get size(): number {
    return this.byId.size;
  }

  /** Ids with a pending (unconfirmed) change. */
  ids(): string[] {
    return [...this.byId.keys()];
  }

  /** Whether an intent for this id is still pending. */
  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** Record a pending patch for these ids; returns the token that acks or
   *  drops exactly this write's fields later. */
  record(ids: string[], patch: IntentPatch): number {
    const token = this.nextToken++;
    for (const id of ids) {
      const row: RowIntents = this.byId.get(id) ?? { tags: new Map() };
      if (patch.read !== undefined)
        row.read = { value: patch.read, token, ackedAt: null };
      if (patch.flagged !== undefined)
        row.flagged = { value: patch.flagged, token, ackedAt: null };
      for (const tag of patch.addTags ?? [])
        row.tags.set(tag, { value: true, token, ackedAt: null });
      for (const tag of patch.removeTags ?? [])
        row.tags.set(tag, { value: false, token, ackedAt: null });
      this.byId.set(id, row);
    }
    this.changed();
    return token;
  }

  /** The backend accepted the write: start its confirmation window. `ids`
   *  limits the ack to the ids that actually landed (partial batches). */
  ack(token: number, now = Date.now(), ids?: Iterable<string>): void {
    this.forToken(token, ids, (field) => {
      field.ackedAt = now;
    });
    this.changed();
  }

  /** The write failed (or was abandoned): forget its fields. A newer
   *  intent on the same field (another token) is left alone. */
  drop(token: number, ids?: Iterable<string>): void {
    this.forToken(token, ids, () => "delete");
    this.changed();
  }

  clear(): void {
    this.byId.clear();
    this.contradictions = [];
    this.changed();
  }

  /** When the earliest open confirmation window closes (null = none open)
   *  — the store refreshes then, so a contradiction surfaces on time. */
  nextDeadline(): number | null {
    let next: number | null = null;
    for (const row of this.byId.values()) {
      for (const field of fieldsOf(row)) {
        if (field.ackedAt === null) continue;
        const at = field.ackedAt + CONFIRM_WINDOW_MS;
        if (next === null || at < next) next = at;
      }
    }
    return next;
  }

  /** Hand over (and forget) the contradictions collected by overlay(). */
  takeContradictions(): Contradiction[] {
    const taken = this.contradictions;
    this.contradictions = [];
    return taken;
  }

  /**
   * Re-apply pending intents over server rows, confirming or contradicting
   * accepted ones (see the header). Rows the ledger patches are COPIED (the
   * backend may hand out shared objects — the mock corpus does); untouched
   * rows pass through by reference. Afterwards, accepted intents whose
   * window closed without their row being seen retire silently.
   */
  overlay(rows: MessageSummary[], now = Date.now()): MessageSummary[] {
    if (this.byId.size === 0) return rows;
    const seen = new Set<string>();
    const out = rows.map((row) => {
      const intents = this.byId.get(row.id);
      if (!intents) return row;
      seen.add(row.id);
      let next: MessageSummary | null = null;
      const patched = () => (next ??= { ...row, tags: [...row.tags] });
      const contradicted: IntentPatch = {};
      let anyContradicted = false;

      const read = verdict(intents.read, row.read, now);
      if (read === "apply") patched().read = intents.read!.value;
      if (read === "contradicted") {
        contradicted.read = intents.read!.value;
        anyContradicted = true;
      }
      if (read === "confirmed" || read === "contradicted") delete intents.read;

      const flagged = verdict(intents.flagged, row.flagged, now);
      if (flagged === "apply") patched().flagged = intents.flagged!.value;
      if (flagged === "contradicted") {
        contradicted.flagged = intents.flagged!.value;
        anyContradicted = true;
      }
      if (flagged === "confirmed" || flagged === "contradicted")
        delete intents.flagged;

      for (const [tag, field] of [...intents.tags]) {
        const v = verdict(field, row.tags.includes(tag), now);
        if (v === "apply") {
          const copy = patched();
          const has = copy.tags.includes(tag);
          if (field.value && !has) copy.tags.push(tag);
          if (!field.value && has)
            copy.tags = copy.tags.filter((t) => t !== tag);
        }
        if (v === "contradicted") {
          const key = field.value ? "addTags" : "removeTags";
          (contradicted[key] ??= []).push(tag);
          anyContradicted = true;
        }
        if (v === "confirmed" || v === "contradicted") intents.tags.delete(tag);
      }
      if (anyContradicted)
        this.contradictions.push({
          id: row.id,
          folderPath: row.folderPath,
          patch: contradicted,
        });
      if (isEmpty(intents)) this.byId.delete(row.id);
      return next ?? row;
    });
    this.sweep(now, seen);
    this.changed();
    return out;
  }

  /** Retire accepted intents whose window closed unseen (no evidence). */
  sweep(now = Date.now(), except: Set<string> = new Set()): void {
    let dirty = false;
    for (const [id, row] of this.byId) {
      if (except.has(id)) continue;
      const expired = (f?: FieldIntent<unknown>) =>
        !!f && f.ackedAt !== null && now - f.ackedAt >= CONFIRM_WINDOW_MS;
      if (expired(row.read)) {
        delete row.read;
        dirty = true;
      }
      if (expired(row.flagged)) {
        delete row.flagged;
        dirty = true;
      }
      for (const [tag, field] of [...row.tags]) {
        if (expired(field)) {
          row.tags.delete(tag);
          dirty = true;
        }
      }
      if (isEmpty(row)) {
        this.byId.delete(id);
        dirty = true;
      }
    }
    if (dirty) this.changed();
  }

  private changed(): void {
    this.onChange?.();
  }

  private forToken(
    token: number,
    ids: Iterable<string> | undefined,
    fn: (field: FieldIntent<unknown>) => void | "delete",
  ): void {
    const scope = ids ? new Set(ids) : null;
    for (const [id, row] of this.byId) {
      if (scope && !scope.has(id)) continue;
      if (row.read?.token === token && fn(row.read) === "delete")
        delete row.read;
      if (row.flagged?.token === token && fn(row.flagged) === "delete")
        delete row.flagged;
      for (const [tag, field] of [...row.tags]) {
        if (field.token === token && fn(field) === "delete")
          row.tags.delete(tag);
      }
      if (isEmpty(row)) this.byId.delete(id);
    }
  }
}

function verdict<T>(
  field: FieldIntent<T> | undefined,
  server: T,
  now: number,
): Verdict {
  if (!field) return "none";
  const agrees = field.value === server;
  if (field.ackedAt === null) return agrees ? "keep" : "apply";
  if (agrees) return "confirmed";
  return now - field.ackedAt >= CONFIRM_WINDOW_MS ? "contradicted" : "apply";
}

function fieldsOf(row: RowIntents): FieldIntent<unknown>[] {
  const fields: FieldIntent<unknown>[] = [];
  if (row.read) fields.push(row.read);
  if (row.flagged) fields.push(row.flagged);
  fields.push(...row.tags.values());
  return fields;
}

function isEmpty(row: RowIntents): boolean {
  return !row.read && !row.flagged && row.tags.size === 0;
}
