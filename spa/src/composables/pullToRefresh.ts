/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Pure pull-to-refresh gesture classifier and rubber-band math for the
 * mobile message list. Mirrors composables/swipe.ts: no DOM access, 100%
 * deterministic, abandons immediately on upward scrolls or horizontal
 * swipes so vertical scrolling and row/drawer gestures never collide.
 */

export interface PullToRefreshState {
  /** Downward vertical pull has engaged past the deadzone. */
  engaged: boolean;
  /** Upward or horizontal gesture — dead until touch release. */
  abandoned: boolean;
  /** Damped visual pull distance in px, clamped to [0, PTR_MAX_PULL_PX]. */
  pullPx: number;
  /** True once pullPx meets or exceeds PTR_THRESHOLD_PX. */
  armed: boolean;
}

/** Vertical movement (px) required before pull-to-refresh engages. */
export const PTR_ENGAGE_PX = 10;
/** Damped visual pull distance (px) required to commit a refresh on release. */
export const PTR_THRESHOLD_PX = 62;
/** Asymptotic visual ceiling (px) of the rubber-band pull curve. */
export const PTR_MAX_PULL_PX = 92;
/** Resistance scale factor (px) governing the exponential rubber-band curve. */
export const PTR_RESISTANCE_PX = 115;
/** |dy| must beat 1.2×|dx| or horizontal swipe / drawer gestures win. */
export const PTR_DOMINANCE = 1.2;

export const INITIAL_PULL: PullToRefreshState = {
  engaged: false,
  abandoned: false,
  pullPx: 0,
  armed: false,
};

/** Exponential rubber-band damping: smooth initial follow that resists
 *  increasingly as finger travel grows, approaching PTR_MAX_PULL_PX. */
export function dampedPull(dy: number): number {
  if (!Number.isFinite(dy) || dy <= 0) return 0;
  return PTR_MAX_PULL_PX * (1 - Math.exp(-dy / PTR_RESISTANCE_PX));
}

/** Normalized [0, 1] progress toward the commit threshold (drives arc + spin). */
export function pullProgress(pullPx: number): number {
  if (!Number.isFinite(pullPx) || pullPx <= 0) return 0;
  return Math.min(1, pullPx / PTR_THRESHOLD_PX);
}

/** Advance the pull-to-refresh state machine for a touchmove delta. */
export function pullMove(
  state: PullToRefreshState,
  dx: number,
  dy: number,
): PullToRefreshState {
  if (state.abandoned) return state;
  if (state.engaged) {
    const pullPx = dampedPull(Math.max(0, dy - PTR_ENGAGE_PX));
    return {
      engaged: true,
      abandoned: false,
      pullPx,
      armed: pullPx >= PTR_THRESHOLD_PX,
    };
  }
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < PTR_ENGAGE_PX && absY < PTR_ENGAGE_PX) return state;
  if (dy > 0 && absY > PTR_DOMINANCE * absX) {
    const pullPx = dampedPull(dy - PTR_ENGAGE_PX);
    return {
      engaged: true,
      abandoned: false,
      pullPx,
      armed: pullPx >= PTR_THRESHOLD_PX,
    };
  }
  return { engaged: false, abandoned: true, pullPx: 0, armed: false };
}

/** True when releasing the touch should trigger a refresh. */
export function pullShouldCommit(state: PullToRefreshState): boolean {
  return state.engaged && state.armed;
}
