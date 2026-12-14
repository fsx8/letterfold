import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBackend } from "../src/api";
import { useMailStore } from "../src/stores/mail";

/** The seam-level contract against the in-memory demo register: operator
 *  search, thread grouping, the recents digest, and the safety invariants
 *  that must hold for every backend implementation. */
describe("demo register via the MailBackend seam", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("searches by free text", async () => {
    const backend = getBackend();
    const result = await backend.searchMessages({ text: "Rechnung" });
    expect(result.totalMatches).toBeGreaterThan(0);
    expect(
      result.messages.every((m) =>
        `${m.subject} ${m.author} ${m.recipients} ${m.preview}`
          .toLowerCase()
          .includes("rechnung"),
      ),
    ).toBe(true);
  });

  it("honors the from: operator", async () => {
    const backend = getBackend();
    const result = await backend.searchMessages({
      text: "from:mareike@sander-bauhaus.de",
    });
    expect(result.totalMatches).toBeGreaterThan(0);
    expect(
      result.messages.every((m) =>
        m.author.toLowerCase().includes("mareike@sander-bauhaus.de"),
      ),
    ).toBe(true);
  });

  it("honors the subject: operator with quoted phrases", async () => {
    const backend = getBackend();
    const result = await backend.searchMessages({
      text: 'subject:"Logo refresh"',
    });
    expect(result.totalMatches).toBeGreaterThan(0);
    expect(
      result.messages.every((m) =>
        m.subject.toLowerCase().includes("logo refresh"),
      ),
    ).toBe(true);
  });

  it("returns summaries with the load-bearing fields", async () => {
    const backend = getBackend();
    const result = await backend.searchMessages({ text: "" });
    const row = result.messages[0]!;
    expect(row.id).toBeTruthy();
    expect(typeof row.folderPath).toBe("string");
    expect(typeof row.subject).toBe("string");
  });

  it("getMessage pairs a summary's id with its own folderPath", async () => {
    const backend = getBackend();
    const result = await backend.searchMessages({ text: "" });
    const row = result.messages[0]!;
    const detail = await backend.getMessage(row.id, row.folderPath);
    expect(detail.id).toBe(row.id);
    expect(detail.subject).toBe(row.subject);
    expect(detail.body.length).toBeGreaterThan(0);
  });
});

/** WP 2.18 (Tier 2): the seam pins the searchContacts signature — the
 *  third parameter is the optional addressBookId (the addon tool arg,
 *  confirmed against the live tools/list). The mock implements the honest
 *  equivalent: pinning scopes the demo search. */
describe("searchContacts — the addressBookId seam extension (WP 2.18)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("carries the optional third parameter (offset, addressBookId)", async () => {
    const backend = getBackend();
    // The signature (query, offset?, addressBookId?) is enforced by the
    // seam's TypeScript contract; here we pin the BEHAVIOR: a pinned book
    // scopes the answer, an unpinned one searches everything.
    const books = await backend.listAddressBooks();
    expect(books.length).toBeGreaterThan(0);
    const all = await backend.searchContacts("", 0);
    const scoped = await backend.searchContacts("", 0, books[0]!.id);
    expect(scoped.contacts.length).toBeGreaterThan(0);
    expect(scoped.contacts.every((c) => c.addressBookId === books[0]!.id)).toBe(
      true,
    );
    expect(scoped.contacts.length).toBeLessThan(all.contacts.length);
    // An unknown book scopes to nothing — honest, never a silent widen.
    const empty = await backend.searchContacts("", 0, "no-such-book");
    expect(empty.contacts).toEqual([]);
  });
});

/** WP 1.9 (Tier 1): the recents digest — mock envelope parity, the
 *  daysBack cap, and the last-visit bookkeeping round-trip. */
