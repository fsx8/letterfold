/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBackend } from "../src/api/mock-backend";
import { BackendError } from "../src/api/real-backend";
import { useConnectionStore, isRetryableError } from "../src/stores/connection";

/** WP 2.12: the connection banner's store — stream up/down transitions,
 *  retryable-failure accumulation/decay, and the degraded condition. */

describe("connection store (WP 2.12)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts unknown and degraded only on a real signal", () => {
    const connection = useConnectionStore();
    expect(connection.live).toBeNull();
    expect(connection.degraded).toBe(false);
  });

  it("degrades when the stream reports down and recovers when it reopens", () => {
    const connection = useConnectionStore();
    connection.noteFailure();
    connection.noteFailure();
    connection.live = false;
    expect(connection.degraded).toBe(true);
    // The reconnect handler (init's callback): up clears BOTH signals.
    connection.live = true;
    connection.failedCalls = 0;
    expect(connection.degraded).toBe(false);
    // A lone stream-down flag is degradation enough — even without failures.
    connection.live = null;
    connection.failedCalls = 0;
    connection.live = false;
    expect(connection.degraded).toBe(true);
  });

  it("retryable failures accumulate past the threshold; non-retryable never count", () => {
    expect(isRetryableError(new BackendError("boom", true))).toBe(true);
    expect(isRetryableError(new BackendError("boom", false))).toBe(false);
    expect(isRetryableError(new Error("boom"))).toBe(false);
    const connection = useConnectionStore();
    connection.noteFailure();
    expect(connection.degraded).toBe(false); // one failure is noise
    connection.noteFailure();
    expect(connection.degraded).toBe(true);
    connection.noteFailure();
    expect(connection.degraded).toBe(true);
  });

  it("a success decays the count to zero", () => {
    const connection = useConnectionStore();
    connection.noteFailure();
    connection.noteFailure();
    connection.noteSuccess();
    expect(connection.failedCalls).toBe(0);
    expect(connection.degraded).toBe(false);
  });

  it("the mock backend answers the optional seam with an unsubscribe no-op", () => {
    const backend = createMockBackend();
    expect(typeof backend.onConnectionChange).toBe("function");
    const unsubscribe = backend.onConnectionChange?.(() => {});
    expect(typeof unsubscribe).toBe("function");
    unsubscribe?.();
  });
});
