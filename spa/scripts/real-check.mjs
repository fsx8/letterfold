/* One-off: real-mode check — production SPA against the live sidecar. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { finishCritical } from "./verdict.mjs";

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

const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ["--no-sandbox"],
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
});
const page = await context.newPage();

const BASE = process.env.LETTERFOLD_BASE ?? "http://thunderbird:8942";
const result = {
  url: BASE,
  accountsSeen: [],
  rowsRendered: false,
  folioUnread: null,
  errors: [],
};
page.on("pageerror", (err) => result.errors.push(String(err).slice(0, 120)));

await page.goto(BASE, { waitUntil: "domcontentloaded" });

// Real accounts render in the rail (first identity name or email).
try {
  await page.waitForFunction(
    () => document.querySelectorAll("aside button").length >= 3,
    { timeout: 20_000 },
  );
  result.accountsSeen = await page.$$eval("aside button span.truncate", (els) =>
    els
      .map((e) => e.textContent?.trim())
      .filter(Boolean)
      .slice(0, 8),
  );
} catch (err) {
  result.errors.push("sidebar wait failed: " + String(err).slice(0, 80));
}

// Real message rows arrive (search across ~10k headers can take a while).
try {
  await page.waitForFunction(
    () => document.querySelectorAll("[role=option]").length > 0,
    { timeout: 40_000 },
  );
  result.rowsRendered = true;
  result.rowCount = await page.$$eval("[role=option]", (els) => els.length);
} catch (err) {
  result.errors.push("rows wait failed: " + String(err).slice(0, 80));
}

// The rail's All-mail row shows the real unread tally (the header pill
// was retired 2026-12-10; the rail is the tally's home).
try {
  const folio = await page.waitForFunction(
    () => {
      const btn = [...document.querySelectorAll("aside button")].find((b) =>
        (b.textContent ?? "").trim().startsWith("All mail"),
      );
      const el = btn?.querySelector("span.tabular");
      return el && Number(el.textContent?.replace(/\D/g, "")) > 0
        ? el.textContent
        : null;
    },
    { timeout: 15_000 },
  );
  result.folioUnread = await folio.evaluate((el) => el.textContent);
} catch {
  result.folioUnread = null;
}

// WP 1.9: one read-only getRecentMessages probe — the recents digest the
// SPA calls after a lastVisit exists (shape + row sanity, never content).
try {
  const probe = await page.evaluate(async () => {
    const response = await fetch("/api/tools/call", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "getRecentMessages",
        arguments: {
          daysBack: 3,
          maxResults: 5,
          fields: ["date", "subject", "read"],
        },
      }),
    });
    const payload = await response.json();
    const rows = Array.isArray(payload?.data?.messages)
      ? payload.data.messages
      : [];
    return {
      ok: payload.ok === true,
      rows: rows.length,
      rowShape: rows[0] ? Object.keys(rows[0]).sort() : [],
      newestFirst: rows.every(
        (r, i) => i === 0 || String(rows[i - 1].date) >= String(r.date),
      ),
    };
  });
  result.recentDigestProbe = probe;
} catch (err) {
  result.errors.push("digest probe failed: " + String(err).slice(0, 80));
}

/* ---- Tier 2 L3 smoke: 2.1 deep-link restore against real folder URIs,
 * 2.11/2.12 happy-path banner absence, 2.18 addon accepts addressBookId.
 * READ-ONLY: getMessage/searchContacts probes only, no writes. ---- */
try {
  // 2.12/2.11: the connection + arrival banners stay absent in the happy path
  result["2.12.bannerAbsent"] =
    (await page.$$eval(
      '[data-testid="connection-banner"]',
      (els) => els.length,
    )) === 0;
  result["2.11.bannerAbsent"] =
    (await page.$$eval(
      '[data-testid="arrival-banner"]',
      (els) => els.length,
    )) === 0;

  // 2.1: open the first real row → /f/<token>/<id> → reload restores the reader
  const firstRow = page.locator("[data-row-id]").first();
  await firstRow.click();
  await page.waitForSelector("article.record-sheet", { timeout: 15_000 });
  result["2.1.messageUrlShape"] = /^\/f\/[0-9a-z]{8}\/.+/.test(
    new URL(page.url()).pathname,
  );
  const messageUrl = page.url();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("article.record-sheet", { timeout: 20_000 });
  result["2.1.reloadRestores"] = page.url() === messageUrl;
  await page.goBack();
  await page.waitForTimeout(800);
  result["2.1.backClears"] =
    (await page.evaluate(() =>
      document.querySelector(
        '[aria-label="Messages"] [role=option][aria-selected="true"]',
      ),
    )) === null;

  // 2.18: the addon answers searchContacts WITH the addressBookId arg —
  // probed through the contacts view: pinning a book re-runs the search
  // through the seam with the third argument (read-only).
  await page.getByRole("tab", { name: "Contacts" }).first().click();
  await page.waitForTimeout(1_500);
  const chip = page
    .locator("button[aria-pressed]", {
      hasText: /Collected|Personal|Colleagues/i,
    })
    .first();
  if ((await chip.count()) > 0) {
    await chip.click();
    await page.waitForTimeout(1_500);
    const rows = await page.$$eval(
      '[aria-label="Contacts"] [role=option]',
      (els) => els.length,
    );
    result["2.18.addressBookIdAccepted"] = rows > 0;
  } else {
    result["2.18.addressBookIdAccepted"] =
      "single-book sidecar — chip row hidden (nothing to pin)";
  }
} catch (err) {
  result.errors.push("tier2 smoke: " + String(err).slice(0, 120));
}

await page.screenshot({ path: "../docs/local/screenshots/real-desktop.png" });
// The honest real-mode verdict (review fix): non-zero on page errors or a
// failed critical step. Conservative by design — `rowsRendered` is the one
// hard gate; the rail tally and the digest probe degrade honestly (a
// tally at zero, or a single-book sidecar, are legitimate states).
finishCritical("real-check", result, {
  critical: [
    "rowsRendered",
    "2.12.bannerAbsent",
    "2.11.bannerAbsent",
    "2.1.messageUrlShape",
    "2.1.reloadRestores",
  ],
});
await browser.close();
