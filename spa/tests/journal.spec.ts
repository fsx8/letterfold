import { describe, expect, it } from "vitest";
import {
  coalesceBroadcast,
  helloPayload,
  helloStateChanged,
  journalHelloFields,
  journalProbeCall,
  journalWaitCall,
  parseJournalProbe,
  parseSinceAnswer,
  parseWaitAnswer,
  pollIntervalFor,
  scopesFromChanges,
} from "../../sidecar/src/journal.js";

/**
 * WP 4.1 (fallback-first): the journal client's pure decisions. The
 * addon does not carry the journal today — the asserted fallbacks ARE
 * the current live behavior: probe failure → silent fallback to the
 * 60 s poll, hello byte-identical (no `journal` field).
 */

describe("journalWaitCall — bounded inside the RPC window", () => {
  it("asks for ≈10 s waits with a debounce", () => {
    const call = journalWaitCall();
    expect(call.name).toBe("waitForNewMail");
    expect(call.arguments.timeoutSeconds).toBe(10);
    expect(call.arguments.debounceMs).toBe(250);
  });

  it("clamps so the long-poll always RETURNS inside RPC_TIMEOUT_MS (20 s)", () => {
    expect(
      journalWaitCall({ timeoutSeconds: 300 }).arguments.timeoutSeconds,
    ).toBeLessThanOrEqual(15);
    expect(
      journalWaitCall({ timeoutSeconds: 0 }).arguments.timeoutSeconds,
    ).toBe(1);
    expect(journalWaitCall({ debounceMs: -5 }).arguments.debounceMs).toBe(0);
  });
});

describe("parseJournalProbe — the fallback decisions", () => {
  it("an rpc error (unknown tool) is `absent` — cached, never re-probed", () => {
    const decision = parseJournalProbe({
      ok: false,
      kind: "rpc",
      error: { message: "Unknown tool: getChangesSince" },
    });
    expect(decision.state).toBe("absent");
    expect(decision.token).toBeNull();
  });

  it("transport failures are `down` — retryable at the low floor", () => {
    const decision = parseJournalProbe({
      ok: false,
      kind: "down",
      error: "no JSON-RPC server",
    });
    expect(decision.state).toBe("down");
  });

  it("a successful answer is `live` and carries the token", () => {
    const decision = parseJournalProbe({
      ok: true,
      data: { changes: [], nextToken: "tok-9", resyncRequired: false },
    });
    expect(decision.state).toBe("live");
    expect(decision.token).toBe("tok-9");
  });

  it("a live answer without a token still counts (first call may omit it)", () => {
    expect(parseJournalProbe({ ok: true, data: {} }).state).toBe("live");
    expect(parseJournalProbe({ ok: true, data: {} }).token).toBeNull();
  });

  it("the probe call targets the upstream journal tool cheaply", () => {
    expect(journalProbeCall()).toEqual({
      name: "getChangesSince",
      arguments: {},
    });
  });
});

describe("parseWaitAnswer — wakes vs liveness timeouts", () => {
  it("an event burst wakes the loop", () => {
    const answer = parseWaitAnswer({
      events: [{ type: "new" }],
      timedOut: false,
    });
    expect(answer.woke).toBe(true);
    expect(answer.events).toHaveLength(1);
  });

  it("a timedOut wake is a heartbeat, not a burst", () => {
    const answer = parseWaitAnswer({ events: [], timedOut: true });
    expect(answer.woke).toBe(false);
    expect(answer.timedOut).toBe(true);
  });

  it("garbage payloads never wake and never crash", () => {
    expect(parseWaitAnswer(undefined).woke).toBe(false);
    expect(parseWaitAnswer("nonsense").events).toEqual([]);
    expect(parseWaitAnswer({ events: "not-an-array" }).woke).toBe(false);
  });
});

describe("parseSinceAnswer + scopesFromChanges — change→event mapping", () => {
  it("maps changes onto deduped {accountId, folderPath} scopes", () => {
    const { changes } = parseSinceAnswer({
      changes: [
        {
          type: "new",
          messageId: "m1",
          folderPath: "imap://a/INBOX",
          accountId: "acc1",
        },
        {
          type: "new",
          messageId: "m2",
          folderPath: "imap://a/INBOX",
          accountId: "acc1",
        }, // dedup
        {
          type: "removed",
          messageId: "m3",
          folderPath: "imap://a/Sent",
          accountId: "acc1",
        },
      ],
      nextToken: "tok-10",
      resyncRequired: false,
    });
    expect(scopesFromChanges(changes)).toEqual([
      { accountId: "acc1", folderPath: "imap://a/INBOX" },
      { accountId: "acc1", folderPath: "imap://a/Sent" },
    ]);
    expect(parseSinceAnswer({ changes: [], nextToken: "tok-10" }).token).toBe(
      "tok-10",
    );
  });

  it("junk shapes degrade to an empty scope (whole-scope fallback)", () => {
    expect(scopesFromChanges(undefined)).toEqual([]);
    expect(scopesFromChanges("junk")).toEqual([]);
    expect(
      scopesFromChanges([{ noFolder: true }, { folderPath: "" }, "row"]),
    ).toEqual([]);
  });

  it("resyncRequired is surfaced so the caller can full-flush", () => {
    expect(parseSinceAnswer({ resyncRequired: true }).resyncRequired).toBe(
      true,
    );
  });
});