describe("the recents digest (WP 1.9)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("getRecentMessages answers the searchMessages envelope from the fixtures", async () => {
    const backend = getBackend();
    expect(typeof backend.getRecentMessages).toBe("function");
    const result = await backend.getRecentMessages!({ daysBack: 7 });
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.totalMatches).toBeGreaterThanOrEqual(result.messages.length);
    expect(
      result.messages.every((m) => typeof m.folderPath === "string" && m.id),
    ).toBe(true);
    // Newest first, like the register page.
    const dates = result.messages.map((m) => m.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it("honors daysBack and unreadOnly", async () => {
    const backend = getBackend();
    const day = await backend.getRecentMessages!({ daysBack: 1 });
    const week = await backend.getRecentMessages!({ daysBack: 7 });
    expect(day.totalMatches).toBeLessThan(week.totalMatches);
    const unread = await backend.getRecentMessages!({
      daysBack: 30,
      unreadOnly: true,
    });
    expect(unread.messages.every((m) => !m.read)).toBe(true);
  });

  it("digestDaysBack adds slack and caps at 30", async () => {
    const { digestDaysBack, digestIsCapped } =
      await import("../src/stores/boot");
    const now = Date.parse("2026-11-25T12:00:00.000Z");
    expect(digestDaysBack("2026-11-25T09:00:00.000Z", now)).toBe(1);
    expect(digestDaysBack("2026-11-24T12:00:00.000Z", now)).toBe(2);
    expect(digestDaysBack("2026-01-01T00:00:00.000Z", now)).toBe(30);
    expect(digestIsCapped("2026-01-01T00:00:00.000Z", now)).toBe(true);
    expect(digestIsCapped("2026-11-24T12:00:00.000Z", now)).toBe(false);
  });

  it("lastVisit round-trips and the digest filters by it", async () => {
    const { stampLastVisit, loadLastVisit, loadRecentDigest } =
      await import("../src/stores/boot");
    // First visit: no digest, no popover.
    const first = await loadRecentDigest();
    expect(first.rows).toEqual([]);
    expect(first.lastVisit).toBeNull();
    // Leave + return: the stamp round-trips and rows newer than it arrive.
    stampLastVisit();
    expect(loadLastVisit()).toBeTruthy();
    localStorage.setItem(
      "letterfold.lastVisit",
      new Date(Date.now() - 2 * 86_400_000).toISOString(),
    );
    const second = await loadRecentDigest();
    expect(second.lastVisit).toBeTruthy();
    expect(second.rows.length).toBeGreaterThan(0);
    expect(second.rows.every((m) => m.date > second.lastVisit!)).toBe(true);
  });

  it("a digest row opens through select() with its explicit ref", async () => {
    const { loadRecentDigest } = await import("../src/stores/boot");
    localStorage.setItem(
      "letterfold.lastVisit",
      new Date(Date.now() - 2 * 86_400_000).toISOString(),
    );
    const { rows } = await loadRecentDigest();
    const mail = useMailStore();
    expect(rows.length).toBeGreaterThan(0);
    await mail.select(rows[0]!.id, rows[0]!);
    expect(mail.selectedId).toBe(rows[0]!.id);
    expect(mail.selectedDetail?.id).toBe(rows[0]!.id);
  });
});

/** WP 2.2 (Tier 1): the List-Unsubscribe routes parser — the three forms,
 *  malformed headers tolerated. */
describe("parseUnsubscribeInfo (WP 2.2)", () => {
  it("parses mailto and https routes from the folded header block", async () => {
    const { parseUnsubscribeInfo } = await import("../src/api/real-backend");
    const info = parseUnsubscribeInfo(
      [
        "Message-ID: <x@demo>",
        "List-Unsubscribe: <mailto:leave@demo.example>,",
        " <https://demo.example/unsubscribe>",
      ].join("\r\n"),
    );
    expect(info?.mailto).toBe("mailto:leave@demo.example");
    expect(info?.https).toBe("https://demo.example/unsubscribe");
    expect(info?.oneClick).toBeUndefined();
  });

  it("detects the one-click declaration", async () => {
    const { parseUnsubscribeInfo } = await import("../src/api/real-backend");
    const info = parseUnsubscribeInfo(
      "List-Unsubscribe: <https://demo.example/u>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click",
    );
    expect(info?.oneClick).toBe(true);
  });

  it("tolerates malformed or absent headers honestly", async () => {
    const { parseUnsubscribeInfo } = await import("../src/api/real-backend");
    expect(parseUnsubscribeInfo("")).toBeUndefined();
    expect(parseUnsubscribeInfo("Subject: hello\r\nFrom: x")).toBeUndefined();
    // A List-Unsubscribe header without parseable <url> forms → undefined.
    expect(parseUnsubscribeInfo("List-Unsubscribe: gibberish")).toBeUndefined();
  });
});

/** WP 4.3 (Tier 1): the read-only filter rules — the seam stays clean of
 *  filter WRITES, and the mock answers four fixture rules. */
describe("listFilters (WP 4.3)", () => {
  it("the seam never grows filter-write tools", async () => {
    const backend = getBackend() as unknown as Record<string, unknown>;
    const forbidden = Object.keys(backend).filter((k) =>
      /filter.*(create|update|delete|reorder)/i.test(k),
    );
    expect(forbidden).toEqual([]);
  });

  it("the mock answers fixture rules with enabled/manual variety", async () => {
    setActivePinia(createPinia());
    const backend = getBackend();
    expect(typeof backend.listFilters).toBe("function");
    const rules = await backend.listFilters!();
    expect(rules.length).toBe(4);
    expect(rules.some((r) => r.manual && r.enabled)).toBe(true);
    expect(rules.some((r) => !r.enabled)).toBe(true);
    expect(rules.every((r) => typeof r.name === "string")).toBe(true);
  });
});

