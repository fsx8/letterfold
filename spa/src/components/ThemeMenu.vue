<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { ref } from "vue";
import { vDismiss } from "../composables/dismiss";
import IconGlyph from "./IconGlyph.vue";
import ThemeBrowser from "./ThemeBrowser.vue";
import { useSettingsStore } from "../stores/settings";

/**
 * The TopBar theme entry point. Review #17: a two-level picker — the
 * product's own identity (System + Letterfold Day / Letterfold Night) as large
 * preview cards, then the other palettes as a searchable list with live
 * hover previews. The heavy lifting lives in ThemeBrowser.
 */

const settings = useSettingsStore();
const dropdown = ref<HTMLDetailsElement | null>(null);

function onPicked() {
  if (dropdown.value) dropdown.value.open = false;
}
</script>

<template>
  <details ref="dropdown" v-dismiss class="dropdown dropdown-end flex-none">
    <summary
      class="btn btn-ghost btn-square btn-sm h-7 w-7 list-none [&::-webkit-details-marker]:hidden"
      aria-label="Choose theme"
      title="Theme"
    >
      <IconGlyph :name="settings.isDark ? 'moon' : 'sun'" :size="14" />
    </summary>

    <div
      class="dropdown-content z-40 mt-1 max-h-[74vh] w-[300px] overflow-y-auto overscroll-contain rounded-field border border-base-300 bg-base-100 p-2.5 shadow-[0_8px_28px_var(--sheet-shadow)]"
      role="dialog"
      aria-label="Choose theme"
      data-testid="theme-menu"
    >
      <ThemeBrowser dense @picked="onPicked" />
    </div>
  </details>
</template>
