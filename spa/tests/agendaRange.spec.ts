/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AGENDA_MAX_WEEK_OFFSET,
  useAgendaStore,
  weekStartOf,
} from "../src/stores/agenda";

/** WP 2.19: the week paging — window math across week boundaries, the TTL
 *  never swallowing a range change, the +8-week cap, and the week-start
 *  anchor invariants. */

describe("weekStartOf (WP 2.19)", () => {
  it("returns a local midnight at or before the given day, within one week", () => {
    const now = new Date(2026, 10, 25, 14, 41); // a Wednesday
    const start = weekStartOf(now);
    expect(start.getHours()).toBe(0);
    expect(start.getMinutes()).toBe(0);
    expect(start.getTime()).toBeLessThanOrEqual(now.getTime());
    const drift = now.getTime() - start.getTime();
    expect(drift).toBeGreaterThanOrEqual(0);
    expect(drift).toBeLessThan(7 * 86_400_000);
  });

  it("is idempotent — the week start of a week start is itself", () => {
    const start = weekStartOf(new Date());
    expect(weekStartOf(start).getTime()).toBe(start.getTime());
  });

  it("stays inside one constant week for every day of a week", () => {
    // From any day of one week the anchor is the same instant.
    const monday = weekStartOf(new Date(2026, 10, 23)); // Mon
    for (let i = 0; i < 7; i++) {
      const day = new Date(monday.getTime() + i * 86_400_000 + 3 * 3_600_000);
      expect(weekStartOf(day).getTime()).toBe(monday.getTime());
    }
  });
});

describe("agenda week paging (WP 2.19)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("the window moves in 7-day steps and Today resets", async () => {
    const agenda = useAgendaStore();
    await agenda.load(true);
    const base = agenda.weekWindow.start.getTime();
    agenda.goNextWeek();
    expect(agenda.weekOffset).toBe(1);
    expect(agenda.weekWindow.start.getTime() - base).toBe(7 * 86_400_000);
    agenda.goNextWeek();
    expect(agenda.weekWindow.start.getTime() - base).toBe(14 * 86_400_000);
    agenda.goPrevWeek();
    expect(agenda.weekOffset).toBe(1);
    agenda.goToday();
    expect(agenda.weekOffset).toBe(0);
    expect(agenda.weekWindow.start.getTime()).toBe(base);
    // Prev walks into the past honestly.
    agenda.goPrevWeek();
    expect(agenda.weekOffset).toBe(-1);
    expect(agenda.weekWindow.start.getTime() - base).toBe(-7 * 86_400_000);
  });

  it("every range change forces a load past the 5-minute TTL", async () => {
    const agenda = useAgendaStore();
    await agenda.load(true);
    const firstLoadedAt = agenda.loadedAt;
    const firstStart = agenda.weekWindow.start.toISOString();
    // A plain load inside the TTL window is skipped...
    await agenda.load();
    expect(agenda.loadedAt).toBe(firstLoadedAt);
    // ...but a range change re-loads immediately (force).
    await agenda.goNextWeek();
    expect(agenda.loadedAt).toBeGreaterThanOrEqual(firstLoadedAt);
    expect(agenda.weekWindow.start.toISOString()).not.toBe(firstStart);
    // And the fetched events belong to the NEW window (all seeded events
    // sit near today — none may land in a far future week).
    for (const event of agenda.events) {
      const t = new Date(event.startDate).getTime();
      expect(t).toBeGreaterThanOrEqual(agenda.weekWindow.start.getTime());
      expect(t).toBeLessThan(agenda.weekWindow.end.getTime());
    }
  });

  it("paging caps at +8 weeks with an honest disable", () => {
    const agenda = useAgendaStore();
    for (let i = 0; i < AGENDA_MAX_WEEK_OFFSET + 3; i++) agenda.goNextWeek();
    expect(agenda.weekOffset).toBe(AGENDA_MAX_WEEK_OFFSET);
    expect(agenda.canGoNext).toBe(false);
    agenda.goToday();
    expect(agenda.canGoNext).toBe(true);
  });

  it("the days getter buckets the window's 7 local days; the today marker only at offset 0", async () => {
    const agenda = useAgendaStore();
    await agenda.load(true);
    expect(agenda.days).toHaveLength(7);
    const marked = agenda.days.filter((day) => day.isToday);
    expect(marked).toHaveLength(1);
    await agenda.goNextWeek();
    expect(agenda.days).toHaveLength(7);
    expect(agenda.days.some((day) => day.isToday)).toBe(false);
  });
});
