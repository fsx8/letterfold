/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { useUiStore } from "./ui";

/**
 * Marginalia (Round 3): the small confirmation slips for the W1 organize
 * actions. Optimistic UI is the rule — the toast confirms what stuck and
 * reports what rolled back, in the register's agate voice. WP 4.4 (Tier 1)
 * adds action-bearing slips ("Filed under X · Undo"): they live 7 s, are
 * exempt from the visible-slips eviction (only expired slips evict), and
 * a fresh slip displaces an older action slip.
 */

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  kind: "ok" | "err";
  text: string;
  /** Reversal affordance (Undo) — present only on slips that can act. */
  action?: ToastAction;
  /** The pause-aware expiry moment (epoch ms). While an overlay owns the
   *  interaction, the whole stack's deadlines shift forward — an Undo slip
   *  never expires behind the user's back (second edition). */
  expiresAt?: number;
}

const VISIBLE_MAX = 3;
const LIFETIME_MS = 4_200;
/** Action slips linger longer — reading "Undo" takes a beat more. */
const ACTION_LIFETIME_MS = 7_000;
/** One lazy ticker serves every slip; it does nothing while paused. */
let ticker: ReturnType<typeof setInterval> | null = null;

export const useToastStore = defineStore("toast", {
  state: () => ({
    items: [] as Toast[],
    nextId: 1,
    /** Epoch ms when the stack was paused (composer/palette/shortcuts own
     *  the interaction) — null while running. */
    pausedAt: null as number | null,
  }),
  actions: {
    pause() {
      if (this.pausedAt === null) this.pausedAt = Date.now();
    },
    resume() {
      if (this.pausedAt === null) return;
      const delta = Date.now() - this.pausedAt;
      this.pausedAt = null;
      for (const item of this.items) {
        if (item.expiresAt !== undefined) item.expiresAt += delta;
      }
    },
    tick() {
      if (this.pausedAt !== null) return;
      const now = Date.now();
      for (const item of [...this.items]) {
        if (item.expiresAt !== undefined && item.expiresAt <= now)
          this.dismiss(item.id);
      }
    },
    ensureTicker() {
      if (ticker) return;
      ticker = setInterval(() => this.tick(), 400);
    },
    /** Confirm a settled action (optimistic update that survived the round-trip). */
    ok(text: string) {
      this.push({ kind: "ok", text });
    },
    /** Report a failed action that was rolled back. */
    err(text: string) {
      this.push({ kind: "err", text });
    },
    /** Confirm with a reversal affordance (WP 4.4: "Filed under X · Undo").
     *  P5 item 18: the latest action slip's runner is remembered so the `z`
     *  key can replay it while the slip lives. */
    okWithAction(text: string, action: ToastAction): number {
      const id = this.push({ kind: "ok", text, action });
      useUiStore().rememberUndo(action.run);
      return id;
    },
    push(partial: {
      kind: Toast["kind"];
      text: string;
      action?: ToastAction;
    }): number {
      const toast: Toast = { id: this.nextId++, ...partial };
      // A toast born DURING a pause freezes its deadline at the pause
      // moment: resume() shifts it by the pause length, so it still gets
      // its full lifetime after the overlay closes — never a decayed
      // leftover of wall-clock time that elapsed before it existed
      // (review fix, Greptile P2 — "New toasts outlive their pause").
      const base = this.pausedAt ?? Date.now();
      toast.expiresAt =
        base + (toast.action ? ACTION_LIFETIME_MS : LIFETIME_MS);
      this.ensureTicker();
      // Newest first among action slips: a fresh undo slip must not be
      // pushed out by unrelated noise.
      this.items.push(toast);
      while (this.items.length > VISIBLE_MAX) {
        // Evict only EXPIRED slips — an action-bearing slip stays reachable
        // for its full lifetime even when the outlet runs out of room.
        const expiredIndex = this.items.findIndex((item) => !item.action);
        if (expiredIndex >= 0) {
          this.dismiss(this.items[expiredIndex]!.id);
          continue;
        }
        // Everything left carries an action — drop the OLDEST one anyway
        // (the outlet must not grow without bound); the state it undid is
        // still correct, only the shortcut is gone.
        this.dismiss(this.items[0]!.id);
      }
      return toast.id;
    },
    dismiss(id: number) {
      const removed = this.items.find((t) => t.id === id);
      this.items = this.items.filter((t) => t.id !== id);
      if (removed?.action) {
        const ui = useUiStore();
        if (ui.lastUndoRun === removed.action.run) {
          const fallback = [...this.items].reverse().find((t) => t.action);
          ui.rememberUndo(fallback?.action?.run ?? null);
        }
      }
      if (this.items.length === 0 && ticker) {
        clearInterval(ticker);
        ticker = null;
      }
    },
  },
});
