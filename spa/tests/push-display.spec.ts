import { describe, expect, it } from "vitest";
import { messageDeepLink } from "../../sidecar/src/folder-token.js";
import {
  anyAccountFilteredSubscriptions,
  anyRichSubscriptions,
  buildEnrichedPayload,
  deltaSearchArgs,
  isInQuietHours,
  normalizeQuietHours,
  shouldDeliverPush,
  subscriptionRecord,
} from "../../sidecar/src/push-payload.js";
import { renderPushDisplay } from "../src/composables/pushCopy";

/**
 * WP 4.3: push payload shaping — rich and count-only both parse, missing
 * fields never crash, and the enrichment rides ONLY opt-in records.
 */

const BASE = { unread: 4, ts: "2026-11-26T10:00:00.000Z" };
const ROW = {
  id: "m-9",
  folderPath: "imap://ada@mail.example/INBOX",
  author: "Zeynep Aydın <zeynep@druckwerk-nk.de>",
  subject: "Druckfreigabe für die Banner",
  date: "2026-11-26T09:59:00.000Z",
};

describe("deltaSearchArgs (WP 4.3)", () => {
  it("scopes to new-since-last-poll with minimal fields", () => {
    const args = deltaSearchArgs(1_000_000);
    expect(args.query).toBe("");
    expect(args.startDate).toBe(new Date(1_000_000).toISOString());
    expect(args.maxResults).toBe(3);
    expect(args.fields).toEqual(["author", "subject", "date"]);
  });

  it("degrades to a recent window on garbage input", () => {
    const args = deltaSearchArgs(Number.NaN);
    expect(Date.parse(String(args.startDate))).toBeGreaterThan(0);
  });
});

describe("subscriptionRecord (WP 4.3 back-compat)", () => {
  it("preserves rich: true on the stored record", () => {
    const record = subscriptionRecord(
      {
        endpoint: "https://push",
        keys: { p256dh: "k", auth: "a" },
        rich: true,
      },
      "2026-11-26T00:00:00.000Z",
    );
    expect(record.rich).toBe(true);
    expect(record.endpoint).toBe("https://push");
    expect(record.keys).toEqual({ p256dh: "k", auth: "a" });
  });

  it("records without rich stay count-only (old records keep working)", () => {
    const record = subscriptionRecord(
      { endpoint: "https://push", keys: { p256dh: "k", auth: "a" } },
      "2026-11-26T00:00:00.000Z",
    );
    expect("rich" in record).toBe(false);
  });
});

describe("anyRichSubscriptions (WP 4.3 gate)", () => {
  it("gates the delta search on an opt-in record", () => {
    expect(anyRichSubscriptions([{ rich: true }])).toBe(true);
    expect(anyRichSubscriptions([{}])).toBe(false);
    expect(anyRichSubscriptions([])).toBe(false);
    expect(anyRichSubscriptions(undefined)).toBe(false);
  });
});

describe("buildEnrichedPayload (WP 4.3)", () => {
  it("merges sender/subject/messageRef/url from the delta row", () => {
    const payload = buildEnrichedPayload(BASE, ROW, (folderPath, id) =>
      messageDeepLink(folderPath, id),
    );
    expect(payload.unread).toBe(4);
    expect(payload.ts).toBe(BASE.ts);
    expect(payload.sender).toContain("zeynep@druckwerk-nk.de");
    expect(payload.subject).toContain("Druckfreigabe");
    expect(payload.messageRef).toEqual({
      id: "m-9",
      folderPath: ROW.folderPath,
    });
    expect(payload.url).toBe(messageDeepLink(ROW.folderPath, "m-9"));
    expect(payload.url).toMatch(/^\/f\/[0-9a-z]{8}\/m-9$/);
  });

  it("missing fields degrade per field — never crash", () => {
    const payload = buildEnrichedPayload(BASE, { id: "x" }, () => "/f/tok/x");
    expect(payload.sender).toBeUndefined();
    expect(payload.subject).toBeUndefined();
    expect(payload.messageRef).toBeUndefined();
    expect(payload.url).toBeUndefined();
    expect(buildEnrichedPayload(BASE, undefined, () => "/f/tok/x")).toEqual(
      BASE,
    );
    expect(buildEnrichedPayload(BASE, "junk", () => "/f/tok/x")).toEqual(BASE);
  });

  it("a throwing deep-link builder loses only the url", () => {
    const payload = buildEnrichedPayload(BASE, ROW, () => {
      throw new Error("token failure");
    });
    expect(payload.messageRef).toEqual({
      id: "m-9",
      folderPath: ROW.folderPath,
    });
    expect(payload.url).toBeUndefined();
  });
});

