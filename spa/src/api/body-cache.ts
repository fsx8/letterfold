/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 4.5: the offline body cache's client side. The route
 * (GET /api/message?folder=&id=[&offset=]) is runtime-cached by workbox
 * (CacheFirst, cache name below) when the opt-in setting is on; this
 * module owns the URL shape, the manual LRU (Cache API has no native
 * eviction — a periodic keys() walk, cap 100, oldest evicted) and the
 * stale-after-move/delete evictions. The pure decisions are exported for
 * vitest; the browser helpers fail soft — caches being unavailable must
 * never take a read down.
 */

/** The workbox runtime cache name (must match vite.config.ts). */
export const MESSAGE_BODY_CACHE = "letterfold-message-bodies";
/** The hard entry cap: bodies persist in the browser profile's disk
 *  storage, so the cache stays bounded (oldest evicted). */
export const MESSAGE_BODY_CACHE_CAP = 100;

/**
 * The GET route's URL for one body (query string, NOT a path segment —
 * IMAP folder URIs contain / and %2F through proxies is fragile).
 * Deterministic: the same record always yields the same URL, which is
 * what makes the SW's cached entry match an offline re-fetch.
 */
export function messageCacheUrl(
  folderPath: string,
  id: string,
  offset?: number,
): string {
  const params = new URLSearchParams({ folder: folderPath, id });
  if (offset !== undefined && offset > 0) params.set("offset", String(offset));
  return `/api/message?${params.toString()}`;
}

/**
 * The LRU plan: Cache.keys() returns entries in insertion order, so the
 * OLDEST entries evict first once the cap is exceeded. Pure + exported.
 */
export function planBodyEvictions(
  urls: string[],
  cap: number = MESSAGE_BODY_CACHE_CAP,
): string[] {
  if (urls.length <= cap) return [];
  return urls.slice(0, urls.length - cap);
}

/**
 * Which cached URLs belong to message ids that must be evicted
 * (stale-after-move/delete). Pure + exported.
 */
export function urlsForMessageIds(urls: string[], ids: string[]): string[] {
  if (ids.length === 0) return [];
  const idSet = new Set(ids);
  return urls.filter((url) => {
    try {
      const id = new URL(url, "http://localhost").searchParams.get("id");
      return id !== null && idSet.has(id);
    } catch {
      return false;
    }
  });
}

/** Fire-and-forget LRU walk (called after every cached write). */
export async function pruneMessageCache(
  cap: number = MESSAGE_BODY_CACHE_CAP,
): Promise<void> {
  try {
    const cache = await caches.open(MESSAGE_BODY_CACHE);
    const keys = await cache.keys();
    const urls = keys.map((request) => request.url);
    for (const url of planBodyEvictions(urls, cap)) {
      await cache.delete(url);
    }
  } catch {
    /* no Cache API (insecure context) — nothing to prune */
  }
}

/** Evict every cached body of the given message ids (move/delete hooks). */
export async function evictMessageCache(ids: string[]): Promise<void> {
  try {
    const cache = await caches.open(MESSAGE_BODY_CACHE);
    const keys = await cache.keys();
    const doomed = urlsForMessageIds(
      keys.map((request) => request.url),
      ids,
    );
    for (const url of doomed) {
      await cache.delete(url);
    }
  } catch {
    /* no Cache API — nothing to evict */
  }
}

/**
 * Which cached URLs go when the offline-body opt-in is turned OFF: all of
 * them. The toggle's promise ("records are not kept offline") is only true
 * if disabling drops what earlier sessions cached. Pure + exported so the
 * decision is testable without a Cache API.
 */
export function planBodyPurge(urls: string[]): string[] {
  return [...urls];
}

/** Purge the whole message-body cache (offline opt-in turned off). */
export async function purgeMessageCache(): Promise<void> {
  try {
    const cache = await caches.open(MESSAGE_BODY_CACHE);
    const keys = await cache.keys();
    for (const url of planBodyPurge(keys.map((request) => request.url))) {
      await cache.delete(url);
    }
  } catch {
    /* no Cache API — nothing to purge */
  }
}

/**
 * Fetch-through the GET route (the workbox runtime cache intercepts the
 * fetch transparently). Returns null on any failure — the caller falls
 * back to its normal path.
 */
export async function fetchMessagePayload(
  folderPath: string,
  id: string,
  offset?: number,
): Promise<Record<string, unknown> | null> {
  const url = messageCacheUrl(folderPath, id, offset);
  try {
    const response = await fetch(url);
    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    if (!response.ok || !contentType.includes("application/json")) {
      // Evict any poisoned 200 HTML (e.g. Cloudflare Access login page) from
      // Workbox's CacheFirst store so re-auth immediately recovers.
      try {
        const cache = await caches.open(MESSAGE_BODY_CACHE);
        await cache.delete(url);
      } catch {
        /* ignore */
      }
      return null;
    }
    const payload = (await response.json()) as {
      ok?: boolean;
      data?: Record<string, unknown>;
    };
    if (!payload.ok || !payload.data || typeof payload.data !== "object")
      return null;
    void pruneMessageCache();
    return payload.data;
  } catch {
    return null;
  }
}