describe("coalesceBroadcast — bursts merge to ≤1 broadcast per interval", () => {
  it("the first broadcast goes out immediately", () => {
    expect(coalesceBroadcast(1_000, 0, 3_000)).toEqual({
      broadcastNow: true,
      delayMs: 0,
    });
  });

  it("a burst inside the interval waits for the remainder", () => {
    expect(coalesceBroadcast(3_999, 1_000, 3_000)).toEqual({
      broadcastNow: false,
      delayMs: 1,
    });
    expect(coalesceBroadcast(2_000, 1_000, 3_000)).toEqual({
      broadcastNow: false,
      delayMs: 2_000,
    });
  });

  it("after the interval the gate reopens", () => {
    expect(coalesceBroadcast(4_001, 1_000, 3_000).broadcastNow).toBe(true);
  });
});

describe("journalHelloFields — the SPA contract stays untouched on fallback", () => {
  it("absent/down/unprobed hello is byte-identical to today (no journal field)", () => {
    expect(journalHelloFields("absent")).toEqual({});
    expect(journalHelloFields("down")).toEqual({});
    expect(journalHelloFields("unprobed")).toEqual({});
  });

  it("a live journal announces exactly journal: true", () => {
    expect(journalHelloFields("live")).toEqual({ journal: true });
  });
});

describe("helloPayload — one builder for the connect hello and every update", () => {
  const base = {
    unread: 4,
    pollMs: 60_000,
    heartbeatMs: 15_000,
    pollError: null,
    ts: "2026-11-26T10:00:00.000Z",
    journalState: "absent" as const,
  };

  it("the fallback hello stays byte-identical to the pre-journal shape", () => {
    expect(helloPayload(base)).toEqual({
      unread: 4,
      pollMs: 60_000,
      heartbeatMs: 15_000,
      pollError: null,
      ts: "2026-11-26T10:00:00.000Z",
    });
  });

  it("reports the ACTIVE interval and carries journal:true only when live", () => {
    expect(
      helloPayload({ ...base, pollMs: 300_000, journalState: "live" }),
    ).toEqual({
      unread: 4,
      pollMs: 300_000,
      heartbeatMs: 15_000,
      pollError: null,
      ts: "2026-11-26T10:00:00.000Z",
      journal: true,
    });
  });

  it("a degraded feed carries the poll error verbatim", () => {
    expect(
      helloPayload({ ...base, pollError: "commonpost unreachable" }).pollError,
    ).toBe("commonpost unreachable");
  });
});

describe("helloStateChanged — broadcast only on real transitions", () => {
  it("no change → no event (byte-identical silence)", () => {
    expect(
      helloStateChanged(
        { pollMs: 60_000, pollError: null },
        { pollMs: 60_000, pollError: null },
      ),
    ).toBe(false);
    expect(
      helloStateChanged(
        { pollMs: 300_000, pollError: "boom" },
        { pollMs: 300_000, pollError: "boom" },
      ),
    ).toBe(false);
  });

  it("a poll-interval move (journal live/absent) is a transition", () => {
    expect(
      helloStateChanged(
        { pollMs: 60_000, pollError: null },
        { pollMs: 300_000, pollError: null },
      ),
    ).toBe(true);
  });

  it("degrading and recovering are both transitions", () => {
    expect(
      helloStateChanged(
        { pollMs: 60_000, pollError: null },
        { pollMs: 60_000, pollError: "boom" },
      ),
    ).toBe(true);
    expect(
      helloStateChanged(
        { pollMs: 60_000, pollError: "boom" },
        { pollMs: 60_000, pollError: null },
      ),
    ).toBe(true);
    // a repeated identical error is NOT news
    expect(
      helloStateChanged(
        { pollMs: 60_000, pollError: "boom" },
        { pollMs: 60_000, pollError: "boom" },
      ),
    ).toBe(false);
  });
});

describe("pollIntervalFor — the ACTIVE interval choice (review fix)", () => {
  const POLL = 60_000;
  const JOURNAL = 300_000;

  it("poll mode (absent/down/unprobed) keeps the 60 s poll", () => {
    expect(pollIntervalFor("absent", POLL, JOURNAL)).toBe(POLL);
    expect(pollIntervalFor("down", POLL, JOURNAL)).toBe(POLL);
    expect(pollIntervalFor("unprobed", POLL, JOURNAL)).toBe(POLL);
  });

  it("a live journal demotes the poll to the reconciliation tick", () => {
    expect(pollIntervalFor("live", POLL, JOURNAL)).toBe(JOURNAL);
  });
});
