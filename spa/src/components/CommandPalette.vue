<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, nextTick, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { createFocusTrap } from "../composables/focusTrap";
import {
  fallbackItems as buildFallbackItems,
  rankedItems,
  staticPool,
  type PaletteItem,
} from "../composables/paletteItems";
import { getBackend } from "../api";
import { useComposeStore } from "../stores/compose";
import { useUiStore } from "../stores/ui";

/**
 * WP 2.21: the command palette (Ctrl/Cmd+K) — keyboard-first jumping to
 * folders, accounts, saved searches, contacts and actions. Capped sources
 * (12 results, debounced contacts) and NO second write path: execution
 * reuses the rail's store actions (selectScope / selectAccount /
 * searches.run) so the WP 2.1 URL push points fire exactly once. Sources
 * respect entryVisible/actionsVisible by hiding, like the TopBar.
 * Review #26: the palette also carries the product's own commands — the
 * theme palettes, the density choices, mark-every-match-read — and a
 * no-match fallback that offers the actions plus a mail search. Round 2
 * (finding 5): the item sources and the ranking live in
 * composables/paletteItems.ts so the tests pin the REAL pool — the scorer
 * anchors on word starts and drops sources below its score floor, so
 * "density" surfaces the density commands, not unrelated themes.
 */

const ui = useUiStore();
const compose = useComposeStore();

const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLElement | null>(null);
const trap = createFocusTrap();

const query = ref("");
const activeIndex = ref(0);

/* contacts — async, debounced, only when the composer tier is available */
const contactItems = ref<PaletteItem[]>([]);
let contactTimer: ReturnType<typeof setTimeout> | null = null;
let contactSeq = 0;

watch(query, (value) => {
  contactItems.value = [];
  const needle = value.trim();
  if (needle.length < 2 || !compose.entryVisible) return;
  const seq = ++contactSeq;
  if (contactTimer) clearTimeout(contactTimer);
  contactTimer = setTimeout(async () => {
    try {
      const result = await getBackend().searchContacts(needle, 0);
      if (seq !== contactSeq) return;
      contactItems.value = result.contacts.slice(0, 5).map((contact) => ({
        section: "Contacts",
        label: contact.displayName,
        hint: contact.email,
        icon: "people",
        run: () => compose.openTo({ name: contact.displayName, email: contact.email || contact.displayName }),
      }));
    } catch {
      if (seq === contactSeq) contactItems.value = [];
    }
  }, 300);
});

/** The scored, capped, grouped result set. */
interface ResultGroup {
  section: string;
  items: Array<PaletteItem & { flatIndex: number }>;
}

const results = computed<Array<PaletteItem & { flatIndex: number }>>(() => {
  const pool = [...staticPool(), ...contactItems.value];
  const needle = query.value.trim();
  let scored: Array<PaletteItem & { score: number }>;
  if (!needle) {
    // Empty query: the top-level places only (the folder tree and the 30
    // palettes are too long to be a landing page).
    scored = pool
      .filter((item) => item.section !== "Folders" && item.section !== "Themes")
      .map((item) => ({ ...item, score: 0 }));
  } else {
    scored = rankedItems(pool, needle);
  }
  return scored.slice(0, 12).map((item, index) => ({ ...item, flatIndex: index }));
});

/** Review #26: a query with no matches still offers the way out — the
 *  actions plus a register search for the term (the builder lives beside
 *  the other sources, composables/paletteItems.ts). */
const fallbackItems = computed<Array<PaletteItem>>(() => buildFallbackItems(query.value));

const groups = computed<ResultGroup[]>(() => {
  const out: ResultGroup[] = [];
  for (const item of results.value) {
    const last = out[out.length - 1];
    if (last && last.section === item.section) {
      last.items.push(item);
    } else {
      out.push({ section: item.section, items: [item] });
    }
  }
  return out;
});

watch(results, () => {
  activeIndex.value = 0;
});

watch(
  () => ui.paletteOpen,
  (open) => {
    if (!open) {
      trap.release();
      return;
    }
    query.value = "";
    contactItems.value = [];
    activeIndex.value = 0;
    void nextTick(() => {
      if (inputRef.value) trap.engage(inputRef.value, inputRef.value);
    });
  },
);

