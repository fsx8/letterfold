/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "vitest";
import { BackendError, rawSourceFailureText } from "../src/api/real-backend";

/**
 * Owner feedback item 9 (2026-11-26): a PDF attachment download failed
 * with a popup showing raw JSON — `{"error":"Failed to read raw source"}`.
 * The fix has two halves: the sidecar unwraps the addon's `{error:"…"}`
 * payload into its own sentence (sidecar/src/index.js `toolErrorText`),
 * and the SPA's paged raw-source reads translate the addon's known
 * failure modes into the register's honest marginalia voice with a retry
 * hint. These tests pin the SPA half; the JSON-never-surfaces guarantee
 * is asserted on the strings that reach the toast.
 */
describe("rawSourceFailureText — honest error voice for raw-source reads", () => {
  it("translates the addon's missing-offline-copy failure", () => {
    const out = rawSourceFailureText(new Error("Failed to read raw source"));
    expect(out).not.toMatch(/\{|\}/); // never raw JSON
    expect(out).toContain("no readable copy");
    expect(out).toMatch(/Try again/i); // the retry hint
  });

  it("translates the sidecar's historical JSON-wrapped form", () => {
    const out = rawSourceFailureText(
      new Error('{"error":"Failed to read raw source"}'),
    );
    expect(out).not.toMatch(/Failed to read raw source/);
    expect(out).toContain("no readable copy");
  });

  it("translates the zero-size and no-local-copy failure modes", () => {
    expect(
      rawSourceFailureText(
        new Error("Message has zero size - cannot read raw source"),
      ),
    ).toContain("no readable copy");
    expect(
      rawSourceFailureText(new Error("no local copy of message")),
    ).toContain("no readable copy");
  });

  it("passes other backend messages through unchanged", () => {
    const msg = "The sidecar cannot reach Thunderbird right now.";
    expect(rawSourceFailureText(new BackendError(msg, true))).toBe(msg);
  });

  it("has a last-resort line for empty causes", () => {
    expect(rawSourceFailureText(undefined)).toBe(
      "The message source could not be read.",
    );
    expect(rawSourceFailureText(new Error(""))).toBe(
      "The message source could not be read.",
    );
  });
});
