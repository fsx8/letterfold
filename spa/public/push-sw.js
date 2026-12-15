/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Push + notification-click handlers for Letterfold's service worker.
 *
 * This file is importScripts'd by the workbox-generated sw.js (see
 * vite.config.ts → workbox.importScripts), keeping push concerns apart from
 * the precache manifest. Payload contract (sidecar POST /push/subscribe
 * store + SSE fan-out):
 *   count-only:  { unread: number, ts: string, test?: boolean }
 *   rich (opt-in, WP 4.3): + { sender, subject, messageRef, url }
 *
 * The display decision below mirrors spa/src/composables/pushCopy.ts
 * (renderPushDisplay) — KEEP IN SYNC; this classic script cannot import
 * ES modules, and the mock harness executes THIS file's logic against
 * synthesized payloads.
 */

/*
 * Navigation policy (2026-12-07 stale-PWA incident): the workbox
 * NavigationRoute served the PRECACHED index.html for every navigation
 * without touching the network. Behind a cookie-gating proxy
 * (Cloudflare Access) that mask has a deadly failure mode — an expired
 * session is invisible forever:
 *   - a reloaded page gets the cached shell (the login page never shows),
 *   - the update path dies too: the fresh sw.js / precache responses are
 *     302s to the login HTML, so a discovered worker fails to install and
 *     the old one stays active.
 * The phone could then sit on a weeks-old bundle across reloads.
 *
 * The fix (stale-pwa-diagnosis-2026-11-28.md, 2026-12-07 follow-up):
 * network-first navigations with the precache as an OFFLINE-ONLY
 * fallback. A 302 to the Access login now renders in the app window
 * (sign in, come back), and a plain reload always fetches the current
 * shell; offline still boots.
 *
 * One bound on that policy: a network-first fetch with NO timeout
 * hangs on a stalled mobile connection (headers never arrive, the
 * fetch never rejects) instead of falling back. Navigations therefore
 * carry a response timeout — any RESOLVED response still wins
 * verbatim (a redirect to the login page included, however it got
 * there), and only a rejection or a timeout reaches the precache.
 *
 * This file is importScripts'd by the generated sw.js BEFORE the workbox
 * routes register, and this is the worker's ONLY navigation handler
 * (vite.config.ts no longer sets workbox.navigateFallback), so this
 * listener fully owns navigation responses.
 */
const NAV_FALLBACK_HTML = "index.html";

// Bound on network-first navigations: time-to-response-headers only
// (fetch resolves at headers; the body then streams free of the timer).
// 10 s is far beyond a healthy proxy redirect, short enough that a
// stalled connection on a phone stops spinning and boots the shell.
const NAV_NETWORK_TIMEOUT_MS = 10_000;

async function networkFirstNavigation(request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAV_NETWORK_TIMEOUT_MS);
  try {
    // Any resolved response wins verbatim — a 302-followed proxy login
    // page included. Never masked: fallthrough happens ONLY on a fetch
    // rejection (offline/error) or the timeout above (stall).
    return await fetch(request, { signal: controller.signal });
  } catch {
    return precacheShellFallback();
  } finally {
    clearTimeout(timer);
  }
}

async function precacheShellFallback() {
  try {
    const names = await caches.keys();
    const precacheName = names.find((name) =>
      name.startsWith("workbox-precache"),
    );
    if (precacheName) {
      // Workbox precache keys carry a __WB_REVISION__ query param — a
      // plain URL match would miss, so ignoreSearch is load-bearing.
      const shell = await caches
        .open(precacheName)
        .then((cache) =>
          cache.match(NAV_FALLBACK_HTML, { ignoreSearch: true }),
        );
      if (shell) return shell;
    }
  } catch {
    /* fall through to the honest offline answer */
  }
  // Truly nothing to show (first install, offline, empty precache): let
  // the navigation fail like a plain browser would.
  return new Response("<h1>Letterfold is offline</h1>", {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  if (request.mode !== "navigate") return;
  // Same-origin only: an external link opened from the app window must
  // behave like a plain browser navigation (fail offline, never fall
  // back to Letterfold's shell).
  if (new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(networkFirstNavigation(request));
});

/** The WP 4.3 display decision (mirror of pushCopy.renderPushDisplay). */
function renderDisplay(payload) {
  const unread =
    typeof payload.unread === "number" && Number.isFinite(payload.unread)
      ? payload.unread
      : null;
  const sender = typeof payload.sender === "string" ? payload.sender : "";
  const subject = typeof payload.subject === "string" ? payload.subject : "";
  const url =
    typeof payload.url === "string" && payload.url.startsWith("/f/")
      ? payload.url
      : null;
  const title =
    unread !== null && unread > 0
      ? `Letterfold — ${unread} unread`
      : "Letterfold";
  let body;
  if (sender && subject) {
    body = `${sender} — ${subject}`; // the opt-in rich body
  } else if (unread !== null && unread > 0) {
    body = payload.test
      ? `${unread} unread in the register — test notification`
      : "New mail arrived in the register";
  } else {
    body = payload.test
      ? "Test notification — the register is current"
      : "The register was updated";
  }
  return { title, body, url, unread };
}

// Exposed for the harnesses (they execute this file with a self shim and
// drive the copy branches against synthesized payloads). Harmless in the
// deployed worker.
self.__letterfoldPushDisplay = renderDisplay;

self.addEventListener("push", (event) => {
  let payload = { unread: null, ts: "", test: false };
  try {
    payload = event.data ? event.data.json() : payload;
  } catch {
    /* a malformed payload still deserves a visible notification */
  }
  const display = renderDisplay(payload);
  event.waitUntil(
    self.registration.showNotification(display.title, {
      body: display.body,
      tag: "letterfold-mail",
      renotify: true,
      data: {
        unread: payload.unread,
        ts: payload.ts,
        test: !!payload.test,
        url: display.url, // WP 4.3: the /f/<token>/<id> deep link when present
      },
      // Icon paths are served from the app root (same directory as sw.js).
      icon: "pwa-192.png",
      badge: "pwa-192.png",
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url;
  const unread =
    typeof event.notification.data?.unread === "number"
      ? event.notification.data.unread
      : null;
  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const target = typeof url === "string" ? url : "/";
      let focused = null;
      for (const client of clientList) {
        if ("focus" in client) {
          focused = await client.focus();
          break;
        }
      }
      if (focused) {
        // Count-only notifications point to "/" — focusing the live app is
        // enough and avoids reloading away an open composer or scroll state.
        // Only deep-link notifications (with a message token / path) navigate.
        if (target && target !== "/") {
          try {
            await focused.navigate(target);
          } catch {
            focused.postMessage({ type: "letterfold-navigate", url: target });
          }
        }
      } else {
        focused = await self.clients.openWindow(target);
      }
      // Badge-on-click nicety (WP 2.22's mirror, guarded — phones first).
      try {
        if (unread !== null && unread > 0 && self.navigator?.setAppBadge) {
          self.navigator.setAppBadge(unread);
        } else if (self.navigator?.clearAppBadge) {
          self.navigator.clearAppBadge();
        }
      } catch {
        /* badge APIs are absent in most desktop contexts — cosmetic only */
      }
      return focused;
    })(),
  );
});
