/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import {
  isSenderWhitelisted,
  normalizeWhitelistDomain,
  senderDomainOf,
} from "../src/composables/senderDomain";
import { useSettingsStore } from "../src/stores/settings";

/**
 * Owner decision (feedback item 7, 2026-11-26): remote-image consent
 * gains a per-sender-domain whitelist. The reader offers "Always allow
 * from <domain>" beside the per-message "Load images"; the gate loads a
 * whitelisted sender's images without asking. Security posture rule 3:
 * exact domains only — no wildcards, no subdomain coverage.
 */

describe("senderDomainOf — the From line's domain", () => {
  it("parses wire forms", () => {
    expect(senderDomainOf("Full Name <a@B.example>")).toBe("b.example");
    expect(senderDomainOf("a@b.example")).toBe("b.example");
    expect(senderDomainOf("notifications@GitHub.com")).toBe("github.com");
    expect(senderDomainOf('"Weird, Name" <x@mail.example.co.uk>')).toBe(
      "mail.example.co.uk",
    );
  });

  it("refuses unusable From lines (null, never a guess)", () => {
    expect(senderDomainOf("")).toBeNull();
    expect(senderDomainOf("no-address-here")).toBeNull();
    expect(senderDomainOf("@nodomain.example")).toBeNull();
    expect(senderDomainOf("trailing@")).toBeNull();
    expect(senderDomainOf("a@two words.example")).toBeNull();
  });

  it("is forgiving about a second @ (everything after the last one is the domain)", () => {
    expect(senderDomainOf("a@b@c.example")).toBe("c.example");
  });
});

describe("normalizeWhitelistDomain — the stored form", () => {
  it("lowercases, strips the @, trims", () => {
    expect(normalizeWhitelistDomain("@GitHub.com")).toBe("github.com");
    expect(normalizeWhitelistDomain("  Mail.Example.ORG ")).toBe(
      "mail.example.org",
    );
    expect(normalizeWhitelistDomain("github.com")).toBe("github.com");
  });

  it("refuses junk entries", () => {
    expect(normalizeWhitelistDomain("")).toBeNull();
    expect(normalizeWhitelistDomain("@")).toBeNull();
    expect(normalizeWhitelistDomain("no dot here")).toBeNull();
    expect(normalizeWhitelistDomain("localhost")).toBeNull();
  });
});

describe("isSenderWhitelisted — exact domains only", () => {
  const domains = ["github.com", "Model.UN.example"];

  it("matches exact domains, case-insensitively", () => {
    expect(isSenderWhitelisted(domains, "noreply@github.com")).toBe(true);
    expect(isSenderWhitelisted(domains, "noreply@GITHUB.COM")).toBe(true);
    expect(isSenderWhitelisted(domains, "team <a@model.un.example>")).toBe(
      true,
    );
  });

  it("a parent entry never covers its subdomains (security posture rule 3)", () => {
    expect(isSenderWhitelisted(domains, "spam@mail.github.com")).toBe(false);
    expect(isSenderWhitelisted(domains, "phish@fakegithub.com")).toBe(false);
    expect(isSenderWhitelisted(domains, "notgithub.com@evil.example")).toBe(
      false,
    );
  });

  it("an unusable From line is never whitelisted", () => {
    expect(isSenderWhitelisted(domains, "no-address")).toBe(false);
    expect(isSenderWhitelisted([], "a@github.com")).toBe(false);
  });
});

describe("settings store — remoteImageDomains round-trip", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("defaults to an empty list", () => {
    expect(useSettingsStore().remoteImageDomains).toEqual([]);
  });

  it("normalizes on save and is idempotent", () => {
    const settings = useSettingsStore();
    settings.allowSenderDomain("@GitHub.com");
    settings.allowSenderDomain("github.com");
    expect(settings.remoteImageDomains).toEqual(["github.com"]);
  });

  it("subdomains are their own entry", () => {
    const settings = useSettingsStore();
    settings.allowSenderDomain("github.com");
    settings.allowSenderDomain("mail.github.com");
    expect(settings.remoteImageDomains).toEqual([
      "github.com",
      "mail.github.com",
    ]);
  });

  it("persists and reloads through the snapshot", () => {
    useSettingsStore().allowSenderDomain("@Mail.Example.org");
    setActivePinia(createPinia());
    expect(useSettingsStore().remoteImageDomains).toEqual(["mail.example.org"]);
  });

  it("drops unusable entries from an old snapshot on load", () => {
    localStorage.setItem(
      "letterfold.settings",
      JSON.stringify({
        remoteImageDomains: ["ok.example", "", "no dot", 42, "@Valid.Example"],
      }),
    );
    setActivePinia(createPinia());
    expect(useSettingsStore().remoteImageDomains).toEqual([
      "ok.example",
      "valid.example",
    ]);
  });

  it("removes entries (by stored form or any spelling that normalizes to it)", () => {
    const settings = useSettingsStore();
    settings.allowSenderDomain("github.com");
    settings.removeSenderDomain("@GITHUB.com");
    expect(settings.remoteImageDomains).toEqual([]);
    settings.allowSenderDomain("a.example");
    settings.allowSenderDomain("b.example");
    settings.removeSenderDomain("b.example");
    expect(settings.remoteImageDomains).toEqual(["a.example"]);
  });

  it("removing an unknown entry is a no-op (nothing persisted twice)", () => {
    const settings = useSettingsStore();
    settings.allowSenderDomain("github.com");
    settings.removeSenderDomain("never-added.example");
    expect(settings.remoteImageDomains).toEqual(["github.com"]);
  });
});
