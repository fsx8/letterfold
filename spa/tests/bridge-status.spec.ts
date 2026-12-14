import { describe, expect, it } from "vitest";
import {
  bridgeGraceMs,
  bridgeStatus,
} from "../../sidecar/src/bridge-status.js";

/**
 * Outage-2026-11-28: /api/health gains the tools/call path's status so
 * "the sidecar is down" stops meaning two different things (initialize
 * green + register 502). The rules live in a pure module so this suite
 * pins them: the SSE poller's own observation (a countOnly tools/call
 * every poll interval) IS the bridge liveness signal.
 */

const POLL_MS = 60_000;

describe("bridgeGraceMs", () => {
  it("is two poll cadences plus the fixed grace", () => {
    expect(bridgeGraceMs(60_000)).toBe(150_000);
    expect(bridgeGraceMs(300_000)).toBe(630_000); // journal reconciliation tick
  });
});

describe("bridgeStatus — starting", () => {
  it("reports starting when no tools/call has answered since boot and nothing failed yet", () => {
    const now = 1_000_000_000_000;
    const s = bridgeStatus(
      { pollMs: POLL_MS, lastOkAt: null, lastError: null, lastErrorAt: null },
      now,
    );
    expect(s.status).toBe("starting");
    expect(s.lastOkAt).toBeNull();
    expect(s.ageMs).toBeNull();
    expect(s.pollMs).toBe(POLL_MS);
  });

  it("never-successful + failing is down, not starting (outage drill finding)", () => {
    const now = 1_000_000_000_000;
    const s = bridgeStatus(
      {
        pollMs: POLL_MS,
        lastOkAt: null,
        lastError:
          "commonpost unreachable (no JSON-RPC server on 127.0.0.1:8790)",
        lastErrorAt: now - 4_000,
      },
      now,
    );
    expect(s.status).toBe("down");
    expect(s.ageMs).toBeNull();
  });
});

describe("bridgeStatus — ok", () => {
  it("is ok with a recent success and no standing error", () => {
    const now = 1_000_000_000_000;
    const s = bridgeStatus(
      {
        pollMs: POLL_MS,
        lastOkAt: now - 10_000,
        lastError: null,
        lastErrorAt: null,
      },
      now,
    );
    expect(s.status).toBe("ok");
    expect(s.lastOkAt).toBe(new Date(now - 10_000).toISOString());
    expect(s.ageMs).toBe(10_000);
    expect(s.lastError).toBeNull();
    expect(s.lastErrorAt).toBeNull();
  });

  it("is ok at exactly the grace boundary (silence must exceed the budget)", () => {
    const now = 1_000_000_000_000;
    const grace = bridgeGraceMs(POLL_MS);
    const s = bridgeStatus(
      {
        pollMs: POLL_MS,
        lastOkAt: now - grace,
        lastError: null,
        lastErrorAt: null,
      },
      now,
    );
    expect(s.status).toBe("ok");
  });

  it("is ok inside the journal's long reconciliation cadence", () => {
    const now = 1_000_000_000_000;
    const s = bridgeStatus(
      {
        pollMs: 300_000,
        lastOkAt: now - 600_000,
        lastError: null,
        lastErrorAt: null,
      },
      now,
    );
    expect(s.status).toBe("ok");
  });
});

describe("bridgeStatus — down", () => {
  it("is down when the poll observed a failure, even with a recent success", () => {
    const now = 1_000_000_000_000;
    const s = bridgeStatus(
      {
        pollMs: POLL_MS,
        lastOkAt: now - 5_000,
        lastError:
          "commonpost unreachable (no JSON-RPC server on 127.0.0.1:8780)",
        lastErrorAt: now - 1_000,
      },
      now,
    );
    expect(s.status).toBe("down");
    expect(s.lastError).toContain("no JSON-RPC server");
    expect(s.lastErrorAt).toBe(new Date(now - 1_000).toISOString());
    // the last success is still reported: how old the last good data is
    expect(s.lastOkAt).toBe(new Date(now - 5_000).toISOString());
  });

  it("is down when the poll has been silent beyond the cadence budget", () => {
    const now = 1_000_000_000_000;
    const s = bridgeStatus(
      {
        pollMs: POLL_MS,
        lastOkAt: now - 151_000,
        lastError: null,
        lastErrorAt: null,
      },
      now,
    );
    expect(s.status).toBe("down");
  });
});
