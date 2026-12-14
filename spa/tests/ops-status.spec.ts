import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, beforeEach } from "vitest";
import SettingsView from "../src/components/SettingsView.vue";
import SidebarPane from "../src/components/SidebarPane.vue";
import { useAccountsStore } from "../src/stores/accounts";
import { useMailStore } from "../src/stores/mail";

/**
 * WP 4.7: ops/status honesty — the rail footer carries the feed line
 * only when degraded (2026-12-10), the Settings status block always
 * announces the cadence; plus the answer-cache widget. The feed status is
 * seeded through the MailEvent transport (`hello` pollMs/pollError), so
 * the plumbing test drives it the way the sidecar announces it.
 */
describe("feed status (WP 4.7)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function mountRail() {
    return mount(SidebarPane, {
      global: { stubs: { IconGlyph: true, AgendaWidget: true } },
    });
  }

  it("hides the healthy cadence line — quiet chrome (2026-12-10)", async () => {
    const wrapper = mountRail();
    const mail = useMailStore();
    mail.onMailEvent({
      unread: 3,
      previous: 3,
      ts: new Date().toISOString(),
      isHello: true,
      pollMs: 60_000,
    });
    await wrapper.vm.$nextTick();
    // the permanent "checks every N s" rail line is retired; the cadence
    // stays honest in Settings → Diagnostics (feed-status below)
    expect(wrapper.find('[data-testid="feed-line"]').exists()).toBe(false);
  });

  it("renders the degraded form in red on a poll error", async () => {
    const wrapper = mountRail();
    const mail = useMailStore();
    mail.onMailEvent({
      unread: 3,
      previous: 3,
      ts: new Date().toISOString(),
      isHello: true,
      pollMs: 60_000,
      pollError: "commonpost unreachable",
    });
    await wrapper.vm.$nextTick();
    const line = wrapper.find('[data-testid="feed-line"]');
    expect(line.text()).toBe(
      "feed degraded: commonpost unreachable — retrying",
    );
    expect(line.classes()).toContain("text-error");
  });

  it("hides the line while the feed never announced a cadence", () => {
    const wrapper = mountRail();
    expect(wrapper.find('[data-testid="feed-line"]').exists()).toBe(false);
  });
});

describe("Settings status block + cache widget (WP 4.7)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot([], {});
  });

  function mountSettings() {
    return mount(SettingsView, {
      global: { stubs: { IconGlyph: true, ThemePicker: true } },
    });
  }

  it("shows the announced cadence in the Diagnostics block", async () => {
    const wrapper = mountSettings();
    const mail = useMailStore();
    mail.onMailEvent({
      unread: 3,
      previous: 3,
      ts: new Date().toISOString(),
      isHello: true,
      pollMs: 60_000,
    });
    await wrapper.vm.$nextTick();
    // review #19: plain language, no "live feed:" label echo
    expect(wrapper.find('[data-testid="feed-status"]').text()).toContain(
      "every 60 s",
    );
  });

  it("shows the degraded feed in the status block", async () => {
    const wrapper = mountSettings();
    const mail = useMailStore();
    mail.onMailEvent({
      unread: 3,
      previous: 3,
      ts: new Date().toISOString(),
      isHello: true,
      pollMs: 60_000,
      pollError: "probe failed",
    });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="feed-status"]').text()).toContain(
      "feed degraded: probe failed",
    );
  });

  it("renders the cache widget with an honest empty demo snapshot", async () => {
    const wrapper = mountSettings();
    await wrapper.vm.$nextTick();
    await new Promise((r) => setTimeout(r, 0)); // let onMounted's refresh land
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="cache-widget"]').text()).toContain(
      "0 answers",
    );
  });
});
