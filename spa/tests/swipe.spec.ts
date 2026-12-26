/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DRAWER_CLOSE_COMMIT_PX,
  DRAWER_EDGE_MIN_PX,
  DRAWER_OPEN_COMMIT_PX,
  DRAWER_WIDTH_PX,
  INITIAL_SWIPE,
  LONG_PRESS_MS,
  ROW_SWIPE_EDGE_RATIO,
  SCROLL_BRAKE_MS,
  SWIPE_COMMIT_PX,
  SWIPE_ENGAGE_PX,
  SWIPE_TRAVEL_PX,
  canArmLongPress,
  drawerEdgeZonePx,
  drawerSwipeMove,
  drawerSwipeShouldCommit,
  initialDrawerSwipe,
  isInDrawerEdgeZone,
  isInRowSwipeZone,
  lastRegisterScrollAt,
  noteRegisterScroll,
  onRegisterScroll,
  resetRegisterScrollForTest,
  shouldCancelLongPress,
  swipeMove,
  swipeShouldCommit,
  swipeTravel,
} from "../src/composables/swipe";

/** WP 2.20: the pure gesture classifier — vertical wins, the sub-8px hold
 *  belongs to the long-press, horizontal dominance engages, thresholds
 *  decide commit, and the visual travel clamps. */

afterEach(() => {
  resetRegisterScrollForTest();
});