describe("renderPushDisplay (WP 4.3 SW mirror)", () => {
  it("renders the rich body when sender AND subject are present", () => {
    const display = renderPushDisplay({
      ...BASE,
      sender: "Zeynep",
      subject: "Druckfreigabe",
      url: "/f/tok/m-9",
    });
    expect(display.body).toBe("Zeynep — Druckfreigabe");
    expect(display.title).toBe("Letterfold — 4 unread");
    expect(display.url).toBe("/f/tok/m-9");
    expect(display.unread).toBe(4);
  });

  it("count-only payloads render exactly today's copy", () => {
    const display = renderPushDisplay({ unread: 4, ts: BASE.ts });
    expect(display.body).toBe("New mail arrived in the register");
    expect(display.url).toBeNull();
    const test = renderPushDisplay({ unread: 2, ts: BASE.ts, test: true });
    expect(test.body).toBe("2 unread in the register — test notification");
    const zero = renderPushDisplay({ unread: 0, ts: BASE.ts });
    expect(zero.body).toBe("The register was updated");
    expect(zero.title).toBe("Letterfold");
  });

  it("missing/garbage fields never crash the renderer", () => {
    expect(renderPushDisplay({}).body).toBe("The register was updated");
    expect(
      renderPushDisplay({ unread: "many", sender: 5, subject: null }).body,
    ).toBe("The register was updated");
    expect(renderPushDisplay({ sender: "Only sender" }).body).toBe(
      "The register was updated",
    );
    expect(renderPushDisplay({ url: "https://evil.example" }).url).toBeNull(); // non-deep-link refused
  });
});

