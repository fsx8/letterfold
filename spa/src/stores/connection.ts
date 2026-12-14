/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { BackendError, getBackend } from "../api";
import { useAccountsStore } from "./accounts";
import { useMailStore } from "./mail";

/**
 * WP 2.12: honest connection state for the live tier. Three independent
 * signals, one banner:
 * - `live` — the SSE stream's own answer (null = unknown: mock mode, or no
 *   stream answer yet). The browser owns reconnects; this only reports.
 * - `failedCalls` — consecutive retryable failures of the register query,
 *   decayed to zero on the first success.
 * - `sessionExpired` — the access gate (Cloudflare Access) no longer
 *   admits this tab (outage 2026-11-28, layer 4): every fetch lands on the
 *   login page instead of the sidecar. Sticky BY DESIGN: only a successful
 *   authenticated call or the stream's own reconnect can clear it — the
 *   session state outranks the failure counter, and the banner branches on
 *   it before `degraded`.
 * The ground stays base-200/300; red lives in the status dot, never a
 * red ribbon (DESIGN.md).
 */

/** Pinned copy for the session banner (outage 2026-11-28, layer 4) — the
 *  vitest seam pins these strings; copy drift breaks it. */
export const SESSION_BANNER_TEXT =
  "Session expired — the access gate no longer admits this tab. " +
  "Open Letterfold in a new tab to sign in again; this register keeps its last known page.";
export const SESSION_NEW_TAB_LABEL = "Open a new tab";

export const useConnectionStore = defineStore("connection", {
  state: () => ({
    /** Stream up/down; null = unknown. */
    live: null as boolean | null,
    /** Consecutive retryable register-query failures. */
    failedCalls: 0,
    /** Access session expired mid-tab; sticky until authenticated success. */
    sessionExpired: false,
    /** The last read answered from the sidecar's stale cache (bridge-down
     *  window) — null when everything is fresh. */
    staleReadAsOf: null as string | null,
    /** Counts stale answers noted so far — a request compares the value it
     *  started with, so a degraded answer that arrived DURING it is never
     *  reported as a clean success (see `noteSuccess`). */
    staleSeq: 0,
  }),

  getters: {
    /** The banner condition: the stream is down, or calls keep failing.
     *  Deliberately independent of `sessionExpired` — the banner branches
     *  on the session first (session copy outranks the generic strip). */
    degraded(state): boolean {
      return state.live === false || state.failedCalls >= 2;
    },
  },

  actions: {
    noteFailure() {
      this.failedCalls += 1;
    },
    /** The envelope answered from the sidecar's last-good cache; the rail
     *  footer renders "as of" while this is set. A fresh answer clears it. */
    noteStaleRead(dataAsOf?: string) {
      this.staleSeq += 1;
      this.staleReadAsOf =
        typeof dataAsOf === "string" && dataAsOf
          ? dataAsOf
          : new Date().toISOString();
    },
    /** @param sinceStaleSeq the `staleSeq` the succeeding request started
     *  with. When a stale answer was noted since, the request was served
     *  from the sidecar's last-good cache — it reached the sidecar (so the
     *  failure count and the session state clear), but it is NOT proof
     *  that Thunderbird answers, so the saved-data banner must stay. */
    noteSuccess(sinceStaleSeq?: number) {
      this.failedCalls = 0;
      if (sinceStaleSeq === undefined || this.staleSeq === sinceStaleSeq) {
        this.staleReadAsOf = null;
      }
      // A successful authenticated call is only possible with a fresh
      // access cookie — success is the honest clear signal for the
      // session state (the register self-heals without a reload).
      this.sessionExpired = false;
    },

    /** Access session expired mid-tab. Idempotent; does not touch
     *  `failedCalls` — the session state outranks the counter. */
    noteSessionExpired() {
      this.sessionExpired = true;
    },

    /** The banner's one button: refresh the register, the tallies, and
     *  the health probe — the browser keeps owning the stream reconnect.
     *  It cannot restore an expired session; after the owner re-auths in
     *  another tab it is the right post-check. */
    async retryAll() {
      const mail = useMailStore();
      const accounts = useAccountsStore();
      this.failedCalls = 0;
      await Promise.allSettled([
        mail.refresh(),
        accounts.refreshUnread(),
        getBackend().getHealth(),
      ]);
    },

    /** Wire the seam's connection stream once per session (App.vue mount).
     *  Returns the unsubscribe, or null when the backend has no stream. */
    init(): (() => void) | null {
      const backend = getBackend();
      if (typeof backend.onConnectionChange !== "function") return null;
      return backend.onConnectionChange((up) => {
        this.live = up;
        if (up) {
          this.failedCalls = 0;
          // `staleReadAsOf` is deliberately NOT cleared here: the stream
          // reaching the sidecar says nothing about Thunderbird. Only a
          // fresh answer (noteSuccess) or a healthy probe's re-read
          // (checkHealth → retryAll) ends the saved-data line.
          // After re-auth the EventSource reconnects on its own and
          // `onopen` fires — that ends the session state too.
          this.sessionExpired = false;
        }
      });
    },
  },
});

/** True when a caught error should feed the banner's failed-call counter. */
export function isRetryableError(cause: unknown): boolean {
  return cause instanceof BackendError && cause.retryable;
}

/** True when a caught error is the session-expiry classification
 *  (mirrors isRetryableError; the banner branches on it first). */
export function isSessionExpiredError(cause: unknown): boolean {
  return cause instanceof BackendError && cause.kind === "session";
}