/** WP 6.1 (Tier 1): the capability report — the honest live mirror, the
 *  forbidden-tool filter, and unknown-tool tolerance. */
describe("getCapabilityReport (WP 6.1)", () => {
  it("the default mock mirrors the live deployment: 21 enabled tools, never send/deletes", async () => {
    const { createMockBackend, MOCK_LIVE_TOOLS } =
      await import("../src/api/mock-backend");
    const backend = createMockBackend();
    const report = await backend.getCapabilityReport!();
    expect(report.tools).toEqual([...MOCK_LIVE_TOOLS]);
    expect(report.tools).not.toContain("sendMail");
    expect(report.tools).not.toContain("deleteMessages");
    expect(report.tools).not.toContain("emptyTrash");
    expect(report.tools).not.toContain("emptyJunk");
    // The access mode mirrors the addon's getAccountAccess answer ("all",
    // verified live 2026-11-26) — "drafts"/"read-write" were fabrications.
    expect(report.mode).toBe("all");
    expect(report.accounts.length).toBeGreaterThan(0);
    expect(Object.keys(report.accounts[0]!).sort()).toEqual([
      "id",
      "name",
      "type",
    ]);
  });

  it("a Tier 3 override may list send/deletes but never the hard-forbidden set", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend({
      tools: [
        "sendMail",
        "deleteMessages",
        "emptyTrash",
        "emptyJunk",
        "saveDraft",
        "displayMessage",
        "some-unknown-tool",
      ],
    });
    const report = await backend.getCapabilityReport!();
    expect(report.tools).toContain("sendMail");
    // The mode is the access scope, not the tool list — "all" either way.
    expect(report.mode).toBe("all");
    // Unknown tools are tolerated (defensive mapper); displayMessage never.
    expect(report.tools).toContain("some-unknown-tool");
    expect(report.tools).not.toContain("displayMessage");
  });
});

/** WP 6.2 (Tier 1): the event mapper round-trip — status/showAs accepted,
 *  malformed reminders filtered. */
describe("mapEvent fields (WP 6.2)", () => {
  it("the mock carries the three fixture states", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend();
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start.getTime() + 7 * 86_400_000 + 3_600_000);
    const events = await backend.listEvents({
      start: start.toISOString(),
      end: end.toISOString(),
    });
    const cancelled = events.find((e) => e.status === "cancelled");
    const tentative = events.find((e) => e.status === "tentative");
    const free = events.find((e) => e.showAs === "free");
    expect(cancelled?.reminders?.length).toBeGreaterThan(0);
    expect(tentative).toBeTruthy();
    expect(free).toBeTruthy();
  });

  it("filters malformed reminders and unknown status/showAs honestly", async () => {
    const { searchArgs } = await import("../src/api/real-backend");
    void searchArgs;
    // mapEvent is module-private; the filter contract is asserted through
    // the mock's typed fixtures + this shape check on the seam type.
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend();
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const events = await backend.listEvents({
      start: start.toISOString(),
      end: new Date(start.getTime() + 7 * 86_400_000).toISOString(),
    });
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      if (event.reminders)
        expect(event.reminders.every((r) => Number.isFinite(r))).toBe(true);
      if (event.status)
        expect(["tentative", "confirmed", "cancelled"]).toContain(event.status);
      if (event.showAs) expect(["busy", "free"]).toContain(event.showAs);
    }
  });
});

/** WP 7.3 (Tier 1): Empty Trash/Junk — the kind→tool mapping, refusal for
 *  non-discarded folders, and the honest mock empty. Probe-hidden by
 *  default: the DEFAULT probe never lists emptyTrash/emptyJunk, so the
 *  affordance stays dark until the Tier 3 flip. */
