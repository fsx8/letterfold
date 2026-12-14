/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import type { Account } from "../src/api/types";
import AccountIcon from "../src/components/AccountIcon.vue";
import IconGlyph from "../src/components/IconGlyph.vue";
import {
  detectProvider,
  PROVIDER_GLYPH,
} from "../src/composables/providerIcon";
import { useSettingsStore } from "../src/stores/settings";

/**
 * Provider icons: the domain → glyph table (drawn, bundled SVGs — the
 * app makes zero external requests) and AccountIcon's fallback chain:
 * override → auto-detect → letter chip; no address → the folder glyph.
 */

function account(email: string, id = "acc-1"): Account {
  return {
    id,
    label: "Werkstatt",
    email,
    type: "imap",
    colorIndex: 3,
    identities: [{ id: "id1", email, name: "Werkstatt", isDefault: true }],
    favorite: false,
  };
}

describe("detectProvider — the domain table", () => {
  it("maps the big providers (incl. regional variants)", () => {
    expect(detectProvider("someone@gmail.com")).toBe("gmail");
    expect(detectProvider("someone@googlemail.com")).toBe("gmail");
    expect(detectProvider("someone@yahoo.com")).toBe("yahoo");
    expect(detectProvider("someone@ymail.com")).toBe("yahoo");
    expect(detectProvider("someone@outlook.com")).toBe("outlook");
    expect(detectProvider("someone@hotmail.de")).toBe("outlook");
    expect(detectProvider("someone@live.co.uk")).toBe("outlook");
    expect(detectProvider("someone@msn.com")).toBe("outlook");
    expect(detectProvider("someone@icloud.com")).toBe("apple");
    expect(detectProvider("someone@me.com")).toBe("apple");
    expect(detectProvider("someone@mac.com")).toBe("apple");
    expect(detectProvider("someone@protonmail.com")).toBe("proton");
    expect(detectProvider("someone@proton.me")).toBe("proton");
    expect(detectProvider("someone@pm.me")).toBe("proton");
    expect(detectProvider("someone@gmx.de")).toBe("gmx");
    expect(detectProvider("someone@gmx.net")).toBe("gmx");
    expect(detectProvider("someone@web.de")).toBe("webde");
    expect(detectProvider("someone@fastmail.com")).toBe("fastmail");
    expect(detectProvider("someone@zoho.eu")).toBe("zoho");
  });

  it("is case- and whitespace-tolerant", () => {
    expect(detectProvider("Someone@GMX.DE")).toBe("gmx");
    expect(detectProvider("  someone@gmail.com ")).toBe("gmail");
  });

  it("answers null for custom domains and unusable input", () => {
    expect(detectProvider("someone@example.org")).toBeNull();
    expect(detectProvider("someone@wernerstudio.example")).toBeNull();
    expect(detectProvider("not-an-address")).toBeNull();
    expect(detectProvider("")).toBeNull();
    expect(detectProvider(null)).toBeNull();
    expect(detectProvider(undefined)).toBeNull();
  });

  it("every provider resolves to a drawn glyph name", () => {
    for (const name of Object.values(PROVIDER_GLYPH)) {
      expect(name).toMatch(/^provider-/);
    }
  });
});

describe("AccountIcon — the fallback chain", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  /** Mount with the identity label mode so the letter comes from the NAME. */
  function mountIcon(acct: Account) {
    useSettingsStore().setAccountLabelMode("identity");
    return mount(AccountIcon, { props: { account: acct, size: 16 } });
  }

  it("auto-detects a provider domain → the drawn glyph (svg)", () => {
    const wrapper = mountIcon(account("ada@gmail.com"));
    expect(wrapper.find("svg").exists()).toBe(true);
    expect(wrapper.find(".account-letter").exists()).toBe(false);
  });

  it("a custom domain falls back to the letter on the hue chip", () => {
    const wrapper = mountIcon(account("ada@wernerstudio.example"));
    const letter = wrapper.find(".account-letter");
    expect(letter.exists()).toBe(true);
    expect(letter.text()).toBe("W");
    // the chip carries the account's hue (the auto index here)
    expect(letter.attributes("style")).toContain("--acct-3");
  });

  it("an address-less account (Local Folders) renders the folder glyph", () => {
    const wrapper = mountIcon({
      ...account(""),
      label: "Local Folders",
      identities: [],
    });
    expect(wrapper.find("svg").exists()).toBe(true);
    expect(wrapper.find(".account-letter").exists()).toBe(false);
  });

  it("the 'letter' override forces the chip, whatever the domain", () => {
    const settings = useSettingsStore();
    settings.setAccountOverride("acc-1", { icon: "letter" });
    const wrapper = mountIcon(account("ada@gmail.com"));
    expect(wrapper.find(".account-letter").exists()).toBe(true);
    expect(wrapper.find("svg").exists()).toBe(false);
  });

  it("an explicit provider override beats the domain detection", () => {
    const settings = useSettingsStore();
    settings.setAccountOverride("acc-1", { icon: "zoho" });
    const wrapper = mountIcon(account("ada@gmail.com")); // would auto-detect gmail
    expect(wrapper.findComponent(IconGlyph).props("name")).toBe(
      PROVIDER_GLYPH.zoho,
    );
    expect(wrapper.find(".account-letter").exists()).toBe(false);
  });

  it("the letter follows the label override", () => {
    const settings = useSettingsStore();
    settings.setAccountOverride("acc-1", { label: "Zed" });
    const wrapper = mountIcon(account("ada@wernerstudio.example"));
    expect(wrapper.find(".account-letter").text()).toBe("Z");
  });
});
