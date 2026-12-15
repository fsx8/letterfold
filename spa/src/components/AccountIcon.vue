<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The account's mark. Resolution order: the per-account override
 * (Settings → Accounts), else auto-detect from the address domain,
 * else — for custom domains — the initial letter on the account's hue
 * chip; an address-less account (Local Folders) renders the folder
 * glyph. The glyph is a drawn, bundled SVG: the app makes zero
 * external requests, so no favicon is ever fetched.
 */
import { computed } from "vue";
import IconGlyph, { type IconName } from "./IconGlyph.vue";
import { PROVIDER_GLYPH, detectProvider, type ProviderId } from "../composables/providerIcon";
import { useSettingsStore } from "../stores/settings";
import type { Account } from "../api/types";

const props = withDefaults(
  defineProps<{
    account: Account;
    /** Edge length in px (the glyph box; letter chips match it). */
    size?: number;
  }>(),
  { size: 16 },
);

const settings = useSettingsStore();

/** "letter" = the initial-on-chip avatar; a ProviderId = the drawn glyph. */
const resolved = computed<ProviderId | "letter">(() => {
  const override = settings.accountOverride(props.account.id)?.icon;
  if (override === "letter") return "letter";
  if (override) return override;
  const email = props.account.email;
  const detected = detectProvider(email);
  if (detected) return detected;
  // No address at all (Local Folders) → the folder glyph; a custom
  // domain stays on the letter chip.
  return email ? "letter" : "local";
});

const glyph = computed<IconName | null>(
  () => (resolved.value === "letter" ? null : PROVIDER_GLYPH[resolved.value]),
);

/** The chip color — the manual hue pin when present, the auto index else. */
const hue = computed(() => settings.accountHue(props.account));

/** First character of the effective display name, uppercased. */
const letter = computed(() => {
  const label = settings.accountLabel(props.account).trim();
  return ([...label][0] ?? "·").toUpperCase();
});
</script>

<template>
  <span
    v-if="glyph === null"
    class="account-letter flex-none"
    :style="{
      width: `${size}px`,
      height: `${size}px`,
      fontSize: `${Math.max(8, Math.round(size * 0.56))}px`,
      background: `color-mix(in oklab, var(--acct-${hue}) 18%, var(--color-base-100))`,
      color: `var(--acct-${hue})`,
    }"
    aria-hidden="true"
    >{{ letter }}</span
  >
  <IconGlyph v-else :name="glyph" :size="size" class="text-base-content/70" aria-hidden="true" />
</template>

<style scoped>
/* The letter avatar: the account chip scaled up enough to carry one
   initial — same recipe as the reader's sender circle (tinted ground,
   full-strength hue ink), square corners per the register's radii. */
.account-letter {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
</style>
