/* Round-2 verification: theme system, settings page, account labels,
 * persistence — production build against the live sidecar. */
import { readdirSync } from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { finishCritical } from "./verdict.mjs";

const BASE = process.env.LETTERFOLD_BASE ?? "http://thunderbird:8942";
const SHOTS = "../docs/local/screenshots/settings";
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
  throw new Error("no chrome in playwright cache");
}

const result = {
  health: null,
  deepLink: null,
  gearNavigation: null,
  themeSwitch: {},
  labelMode: {},
  persistence: {},
  sseFolio: null,
  screenshots: [],
  errors: [],
};

const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
});
const page = await context.newPage();
page.on("pageerror", (err) =>
  result.errors.push("pageerror: " + String(err).slice(0, 160)),
);

async function themeColors() {
  return page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return {
      dataTheme: document.documentElement.dataset.theme,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      primary: style.getPropertyValue("--color-primary").trim(),
      base100: style.getPropertyValue("--color-base-100").trim(),
    };
  });
}

async function railLabels() {
  // the real sidecar's account/folder enumeration takes seconds — wait for it
  await page.waitForFunction(
    () =>
      document.querySelectorAll("aside div.mt-3 button span.truncate").length >=
      3,
    { timeout: 45_000 },
  );
  return page.$$eval("aside div.mt-3 button span.truncate", (els) =>
    els.map((e) => e.textContent?.trim()).filter(Boolean),
  );
}

function shot(name) {
  result.screenshots.push(`${SHOTS}/${name}`);
  return page.screenshot({ path: join(SHOTS, name) });
}

// ---- 0. sidecar health ----
const healthRes = await fetch(`${BASE}/api/health`);
result.health = { status: healthRes.status, body: await healthRes.json() };

// ---- 0b. WP 4.7: ops/status honesty — the health answer's shape and the
// Settings surfaces that render it (feed status, cache widget, version).
// Asserting SHAPE, not values (latencies and cache contents vary).
result.opsStatus = {};
result.opsStatus.healthVersion = /^\d+\.\d+\.\d+/.test(
  String(result.health.body?.version ?? ""),
);
result.opsStatus.healthImageTag =
  typeof result.health.body?.imageTag === "string" &&
  result.health.body.imageTag.length > 0;
result.opsStatus.cacheAnswer = null;
try {
  const cacheRes = await fetch(`${BASE}/api/cache`);
  const cacheJson = await cacheRes.json();
  result.opsStatus.cacheAnswer =
    cacheJson?.ok === true &&
    typeof cacheJson.size === "number" &&
    Array.isArray(cacheJson.entries) &&
    cacheJson.entries.every(
      (e) => typeof e.tool === "string" && typeof e.ageMs === "number",
    );
} catch (err) {
  result.errors.push("cache fetch: " + String(err).slice(0, 120));
}

// ---- 1. deep link /settings (SPA fallback + routed view) ----
await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('section[aria-label="Settings"] h2');
result.deepLink = {
  url: page.url(),
  heading: await page.textContent('section[aria-label="Settings"] h2'),
  dataTheme: await page.evaluate(() => document.documentElement.dataset.theme),
};
await shot("settings-desktop-letterfold-light.png");

// ---- 1b. P5 item 19 (2026-12 polish): Appearance renders EXPANDED like
// its siblings — the theme picker is visible with no toggle ----
result.appearanceGroup = {
  expandedByDefault: await page.isVisible(
    '[data-testid="appearance-group"] fieldset',
  ),
};

// ---- 2. theme switching: data-theme + visibly different computed colors ----
result.themeSwitch.before = await themeColors();

await page
  .locator('section[aria-label="Settings"] button', {
    hasText: "Letterfold Night",
  })
  .first()
  .click();
await page.waitForTimeout(250);
result.themeSwitch.letterfoldDark = await themeColors();
await shot("settings-letterfold-dark.png");

