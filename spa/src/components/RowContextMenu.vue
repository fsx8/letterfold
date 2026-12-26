<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, nextTick, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { parseAddress, senderName } from "../composables/format";
import { createFocusTrap } from "../composables/focusTrap";
import { moveTargets } from "../composables/moveTargets";
import type { Folder } from "../api/types";
import { useAccountsStore } from "../stores/accounts";
import { useMailStore } from "../stores/mail";
import { useToastStore } from "../stores/toast";

/**
 * WP 2.5: the row context menu — right-click (desktop, at the pointer) or
 * long-press (phone, a bottom sheet). Read/flag/move/select are the
 * mutating items and follow the organize gates; delete rides the SAME
 * capability gates as every other Tier 1 delete affordance (canDelete —
 * updateMessage { trash }), never hard-coded absent. Copy address and
 * search sender stay available in read-only mode. Escape / backdrop
 * closes and hands focus back to the row.
 */

export interface ContextTarget {
  summary: {
    id: string;
    folderPath: string;
    author: string;
    subject?: string;
    read: boolean;
    flagged: boolean;
  };
  x: number;
  y: number;
  phone: boolean;
}

const props = defineProps<{ target: ContextTarget | null }>();
const emit = defineEmits<{ close: [] }>();

const mail = useMailStore();
const accounts = useAccountsStore();
const toast = useToastStore();

const trap = createFocusTrap();
const menuRef = ref<HTMLElement | null>(null);
/** The Move… panel swaps the menu content for a compact folder list. */
const moveOpen = ref(false);
/** Guard against the trailing synthetic click fired when lifting a finger
 *  after a touch long-press opens the bottom sheet. */
let ignoreBackdropUntil = 0;

const summary = computed(() => props.target?.summary ?? null);
const senderEmail = computed(() => parseAddress(summary.value?.author ?? "").email);
const senderLabel = computed(() => (summary.value ? senderName(summary.value.author) : ""));
const selectAllowed = computed(() => mail.actionsVisible && !accounts.scopeIsDiscarded);
const isPhoneSheet = computed(() => !!props.target?.phone);
const itemClass = computed(() =>
  isPhoneSheet.value
    ? "flex min-h-[44px] w-full items-center gap-3 rounded-[var(--radius-button)] px-3 py-2.5 text-left text-[14px] active:bg-base-200"
    : "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60",
);
const iconSize = computed(() => (isPhoneSheet.value ? 16 : 13));

/** Desktop: clamp the pointer menu inside the viewport. */
const menuStyle = computed(() => {
  if (!props.target || props.target.phone) return {};
  const width = 232;
  const estimate = 320;
  const x = Math.min(props.target.x, window.innerWidth - width - 8);
  const y = Math.min(props.target.y, window.innerHeight - estimate - 8);
  return { left: `${Math.max(8, x)}px`, top: `${Math.max(8, y)}px` };
});

watch(
  () => props.target,
  async (target) => {
    moveOpen.value = false;
    if (!target) {
      trap.release();
      return;
    }
    if (target.phone) ignoreBackdropUntil = Date.now() + 450;
    await nextTick();
    if (menuRef.value) {
      // On touch bottom sheets, focus the sheet container so Android/iOS does
      // not paint a keyboard focus outline around the first action row; on
      // desktop right-click/keyboard menus, focus the first menuitem directly.
      const first = target.phone
        ? menuRef.value
        : menuRef.value.querySelector<HTMLElement>("[role='menuitem']");
      trap.engage(menuRef.value, first);
    }
  },
);

function onBackdropClick() {
  if (Date.now() < ignoreBackdropUntil) return;
  emit("close");
}

function run(action: () => void) {
  action();
  emit("close");
}

