/* The P1–P5 polish pass's visual verification set (docs/local, gitignored):
 * 1440×900, 900×1000 and 390×844 — light + dark — across list, reader,
 * composer, search, settings, select mode and the phone reader.
 * Env: SHOTS_BASE_URL default http://127.0.0.1:5173 (vite dev, mock). */
import { mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const base = process.env.SHOTS_BASE_URL ?? "http://127.0.0.1:5173";
const out = resolve(here, "../../docs/local/screenshots/ux-polish");
mkdirSync(out, { recursive: true });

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
  throw new Error("No cached Playwright chromium found.");
}

const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

async function boot(context, width, height, dark) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height });
  await page.addInitScript((isDark) => {
    const snap = JSON.parse(
      localStorage.getItem("letterfold.settings") ?? "{}",
    );
    snap.themeId = isDark ? "letterfold-dark" : "letterfold-light";
    localStorage.setItem("letterfold.settings", JSON.stringify(snap));
  }, dark);
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  await page.waitForTimeout(600);
  return page;
}

async function openReader(page) {
  await page
    .locator('[aria-label="Messages"] [role=option]', {
      hasText: "Logo refresh",
    })
    .first()
    .click();
  await page.waitForFunction(
    () => {
      const heading = document.querySelector("article.record-sheet h2");
      return (
        heading !== null && (heading.textContent ?? "").includes("Logo refresh")
      );
    },
    { timeout: 15_000 },
  );
  await page.waitForTimeout(400);
}

try {
  for (const dark of [false, true]) {
    const scheme = dark ? "dark" : "light";

    // 1440×900
    const d = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const dp = await boot(d, 1440, 900, dark);
    await dp.screenshot({ path: join(out, `${scheme}-1440-list.png`) });
    // the View menu (2026-12-10 part 2): display controls + remaining filters
    await dp.click('[data-testid="view-menu"]').catch(() => {});
    await dp.waitForTimeout(400);
    await dp.screenshot({ path: join(out, `${scheme}-1440-viewmenu.png`) });
    await dp.keyboard.press("Escape");
    await dp.waitForTimeout(250);
    await openReader(dp);
    await dp.screenshot({ path: join(out, `${scheme}-1440-reader.png`) });
    // select mode (the head selection toggle — nothing checked yet)
    await dp
      .locator('[data-testid="select-mode-toggle"]')
      .click()
      .catch(() => {});
    await dp
      .locator('[aria-label="Messages"] [role=option] input[type=checkbox]')
      .nth(1)
      .click()
      .catch(() => {});
    await dp.waitForTimeout(400);
    await dp.screenshot({ path: join(out, `${scheme}-1440-select.png`) });
    await dp.click('button[aria-label="Leave selection mode"]').catch(() => {});
    await dp.waitForTimeout(300);
    // search
    await dp.fill("#letterfold-search", "rechnung");
    await dp.waitForTimeout(900);
    await dp.screenshot({ path: join(out, `${scheme}-1440-search.png`) });
    await dp.fill("#letterfold-search", "");
    // composer (blur the search field first — "c" must reach the app, not the query)
    await dp.fill("#letterfold-search", "");
    await dp.click('[data-testid="register-head"] h2');
    await dp.keyboard.press("c");
    await dp.waitForSelector('[aria-label="Drafts composer"]', {
      timeout: 10_000,
    });
    await dp.waitForTimeout(600);
    await dp.screenshot({ path: join(out, `${scheme}-1440-composer.png`) });
    await dp.keyboard.press("Escape");
    await dp.waitForTimeout(400);
    // settings
    await dp.click('button[aria-label="Settings"]').catch(() => {});
    await dp.waitForTimeout(700);
    await dp.screenshot({ path: join(out, `${scheme}-1440-settings.png`) });
    await d.close();

    // 900×1000 (tablet)
    const t = await browser.newContext({
      viewport: { width: 900, height: 1000 },
    });
    const tp = await boot(t, 900, 1000, dark);
    await tp.screenshot({ path: join(out, `${scheme}-900-list.png`) });
    await openReader(tp);
    await tp.screenshot({ path: join(out, `${scheme}-900-reader.png`) });
    await t.close();

    // 390×844 (phone)
    const m = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mp = await boot(m, 390, 844, dark);
    await mp.screenshot({ path: join(out, `${scheme}-390-list.png`) });
    // phone View menu + select-mode batch bar (2026-12-10 part 2)
    await mp.click('[data-testid="view-menu"]').catch(() => {});
    await mp.waitForTimeout(400);
    await mp.screenshot({ path: join(out, `${scheme}-390-viewmenu.png`) });
    await mp.keyboard.press("Escape");
    await mp.waitForTimeout(250);
    await mp
      .locator('[data-testid="select-mode-toggle"]')
      .click()
      .catch(() => {});
    await mp.waitForTimeout(400);
    await mp.screenshot({ path: join(out, `${scheme}-390-select.png`) });
    await mp.click('button[aria-label="Leave selection mode"]').catch(() => {});
    await mp.waitForTimeout(250);
    await openReader(mp);
    await mp.waitForTimeout(300);
    await mp.screenshot({ path: join(out, `${scheme}-390-reader.png`) });
    await m.close();
  }
  console.log("wrote the ux-polish set to", out);
} finally {
  await browser.close();
}
