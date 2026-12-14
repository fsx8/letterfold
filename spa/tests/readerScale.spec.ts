/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { useSettingsStore } from "../src/stores/settings";

/** WP 2.23: the reader text-size preference — store round-trip, invalid
 *  values fall back to "m", and apply() paints (or clears) the token that
 *  only `.register-prose` consumes. */

describe("settings store — readerTextScale (WP 2.23)", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.removeProperty("--register-prose-size");
    setActivePinia(createPinia());
  });

  it("defaults to 'm' and round-trips through the persisted snapshot", () => {
    const settings = useSettingsStore();
    expect(settings.readerTextScale).toBe("m");
    settings.setReaderTextScale("l");
    setActivePinia(createPinia());
    expect(useSettingsStore().readerTextScale).toBe("l");
    useSettingsStore().setReaderTextScale("s");
    setActivePinia(createPinia());
    expect(useSettingsStore().readerTextScale).toBe("s");
  });

  it("invalid stored values fall back to 'm'", () => {
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({ readerTextScale: "xl" }),
    );
    setActivePinia(createPinia());
    expect(useSettingsStore().readerTextScale).toBe("m");
  });

  it("apply() paints the token for s/l and clears it for m", () => {
    const settings = useSettingsStore();
    const rootStyle = document.documentElement.style;
    settings.setReaderTextScale("l");
    expect(rootStyle.getPropertyValue("--register-prose-size")).toBe("17px");
    settings.setReaderTextScale("s");
    expect(rootStyle.getPropertyValue("--register-prose-size")).toBe("14.5px");
    settings.setReaderTextScale("m");
    expect(rootStyle.getPropertyValue("--register-prose-size")).toBe("");
  });
});
