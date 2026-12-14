/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBackend } from "../src/api";
import { useMailStore } from "../src/stores/mail";

/**
 * WP 4.5: the "Match all" count's generation guard (review fix — the
 * comment used to claim a seq guard the code did not have). A slow
 * countOnly for a query the user already left must never land over the
 * current query's count.
 */

describe("refreshMatchCount — the generation guard", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("a slow count from a query the user already left never lands", async () => {
    const backend = getBackend();
    let releaseStale!: (value: { count: number }) => void;
    const staleGate = new Promise<{ count: number }>((resolve) => {
      releaseStale = resolve;
    });
    const spy = vi
      .spyOn(backend, "countMessages")
      .mockImplementationOnce(() => staleGate) // the old query's count — in flight
      .mockResolvedValue({ count: 7 }); // the current query's count
    const mail = useMailStore();
    const stale = mail.refreshMatchCount();
    await mail.refreshMatchCount(); // the newer query — lands immediately
    expect(mail.matchCount).toBe(7);
    releaseStale({ count: 99 }); // the stale answer arrives late…
    await stale;
    expect(mail.matchCount).toBe(7); // …and is dropped
    spy.mockRestore();
  });

  it("an error still clears the count for the CURRENT generation", async () => {
    const backend = getBackend();
    const spy = vi
      .spyOn(backend, "countMessages")
      .mockRejectedValue(new Error("count failed"));
    const mail = useMailStore();
    mail.matchCount = 5;
    await mail.refreshMatchCount();
    expect(mail.matchCount).toBeNull();
    spy.mockRestore();
  });
});
