/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { ref } from "vue";
import { getBackend, type HealthInfo } from "../api";
import {
  isSessionExpiredError,
  useConnectionStore,
} from "../stores/connection";

/**
 * The ONE health probe. Module-level state + check function, so every
 * consumer (the top bar's status chip, Settings → Diagnostics, anything
 * later) reads the same answer without each surface running its own
 * poller. `checkHealth()` is idempotent-safe: a concurrent call waits on
 * the in-flight promise instead of doubling the request.
 */

const health = ref<HealthInfo | null>(null);
const checking = ref(false);
/** Epoch ms of the last COMPLETED probe (success or failure) — shared so
 *  every consumer renders the same "checked N s ago" for the result it
 *  sees, even when another surface (the header chip) ran the probe. */
const checkedAt = ref<number | null>(null);
let inflight: Promise<void> | null = null;

/** A dead sidecar must not own the ONE probe's slot forever: the health
 *  fetch is raced against this window and the timeout resolves unhealthy
 *  (review fix, CodeRabbit) — inflight releases, a later check retries. */
const HEALTH_TIMEOUT_MS = 10_000;

/** Probe the backend once; the result lands in the shared refs. An expired
 *  access session answers the probe with the login page (outage
 *  2026-11-28, layer 4) — name it instead of a generic "not connected". */
export function checkHealth(): Promise<void> {
  if (inflight) return inflight;
  checking.value = true;
  inflight = (async () => {
    try {
      health.value = await Promise.race([
        getBackend().getHealth(),
        new Promise<HealthInfo>((resolve) =>
          setTimeout(() => resolve({ ok: false }), HEALTH_TIMEOUT_MS),
        ),
      ]);
    } catch (cause) {
      if (isSessionExpiredError(cause))
        useConnectionStore().noteSessionExpired();
      health.value = { ok: false };
    } finally {
      checkedAt.value = Date.now();
      checking.value = false;
      inflight = null;
    }
  })();
  return inflight;
}

/** The shared probe state — read-only consumers destructure what they need. */
export function useConnectionHealth() {
  return { health, checking, checkedAt, checkHealth };
}

/** The compact header chip's status line, derived once from the shared
 *  probe + the connection store (exact copy parity with the old rail
 *  footer — session-expired and stale-read outrank the plain states). */
export function connectionStatusLine(
  connection: { sessionExpired: boolean; staleReadAsOf: string | null },
  current: HealthInfo | null,
): { label: string; ok: boolean } {
  if (connection.sessionExpired) {
    return { label: "Session expired — sign in from a new tab", ok: false };
  }
  if (connection.staleReadAsOf) {
    return {
      label: `Reading from the last good register (as of ${new Date(connection.staleReadAsOf).toLocaleTimeString()})`,
      ok: false,
    };
  }
  if (current?.commonpost?.reachable) return { label: "Connected", ok: true };
  return { label: "Not connected", ok: false };
}
