/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OverlayBackStack,
  isOverlayHistoryState,
  stripOverlayMarker,
  type HistoryLike,
} from "../src/composables/backStack";
import {
  normalizeRouteState,
  parseShortcutIntent,
} from "../src/composables/links";
import {
  INITIAL_PULL,
  PTR_ENGAGE_PX,
  PTR_MAX_PULL_PX,
  PTR_THRESHOLD_PX,
  dampedPull,
  pullMove,
  pullProgress,
  pullShouldCommit,
} from "../src/composables/pullToRefresh";
import { useMailStore } from "../src/stores/mail";
import { resetViewRoutingForTest, useUiStore } from "../src/stores/ui";
import { resolveThemeColor, syncThemeColor } from "../src/theming";

function createMockHistory(initialState: unknown = { view: "mail" }) {
  const entries: Array<{ state: unknown; url: string }> = [
    { state: initialState, url: "/" },
  ];
  let index = 0;
  let onPop: ((state: unknown) => void) | null = null;

  const history: HistoryLike & {
    entries: typeof entries;
    currentIndex: () => number;
    setPopListener: (fn: (state: unknown) => void) => void;
    simulateHardwareBack: () => boolean;
  } = {
    entries,
    currentIndex: () => index,
    setPopListener(fn) {
      onPop = fn;
    },
    get state() {
      return entries[index]?.state ?? null;
    },
    pushState(data, _unused, url) {
      entries.splice(index + 1);
      entries.push({
        state: data,
        url: String(url ?? entries[index]?.url ?? "/"),
      });
      index = entries.length - 1;
    },
    replaceState(data, _unused, url) {
      entries[index] = {
        state: data,
        url: String(url ?? entries[index]?.url ?? "/"),
      };
    },
    back() {
      if (index > 0) {
        index -= 1;
        onPop?.(entries[index]!.state);
      }
    },
    simulateHardwareBack() {
      if (index === 0) return false;
      index -= 1;
      onPop?.(entries[index]!.state);
      return true;
    },
  };
  return history;
}

describe("pullToRefresh classifier and rubber-band math", () => {
  it("damps positive pull asymptotically below PTR_MAX_PULL_PX and clamps non-positive values to 0", () => {
    expect(dampedPull(0)).toBe(0);
    expect(dampedPull(-40)).toBe(0);
    expect(dampedPull(Number.NaN)).toBe(0);

    const small = dampedPull(40);
    const medium = dampedPull(140);
    const huge = dampedPull(2_000);
    expect(small).toBeGreaterThan(0);
    expect(medium).toBeGreaterThan(small);
    expect(medium).toBeGreaterThanOrEqual(PTR_THRESHOLD_PX);
    expect(huge).toBeLessThanOrEqual(PTR_MAX_PULL_PX);
    expect(huge).toBeGreaterThan(PTR_MAX_PULL_PX - 1);
  });

  it("normalizes pull progress cleanly to [0, 1]", () => {
    expect(pullProgress(0)).toBe(0);
    expect(pullProgress(-5)).toBe(0);
    expect(pullProgress(PTR_THRESHOLD_PX / 2)).toBeCloseTo(0.5, 4);
    expect(pullProgress(PTR_THRESHOLD_PX)).toBe(1);
    expect(pullProgress(PTR_MAX_PULL_PX)).toBe(1);
  });

  it("stays idle inside the deadzone and engages on dominant downward pulls", () => {
    const inside = pullMove(INITIAL_PULL, 2, PTR_ENGAGE_PX - 1);
    expect(inside.engaged).toBe(false);
    expect(inside.abandoned).toBe(false);

    const engaged = pullMove(INITIAL_PULL, 4, 40);
    expect(engaged.engaged).toBe(true);
    expect(engaged.abandoned).toBe(false);
    expect(engaged.armed).toBe(false);
    expect(pullShouldCommit(engaged)).toBe(false);

    const armed = pullMove(engaged, 4, 180);
    expect(armed.engaged).toBe(true);
    expect(armed.armed).toBe(true);
    expect(pullShouldCommit(armed)).toBe(true);
  });

  it("abandons immediately on upward scrolls or horizontal swipes", () => {
    const upward = pullMove(INITIAL_PULL, 0, -24);
    expect(upward.abandoned).toBe(true);
    expect(upward.engaged).toBe(false);
    // Once abandoned, subsequent downward moves stay inert until touch release.
    expect(pullMove(upward, 0, 200).abandoned).toBe(true);

    const horizontal = pullMove(INITIAL_PULL, 28, 12);
    expect(horizontal.abandoned).toBe(true);
    expect(horizontal.engaged).toBe(false);
  });
});