describe("swipe classifier (WP 2.20)", () => {
  it("stays undecided under the 8px engage threshold (long-press territory)", () => {
    expect(swipeMove(INITIAL_SWIPE, 4, 4)).toEqual(INITIAL_SWIPE);
    expect(swipeMove(INITIAL_SWIPE, 7, 0)).toEqual(INITIAL_SWIPE);
  });

  it("engages only when horizontal travel dominates 1.2×", () => {
    const engaged = swipeMove(INITIAL_SWIPE, 20, 4); // 20 > 1.2*4
    expect(engaged.engaged).toBe(true);
    expect(engaged.dx).toBe(20);
    const vertical = swipeMove(INITIAL_SWIPE, 6, 30);
    expect(vertical.engaged).toBe(false);
    expect(vertical.abandoned).toBe(true);
    // Dominance tie goes to the scroll: 10 vs 10 fails 1.2×.
    expect(swipeMove(INITIAL_SWIPE, 10, 10).engaged).toBe(false);
  });

  it("an abandoned gesture stays dead; an engaged one keeps tracking", () => {
    const abandoned = swipeMove(INITIAL_SWIPE, 2, 30);
    expect(swipeMove(abandoned, 200, 0)).toBe(abandoned); // same state out
    const engaged = swipeMove(INITIAL_SWIPE, 20, 4);
    expect(swipeMove(engaged, 60, 30).dx).toBe(60); // keeps tracking horizontally
  });

  it("commits past 96px in either direction", () => {
    expect(swipeShouldCommit(96)).toBe(true);
    expect(swipeShouldCommit(-120)).toBe(true);
    expect(swipeShouldCommit(95)).toBe(false);
    expect(swipeShouldCommit(0)).toBe(false);
    expect(SWIPE_COMMIT_PX).toBe(96);
    expect(SWIPE_ENGAGE_PX).toBe(8);
  });

  it("clamps the visual travel to ±SWIPE_TRAVEL_PX", () => {
    expect(SWIPE_TRAVEL_PX).toBeGreaterThanOrEqual(SWIPE_COMMIT_PX);
    expect(swipeTravel(30)).toBe(30);
    expect(swipeTravel(-30)).toBe(-30);
    expect(swipeTravel(500)).toBe(SWIPE_TRAVEL_PX);
    expect(swipeTravel(-500)).toBe(-SWIPE_TRAVEL_PX);
  });

  it("restricts row swipe start to the center 75% of the viewport width", () => {
    expect(ROW_SWIPE_EDGE_RATIO).toBe(0.125);
    // 400px viewport → center 75% is [50, 350]
    expect(isInRowSwipeZone(0, 400)).toBe(false);
    expect(isInRowSwipeZone(49.9, 400)).toBe(false);
    expect(isInRowSwipeZone(50, 400)).toBe(true);
    expect(isInRowSwipeZone(200, 400)).toBe(true);
    expect(isInRowSwipeZone(350, 400)).toBe(true);
    expect(isInRowSwipeZone(350.1, 400)).toBe(false);
    expect(isInRowSwipeZone(399, 400)).toBe(false);
    // 390px phone → edge is 48.75px (left edge at 20px rejected, right edge at 365px rejected)
    expect(isInRowSwipeZone(20, 390)).toBe(false);
    expect(isInRowSwipeZone(195, 390)).toBe(true);
    expect(isInRowSwipeZone(365, 390)).toBe(false);
  });

  it("reserves the left viewport edge for the sidebar drawer swipe", () => {
    expect(drawerEdgeZonePx(390)).toBeCloseTo(48.75, 2);
    expect(drawerEdgeZonePx(200)).toBe(DRAWER_EDGE_MIN_PX);
    expect(isInDrawerEdgeZone(0, 390)).toBe(true);
    expect(isInDrawerEdgeZone(24, 390)).toBe(true);
    expect(isInDrawerEdgeZone(48, 390)).toBe(true);
    expect(isInDrawerEdgeZone(60, 390)).toBe(false);
    expect(isInDrawerEdgeZone(-1, 390)).toBe(false);
  });

  it("tracks drawer swipe-open (right) and swipe-close (left) without fighting vertical scroll", () => {
    const open0 = initialDrawerSwipe("open");
    // Leftward drag when closed is immediately abandoned
    expect(drawerSwipeMove(open0, -20, 0).abandoned).toBe(true);
    // Vertical drag is abandoned
    expect(drawerSwipeMove(open0, 4, 24).abandoned).toBe(true);
    // Rightward drag engages and clamps to DRAWER_WIDTH_PX
    const open1 = drawerSwipeMove(open0, 20, 2);
    expect(open1.engaged).toBe(true);
    expect(drawerSwipeShouldCommit(open1)).toBe(false);
    const open2 = drawerSwipeMove(open1, DRAWER_OPEN_COMMIT_PX, 10);
    expect(drawerSwipeShouldCommit(open2)).toBe(true);
    expect(drawerSwipeMove(open1, 500, 0).dx).toBe(DRAWER_WIDTH_PX);

    const close0 = initialDrawerSwipe("close");
    // Rightward drag when open is abandoned
    expect(drawerSwipeMove(close0, 20, 0).abandoned).toBe(true);
    // Leftward drag engages and commits past DRAWER_CLOSE_COMMIT_PX
    const close1 = drawerSwipeMove(close0, -20, 2);
    expect(close1.engaged).toBe(true);
    expect(drawerSwipeShouldCommit(close1)).toBe(false);
    const close2 = drawerSwipeMove(close1, -DRAWER_CLOSE_COMMIT_PX, 5);
    expect(drawerSwipeShouldCommit(close2)).toBe(true);
    expect(drawerSwipeMove(close1, -500, 0).dx).toBe(-DRAWER_WIDTH_PX);
  });

  it("cancels long-press on movement ≥8px in any direction (vertical, horizontal, diagonal)", () => {
    expect(shouldCancelLongPress(0, 0)).toBe(false);
    expect(shouldCancelLongPress(4, 4)).toBe(false); // hypot ≈ 5.66 < 8
    expect(shouldCancelLongPress(0, 8)).toBe(true); // vertical scroll
    expect(shouldCancelLongPress(0, -12)).toBe(true); // upward scroll
    expect(shouldCancelLongPress(8, 0)).toBe(true); // horizontal swipe
    expect(shouldCancelLongPress(6, 6)).toBe(true); // diagonal hypot ≈ 8.49 ≥ 8
  });

  it("refuses to arm long-press immediately after a scroll (momentum brake)", () => {
    expect(LONG_PRESS_MS).toBe(550);
    expect(canArmLongPress(1000, 0)).toBe(true);
    expect(canArmLongPress(1000, 900)).toBe(false);
    expect(canArmLongPress(1000, 1000 - SCROLL_BRAKE_MS + 1)).toBe(false);
    expect(canArmLongPress(1000, 1000 - SCROLL_BRAKE_MS)).toBe(true);
  });

  it("notifies active scroll listeners and tracks the latest scroll timestamp", () => {
    const cancel = vi.fn();
    const off = onRegisterScroll(cancel);
    noteRegisterScroll(4200);
    expect(lastRegisterScrollAt()).toBe(4200);
    expect(cancel).toHaveBeenCalledTimes(1);
    off();
    noteRegisterScroll(4500);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
