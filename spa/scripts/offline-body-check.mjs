/* Tier 4 WP 4.5: the offline body cache — the REAL workbox path.
 *
 * Builds the SPA in mock mode (VITE_BACKEND=mock — process env beats
 * .env.production), previews it with the gated /api/message fixture
 * middleware (LETTERFOLD_MESSAGE_FIXTURE=1 — see vite.config.ts; the REAL
 * route lives in the sidecar), then:
 *   1. enables the offline opt-in (Settings → Privacy),
 *   2. opens a record → the app fetches GET /api/message → the SW's
 *      CacheFirst runtime cache stores it,
 *   3. goes OFFLINE (context.setOffline) and reloads — the deep link
 *      restores the record and the SW serves the body from the cache.
 *
 * Runs its own preview server on :5176 (no /api proxy — a production
 * preview never touches a sidecar). Zero page errors expected.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { finish, isBenignPageError } from "./verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const spaDir = resolve(here, "..");
const PORT = 5176;
const BASE = `http://localhost:${PORT}`;
const SHOTS = resolve(spaDir, "../../docs/local/screenshots/tier4");
mkdirSync(SHOTS, { recursive: true });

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

const result = { steps: {}, errors: [] };

/* ---- the hang guard (CI incident 2026-12-05): a page.evaluate(async…)
 * has NO default timeout in Playwright — one stalled caches.open on a
 * cold runner hung this harness for 1.5h+ (the job's own 6h kill was the
 * only backstop). Every phase below runs under this watchdog; the phase
 * log line names the culprit if one ever stalls again. ---- */
const HANG_MS = 120_000;
async function phase(name, fn) {
  console.log(`[offline-check] phase: ${name}`);
  let timer;
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`phase "${name}" hung > ${HANG_MS / 1000}s`)),
      HANG_MS,
    );
  });
  try {
    return await Promise.race([fn(), watchdog]);
  } finally {
    clearTimeout(timer);
  }
}

/* ---- build (mock backend into the production bundle) ---- */
console.log("building spa (mock + fixture)…");
const build = spawnSync("pnpm", ["exec", "vp", "build", "--logLevel", "warn"], {
  cwd: spaDir,
  env: {
    ...process.env,
    VITE_BACKEND: "mock",
    LETTERFOLD_MESSAGE_FIXTURE: "1",
  },
  stdio: "inherit",
  timeout: 300_000,
});
if (build.status !== 0) {
  console.error("BUILD FAILED");
  process.exit(1);
}

/* ---- preview (fixture middleware answers GET /api/message) ----
 * Spawned via node + vite's real JS entry with `detached: true` so the
 * child gets its own process GROUP — the exit handler kills the whole
 * group (pnpm exec → vite → esbuild would otherwise orphan vite, whose
 * open stdio pipes keep the CI step alive forever; that was the 1.5h+
 * stall: the script finished, the pipes never closed). stdio stays
 * piped for diagnostics, but the pipes are also explicitly destroyed
 * on exit — a CI step ends only when its output streams close. */
const preview = spawn(
  "pnpm",
  [
    "exec",
    "vp",
    "preview",
    "--host",
    "127.0.0.1",
    "--port",
    String(PORT),
    "--strictPort",
  ],
  {
    cwd: spaDir,
    env: { ...process.env, LETTERFOLD_MESSAGE_FIXTURE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  },
);
preview.on("exit", (code) => {
  if (code && code !== 0) console.error("preview exited", code);
});
function killPreviewGroup() {
  if (preview.pid === undefined) return;
  try {
    if (process.platform === "win32") preview.kill();
    else process.kill(-preview.pid, "SIGTERM"); // negative pid = the group
  } catch {
    /* already gone */
  }
  // destroy the pipes too — an open stream keeps the step alive even
  // after every process in the group is dead
  for (const stream of [preview.stdout, preview.stderr]) stream?.destroy();
}
process.on("exit", killPreviewGroup);
process.on("SIGINT", () => {
  killPreviewGroup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  killPreviewGroup();
  process.exit(143);
});

let up = false;
for (let i = 0; i < 40 && !up; i++) {
  up = await fetch(BASE)
    .then((r) => r.ok)
    .catch(() => false);
  if (!up) await new Promise((r) => setTimeout(r, 500));
}
if (!up) {
  console.error("PREVIEW DID NOT START");
  process.exit(1);
}
console.log("preview up on", BASE);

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

// First load registers the SW; wait until it CONTROLS the page (a
// client-side fetch only rides the runtime cache once claimed). CI saw
// this window outrun a plain 30s wait, so: poll patiently, try one
// reload (the classic register→reload→claim dance), and on final failure
// dump WHY (registration states + sw.js answer) instead of a bare timeout.
await page.goto(BASE, { waitUntil: "networkidle" });
let controlled = false;
for (let attempt = 0; attempt < 3 && !controlled; attempt++) {
  try {
    await page.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
      { timeout: attempt === 0 ? 30_000 : 15_000 },
    );
    controlled = true;
  } catch {
    if (attempt < 2) await page.reload({ waitUntil: "networkidle" });
  }
}
if (!controlled) {
  const diagnosis = await page.evaluate(async () => {
    const regs = await navigator.serviceWorker.getRegistrations();
    const sw = await fetch("/sw.js")
      .then(async (r) => ({
        code: r.status,
        type: r.headers.get("content-type"),
        bytes: (await r.text()).length,
      }))
      .catch((e) => ({ err: String(e) }));
    return {
      registrations: regs.map((r) => ({
        scope: r.scope,
        installing: r.installing?.state ?? null,
        waiting: r.waiting?.state ?? null,
        active: r.active?.state ?? null,
      })),
      sw,
    };
  });
  console.error("SW NEVER CONTROLLED THE PAGE:", JSON.stringify(diagnosis));
  process.exit(1);
}
result.steps.swControlsPage = true;

