<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { vDismiss } from "../composables/dismiss";
import type { MessageRef } from "../api";
import type { Folder } from "../api/types";
import { moveTargets, type FolderGroup } from "../composables/moveTargets";
import { useAccountsStore } from "../stores/accounts";
import { useMailStore } from "../stores/mail";
import { useUiStore } from "../stores/ui";

/**
 * The filing menu (Round 3, W1 organize): a dropdown register of folders,
 * grouped per account, with inline subfolder creation. Move targets
 * deliberately exclude the delete-ish folders (Trash, Junk, Drafts,
 * Outbox) — deletion stays Thunderbird-only in W1; a move onto the
 * entries' current folder is a no-op.
 */

const props = withDefaults(
  defineProps<{
    /** The entries being filed. */
    items: MessageRef[];
    label?: string;
    disabled?: boolean;
    /** Whether the `m` keyboard shortcut may open this instance (false for thread-row menus). */
    shortcutTarget?: boolean;
    /** Horizontal dropdown alignment ("start" default, "end" inside right-anchored overflow menus). */
    align?: "start" | "end";
  }>(),
  { shortcutTarget: true, align: "start" },
);

const accounts = useAccountsStore();
const mail = useMailStore();
const ui = useUiStore();

const root = ref<HTMLDetailsElement | null>(null);
const creatingUnder = ref<string | null>(null);
const creatingUnderName = ref("");
const newFolderInput = ref<HTMLInputElement | null>(null);
function setNewFolderInput(el: unknown) {
  newFolderInput.value = el instanceof HTMLInputElement ? el : null;
}

/** Folders can change server-side between panel openings (other clients,
 *  Thunderbird itself, API tests) — refetch when the panel opens so the
 *  tree is never stale. Cheap: listFolders is a fast in-memory walk. */
function onToggle() {
  if (root.value?.open) void accounts.loadFolders().catch(() => {});
}

/** A picker whose entries vanished (batch selection dropped by a scope
 *  switch) must not linger open as a disabled ghost over the register. */
watch(
  () => props.disabled || props.items.length === 0,
  (dead) => {
    if (dead) close();
  },
);

/** Escape (v-dismiss) and outside clicks close the open panel — keyboard
 *  users are never trapped in it; a picked folder still closes it here. */

/** Folders a move may target: real mail places only — no delete-ish ends.
 *  WP 2.5: the definition moved to composables/moveTargets.ts (shared with
 *  the row context menu and the drop targets); behavior unchanged. */
const groups = computed<FolderGroup[]>(() => moveTargets());

/** The (uniform) current folder of the entries — marked, not clickable.
 *  A mixed-folder batch has no single origin: the header says so instead
 *  of naming the first item's folder. */
const currentPaths = computed(() => new Set(props.items.map((i) => i.folderPath)));
const mixedFolders = computed(() => currentPaths.value.size > 1);

function currentFolderName(): string {
  const first = props.items[0];
  if (!first) return "";
  for (const group of groups.value) {
    const hit = group.folders.find((f) => f.path === first.folderPath);
    if (hit) return hit.name;
  }
  return "";
}

function depthIndent(depth: number): string {
  return `${10 + Math.min(depth, 4) * 13}px`;
}

function openCreateUnder(path: string) {
  creatingUnder.value = path;
  creatingUnderName.value = "";
  requestAnimationFrame(() => newFolderInput.value?.focus());
}

function cancelCreate() {
  creatingUnder.value = null;
  creatingUnderName.value = "";
}

async function submitCreate() {
  const parent = creatingUnder.value;
  const name = creatingUnderName.value.trim();
  if (!parent || !name) return;
  const ok = await mail.createFolderUnder(parent, name);
  if (ok) cancelCreate();
}

function pick(folder: Folder) {
  if (currentPaths.value.has(folder.path)) return;
  const movable = props.items.filter((i) => i.folderPath !== folder.path);
  if (movable.length === 0) return;
  void mail.moveTo(movable, folder);
  close();
}

function close() {
  cancelCreate();
  root.value?.removeAttribute("open");
}

/** P5 item 20 (A10): the `m` key bumps ui.moveMenuRequest — this instance
 *  opens only when it owns the active context. Context ownership:
 *  - select mode (with a checked batch): the batch bar's instance;
 *  - otherwise: the reader's instance (the open message's move menu).
 *  Instance identity rides a data attribute the template carries, so two
 *  mounted instances never both answer the same request. */
