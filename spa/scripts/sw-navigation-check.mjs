/* Stale-PWA incident (2026-11-28 + 2026-12-07): the navigation contract.
 *
 * The workbox NavigationRoute used to answer EVERY navigation with the
 * precached index.html — behind a cookie-gating proxy (Cloudflare Access)
 * that masked an expired session forever: the login page never rendered,
 * and fresh sw.js/precache answers (302 → login HTML) failed worker
 * installs, so an installed PWA could sit on a weeks-old bundle across
 * reloads. The fix: push-sw.js owns navigations — NETWORK-FIRST, precache
 * as an offline-only fallback.
 *
 * This harness drives the REAL built worker (same preview-the-dist shape
 * as offline-body-check) against a tiny origin that simulates the proxy:
 *   "/"           → index.html with a per-request NONCE injected
 *   "/protected"  → 302 → /login (the expired-Access-session shape)
 *   "/login"      → the proxy login page
 * Asserts, in order:
 *   1. the worker installs and controls the page,
 *   2. a controlled reload serves a FRESH nonce (network-first — the old
 *      CacheFirst shell would repeat the first nonce),
 *   3. a navigation answered 302 → login RENDERS THE LOGIN PAGE (the
 *      mask regression — this is the incident),
 *   4. offline, the deep link still boots from the precache (fallback),
 *   5. a STALLED navigation (headers after 30 s, past push-sw.js's
 *      10 s NAV_NETWORK_TIMEOUT_MS) falls back to the precache shell
 *      instead of hanging — and the late stall response never renders.
 *
 * Runs its own origin server on :5177. Zero page errors expected.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { finish, isBenignPageError } from "./verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const spaDir = resolve(here, "..");
const DIST = resolve(spaDir, "../sidecar/public");
const PORT = 5177;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = resolve(spaDir, "../../docs/local/screenshots/pwa");
const MARKER = "shell-nonce";

/* ---- chrome discovery (the CI-image convention) ---- */
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cacheRoot =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    join(process.env.HOME ?? "/root", ".cache", "ms-playwright");
  for (const entry of readdirSync(cacheRoot)) {
    if (!entry.startsWith("chromium-")) continue;
    for (const arch of [
      "chrome-linux64",
      "chrome-linux",
      "chrome-linux-arm64",
    ]) {
      try {
        readdirSync(join(cacheRoot, entry, arch));
        return join(cacheRoot, entry, arch, "chrome");
      } catch {
        /* next */
      }
    }
  }
  throw new Error("no chrome");
}

/* ---- the mock build (self-contained, like offline-body-check) ---- */
const build = spawnSync("pnpm", ["exec", "vp", "build", "--logLevel", "warn"], {
  cwd: spaDir,
  env: { ...process.env, VITE_BACKEND: "mock" },
  stdio: "inherit",
  timeout: 300_000,
});
if (build.status !== 0) {
  console.error("BUILD FAILED");
  process.exit(1);
}

/* ---- the simulated proxy origin ---- */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};
const indexHtml = readFileSync(join(DIST, "index.html"), "utf8");
let nonce = 0;

const origin = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, BASE).pathname);
  if (path === "/login") {
    res.writeHead(200, { "content-type": MIME[".html"] });
    res.end(
      '<html><body data-testid="access-login"><p>Sign in to continue</p></body></html>',
    );
    return;
  }
  if (path === "/protected") {
    res.writeHead(302, { location: "/login" });
    res.end();
    return;
  }
  if (path === "/stall") {
    // Headers only after 30 s — far beyond the worker's 10 s navigation
    // timeout (keep the two in sync). If the timeout regresses, this
    // body renders at 30 s and step 5's elapsed/mount assertions fail.
    res.on("error", () => {});
    const timer = setTimeout(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { "content-type": MIME[".html"] });
        res.end(
          '<html><body data-testid="stall-responded">too late</body></html>',
        );
      }
    }, 30_000);
    timer.unref?.();
    return;
  }
  const target = normalize(join(DIST, path === "/" ? "index.html" : path));
  if (!target.startsWith(DIST) || !statSyncSafe(target)) {
    res.writeHead(404).end("not found");
    return;
  }
  if (target.endsWith("index.html")) {
    // A per-request nonce PROVES which copy rendered: the first load has
    // nonce 1; a network-first reload must show 2, 3, … — the old
    // CacheFirst shell would repeat 1 forever.
    nonce += 1;
    res.writeHead(200, {
      "content-type": MIME[".html"],
      "cache-control": "no-cache",
    });
    res.end(
      indexHtml.replace(
        "</head>",
        `<meta name="${MARKER}" content="${nonce}"></head>`,
      ),
    );
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[extname(target)] ?? "application/octet-stream",
  });
  res.end(readFileSync(target));
});
function statSyncSafe(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
await new Promise((up) => origin.listen(PORT, "127.0.0.1", up));
process.on("exit", () => origin.close());

const result = { steps: {}, errors: [] };
const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
});
const page = await context.newPage();
page.on("pageerror", (err) => {
  if (!isBenignPageError(String(err)))
    result.errors.push(String(err).slice(0, 140));
});

