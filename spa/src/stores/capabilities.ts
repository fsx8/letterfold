/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { getBackend } from "../api";
import type { CapabilityReport } from "../api/backend-interface";

/**
 * The capability store (WP 6.1): one lazy probe of the seam's capability
 * report (enabled tools + account access), shared by the Settings matrix
 * and the WP 7.x affordance gates. A tool that is not listed is NOT
 * callable — the probe is the honest gate (listed ≠ callable applies only
 * to the sidecar-refused reply/forward pair; every gate checks its own
 * tool names).
 */

export const useCapabilitiesStore = defineStore("capabilities", {
  state: () => ({
    /** null = not yet probed. */
    report: null as CapabilityReport | null,
    probing: false,
    probeFailed: false,
  }),

  getters: {
    probed(state): boolean {
      return state.report !== null || state.probeFailed;
    },
    /** Whether the probed tool list carries `name` (false until probed). */
    hasTool(state): (name: string) => boolean {
      const tools = new Set(state.report?.tools ?? []);
      return (name: string): boolean => tools.has(name);
    },
    mode(state): string | null {
      return state.report?.mode ?? null;
    },
  },

  actions: {
    /** Ask once per session; failures render nothing (never a lie). */
    async probe() {
      const backend = getBackend();
      if (typeof backend.getCapabilityReport !== "function") {
        this.probeFailed = true;
        return;
      }
      if (this.probing || this.report) return;
      this.probing = true;
      try {
        this.report = await backend.getCapabilityReport();
      } catch {
        this.probeFailed = true;
      } finally {
        this.probing = false;
      }
    },

    ensureProbed() {
      if (!this.probed) void this.probe();
    },
  },
});
