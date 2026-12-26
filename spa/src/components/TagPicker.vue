<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, ref } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { vDismiss } from "../composables/dismiss";
import type { MessageRef } from "../api";
import { useMailStore } from "../stores/mail";

/**
 * The tag picker (WP 4.1): a dropdown of the known tags + whatever the
 * target rows already carry, with applied state. One click = one add/remove
 * round-trip (optimistic, rollback via the store). Tags never ride a move.
 */

const props = withDefaults(
  defineProps<{
    /** The entries being tagged. */
    items: MessageRef[];
    disabled?: boolean;
    compact?: boolean;
    /** Horizontal dropdown alignment ("end" for right-side toolbars, "start" for left-side batch bars). */
    align?: "start" | "end";
  }>(),
  { align: "end" },
);

const mail = useMailStore();
const root = ref<HTMLDetailsElement | null>(null);

/** The rows' current tags (the reader's single row, or a batch union). */
const currentTags = computed(() => {
  const tags = new Set<string>();
  for (const ref of props.items) {
    for (const row of mail.rowsById(ref.id)) {
      for (const tag of row.tags) tags.add(tag);
    }
  }
  return tags;
});

/** The offer: known tags first, then any tag the rows carry that isn't
 *  known yet (session-grown). */
const offers = computed(() => {
  const seen = new Set<string>(mail.knownTags);
  const list = [...mail.knownTags];
  for (const tag of currentTags.value) {
    if (!seen.has(tag)) {
      seen.add(tag);
      list.push(tag);
    }
  }
  return list;
});

function toggle(tag: string) {
  if (!props.items.length) return;
  const on = currentTags.value.has(tag);
  void mail.setTags(props.items, on ? { remove: [tag] } : { add: [tag] });
}

function close() {
  root.value?.removeAttribute("open");
}
</script>

<template>
  <details
    ref="root"
    v-dismiss
    class="dropdown"
    :class="[
      align === 'end' ? 'dropdown-end' : 'dropdown-start',
      disabled || items.length === 0 ? 'pointer-events-none opacity-40' : '',
    ]"
  >
    <summary
      class="btn btn-ghost btn-sm text-base-content/80"
      :class="compact ? 'gap-0.5 px-1.5 touch-target [--hit-inset:-6px]' : 'gap-1 px-2.5'"
      title="Tags"
      aria-label="Tags"
    >
      <IconGlyph name="bookmark" :size="14" />
      <span :class="compact ? 'sr-only' : 'text-[12.5px] font-medium'">Tags</span>
      <IconGlyph name="chevron-down" :size="12" class="opacity-60" />
    </summary>

    <div
      class="dropdown-content z-30 mt-1 w-56 max-w-[calc(100vw-2rem)] rounded-field border border-base-300 bg-base-100 p-1.5 shadow-[0_8px_28px_var(--sheet-shadow)]"
      :class="align === 'end' ? 'right-0 left-auto' : 'left-0 right-auto'"
      role="menu"
      aria-label="Tags"
    >
      <button
        v-for="tag in offers"
        :key="tag"
        type="button"
        class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
        role="menuitemcheckbox"
        :aria-checked="currentTags.has(tag)"
        @click.prevent="toggle(tag); close()"
      >
        <span
          class="flex h-3.5 w-3.5 flex-none items-center justify-center rounded-[3px] border"
          :class="currentTags.has(tag) ? 'border-primary bg-primary text-primary-content' : 'border-base-300'"
          aria-hidden="true"
        >
          <IconGlyph v-if="currentTags.has(tag)" name="check" :size="10" />
        </span>
        <span class="badge tag-chip badge-sm agate !h-auto !py-0.5 !font-normal">{{ tag }}</span>
        <span class="agate ml-auto text-right text-base-content/65">
          {{ currentTags.has(tag) ? "remove" : "add" }}
        </span>
      </button>
      <p class="agate border-t border-base-300 px-2 pb-0.5 pt-1 text-base-content/65">
        Tags are labels only — nothing here files or sends.
      </p>
    </div>
  </details>
</template>
