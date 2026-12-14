/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 4.6: multi-tab coordination over BroadcastChannel("letterfold").
 *
 * Problem: every tab opened its own EventSource("/events") — N tabs meant
 * N connections and N refresh bursts per event. Design: one heartbeat
 * leader election (the ALIVE member with the oldest id leads — ids carry
 * their join timestamp, so the tiebreak is deterministic). The leader
 * owns the EventSource and rebroadcasts `hello`/`mail` and connection
 * state to the followers, which feed the SAME listeners fan-out — store
 * code is untouched, only the transport in real-backend.ts is wrapped.
 * Leader loss (channel silence past staleMs, or an explicit bye on
 * unload) → the next-oldest member promotes itself and reopens the
 * stream. Two tabs starting in the same instant may both briefly claim
 * leadership until the first heartbeat exchange — that resolves into one
 * leader within one heartbeat; at worst a redundant connection, never
 * lost events.
 *
 * The election state machine is pure and separately exported
 * (`createTabElection`) so vitest can drive it against a mock channel;
 * Browsers without BroadcastChannel degrade to today's behavior (every
 * tab streams for itself) — feature-detected, never a hard dependency.
 */

/** One message on the coordination channel. */
export interface TabMessage {
  kind: "hb" | "bye" | "event" | "state";
  /** Sender tab id (join-timestamp-prefixed; lexicographic = age order). */
  id: string;
  ts: number;
  /** `event` messages only: which stream channel the payload belongs to. */
  channel?: "hello" | "mail";
  /** `event` messages only: the parsed SSE payload. */
  payload?: unknown;
  /** `state` messages only: the stream's connection state. */
  up?: boolean;
}

export type TabRole = "leader" | "follower";

export interface ElectionSnapshot {
  role: TabRole;
  leaderId: string | null;
  /** Alive member ids INCLUDING self, oldest first. */
  members: string[];
}

export interface TabElectionOptions {
  /** This tab's id (defaults to a join-timestamp-prefixed random id). */
  selfId?: string;
  /** Heartbeats older than this are pruned. Must exceed the heartbeat
   *  interval; the default tolerates a busy main thread. */
  staleMs?: number;
}

export interface TabElection {
  readonly selfId: string;
  /** Record a peer message (heartbeat or bye). Returns the snapshot AFTER
   *  the message — a `bye` prunes the sender, handing leadership over on
   *  the next tick. */
  handleMessage(message: TabMessage, now: number): ElectionSnapshot;
  /** Prune stale members and re-elect. Called on every heartbeat. */
  tick(now: number): ElectionSnapshot;
}

export function createTabElection(
  options: TabElectionOptions = {},
): TabElection {
  const selfId =
    options.selfId ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const staleMs = options.staleMs ?? 3_000;
  /** id → last-seen epoch ms (peers only; self is added at tick time). */
  const members = new Map<string, number>();

  function elect(now: number): ElectionSnapshot {
    for (const [id, lastSeen] of members) {
      if (now - lastSeen > staleMs) members.delete(id);
    }
    const alive = [selfId, ...members.keys()].sort();
    const leaderId = alive[0] ?? selfId;
    return {
      role: leaderId === selfId ? "leader" : "follower",
      leaderId,
      members: alive,
    };
  }

  return {
    selfId,
    handleMessage(message, now) {
      if (message.kind === "hb") members.set(message.id, now);
      else if (message.kind === "bye") members.delete(message.id);
      return elect(now);
    },
    tick(now) {
      return elect(now);
    },
  };
}

/* ---- the wire-level coordinator (used by the real backend) ---- */