function actRead() {
  const s = summary.value!;
  void mail.setRead([{ id: s.id, folderPath: s.folderPath }], !s.read);
}
function actFlag() {
  const s = summary.value!;
  void mail.setFlagged([{ id: s.id, folderPath: s.folderPath }], !s.flagged);
}
function actDelete() {
  const s = summary.value!;
  void mail.deleteItems([{ id: s.id, folderPath: s.folderPath }]);
}
function actSelect() {
  const s = summary.value!;
  if (!mail.selectMode) mail.toggleSelectMode();
  mail.toggleChecked(s.id);
}
function actCopy() {
  const email = senderEmail.value;
  if (!email) {
    toast.err("This message carries no sender address to copy.");
    return;
  }
  void navigator.clipboard?.writeText(email);
  toast.ok("Sender address copied");
}
function actSearchSender() {
  const email = senderEmail.value;
  if (!email) return;
  mail.setSearchText(`from:"${email}"`);
}
function pickMove(folder: Folder) {
  const s = summary.value!;
  if (s.folderPath === folder.path) return; // same gate as the Move picker
  void mail.moveTo([{ id: s.id, folderPath: s.folderPath }], folder);
}

/** Keyboard: Arrow/Enter walk the items, Escape closes (focus restored by
 *  the trap). */