const instanceContext = props.items.length > 1 || props.label === "Move to" ? "batch" : "reader";
watch(
  () => ui.moveMenuRequest,
  () => {
    if (!props.shortcutTarget) return;
    const activeContext = mail.selectMode && mail.checkedCount > 0 ? "batch" : "reader";
    if (instanceContext !== activeContext) return;
    if (props.disabled || props.items.length === 0) return;
    if (!root.value || root.value.offsetParent === null) return;
    root.value.setAttribute("open", "");
  },
);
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
    @toggle="onToggle"
  >
    <!-- the batch bar passes a label: its summary carries the visible
         word "Move" (2026-12-10 part 2 — a labelled, generously-sized
         target, not a 32px glyph at a wrap edge); the reader's instance
         stays icon-only until part 3 -->
    <summary
      class="btn btn-ghost btn-sm gap-1.5 px-2.5 text-base-content/80"
      :title="label ?? 'Move'"
      aria-label="Move to folder"
    >
      <IconGlyph name="folder-in" :size="14" />
      <span v-if="label" class="text-[12.5px] font-medium">Move</span>
    </summary>

    <div
      class="dropdown-content z-30 mt-1 max-h-[400px] w-[288px] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-field border border-base-300 bg-base-100 p-1.5 shadow-[0_8px_28px_var(--sheet-shadow)]"
      :class="align === 'end' ? 'right-0 left-auto' : ''"
      role="menu"
      aria-label="Move to folder"
    >
      <p class="agate px-2 pb-1 pt-0.5">
        Move {{ items.length > 1 ? `${items.length} messages` : "message" }}{{
          mixedFolders
            ? ` — from ${currentPaths.size} folders`
            : currentFolderName()
              ? ` — from ${currentFolderName()}`
              : ""
        }}
      </p>

      <div>
        <div v-for="group in groups" :key="group.accountId" class="pb-1">
          <div class="flex items-center gap-1 border-b border-base-300 px-2 py-1">
            <span class="agate flex-1 font-semibold text-base-content/70">{{ group.label }}</span>
            <button
              v-if="group.rootPath"
              type="button"
              class="btn btn-ghost btn-xs btn-circle"
              :title="`New folder under ${group.label}`"
              :aria-label="`New folder under ${group.label}`"
              @click.prevent="creatingUnder === group.rootPath ? cancelCreate() : openCreateUnder(group.rootPath)"
            >
              <IconGlyph name="folder-plus" :size="13" />
            </button>
          </div>

          <!-- inline create at account root -->
          <div
            v-if="group.rootPath && creatingUnder === group.rootPath"
            class="mx-1 my-1 flex items-center gap-1 rounded-field border border-primary/40 bg-primary/5 px-1.5 py-1"
          >
            <IconGlyph name="folder-plus" :size="13" class="text-primary" />
            <input
              :ref="setNewFolderInput"
              v-model="creatingUnderName"
              type="text"
              class="input input-ghost input-xs h-6 min-h-6 w-full px-1 text-[12.5px]"
              :placeholder="`Name — under ${group.label}`"
              aria-label="New folder name"
              @keydown.enter.prevent="submitCreate"
              @keydown.escape.prevent="cancelCreate"
            />
            <button
              type="button"
              class="btn btn-primary btn-xs btn-circle"
              :disabled="!creatingUnderName.trim()"
              aria-label="Create folder"
              @click.prevent="submitCreate"
            >
              <IconGlyph name="check" :size="11" />
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs btn-circle"
              aria-label="Cancel folder creation"
              @click.prevent="cancelCreate"
            >
              <IconGlyph name="close" :size="11" />
            </button>
          </div>

          <template v-for="folder in group.folders" :key="folder.path">
            <div class="group flex items-center rounded-sm pr-1 hover:bg-base-300/60">
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-[5px] text-left"
                :data-folder-path="folder.path"
                :disabled="currentPaths.has(folder.path)"
                :class="currentPaths.has(folder.path) ? 'cursor-default text-base-content/40' : 'hover:text-primary'"
                :title="currentPaths.has(folder.path) ? 'Current folder' : folder.name"
                @click.prevent="pick(folder)"
              >
                <IconGlyph
                  name="folder"
                  :size="13"
                  :class="currentPaths.has(folder.path) ? 'text-base-content/40' : 'text-base-content/55'"
                />
                <span class="truncate text-[12.5px]" :style="{ paddingLeft: `${Math.min(folder.depth, 4) * 11}px` }">
                  {{ folder.name }}
                </span>
                <span v-if="folder.unread > 0" class="agate ml-auto flex-none">{{ folder.unread }}</span>
                <span
                  v-else-if="currentPaths.has(folder.path)"
                  class="ml-auto mr-1 flex-none"
                  aria-hidden="true"
                ><span class="status status-neutral" /></span>
              </button>
              <button
                v-if="creatingUnder !== folder.path"
                type="button"
                class="btn btn-ghost btn-xs btn-circle"
                :class="ui.useTouchUx ? 'opacity-65' : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus:pointer-events-auto focus:opacity-100'"
                :title="`New folder under ${folder.name}`"
                :aria-label="`New folder under ${folder.name}`"
                @click.prevent="openCreateUnder(folder.path)"
              >
                <IconGlyph name="folder-plus" :size="12" />
              </button>
            </div>

            <!-- inline create: registers a new subfolder of the clicked folder -->
            <div v-if="creatingUnder === folder.path" class="mx-1 mb-1 flex items-center gap-1 rounded-field border border-primary/40 bg-primary/5 px-1.5 py-1" :style="{ marginLeft: depthIndent(folder.depth) }">
              <IconGlyph name="folder-plus" :size="13" class="text-primary" />
              <input
                ref="newFolderInput"
                v-model="creatingUnderName"
                type="text"
                class="input input-ghost input-xs h-6 min-h-6 w-full px-1 text-[12.5px]"
                :placeholder="`Name — under ${folder.name}`"
                aria-label="New folder name"
                @keydown.enter.prevent="submitCreate"
                @keydown.escape.prevent="cancelCreate"
              />
              <button
                type="button"
                class="btn btn-primary btn-xs btn-circle"
                :disabled="!creatingUnderName.trim() || mail.writeBusy"
                aria-label="Create folder"
                @click.prevent="submitCreate"
              >
                <IconGlyph name="check" :size="12" />
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-xs btn-circle"
                aria-label="Cancel"
                @click.prevent="cancelCreate"
              >
                <IconGlyph name="close" :size="12" />
              </button>
            </div>
          </template>
        </div>
      </div>

      <p class="agate border-t border-base-300 px-2 pb-0.5 pt-1 text-base-content/65">
        Trash, junk and drafts are never move targets — deleting is its own control, not a move.
      </p>
    </div>
  </details>
</template>
