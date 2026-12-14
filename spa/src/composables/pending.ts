/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { onBeforeUnmount, ref, watch, type Ref } from "vue";

/**
 * The pending vocabulary's one decision (DESIGN.md, "Honesty over polish"):
 * a loading state renders only once its wait has lasted PENDING_DELAY_MS —
 * fast answers never flicker a skeleton, slow answers earn one. The pure
 * decision (`pendingRevealed`) is exported for the tests; `useDelayedFlag`
 * is the reactive wrapper the components bind. The visual pieces live in
 * style.css (`.skeleton`, `.pending-line`); the skeletons mirror each
 * surface's real row rhythm, and `prefers-reduced-motion` collapses every
 * pulse to a static block (the global reduced-motion rule already does).
 */

/** How long a fetch must run before any pending state may appear. */
export const PENDING_DELAY_MS = 300;

/** The delayed-render rule, pure: has the wait earned a pending state? */
export function pendingRevealed(
  elapsedMs: number,
  delayMs: number = PENDING_DELAY_MS,
): boolean {
  return elapsedMs >= delayMs;
}

/**
 * A source flag's delayed mirror: true only when `source` has stayed true
 * for `delayMs`, false again the moment it drops. Every new pending
 * episode re-arms the timer, so a flapping flag never reveals. The pending
 * timer dies with the component.
 */
export function useDelayedFlag(
  source: Ref<boolean> | (() => boolean),
  delayMs: number = PENDING_DELAY_MS,
): Ref<boolean> {
  const revealed = ref(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const read = (): boolean =>
    typeof source === "function" ? source() : source.value;
  watch(
    read,
    (active) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (active) {
        timer = setTimeout(() => {
          timer = null;
          revealed.value = true;
        }, delayMs);
      } else {
        revealed.value = false;
      }
    },
    { immediate: true },
  );
  onBeforeUnmount(() => {
    if (timer) clearTimeout(timer);
  });
  return revealed;
}
