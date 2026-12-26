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
/** The visual travel clamp — slides cleanly past the 96px commit threshold so
 *  the opaque foreground row uncovers the full action icon + label behind it. */
export const SWIPE_TRAVEL_PX = 108;
/** Stationary hold duration before a mobile long-press enters selection mode. */
export const LONG_PRESS_MS = 550;
/** After the message list scrolls, a touch landing within this window is
 *  braking a momentum fling rather than starting an intentional long-press. */
export const SCROLL_BRAKE_MS = 250;

/** Each outer edge margin excluded from row quick-action swipes (12.5% per
 *  side → center 75% of the viewport width). Preserves the left edge for the
 *  sidebar drawer gesture and the right edge for OS back-swipe gestures. */
export const ROW_SWIPE_EDGE_RATIO = 0.125;
/** Minimum left-edge capture width (px) for the sidebar drawer swipe-open. */
export const DRAWER_EDGE_MIN_PX = 32;
/** Width of the mobile/tablet rail drawer (w-72 = 18rem = 288px). */
export const DRAWER_WIDTH_PX = 288;
/** Horizontal drag distance (px) required to commit opening the rail drawer. */
export const DRAWER_OPEN_COMMIT_PX = 64;
/** Horizontal drag distance (px) required to commit closing the rail drawer. */
export const DRAWER_CLOSE_COMMIT_PX = 56;

/** Row quick-action swipes only engage when touchstart lands inside the
 *  center 75% of the viewport width. */
export function isInRowSwipeZone(
  clientX: number,
  viewportWidth: number,
): boolean {
  if (viewportWidth <= 0) return true;
  const edge = viewportWidth * ROW_SWIPE_EDGE_RATIO;
  return clientX >= edge && clientX <= viewportWidth - edge;
}

/** Left-edge capture zone width for opening the sidebar drawer. */
export function drawerEdgeZonePx(viewportWidth: number): number {
  if (viewportWidth <= 0) return DRAWER_EDGE_MIN_PX;
  return Math.max(DRAWER_EDGE_MIN_PX, viewportWidth * ROW_SWIPE_EDGE_RATIO);
}

/** True when touchstart is inside the left viewport edge zone that owns the
 *  sidebar drawer swipe-open gesture. */
export function isInDrawerEdgeZone(
  clientX: number,
  viewportWidth: number,
): boolean {
  if (viewportWidth <= 0) return false;
  return clientX >= 0 && clientX <= drawerEdgeZonePx(viewportWidth);
}

/** State machine for dragging the mobile/tablet sidebar drawer open or closed. */
export interface DrawerSwipeState {
  mode: "open" | "close";
  engaged: boolean;
  abandoned: boolean;
  /** Signed horizontal travel in px (clamped to [0, width] on open, [-width, 0] on close). */
  dx: number;
}

export function initialDrawerSwipe(mode: "open" | "close"): DrawerSwipeState {
  return { mode, engaged: false, abandoned: false, dx: 0 };
}

export function drawerSwipeMove(
  state: DrawerSwipeState,
  dx: number,
  dy: number,
  drawerWidth: number = DRAWER_WIDTH_PX,
): DrawerSwipeState {
  if (state.abandoned) return state;
  const clamp = (value: number) =>
    state.mode === "open"
      ? Math.max(0, Math.min(drawerWidth, value))
      : Math.max(-drawerWidth, Math.min(0, value));
  if (state.engaged) return { ...state, dx: clamp(dx) };
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < SWIPE_ENGAGE_PX && absY < SWIPE_ENGAGE_PX) return state;
  const rightDirection = state.mode === "open" ? dx > 0 : dx < 0;
  return rightDirection && absX > SWIPE_DOMINANCE * absY
    ? { ...state, engaged: true, dx: clamp(dx) }
    : { ...state, abandoned: true };
}

export function drawerSwipeShouldCommit(state: DrawerSwipeState): boolean {
  if (!state.engaged) return false;
  return state.mode === "open"
    ? state.dx >= DRAWER_OPEN_COMMIT_PX
    : Math.abs(state.dx) >= DRAWER_CLOSE_COMMIT_PX;
}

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
