<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { useComposeStore } from "../stores/compose";
import { useToastStore } from "../stores/toast";
import { useUiStore } from "../stores/ui";

/**
 * The toast stack (second edition): bottom-end slips with a status dot,
 * inline Undo, and the pause rule — while an overlay owns the interaction
 * (palette, shortcuts, rail drawer) or the user hovers a toast, deadlines
 * shift forward so an Undo slip never expires behind the user's back.
 */
const toast = useToastStore();
const compose = useComposeStore();
const ui = useUiStore();
const hovering = ref(false);

const shouldPause = computed(
  () =>
    hovering.value ||
    ui.paletteOpen ||
    ui.shortcutsOpen ||
    ui.railDrawerOpen ||
    (compose.open && !compose.minimized && compose.confirm !== null),
);

watch(
  shouldPause,
  (paused) => {
    if (paused) toast.pause();
    else toast.resume();
  },
  { immediate: true },
);
</script>

<template>
  <div
    class="toast toast-end toast-bottom z-[70] mb-[calc(env(safe-area-inset-bottom)+4rem)] mr-[env(safe-area-inset-right)] md:mb-[calc(env(safe-area-inset-bottom)+1rem)]"
    aria-live="polite"
    @pointerenter="hovering = true"
    @pointerleave="hovering = false"
  >
    <div
      v-for="item in toast.items"
      :key="item.id"
      class="marginalia flex items-center gap-2 rounded-field border bg-base-100 px-3 py-2 shadow-[0_4px_18px_var(--sheet-shadow)]"
      :class="item.kind === 'ok' ? 'border-base-300' : 'border-error/50'"
    >
      <span class="status" :class="item.kind === 'ok' ? 'status-success' : 'status-error'" aria-hidden="true" />
      <span class="text-[12.5px]">{{ item.text }}</span>
      <button
        v-if="item.action"
        type="button"
        class="btn btn-outline btn-xs h-6 min-h-6 flex-none"
        @click="item.action.run(); toast.dismiss(item.id)"
      >
        {{ item.action.label }}
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-xs btn-circle ml-0.5"
        aria-label="Dismiss"
        @click="toast.dismiss(item.id)"
      >
        <IconGlyph name="close" :size="11" />
      </button>
    </div>
  </div>
</template>
