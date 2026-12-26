import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig, type Plugin } from "vite-plus";

// Same-origin deploy: the sidecar (sidecar/) serves the built
// SPA from ../sidecar/public and answers /api/* + /events itself. In dev we proxy
// those to a reachable sidecar (default http://thunderbird:8942, reachable
// from the compose_default network; override with LETTERFOLD_ORIGIN).
const sidecarOrigin =
  process.env.LETTERFOLD_ORIGIN ?? "http://thunderbird:8942";
const pkgVersion: string = (
  JSON.parse(
    readFileSync(new URL("./package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

/**
 * WP 4.5 harness fixture: preview-only middleware answering the offline
 * body cache's GET route with deterministic demo data (and the same
 * Cache-Control the real sidecar route sets). Gated on an env var —
 * production builds and deployments never set it; the real route lives
 * in the sidecar. The offline-body harness builds the SPA in mock mode,
 * previews it with this fixture, and replays a record offline through
 * the REAL workbox runtime cache.
 */
function messageFixturePlugin(): Plugin {
  return {
    name: "letterfold-message-fixture",
    configurePreviewServer(server) {
      server.middlewares.use("/api/message", (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const id = url.searchParams.get("id") ?? "fixture";
        const folder = url.searchParams.get("folder") ?? "imap://fixture/INBOX";
        const payload = {
          ok: true,
          data: {
            id,
            folderPath: folder,
            subject: "Offline replay record",
            author: "Fixture Author <fixture@mail.example>",
            recipients: "",
            ccList: "",
            date: new Date().toISOString(),
            tags: [],
            body: "<p><strong>Offline replay record.</strong> Served from the message body cache.</p>",
            bodyIsHtml: true,
            attachments: [],
            bodyTruncated: false,
          },
        };
        res.setHeader("content-type", "application/json");
        // Mirrors the sidecar's /api/message route: private (mail is never
        // shared-cache material), and — for the failure fixture below —
        // errors answer non-2xx so CacheFirst never caches them.
        res.setHeader("cache-control", "private, max-age=1209600");
        // The offline-body harness's negative case: a tool failure answers
        // 502 {ok:false} and must NOT land in the runtime cache (the workbox
        // entry is cacheableResponse statuses [200]). Trigger with an id
        // containing "fail".
        if (id.includes("fail")) {
          res.statusCode = 502;
          res.end(
            JSON.stringify({
              ok: false,
              error: "fixture tool failure (502, uncached)",
            }),
          );
          return;
        }
        res.end(JSON.stringify(payload));
      });
    },
  };
}

export default defineConfig({
  plugins: [
    vue(),
    tailwindcss(),
    ...(process.env.LETTERFOLD_MESSAGE_FIXTURE === "1"
      ? [messageFixturePlugin()]
      : []),
    VitePWA({
      registerType: "autoUpdate",
      // The generated sw.js carries skipWaiting() + clientsClaim()
      // (autoUpdate); the last mile — reloading a page whose worker was
      // replaced — is owned by spa/src/pwa.ts (guarded reload +
      // foreground update checks). null disables the plugin's bare
      // registerSW.js injection, which had neither.
      injectRegister: null,
      includeAssets: ["favicon.svg", "apple-touch-icon.png"],
      // Chrome fetches the manifest WITHOUT credentials even same-origin —
      // behind the production origin's Cloudflare Access the credential-less
      // request gets 302'd to the login page and Chrome never sees the
      // manifest, so the phone had no Install option at all. This emits
      // <link rel="manifest" crossorigin="use-credentials"> so the Access
      // cookie rides along (harmless when no proxy gate exists).
      useCredentials: true,
      manifest: {
        // Stable install identity: survives start_url changes and prevents
        // Chrome from re-deriving the app id from start_url.
        id: "/",
        name: "Letterfold",
        short_name: "Letterfold",
        description:
          "Register view of your Thunderbird mail — read, search and organize from desk or phone.",
        lang: "en",
        start_url: "/",
        scope: "/",
        display: "standalone",
        display_override: ["standalone", "minimal-ui"],
        orientation: "any",
        categories: ["productivity", "communication"],
        background_color: "#f4f4f5",
        theme_color: "#f4f4f5",
        icons: [
          { src: "pwa-192.png", sizes: "192x192", type: "image/png" },
          {
            src: "pwa-192-maskable.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "maskable",
          },
          { src: "pwa-512.png", sizes: "512x512", type: "image/png" },
          {
            src: "pwa-512-maskable.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
        shortcuts: [
          {
            name: "Compose message",
            short_name: "Compose",
            description: "Start a new draft",
            url: "/?action=compose",
            icons: [
              { src: "pwa-192.png", sizes: "192x192", type: "image/png" },
            ],
          },
          {
            name: "Unread mail",
            short_name: "Unread",
            description: "Jump straight to unread messages",
            url: "/?filter=unread",
            icons: [
              { src: "pwa-192.png", sizes: "192x192", type: "image/png" },
            ],
          },
          {
            name: "Agenda",
            short_name: "Agenda",
            description: "View your week",
            url: "/agenda",
            icons: [
              { src: "pwa-192.png", sizes: "192x192", type: "image/png" },
            ],
          },
          {
            name: "Contacts",
            short_name: "Contacts",
            description: "Browse address books",
            url: "/contacts",
            icons: [
              { src: "pwa-192.png", sizes: "192x192", type: "image/png" },
            ],
          },
        ],
      },
      workbox: {
        // Precache the app shell; never intercept the API or the SSE
        // stream — with ONE deliberate exception (WP 4.5): the offline
        // body cache's GET route below, opt-in via the settings flag.
        globPatterns: ["**/*.{js,css,html,svg,woff2}"],
        // NO workbox navigateFallback (explicit null overrides the
        // plugin's default "index.html" in its Object.assign merge):
        // navigation is owned by public/push-sw.js (importScripts'd
        // before the workbox routes) — network-first with the precache
        // as an OFFLINE-ONLY fallback. The generated NavigationRoute
        // served the precached shell unconditionally, which masked a
        // Cloudflare Access login page behind reloads (stale-PWA
        // incident, 2026-11-28 + 2026-12-07).
        navigateFallback: null,
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        // Push + notification-click handlers live outside the generated
        // manifest (public/push-sw.js) so the workbox config stays plain.
        importScripts: ["/push-sw.js"],
        runtimeCaching: [
          {
            // WP 4.5: opened records replay offline. CacheFirst — a body
            // does not change once received; stale-after-move/delete is
            // handled by explicit client-side evictions (body-cache.ts).
            // (purgeOnQuotaError is not in workbox-build 7.4's option
            // schema — the 100-entry LRU keeps the cache bounded.)
            urlPattern: /\/api\/message\?/,
            handler: "CacheFirst",
            options: {
              cacheName: "letterfold-message-bodies",
              cacheableResponse: { statuses: [200] },
            },
          },
        ],
      },
    }),
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
  },
  server: {
    port: 5173,
    // Dev-only: hosts a tunnel/proxy may serve the dev server under
    // (comma list, leading dot = any subdomain). No hostname in the repo.
    allowedHosts: (process.env.LETTERFOLD_DEV_ALLOWED_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
    proxy: {
      "/api": { target: sidecarOrigin, changeOrigin: true },
      "/health": { target: sidecarOrigin, changeOrigin: true },
      "/events": { target: sidecarOrigin, changeOrigin: true, timeout: 0 },
      // Same-origin deploy parity: the push routes live on the sidecar, so
      // a dev server must proxy them too (a dev push subscribe otherwise
      // 404s against vite).
      "/push": { target: sidecarOrigin, changeOrigin: true },
    },
  },
  build: {
    // Deployed in place: the sidecar bind-mounts sidecar/public
    // read-only and serves it immediately — no container restart needed.
    outDir: "../sidecar/public",
    emptyOutDir: true,
    target: "es2025",
    sourcemap: false,
  },
  // Vite+ unified toolchain (migrated 2026-12-13): lint/fmt/check run from
  // this config (greenfield for the SPA — previously no lint/format
  // tooling). `vp check` chains vue-tsc (see package.json `check`) because
  // tsgolint cannot type-check .vue SFCs; .vue files are excluded from
  // lint/fmt for the same reason (oxlint/oxfmt cannot parse them) —
  // vue-tsc remains their gate. TypeScript stays on ^6: vue-tsc cannot
  // drive the native TS7 package (see letterfold AGENTS.md).
  lint: {
    options: {
      typeAware: true,
      // vue-tsc (chained into `check`) is the type gate: tsgolint cannot
      // resolve .vue SFC imports and would flood TS2307 diagnostics over
      // every component test. Type-aware RULES still run via its program.
      typeCheck: false,
    },
    plugins: ["typescript", "vitest"],
    categories: {
      correctness: "error",
    },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      // Type-aware rules that collide with deliberate patterns
      // (Tier-1 dispositions).
      "typescript/no-floating-promises": "off",
      "typescript/no-base-to-string": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/no-misused-spread": "off",
      "typescript/no-redundant-type-constituents": "off",
      // `void x;` marks deliberate rest-omit/fire-and-forget spots as used
      // (Tier-1 disposition, cf. games/carbitrage).
      "typescript/no-meaningless-void-operator": "off",
      // Conditional expects after narrowing/loop guards are the
      // deliberate pattern in the seam suites (davai disposition).
      "vitest/no-conditional-expect": "off",
      "vitest/require-mock-type-parameters": "off",
      "vitest/require-to-throw-message": "off",
    },
    overrides: [
      {
        files: ["**/*.test.{ts,tsx}"],
        rules: {
          "typescript/unbound-method": "off",
        },
      },
    ],
    // Harness scripts (scripts/*.mjs) are ops tooling, never linted
    // before this carrier existed — they stay fmt-covered below.
    ignorePatterns: [
      "dist/**",
      "node_modules/**",
      "coverage/**",
      "scripts/**",
      "**/*.vue",
    ],
  },
  fmt: {
    printWidth: 80,
    trailingComma: "all",
    sortImports: {
      partitionByNewline: true,
      newlinesBetween: false,
      ignoreCase: true,
    },
    sortTailwindcss: true,
    ignorePatterns: ["dist/**", "node_modules/**", "coverage/**", "**/*.vue"],
  },
});
