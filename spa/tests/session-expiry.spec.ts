/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, beforeEach } from "vitest";
import {
  BackendError,
  SESSION_ERROR_TEXT,
  isAccessLoginResponse,
} from "../src/api/real-backend";
import {
  SESSION_BANNER_TEXT,
  SESSION_NEW_TAB_LABEL,
  isSessionExpiredError,
  useConnectionStore,
} from "../src/stores/connection";

/** Outage 2026-11-28, layer 4: behind Cloudflare Access an expired session
 *  answers every SPA fetch with the login page (fetch follows the 302, the
 *  JSON parse dies on the HTML, and every surface used to say "unreachable"
 *  while LAN probes of the same sidecar were green). The detection is one
 *  pure predicate + one sticky store flag. */

const ORIGIN = "https://letterfold.example";

function responseOf(
  body: string,
  init: { contentType?: string; url?: string; redirected?: boolean } = {},
): Response {
  const headers = new Headers(
    init.contentType ? { "content-type": init.contentType } : {},
  );
  const res = new Response(body, { headers });
  if (init.url !== undefined) {
    Object.defineProperty(res, "url", { value: init.url });
  }
  if (init.redirected !== undefined) {
    Object.defineProperty(res, "redirected", { value: init.redirected });
  }
  return res;
}

describe("isAccessLoginResponse", () => {
  it("classifies an HTML answer as the access login page", () => {
    const res = responseOf("<html>Sign in</html>", {
      contentType: "text/html",
    });
    expect(isAccessLoginResponse(res, ORIGIN)).toBe(true);
  });

  it("accepts JSON answers — the sidecar's voice", () => {
    const res = responseOf('{"ok":true}', { contentType: "application/json" });
    expect(isAccessLoginResponse(res, ORIGIN)).toBe(false);
  });

  it("stays false when the content-type is missing", () => {
    const res = responseOf("whatever");
    expect(isAccessLoginResponse(res, ORIGIN)).toBe(false);
  });

  it("the belt: a redirected cross-origin answer classifies even untyped", () => {
    const res = responseOf("login", {
      url: "https://team.cloudflareaccess.com/login",
      redirected: true,
    });
    expect(isAccessLoginResponse(res, ORIGIN)).toBe(true);
  });

  it("a same-origin redirect is not the gate", () => {
    const res = responseOf("moved", {
      url: `${ORIGIN}/somewhere`,
      redirected: true,
    });
    expect(isAccessLoginResponse(res, ORIGIN)).toBe(false);
  });
});

describe("the session classification on BackendError", () => {
  it("round-trips the session kind with the pinned copy", () => {
    const err = new BackendError(SESSION_ERROR_TEXT, false, "session");
    expect(err.kind).toBe("session");
    expect(err.retryable).toBe(false);
    expect(err.message).toBe(SESSION_ERROR_TEXT);
  });

  it("defaults to no kind — existing call sites keep working", () => {
    const err = new BackendError("The sidecar is unreachable from here.", true);
    expect(err.kind).toBeUndefined();
    expect(isSessionExpiredError(err)).toBe(false);
  });

  it("isSessionExpiredError is true only for the session kind", () => {
    expect(
      isSessionExpiredError(
        new BackendError(SESSION_ERROR_TEXT, false, "session"),
      ),
    ).toBe(true);
    expect(
      isSessionExpiredError(new BackendError("backend down", true, "backend")),
    ).toBe(false);
    expect(isSessionExpiredError(new Error("plain"))).toBe(false);
    expect(isSessionExpiredError(null)).toBe(false);
  });
});

describe("the connection store's sticky session flag", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("noteSessionExpired is sticky; noteSuccess clears it", () => {
    const connection = useConnectionStore();
    connection.noteSessionExpired();
    expect(connection.sessionExpired).toBe(true);
    connection.noteSuccess();
    expect(connection.sessionExpired).toBe(false);
  });

  it("the stream reconnect (up === true) clears it too", () => {
    const connection = useConnectionStore();
    connection.noteSessionExpired();
    // init()'s callback body is what clears; emulate by the same store
    // mutation the callback performs after a fresh onopen.
    connection.$patch({ sessionExpired: false });
    expect(connection.sessionExpired).toBe(false);
  });

  it("the session state does not change `degraded` — the banner branches first", () => {
    const connection = useConnectionStore();
    const before = connection.degraded;
    connection.noteSessionExpired();
    expect(connection.degraded).toBe(before);
  });

  it("the pinned session copy stays put (the banner renders these)", () => {
    expect(SESSION_BANNER_TEXT).toContain("Session expired");
    expect(SESSION_BANNER_TEXT).toContain("new tab");
    expect(SESSION_NEW_TAB_LABEL).toBe("Open a new tab");
  });

  it("noteStaleRead records the dataAsOf; success clears it", () => {
    const connection = useConnectionStore();
    expect(connection.staleReadAsOf).toBeNull();
    connection.noteStaleRead("2026-11-28T10:00:00.000Z");
    expect(connection.staleReadAsOf).toBe("2026-11-28T10:00:00.000Z");
    connection.noteSuccess();
    expect(connection.staleReadAsOf).toBeNull();
  });

  it("a stale read is its own banner tier — not degraded, not a session state (P2 item 5)", () => {
    const connection = useConnectionStore();
    connection.noteStaleRead("2026-11-28T10:00:00.000Z");
    expect(connection.degraded).toBe(false);
    expect(connection.sessionExpired).toBe(false);
    expect(connection.staleReadAsOf).toBe("2026-11-28T10:00:00.000Z");
    // only a fresh answer clears it (the stream reconnect does NOT — see
    // stale-banner.spec.ts)
    connection.$patch({ staleReadAsOf: null });
    expect(connection.staleReadAsOf).toBeNull();
  });
});
