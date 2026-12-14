/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { useSettingsStore } from "../src/stores/settings";

/** WP 2.22: the app-badge preference — the full settings-store pattern
 *  (the API call itself is feature-detected at the composable level). */

describe("settings store — showAppBadge (WP 2.22)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("defaults to on and round-trips through the persisted snapshot", async () => {
    const settings = useSettingsStore();
    expect(settings.showAppBadge).toBe(true);
    settings.setShowAppBadge(false);
    expect(settings.showAppBadge).toBe(false);
    // A fresh store (new Pinia, same storage) reads the persisted value.
    setActivePinia(createPinia());
    expect(useSettingsStore().showAppBadge).toBe(false);
    useSettingsStore().setShowAppBadge(true);
    setActivePinia(createPinia());
    expect(useSettingsStore().showAppBadge).toBe(true);
  });

  it("a missing field answers the default (true); a defined non-boolean maps to false (house pattern)", () => {
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({ themeId: "system" }),
    );
    setActivePinia(createPinia());
    expect(useSettingsStore().showAppBadge).toBe(true);
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({ showAppBadge: "yes" }),
    );
    setActivePinia(createPinia());
    expect(useSettingsStore().showAppBadge).toBe(false);
  });

  it("carries the flag in the snapshot object", () => {
    const settings = useSettingsStore();
    settings.setShowAppBadge(false);
    expect(settings.snapshot().showAppBadge).toBe(false);
  });
});
