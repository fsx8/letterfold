<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, onMounted, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import SectionHeading from "./ui/SectionHeading.vue";
import StatusBadge from "./ui/StatusBadge.vue";
import { groupCount } from "../composables/format";
import { useDelayedFlag } from "../composables/pending";
import { useAgendaStore, AGENDA_MAX_WEEK_OFFSET } from "../stores/agenda";
import { useMailStore } from "../stores/mail";

const agenda = useAgendaStore();
const mail = useMailStore();

/* The pending vocabulary (composables/pending.ts): the first-page skeleton
 * is earned (a fast calendar never flashes one), and paging a week over an
 * already-loaded page shows a quiet pending line instead of silently
 * keeping the old week for seconds. */
const loadPending = useDelayedFlag(() => agenda.loading);
const pagingPending = useDelayedFlag(() => agenda.loading && (agenda.events.length > 0 || agenda.tasks.length > 0));

onMounted(() => {
  void agenda.load(true);
});

// WP 2.19 freshness heuristic: SSE carries mail, not calendar changes —
// when a mail event lands after the agenda was loaded, a quiet forced
// reload keeps the page from going stale. Nothing in the UI claims the
// calendar is live.
watch(
  () => mail.lastMailEventAt,
  (at) => {
    if (at > agenda.loadedAt) void agenda.load(true);
  },
);

const dayHeading = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  day: "numeric",
  month: "long",
});
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

const today = new Date();
today.setHours(0, 0, 0, 0);
const shortDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

function dayLabel(key: string): string {
  const date = new Date(key);
  const diff = Math.round((date.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  return dayHeading.format(date);
}

function daySublabel(key: string): string {
  const date = new Date(key);
  const diff = Math.round((date.getTime() - today.getTime()) / 86_400_000);
  if (diff === 0 || diff === 1) return dayHeading.format(date);
  return "";
}

function timeRange(startIso: string, endIso: string, allDay: boolean): string {
  if (allDay) return "all-day";
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime())) return "";
  if (!Number.isNaN(end.getTime()) && start.toDateString() !== end.toDateString()) {
    return `${timeFormat.format(start)} → ${dayHeading.format(end)}`;
  }
  return `${timeFormat.format(start)} – ${Number.isNaN(end.getTime()) ? "" : timeFormat.format(end)}`;
}

/** Task due dates are date-only in practice; a time range would be noise. */
function dueLabel(iso: string): string {
  if (!iso) return "no due date";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "no due date";
  if (date.getHours() === 0 && date.getMinutes() === 0) {
    const overdue = date.getTime() < today.getTime();
    return `${shortDate.format(date)}${overdue ? " · overdue" : ""}`;
  }
  return timeFormat.format(date);
}

function isTaskOverdue(iso: string): boolean {
  if (!iso) return false;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return false;
  return date.getHours() === 0 && date.getMinutes() === 0 && date.getTime() < today.getTime();
}

function taskDueTime(iso: string): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? Number.POSITIVE_INFINITY : ts;
}

const sortedTasks = computed(() =>
  [...agenda.tasks].sort((a, b) => {
    const diff = taskDueTime(a.dueDate) - taskDueTime(b.dueDate);
    if (diff !== 0) return diff;
    return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  }),
);

const eventCountByCalendar = computed(() => {
  const counts = new Map<string, number>();
  for (const event of agenda.events) {
    counts.set(event.calendarId, (counts.get(event.calendarId) ?? 0) + 1);
  }
  return counts;
});

const rangeLabel = computed(() => {
  const first = agenda.days[0]?.key;
  const last = agenda.days[agenda.days.length - 1]?.key;
  if (!first || !last) return "";
  const short = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
  return `${short.format(new Date(first))} – ${short.format(new Date(last))}`;
});

/* Review #24: five empty days earned equal billing with real ones. Days
 * WITH content keep their sections; a run of empty days compacts into one
 * agate line ("Mon 23 – Thu 26 · no entries"); today keeps a distinct
 * section (accent rule) even when empty. */
interface DaySection {
  kind: "day";
  key: string;
  day: (typeof agenda.days)[number];
  isToday: boolean;
}
interface RunSection {
  kind: "run";
  key: string;
  label: string;
}

const isTodayKey = (key: string): boolean => new Date(key).toDateString() === today.toDateString();

const daySections = computed<Array<DaySection | RunSection>>(() => {
  const out: Array<DaySection | RunSection> = [];
  let run: { first: string; last: string } | null = null;
  const shortDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric" });
  const flush = () => {
    if (!run) return;
    const firstDate = new Date(run.first);
    const lastDate = new Date(run.last);
    out.push({
      kind: "run",
      key: `run-${run.first}`,
      label:
        run.first === run.last
          ? `${shortDay.format(firstDate)} — no entries`
          : `${shortDay.format(firstDate)} – ${shortDay.format(lastDate)} — no entries`,
    });
    run = null;
  };
  for (const day of agenda.days) {
    const today = isTodayKey(day.key);
    if (today || day.events.length > 0) {
      flush();
      out.push({ kind: "day", key: day.key, day, isToday: today });
    } else if (run) {
      run.last = day.key;
    } else {
      run = { first: day.key, last: day.key };
    }
  }
  flush();
  return out;
});
</script>

