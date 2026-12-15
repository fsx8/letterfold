/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Service worker registration + the update "last mile" (autoUpdate
 * semantics, no prompt UI).
 *
 * Why this module exists: registerType "autoUpdate" makes the generated
 * sw.js call skipWaiting() + clientsClaim(), so a newly discovered worker
 * activates immediately — but the page that discovered it keeps executing
 * the OLD bundle until it reloads. The plugin's injected register script
 * did a bare navigator.serviceWorker.register() with no reload wiring, so
 * an open PWA could run a stale bundle for its whole session. (This also
 * avoids the plugin's virtual:pwa-register module: it needs the
 * plugin-scoped workbox-window dependency, which pnpm's strict layout
 * does not expose to the app build.)
 *
 * Two parts:
 * 1. One guarded reload when an updated worker takes control (below).
 * 2. A forced update check when the app returns to the foreground — an
 *    installed PWA resumed from the launcher performs no navigation, so
 *    the browser's own navigation-time update check never fires (that is
 *    how a phone can sit on a days-old bundle across opens).
 */

const RELOAD_GUARD_KEY = "letterfold.sw.reloaded";
const RELOAD_COOLDOWN_MS = 30_000;
const UPDATE_CHECK_MIN_INTERVAL_MS = 60_000;

/**
 * Reload when a new worker takes control, guarded by a short timestamp
 * cooldown so back-to-back activations can never loop while long-lived PWA
 * sessions still pick up future updates days later.
 */
function guardedReload(): void {
  try {
    const prev = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) ?? "0");
    const now = Date.now();
    if (Number.isFinite(prev) && now - prev < RELOAD_COOLDOWN_MS) return;
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(now));
  } catch {
    // sessionStorage unavailable (private mode, storage quota): the
    // reload stays one-shot per controllerchange event regardless.
  }
  window.location.reload();
}

if ("serviceWorker" in navigator && !import.meta.env.DEV) {
  // updateViaCache "none": update checks must bypass the HTTP cache for
  // sw.js AND its importScripts — a freshable cached sw.js delays update
  // discovery by its whole freshness window (belt and braces alongside the
  // sidecar serving sw.js with Cache-Control: no-cache).
  //
  // Dev servers serve no sw.js (the worker exists only in the built
  // bundle — the offline body cache rides the PRODUCTION worker), so a
  // registration attempt there is guaranteed noise: the SPA fallback
  // answers text/html and the failure logged as a console error. Skip it.
  navigator.serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .catch((error: unknown) => {
      console.error("[letterfold] service worker registration failed", error);
    });

  // Whether a worker controlled this page when it loaded. The very first
  // install activates with clientsClaim() and fires controllerchange with
  // no prior controller — that is not an update, and reloading there
  // would just waste the fresh session; only a takeover OF a controlled
  // page is an update.
  let hadController = navigator.serviceWorker.controller !== null;

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    guardedReload();
  });

  let registration: ServiceWorkerRegistration | undefined;
  let lastUpdateCheck = 0;

  navigator.serviceWorker.ready
    .then((reg) => {
      registration = reg;
    })
    .catch(() => {});

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !registration) return;
    const now = Date.now();
    if (now - lastUpdateCheck < UPDATE_CHECK_MIN_INTERVAL_MS) return;
    lastUpdateCheck = now;
    // Best-effort: an offline resume must stay silent.
    registration.update().catch(() => {});
  });
}
