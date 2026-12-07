<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import IconGlyph from "./IconGlyph.vue";
import { vDismiss } from "../composables/dismiss";

/**
 * WP 2.13: the search operator cheat-sheet — a quiet popover hung off the
 * trailing help button INSIDE the search pill (desktop only since the
 * 2026-12-10 overhaul: the phone header carries no "?" — the placeholder
 * and the list head's body-search chip carry that surface there). No
 * store, static copy: the five
 * operators, AND-match, quoted phrases, and the agate pointer at the
 * Search-scope setting. Dismissal (review fix + finding 1: a <details>
 * that never dismissed survived view changes and sat over Settings' theme
 * picker) is the shared v-dismiss contract: Escape closes and hands focus
 * back to the trigger, an outside pointerdown closes, and a view or scope
 * change closes.
 */

const operators: Array<{ syntax: string; text: string }> = [
  { syntax: "from:", text: "Sent by a sender — from:mareike or from:\"Full Name\"" },
  { syntax: "to:", text: "Addressed to — to:vorstand@feldverein.org" },
  { syntax: "cc:", text: "On the carbon copy — cc:ada@example.de" },
  { syntax: "subject:", text: "In the subject line — subject:Rechnung" },
  { syntax: "participant:@domain", text: "Anyone on the message from one domain" },
];
</script>

<template>
  <details
    v-dismiss
    class="dropdown dropdown-end flex-none"
  >
    <summary
      ref="trigger"
      class="btn btn-ghost btn-xs btn-circle m-0.5"
      title="Search operators"
      aria-label="Search operators"
      data-testid="operator-help-trigger"
    >
      <IconGlyph name="help" :size="14" />
    </summary>

    <div
      class="dropdown-content z-30 mt-1 w-[min(26rem,calc(100vw-1.5rem))] rounded-field border border-base-300 bg-base-100 p-3 shadow-[0_8px_28px_var(--sheet-shadow)]"
      role="dialog"
      aria-label="Search operators"
      data-testid="operator-help"
    >
      <p class="agate mb-2 font-semibold uppercase tracking-[0.08em]">Search operators</p>
      <dl class="space-y-1.5">
        <div v-for="op in operators" :key="op.syntax" class="flex items-baseline gap-2">
          <!-- the column fits the LONGEST term (participant:@domain) so no
               syntax ever wraps mid-token (review fix: the fixed 15ch) -->
          <dt class="w-[19ch] flex-none whitespace-nowrap font-mono text-[12px] font-semibold text-primary">{{ op.syntax }}</dt>
          <dd class="min-w-0 flex-1 whitespace-normal break-words text-[12px] leading-snug text-base-content/75">{{ op.text }}</dd>
        </div>
        <div class="flex items-baseline gap-2">
          <dt class="w-[19ch] flex-none whitespace-nowrap font-mono text-[12px] font-semibold text-primary">words</dt>
          <dd class="min-w-0 flex-1 whitespace-normal break-words text-[12px] leading-snug text-base-content/75">Free text — every word must match (AND).</dd>
        </div>
        <div class="flex items-baseline gap-2">
          <dt class="w-[19ch] flex-none whitespace-nowrap font-mono text-[12px] font-semibold text-primary">"quoted"</dt>
          <dd class="min-w-0 flex-1 whitespace-normal break-words text-[12px] leading-snug text-base-content/75">Exact phrase — "Logo refresh".</dd>
        </div>
      </dl>
      <p class="agate mt-2 border-t border-base-300 pt-1.5">
        <IconGlyph name="folder" :size="11" class="mr-1 inline align-[-1px]" />
        Typed queries run under the Search scope — Settings → Search.
      </p>
    </div>
  </details>
</template>
