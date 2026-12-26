<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { useUiStore, type ActiveView } from "../stores/ui";

/**
 * The phone's bottom navigation. Review #27: it carries VIEWS only —
 * the hamburger owns folders, the search field owns search. Part 3
 * (2026-12-10): while the reader is open the bar steps aside entirely —
 * the TopBar app bar owns back/prev/next/archive/delete/more and the
 * reader's own labelled bottom bar owns Reply / Reply all / Forward.
 * There is no Back/Prev/Next pager any more. Review #28: the whole bar
 * also steps aside while the rail drawer is open (App.vue hides it), so
 * the drawer's scrim covers everything.
 */

const ui = useUiStore();

const reading = computed(() => ui.activeView === "mail" && ui.phoneView === "reader");

const views: Array<{ view: ActiveView; icon: "mail" | "people" | "calendar" | "gear"; label: string }> = [
  { view: "mail", icon: "mail", label: "Mail" },
  { view: "contacts", icon: "people", label: "Contacts" },
  { view: "agenda", icon: "calendar", label: "Agenda" },
  { view: "settings", icon: "gear", label: "Settings" },
];
</script>

<template>
  <nav
    v-if="!reading"
    class="flex min-h-14 flex-none items-stretch border-t border-base-300/70 bg-base-100/95 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] backdrop-blur-md md:hidden"
    aria-label="Phone navigation"
  >
    <!-- review #27: views only, the active one a tint pill -->
    <button
      v-for="entry in views"
      :key="entry.view"
      type="button"
      class="group flex flex-1 items-center justify-center"
      :aria-current="ui.activeView === entry.view ? 'page' : undefined"
      @click="ui.openView(entry.view)"
    >
      <span
        class="flex flex-col items-center gap-0.5 rounded-full px-4 py-1 text-[12px] font-medium transition-[background-color,color,transform] duration-100 group-active:scale-[0.94]"
        :class="ui.activeView === entry.view ? 'bg-primary/10 text-primary' : 'text-base-content/70'"
      >
        <IconGlyph :name="entry.icon" :size="17" />
        {{ entry.label }}
      </span>
    </button>
  </nav>
</template>
