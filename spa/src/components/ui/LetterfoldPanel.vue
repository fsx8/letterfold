<!-- This Source Code Form is subject to the terms of the Mozilla Public
     * License, v. 2.0. If a copy of the MPL was not distributed with this
     * file, You can obtain one at https://mozilla.org/MPL/2.0/. -->

<script setup lang="ts">
/**
 * The elevated panel (The Registrar, second edition): the app's working
 * surfaces — rail, register, reader, composer, settings sections — sit as
 * rounded plates (base-100, hairline border, soft ambient shadow) on the
 * canvas ground. Purely presentational: layout, scrolling and content stay
 * the caller's job. Panels never nest more than one level.
 */
withDefaults(
  defineProps<{
    /** the element to render (section by default — panels are regions) */
    tag?: string;
  }>(),
  { tag: "section" },
);
</script>

<template>
  <component :is="tag" class="letterfold-panel">
    <slot />
  </component>
</template>
