/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { getBackend } from "../api";
import type { CalendarInfo, EventInfo, TaskInfo } from "../api/types";

/**
 * The docked agenda. WP 2.19: the agenda pages by WEEK instead of a fixed
 * next-7-days — the anchor is today's local week start per the Intl locale
 * default, navigation forces a load (the 5-minute TTL must never swallow a
 * range change), and far ranges cap at +8 weeks so listEvents stays cheap.
 */

/** WP 2.19: how far the paging may reach. */
export const AGENDA_MAX_WEEK_OFFSET = 8;

/** Today's local week start per the Intl locale default (weekInfo.firstDay,
 *  1=Monday … 7=Sunday; ISO Monday is the honest fallback where weekInfo
 *  is unsupported). Always a local midnight. */
export function weekStartOf(now = new Date()): Date {
  let firstDay = 1; // Monday
  try {
    const locale = new Intl.Locale(
      Intl.DateTimeFormat().resolvedOptions().locale,
    );
    const weekInfo = (locale as unknown as { weekInfo?: { firstDay?: number } })
      .weekInfo;
    if (typeof weekInfo?.firstDay === "number") firstDay = weekInfo.firstDay;
  } catch {
    /* keep the ISO Monday fallback */
  }
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekday = date.getDay() === 0 ? 7 : date.getDay(); // Mon=1 … Sun=7
  date.setDate(date.getDate() - ((weekday - firstDay + 7) % 7));
  return date;
}

export interface AgendaDay {
  /** Local midnight of the day (as toDateString, the bucket key). */
  key: string;
  events: EventInfo[];
  /** True only in the current week (offset 0) — the "Today" marker. */
  isToday: boolean;
}

export const useAgendaStore = defineStore("agenda", {
  state: () => ({
    calendars: [] as CalendarInfo[],
    events: [] as EventInfo[],
    tasks: [] as TaskInfo[],
    eventsTruncated: false,
    loading: false,
    /** True while paging to a different week so stale/empty-looking days swap
     *  immediately to the skeleton instead of flashing "Nothing scheduled." */
    switching: false,
    loadSeq: 0,
    error: null as string | null,
    loadedAt: 0,
    /** WP 2.19: 0 = the current week. */
    weekOffset: 0,
  }),

  getters: {
    /** Enabled calendars that carry events; the chip legend for the agenda. */
    eventCalendars(state): CalendarInfo[] {
      return state.calendars.filter((c) => !c.disabled && c.supportsEvents);
    },
    calendarName(state) {
      return (id: string): string =>
        state.calendars.find((c) => c.id === id)?.name ?? "Calendar";
    },
    calendarColorIndex(state) {
      return (id: string): number =>
        state.calendars.find((c) => c.id === id)?.colorIndex ?? 5;
    },
    openTaskCount(state): number {
      return state.tasks.length;
    },
    /** The loaded week's local window: [start, start + 7 days). */
    weekWindow(state): { start: Date; end: Date } {
      const start = weekStartOf();
      start.setDate(start.getDate() + state.weekOffset * 7);
      const end = new Date(start);
      end.setDate(end.getDate() + 7);
      return { start, end };
    },
    /** WP 2.19: the honest cap — Next disables here (agate note beside it). */
    canGoNext(state): boolean {
      return state.weekOffset < AGENDA_MAX_WEEK_OFFSET;
    },
    /** Events grouped into the WINDOW's 7 local days; the today marker
     *  renders only at offset 0. */
    days(state): AgendaDay[] {
      const { start } = this.weekWindow;
      const buckets = new Map<
        string,
        { events: EventInfo[]; isToday: boolean }
      >();
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      for (let i = 0; i < 7; i++) {
        const day = new Date(start);
        day.setDate(start.getDate() + i);
        buckets.set(day.toDateString(), {
          events: [],
          isToday:
            state.weekOffset === 0 &&
            day.toDateString() === today.toDateString(),
        });
      }
      for (const event of state.events) {
        const date = new Date(event.startDate);
        if (Number.isNaN(date.getTime())) continue;
        const key = new Date(
          date.getFullYear(),
          date.getMonth(),
          date.getDate(),
        ).toDateString();
        const bucket = buckets.get(key);
        if (bucket) bucket.events.push(event);
      }
      const days: AgendaDay[] = [];
      for (const [key, bucket] of buckets) {
        bucket.events.sort((a, b) => {
          if (a.allDay !== b.allDay) return a.allDay ? 1 : -1; // timed first, all-day pinned
          return a.startDate.localeCompare(b.startDate);
        });
        days.push({ key, events: bucket.events, isToday: bucket.isToday });
      }
      return days;
    },
  },

  actions: {
    async load(force = false, opts?: { switching?: boolean }) {
      const backend = getBackend();
      if (!backend.listCalendars) return;
      if (this.loading && !force) return;
      // Refresh at most every five minutes (or on demand — every range
      // change forces, so the TTL never swallows a navigation).
      if (!force && this.loadedAt && Date.now() - this.loadedAt < 5 * 60_000)
        return;
      const seq = (this.loadSeq = (this.loadSeq ?? 0) + 1);
      this.loading = true;
      this.switching = Boolean(opts?.switching);
      this.error = null;
      try {
        const { start, end } = this.weekWindow;
        const [calendars, events, tasks] = await Promise.all([
          backend.listCalendars(),
          backend.listEvents({
            start: start.toISOString(),
            end: end.toISOString(),
          }),
          backend.listTasks(),
        ]);
        if (seq !== this.loadSeq) return;
        this.calendars = calendars;
        this.events = events;
        this.eventsTruncated = events.length >= 100;
        this.tasks = tasks;
        this.loadedAt = Date.now();
      } catch (cause) {
        if (seq !== this.loadSeq) return;
        this.error =
          cause instanceof Error
            ? cause.message
            : "The agenda could not be loaded.";
      } finally {
        if (seq === this.loadSeq) {
          this.loading = false;
          this.switching = false;
        }
      }
    },

    /* ---- WP 2.19: the week paging (the load promise is returned so
     *  callers can await the settled window) ---- */

    goPrevWeek(): Promise<void> {
      this.weekOffset -= 1;
      this.events = [];
      this.eventsTruncated = false;
      return this.load(true, { switching: true });
    },
    goNextWeek(): Promise<void> {
      if (!this.canGoNext) return Promise.resolve();
      this.weekOffset += 1;
      this.events = [];
      this.eventsTruncated = false;
      return this.load(true, { switching: true });
    },
    goToday(): Promise<void> {
      if (this.weekOffset === 0) {
        return this.load(true); // Today also refreshes in place
      }
      this.weekOffset = 0;
      this.events = [];
      this.eventsTruncated = false;
      return this.load(true, { switching: true });
    },
  },
});