// Enable the offline opt-in before anything opens (persisted like the
// real setting; the reload applies it before the first record read).
await page.evaluate(() => {
  const settings = JSON.parse(
    localStorage.getItem("letterfold.settings") ?? "{}",
  );
  localStorage.setItem(
    "letterfold.settings",
    JSON.stringify({ ...settings, offlineBodyCache: true }),
  );
});
await page.reload({ waitUntil: "networkidle" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 30_000,
});
await page.waitForFunction(() => navigator.serviceWorker.controller !== null, {
  timeout: 30_000,
});

// Open the first non-draft row → getMessage rides the GET route → cached.
const rows = await page.$$('[aria-label="Messages"] [role=option]');
let opened = false;
for (let i = 0; i < Math.min(rows.length, 6); i++) {
  const label = ((await rows[i].textContent()) ?? "").trim();
  if (label.startsWith("To: ")) continue;
  await rows[i].click();
  opened = await page
    .waitForSelector("article.record-sheet", { timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (opened) break;
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(300);
}
result.steps.recordOpenedOnline = opened;

// The route is the deep link /f/<token>/<id>; keep it for the offline boot.
const deepLink = new URL(page.url()).pathname;
result.steps.deepLinkShape = /^\/f\/[0-9a-z]{8}\/[^/]+$/.test(deepLink);

// The runtime cache must now hold the body — but NO pre-phase wait here
// (review fix, CodeRabbit): a hard waitForFunction rejects before the
// cache-inspect phase can run, making its poll timeline and the
// CACHE INSPECT EMPTY dumps unreachable exactly when they matter. The
// guarded poll below checks the same condition and records the timeline
// + page state itself.
const cacheUrls = await phase("cache-inspect", async () => {
  // poll with a timeline: CI once saw the entry appear (waitForFunction
  // passed) and vanish by the first inspect — if that repeats, the
  // samples below name the exact window
  const samples = [];
  let urls = [];
  const start = Date.now();
  while (Date.now() - start < 30_000) {
    const state = await page.evaluate(async () => {
      const cache = await caches.open("letterfold-message-bodies");
      const keys = await cache.keys();
      return { keys: keys.length, url: keys[0]?.url ?? null };
    });
    samples.push({ t: Date.now() - start, ...state });
    if (state.keys >= 1) {
      urls = await page.evaluate(async () => {
        const cache = await caches.open("letterfold-message-bodies");
        return (await cache.keys()).map((r) => r.url);
      });
      break;
    }
    await page.waitForTimeout(500);
  }
  if (urls.length === 0) {
    const diagnosis = await page.evaluate(async () => {
      const names = await caches.keys();
      const controller = navigator.serviceWorker.controller?.scriptURL ?? null;
      const bodyCache = await caches.open("letterfold-message-bodies");
      return {
        names,
        controller,
        bodyCacheKeys: (await bodyCache.keys()).length,
      };
    });
    console.error(
      "CACHE INSPECT EMPTY — poll timeline:",
      JSON.stringify(samples),
    );
    console.error(
      "CACHE INSPECT EMPTY — page state:",
      JSON.stringify(diagnosis),
    );
  }
  return urls;
});
result.steps.cacheEntryStored = cacheUrls.length >= 1;
result.steps.cacheUrlShape = cacheUrls.every(
  (u) => u.includes("/api/message?folder=") && u.includes("id="),
);

/* ---- the negative case (review fix A2): a tool FAILURE answers 502 and
 * the CacheFirst runtime cache must NOT store it — the fixture answers 502
 * {ok:false} for any id containing "fail". Fetch the failing body through
 * the SW, then prove the cache grew by ZERO entries and the app surfaced
 * the error instead of caching it. */
const cacheCountBefore = cacheUrls.length;
await phase("failure-fetch", () =>
  page.evaluate(async () => {
    await fetch("/api/message?folder=imap://fixture%2Ffail/INBOX&id=fail-1", {
      cache: "no-store",
    }).catch(() => {});
  }),
);
const failureProbe = await phase("failure-probe", async () =>
  page.evaluate(async (before) => {
    const cache = await caches.open("letterfold-message-bodies");
    const urls = (await cache.keys()).map((r) => r.url);
    return {
      count: urls.length,
      poisoned: urls.some((u) => u.includes("id=fail-1")),
      beforeCount: before,
    };
  }, cacheCountBefore),
);
result.steps.failureNotCached =
  failureProbe.count === cacheCountBefore && !failureProbe.poisoned;

/* ---- offline replay ---- */
await context.setOffline(true);
await page.goto(deepLink, { waitUntil: "domcontentloaded" }).catch(() => {});
await page
  .waitForSelector("article.record-sheet", { timeout: 30_000 })
  .catch(() => {});
result.steps.offlineReaderRestores = await phase("offline-replay-probe", () =>
  page.evaluate(() => {
    const sheet = document.querySelector("article.record-sheet");
    return (
      sheet !== null &&
      (sheet.textContent ?? "").includes("Offline replay record")
    );
  }),
);
await page.screenshot({ path: join(SHOTS, "45-offline-replay.png") });

// Back online for the record.
await context.setOffline(false);
result.steps.errorsCount = result.errors.length;
// The verdict (shared contract, review fix — the old filter missed
// string/undefined failure markers; all steps here are booleans).
finish("offline-body-check", result, { info: ["errorsCount"] });
await browser.close();
preview.kill("SIGTERM");
