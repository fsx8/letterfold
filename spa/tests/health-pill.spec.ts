import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBackend } from "../src/api";
import {
  checkHealth,
  shortAge,
  useConnectionHealth,
} from "../src/composables/connectionHealth";

/** The header pill's relative age (2026-12-14): short, never alarming on a
 *  fresh answer, and monotone as the probe ages. */
describe("shortAge", () => {
  const now = 1_000_000_000_000;
  it("says 'just now' under ~45 s", () => {
    expect(shortAge(now, now)).toBe("just now");
    expect(shortAge(now - 30_000, now)).toBe("just now");
  });
  it("counts minutes, never 0m", () => {
    expect(shortAge(now - 46_000, now)).toBe("1m ago");
    expect(shortAge(now - 2 * 60_000, now)).toBe("2m ago");
    expect(shortAge(now - 59 * 60_000, now)).toBe("59m ago");
  });
  it("switches to hours", () => {
    expect(shortAge(now - 3 * 3_600_000, now)).toBe("3h ago");
  });
  it("clamps a clock that ran backwards", () => {
    expect(shortAge(now + 5_000, now)).toBe("just now");
  });
});

/** The in-app "addon updated" notice: the first version a browser sees is
 *  recorded silently; a later different version raises the notice until it
 *  is dismissed (which records the new version). */
describe("addonUpdate detection (connectionHealth)", () => {
  const KEY = "letterfold.lastAddonVersion";

  function mockAddonVersion(version: string) {
    vi.spyOn(getBackend(), "getHealth").mockResolvedValue({
      ok: true,
      commonpost: {
        reachable: true,
        serverInfo: { name: "commonpost", version },
      },
    });
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    // Reset the module-level notice BEFORE clearing storage: dismissing
    // would otherwise write the previous test's version back.
    const { addonUpdate, dismissAddonUpdate } = useConnectionHealth();
    dismissAddonUpdate();
    addonUpdate.value = null;
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    const { addonUpdate, dismissAddonUpdate } = useConnectionHealth();
    dismissAddonUpdate();
    addonUpdate.value = null;
    localStorage.clear();
  });

  it("first boot stores the version silently — no notice", async () => {
    mockAddonVersion("0.27.1");
    const { addonUpdate } = useConnectionHealth();
    await checkHealth();
    expect(addonUpdate.value).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("0.27.1");
  });

  it("a version change sets { from, to } without persisting yet", async () => {
    localStorage.setItem(KEY, "0.27.1");
    mockAddonVersion("0.29.0");
    const { addonUpdate } = useConnectionHealth();
    await checkHealth();
    expect(addonUpdate.value).toEqual({ from: "0.27.1", to: "0.29.0" });
    expect(localStorage.getItem(KEY)).toBe("0.27.1");
  });

  it("dismissAddonUpdate() persists the new version and clears the notice", async () => {
    localStorage.setItem(KEY, "0.27.1");
    mockAddonVersion("0.29.0");
    const { addonUpdate, dismissAddonUpdate } = useConnectionHealth();
    await checkHealth();
    expect(addonUpdate.value).toEqual({ from: "0.27.1", to: "0.29.0" });
    dismissAddonUpdate();
    expect(addonUpdate.value).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("0.29.0");
    // The next probe of the same version stays silent.
    await checkHealth();
    expect(addonUpdate.value).toBeNull();
  });

  it("the same version stays silent", async () => {
    localStorage.setItem(KEY, "0.29.0");
    mockAddonVersion("0.29.0");
    const { addonUpdate } = useConnectionHealth();
    await checkHealth();
    expect(addonUpdate.value).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("0.29.0");
  });
});