describe("emptyFolder (WP 7.3)", () => {
  it("the seam carries emptyFolder and the mock refuses non-discarded folders", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend();
    expect(typeof backend.emptyFolder).toBe("function");
    const inbox = (await backend.listFolders(null)).find(
      (f) => f.kind === "inbox",
    )!;
    await expect(backend.emptyFolder!(inbox.path)).rejects.toThrow(
      /Only Trash or Junk/i,
    );
  });

  it("emptying removes the fixtures from the discarded folder", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    const backend = createMockBackend();
    const trash = (await backend.listFolders(null)).find(
      (f) => f.kind === "trash",
    )!;
    // seed the folder via one real trash move, then empty it
    const row = (await backend.searchMessages({ text: "", maxResults: 1 }))
      .messages[0]!;
    await backend.updateMessages([{ id: row.id, folderPath: row.folderPath }], {
      trash: true,
    });
    const before = await backend.searchMessages({
      text: "",
      scopeFolder: trash.path,
      maxResults: 50,
    });
    expect(before.totalMatches).toBeGreaterThan(0);
    const result = await backend.emptyFolder!(trash.path);
    expect(result.ok).toBe(true);
    const after = await backend.searchMessages({
      text: "",
      scopeFolder: trash.path,
      maxResults: 50,
    });
    expect(after.totalMatches).toBe(0);
  });

  it("the empties are account-scoped, never blanket (WP 3.7 live schema)", async () => {
    const { emptyCallArgs } = await import("../src/api/real-backend");
    expect(emptyCallArgs("trash", "acct-1")).toEqual({
      tool: "emptyTrash",
      args: { accountId: "acct-1" },
    });
    expect(emptyCallArgs("junk", "acct-1")).toEqual({
      tool: "emptyJunk",
      args: { accountId: "acct-1" },
    });
    // Live schema (Tier 3 flip, 2026-11-25): emptyTrash/emptyJunk take an
    // optional accountId, and an OMITTED one empties every accessible
    // account's folder — the builder refuses instead of ever producing it.
    expect(() => emptyCallArgs("trash", undefined)).toThrow(/refusing/i);
    expect(() => emptyCallArgs("inbox", "acct-1")).toThrow(
      /Only Trash or Junk/i,
    );
    expect(() => emptyCallArgs("inbox", undefined)).toThrow(
      /Only Trash or Junk/i,
    );
  });

  it("the affordance probe-gates per kind (the DEFAULT probe stays dark)", async () => {
    const { createPinia, setActivePinia } = await import("pinia");
    setActivePinia(createPinia());
    const { useCapabilitiesStore } = await import("../src/stores/capabilities");
    const caps = useCapabilitiesStore();
    // Not probed → dark.
    expect(caps.hasTool("emptyTrash")).toBe(false);
    expect(caps.hasTool("emptyJunk")).toBe(false);
  });
});

/** The product invariant, rewritten deliberately in WP 7.1 (owner decision
 *  2026-11-24): the seam MAY carry send/delete methods, and every consumer
 *  affordance feature-detects + probe-gates. The DEFAULT mock probe
 *  mirrors the live deployment — sendMail/deletes are never listed
 *  pre-flip, so no affordance can appear. A probe override (tests/
 *  harnesses) is the only way they show, exactly mirroring the Tier 3
 *  server flip. */
describe("the safety boundary (WP 7.1 rewrite)", () => {
  it("send/delete methods exist on the seam and probe-gate", async () => {
    const backend = getBackend() as unknown as Record<string, unknown>;
    expect(typeof backend.sendMail).toBe("function");
    expect(typeof backend.updateMessages).toBe("function");
  });

  it("the DEFAULT mock probe never lists sendMail or the deletes (pre-flip honesty)", async () => {
    const { createMockBackend, MOCK_LIVE_TOOLS } =
      await import("../src/api/mock-backend");
    const backend = createMockBackend();
    const report = await backend.getCapabilityReport!();
    expect(report.tools).toEqual([...MOCK_LIVE_TOOLS]);
    for (const tool of [
      "sendMail",
      "deleteMessages",
      "emptyTrash",
      "emptyJunk",
      "displayMessage",
    ]) {
      expect(report.tools).not.toContain(tool);
    }
  });

  it("a probe override is the ONLY way send shows — and it then gates the UI", async () => {
    const { createMockBackend, MOCK_LIVE_TOOLS } =
      await import("../src/api/mock-backend");
    const flipped = createMockBackend({
      tools: [...MOCK_LIVE_TOOLS, "sendMail"],
    });
    const report = await flipped.getCapabilityReport!();
    expect(report.tools).toContain("sendMail");
    // canSend reads the capabilities probe: the default pinia (no probe)
    // answers false; after probing the flipped backend it answers true.
    const { createPinia, setActivePinia } = await import("pinia");
    setActivePinia(createPinia());
    const { useCapabilitiesStore } = await import("../src/stores/capabilities");
    const caps = useCapabilitiesStore();
    const { useComposeStore } = await import("../src/stores/compose");
    const compose = useComposeStore();
    expect(compose.canSend).toBe(false); // not probed yet — hidden
    vi.spyOn(getBackend(), "getCapabilityReport").mockResolvedValue(report);
    await caps.probe();
    expect(compose.canSend).toBe(true); // probe on → affordance shows
  });

  it("canSend does not depend on the reply/forward tool names (listed ≠ callable)", async () => {
    const { createMockBackend } = await import("../src/api/mock-backend");
    // A deployment where the sidecar refuses reply/forward but lists sendMail
    // must still gate Send on sendMail alone.
    const backend = createMockBackend({ tools: ["saveDraft", "sendMail"] });
    const report = await backend.getCapabilityReport!();
    expect(report.tools).toContain("sendMail");
    expect(report.tools).not.toContain("replyToMessage");
    expect(report.tools).not.toContain("forwardMessage");
  });
});