/* ---- 1. install + control ---- */
await page.goto(BASE, { waitUntil: "networkidle" });
let controlled = false;
for (let attempt = 0; attempt < 3 && !controlled; attempt++) {
  try {
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
      {
        timeout: attempt === 0 ? 30_000 : 15_000,
      },
    );
    controlled = true;
  } catch {
    if (attempt < 2) await page.reload({ waitUntil: "networkidle" });
  }
}
if (!controlled) {
  console.error("SW NEVER CONTROLLED THE PAGE");
  process.exit(1);
}
result.steps.swControlsPage = true;
await page.waitForFunction(
  () => navigator.serviceWorker.ready.then(() => true),
  {
    timeout: 30_000,
  },
);

const nonceOf = () =>
  page
    .locator(`meta[name="${MARKER}"]`)
    .getAttribute("content")
    .then((v) => Number(v))
    .catch(() => 0);

/* ---- 2. controlled reload = fresh copy from the network ---- */
const firstNonce = await nonceOf();
await page.reload({ waitUntil: "networkidle" });
const secondNonce = await nonceOf();
// A nonce AT ALL proves the network answered (the precached shell has
// none — that's what offlineShellBoots relies on); strictly later proves
// the reload fetched fresh rather than replaying the first copy. (It is
// not always exactly +1: Chrome's manifest start_url probe is itself a
// navigation and consumes one.)
result.steps.reloadServedFresh = firstNonce >= 1 && secondNonce > firstNonce;

/* ---- 3. THE mask regression: a 302 to the login page must render ---- */
await page.goto(`${BASE}/protected`, { waitUntil: "load" });
const loginShown = await page
  .waitForSelector('[data-testid="access-login"]', { timeout: 15_000 })
  .then(() => true)
  .catch(async () => {
    const html = await page.content().catch(() => "");
    console.log("[sw-nav] login NOT rendered; html head:", html.slice(0, 220));
    return false;
  });
result.steps.loginRedirectRenders = loginShown;
await page
  .screenshot({ path: join(SHOTS, "sw-login-not-masked.png") })
  .catch(() => {});

/* ---- 4. offline: the precache still boots the shell ----
 * The fallback serves the PRECACHED index.html — it carries no nonce
 * (only live answers do), so the assertion is "the app mounted". */
await context.setOffline(true);
const deepLink = `${BASE}/f/registrar/token/m-1`;
await page.goto(deepLink, { waitUntil: "domcontentloaded" }).catch(() => {});
const shellOffline = await page
  .waitForFunction(
    () => (document.querySelector("#app")?.children.length ?? 0) > 0,
    { timeout: 15_000 },
  )
  .then(() => true)
  .catch(async () => {
    const dump = await page
      .evaluate(() => ({
        url: location.href,
        readyState: document.readyState,
        appChildren: document.querySelector("#app")?.children.length ?? 0,
        bodyHead: (document.body?.textContent ?? "").slice(0, 200),
      }))
      .catch((e) => ({ err: String(e) }));
    console.log("[sw-nav] offline boot state:", JSON.stringify(dump));
    return false;
  });
result.steps.offlineShellBoots = shellOffline;
await context.setOffline(false);

/* ---- 5. stalled network: the navigation timeout falls back ----
 * /stall sends headers only at 30 s. With the timeout the precached
 * shell mounts at ~10 s; without it the page hangs on the stall (its
 * late body has no #app, so the mount assertion below cannot pass,
 * and the elapsed check proves the fallback beat the stall answer). */
const stallStart = Date.now();
await page
  .goto(`${BASE}/stall`, { waitUntil: "domcontentloaded", timeout: 45_000 })
  .catch(() => {});
const stallShellBoots = await page
  .waitForFunction(
    () => (document.querySelector("#app")?.children.length ?? 0) > 0,
    { timeout: 30_000 },
  )
  .then(() => true)
  .catch(async () => {
    const dump = await page
      .evaluate(() => ({
        url: location.href,
        readyState: document.readyState,
        appChildren: document.querySelector("#app")?.children.length ?? 0,
        bodyHead: (document.body?.textContent ?? "").slice(0, 200),
      }))
      .catch((e) => ({ err: String(e) }));
    console.log("[sw-nav] stalled-navigation state:", JSON.stringify(dump));
    return false;
  });
const stallElapsedMs = Date.now() - stallStart;
const stallResponded = await page
  .locator('[data-testid="stall-responded"]')
  .count()
  .catch(() => 0);
console.log(
  `[sw-nav] stalled navigation settled after ${stallElapsedMs}ms (stall answer due at 30000ms)`,
);
result.steps.stalledNavigationFallsBack =
  stallShellBoots && stallElapsedMs < 30_000 && stallResponded === 0;
await page
  .screenshot({ path: join(SHOTS, "sw-stall-fallback.png") })
  .catch(() => {});

finish("sw-navigation-check", result);
await browser.close();
process.exit(process.exitCode ?? 0);
