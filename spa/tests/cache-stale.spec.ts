import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cachedCallMeta,
  flushTool,
  flushWhere,
} from "../../sidecar/src/cache.js";

/**
 * Outage-2026-11-28: the register keeps working during a bridge-down
 * window. cache.js already served TTL-aged entries stale-while-revalidate;
 * what it did NOT do was survive a FLUSH right before an outage: flushes
 * used to delete, so the first post-flush read (a write just happened, a
 * poll just moved mail) hit the bridge, failed, and 502'd the register
 * with no last-good answer. Flushes now MARK entries; a marked entry
 * refreshes synchronously on the next access (identical behavior on a
 * working bridge) and serves its last good value with `stale: true` when
 * the bridge is unreachable ('down'/'forbidden'). Tool-level 'rpc' errors
 * are valid answers from a working server and must still surface.
 */

/** Let a background (void) refresh's microtasks land under fake timers. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function downErr(port = 8780): Error {
  const err = new Error(`no JSON-RPC server on 127.0.0.1:${port}`);
  (err as unknown as { kind: string }).kind = "down";
  return err;
}

describe("cache — the outage answer (flushed + bridge down)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fresh entries answer without re-fetching and are not stale", async () => {
    let calls = 0;
    const fetcher = vi.fn(async () => ({ n: ++calls }));
    const first = await cachedCallMeta(
      "searchMessages",
      { query: "fresh-1" },
      fetcher,
    );
    const second = await cachedCallMeta(
      "searchMessages",
      { query: "fresh-1" },
      fetcher,
    );
    expect(first).toMatchObject({
      cached: false,
      stale: false,
      value: { n: 1 },
    });
    expect(second).toMatchObject({
      cached: true,
      stale: false,
      value: { n: 1 },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("flushed + bridge down serves the last good value with stale: true", async () => {
    const args = { query: "outage-1" };
    const good = await cachedCallMeta("searchMessages", args, async () => ({
      v: "good",
    }));
    expect(good.stale).toBe(false);
    flushTool("searchMessages");
    const served = await cachedCallMeta("searchMessages", args, async () => {
      throw downErr();
    });
    expect(served.stale).toBe(true);
    expect(served.value).toEqual({ v: "good" });
    expect(served.at).toBe(1_000_000_000_000); // the fetch time, for "as of"
  });

  it("forbidden (token rejected) also serves stale — the sidecar cannot know better", async () => {
    const args = { query: "outage-forbidden" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: 1 }));
    flushTool("searchMessages");
    const err = new Error("invalid auth token");
    (err as unknown as { kind: string }).kind = "forbidden";
    const served = await cachedCallMeta("searchMessages", args, async () => {
      throw err;
    });
    expect(served.stale).toBe(true);
    expect(served.value).toEqual({ v: 1 });
  });

  it("a tool-level rpc error surfaces even when a stale value exists", async () => {
    const args = { query: "outage-rpc" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: 1 }));
    flushTool("searchMessages");
    const err = new Error("bad arguments");
    (err as unknown as { kind: string }).kind = "rpc";
    await expect(
      cachedCallMeta("searchMessages", args, async () => {
        throw err;
      }),
    ).rejects.toThrow("bad arguments");
  });

  it("bridge recovery replaces the value: the next access is fresh again", async () => {
    const args = { query: "recovery-1" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: "old" }));
    flushTool("searchMessages");
    const degraded = await cachedCallMeta("searchMessages", args, async () => {
      throw downErr();
    });
    expect(degraded.stale).toBe(true);
    // the bridge is back: the same single-flight refresh path now succeeds
    const fresh = await cachedCallMeta("searchMessages", args, async () => ({
      v: "new",
    }));
    expect(fresh).toMatchObject({
      stale: false,
      cached: false,
      value: { v: "new" },
    });
    // and a third caller rides the fresh entry
    const again = await cachedCallMeta("searchMessages", args, async () => ({
      v: "newer",
    }));
    expect(again).toMatchObject({
      stale: false,
      cached: true,
      value: { v: "new" },
    });
  });

  it("flushed entries refresh SYNCHRONOUSLY on a working bridge (post-write reads stay fresh)", async () => {
    const args = { query: "flush-sync-1" };
    await cachedCallMeta("searchMessages", args, async () => ({
      v: "pre-write",
    }));
    flushTool("searchMessages");
    const served = await cachedCallMeta("searchMessages", args, async () => ({
      v: "post-write",
    }));
    expect(served).toMatchObject({
      stale: false,
      cached: false,
      value: { v: "post-write" },
    });
  });

  it("past MAX_STALE the last good value is dropped: the honest failure returns", async () => {
    const args = { query: "max-stale-1" };
    await cachedCallMeta("searchMessages", args, async () => ({
      v: "ancient",
    }));
    flushTool("searchMessages");
    // 15 min default cap — past it, even a bridge-down may not serve this
    vi.setSystemTime(1_000_000_000_000 + 15 * 60_000 + 1);
    await expect(
      cachedCallMeta("searchMessages", args, async () => {
        throw downErr();
      }),
    ).rejects.toThrow("no JSON-RPC server");
    // the expired entry is gone: a working bridge repopulates from scratch
    const fresh = await cachedCallMeta("searchMessages", args, async () => ({
      v: "repatriated",
    }));
    expect(fresh).toMatchObject({ stale: false, value: { v: "repatriated" } });
  });

  it("concurrent callers of a flushed key share one refresh (single-flight)", async () => {
    const args = { query: "single-flight-1" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: "first" }));
    flushTool("searchMessages");
    let resolveFetch!: (v: unknown) => void;
    const fetcher = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const p1 = cachedCallMeta("searchMessages", args, fetcher);
    const p2 = cachedCallMeta("searchMessages", args, fetcher);
    resolveFetch({ v: "second" });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r1.value).toEqual({ v: "second" });
    expect(r2.value).toEqual({ v: "second" });
    expect(r1.stale).toBe(false);
  });

  it("flushWhere marks only matching keys; non-matching keys stay fresh", async () => {
    const matching = {
      query: "scoped",
      folderPath: "imap://ada@mail.example/INBOX",
    };
    const other = {
      query: "scoped",
      folderPath: "imap://ada@mail.example/Sent",
    };
    await cachedCallMeta("searchMessages", matching, async () => ({ v: 1 }));
    await cachedCallMeta("searchMessages", other, async () => ({ v: 2 }));
    flushWhere(
      "searchMessages",
      (a) => a.folderPath === "imap://ada@mail.example/INBOX",
    );
    // matching key: refreshes synchronously (fetcher called again)
    let calls = 0;
    const servedMatching = await cachedCallMeta(
      "searchMessages",
      matching,
      async () => ({
        v: ++calls,
      }),
    );
    expect(servedMatching.cached).toBe(false);
    // non-matching key: still fresh (no fetcher call)
    const servedOther = await cachedCallMeta(
      "searchMessages",
      other,
      async () => ({ v: "never" }),
    );
    expect(servedOther.cached).toBe(true);
    expect(servedOther.stale).toBe(false);
  });

  it("TTL-aged entries on a healthy bridge are served and revalidated WITHOUT the degraded flag", async () => {
    // Regression (2026-12-14): every read past its TTL used to answer
    // `stale: true`, which the SPA renders as "Thunderbird isn't answering
    // right now" — a normal reload after a minute of idle flashed the
    // outage banner on a perfectly healthy bridge.
    const args = { query: "swr-1" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: "old" }));
    vi.setSystemTime(1_000_000_000_000 + 61_000); // past the 60 s TTL
    const served = await cachedCallMeta("searchMessages", args, async () => ({
      v: "new",
    }));
    expect(served).toMatchObject({
      stale: false,
      cached: true,
      value: { v: "old" },
    });
    await settle(); // the background refresh lands
    const next = await cachedCallMeta("searchMessages", args, async () => ({
      v: "newer",
    }));
    expect(next).toMatchObject({
      stale: false,
      cached: true,
      value: { v: "new" },
    });
  });

  it("a TTL-aged entry turns degraded once its background refresh finds the bridge down", async () => {
    const args = { query: "swr-down-1" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: "good" }));
    vi.setSystemTime(1_000_000_000_000 + 61_000);
    // first access after the TTL: still served as routine revalidation
    const first = await cachedCallMeta("searchMessages", args, async () => {
      throw downErr();
    });
    expect(first.stale).toBe(false);
    await settle(); // the background refresh failed: 'down'
    const second = await cachedCallMeta("searchMessages", args, async () => {
      throw downErr();
    });
    expect(second).toMatchObject({ stale: true, value: { v: "good" } });
    // recovery: the entry is retried synchronously and heals at once
    const healed = await cachedCallMeta("searchMessages", args, async () => ({
      v: "back",
    }));
    expect(healed.stale).toBe(false);
  });

  it("a tool-level rpc error in the background refresh never degrades the entry", async () => {
    const args = { query: "swr-rpc-1" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: "good" }));
    vi.setSystemTime(1_000_000_000_000 + 61_000);
    const rpcErr = Object.assign(new Error("tool says no"), { kind: "rpc" });
    await cachedCallMeta("searchMessages", args, async () => {
      throw rpcErr;
    });
    await settle();
    const again = await cachedCallMeta("searchMessages", args, async () => {
      throw rpcErr;
    });
    expect(again.stale).toBe(false);
  });
});

/**
 * 2026-12-14 ("I mark it read, then it turns unread again"): a read that
 * STARTED before a write's flush carries pre-write data. It must not be
 * joined by a post-flush caller, and must not land in the store as fresh.
 */