/** The slice of BroadcastChannel the coordinator needs (injectable for tests). */
export interface TabChannelLike {
  postMessage(message: TabMessage): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface TabCoordinatorHooks {
  /** The leader opens the shared stream here. */
  openStream(): void;
  /** Demotion/dispose closes it here. */
  closeStream(): void;
  /** A `hello`/`mail` event led in by the stream owner (self or peer). */
  onLedEvent(channel: "hello" | "mail", payload: unknown): void;
  /** The stream's connection state (self or peer). */
  onLedState(up: boolean): void;
  /** Role flips (leadership gained/lost) — used by tests and telemetry. */
  onRoleChange?(role: TabRole): void;
}

export interface TabCoordinatorOptions {
  channelId?: string;
  /** Test seam: pin this tab's election id (defaults to a fresh one). */
  selfId?: string;
  heartbeatMs?: number;
  staleMs?: number;
  now?: () => number;
  /** Test seam: channel factory override (mock BroadcastChannel). */
  channelFactory?: (channelId: string) => TabChannelLike | null;
}

export interface TabCoordinator {
  readonly role: TabRole;
  /** Leader-only: share one parsed stream payload with the followers. */
  broadcastEvent(channel: "hello" | "mail", payload: unknown): void;
  /** Leader-only: share the stream's connection state. */
  broadcastState(up: boolean): void;
  /** Leave the election (bye + close). Idempotent. */
  dispose(): void;
}

export function createTabCoordinator(
  hooks: TabCoordinatorHooks,
  options: TabCoordinatorOptions = {},
): TabCoordinator {
  const channelId = options.channelId ?? "letterfold";
  const heartbeatMs = options.heartbeatMs ?? 1_000;
  const staleMs = options.staleMs ?? 3_000;
  const now = options.now ?? (() => Date.now());
  let channel: TabChannelLike | null;
  if (options.channelFactory !== undefined) {
    channel = options.channelFactory(channelId);
  } else if (typeof BroadcastChannel !== "undefined") {
    // Adapter: the native channel's MessageEvent is narrowed to the one
    // field the coordination protocol reads.
    const native = new BroadcastChannel(channelId);
    const adapter: TabChannelLike = {
      postMessage: (message) => native.postMessage(message),
      close: () => native.close(),
      onmessage: null,
    };
    native.onmessage = (event) => adapter.onmessage?.({ data: event.data });
    channel = adapter;
  } else {
    channel = null;
  }

  const election = createTabElection({
    staleMs,
    ...(options.selfId ? { selfId: options.selfId } : {}),
  });
  let role: TabRole = "follower";
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  function post(message: TabMessage) {
    try {
      channel?.postMessage(message);
    } catch {
      /* a closed channel is not a failure of the stream itself */
    }
  }

  function setRole(next: TabRole) {
    if (next === role) return;
    role = next;
    if (role === "leader") hooks.openStream();
    else hooks.closeStream();
    hooks.onRoleChange?.(role);
  }

  function survey() {
    setRole(election.tick(now()).role);
  }

  function announce() {
    post({ kind: "hb", id: election.selfId, ts: now() });
  }

  if (!channel) {
    // No coordination possible: behave exactly as before — this tab owns
    // the stream, unconditionally.
    role = "leader";
    hooks.openStream();
  } else {
    channel.onmessage = (event) => {
      if (disposed) return;
      const message = event.data as TabMessage;
      if (
        !message ||
        typeof message !== "object" ||
        typeof message.id !== "string"
      )
        return;
      if (message.id === election.selfId) return; // our own echo
      if (message.kind === "event") {
        if (message.channel === "hello" || message.channel === "mail") {
          hooks.onLedEvent(message.channel, message.payload);
        }
        return;
      }
      if (message.kind === "state") {
        hooks.onLedState(message.up === true);
        return;
      }
      election.handleMessage(message, now());
      // A heartbeat may reveal an OLDER member: demote at once. A bye may
      // hand leadership to us: re-elect at once.
      survey();
    };
    announce();
    survey();
    timer = setInterval(() => {
      announce();
      survey();
    }, heartbeatMs);
  }

  return {
    get role() {
      return role;
    },
    broadcastEvent(channel: "hello" | "mail", payload: unknown) {
      if (role !== "leader") return;
      post({ kind: "event", id: election.selfId, ts: now(), channel, payload });
    },
    broadcastState(up: boolean) {
      if (role !== "leader") return;
      post({ kind: "state", id: election.selfId, ts: now(), up });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer) clearInterval(timer);
      post({ kind: "bye", id: election.selfId, ts: now() });
      if (channel) {
        channel.onmessage = null;
        channel.close();
      }
      if (role === "leader") hooks.closeStream();
    },
  };
}
