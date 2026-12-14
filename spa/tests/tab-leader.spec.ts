import { describe, expect, it } from "vitest";
import {
  createTabCoordinator,
  createTabElection,
  type TabChannelLike,
  type TabCoordinatorHooks,
  type TabMessage,
} from "../src/api/tab-coordination";

/**
 * WP 4.6: the leader-election state machine, driven against a mock
 * BroadcastChannel bus — the same invariants the two-page harness asserts
 * end-to-end (exactly one leader; leader loss promotes exactly one
 * survivor; the leader's rebroadcasts reach the follower's handlers).
 * The pure election half is clock-injected; the coordinator half uses
 * tiny real-time intervals so its actual setInterval heartbeats run.
 */

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** A manual bus: every post lands on every connected channel's handler. */
function makeBus() {
  const channels: Array<TabChannelLike & { __closed?: boolean }> = [];
  const factory = (): TabChannelLike => {
    const channel: TabChannelLike & { __closed?: boolean } = {
      postMessage(message: TabMessage) {
        if (channel.__closed) return; // a closed channel delivers nothing
        for (const peer of [...channels]) {
          if (peer === channel) continue;
          peer.onmessage?.({ data: structuredClone(message) });
        }
      },
      close() {
        channel.__closed = true;
        const index = channels.indexOf(channel);
        if (index >= 0) channels.splice(index, 1);
      },
      onmessage: null,
    };
    channels.push(channel);
    return channel;
  };
  return { factory, channels };
}

interface Probe {
  opens: number;
  closes: number;
  streamOpen: boolean;
  events: string[];
  states: boolean[];
  roleChanges: string[];
}

function probe(): Probe {
  return {
    opens: 0,
    closes: 0,
    streamOpen: false,
    events: [],
    states: [],
    roleChanges: [],
  };
}

function hooksOf(p: Probe): TabCoordinatorHooks {
  return {
    openStream() {
      p.opens += 1;
      p.streamOpen = true;
    },
    closeStream() {
      p.closes += 1;
      p.streamOpen = false;
    },
    onLedEvent(channel, payload) {
      p.events.push(
        `${channel}:${(payload as { unread?: number })?.unread ?? "?"}`,
      );
    },
    onLedState(up) {
      p.states.push(up);
    },
    onRoleChange(role) {
      p.roleChanges.push(role);
    },
  };
}

/** Small real-time election parameters (the interval runs for real). */
const FAST = { heartbeatMs: 25, staleMs: 90 };

describe("createTabElection (pure, clock-injected)", () => {
  it("elects the oldest id among alive members", () => {
    const now = 1_000_000;
    const election = createTabElection({ selfId: "b-tab", staleMs: 3_000 });
    expect(election.tick(now).role).toBe("leader"); // alone
    election.handleMessage({ kind: "hb", id: "a-tab", ts: now }, now);
    const snap = election.tick(now);
    expect(snap.role).toBe("follower");
    expect(snap.leaderId).toBe("a-tab");
    expect(snap.members).toEqual(["a-tab", "b-tab"]);
  });

  it("prunes silent members past the stale window", () => {
    const election = createTabElection({ selfId: "a-tab", staleMs: 3_000 });
    election.handleMessage(
      { kind: "hb", id: "z-tab", ts: 1_000_000 },
      1_000_000,
    );
    const snap = election.tick(1_000_000 + 3_001);
    expect(snap.members).toEqual(["a-tab"]);
    expect(snap.role).toBe("leader");
  });

  it("a bye hands leadership over on the next tick", () => {
    const now = 1_000_000;
    const election = createTabElection({ selfId: "b-tab", staleMs: 3_000 });
    election.handleMessage({ kind: "hb", id: "a-tab", ts: now }, now);
    election.handleMessage({ kind: "bye", id: "a-tab", ts: now }, now);
    expect(election.tick(now).role).toBe("leader");
  });
});

describe("createTabCoordinator (mock channel, real-time)", () => {
  it("elects exactly one leader and only that one opens the stream", async () => {
    const bus = makeBus();
    const a = probe();
    const b = probe();
    const ca = createTabCoordinator(hooksOf(a), {
      channelFactory: bus.factory,
      selfId: "a-old",
      ...FAST,
    });
    const cb = createTabCoordinator(hooksOf(b), {
      channelFactory: bus.factory,
      selfId: "b-new",
      ...FAST,
    });
    await sleep(120);
    expect(ca.role).toBe("leader");
    expect(cb.role).toBe("follower");
    expect(a.streamOpen).toBe(true);
    expect(b.streamOpen).toBe(false);
    ca.dispose();
    cb.dispose();
  });

  it("an abrupt leader kill promotes the survivor via the stale prune", async () => {
    const bus = makeBus();
    const a = probe();
    const b = probe();
    const ca = createTabCoordinator(hooksOf(a), {
      channelFactory: bus.factory,
      selfId: "a-old",
      ...FAST,
    });
    const cb = createTabCoordinator(hooksOf(b), {
      channelFactory: bus.factory,
      selfId: "b-new",
      ...FAST,
    });
    await sleep(120);
    expect(ca.role).toBe("leader");
    expect(b.streamOpen).toBe(false);
    // Abrupt kill: the leader's channel leaves the bus without a bye —
    // its heartbeats simply stop arriving (the page was closed).
    bus.channels[0]!.close();
    await sleep(200);
    expect(cb.role).toBe("leader");
    expect(b.streamOpen).toBe(true);
    // Every demotion closed what a promotion opened (no leaked stream).
    expect(b.closes).toBe(b.opens - 1);
    ca.dispose();
    cb.dispose();
  });

  it("the leader's rebroadcasts reach the follower's handlers", async () => {
    const bus = makeBus();
    const a = probe();
    const b = probe();
    const ca = createTabCoordinator(hooksOf(a), {
      channelFactory: bus.factory,
      selfId: "a-old",
      ...FAST,
    });
    const cb = createTabCoordinator(hooksOf(b), {
      channelFactory: bus.factory,
      selfId: "b-new",
      ...FAST,
    });
    await sleep(120);
    ca.broadcastEvent("mail", { unread: 7, previous: 5, ts: "t" });
    ca.broadcastState(true);
    expect(b.events).toContain("mail:7");
    expect(b.states).toContain(true);
    ca.dispose();
    cb.dispose();
  });

  it("a dispose leaves the election (bye) and the peer promotes at once", async () => {
    const bus = makeBus();
    const a = probe();
    const b = probe();
    const ca = createTabCoordinator(hooksOf(a), {
      channelFactory: bus.factory,
      selfId: "a-old",
      ...FAST,
    });
    const cb = createTabCoordinator(hooksOf(b), {
      channelFactory: bus.factory,
      selfId: "b-new",
      ...FAST,
    });
    await sleep(120);
    expect(ca.role).toBe("leader");
    ca.dispose(); // bye → the peer re-elects on the message, no prune wait
    expect(cb.role).toBe("leader");
    expect(b.streamOpen).toBe(true);
    cb.dispose();
  });

  it("without a channel the tab degrades to today's solo-stream behavior", () => {
    const p = probe();
    const c = createTabCoordinator(hooksOf(p), { channelFactory: () => null });
    expect(c.role).toBe("leader");
    expect(p.streamOpen).toBe(true);
    c.dispose();
    expect(p.streamOpen).toBe(false);
  });

  it("dispose is idempotent and closes the leader's stream once", () => {
    const p = probe();
    const c = createTabCoordinator(hooksOf(p), { channelFactory: () => null });
    c.dispose();
    c.dispose();
    expect(p.closes).toBe(1);
  });
});