function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === "Tab") {
    trap.cycle(event);
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    emit("close");
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const menu = menuRef.value;
  if (!menu) return;
  const items = [...menu.querySelectorAll<HTMLElement>("[role='menuitem']:not([disabled])")];
  if (items.length === 0) return;
  event.preventDefault();
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next =
    event.key === "ArrowDown"
      ? items[(index + 1) % items.length] ?? items[0]!
      : items[(index - 1 + items.length) % items.length]!;
  next.focus();
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="target"
      class="fixed inset-0 z-50 print:hidden"
      :class="isPhoneSheet ? 'bg-[rgba(8,14,22,0.45)]' : ''"
      @click.self="onBackdropClick"
      @contextmenu.prevent="emit('close')"
    >
      <!-- desktop: menu at the pointer · phone: full-width bottom action sheet -->
      <div
        ref="menuRef"
        tabindex="-1"
        class="focus:outline-none"
        :class="
          isPhoneSheet
            ? 'flip-step fixed inset-x-0 bottom-0 max-h-[82dvh] w-full overflow-y-auto overscroll-contain rounded-t-[var(--panel-radius)] border-t border-base-300 bg-base-100 px-2 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-8px_32px_var(--sheet-shadow)]'
            : 'absolute w-[232px] rounded-field border border-base-300 bg-base-100 p-1 shadow-[0_8px_28px_var(--sheet-shadow)]'
        "
        :style="isPhoneSheet ? {} : menuStyle"
        role="menu"
        aria-label="Row actions"
        data-testid="row-context-menu"
        @keydown="onMenuKeydown"
      >
        <!-- phone sheet grab handle + message identity header -->
        <template v-if="isPhoneSheet && summary">
          <div class="mx-auto mb-2 h-1 w-9 rounded-full bg-base-300" aria-hidden="true" />
          <div class="mb-1.5 border-b border-base-300 px-3 pb-2.5">
            <p class="truncate text-[13px] font-semibold text-base-content">{{ senderLabel }}</p>
            <p v-if="summary.subject" class="truncate text-[12.5px] text-base-content/65">
              {{ summary.subject }}
            </p>
          </div>
        </template>

        <!-- the compact move list (Move… swap) -->
        <template v-if="moveOpen">
          <button
            type="button"
            :class="[itemClass, 'text-base-content/70']"
            role="menuitem"
            @click="moveOpen = false"
          >
            <IconGlyph name="arrow-left" :size="iconSize" />
            Back to actions
          </button>
          <div class="my-1 border-t border-base-300" role="presentation" />
          <div
            class="overflow-y-auto overscroll-contain"
            :class="isPhoneSheet ? 'max-h-[50dvh]' : 'max-h-[280px]'"
          >
            <template v-for="group in moveTargets()" :key="group.accountId">
              <p class="agate px-3 pb-0.5 pt-1.5 font-semibold uppercase tracking-[0.08em] text-base-content/65">{{ group.label }}</p>
              <button
                v-for="folder in group.folders"
                :key="folder.path"
                type="button"
                :class="[itemClass, folder.path === summary?.folderPath ? 'text-base-content/40' : '']"
                :disabled="folder.path === summary?.folderPath"
                role="menuitem"
                @click="run(() => pickMove(folder))"
              >
                <IconGlyph name="folder" :size="iconSize" class="text-base-content/55" />
                <span class="min-w-0 flex-1 truncate">{{ folder.name }}</span>
              </button>
            </template>
          </div>
        </template>

        <!-- the action list -->
        <template v-else>
          <button
            v-if="mail.actionsVisible"
            type="button"
            :class="itemClass"
            role="menuitem"
            data-testid="ctx-read"
            @click="run(actRead)"
          >
            <IconGlyph :name="summary?.read ? 'mail' : 'mail-open'" :size="iconSize" class="text-base-content/55" />
            {{ summary?.read ? "Mark unread" : "Mark read" }}
          </button>
          <button
            v-if="mail.actionsVisible"
            type="button"
            :class="[itemClass, summary?.flagged ? 'text-warning' : '']"
            role="menuitem"
            data-testid="ctx-flag"
            @click="run(actFlag)"
          >
            <IconGlyph name="flag" :size="iconSize" />
            {{ summary?.flagged ? "Remove flag" : "Flag" }}
          </button>
          <button
            v-if="mail.actionsVisible"
            type="button"
            :class="itemClass"
            role="menuitem"
            data-testid="ctx-move"
            @click="moveOpen = true"
          >
            <IconGlyph name="folder-in" :size="iconSize" class="text-base-content/55" />
            Move…
          </button>
          <button
            v-if="selectAllowed"
            type="button"
            :class="itemClass"
            role="menuitem"
            data-testid="ctx-select"
            @click="run(actSelect)"
          >
            <IconGlyph name="check" :size="iconSize" class="text-base-content/55" />
            {{ mail.checkedIds.includes(summary?.id ?? "") ? "Uncheck row" : "Select row" }}
          </button>
          <!-- WP 2.8: the honest scope — this page; escalation stays the
               "Load more … of N" affordance -->
          <button
            v-if="selectAllowed && senderEmail"
            type="button"
            :class="itemClass"
            role="menuitem"
            data-testid="ctx-select-sender"
            @click="run(() => mail.checkAllFrom(senderEmail))"
          >
            <IconGlyph name="check" :size="iconSize" class="text-base-content/55" />
            Select all from this sender (on this page)
          </button>
          <!-- WP 7.2 discipline: delete reads the capability probe like
               every other write affordance — never hard-coded absent. -->
          <button
            v-if="mail.canDelete && !accounts.scopeIsDiscarded"
            type="button"
            :class="[itemClass, 'text-base-content/70 hover:text-error']"
            role="menuitem"
            data-testid="ctx-delete"
            @click="run(actDelete)"
          >
            <IconGlyph name="trash" :size="iconSize" />
            Delete — moves to Trash
          </button>
          <div
            v-if="mail.actionsVisible || selectAllowed"
            class="my-1 border-t border-base-300"
            role="presentation"
          />
          <button
            type="button"
            :class="itemClass"
            role="menuitem"
            data-testid="ctx-copy"
            @click="run(actCopy)"
          >
            <IconGlyph name="people" :size="iconSize" class="text-base-content/55" />
            Copy sender address
          </button>
          <button
            type="button"
            :class="itemClass"
            role="menuitem"
            data-testid="ctx-search-sender"
            @click="run(actSearchSender)"
          >
            <IconGlyph name="search" :size="iconSize" class="text-base-content/55" />
            Search from this sender
          </button>
        </template>
      </div>
    </div>
  </Teleport>
</template>
