<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { SESSION_BANNER_TEXT, SESSION_NEW_TAB_LABEL, useConnectionStore } from "../stores/connection";

/**
 * WP 2.12: the connection-lost banner — a thin honest strip that says the
 * live updates are down and offers one Retry all. The browser owns the
 * EventSource reconnect; this never pretends to fix the stream itself.
 * Red stays in the status dot (DESIGN.md — the ground stays paper).
 *
 * Outage 2026-11-28 (layer 4): when the access gate's session expired, the
 * generic "retrying" copy was a lie — retrying cannot restore a session,
 * and the PWA precache masks the login redirect. The session branch
 * outranks the degraded strip (exactly one banner renders) and hands over
 * the real remedy: open a new tab, sign in, come back — the register then
 * heals itself (next successful call + SSE onopen) without a reload, so
 * navigating away is never offered.
 */

const connection = useConnectionStore();

/** P2 item 5 (bug A3): stale reads render honestly — when the sidecar
 *  served its last-good cache during a bridge-down window, a quiet line
 *  names the data's age. It never outranks the session banner; the store
 *  clears it on the next fresh answer. */
const staleTime = computed(() => {
  if (!connection.staleReadAsOf) return null;
  const date = new Date(connection.staleReadAsOf);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
});

/** A user-gesture click, so no popup-blocker issue. The new tab hits the
 *  live gate (login page), the original tab keeps its state. */
function openNewTab() {
  window.open(window.location.origin, "_blank", "noopener");
}
</script>

<template>
  <div
    v-if="connection.sessionExpired"
    class="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-base-300 bg-base-200 px-[var(--inset)] py-1.5"
    role="status"
    aria-live="polite"
    data-testid="connection-banner-session"
  >
    <span class="status status-error flex-none" aria-hidden="true" />
    <span class="agate min-w-[180px] flex-1 sm:truncate">{{ SESSION_BANNER_TEXT }}</span>
    <div class="flex flex-none items-center gap-1">
      <button
        type="button"
        class="btn btn-ghost btn-xs agate h-6 flex-none gap-1"
        :aria-label="`${SESSION_NEW_TAB_LABEL} — sign in, then this tab recovers on its own`"
        @click="openNewTab"
      >
        <IconGlyph name="external" :size="12" />
        {{ SESSION_NEW_TAB_LABEL }}
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-xs agate h-6 flex-none gap-1"
        aria-label="Retry — serves as the post-sign-in check"
        @click="connection.retryAll()"
      >
        <IconGlyph name="refresh" :size="12" />
        Retry
      </button>
    </div>
  </div>
  <div
    v-else-if="connection.degraded"
    class="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-base-300 bg-base-200 px-[var(--inset)] py-1.5"
    role="status"
    aria-live="polite"
    data-testid="connection-banner"
  >
    <span class="status status-error flex-none" aria-hidden="true" />
    <span class="agate min-w-[180px] flex-1 sm:truncate">Live updates lost — retrying…</span>
    <button
      type="button"
      class="btn btn-ghost btn-xs agate h-6 flex-none gap-1"
      aria-label="Retry all — refresh messages, tallies and connection"
      @click="connection.retryAll()"
    >
      <IconGlyph name="refresh" :size="12" />
      Retry all
    </button>
  </div>
  <!-- P2 item 5: the quiet stale-read line (its own tier — degraded and
       session states outrank it; it clears when the store clears it). -->
  <div
    v-else-if="staleTime"
    class="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-base-300 bg-base-200 px-[var(--inset)] py-1.5"
    role="status"
    aria-live="polite"
    data-testid="stale-read-banner"
  >
    <span class="status status-warning flex-none" aria-hidden="true" />
    <span class="agate min-w-[180px] flex-1 sm:truncate">Showing saved data from {{ staleTime }} — Thunderbird isn't answering right now.</span>
  </div>
</template>