// part 3: the 30+ palettes hide behind "More themes" — open it first
await page.locator('[data-testid="more-themes-toggle"]').first().click();
await page.waitForTimeout(250);
await page
  .locator('section[aria-label="Settings"] button', { hasText: "Cupcake" })
  .first()
  .click();
await page.waitForTimeout(250);
result.themeSwitch.builtinCupcake = await themeColors();
await shot("settings-builtin-cupcake.png");

result.themeSwitch.distinct =
  result.themeSwitch.letterfoldDark.primary !==
    result.themeSwitch.before.primary &&
  result.themeSwitch.builtinCupcake.primary !==
    result.themeSwitch.letterfoldDark.primary &&
  result.themeSwitch.letterfoldDark.dataTheme === "letterfold-dark" &&
  result.themeSwitch.builtinCupcake.dataTheme === "cupcake";

// ---- 3. account label mode (default email → identity), while cupcake is active ----
result.labelMode.emailLabels = await railLabels();
await page.click(
  'input[name="letterfold-account-label-mode"][value="identity"]',
  {
    force: true,
  },
);
await page.waitForTimeout(250);
result.labelMode.identityLabels = await railLabels();
result.labelMode.changed =
  JSON.stringify(result.labelMode.emailLabels) !==
    JSON.stringify(result.labelMode.identityLabels) &&
  result.labelMode.identityLabels.length > 0;
// duplicate detection: identity names collide, emails do not
const dupes = (arr) => arr.length - new Set(arr).size;
result.labelMode.duplicatesEmail = dupes(result.labelMode.emailLabels);
result.labelMode.duplicatesIdentity = dupes(result.labelMode.identityLabels);
await shot("settings-labels-identity.png");

// ---- 4. persistence across reload (cupcake + identity labels still active) ----
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector('section[aria-label="Settings"] h2');
await page.waitForTimeout(300);
await page.waitForTimeout(200);
result.persistence = {
  dataThemeAfterReload: await page.evaluate(
    () => document.documentElement.dataset.theme,
  ),
  stored: await page.evaluate(() =>
    localStorage.getItem("letterfold.settings"),
  ),
  labelsAfterReload: await railLabels(),
};
result.persistence.themePersisted =
  result.persistence.dataThemeAfterReload === "cupcake";
result.persistence.labelsPersisted =
  JSON.stringify(result.persistence.labelsAfterReload) ===
  JSON.stringify(result.labelMode.identityLabels);

// ---- 5. gear navigation + restore defaults ----
await page.click('header button[aria-label="Settings"]');
await page.waitForTimeout(200);
result.gearNavigation = {
  url: page.url(),
  heading: await page.textContent('section[aria-label="Settings"] h2'),
};

// restore: Letterfold Day + email labels. The rail switcher holds only
// Mail / Contacts / Agenda (no Settings tab — P3 item 11, kept by the
// 2026-12-10 overhaul); Settings is reached via the header gear.
await page
  .locator('section[aria-label="Settings"] button', {
    hasText: "Letterfold Day",
  })
  .first()
  .click();
await page.click('input[name="letterfold-account-label-mode"][value="email"]', {
  force: true,
});
const switcherSettings = page.locator('aside [role="tab"]', {
  hasText: "Settings",
});
result.gearNavigation.switcherTabVisible = (await switcherSettings.count()) > 0;
await page.click('header button[aria-label="Settings"]');
await page.waitForTimeout(200);
result.gearNavigation.backToSettingsViaSwitcher = page
  .url()
  .endsWith("/settings");

// ---- 6. inbox in letterfold-light + letterfold-dark (via the TopBar ThemeMenu) ----
await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[role=option]", { timeout: 60_000 });
await page.waitForTimeout(800);
/* the rail All-mail tally (the header folio pill retired 2026-12-10) */
result.railUnreadTally = await page.evaluate(() => {
  const btn = [...document.querySelectorAll("aside button")].find((b) =>
    (b.textContent ?? "").trim().startsWith("All mail"),
  );
  const el = btn?.querySelector("span.tabular");
  return el ? Number(el.textContent?.replace(/\D/g, "")) : null;
});
result.themeSwitch.inboxLight = await themeColors();
await shot("inbox-letterfold-light.png");

