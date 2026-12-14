/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, type Ref } from "vue";
import {
  PENDING_DELAY_MS,
  pendingRevealed,
  useDelayedFlag,
} from "../src/composables/pending";

/**
 * The pending vocabulary's delayed-render decision (DESIGN.md, "Honesty
 * over polish"): nothing appears before ~300 ms, so fast answers never
 * flicker a skeleton; the flag drops the moment the fetch settles.
 */

describe("pendingRevealed (the pure decision)", () => {
  it("hides a pending state inside the delay window", () => {
    expect(pendingRevealed(0)).toBe(false);
    expect(pendingRevealed(1)).toBe(false);
    expect(pendingRevealed(PENDING_DELAY_MS - 1)).toBe(false);
  });

  it("reveals it at and beyond the delay", () => {
    expect(pendingRevealed(PENDING_DELAY_MS)).toBe(true);
    expect(pendingRevealed(PENDING_DELAY_MS + 5_000)).toBe(true);
  });

  it("honors a custom delay", () => {
    expect(pendingRevealed(299, 300)).toBe(false);
    expect(pendingRevealed(300, 300)).toBe(true);
    expect(pendingRevealed(50, 40)).toBe(true);
  });
});

describe("useDelayedFlag", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Mount the composable through a real component (it owns the timer). */
  function harness(source: Ref<boolean>) {
    const TestComp = defineComponent({
      setup() {
        const revealed = useDelayedFlag(() => source.value);
        return () =>
          h(
            "span",
            { "data-shown": revealed.value ? "yes" : "no" },
            revealed.value ? "shown" : "hidden",
          );
      },
    });
    return mount(TestComp);
  }

  it("never reveals a fast answer (resolved inside the window)", async () => {
    const source = ref(false);
    const wrapper = harness(source);
    source.value = true;
    await nextTick(); // the watcher runs, the window's timer arms
    vi.advanceTimersByTime(100);
    await nextTick();
    expect(wrapper.text()).toBe("hidden");
    source.value = false; // the fetch settled
    await nextTick();
    vi.advanceTimersByTime(5_000);
    await nextTick();
    expect(wrapper.text()).toBe("hidden");
  });

  it("reveals exactly at the delay and stays while the fetch runs", async () => {
    const source = ref(false);
    const wrapper = harness(source);
    source.value = true;
    await nextTick();
    vi.advanceTimersByTime(PENDING_DELAY_MS - 1);
    await nextTick();
    expect(wrapper.text()).toBe("hidden");
    vi.advanceTimersByTime(1);
    await nextTick();
    expect(wrapper.text()).toBe("shown");
    vi.advanceTimersByTime(60_000);
    await nextTick();
    expect(wrapper.text()).toBe("shown");
  });

  it("drops immediately when the fetch settles after the reveal", async () => {
    const source = ref(false);
    const wrapper = harness(source);
    source.value = true;
    await nextTick();
    vi.advanceTimersByTime(PENDING_DELAY_MS + 10);
    await nextTick();
    expect(wrapper.text()).toBe("shown");
    source.value = false;
    await nextTick();
    expect(wrapper.text()).toBe("hidden");
  });

  it("re-arms on a new episode — a flapping flag never reveals", async () => {
    const source = ref(false);
    const wrapper = harness(source);
    source.value = true;
    await nextTick();
    vi.advanceTimersByTime(200);
    await nextTick();
    source.value = false; // aborted before earning it
    await nextTick();
    vi.advanceTimersByTime(10_000);
    await nextTick();
    expect(wrapper.text()).toBe("hidden");
    // a second episode must run its OWN window
    source.value = true;
    await nextTick();
    vi.advanceTimersByTime(PENDING_DELAY_MS - 1);
    await nextTick();
    expect(wrapper.text()).toBe("hidden");
    vi.advanceTimersByTime(1);
    await nextTick();
    expect(wrapper.text()).toBe("shown");
  });

  it("accepts a ref source directly and honors a custom delay", async () => {
    const source = ref(false);
    const SlowComp = defineComponent({
      setup() {
        const revealed = useDelayedFlag(source, 1_000);
        return () => h("span", revealed.value ? "shown" : "hidden");
      },
    });
    const wrapper = mount(SlowComp);
    source.value = true;
    await nextTick();
    vi.advanceTimersByTime(300);
    await nextTick();
    expect(wrapper.text()).toBe("hidden");
    vi.advanceTimersByTime(700);
    await nextTick();
    expect(wrapper.text()).toBe("shown");
  });
});
