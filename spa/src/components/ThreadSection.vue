<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import DOMPurify from "dompurify";
import { marked } from "marked";
import { computed, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import InitialAvatar from "./ui/InitialAvatar.vue";
import MoveMenu from "./MoveMenu.vue";
import { byteSize, clockTime, dayMonthFormat, parseAddress } from "../composables/format";
import type { MessageDetail } from "../api/types";
import type { MessageRef } from "../api/backend-interface";
import { useDelayedFlag } from "../composables/pending";
import { useAccountsStore } from "../stores/accounts";
import { useComposeStore } from "../stores/compose";
import { useMailStore } from "../stores/mail";
import { useUiStore } from "../stores/ui";

/**
 * The conversation panel of the record sheet: every message of the thread,
 * chronological, collapsed to an entry line except the opened ones. The
 * currently open record is marked in place (its body already fills the
 * sheet above); "Expand all" unfolds the whole transcript. WP 2.6 (Tier 1)
 * adds the per-row organize actions (read/flag/move via each row's own
 * folderPath), the jump-to-folder link, and reply-to-newest.
 */

const mail = useMailStore();
const accounts = useAccountsStore();
const compose = useComposeStore();
const ui = useUiStore();

/* The pending vocabulary: the transcript's skeleton is earned (a cached,
 * instant thread never flashes one), and the section itself now renders
 * while the fetch walks — a slow conversation reads as pending lines
 * instead of popping into the sheet later (composables/pending.ts). */
const threadPending = useDelayedFlag(() => mail.threadLoading);

const openIds = ref<Set<string>>(new Set());

// A new selection resets the transcript's folds (the store resets its own
// expanded flag via resetThread()).
watch(
  () => mail.selectedId,
  () => {
    openIds.value = new Set();
  },
);

function toggle(id: string) {
  const next = new Set(openIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  openIds.value = next;
}

function expandAll() {
  if (mail.threadExpanded) {
    openIds.value = new Set();
    mail.toggleThreadExpanded();
  } else {
    const all = new Set(mail.thread.map((entry) => entry.summary.id));
    openIds.value = all;
    mail.threadExpanded = true;
  }
}

const allOpen = computed(() => mail.threadExpanded);

function isOpen(id: string): boolean {
  return openIds.value.has(id);
}

function retryThread() {
  void mail.loadThread();
}

/* ---- WP 2.6: per-row actions + reply-to-newest ---- */

const rowActionsVisible = computed(() => mail.actionsVisible);
/** Floating hover-action pills are desktop-only; on touch surfaces thread
 *  actions render cleanly in-flow inside the expanded entry instead. */
const rowHoverActionsVisible = computed(() => mail.actionsVisible && !ui.useTouchUx);

/** Reply-to-newest offers itself when the composer exists and some row
 *  other than the open one is a valid target (the store re-checks). */
const replyNewestVisible = computed(
  () => compose.entryVisible && mail.threadSummaries.length > 1 && !mail.selectedIsDraft,
);

function toggleRowRead(summary: { id: string; folderPath: string; read: boolean }) {
  void mail.setRead([{ id: summary.id, folderPath: summary.folderPath }], !summary.read);
}

function toggleRowFlag(summary: { id: string; folderPath: string; flagged: boolean }) {
  void mail.setFlagged([{ id: summary.id, folderPath: summary.folderPath }], !summary.flagged);
}

function jumpToFolder(folderPath: string) {
  void accounts.selectScope(folderPath);
}

function rowRef(summary: MessageDetail | null, fallback: { id: string; folderPath: string }): MessageRef[] {
  if (summary) return [{ id: summary.id, folderPath: summary.folderPath }];
  return [fallback];
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderBody(detail: MessageDetail): string {
  let raw: string;
  if (detail.bodyFormat === "markdown") {
    raw = marked.parse(detail.body, { async: false, gfm: true, breaks: true }) as string;
  } else if (detail.bodyFormat === "html") {
    // Thread transcripts never carry remote images (batch reads ask for
    // markdown) — but stay defensive: sanitize directly, images stripped.
    raw = detail.body;
  } else {
    raw = `<p>${escapeHtml(detail.body).replaceAll("\n", "<br />")}</p>`;
  }
  return DOMPurify.sanitize(raw, {
    FORBID_TAGS: ["img", "style", "form", "input"],
    FORBID_ATTR: ["style", "srcset"],
    ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
  });
}

function listStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hour = date.getHours();
  const minute = date.getMinutes();
  if (hour === 0 && minute === 0) return dayMonthFormat.format(date);
  return `${dayMonthFormat.format(date)}, ${clockTime(iso)}`;
}
</script>

<template>
  <section
    v-if="mail.threadSummaries.length > 1 || mail.threadError || mail.threadLoading"
    class="mt-8 border-t border-base-300 pt-4"
    aria-label="Conversation"
  >
    <div class="flex flex-wrap items-baseline gap-2">
      <h3 v-if="mail.threadSummaries.length > 0" class="text-[12px] font-semibold">
        Thread <span class="font-normal text-base-content/65">· {{ mail.threadSummaries.length }} messages</span>
      </h3>
      <h3 v-else class="text-[12px] font-semibold text-base-content/65">Thread</h3>
      <!-- WP 2.6: reply to the newest member of this conversation
           (item 5: icon-only; the glyph names it) -->
      <button
        v-if="replyNewestVisible"
        type="button"
        class="btn btn-outline btn-xs gap-1 px-2.5"
        title="Reply to the newest message of this thread — saves a draft"
        aria-label="Reply to the newest message in this thread"
        @click="compose.openReplyToThread(false)"
      >
        <IconGlyph name="reply" :size="12" />
        Reply to newest
      </button>
      <button
        v-if="mail.threadSummaries.length > 1"
        class="btn btn-ghost btn-xs ml-auto"
        :aria-expanded="allOpen"
        @click="expandAll"
      >
        {{ allOpen ? "Collapse all" : "Expand all" }}
      </button>
    </div>

    <p v-if="mail.threadError" class="agate mt-2">
      {{ mail.threadError }}
      <button class="underline hover:text-base-content" @click="retryThread">Try again</button>
    </p>

    <!-- loading skeleton (delayed: earned only past the 300 ms window) -->
    <div v-else-if="threadPending" class="mt-2 space-y-1.5" aria-hidden="true" data-testid="thread-pending">
      <div v-for="i in 3" :key="i" class="skeleton h-3" :style="{ width: `${50 + ((i * 17) % 40)}%` }" />
      <span class="sr-only">Loading conversation…</span>
    </div>

    <ol v-else class="mt-2 space-y-1">
      <li
        v-for="entry in mail.thread"
        :key="entry.summary.id"
        class="group/entry relative rounded-field transition-colors"
        :class="entry.isCurrent ? 'border border-base-300 bg-base-200/60' : 'border border-transparent hover:bg-base-300/40'"
      >
        <!-- entry line: avatar · sender (— subject when it differs) ·
             snippet · clip · unread · stamp -->
        <button
          class="flex w-full items-center gap-2.5 rounded-field px-2.5 py-2 text-left"
          :class="entry.isCurrent ? '' : ''"
          :aria-expanded="isOpen(entry.summary.id)"
          @click="entry.isCurrent ? undefined : toggle(entry.summary.id)"
        >
          <InitialAvatar
            :name="parseAddress(entry.summary.author).name"
            size="xs"
            :hue="entry.isCurrent ? 0 : 1"
          />
          <span class="min-w-0 flex-1">
            <span class="block truncate text-[13px]" :class="entry.isCurrent ? 'font-semibold' : entry.summary.read ? 'text-base-content/70' : 'font-medium'">
              {{ parseAddress(entry.summary.author).name }}
              <span v-if="!entry.isCurrent && entry.summary.subject !== mail.selectedDetail?.subject" class="text-base-content/65">
                — {{ entry.summary.subject }}
              </span>
            </span>
            <!-- the snippet line: what the entry says, when folded -->
            <span v-if="!entry.isCurrent && !isOpen(entry.summary.id)" class="block truncate text-[12px] leading-snug text-base-content/65">
              {{ entry.summary.preview || entry.summary.recipients }}
            </span>
          </span>
          <span v-if="entry.detail && entry.detail.attachments.length > 0" class="flex flex-none items-center gap-1">
            <IconGlyph name="paperclip" :size="11" class="text-base-content/55" />
            <span class="agate">{{ entry.detail.attachments.length }}</span>
          </span>
          <span v-if="!entry.summary.read" class="unread-dot flex-none" aria-label="unread" />
          <span
            class="agate flex-none tabular transition-opacity duration-[160ms]"
            :class="!entry.isCurrent && rowHoverActionsVisible ? 'group-has-[:focus-visible]/entry:opacity-0 group-hover/entry:opacity-0' : ''"
          >{{ listStamp(entry.summary.date) }}</span>
          <IconGlyph
            v-if="!entry.isCurrent"
            :name="isOpen(entry.summary.id) ? 'chevron-down' : 'chevron-right'"
            :size="12"
            class="flex-none text-base-content/55"
          />
          <span v-if="entry.isCurrent" class="agate flex-none font-medium text-base-content/70">this message</span>
        </button>

        <!-- WP 2.6 / P3 item 14: the per-row quiet actions — desktop-only
             hover pill pinned to the line's right side; the date fades while
             the cluster is up (160 ms swap) so it never sits under the buttons. -->
        <div
          v-if="!entry.isCurrent && rowHoverActionsVisible"
          class="row-actions pointer-events-none absolute right-2 top-1.5 flex items-center gap-0.5 rounded-full bg-base-100 p-0.5 opacity-0 shadow-[0_1px_4px_var(--sheet-shadow)] transition-opacity duration-[160ms] [transition-timing-function:var(--ease-product)] group-has-[:focus-visible]/entry:pointer-events-auto group-has-[:focus-visible]/entry:opacity-100 group-hover/entry:pointer-events-auto group-hover/entry:opacity-100"
        >
          <button
            type="button"
            class="btn btn-ghost btn-circle h-7 w-7 touch-target border-base-300 bg-base-100/90 [--hit-inset:-5px]"
            :class="entry.summary.read ? 'text-base-content/65' : 'text-primary'"
            :title="entry.summary.read ? 'Mark unread' : 'Mark read'"
            :aria-label="`${entry.summary.read ? 'Mark unread' : 'Mark read'}: ${entry.summary.subject}`"
            @click.stop="toggleRowRead({ id: entry.summary.id, folderPath: entry.summary.folderPath, read: entry.summary.read })"
          >
            <IconGlyph :name="entry.summary.read ? 'mail' : 'mail-open'" :size="13" />
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-circle h-7 w-7 touch-target border-base-300 bg-base-100/90 [--hit-inset:-5px]"
            :class="entry.summary.flagged ? 'text-warning' : 'text-base-content/65'"
            :title="entry.summary.flagged ? 'Remove flag' : 'Flag'"
            :aria-label="`${entry.summary.flagged ? 'Remove flag' : 'Flag'}: ${entry.summary.subject}`"
            @click.stop="toggleRowFlag({ id: entry.summary.id, folderPath: entry.summary.folderPath, flagged: entry.summary.flagged })"
          >
            <IconGlyph name="flag" :size="13" />
          </button>
          <MoveMenu
            :items="rowRef(entry.detail, { id: entry.summary.id, folderPath: entry.summary.folderPath })"
            label=""
            :shortcut-target="false"
          />
        </div>

        <!-- expanded body -->
        <div v-if="entry.isCurrent ? false : isOpen(entry.summary.id) && entry.detail" class="px-2 pb-2">
          <!-- touch surfaces: in-flow actions inside the expanded entry
               instead of a floating desktop hover pill -->
          <div
            v-if="ui.useTouchUx && rowActionsVisible"
            class="mb-2 flex items-center gap-1 border-b border-base-300/70 pb-1.5"
          >
            <button
              type="button"
              class="btn btn-ghost btn-xs h-8 gap-1 px-2"
              :class="entry.summary.read ? 'text-base-content/70' : 'text-primary'"
              :title="entry.summary.read ? 'Mark unread' : 'Mark read'"
              :aria-label="`${entry.summary.read ? 'Mark unread' : 'Mark read'}: ${entry.summary.subject}`"
              @click.stop="toggleRowRead({ id: entry.summary.id, folderPath: entry.summary.folderPath, read: entry.summary.read })"
            >
              <IconGlyph :name="entry.summary.read ? 'mail' : 'mail-open'" :size="13" />
              <span>{{ entry.summary.read ? "Unread" : "Read" }}</span>
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs h-8 gap-1 px-2"
              :class="entry.summary.flagged ? 'text-warning' : 'text-base-content/70'"
              :title="entry.summary.flagged ? 'Remove flag' : 'Flag'"
              :aria-label="`${entry.summary.flagged ? 'Remove flag' : 'Flag'}: ${entry.summary.subject}`"
              @click.stop="toggleRowFlag({ id: entry.summary.id, folderPath: entry.summary.folderPath, flagged: entry.summary.flagged })"
            >
              <IconGlyph name="flag" :size="13" />
              <span>{{ entry.summary.flagged ? "Unflag" : "Flag" }}</span>
            </button>
            <MoveMenu
              :items="rowRef(entry.detail, { id: entry.summary.id, folderPath: entry.summary.folderPath })"
              label=""
              :shortcut-target="false"
            />
          </div>
          <p class="agate mb-1">
            To {{ entry.summary.recipients || "(unrecorded)" }}
            <template v-if="entry.summary.ccList"> · Cc {{ entry.summary.ccList }}</template>
            <!-- WP 2.6: jump-to-folder -->
            <button
              type="button"
              class="ml-1 underline hover:text-base-content"
              title="Show this folder in the rail"
              @click.stop="jumpToFolder(entry.summary.folderPath)"
            >
              in {{ accounts.folderByPath(entry.summary.folderPath)?.name ?? "its folder" }}
            </button>
          </p>
          <div class="thread-prose" v-html="renderBody(entry.detail!)" />
          <p v-if="entry.detail && entry.detail.attachments.length > 0" class="agate mt-1.5">
            {{ entry.detail.attachments.map((a) => a.name).join(", ") }}
            <template v-if="entry.detail.attachments[0] && entry.detail.attachments[0].size">
              · {{ byteSize(entry.detail.attachments[0].size) }}
            </template>
          </p>
        </div>
      </li>
    </ol>

    <p v-if="mail.threadSummaries.length > 0" class="agate mt-2">
      The thread spans folders — replies stay where Thunderbird keeps them.
    </p>
  </section>
</template>