describe("OverlayBackStack hardware Back coordination", () => {
  it("pushes a same-URL sentinel preserving RouteState and pops cleanly on hardware Back", () => {
    const history = createMockHistory({ view: "mail", folderPath: null });
    const stack = new OverlayBackStack(
      () => history,
      () => "/f/abc12345",
    );

    stack.push("drawer");
    expect(history.entries).toHaveLength(2);
    expect(isOverlayHistoryState(history.state)).toBe(true);
    expect(normalizeRouteState(history.state)).toEqual({
      view: "mail",
      folderPath: null,
    });
    expect(stripOverlayMarker(history.state)).toEqual({
      view: "mail",
      folderPath: null,
    });

    let popResult: ReturnType<typeof stack.handlePopstate> | null = null;
    history.setPopListener((state) => {
      popResult = stack.handlePopstate(state);
    });
    history.simulateHardwareBack();
    expect(popResult).toEqual({ handled: true, closed: "drawer" });
    expect(stack.activeKinds()).toEqual([]);
  });

  it("unwinds sentinel on programmatic dismiss without firing a duplicate close", () => {
    const history = createMockHistory({ view: "mail" });
    const stack = new OverlayBackStack(
      () => history,
      () => "/",
    );
    const results: Array<ReturnType<typeof stack.handlePopstate>> = [];
    history.setPopListener((state) => {
      results.push(stack.handlePopstate(state));
    });

    stack.push("palette");
    expect(history.currentIndex()).toBe(1);

    stack.dismiss("palette");
    expect(history.currentIndex()).toBe(0);
    expect(stack.activeKinds()).toEqual([]);
    expect(results).toEqual([{ handled: true }]);
  });

  it("consumes an active overlay sentinel when navigating to a real route", () => {
    const history = createMockHistory({ view: "mail", folderPath: null });
    const stack = new OverlayBackStack(
      () => history,
      () => "/",
    );

    stack.push("drawer");
    expect(stack.consumeTopForNavigation()).toBe(true);
    history.replaceState(
      { view: "mail", folderPath: "imap://a/INBOX" },
      "",
      "/f/tok",
    );
    expect(history.entries).toHaveLength(2);
    expect(isOverlayHistoryState(history.state)).toBe(false);

    // Subsequent dismiss is a safe no-op (does not rewind the new route).
    stack.dismiss("drawer");
    expect(history.currentIndex()).toBe(1);
  });

  it("pops stacked overlays in LIFO order", () => {
    const history = createMockHistory({ view: "mail" });
    const stack = new OverlayBackStack(
      () => history,
      () => "/",
    );
    const closed: string[] = [];
    history.setPopListener((state) => {
      const res = stack.handlePopstate(state);
      if (res.closed) closed.push(res.closed);
    });

    stack.push("select");
    stack.push("composer");
    history.simulateHardwareBack();
    history.simulateHardwareBack();
    expect(closed).toEqual(["composer", "select"]);
    expect(stack.activeKinds()).toEqual([]);
  });
});

describe("dynamic theme-color sync", () => {
  afterEach(() => {
    document.head
      .querySelectorAll('meta[name="theme-color"]')
      .forEach((el) => el.remove());
    document.documentElement.style.colorScheme = "";
  });

  it("resolves Letterfold identities, scheme fallbacks, and live computed grounds", () => {
    expect(resolveThemeColor("letterfold-light")).toBe("#f4f4f5");
    expect(resolveThemeColor("letterfold-dark")).toBe("#0e0f10");
    expect(resolveThemeColor("dracula")).toBe("#0b1220");
    expect(resolveThemeColor("cupcake")).toBe("#f4f4f5");

    // Ignores transparent values and honors live computed colors.
    expect(resolveThemeColor("letterfold-dark", () => "rgba(0, 0, 0, 0)")).toBe(
      "#0e0f10",
    );
    expect(resolveThemeColor("cupcake", () => "rgb(250, 247, 245)")).toBe(
      "rgb(250, 247, 245)",
    );
  });

  it("updates all theme-color meta tags and root colorScheme", () => {
    const m1 = document.createElement("meta");
    m1.name = "theme-color";
    m1.media = "(prefers-color-scheme: light)";
    m1.content = "#ffffff";
    const m2 = document.createElement("meta");
    m2.name = "theme-color";
    m2.media = "(prefers-color-scheme: dark)";
    m2.content = "#000000";
    document.head.append(m1, m2);

    const applied = syncThemeColor("letterfold-dark", document);
    expect(applied).toBe("#0e0f10");
    expect(m1.getAttribute("content")).toBe("#0e0f10");
    expect(m2.getAttribute("content")).toBe("#0e0f10");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("creates a theme-color meta tag when none is present", () => {
    const applied = syncThemeColor("letterfold-light", document);
    expect(applied).toBe("#f4f4f5");
    const created = document.head.querySelector('meta[name="theme-color"]');
    expect(created?.getAttribute("content")).toBe("#f4f4f5");
    expect(document.documentElement.style.colorScheme).toBe("light");
  });
});

describe("PWA shortcut intent parsing & UI back-stack store integration", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    resetViewRoutingForTest();
    window.history.replaceState({ view: "mail", folderPath: null }, "", "/");
  });

  afterEach(() => {
    resetViewRoutingForTest();
    vi.restoreAllMocks();
  });

  it("parses PWA shortcut query intents cleanly", () => {
    expect(parseShortcutIntent("?action=compose")).toBe("compose");
    expect(parseShortcutIntent("?filter=unread")).toBe("unread");
    expect(parseShortcutIntent("?q=from:ada")).toBeNull();
    expect(parseShortcutIntent("")).toBeNull();
  });

  it("makes initViewRouting idempotent and closes drawer/select overlays on popstate", () => {
    const ui = useUiStore();
    const mail = useMailStore();

    ui.initViewRouting();
    ui.initViewRouting(); // second call must not double-bind popstate

    ui.openRailDrawer();
    ui.pushOverlay("drawer");
    expect(ui.railDrawerOpen).toBe(true);

    // Simulate hardware Back popping the sentinel back to the base route.
    window.history.replaceState({ view: "mail", folderPath: null }, "", "/");
    window.dispatchEvent(
      new PopStateEvent("popstate", {
        state: { view: "mail", folderPath: null },
      }),
    );
    expect(ui.railDrawerOpen).toBe(false);

    mail.toggleSelectMode();
    ui.pushOverlay("select");
    expect(mail.selectMode).toBe(true);
    window.history.replaceState({ view: "mail", folderPath: null }, "", "/");
    window.dispatchEvent(
      new PopStateEvent("popstate", {
        state: { view: "mail", folderPath: null },
      }),
    );
    expect(mail.selectMode).toBe(false);
  });
});
