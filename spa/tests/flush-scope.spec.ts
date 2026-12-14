import { describe, expect, it, beforeEach } from "vitest";
import {
  argsFromKey,
  cacheSnapshot,
  cachedCall,
  cachedCallMeta,
  flushTool,
  flushWhere,
} from "../../sidecar/src/cache.js";
import { scopeOverlaps } from "../../sidecar/src/journal.js";

/**
 * WP 4.2 (journal-ready): the scope-aware cache flush. The sidecar's
 * pure modules are imported directly (no side effects — never index.js).
 * The invariant: a scoped change evicts only the OVERLAPPING keys;
 * unknown scope keeps today's whole-tool flush; global answers (the
 * getRecentMessages digest) are touched by every change.
 */

const CHANGED = [
  { accountId: "acc1", folderPath: "imap://ada@mail.example/INBOX" },
];

describe("scopeOverlaps (WP 4.2, pure)", () => {
  it("equal folder paths overlap", () => {
    expect(
      scopeOverlaps({ folderPath: "imap://ada@mail.example/INBOX" }, CHANGED),
    ).toBe(true);
  });

  it("a changed folder under an account-root scope overlaps", () => {
    expect(
      scopeOverlaps({ folderPath: "imap://ada@mail.example" }, CHANGED),
    ).toBe(true);
    expect(
      scopeOverlaps({ folderPath: "imap://ada@mail.example/" }, CHANGED),
    ).toBe(true);
  });

  it("disjoint scopes do not overlap", () => {
    expect(
      scopeOverlaps({ folderPath: "imap://ada@mail.example/Sent" }, CHANGED),
    ).toBe(false);
    expect(
      scopeOverlaps({ folderPath: "imap://other@mail.example/INBOX" }, CHANGED),
    ).toBe(false);
  });

  it("account-scoped args overlap on accountId", () => {
    expect(scopeOverlaps({ accountId: "acc1" }, CHANGED)).toBe(true);
    expect(scopeOverlaps({ accountId: "acc2" }, CHANGED)).toBe(false);
  });

  it("global answers (the digest) overlap every change", () => {
    expect(scopeOverlaps({ maxResults: 50, fields: ["date"] }, CHANGED)).toBe(
      true,
    );
  });

  it("an unknown scope overlaps everything (today's whole-tool fallback)", () => {
    expect(
      scopeOverlaps({ folderPath: "imap://ada@mail.example/Sent" }, []),
    ).toBe(true);
    expect(
      scopeOverlaps({ folderPath: "imap://ada@mail.example/Sent" }, undefined),
    ).toBe(true);
  });
});

describe("argsFromKey (WP 4.2)", () => {
  it("parses the canonical JSON back into the args object", () => {
    expect(
      argsFromKey('searchMessages::{"folderPath":"imap://x/INBOX","query":""}'),
    ).toEqual({
      folderPath: "imap://x/INBOX",
      query: "",
    });
    expect(argsFromKey("searchMessages::not-json")).toEqual({});
    expect(argsFromKey("no-separator")).toEqual({});
  });
});

describe("flushWhere (WP 4.2, eviction)", () => {
  beforeEach(async () => {
    flushTool("searchMessages");
    flushTool("getRecentMessages");
    // Seed three distinct shapes: inbox-scoped, sent-scoped, and the
    // global digest (no folder/account args).
    await cachedCall(
      "searchMessages",
      { query: "", folderPath: "imap://ada@mail.example/INBOX" },
      async () => ({}),
    );
    await cachedCall(
      "searchMessages",
      { query: "", folderPath: "imap://ada@mail.example/Sent" },
      async () => ({}),
    );
    await cachedCall(
      "searchMessages",
      { query: "logo", folderPath: "imap://other@mail.example/INBOX" },
      async () => ({}),
    );
    await cachedCall(
      "getRecentMessages",
      { maxResults: 50, fields: ["date"] },
      async () => ({}),
    );
  });

  it("marks only the overlapping scoped keys (outage-2026-11-28: flushes keep last-good values)", async () => {
    flushWhere("searchMessages", (args) => scopeOverlaps(args, CHANGED));
    const snapshot = cacheSnapshot();
    const searches = snapshot.entries.filter(
      (e) => e.tool === "searchMessages",
    );
    // All three entries remain in the store — a flush MARKS instead of
    // deleting now, so a bridge-down window can serve the last good value.
    expect(searches.length).toBe(3);
    // …but only the overlapping key is marked stale.
    expect(searches.filter((e) => e.stale).length).toBe(1);
    const inbox = await cachedCallMeta(
      "searchMessages",
      { query: "", folderPath: "imap://ada@mail.example/INBOX" },
      async () => ({}),
    );
    expect(inbox.cached).toBe(false); // refreshed synchronously on access
    expect(inbox.stale).toBe(false); // the marked value did NOT survive as the answer
    const sent = await cachedCallMeta(
      "searchMessages",
      { query: "", folderPath: "imap://ada@mail.example/Sent" },
      async () => ({}),
    );
    expect(sent.cached).toBe(true); // untouched by the inbox change
    expect(sent.stale).toBe(false);
  });

  it("the global digest key flushes on any scoped change", async () => {
    flushWhere("getRecentMessages", (args) => scopeOverlaps(args, CHANGED));
    const digest = await cachedCallMeta(
      "getRecentMessages",
      { maxResults: 50, fields: ["date"] },
      async () => ({}),
    );
    expect(digest.cached).toBe(false);
  });

  it("an unknown scope degrades to the whole-tool flush (today's behavior)", async () => {
    flushWhere("searchMessages", (args) => scopeOverlaps(args, []));
    const searches = cacheSnapshot().entries.filter(
      (e) => e.tool === "searchMessages",
    );
    // Every entry marked (stale), none deleted — see cache-stale.spec.ts.
    expect(searches.length).toBe(3);
    expect(searches.every((e) => e.stale)).toBe(true);
  });

  it("a throwing predicate keeps entries (fail conservative)", async () => {
    flushWhere("searchMessages", () => {
      throw new Error("predicate bug");
    });
    expect(
      cacheSnapshot().entries.filter((e) => e.tool === "searchMessages").length,
    ).toBe(3);
  });
});
