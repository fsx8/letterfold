<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { nextTick, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { createFocusTrap } from "../composables/focusTrap";
import { useUiStore } from "../stores/ui";

/**
 * The keyboard map, on one card (Stage 2). Opened with `?`, closed with
 * Escape or the backdrop — same stacking rules as the rail drawer.
 * WP 2.16: the card traps focus while open and hands it back on close.
 */

/** The keyboard map, on one card (Stage 2). Opened with `?`, closed with
 * Escape or the backdrop — same stacking rules as the rail drawer.
 * WP 2.16: the card traps focus while open and hands it back on close.
 */

const ui = useUiStore();

const overlayRef = ref<HTMLElement | null>(null);
const trap = createFocusTrap();

watch(
  () => ui.shortcutsOpen,
  (open) => {
    if (!open) {
      trap.release();
      return;
    }
    void nextTick(() => {
      const overlay = overlayRef.value;
      if (!overlay) return;
      // review #29: the FIRST thing on screen must not be the close
      // button's focus ring — the dialog panel takes focus instead
      trap.engage(overlay, overlay.querySelector<HTMLElement>("[data-shortcuts-panel]"));
    });
  },
);

function onOverlayKeydown(event: KeyboardEvent) {
  if (event.key === "Tab") trap.cycle(event);
}

interface Row {
  keys: string[];
  label: string;
}

const groups: Array<{ title: string; rows: Row[] }> = [
  {
    title: "Mail",
    rows: [
      // review #29: J/K carry the direction themselves — no arrow chips
      { keys: ["J"], label: "Next message" },
      { keys: ["K"], label: "Previous message" },
      { keys: ["Enter", "O"], label: "Open the highlighted message" },
      { keys: ["X"], label: "Toggle batch selection on the row" },
      { keys: ["Shift", "Click"], label: "Select a range of messages" },
      { keys: ["Ctrl", "Click"], label: "Add a message to the selection (⌘-click on a Mac)" },
      { keys: ["F"], label: "Flag / unflag the message" },
      { keys: ["E"], label: "Archive the message" },
      { keys: ["M"], label: "Open the move menu" },
      { keys: ["#"], label: "Delete — moves to Trash (undo from the slip)" },
      { keys: ["Del"], label: "Delete — same as #" },
      { keys: ["Z"], label: "Undo — runs the last slip's Undo while it lives" },
    ],
  },
  {
    title: "Compose (drafts)",
    rows: [
      { keys: ["C"], label: "New message — saves as a draft" },
      { keys: ["R"], label: "Reply to the open message as a draft" },
      { keys: ["A"], label: "Reply all as a draft" },
      { keys: ["Shift", "F"], label: "Forward the message as a draft" },
      { keys: ["Esc"], label: "Close the composer — the draft saves first" },
    ],
  },
  {
    title: "Search & views",
    rows: [
      { keys: ["/"], label: "Focus the search field" },
      { keys: ["G", "I"], label: "Go to the inbox" },
      { keys: ["G", "S"], label: "Go to sent" },
      { keys: ["G", "D"], label: "Go to drafts" },
      { keys: ["G", "T"], label: "Go to the agenda & tasks" },
    ],
  },
  {
    title: "Sheets & overlays",
    rows: [
      { keys: ["Esc"], label: "Leave selection mode, close the reader, a menu or this overlay" },
      { keys: ["Ctrl", "K"], label: "Open the command palette — jump to folders, accounts, searches, contacts" },
    ],
  },
];
</script>

<template>
  <Teleport to="body">
    <div
      ref="overlayRef"
      v-if="ui.shortcutsOpen"
      class="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(8,14,22,0.45)] p-4"
      @click.self="ui.closeShortcuts()"
      @keydown="onOverlayKeydown"
    >
      <div
        class="w-full max-w-[520px] rounded-[var(--radius-box)] border border-base-300 bg-base-100 shadow-[0_16px_48px_var(--sheet-shadow)]"
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        data-shortcuts-panel
        tabindex="-1"
      >
        <div class="flex items-center gap-2 border-b border-base-300 px-4 py-3">
          <IconGlyph name="keyboard" :size="16" class="text-base-content/70" />
          <h2 class="flex-1 text-[14px] font-semibold">Keyboard map</h2>
          <button
            type="button"
            class="btn btn-ghost btn-xs btn-circle"
            aria-label="Close shortcuts"
            @click="ui.closeShortcuts()"
          >
            <IconGlyph name="close" :size="13" />
          </button>
        </div>

        <div class="max-h-[70vh] overflow-y-auto px-4 py-3">
          <div class="grid gap-x-8 gap-y-4 sm:grid-cols-2">
            <section v-for="group in groups" :key="group.title">
              <h3 class="agate mb-1.5 font-semibold uppercase tracking-[0.08em]">{{ group.title }}</h3>
              <dl class="space-y-1">
                <div v-for="row in group.rows" :key="row.label" class="flex items-baseline gap-2">
                  <dt class="flex flex-none items-center gap-1">
                    <kbd
                      v-for="key in row.keys"
                      :key="key"
                      class="kbd kbd-sm min-w-[1.7em] border border-base-300 bg-base-200 px-1.5 font-sans text-[12px] font-semibold"
                    >{{ key }}</kbd>
                  </dt>
                  <dd class="text-[12.5px] leading-snug text-base-content/75">{{ row.label }}</dd>
                </div>
              </dl>
            </section>
          </div>
        </div>

        <p class="agate border-t border-base-300 px-4 py-2">
          Single keys pause while you type in a field or select text in a message.
        </p>
      </div>
    </div>
  </Teleport>
</template>