describe("cache — reads racing a write's flush", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("a post-flush read does not join a pre-flush in-flight fetch", async () => {
    const args = { query: "race-join" };
    await cachedCallMeta("searchMessages", args, async () => ({ v: "old" }));
    flushTool("searchMessages");
    const slow = deferred<{ v: string }>();
    // a read starts against the flushed entry (pre-write answer pending)…
    const before = cachedCallMeta("searchMessages", args, () => slow.promise);
    // …the write lands and flushes again…
    flushTool("searchMessages");
    // …a read after the write must fetch on its own
    const after = cachedCallMeta("searchMessages", args, async () => ({
      v: "post-write",
    }));
    slow.resolve({ v: "pre-write" });
    expect((await before).value).toEqual({ v: "pre-write" });
    expect((await after).value).toEqual({ v: "post-write" });
    // and the store keeps the newer answer
    const next = await cachedCallMeta("searchMessages", args, async () => ({
      v: "unexpected",
    }));
    expect(next.value).toEqual({ v: "post-write" });
  });

  it("a fetch flushed while in flight is stored as flushed, not fresh", async () => {
    const args = { query: "race-store" };
    const slow = deferred<{ v: string }>();
    const cold = cachedCallMeta("searchMessages", args, () => slow.promise);
    flushTool("searchMessages"); // the write lands mid-fetch (no entry yet)
    slow.resolve({ v: "pre-write" });
    await cold;
    const fetcher = vi.fn(async () => ({ v: "post-write" }));
    const next = await cachedCallMeta("searchMessages", args, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(next.value).toEqual({ v: "post-write" });
  });

  it("a background refresh started before a flush cannot mark the entry fresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000_000_000);
    try {
      const args = { query: "race-swr" };
      await cachedCallMeta("searchMessages", args, async () => ({ v: "old" }));
      vi.setSystemTime(2_000_000_000_000 + 61_000); // past the TTL
      const slow = deferred<{ v: string }>();
      // SWR answer + background refresh in flight
      await cachedCallMeta("searchMessages", args, () => slow.promise);
      flushTool("searchMessages");
      slow.resolve({ v: "pre-write" });
      await vi.advanceTimersByTimeAsync(0);
      const fetcher = vi.fn(async () => ({ v: "post-write" }));
      const next = await cachedCallMeta("searchMessages", args, fetcher);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(next.value).toEqual({ v: "post-write" });
    } finally {
      vi.useRealTimers();
    }
  });
});
