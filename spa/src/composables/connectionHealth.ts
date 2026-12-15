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
/** Epoch ms of the last probe that found Thunderbird reachable — the
 *  header pill's "N min ago" (a failed probe leaves it where it was, so a
 *  red pill still says when it last worked). */
const lastOkAt = ref<number | null>(null);
/** The add-on version the last dismissed notice (or a silent first boot)
 *  recorded; a probe reporting a different version raises the notice. */
const ADDON_VERSION_KEY = "letterfold.lastAddonVersion";
const addonUpdate = ref<{ from: string; to: string } | null>(null);
let inflight: Promise<void> | null = null;

/** A dead sidecar must not own the ONE probe's slot forever: the health
 *  fetch is raced against this window and the timeout resolves unhealthy
 *  (review fix, CodeRabbit) — inflight releases, a later check retries. */
const HEALTH_TIMEOUT_MS = 10_000;

/** Probe the backend once; the result lands in the shared refs. An expired
 *  access session answers the probe with the login page (outage
 *  2026-11-28, layer 4) — name it instead of a generic "not connected". */
export function checkHealth(opts: { silent?: boolean } = {}): Promise<void> {
  if (inflight) return inflight;
  // A silent (background) probe never flips `checking`: the header pill
  // would flash "Checking…" every minute for nothing.
  if (!opts.silent) checking.value = true;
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
      if (health.value?.commonpost?.reachable) lastOkAt.value = checkedAt.value;
      checking.value = false;
      inflight = null;
      noteAddonVersion(health.value);
      healStaleRead();
    }
  })();
  return inflight;
}

/** A saved-data banner ends only on a FRESH answer. When a probe finds the
 *  bridge healthy while that banner is up, re-read the register (the same
 *  action as the banner's Retry) — its fresh success clears the line; if
 *  the answer is still degraded the banner correctly stays. */
function healStaleRead(): void {
  const connection = useConnectionStore();
  if (!connection.staleReadAsOf) return;
  const current = health.value;
  if (current?.commonpost?.reachable && current.bridge?.status === "ok") {
    void connection.retryAll();
  }
}

/** Record/compare the add-on version a probe reported: the first version
 *  seen is stored silently; a later different one raises `addonUpdate`
 *  until dismissed. Storage failures never break the probe. */
function noteAddonVersion(current: HealthInfo | null): void {
  const next = current?.commonpost?.serverInfo?.version?.trim();
  if (!next) return;
  try {
    const prev = localStorage.getItem(ADDON_VERSION_KEY);
    if (!prev) {
      localStorage.setItem(ADDON_VERSION_KEY, next);
      return;
    }
    if (prev !== next) addonUpdate.value = { from: prev, to: next };
  } catch {
    /* storage unavailable — no notice, the probe answer still stands */
  }
}

/** Dismiss the add-on-updated notice, recording its version as seen. */
export function dismissAddonUpdate(): void {
  const pending = addonUpdate.value;
  if (!pending) return;
  try {
    localStorage.setItem(ADDON_VERSION_KEY, pending.to);
  } catch {
    /* storage unavailable — clearing the notice is still honest */
  }
  addonUpdate.value = null;
}

/** The shared probe state — read-only consumers destructure what they need. */
export function useConnectionHealth() {
  return {
    health,
    checking,
    checkedAt,
    lastOkAt,
    addonUpdate,
    dismissAddonUpdate,
    checkHealth,
  };
}

/** How often the open app re-verifies the backend in the background. The
 *  sidecar answers from a 5 s cache, so this is one cheap request a minute
 *  while the tab is visible — it is what keeps the header pill's age true
 *  instead of rotting between mail arrivals. */
const HEALTH_POLL_MS = 60_000;
/** A tab that comes back to the foreground re-verifies at once when the
 *  last answer is older than this. */
const HEALTH_RESUME_MS = 30_000;

/** Start the background re-probe (idempotent per call site: the returned
 *  stop function tears it down). Hidden tabs skip their ticks. */
export function startHealthPolling(): () => void {
  const tick = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    void checkHealth({ silent: true });
  };
  const onVisible = () => {
    if (document.hidden) return;
    if (
      checkedAt.value === null ||
      Date.now() - checkedAt.value > HEALTH_RESUME_MS
    ) {
      void checkHealth({ silent: true });
    }
  };
  const timer = setInterval(tick, HEALTH_POLL_MS);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

/** Short relative age for the pill: "just now", "2m ago", "3h ago". */
export function shortAge(then: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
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
  if (current?.bridge?.status === "down") {
    return { label: "Thunderbird isn't answering", ok: false };
  }
  if (current?.commonpost?.reachable) return { label: "Connected", ok: true };
  return { label: "Not connected", ok: false };
}
