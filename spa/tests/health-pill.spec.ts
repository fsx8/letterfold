import { describe, expect, it } from "vitest";
import { shortAge } from "../src/composables/connectionHealth";

/** The header pill's relative age (2026-12-14): short, never alarming on a
 *  fresh answer, and monotone as the probe ages. */
describe("shortAge", () => {
  const now = 1_000_000_000_000;
  it("says 'just now' under ~45 s", () => {
    expect(shortAge(now, now)).toBe("just now");
    expect(shortAge(now - 30_000, now)).toBe("just now");
  });
  it("counts minutes, never 0m", () => {
    expect(shortAge(now - 46_000, now)).toBe("1m ago");
    expect(shortAge(now - 2 * 60_000, now)).toBe("2m ago");
    expect(shortAge(now - 59 * 60_000, now)).toBe("59m ago");
  });
  it("switches to hours", () => {
    expect(shortAge(now - 3 * 3_600_000, now)).toBe("3h ago");
  });
  it("clamps a clock that ran backwards", () => {
    expect(shortAge(now + 5_000, now)).toBe("just now");
  });
});
