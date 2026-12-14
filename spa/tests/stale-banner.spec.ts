/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api";
import { checkHealth } from "../src/composables/connectionHealth";
import { useConnectionStore } from "../src/stores/connection";

/** 2026-12-14: a degraded (last-good cache) answer must not wipe its own
 *  saved-data banner, and only a fresh answer — or a healthy probe that
 *  triggers a re-read — may end it. */
describe("saved-data banner lifecycle", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a request that was answered stale keeps the banner", () => {
    const connection = useConnectionStore();
    const mark = connection.staleSeq;
    connection.noteStaleRead("2026-12-14T13:45:00.000Z"); // arrives mid-request
    connection.noteSuccess(mark); // the request "succeeded" from the cache
    expect(connection.staleReadAsOf).toBe("2026-12-14T13:45:00.000Z");
  });

  it("a request that saw no stale answer clears it", () => {
    const connection = useConnectionStore();
    connection.noteStaleRead("2026-12-14T13:45:00.000Z");
    const mark = connection.staleSeq; // a LATER request starts here…
    connection.noteSuccess(mark); // …and gets only fresh answers
    expect(connection.staleReadAsOf).toBeNull();
  });

  it("a stale answer still counts as reaching the sidecar (failures + session clear)", () => {
    const connection = useConnectionStore();
    connection.noteFailure();
    connection.noteFailure();
    connection.noteSessionExpired();
    const mark = connection.staleSeq;
    connection.noteStaleRead();
    connection.noteSuccess(mark);
    expect(connection.failedCalls).toBe(0);
    expect(connection.sessionExpired).toBe(false);
  });

  it("the stream coming back up does not end the saved-data line", () => {
    const connection = useConnectionStore();
    let emit: (up: boolean) => void = () => {};
    vi.spyOn(api, "getBackend").mockReturnValue({
      onConnectionChange: (cb: (up: boolean) => void) => {
        emit = cb;
        return () => {};
      },
    } as unknown as ReturnType<typeof api.getBackend>);
    connection.init();
    connection.noteStaleRead("2026-12-14T13:45:00.000Z");
    emit(true);
    expect(connection.staleReadAsOf).toBe("2026-12-14T13:45:00.000Z");
  });

  it("a healthy probe re-reads the register while the banner is up", async () => {
    const connection = useConnectionStore();
    connection.noteStaleRead("2026-12-14T13:45:00.000Z");
    const retry = vi.spyOn(connection, "retryAll").mockResolvedValue();
    vi.spyOn(api, "getBackend").mockReturnValue({
      getHealth: async () => ({
        ok: true,
        commonpost: { reachable: true },
        bridge: { status: "ok" },
      }),
    } as unknown as ReturnType<typeof api.getBackend>);
    await checkHealth({ silent: true });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("a probe that still sees the bridge down leaves the banner alone", async () => {
    const connection = useConnectionStore();
    connection.noteStaleRead("2026-12-14T13:45:00.000Z");
    const retry = vi.spyOn(connection, "retryAll").mockResolvedValue();
    vi.spyOn(api, "getBackend").mockReturnValue({
      getHealth: async () => ({
        ok: true,
        commonpost: { reachable: true },
        bridge: { status: "down" },
      }),
    } as unknown as ReturnType<typeof api.getBackend>);
    await checkHealth({ silent: true });
    expect(retry).not.toHaveBeenCalled();
    expect(connection.staleReadAsOf).not.toBeNull();
  });
});
