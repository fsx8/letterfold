/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 2.20: the swipe classifier — ONE owner of the row gesture (the
 * vertical scroll wins, the long-press owns the sub-8px hold, the swipe
 * owns horizontal travel). Pure + testable: the component feeds it move
 * points and renders from the returned state; nothing here touches the
 * DOM or the virtualizer.
 */

export interface SwipeTrackerState {
  /** Horizontal gesture accepted — the row may translate. */
  engaged: boolean;
  /** A vertical or undecided-after-dominance gesture — dead until release. */
  abandoned: boolean;
  /** Signed horizontal travel in px (positive = right). */
  dx: number;
}

/** Movement under this threshold belongs to the long-press timer. */
export const SWIPE_ENGAGE_PX = 8;
/** Release past this distance commits the swipe's action. */
export const SWIPE_COMMIT_PX = 96;
/** |dx| must beat 1.2×|dy| or the vertical scroll wins. */
export const SWIPE_DOMINANCE = 1.2;
/** The visual travel clamp — the row content never slides further. */
export const SWIPE_TRAVEL_PX = 48;
/** Stationary hold duration before a mobile long-press opens the action sheet. */
export const LONG_PRESS_MS = 550;
/** After the message list scrolls, a touch landing within this window is
 *  braking a momentum fling rather than starting an intentional long-press. */
export const SCROLL_BRAKE_MS = 250;

export const INITIAL_SWIPE: SwipeTrackerState = {
  engaged: false,
  abandoned: false,
  dx: 0,
};

export function swipeMove(
  state: SwipeTrackerState,
  dx: number,
  dy: number,
): SwipeTrackerState {
  if (state.abandoned) return state;
  if (state.engaged) return { ...state, dx };
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < SWIPE_ENGAGE_PX && absY < SWIPE_ENGAGE_PX) return state; // long-press territory
  // Engage only when horizontal travel dominates.
  return absX > SWIPE_DOMINANCE * absY
    ? { ...state, engaged: true, dx }
    : { ...state, abandoned: true };
}

/** Any touch movement reaching the engage threshold (in any direction —
 *  vertical scroll, diagonal drift, or horizontal swipe) cancels a pending
 *  long-press immediately. */
export function shouldCancelLongPress(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= SWIPE_ENGAGE_PX;
}

/** Only arm a long-press timer when the list has settled (not immediately
 *  after a scroll event, where the user is braking a momentum scroll). */
export function canArmLongPress(nowMs: number, lastScrollMs: number): boolean {
  return lastScrollMs <= 0 || nowMs - lastScrollMs >= SCROLL_BRAKE_MS;
}

export function swipeShouldCommit(dx: number): boolean {
  return Math.abs(dx) >= SWIPE_COMMIT_PX;
}

/** The clamped translateX the row content renders with. */
export function swipeTravel(dx: number): number {
  return Math.max(-SWIPE_TRAVEL_PX, Math.min(SWIPE_TRAVEL_PX, dx));
}

/* ---- Lightweight register-scroll bus for touch gesture cancellation ----
 * The message-list scroller notifies active row touch gestures the instant
 * scrollTop changes (even by 1px) so a pending long-press cancels immediately
 * and braking a momentum scroll never arms a stray context sheet. */

let lastScrollTimestamp = 0;
const scrollCancelListeners = new Set<() => void>();

export function noteRegisterScroll(nowMs = Date.now()): void {
  lastScrollTimestamp = nowMs;
  for (const listener of [...scrollCancelListeners]) {
    listener();
  }
}

export function lastRegisterScrollAt(): number {
  return lastScrollTimestamp;
}

export function onRegisterScroll(listener: () => void): () => void {
  scrollCancelListeners.add(listener);
  return () => {
    scrollCancelListeners.delete(listener);
  };
}

export function resetRegisterScrollForTest(): void {
  lastScrollTimestamp = 0;
  scrollCancelListeners.clear();
}