await page.click('summary[aria-label="Choose theme"]');
await page.waitForTimeout(250);
await page
  .locator(".dropdown-content button", { hasText: "Letterfold Night" })
  .click();
await page.waitForTimeout(300);
result.themeSwitch.inboxDark = await themeColors();
await shot("inbox-letterfold-dark.png");

// ---- 6.5 WP 4.7: the feed status block + cache widget render against the
// live sidecar (shape, not values). Review #19: they live inside the
// collapsed Diagnostics disclosure — open it first. Scoped to a fresh
// context so the theme churn above can't interfere.
{
  const ctx47 = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const p47 = await ctx47.newPage();
  p47.on("pageerror", (err) =>
    result.errors.push("4.7 pageerror: " + String(err).slice(0, 120)),
  );
  await p47.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  await p47.waitForSelector('[data-testid="diagnostics-summary"]', {
    timeout: 30_000,
  });
  await p47.click('summary[aria-label="Diagnostics — expand or collapse"]');
  await p47.waitForSelector('[data-testid="feed-status"]', { timeout: 30_000 });
  await p47.waitForTimeout(600);
  result.opsStatus.diagnosticsOpens = await p47.isVisible(
    '[data-testid="feed-status"]',
  );
  result.opsStatus.feedStatusText = (
    (await p47.$eval('[data-testid="feed-status"]', (el) => el.textContent)) ??
    ""
  ).trim();
  // the live sidecar's hello announces the 60 s poll cadence, in plain words
  result.opsStatus.feedStatusAnnouncesCadence =
    result.opsStatus.feedStatusText.includes("every 60 s");
  result.opsStatus.cacheWidgetRenders = await p47.isVisible(
    '[data-testid="cache-widget"]',
  );
  result.opsStatus.cacheWidgetText = (
    (await p47.$eval('[data-testid="cache-widget"]', (el) => el.textContent)) ??
    ""
  ).trim();
  result.opsStatus.sidecarVersionRow = (
    (await p47.evaluate(() => document.body.innerText)) ?? ""
  ).includes("Sidecar");
  /* healthy rail footer is quiet (2026-12-10): no permanent cadence line */
  result.opsStatus.railFeedQuiet = !(await p47.isVisible(
    'aside [data-testid="feed-line"]',
  ));
  await ctx47.close();
}

// ---- 7. mobile settings ----
const mobile = await browser.newContext({
  viewport: { width: 390, height: 844 },
});
const mpage = await mobile.newPage();
mpage.on("pageerror", (err) =>
  result.errors.push("mobile pageerror: " + String(err).slice(0, 160)),
);
await mpage.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
await mpage.waitForSelector('section[aria-label="Settings"] h2');
await mpage.waitForTimeout(400);
result.screenshots.push(`${SHOTS}/settings-mobile.png`);
await mpage.screenshot({
  path: join(SHOTS, "settings-mobile.png"),
  fullPage: true,
});
await mobile.close();

console.log(JSON.stringify(result, null, 1));
writeFileSync(join(SHOTS, "result.json"), JSON.stringify(result, null, 1));
// The honest real-mode verdict (review fix): non-zero on page errors or a
// failed critical step. settings-check keeps per-card observations in
// themeSwitch/labelMode/persistence/opsStatus objects — the critical set
// names the booleans that MUST hold on a healthy sidecar.
finishCritical("settings-check", result, {
  critical: [
    "themeSwitch.distinct",
    "labelMode.changed",
    "persistence.themePersisted",
    "persistence.labelsPersisted",
    "opsStatus.healthVersion",
    "opsStatus.healthImageTag",
    "opsStatus.cacheWidgetRenders",
    "opsStatus.railFeedLine",
  ],
});
await browser.close();