<template>
  <section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Agenda">
    <!-- page head -->
    <div class="flex min-h-12 flex-none flex-wrap items-center gap-2 border-b border-base-300 px-[var(--inset)] py-2">
      <h2 class="flex-none text-[18px] font-semibold tracking-[-0.01em]">Agenda</h2>
      <span v-if="rangeLabel" class="agate flex-none tabular">{{ rangeLabel }}</span>
      <span
        v-if="agenda.openTaskCount > 0"
        class="agate flex-none tabular"
        :title="`${agenda.openTaskCount} open tasks in Thunderbird`"
      >
        · {{ groupCount(agenda.openTaskCount) }} open tasks
      </span>
      <!-- WP 2.19: the week paging -->
      <div class="ml-auto flex flex-none items-center gap-0.5">
        <span
          v-if="agenda.weekOffset !== 0"
          class="agate flex-none text-base-content/65"
          role="note"
        >
          {{ agenda.weekOffset > 0 ? `+${agenda.weekOffset}` : agenda.weekOffset }} wk
        </span>
        <button
          type="button"
          class="btn btn-ghost btn-xs btn-circle"
          aria-label="Previous week"
          title="Previous week"
          data-testid="agenda-prev"
          @click="agenda.goPrevWeek()"
        >
          <IconGlyph name="chevron-left" :size="13" />
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-xs h-6 px-2 text-[12px] leading-none"
          :class="agenda.weekOffset === 0 ? 'text-base-content/65' : 'font-semibold text-primary'"
          aria-label="Jump to the current week"
          title="Today"
          data-testid="agenda-today"
          @click="agenda.goToday()"
        >
          Today
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-xs btn-circle"
          :disabled="!agenda.canGoNext"
          :aria-label="agenda.canGoNext ? 'Next week' : 'Next week — the agenda pages at most 8 weeks ahead'"
          :title="agenda.canGoNext ? 'Next week' : 'Paging caps at 8 weeks ahead'"
          data-testid="agenda-next"
          @click="agenda.goNextWeek()"
        >
          <IconGlyph name="chevron-right" :size="13" />
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-xs btn-circle"
          :aria-label="agenda.loading ? 'Loading agenda' : 'Refresh agenda'"
          :title="agenda.loading ? 'Loading…' : 'Refresh'"
          @click="agenda.load(true)"
        >
          <IconGlyph name="refresh" :size="13" :class="agenda.loading ? 'animate-spin' : ''" />
        </button>
      </div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <!-- loading skeleton: immediate when paging to a different week so
           stale/empty-looking days never flash; delayed 300 ms on cold boot.
           The honest pending line still renders past 300 ms during slow loads. -->
      <div
        v-if="(agenda.switching && agenda.loading) || (loadPending && agenda.events.length === 0 && agenda.tasks.length === 0)"
        class="mx-auto w-full max-w-[760px] px-[var(--inset)] py-5 xl:max-w-none"
        data-testid="agenda-skeleton"
      >
        <p v-if="loadPending" class="pending-line mb-3" role="status" data-testid="agenda-pending">
          Consulting the calendar…
        </p>
        <div
          class="grid grid-cols-1 gap-8 xl:grid-cols-[minmax(0,1fr)_320px]"
          aria-hidden="true"
        >
          <div class="space-y-3">
            <div class="skeleton h-3.5 w-40" />
            <div class="skeleton h-12 w-full rounded-[var(--radius-box)]" />
            <div class="skeleton h-12 w-full rounded-[var(--radius-box)]" />
            <div class="skeleton h-12 w-3/4 rounded-[var(--radius-box)]" />
          </div>
          <div class="hidden space-y-3 xl:block">
            <div class="skeleton h-3.5 w-28" />
            <div class="skeleton h-28 w-full rounded-[var(--radius-box)]" />
          </div>
        </div>
        <span class="sr-only">Loading agenda…</span>
      </div>

      <!-- error -->
      <div v-else-if="agenda.error" class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <IconGlyph name="alert" :size="26" class="text-base-content/55" />
        <p class="max-w-[36ch] text-[13px] text-base-content/70">{{ agenda.error }}</p>
        <button class="btn btn-neutral btn-sm" @click="agenda.load(true)">
          Try again
        </button>
      </div>

      <div v-else class="mx-auto w-full max-w-[760px] px-[var(--inset)] pb-8 pt-5 xl:max-w-none">
        <!-- WP 2.19: paging keeps the old week visible while the new one
             walks — the pending line carries the news (never inside the
             300 ms window) -->
        <p v-if="pagingPending" class="pending-line mb-3" role="status" data-testid="agenda-pending">
          Consulting the calendar…
        </p>

        <div class="grid grid-cols-1 gap-8 xl:grid-cols-[minmax(0,1fr)_320px] xl:items-start">
          <!-- main column: weekly events timeline -->
          <div class="min-w-0">
            <!-- calendar legend on <xl viewports (on xl+ it lives in the right sidebar) -->
            <div v-if="agenda.eventCalendars.length > 0" class="mb-4 flex flex-wrap items-center gap-x-3.5 gap-y-1.5 xl:hidden">
              <span v-for="calendar in agenda.eventCalendars" :key="calendar.id" class="flex items-center gap-1.5">
                <span
                  class="account-chip"
                  :style="{ background: `var(--acct-${calendar.colorIndex})` }"
                  aria-hidden="true"
                />
                <span class="agate">{{ calendar.name }}</span>
              </span>
            </div>

            <!-- day sections (review #24: empty runs compact to one agate
                 line; today keeps a distinct primary-dot heading) -->
            <template v-for="section in daySections" :key="section.key">
              <p v-if="section.kind === 'run'" class="agate mb-5 px-0.5 text-base-content/65">
                {{ section.label }}
              </p>
              <section v-else class="mb-5">
                <div class="mb-2 flex items-baseline gap-2 px-0.5">
                  <h3
                    class="inline-flex items-center gap-2 text-[13px] font-semibold tracking-[-0.005em]"
                    :class="section.isToday ? 'text-primary' : 'text-base-content'"
                  >
                    <span v-if="section.isToday" class="h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
                    {{ dayLabel(section.day.key) }}
                  </h3>
                  <span v-if="daySublabel(section.day.key)" class="agate">
                    {{ daySublabel(section.day.key) }}
                  </span>
                </div>
                <div v-if="section.day.events.length === 0" class="agate px-0.5 text-base-content/65">Nothing scheduled.</div>
                <ul v-else class="space-y-1.5">
                  <li
                    v-for="event in section.day.events"
                    :key="`${event.id}-${event.startDate}`"
                    class="record-sheet flex max-md:flex-col max-md:gap-1 items-baseline gap-3 rounded-[var(--radius-box)] border border-base-300/75 px-3.5 py-2 transition-colors duration-[160ms] hover:border-base-300 hover:bg-base-200/40"
                  >
                    <!-- the slot line: chip + time ride one row; below md the
                         row STACKS (review round 2, finding 3) — the title takes
                         the full width and the time hugs its content (md:contents
                         dissolves the wrapper back into the desktop row) -->
                    <span class="flex items-center gap-2 md:contents">
                      <span
                        class="account-chip flex-none self-center md:mt-[5px] md:self-start"
                        :style="{ background: `var(--acct-${agenda.calendarColorIndex(event.calendarId)})` }"
                        :title="agenda.calendarName(event.calendarId)"
                        aria-hidden="true"
                      />
                      <span class="agate flex-none whitespace-nowrap tabular md:w-[11em]">{{ timeRange(event.startDate, event.endDate, event.allDay) }}</span>
                    </span>
                    <span class="min-w-0 flex-1">
                      <span
                        class="block truncate text-[13.5px] leading-[1.4]"
                        :class="[
                          event.allDay ? 'font-normal text-base-content/75' : 'font-semibold',
                          event.status === 'cancelled' ? 'line-through opacity-60' : '',
                        ]"
                      >
                        {{ event.title }}
                      </span>
                      <span v-if="event.location" class="block truncate agate">{{ event.location }}</span>
                    </span>
                    <!-- WP 6.2: unified borderless tint+ink status badges + quiet metadata -->
                    <span
                      v-if="event.status === 'cancelled' || event.status === 'tentative' || event.showAs === 'free' || event.reminders?.length || event.isRecurring"
                      class="flex flex-none flex-wrap items-center gap-2 self-center max-md:self-start"
                    >
                      <StatusBadge
                        v-if="event.status === 'cancelled'"
                        tone="neutral"
                        class="h-5 flex-none gap-1.5 rounded-full border-transparent bg-base-content/10 px-2 text-[12px] font-medium text-base-content/70"
                        title="Cancelled"
                      >
                        <span class="h-1.5 w-1.5 rounded-full bg-current opacity-70" aria-hidden="true" />
                        cancelled
                      </StatusBadge>
                      <StatusBadge
                        v-else-if="event.status === 'tentative'"
                        tone="warning"
                        class="h-5 flex-none gap-1.5 rounded-full border-transparent bg-warning/10 px-2 text-[12px] font-medium text-warning"
                        title="Tentative"
                      >
                        <span class="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                        tentative
                      </StatusBadge>
                      <span v-if="event.showAs === 'free'" class="agate flex-none text-base-content/65" title="Free — blocks no time">
                        free
                      </span>
                      <span
                        v-if="event.reminders?.length"
                        class="agate flex-none tabular text-base-content/65"
                        :title="`Reminder ${event.reminders[0]} minutes before`"
                      >
                        reminder {{ event.reminders[0] }} min
                      </span>
                      <span v-if="event.isRecurring" class="flex flex-none items-center text-base-content/65" title="Recurring event">
                        <IconGlyph name="repeat" :size="12" />
                        <span class="sr-only">recurring</span>
                      </span>
                    </span>
                  </li>
                </ul>
              </section>
            </template>

            <p v-if="agenda.eventsTruncated" class="agate mt-4">
              More than 100 events this week — the list is cut; narrow the calendar in Thunderbird.
            </p>
            <p v-else-if="agenda.events.length === 0 && agenda.tasks.length === 0" class="agate">
              {{ agenda.weekOffset === 0 ? "No calendar entries in the next 7 days." : "No calendar entries in this week." }}
            </p>
            <p v-if="!agenda.canGoNext" class="agate mt-1 text-base-content/65">
              The agenda pages at most {{ AGENDA_MAX_WEEK_OFFSET }} weeks ahead — further planning stays in Thunderbird.
            </p>
          </div>

          <!-- right sidebar on xl+ (stacks below timeline on narrower viewports) -->
          <div class="min-w-0 space-y-5 xl:sticky xl:top-5">
            <!-- open tasks -->
            <section
              class="rounded-[var(--radius-box)] border border-base-300/75 bg-base-200/35 p-4 max-xl:rounded-none max-xl:border-x-0 max-xl:border-b-0 max-xl:border-t max-xl:bg-transparent max-xl:px-0 max-xl:pt-4"
              :class="sortedTasks.length === 0 ? 'hidden xl:block' : ''"
            >
              <div class="mb-2.5 flex items-center justify-between gap-2">
                <SectionHeading tag="h3">Open tasks</SectionHeading>
                <span v-if="sortedTasks.length > 0" class="agate tabular">{{ groupCount(sortedTasks.length) }}</span>
              </div>
              <ul v-if="sortedTasks.length > 0" class="space-y-1">
                <li
                  v-for="task in sortedTasks"
                  :key="task.id"
                  class="flex items-start gap-2.5 rounded-lg px-2 py-1.5 transition-colors duration-[160ms] hover:bg-base-200/70"
                >
                  <span
                    class="mt-[2px] inline-block h-3.5 w-3.5 flex-none rounded-full border-[1.5px] border-base-content/35"
                    aria-hidden="true"
                  />
                  <span class="min-w-0 flex-1 text-[13px] leading-[1.45] text-base-content/85">
                    {{ task.title }}
                  </span>
                  <span
                    class="mt-[1px] flex-none whitespace-nowrap text-[12px] leading-[1.4] tabular"
                    :class="isTaskOverdue(task.dueDate) ? 'font-medium text-error' : 'text-base-content/65'"
                  >
                    {{ dueLabel(task.dueDate) }}
                  </span>
                </li>
              </ul>
              <p v-else class="agate text-base-content/65">No open tasks.</p>
            </section>

            <!-- calendars legend & quiet week summary (desktop sidebar) -->
            <section
              v-if="agenda.eventCalendars.length > 0"
              class="hidden rounded-[var(--radius-box)] border border-base-300/75 bg-base-200/35 p-4 xl:block"
              aria-label="Calendars"
            >
              <SectionHeading tag="h3" class="mb-2.5">Calendars</SectionHeading>
              <ul class="space-y-1.5">
                <li
                  v-for="calendar in agenda.eventCalendars"
                  :key="calendar.id"
                  class="flex items-center gap-2 text-[13px]"
                >
                  <span
                    class="account-chip"
                    :style="{ background: `var(--acct-${calendar.colorIndex})` }"
                    aria-hidden="true"
                  />
                  <span class="min-w-0 flex-1 truncate text-base-content/85">{{ calendar.name }}</span>
                  <span class="agate flex-none tabular">
                    {{ groupCount(eventCountByCalendar.get(calendar.id) ?? 0) }}
                  </span>
                </li>
              </ul>
              <p class="mt-3.5 border-t border-base-300/75 pt-2.5 agate tabular">
                {{ groupCount(agenda.events.length) }} {{ agenda.events.length === 1 ? "event" : "events" }} this week
                · {{ groupCount(agenda.openTaskCount) }} open {{ agenda.openTaskCount === 1 ? "task" : "tasks" }}
              </p>
            </section>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
