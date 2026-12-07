<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, onMounted, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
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
    <div class="flex min-h-12 flex-none items-center gap-2 border-b border-base-300 px-[var(--inset)]">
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
          class="btn btn-ghost btn-xs h-6 agate px-1.5"
          :class="agenda.weekOffset === 0 ? 'text-base-content/65' : 'text-primary'"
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

    <div class="min-h-0 flex-1 overflow-y-auto">
      <!-- loading skeleton (delayed: earned only past the 300 ms window) -->
      <div v-if="loadPending && agenda.events.length === 0 && agenda.tasks.length === 0" class="max-w-[720px] space-y-3 px-4 py-4" aria-hidden="true" data-testid="agenda-skeleton">
        <div class="skeleton h-3.5 w-40" />
        <div class="skeleton h-10 w-full max-w-[480px]" />
        <div class="skeleton h-10 w-2/3 max-w-[420px]" />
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

      <div v-else class="max-w-[720px] px-4 pb-8 pt-4">
        <!-- WP 2.19: paging keeps the old week visible while the new one
             walks — the pending line carries the news (never inside the
             300 ms window) -->
        <p v-if="pagingPending" class="pending-line mb-3" role="status" data-testid="agenda-pending">
          Consulting the calendar…
        </p>
        <!-- calendar legend: stable chips, one hue per calendar -->
        <div v-if="agenda.eventCalendars.length > 0" class="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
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
             line; today keeps a distinct, accent-ruled heading) -->
        <template v-for="section in daySections" :key="section.key">
          <p v-if="section.kind === 'run'" class="agate mb-5 border-l border-base-300 pl-3 text-base-content/65">
            {{ section.label }}
          </p>
          <section v-else class="mb-5">
            <h3
              class="mb-1.5 text-[12px] font-semibold"
              :class="section.isToday ? 'border-l-2 border-l-accent pl-2' : ''"
            >
              {{ dayLabel(section.day.key) }}
            </h3>
            <div v-if="section.day.events.length === 0" class="agate border-l border-base-300 pl-3">Nothing scheduled.</div>
            <ul v-else class="space-y-1">
              <li
                v-for="event in section.day.events"
                :key="`${event.id}-${event.startDate}`"
                class="record-sheet flex max-md:flex-col max-md:gap-1 items-baseline gap-3 rounded-[var(--radius-box)] border border-base-300/70 px-3 py-2"
              >
                <!-- the slot line: chip + time ride one row; below md the
                     row STACKS (review round 2, finding 3) — the 11em time
                     column plus the meta chips left ~100 px for titles on a
                     phone, clipping them, so the title takes the full width
                     and the time hugs its content (md:contents dissolves
                     the wrapper back into the register row) -->
                <span class="flex items-center gap-2 md:contents">
                  <span
                    class="account-chip flex-none self-center"
                    :style="{ background: `var(--acct-${agenda.calendarColorIndex(event.calendarId)})` }"
                    :title="agenda.calendarName(event.calendarId)"
                    aria-hidden="true"
                  />
                  <span class="agate flex-none whitespace-nowrap tabular md:w-[11em]">{{ timeRange(event.startDate, event.endDate, event.allDay) }}</span>
                </span>
                <span class="min-w-0 flex-1">
                  <span
                    class="block truncate text-[13px]"
                    :class="[
                      event.allDay ? 'font-normal text-base-content/70' : 'font-semibold',
                      event.status === 'cancelled' ? 'line-through opacity-60' : '',
                    ]"
                  >
                    {{ event.title }}
                  </span>
                  <span v-if="event.location" class="block truncate agate">{{ event.location }}</span>
                </span>
                <!-- WP 6.2: the honest event-state chips -->
                <span v-if="event.status === 'cancelled'" class="badge badge-ghost badge-sm agate flex-none !font-normal" title="Cancelled">
                  cancelled
                </span>
                <span v-else-if="event.status === 'tentative'" class="badge badge-outline badge-sm agate flex-none gap-1 !font-normal" title="Tentative">
                  <span class="inline-block h-2 w-2 rounded-full border border-base-content/60" aria-hidden="true" />
                  tentative
                </span>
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
              </li>
            </ul>
          </section>
        </template>

        <!-- open tasks -->
        <section v-if="agenda.tasks.length > 0" class="mt-6 border-t border-base-300 pt-3">
          <h3 class="mb-1.5 text-[12px] font-semibold">Open tasks</h3>
          <ul class="space-y-1">
            <li v-for="task in agenda.tasks" :key="task.id" class="flex max-md:flex-col max-md:gap-1 items-baseline gap-3 rounded-field px-3 py-1.5 hover:bg-base-300/50">
              <span class="agate flex-none whitespace-nowrap tabular md:w-[11em]">{{ dueLabel(task.dueDate) }}</span>
              <span class="min-w-0 truncate text-[13px] text-base-content/70">{{ task.title }}</span>
            </li>
          </ul>
        </section>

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
    </div>
  </section>
</template>
