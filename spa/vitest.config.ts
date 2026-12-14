import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

// Unit + component tests: the logic-level layer of the regression net.
// (The Playwright harnesses in scripts/ cover what a DOM emulation cannot:
// real layout numerics, downloads, full keyboard cascades — see
// CONTRIBUTING.md "Verification discipline".)
export default defineConfig({
  plugins: [vue()],
  // Component tests mount SettingsView, which reads the build-time version
  // define (vite.config.ts provides it for the real build).
  define: {
    __APP_VERSION__: JSON.stringify("test"),
  },
  test: {
    environment: "happy-dom",
    include: ["tests/**/*.spec.ts"],
    setupFiles: ["tests/setup.ts"],
  },
});