describe("push quiet hours and account filtering", () => {
  it("subscriptionRecord preserves valid quietHours and deduplicates accountIds", () => {
    const rec = subscriptionRecord(
      {
        endpoint: "https://push.example/sub",
        keys: { p256dh: "p", auth: "a" },
        rich: true,
        quietHours: { start: "22:00", end: "07:00", timeZone: "UTC" },
        accountIds: ["acc-1", "acc-1", " acc-2 ", ""],
      },
      BASE.ts,
    );
    expect(rec.quietHours).toEqual({
      start: "22:00",
      end: "07:00",
      timeZone: "UTC",
    });
    expect(rec.accountIds).toEqual(["acc-1", "acc-2"]);
    expect(anyAccountFilteredSubscriptions([rec])).toBe(true);
  });

  it("isInQuietHours handles overnight and daytime windows", () => {
    const overnight = { start: "22:00", end: "07:00", timeZone: "UTC" };
    expect(isInQuietHours(overnight, new Date("2026-12-15T23:30:00Z"))).toBe(
      true,
    );
    expect(isInQuietHours(overnight, new Date("2026-12-15T06:59:00Z"))).toBe(
      true,
    );
    expect(isInQuietHours(overnight, new Date("2026-12-15T07:00:00Z"))).toBe(
      false,
    );
    expect(isInQuietHours(overnight, new Date("2026-12-15T15:00:00Z"))).toBe(
      false,
    );

    const daytime = { start: "12:00", end: "14:00", timeZone: "UTC" };
    expect(isInQuietHours(daytime, new Date("2026-12-15T13:00:00Z"))).toBe(
      true,
    );
    expect(isInQuietHours(daytime, new Date("2026-12-15T15:00:00Z"))).toBe(
      false,
    );
  });

  it("shouldDeliverPush enforces quietHours and accountIds, while test pushes always deliver", () => {
    const sub = {
      quietHours: { start: "22:00", end: "07:00", timeZone: "UTC" },
      accountIds: ["acc-work"],
    };
    const quietNow = new Date("2026-12-15T23:00:00Z");
    const activeNow = new Date("2026-12-15T10:00:00Z");

    expect(
      shouldDeliverPush(sub, {
        changedAccountIds: ["acc-work"],
        now: quietNow,
      }),
    ).toBe(false);
    expect(
      shouldDeliverPush(sub, {
        changedAccountIds: ["acc-other"],
        now: activeNow,
      }),
    ).toBe(false);
    expect(
      shouldDeliverPush(sub, {
        changedAccountIds: ["acc-work"],
        now: activeNow,
      }),
    ).toBe(true);
    expect(
      shouldDeliverPush(sub, {
        test: true,
        changedAccountIds: ["acc-other"],
        now: quietNow,
      }),
    ).toBe(true);
  });

  it("normalizeQuietHours rejects garbage but keeps the window on a bad timeZone", () => {
    expect(normalizeQuietHours(null)).toBeUndefined();
    expect(normalizeQuietHours("22:00-07:00")).toBeUndefined();
    expect(
      normalizeQuietHours({ start: "22:00", end: "22:00" }),
    ).toBeUndefined();
    expect(
      normalizeQuietHours({ start: "24:00", end: "07:00" }),
    ).toBeUndefined();
    expect(
      normalizeQuietHours({ start: "22:60", end: "07:00" }),
    ).toBeUndefined();
    expect(
      normalizeQuietHours({ start: "9:00", end: "07:00" }),
    ).toBeUndefined();
    expect(normalizeQuietHours({ end: "07:00" })).toBeUndefined();
    // Whitespace is trimmed; an unparseable IANA zone drops the zone only.
    expect(
      normalizeQuietHours({
        start: " 22:00 ",
        end: "07:00",
        timeZone: "Europe/Berlin",
      }),
    ).toEqual({ start: "22:00", end: "07:00", timeZone: "Europe/Berlin" });
    expect(
      normalizeQuietHours({
        start: "22:00",
        end: "07:00",
        timeZone: "Marketing/Zone",
      }),
    ).toEqual({ start: "22:00", end: "07:00" });
    expect(isInQuietHours(undefined)).toBe(false);
    expect(
      isInQuietHours(
        { start: "07:00", end: "07:00" },
        new Date("2026-12-15T07:00:00Z"),
      ),
    ).toBe(false);
  });

  it("shouldDeliverPush delivers when the caller cannot name changed accounts", () => {
    const sub = { accountIds: ["acc-work"] };
    const activeNow = new Date("2026-12-15T10:00:00Z");
    // No changedAccountIds (count-only poll path): the filter must not
    // silently swallow every notification.
    expect(shouldDeliverPush(sub, { now: activeNow })).toBe(true);
    expect(
      shouldDeliverPush(sub, { changedAccountIds: [], now: activeNow }),
    ).toBe(true);
    // Any overlap delivers.
    expect(
      shouldDeliverPush(sub, {
        changedAccountIds: ["acc-other", "acc-work"],
        now: activeNow,
      }),
    ).toBe(true);
    // A subscription without a filter always delivers.
    expect(
      shouldDeliverPush(
        {},
        { changedAccountIds: ["acc-other"], now: activeNow },
      ),
    ).toBe(true);
    expect(shouldDeliverPush(undefined, { now: activeNow })).toBe(true);
  });

  it("anyAccountFilteredSubscriptions tolerates garbage input", () => {
    expect(anyAccountFilteredSubscriptions(null)).toBe(false);
    expect(anyAccountFilteredSubscriptions(undefined)).toBe(false);
    expect(anyAccountFilteredSubscriptions([])).toBe(false);
    expect(anyAccountFilteredSubscriptions([{ rich: true }, {}])).toBe(false);
    expect(anyAccountFilteredSubscriptions([{ accountIds: ["a"] }])).toBe(true);
    expect(anyRichSubscriptions(null)).toBe(false);
    expect(anyRichSubscriptions([{ accountIds: ["a"] }])).toBe(false);
  });

  it("subscriptionRecord drops empty/garbage accountIds and non-true rich", () => {
    const rec = subscriptionRecord(
      {
        endpoint: "https://push.example/sub",
        keys: { p256dh: "p", auth: "a" },
        rich: 1,
        accountIds: [" ", 42, null],
      },
      BASE.ts,
    );
    expect(rec.rich).toBeUndefined();
    expect(rec.accountIds).toBeUndefined();
    expect(rec.endpoint).toBe("https://push.example/sub");
  });
});
