<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, ref } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { ALL_THEMES, LETTERFOLD_THEMES, THEME_GROUPS, themeEntry, type ThemeEntry } from "../theming";
import { useSettingsStore } from "../stores/settings";

/**
 * Review #17: the theme browser — "Identity" (System + the two Letterfold
 * looks, large preview cards) and, beneath it, "Palettes" as a SEARCHABLE
 * list with swatch strips and a LIVE PREVIEW ON HOVER. Every component
 * speaks semantic tokens, so previewing is a one-attribute paint
 * (data-theme on <html>) with the real theme restored on leave; picking
 * goes through the settings store as before.
 *
 * `dense` is the TopBar-dropdown variant (narrow cards, tight rows); the
 * default is the Settings-page variant.
 */

const props = withDefaults(defineProps<{ dense?: boolean }>(), { dense: false });

const settings = useSettingsStore();
const needle = ref("");
/** Part 3: the 30+ palettes hide behind "More themes" — open by default
 *  only when the active theme already is one of them. */
const palettesOpen = ref(
  settings.themeId !== "system" && !LETTERFOLD_THEMES.some((t) => t.id === settings.themeId),
);

const emit = defineEmits<{ picked: [] }>();

const palettes = computed<ThemeEntry[]>(() =>
  ALL_THEMES.filter((entry) => !LETTERFOLD_THEMES.some((t) => t.id === entry.id)),
);

const filteredGroups = computed(() => {
  const q = needle.value.trim().toLowerCase();
  const groups = THEME_GROUPS.filter((group) => group.label !== "Letterfold");
  if (!q) return groups;
  return groups
    .map((group) => ({
      label: group.label,
      entries: group.entries.filter(
        (entry) => entry.name.toLowerCase().includes(q) || entry.id.toLowerCase().includes(q),
      ),
    }))
    .filter((group) => group.entries.length > 0);
});

function isActive(entry: ThemeEntry): boolean {
  return settings.themeId === entry.id;
}

function pick(id: string) {
  stopPreview();
  settings.setTheme(id);
  emit("picked");
}

/* ---- the live hover preview ---- */

let previewing = false;

function preview(id: string) {
  previewing = true;
  document.documentElement.dataset.theme = id;
}

function stopPreview() {
  if (!previewing) return;
  previewing = false;
  document.documentElement.dataset.theme = settings.resolvedThemeId;
}

function nameOf(id: string): string {
  return themeEntry(id)?.name ?? id;
}
</script>

