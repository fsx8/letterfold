import { describe, expect, it } from "vitest";
import {
  MESSAGE_BODY_CACHE_CAP,
  messageCacheUrl,
  planBodyEvictions,
  planBodyPurge,
  urlsForMessageIds,
} from "../src/api/body-cache";

/**
 * WP 4.5: the offline body cache's pure decisions — the GET route's URL
 * shape (query string, deterministic for SW cache matching), the manual
 * LRU plan (Cache API has no native eviction), and the
 * stale-after-move/delete matching.
 */

describe("messageCacheUrl (WP 4.5)", () => {
  it("encodes folder and id as query params (not path segments)", () => {
    const url = messageCacheUrl("imap://ada%40x@mail.example/INBOX", "m-42");
    expect(url.startsWith("/api/message?")).toBe(true);
    const parsed = new URL(url, "http://localhost");
    expect(parsed.searchParams.get("folder")).toBe(
      "imap://ada%40x@mail.example/INBOX",
    );
    expect(parsed.searchParams.get("id")).toBe("m-42");
    expect(parsed.searchParams.get("offset")).toBeNull();
  });

  it("carries the bodyOffset only when positive", () => {
    expect(messageCacheUrl("f", "id", 0)).not.toContain("offset");
    expect(messageCacheUrl("f", "id", 200_000)).toContain("offset=200000");
  });

  it("is deterministic — the same record yields the same cache key", () => {
    expect(messageCacheUrl("f", "id")).toBe(messageCacheUrl("f", "id"));
  });
});

describe("planBodyEvictions (WP 4.5, manual LRU)", () => {
  it("evicts nothing below the cap", () => {
    const urls = ["a", "b", "c"];
    expect(planBodyEvictions(urls, 5)).toEqual([]);
    expect(planBodyEvictions(urls, 3)).toEqual([]);
  });

  it("evicts the OLDEST entries first once the cap is exceeded", () => {
    const urls = ["a", "b", "c", "d", "e"];
    expect(planBodyEvictions(urls, 3)).toEqual(["a", "b"]);
    expect(planBodyEvictions(urls, 1)).toEqual(["a", "b", "c", "d"]);
  });

  it("the shipped cap is a hard 100", () => {
    expect(MESSAGE_BODY_CACHE_CAP).toBe(100);
    const urls = Array.from({ length: 105 }, (_, i) => `u${i}`);
    expect(planBodyEvictions(urls)).toHaveLength(5);
  });
});

describe("urlsForMessageIds (WP 4.5, stale-after-move/delete)", () => {
  const cached = [
    messageCacheUrl("f/INBOX", "m-1"),
    messageCacheUrl("f/INBOX", "m-2"),
    messageCacheUrl("f/Sent", "m-3", 42),
  ];

  it("matches cached urls by their id param across pages", () => {
    expect(urlsForMessageIds(cached, ["m-1", "m-3"])).toEqual([
      cached[0],
      cached[2],
    ]);
  });

  it("an empty id list evicts nothing", () => {
    expect(urlsForMessageIds(cached, [])).toEqual([]);
    expect(urlsForMessageIds([], ["m-1"])).toEqual([]);
  });
});

describe("planBodyPurge (review fix: the consent gap)", () => {
  it("the offline opt-in OFF purges EVERY cached body — the toggle's promise must hold for entries earlier sessions cached", () => {
    const urls = [
      messageCacheUrl("f/INBOX", "m-1"),
      messageCacheUrl("f/INBOX", "m-2", 7),
    ];
    expect(planBodyPurge(urls)).toEqual(urls);
    expect(planBodyPurge([])).toEqual([]);
  });

  it("turning the toggle off clears the store's cache (mocked Cache API)", async () => {
    const deleted: string[] = [];
    const stored = new Set<string>();
    for (const u of [
      messageCacheUrl("f/INBOX", "m-9"),
      messageCacheUrl("f/Sent", "m-10"),
    ]) {
      stored.add(new Request(u).url); // Cache.keys() answers absolute request urls
    }
    const cache = {
      keys: async () => [...stored].map((u) => new Request(u)),
      delete: async (url: string) => {
        deleted.push(url);
        stored.delete(url);
        return true;
      },
      match: async () => undefined,
      put: async () => undefined,
    };
    (globalThis as Record<string, unknown>).caches = {
      open: async () => cache,
    };
    try {
      const { useSettingsStore } = await import("../src/stores/settings");
      const { createPinia, setActivePinia } = await import("pinia");
      setActivePinia(createPinia());
      localStorage.clear();
      const settings = useSettingsStore();
      settings.setOfflineBodyCache(true);
      settings.setOfflineBodyCache(false); // the disable must purge
      await new Promise((r) => setTimeout(r, 0)); // the purge is fire-and-forget
      expect(deleted).toHaveLength(2);
      expect(stored.size).toBe(0);
    } finally {
      delete (globalThis as Record<string, unknown>).caches;
    }
  });
});
