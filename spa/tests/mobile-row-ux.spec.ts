/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageSummary } from "../src/api/types";
import MessageRow from "../src/components/MessageRow.vue";
import RowContextMenu from "../src/components/RowContextMenu.vue";
import {
  LONG_PRESS_MS,
  noteRegisterScroll,
  resetRegisterScrollForTest,
} from "../src/composables/swipe";
import { useMailStore } from "../src/stores/mail";

const sampleSummary: MessageSummary = {
  id: "msg-1",
  folderPath: "imap://ada@wernerstudio.example/INBOX",
  subject: "Kurzvideo: Gleichklang in 3 Minuten erklärt",
  author: "Gleichklang.de <info@gleichklang.example>",
  recipients: "ada@wernerstudio.example",
  ccList: "",
  date: "2026-12-24T12:00:00.000Z",
  read: false,
  flagged: false,
  tags: [],
  preview: "Preview text",
};

function mockMedia(matches: Record<string, boolean>) {
  window.matchMedia = ((query: string) => ({
    matches: Boolean(matches[query]),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function makeTouch(clientX: number, clientY: number) {
  return { clientX, clientY };
}

describe("Mobile vs desktop message row UX", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRegisterScrollForTest();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
    resetRegisterScrollForTest();
    mockMedia({});
  });

  it("never mounts desktop hover quick-actions (.row-actions) on phone or touch-primary devices", () => {
    mockMedia({ "(max-width: 767px)": true });
    const mail = useMailStore();
    mail.canOrganize = true;

    const phoneRow = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    expect(phoneRow.find(".row-actions").exists()).toBe(false);
    phoneRow.unmount();

    // Landscape tablet / coarse-pointer device (>767px wide, touch-primary)
    mockMedia({
      "(max-width: 767px)": false,
      "(hover: none), (pointer: coarse)": true,
    });
    setActivePinia(createPinia());
    const tabletMail = useMailStore();
    tabletMail.canOrganize = true;

    const tabletRow = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    expect(tabletRow.find(".row-actions").exists()).toBe(false);
    tabletRow.unmount();
  });

  it("mounts desktop hover quick-actions on fine-pointer desktop viewports", () => {
    mockMedia({
      "(max-width: 767px)": false,
      "(hover: none), (pointer: coarse)": false,
    });
    const mail = useMailStore();
    mail.canOrganize = true;

    const desktopRow = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const actions = desktopRow.find(".row-actions");
    expect(actions.exists()).toBe(true);
    expect(actions.classes()).toContain("pointer-events-none");
    desktopRow.unmount();
  });

  it("cancels long-press immediately on vertical scroll movement (even while holding finger)", async () => {
    mockMedia({
      "(max-width: 767px)": true,
      "(hover: none), (pointer: coarse)": true,
    });
    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const btn = wrapper.find("button.register-row");

    await btn.trigger("touchstart", { touches: [makeTouch(120, 200)] });
    await btn.trigger("touchmove", { touches: [makeTouch(121, 185)] }); // vertical scroll -15px
    vi.advanceTimersByTime(LONG_PRESS_MS + 200);

    expect(wrapper.emitted("context")).toBeUndefined();
    wrapper.unmount();
  });

  it("cancels an armed long-press when the register scroller scrolls", async () => {
    mockMedia({
      "(max-width: 767px)": true,
      "(hover: none), (pointer: coarse)": true,
    });
    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const btn = wrapper.find("button.register-row");

    await btn.trigger("touchstart", { touches: [makeTouch(120, 200)] });
    vi.advanceTimersByTime(200);
    noteRegisterScroll();
    vi.advanceTimersByTime(LONG_PRESS_MS);

    expect(wrapper.emitted("context")).toBeUndefined();
    wrapper.unmount();
  });

  it("does not arm long-press when touching immediately after a scroll (momentum brake)", async () => {
    mockMedia({
      "(max-width: 767px)": true,
      "(hover: none), (pointer: coarse)": true,
    });
    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const btn = wrapper.find("button.register-row");

    noteRegisterScroll();
    vi.advanceTimersByTime(50);
    await btn.trigger("touchstart", { touches: [makeTouch(120, 200)] });
    vi.advanceTimersByTime(LONG_PRESS_MS + 200);

    expect(wrapper.emitted("context")).toBeUndefined();
    wrapper.unmount();
  });

  it("suppresses native mobile contextmenu events so desktop popups never appear on touch", async () => {
    mockMedia({
      "(max-width: 767px)": true,
      "(hover: none), (pointer: coarse)": true,
    });
    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const btn = wrapper.find("button.register-row");

    await btn.trigger("contextmenu", { clientX: 180, clientY: 300 });
    expect(wrapper.emitted("context")).toBeUndefined();
    wrapper.unmount();
  });

  it("enters Gmail-style selection mode on stationary long-press, checks the row, vibrates, and suppresses the trailing tap click", async () => {
    mockMedia({
      "(max-width: 767px)": true,
      "(hover: none), (pointer: coarse)": true,
    });
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", {
      value: vibrate,
      configurable: true,
    });
    const mail = useMailStore();
    mail.messages = [sampleSummary];

    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const btn = wrapper.find("button.register-row");

    await btn.trigger("touchstart", { touches: [makeTouch(180, 200)] });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    await wrapper.vm.$nextTick();

    expect(vibrate).toHaveBeenCalledWith(15);
    expect(mail.selectMode).toBe(true);
    expect(mail.checkedIds).toEqual([sampleSummary.id]);
    expect(wrapper.emitted("context")).toBeUndefined();

    // Trailing finger-lift click (both on row and on newly-mounted checkbox) must be suppressed
    await btn.trigger("touchend");
    await btn.trigger("click");
    expect(wrapper.emitted("open")).toBeUndefined();
    expect(mail.checkedIds).toEqual([sampleSummary.id]);

    const checkbox = wrapper.find('input[type="checkbox"]');
    expect(checkbox.exists()).toBe(true);
    await checkbox.trigger("click");
    expect(mail.checkedIds).toEqual([sampleSummary.id]);
    wrapper.unmount();
  });

  it("ignores row swipe when touchstart is in the left or right 12.5% viewport edge zones, and uses an opaque foreground over the clipped reveal layer", async () => {
    mockMedia({
      "(max-width: 767px)": true,
      "(hover: none), (pointer: coarse)": true,
    });
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      configurable: true,
    });

    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const outer = wrapper.find('[role="option"]');
    const btn = wrapper.find("button.register-row");
    expect(outer.classes()).toContain("overflow-hidden");
    expect(outer.classes()).toContain("select-none");
    expect(btn.classes()).toContain("bg-base-100");

    // Left edge (20px < 48.75px): row swipe must NOT engage (reserved for sidebar drawer)
    await btn.trigger("touchstart", { touches: [makeTouch(20, 200)] });
    await btn.trigger("touchmove", { touches: [makeTouch(140, 200)] });
    expect(wrapper.find('[data-testid="swipe-reveal"]').exists()).toBe(false);
    await btn.trigger("touchend");

    // Right edge (370px > 341.25px): row swipe must NOT engage (reserved for OS back gesture)
    await btn.trigger("touchstart", { touches: [makeTouch(370, 200)] });
    await btn.trigger("touchmove", { touches: [makeTouch(250, 200)] });
    expect(wrapper.find('[data-testid="swipe-reveal"]').exists()).toBe(false);
    await btn.trigger("touchend");

    // Center 75% (200px): row swipe engages and shows the static reveal behind the opaque row
    await btn.trigger("touchstart", { touches: [makeTouch(200, 200)] });
    await btn.trigger("touchmove", { touches: [makeTouch(130, 200)] });
    expect(wrapper.find('[data-testid="swipe-reveal"]').exists()).toBe(true);
    expect(btn.classes()).toContain("bg-base-100");
    await btn.trigger("touchend");
    wrapper.unmount();
  });

  it("cleans up pending long-press timers if a virtualized row unmounts mid-touch", async () => {
    mockMedia({
      "(max-width: 767px)": true,
      "(hover: none), (pointer: coarse)": true,
    });
    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const btn = wrapper.find("button.register-row");

    await btn.trigger("touchstart", { touches: [makeTouch(120, 200)] });
    wrapper.unmount();
    vi.advanceTimersByTime(LONG_PRESS_MS + 200);

    expect(wrapper.emitted("context")).toBeUndefined();
  });

  it("keeps desktop mouse right-click opening the pointer-anchored menu", async () => {
    mockMedia({
      "(max-width: 767px)": false,
      "(hover: none), (pointer: coarse)": false,
    });
    const wrapper = mount(MessageRow, {
      props: { summary: sampleSummary, selected: false },
      global: { stubs: { IconGlyph: true } },
    });
    const btn = wrapper.find("button.register-row");

    await btn.trigger("contextmenu", { clientX: 240, clientY: 160 });
    const emitted = wrapper.emitted("context");
    expect(emitted).toHaveLength(1);
    expect(emitted![0]![0]).toEqual({ x: 240, y: 160, phone: false });
    wrapper.unmount();
  });

  it("renders RowContextMenu as a full-width bottom sheet with subject header on phone", () => {
    const wrapper = mount(RowContextMenu, {
      props: {
        target: {
          summary: sampleSummary,
          x: 195,
          y: 300,
          phone: true,
        },
      },
      global: {
        stubs: { IconGlyph: true, Teleport: true },
      },
    });
    const menu = wrapper.find('[data-testid="row-context-menu"]');
    expect(menu.exists()).toBe(true);
    expect(menu.classes()).toContain("inset-x-0");
    expect(menu.classes()).toContain("bottom-0");
    expect(menu.text()).toContain("Gleichklang.de");
    expect(menu.text()).toContain(sampleSummary.subject);
    wrapper.unmount();
  });
});