<template>
  <div class="space-y-3">
    <!-- Identity: System + the two Letterfold looks, as preview cards -->
    <div class="grid gap-2" :class="dense ? 'grid-cols-1' : 'grid-cols-[repeat(auto-fill,minmax(170px,1fr))]'">
      <button
        type="button"
        class="flex items-center gap-2.5 rounded-field border px-2.5 py-2 text-left transition-colors"
        :class="settings.themeId === 'system' ? 'border-base-300 bg-primary/10' : 'border-base-300 hover:bg-base-300/50'"
        :aria-pressed="settings.themeId === 'system'"
        @click="pick('system')"
      >
        <!-- half-light / half-dark split swatch matching Day and Night geometry -->
        <span class="theme-swatch h-10 w-14 !rounded-[4px]" aria-hidden="true">
          <span
            class="w-1/2"
            data-theme="letterfold-light"
            :style="{ background: 'var(--color-base-100)' }"
          />
          <span
            class="w-1/2"
            data-theme="letterfold-dark"
            :style="{ background: 'var(--color-base-100)' }"
          />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-[12.5px] font-semibold">System</span>
          <span class="agate flex items-center gap-1">
            <IconGlyph name="monitor" :size="10" class="flex-none" />
            <span class="truncate">Follows OS</span>
          </span>
        </span>
        <IconGlyph v-if="settings.themeId === 'system'" name="check" :size="14" class="flex-none text-primary" />
      </button>

      <button
        v-for="entry in LETTERFOLD_THEMES"
        :key="entry.id"
        type="button"
        class="group flex items-center gap-2.5 rounded-field border px-2.5 py-2 text-left transition-colors"
        :class="isActive(entry) ? 'border-base-300 bg-primary/10' : 'border-base-300 hover:bg-base-300/50'"
        :aria-pressed="isActive(entry)"
        @click="pick(entry.id)"
        @mouseenter="preview(entry.id)"
        @focusin="preview(entry.id)"
        @mouseleave="stopPreview"
        @focusout="stopPreview"
      >
        <!-- the big preview: the theme's own paper, ruling and accent -->
        <span class="theme-swatch h-10 w-14 !rounded-[4px]" :data-theme="entry.id" aria-hidden="true">
          <span class="w-2/5" :style="{ background: 'var(--color-base-100)' }" />
          <span class="w-1/5" :style="{ background: 'var(--color-base-300)' }" />
          <span class="w-2/5" :style="{ background: 'var(--color-primary)' }" />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-[12.5px] font-semibold">{{ entry.name }}</span>
          <span class="agate flex items-center gap-1">
            <IconGlyph :name="entry.scheme === 'dark' ? 'moon' : 'sun'" :size="10" />
            {{ entry.scheme }}
          </span>
        </span>
        <IconGlyph v-if="isActive(entry)" name="check" :size="14" class="flex-none text-primary" />
      </button>
    </div>

    <!-- Palettes behind "More themes" (part 3): searchable, swatch
         strips, live preview on hover -->
    <div>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-field border border-base-300 px-3 py-2 text-left transition-colors hover:bg-base-300/50"
        :aria-expanded="palettesOpen"
        aria-controls="more-themes-panel"
        data-testid="more-themes-toggle"
        @click="palettesOpen = !palettesOpen"
      >
        <IconGlyph name="chevron-down" :size="13" class="flex-none text-base-content/60 transition-transform" :class="palettesOpen ? '' : '-rotate-90'" />
        <span class="flex-1 text-[12.5px] font-medium">More themes</span>
        <span class="agate flex-none tabular text-base-content/65">{{ palettes.length }} palettes</span>
      </button>
      <div v-if="palettesOpen" id="more-themes-panel">
      <div class="mb-1.5 mt-3 flex items-center gap-2">
        <h4 class="flex-none text-[12.5px] font-semibold">Palettes</h4>
        <label class="input input-ghost input-xs h-7 min-h-7 flex-1 items-center gap-0 border border-base-300 pl-1.5 pr-0.5">
          <IconGlyph name="search" :size="12" class="pointer-events-none flex-none text-base-content/55" />
          <input
            v-model="needle"
            type="text"
            class="grow bg-transparent px-1.5 text-[12px]"
            placeholder="Find a palette…"
            aria-label="Search palettes"
            @keydown.escape.prevent="needle = ''"
          />
        </label>
        <span class="agate flex-none tabular text-base-content/65">{{ palettes.length }}</span>
      </div>

      <div class="space-y-2.5" data-testid="palette-list">
        <div v-for="group in filteredGroups" :key="group.label">
          <h5 class="agate mb-1 uppercase tracking-[0.04em] text-base-content/65">{{ group.label }}</h5>
          <div class="grid gap-x-2 gap-y-1" :class="dense ? 'grid-cols-1' : 'grid-cols-[repeat(auto-fill,minmax(150px,1fr))]'">
            <button
              v-for="entry in group.entries"
              :key="entry.id"
              type="button"
              class="flex items-center gap-2 rounded-field border border-transparent px-2 py-1.5 text-left transition-colors hover:bg-base-300/50"
              :class="isActive(entry) ? 'bg-primary/10 font-medium' : ''"
              :aria-pressed="isActive(entry)"
              @click="pick(entry.id)"
              @mouseenter="preview(entry.id)"
              @focusin="preview(entry.id)"
              @mouseleave="stopPreview"
              @focusout="stopPreview"
            >
              <span class="theme-swatch h-6 w-6 flex-none" :data-theme="entry.id" aria-hidden="true">
                <span class="w-1/3" :style="{ background: 'var(--color-base-100)' }" />
                <span class="w-1/3" :style="{ background: 'var(--color-base-300)' }" />
                <span class="w-1/3" :style="{ background: 'var(--color-primary)' }" />
              </span>
              <span class="min-w-0 flex-1 truncate text-[12.5px]">{{ entry.name }}</span>
              <IconGlyph
                v-if="isActive(entry)"
                name="check"
                :size="13"
                class="flex-none text-primary"
              />
            </button>
          </div>
        </div>
        <p v-if="filteredGroups.length === 0" class="agate px-1" role="status">
          Nothing named “{{ needle }}” — every palette is a daisyUI theme, so the name is the label.
        </p>
      </div>
      </div>
    </div>

    <p class="agate" aria-live="polite" data-testid="active-theme-line">
      Active theme: {{ settings.themeId === "system" ? `System → ${nameOf(settings.resolvedThemeId)}` : nameOf(settings.themeId) }}
    </p>
  </div>
</template>