function move(delta: number) {
  if (results.value.length === 0) return;
  const next = (activeIndex.value + delta + results.value.length) % results.value.length;
  activeIndex.value = next;
  void nextTick(() => {
    listRef.value
      ?.querySelector(`#palette-item-${next}`)
      ?.scrollIntoView({ block: "nearest" });
  });
}

function execute(item: PaletteItem | undefined) {
  if (!item) return;
  ui.closePalette();
  item.run();
}

function onInputKeydown(event: KeyboardEvent) {
  if (event.key === "Tab") {
    trap.cycle(event);
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    move(1);
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    move(-1);
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    execute(results.value[activeIndex.value]);
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    ui.closePalette();
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="ui.paletteOpen"
      class="fixed inset-0 z-[55] flex items-start justify-center bg-[rgba(8,14,22,0.45)] p-4 pt-[10vh] print:hidden"
      @click.self="ui.closePalette()"
      @keydown="onInputKeydown"
    >
      <div
        class="w-full max-w-[540px] overflow-hidden rounded-[var(--radius-box)] border border-base-300 bg-base-100 shadow-[0_16px_48px_var(--sheet-shadow)]"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-testid="command-palette"
      >
        <input
          ref="inputRef"
          v-model="query"
          type="text"
          class="input input-ghost h-11 w-full border-0 border-b border-base-300 bg-transparent px-3 text-[13.5px] focus:outline-hidden"
          placeholder="Jump to — folders, accounts, saved searches, contacts…"
          aria-label="Command palette"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-listbox"
          :aria-activedescendant="`palette-item-${activeIndex}`"
          data-testid="palette-input"
        />
        <div
          id="palette-listbox"
          ref="listRef"
          role="listbox"
          aria-label="Palette results"
          class="max-h-[52vh] overflow-y-auto overscroll-contain py-1"
        >
          <template v-for="group in groups" :key="group.section">
            <p class="agate px-3 pb-1 pt-2 font-semibold uppercase tracking-[0.08em] text-base-content/65" role="presentation">
              {{ group.section }}
            </p>
            <button
              v-for="item in group.items"
              :id="`palette-item-${item.flatIndex}`"
              :key="`${item.section}:${item.label}:${item.hint}`"
              type="button"
              role="option"
              :aria-selected="item.flatIndex === activeIndex"
              class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
              :class="item.flatIndex === activeIndex ? 'bg-primary/10' : ''"
              @mousemove="activeIndex = item.flatIndex"
              @click="execute(item)"
            >
              <IconGlyph :name="item.icon" :size="14" class="flex-none text-base-content/55" />
              <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
              <span class="agate max-w-[18ch] flex-none truncate text-base-content/65">{{ item.hint }}</span>
            </button>
          </template>
          <!-- review #26: a query with no matches still offers the way
               out — the top actions plus a register search for the term -->
          <template v-if="results.length === 0 && fallbackItems.length > 0">
            <p class="agate px-3 pb-1 pt-2" role="status">
              No matches — the places you can go:
            </p>
            <button
              v-for="item in fallbackItems"
              :key="`fb:${item.label}`"
              type="button"
              role="option"
              :aria-selected="false"
              class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
              @click="execute(item)"
            >
              <IconGlyph :name="item.icon" :size="14" class="flex-none text-base-content/55" />
              <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
              <span class="agate max-w-[18ch] flex-none truncate text-base-content/65">{{ item.hint }}</span>
            </button>
          </template>
          <p v-else-if="results.length === 0" class="agate px-3 py-3" role="status">
            Nothing matches — the palette jumps to places, not messages.
          </p>
        </div>
        <p class="agate flex items-center gap-2 border-t border-base-300 px-3 py-1.5 text-base-content/65">
          <span class="kbd kbd-sm font-sans text-xs">↑</span>
          <span class="kbd kbd-sm font-sans text-xs">↓</span>
          move ·
          <span class="kbd kbd-sm font-sans text-xs">↵</span>
          jump ·
          <span class="kbd kbd-sm font-sans text-xs">Esc</span>
          close
        </p>
      </div>
    </div>
  </Teleport>
</template>
