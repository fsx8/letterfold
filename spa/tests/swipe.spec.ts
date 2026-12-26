/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INITIAL_SWIPE,
  LONG_PRESS_MS,
  SCROLL_BRAKE_MS,
  SWIPE_COMMIT_PX,
  SWIPE_ENGAGE_PX,
  SWIPE_TRAVEL_PX,
  canArmLongPress,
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

  it("clamps the visual travel to ±48px", () => {
    expect(swipeTravel(30)).toBe(30);
    expect(swipeTravel(-30)).toBe(-30);
    expect(swipeTravel(500)).toBe(SWIPE_TRAVEL_PX);
    expect(swipeTravel(-500)).toBe(-SWIPE_TRAVEL_PX);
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
