import { describe, expect, it } from "vitest";
import { parseIcsSummary } from "../src/api/ics";

/** WP 2.7: the read-only .ics card parser — unfold, first VEVENT wins,
 *  and it never throws. */
const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Demo//EN",
  "BEGIN:VEVENT",
  "UID:abc@demo",
  "SUMMARY:Vorstandssitzung — Logo R2",
  "DTSTART:20261201T090000Z",
  "DTEND:20261201T103000Z",
  "LOCATION:Atelier / Meet",
  "RRULE:FREQ=WEEKLY;COUNT=4",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

describe("parseIcsSummary (WP 2.7)", () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

  it("extracts the four properties of the first VEVENT", () => {
    const out = parseIcsSummary(bytes(ICS));
    expect(out?.summary).toBe("Vorstandssitzung — Logo R2");
    expect(out?.dtStart).toBe("20261201T090000Z");
    expect(out?.dtEnd).toBe("20261201T103000Z");
    expect(out?.location).toBe("Atelier / Meet");
    expect(out?.recurring).toBe(true);
  });

  it("unfolds continuation lines (RFC 5545 folding)", () => {
    const folded = ICS.replace(
      "SUMMARY:Vorstandssitzung — Logo R2",
      "SUMMARY:Vorstandssitzung —\r\n Logo R2",
    );
    const out = parseIcsSummary(bytes(folded));
    expect(out?.summary).toBe("Vorstandssitzung — Logo R2");
  });

  it("unescapes TEXT commas, semicolons and newlines", () => {
    const escaped = ICS.replace(
      "LOCATION:Atelier / Meet",
      "LOCATION:Atelier\\, room 2\\; bring the R2 prints\\nsecond line",
    );
    const out = parseIcsSummary(bytes(escaped));
    expect(out?.location).toBe(
      "Atelier, room 2; bring the R2 prints second line",
    );
  });

  it("answers null for an event-less calendar (the card falls back)", () => {
    const noEvent = parseIcsSummary(
      bytes("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR"),
    );
    expect(noEvent).toBeNull();
    expect(parseIcsSummary(bytes("not a calendar at all"))).toBeNull();
  });

  it("never throws on garbage bytes", () => {
    expect(() =>
      parseIcsSummary(new Uint8Array([0xff, 0xfe, 0x00, 0x13])),
    ).not.toThrow();
    expect(parseIcsSummary(new Uint8Array(0))).toBeNull();
  });
});
