/* One-off: Round-3 Stage 2 — mock-mode regression. The demo register must
 * carry every Stage-2 affordance honestly: keyboard map, saved searches,
 * .eml export + attachment download (fabricated bytes), per-account
 * visibility (rows actually leave the register), guardrail. Dev server on
 * :5174 (VITE_BACKEND=mock is the dev default). */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { finish, isBenignPageError } from "./verdict.mjs";

const BASE = process.env.MOCK_BASE ?? "http://localhost:5174";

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
  acceptDownloads: true,
});
const page = await context.newPage();

const result = { steps: {}, errors: [] };
process.on("uncaughtException", (err) => {
  result.steps.fatal = String(err).slice(0, 200);
  page
    .evaluate(() => ({
      url: location.pathname + location.search,
      registerRows: document.querySelectorAll(
        '[aria-label="Messages"] [role=option]',
      ).length,
      rowTexts: [
        ...document.querySelectorAll('[aria-label="Messages"] [role=option]'),
      ].map((el) => (el.textContent ?? "").trim().slice(0, 40)),
      sheet: !!document.querySelector("article.record-sheet"),
      composer: !!document.querySelector('[aria-label="Drafts composer"]'),
      panel: !!document.querySelector('[data-testid="search-suggest"]'),
      focused:
        document.activeElement?.tagName +
        ":" +
        (document.activeElement?.getAttribute("data-testid") ?? ""),
    }))
    .then((state) => console.error("FATAL-CONTEXT:", JSON.stringify(state)))
    .catch(() => {});
  setTimeout(() => {
    console.log(JSON.stringify(result, null, 1));
    process.exit(1);
  }, 1_200);
});
page.on("pageerror", (err) => {
  if (!isBenignPageError(String(err)))
    result.errors.push(String(err).slice(0, 140));
});
page.on("console", (msg) => {
  if (msg.type() === "error" && !isBenignPageError(msg.text()))
    result.errors.push(`console: ${msg.text().slice(0, 110)}`);
});

await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
result.steps.mockRows = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.length,
);
result.steps.demoLabel = await page.isVisible("text=Demo data");

/* keyboard */
await page.keyboard.press("j");
await page.waitForTimeout(700);
result.steps.kb_selected =
  (await page.$(
    '[aria-label="Messages"] [role=option][aria-selected="true"]',
  )) !== null;
await page.keyboard.press("Escape");
await page.keyboard.press("?");
await page.waitForTimeout(400);
result.steps.shortcutsOverlay = await page.isVisible("text=Keyboard map");
await page.keyboard.press("Escape");

/* saved search */
await page.fill("#letterfold-search", "Rechnung");
await page.waitForTimeout(800);
await page.click('summary[aria-label="Keep this search"]');
// The details' @toggle handler resets the draft name and focuses the
// input — wait for that focus so the fill below can't be wiped by the
// handler landing late (slow CI runners lost this race).
await page.waitForFunction(
  () =>
    document.activeElement?.matches(
      'input[aria-label="Name for the saved search"]',
    ),
  { timeout: 10_000 },
);
await page.fill(
  'input[aria-label="Name for the saved search"]',
  "Demo Rechnungen",
);
await page.click('button:has-text("Keep"):visible');
let savedShown = true;
try {
  await page.waitForSelector('button:has-text("Demo Rechnungen")', {
    timeout: 15_000,
  });
} catch {
  savedShown = false;
  // Diagnose: what does the page think happened?
  result.steps.savedDebug = {
    toasts: await page.$$eval(".toast", (els) =>
      els.map((e) => e.textContent?.trim().slice(0, 80)),
    ),
    asideText: await page
      .$eval("aside", (el) =>
        el.textContent?.replace(/\s+/g, " ").slice(0, 300),
      )
      .catch(() => null),
    popoverOpen: await page
      .$eval(
        'details:has(summary[aria-label="Keep this search"])',
        (el) => el.open,
      )
      .catch(() => null),
    nameValue: await page
      .$eval('input[aria-label="Name for the saved search"]', (el) => el.value)
      .catch(() => null),
    stored: await page.evaluate(() =>
      localStorage.getItem("letterfold.searches"),
    ),
  };
}
result.steps.savedListed = savedShown;
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.waitForSelector('button:has-text("Demo Rechnungen")', {
  timeout: 15_000,
});
result.steps.savedPersisted = await page.isVisible(
  'button:has-text("Demo Rechnungen")',
);
await page.click('button:has-text("Demo Rechnungen")', { button: "right" });
await page.waitForSelector('button:has-text("Demo Rechnungen")', {
  state: "detached",
  timeout: 15_000,
});
result.steps.savedRemoved =
  (await page.locator('button:has-text("Demo Rechnungen")').count()) === 0;
await page.fill("#letterfold-search", "");
await page.waitForTimeout(600);

/* keyboard-only removal (reviewer regression: the ✕ used to be a hover-only
 * span with no tab stop): create a second search, focus the row, Tab to the
 * ✕ (revealed on focus), Enter removes. */
await page.fill("#letterfold-search", "Logo");
await page.waitForTimeout(800);
await page.click('summary[aria-label="Keep this search"]');
await page.waitForFunction(
  () =>
    document.activeElement?.matches(
      'input[aria-label="Name for the saved search"]',
    ),
  { timeout: 10_000 },
);
await page.fill(
  'input[aria-label="Name for the saved search"]',
  "Tastatur Entfernen",
);
await page.click('button:has-text("Keep"):visible');
await page.waitForSelector('button:has-text("Tastatur Entfernen")', {
  timeout: 15_000,
});
const kbRow = page.locator("aside div.group\\/entry", {
  hasText: "Tastatur Entfernen",
});
await kbRow.locator("button").first().focus();
await page.keyboard.press("Tab");
result.steps.kbRemoveFocused = await page.evaluate(() => {
  const el = document.activeElement;
  if (!el || el.getAttribute("aria-label") !== "Remove saved search")
    return { isRemove: false };
  const r = el.getBoundingClientRect();
  return {
    isRemove: true,
    revealed:
      r.width > 0 && r.height > 0 && getComputedStyle(el).opacity !== "0",
  };
});
await page.keyboard.press("Enter");
await kbRow.waitFor({ state: "detached", timeout: 8_000 });
result.steps.kbRemoveWorks =
  (await page
    .locator("aside div.group\\/entry", { hasText: "Tastatur Entfernen" })
    .count()) === 0;
// reset the rail
const kbEntries = await page
  .locator("aside div.group\\/entry button[aria-label='Remove saved search']")
  .count();
for (let i = 0; i < kbEntries; i++) {
  await page
    .locator("aside div.group\\/entry button[aria-label='Remove saved search']")
    .first()
    .click();
  await page.waitForTimeout(300);
}
await page.fill("#letterfold-search", "");
await page.waitForTimeout(600);

/* export .eml (mock raw source). Row 1 may be a draft entry — clicking it
 * opens the composer, not the reader — so walk rows until a mail opens.
 * The export lives in the reader's More-actions kebab since the regroup. */
const rows = await page.$$('[aria-label="Messages"] [role=option]');
for (let i = 0; i < Math.min(rows.length, 6); i++) {
  const label = ((await rows[i].textContent()) ?? "").trim();
  if (label.startsWith("To: ")) continue; // draft row
  await rows[i].click();
  try {
    await page.waitForSelector("article.record-sheet", { timeout: 5_000 });
    break;
  } catch {
    /* next row */
  }
}
const dl = page.waitForEvent("download", { timeout: 20_000 });
await page.click('[aria-label="More actions"]');
await page.click(
  'div[role="menu"][aria-label="More message actions"] button:has-text("Export as .eml")',
);
const eml = await dl;
const emlPath = join(
  "/tmp/opencode",
  `mock-${eml.suggestedFilename().replace(/[^\w.-]/g, "_")}`,
);
await eml.saveAs(emlPath);
const emlText = readFileSync(emlPath).toString("utf-8");
result.steps.mockEml = {
  filename: eml.suggestedFilename(),
  bytes: emlText.length,
  // Honest MIME: a blank line separates headers from body (the fabricated
  // source used to drop it).
  hasHeaders: /^Message-ID:/m.test(emlText) && /Subject:/m.test(emlText),
  hasHeaderBodySeparator: /\r\n\r\n/.test(emlText),
};

/* attachment download (mock bytes) */
const attButton = 'article.record-sheet li button[aria-label^="Download"]';
const hasAtt = (await page.$$eval(attButton, (els) => els.length)) > 0;
if (!hasAtt) {
  // open further rows until one carries attachments (skip draft rows —
  // they open the composer; Escape closes it if one slipped through)
  const candidates = await page.$$('[aria-label="Messages"] [role=option]');
  for (let i = 1; i < Math.min(candidates.length, 9); i++) {
    const label = ((await candidates[i].textContent()) ?? "").trim();
    if (label.startsWith("To: ")) continue;
    await candidates[i]
      .click({ timeout: 5_000 })
      .catch(() => page.keyboard.press("Escape"));
    await page.waitForTimeout(600);
    if ((await page.$$eval(attButton, (els) => els.length)) > 0) break;
  }
}
result.steps.mockAttListed = await page.$$eval(
  "article.record-sheet ul li",
  (els) => els.length,
);
const dl2 = page.waitForEvent("download", { timeout: 20_000 });
await page.click(attButton);
const att = await dl2;
const attPath = join(
  "/tmp/opencode",
  `mock-${att.suggestedFilename().replace(/[^\w.-]/g, "_")}`,
);
await att.saveAs(attPath);
const attBytes = readFileSync(attPath);
result.steps.mockAtt = {
  filename: att.suggestedFilename(),
  bytes: attBytes.length,
  positive: attBytes.length > 0,
};

/* per-account visibility: hide the second account, rows must leave */
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.waitForTimeout(800);
const rowsBefore = await page.evaluate(
  () =>
    document.querySelectorAll('[aria-label="Messages"] [role=option]').length,
);
await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(900);
const labels = await page.$$eval(
  '.card:has(h3:text("Accounts")) label span.font-medium',
  (els) => els.map((e) => e.textContent?.trim()),
);
result.steps.mockAccounts = labels;
// uncheck the FIRST account (uncheck = hide) — it owns most register rows
await page.$$eval('.card:has(h3:text("Accounts")) label input', (els) =>
  els[0]?.click(),
);
await page.waitForTimeout(900);
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.waitForTimeout(900);
const rowsAfter = await page.evaluate(
  () =>
    document.querySelectorAll('[aria-label="Messages"] [role=option]').length,
);
result.steps.mockVisibility = {
  firstLabel: labels[0],
  rowsBefore,
  rowsAfter,
  rowsLeft: rowsAfter < rowsBefore,
};
result.steps.mockRailLacks = await page.evaluate((label) => {
  const rail = document.querySelector("aside");
  return !Array.from(rail.querySelectorAll("button span")).some(
    (s) => s.textContent?.trim() === label,
  );
}, labels[0] ?? "");
// guardrail: hiding the remaining two down to zero must refuse the last one
await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(900);
await page.$$eval('.card:has(h3:text("Accounts")) label input', (els) =>
  els[2]?.click(),
); // hide 3rd (legal: 1 left)
await page.waitForTimeout(400);
await page.$$eval('.card:has(h3:text("Accounts")) label input', (els) =>
  els[0]?.click(),
); // try to hide the last → refused
await page.waitForTimeout(400);
const stillChecked = await page.$$eval(
  '.card:has(h3:text("Accounts")) label input:checked',
  (els) => els.length,
);
result.steps.mockGuardrail = {
  stillVisible: stillChecked,
  refused: stillChecked >= 1,
};
// restore: unhide everything
const totalInputs = await page.$$eval(
  '.card:has(h3:text("Accounts")) label input',
  (els) => els.length,
);
for (let i = 0; i < totalInputs; i++) {
  await page.$$eval(
    '.card:has(h3:text("Accounts")) label input',
    (els, idx) => {
      const el = els[idx];
      if (el && !el.checked) el.click();
    },
    i,
  );
  await page.waitForTimeout(150);
}
result.steps.restored =
  (await page.$$eval(
    '.card:has(h3:text("Accounts")) label input:checked',
    (els) => els.length,
  )) === totalInputs;

/* ---- Tier 1 search group (WP 1.1–1.6): body search, attachment chips,
 * date ranges, tag chips, dedup badge, list modes ---- */
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.waitForTimeout(800);

// WP 1.1 / P3 item 12: the body-search chip lives in the LIST HEAD while
// a query is active (labelled "Search bodies", aria-label "Search message bodies") — absent without a
// query, aria-pressed when on.
const bodyChip = '[data-testid="body-search-chip"]';
// absent before any query is typed (P3 item 12: the header's icon toggle
// is gone; the chip only exists while a query is active)
result.steps.bodyChipAbsentWhenEmpty = (await page.$$(bodyChip)).length === 0;
await page.fill("#letterfold-search", "umgewandelten");
await page.waitForTimeout(900);
const beforeBody = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.length,
);
await page.click(bodyChip);
await page.waitForTimeout(900);
result.steps.bodyChipPressed = await page.$eval(
  bodyChip,
  (el) => el.getAttribute("aria-pressed") === "true",
);
result.steps.bodyChipHint = await page.$eval(bodyChip, (el) =>
  (el.getAttribute("title") ?? "").includes("slower"),
);
const afterBody = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.length,
);
result.steps.bodySearchChanges = beforeBody === 0 && afterBody >= 1;
result.steps.bodySearchRow = await page
  .$$eval('[aria-label="Messages"] [role=option]', (els) =>
    els.some((r) => (r.textContent ?? "").includes("Logo refresh")),
  )
  .catch(() => false);
await page.click(bodyChip); // off again
await page.fill("#letterfold-search", "");
await page.waitForTimeout(700);
// no query → no chip (it would name a mode with nothing to apply it to)
result.steps.bodyChipHiddenWithoutQuery =
  (await page.$$(bodyChip)).length === 0;

// WP 1.2: the PDF row (inside the View menu — 2026-12-10 part 2)
// matches attachments and the rows name the files.
await page.click('[data-testid="view-menu"]');
await page.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
  timeout: 3_000,
});
const pdfRow =
  'div[role="menu"][aria-label="View and filters"] button[aria-label="PDF attachments"]';
await page.click(pdfRow);
await page.waitForTimeout(900);
result.steps.pdfChipPressed = await page.$$eval(
  'div[role="menu"][aria-label="View and filters"] [role="menuitemcheckbox"]',
  (els) =>
    els.some(
      (b) =>
        b.getAttribute("aria-label") === "PDF attachments" &&
        b.getAttribute("aria-checked") === "true",
    ),
);
result.steps.pdfRowsNameFiles = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.some((r) => (r.textContent ?? "").includes("Matched:")),
);
result.steps.pdfFooterNote = await page.isVisible(
  "text=Matched among the last 500 messages with attachments",
);
await page.click(pdfRow); // off again
await page.keyboard.press("Escape"); // close the Filter panel
await page.waitForTimeout(400);

// WP 1.3: the range presets change the page and their label — the label
// rides the View menu's Date range heading now (2026-12-10 part 2); the
// menu closes on a preset pick, so reopen it between picks.
const rangeValue = '[data-testid="date-range-value"]';
const viewMenuSel = 'div[role="menu"][aria-label="View and filters"]';
await page.click('[data-testid="view-menu"]');
await page.waitForSelector(viewMenuSel, { timeout: 3_000 });
result.steps.rangeLabelDefault = await page.$eval(rangeValue, (el) =>
  el.textContent?.trim(),
);
await page.click(`${viewMenuSel} button:has-text("All time")`);
await page.waitForTimeout(900);
result.steps.rangeAllTimeRows = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.length,
);
await page.click('[data-testid="view-menu"]');
await page.waitForSelector(viewMenuSel, { timeout: 3_000 });
result.steps.rangeLabelAllTime = await page.$eval(rangeValue, (el) =>
  el.textContent?.trim(),
);
await page.click(`${viewMenuSel} button:has-text("Today")`);
await page.waitForTimeout(900);
await page.click('[data-testid="view-menu"]');
await page.waitForSelector(viewMenuSel, { timeout: 3_000 });
result.steps.rangeTodayLabel = await page.$eval(rangeValue, (el) =>
  el.textContent?.trim(),
);
result.steps.rangeTodayChanged = result.steps.rangeTodayLabel === "Today";
await page.click(`${viewMenuSel} button:has-text("Recent")`);
await page.waitForTimeout(900);

// WP 1.4: the Important tag row (inside the View menu) narrows the
// register; Escape closes the panel afterwards.
const rowsBeforeTag = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.length,
);
await page.click('[data-testid="view-menu"]');
await page.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
  timeout: 3_000,
});
await page.click(
  'div[role="menu"][aria-label="View and filters"] button[aria-pressed]:has-text("Important")',
);
await page.waitForTimeout(900);
const rowsAfterTag = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.length,
);
result.steps.tagChipNarrows = rowsAfterTag < rowsBeforeTag;
await page.click(
  'div[role="menu"][aria-label="View and filters"] button[aria-pressed="true"]:has-text("Important")',
);
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// WP 1.6: the seeded duplicate pair shows the ×N copies affordance.
await page.fill("#letterfold-search", "Rechnung 24816");
await page.waitForTimeout(900);
result.steps.dupBadge = await page.$$eval(
  '[aria-label="Messages"] [role=option] [data-testid="copies-badge"]',
  (els) => els.length > 0,
);
result.steps.dupBadgeTitle = await page.$$eval(
  '[aria-label="Messages"] [role=option] [title*="Also in:"]',
  (els) => els.length > 0,
);
await page.fill("#letterfold-search", "");
await page.waitForTimeout(700);

// WP 1.5: list mode — group rows carry count badges, Select hides,
// a sender row re-files the search as from:, a conversation row opens.
result.steps.selectVisibleEntries = await page.isVisible(
  '[data-testid="select-all-visible"]',
);
await page.click('[data-testid="view-menu"]');
await page.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
  timeout: 3_000,
});
await page.click(
  'div[role="menu"][aria-label="View and filters"] button:has-text("Senders")',
);
await page.waitForTimeout(900);
// the menu closes itself; make sure no panel overlays the rows
await page.keyboard.press("Escape").catch(() => {});
await page.waitForTimeout(300);
result.steps.groupRowsShown = await page.$$eval(
  '[aria-label="Messages"] [role=option] .badge',
  (els) => els.length > 0,
);
result.steps.selectHiddenInGroups =
  (await page.$$eval(
    '[data-testid="select-all-visible"]',
    (els) => els.length,
  )) === 0;
// click the first sender group → the search field carries from:
await page.click('[aria-label="Messages"] [role=option]');
await page.waitForTimeout(900);
result.steps.senderClickFillsSearch = (
  await page.$eval("#letterfold-search", (el) => el.value)
).startsWith("from:");
await page.fill("#letterfold-search", "");
await page.waitForTimeout(700);
await page.click('[data-testid="view-menu"]');
await page.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
  timeout: 3_000,
});
await page.click(
  'div[role="menu"][aria-label="View and filters"] button:has-text("Conversations")',
);
await page.waitForTimeout(900);
await page.click('[aria-label="Messages"] [role=option]');
await page.waitForTimeout(900);
result.steps.conversationOpensReader = await page.isVisible(
  "article.record-sheet",
);
await page.keyboard.press("Escape");
await page.waitForTimeout(400);
await page.click('[data-testid="view-menu"]');
await page.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
  timeout: 3_000,
});
await page.click(
  'div[role="menu"][aria-label="View and filters"] button:has-text("Messages")',
);
await page.waitForTimeout(900);
result.steps.selectBackInEntries = await page.isVisible(
  '[data-testid="select-all-visible"]',
);

/* ---- Tier 1 reader group (WP 2.1/2.4/2.5/2.7) ---- */

// WP 2.1: the cid: fixture renders its inline image while remote images
// stay blocked (no consent given — the consent card is NOT shown either,
// because the demo newsletter carries no remote images). The record stays
// open: the source/preview steps below reuse it.
await page.fill("#letterfold-search", "Counterfeit");
await page.waitForTimeout(900);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Counterfeit Coffee",
  })
  .first()
  .click();
await page.waitForSelector("article.record-sheet", { timeout: 10_000 });
await page.waitForTimeout(1_200);
result.steps.cidImageSpliced = await page.$$eval(
  'article.record-sheet img[src^="blob:"]',
  (els) => els.length > 0,
);
result.steps.noConsentCard = !(await page.isVisible(
  "text=remote images blocked",
));

// WP 2.4: the raw-source overlay — open (via the More-actions kebab),
// exact-byte caption, Esc closes.
await page.click('[aria-label="More actions"]');
result.steps.sourceButton = await page.isVisible(
  'div[role="menu"][aria-label="More message actions"] button:has-text("Message source")',
);
await page.click(
  'div[role="menu"][aria-label="More message actions"] button:has-text("Message source")',
);
await page.waitForSelector('[aria-label="Message source"]', {
  timeout: 10_000,
});
await page.waitForTimeout(600);
result.steps.sourceCaption = await page.$eval(
  '[aria-label="Message source"] .agate',
  (el) => /bytes/.test(el.textContent ?? ""),
);
result.steps.sourceBody = await page.$$eval(
  '[aria-label="Message source"] pre',
  (els) => els[0]?.textContent?.length > 0,
);
await page.keyboard.press("Escape");
await page.waitForTimeout(400);
result.steps.sourceEscCloses =
  (await page.$$eval('[aria-label="Message source"]', (els) => els.length)) ===
  0;

// WP 2.5: previews (PDF + PNG) open and close cleanly; Save all downloads
// every file with the aggregate toast.
await page.fill("#letterfold-search", "");
await page.waitForTimeout(900);
const logoRow = page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "second round of variants",
  })
  .first();
await logoRow.click();
await page.waitForSelector("article.record-sheet", { timeout: 10_000 });
await page.waitForTimeout(600);
result.steps.previewButtons = await page.$$eval(
  'article.record-sheet button[aria-label^="Preview"]',
  (els) => els.length,
);
await page.click('button[aria-label^="Preview"]');
await page.waitForSelector('[aria-label^="Preview of"]', { timeout: 10_000 });
result.steps.previewOpened = await page.isVisible('[aria-label^="Preview of"]');
result.steps.previewFallback = await page.isVisible("text=Open in new tab");
await page.keyboard.press("Escape");
await page.waitForTimeout(400);
result.steps.previewCloses =
  (await page.$$eval('[aria-label^="Preview of"]', (els) => els.length)) === 0;
const downloads = [];
page.on("download", (d) => downloads.push(d.suggestedFilename()));
await page.click('button:has-text("Save all")');
await page.waitForTimeout(2_500);
result.steps.saveAllDownloads = downloads.length === 2;
result.steps.saveAllToast = await page.$$eval(".toast", (els) =>
  els.some((t) => /Saved 2 attachments/.test(t.textContent ?? "")),
);
await page.keyboard.press("Escape");
await page.waitForTimeout(300);

// WP 2.7: the .ics invite card renders from the seeded VEVENT.
await page.fill("#letterfold-search", "Atelier-Termine");
await page.waitForTimeout(900);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Atelier-Termine",
  })
  .first()
  .click();
await page.waitForSelector("article.record-sheet", { timeout: 10_000 });
await page.waitForTimeout(1_500);
result.steps.icsCard = await page.isVisible(
  "text=Import into Thunderbird to respond.",
);
result.steps.icsSummary = await page.$$eval(
  "article.record-sheet h3 + .rounded-field, article.record-sheet .font-semibold",
  (els) =>
    els.some((e) => (e.textContent ?? "").includes("Atelier-Termine KW 48")),
);
await page.keyboard.press("Escape");

/* ---- Tier 1 WP 3.2: the Thunderbird virtual folders ----
 * Item A (rail feature toggles, default OFF): the section is ABSENT until
 * the Settings → Appearance → Rail switch turns it on — assert the honest
 * off state, flip the toggle through the UI, then run the section checks. */
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.waitForTimeout(900);
result.steps.virtualSectionDefaultOff = !(await page.isVisible(
  "aside >> text=Virtual folders",
));
// NOT informational (review fix, CodeRabbit): a regression that renders the
// section before the toggle is flipped must FAIL the verdict, so this step
// gates like every other non-info entry in finish() below.
await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(800);
await page.waitForSelector('[data-testid="rail-virtual-toggle"]', {
  timeout: 5_000,
});
await page.click('[data-testid="rail-virtual-toggle"]');
await page.waitForTimeout(300);
await page.locator("aside [role=tab]:has-text('Mail')").click();
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.waitForTimeout(900);
result.steps.virtualSection = await page.isVisible(
  "aside >> text=Virtual folders",
);
const virtualSeedNames = await page.$$eval("aside button", (els) =>
  ["Invoices", "Print jobs"].filter((name) =>
    els.some((b) => (b.textContent ?? "").trim().includes(name)),
  ),
);
result.steps.virtualSeeds = virtualSeedNames.length === 2;
result.steps.virtualSeedsFound = virtualSeedNames;
// click a virtual folder → the register re-runs its conditions
await page.locator("aside button", { hasText: "Invoices" }).first().click();
await page.waitForTimeout(1_200);
result.steps.virtualScopeHead = await page.$eval(
  'section[aria-label="Message list"] h2',
  (el) => el.textContent?.trim(),
);
result.steps.virtualRowsMatch = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) =>
    els.length > 0 &&
    els.every(
      (r) =>
        (r.textContent ?? "").toLowerCase().includes("rechnung") ||
        (r.textContent ?? "").includes("Rechnung"),
    ),
);
result.steps.virtualNote = await page.isVisible(
  "aside >> text=Created in Thunderbird",
);
// create a minimal virtual folder over the current scope (Invoices' path
// is a virtual scope — create over a REAL folder: scope to Inbox first)
await page.locator("aside button", { hasText: "All mail" }).first().click();
await page.waitForTimeout(800);
await page.locator("aside button", { hasText: "Inbox" }).first().click();
await page.waitForTimeout(1_000);
await page
  .click('aside button[aria-label="New virtual folder over the scoped folder"]')
  .catch(() => {});
await page.waitForTimeout(400);
if (await page.isVisible('aside input[aria-label="Virtual folder name"]')) {
  await page.fill(
    'aside input[aria-label="Virtual folder name"]',
    "Logo drafts",
  );
  await page.fill('aside input[aria-label="Subject contains"]', "Logo");
  await page.click('aside button:has-text("Create")');
  await page.waitForTimeout(1_200);
  result.steps.virtualCreated = await page.$$eval("aside button", (els) =>
    els.some((b) => (b.textContent ?? "").includes("Logo drafts")),
  );
} else {
  result.steps.virtualCreated = "form did not open";
}

/* ---- Tier 2 WP 2.15: saved searches capture filters + scope ----
 * Fresh state: scope to Inbox, turn Unread on, keep the search, run it from
 * the rail, and read back what a run restores. */
await page.evaluate(() => localStorage.clear());
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.locator("aside button", { hasText: "Inbox" }).first().click();
await page.waitForTimeout(1_000);
const unreadBtn = page
  .locator(
    'section[aria-label="Message list"] button[aria-label="Only unread messages"]',
  )
  .first();
await unreadBtn.click();
await page.waitForTimeout(900);
await page.fill("#letterfold-search", "Logo");
await page.waitForTimeout(1_200); // commit + record
await page.click('[aria-label="Keep this search"]');
await page.waitForTimeout(300);
result.steps["2.15.capturePreview"] = (
  (await page.$eval(
    '[data-testid="capture-preview"]',
    (el) => el.textContent ?? "",
  )) ?? ""
).trim();
await page.fill(
  '[aria-label="Name for the saved search"]',
  "Unread Logo in Inbox",
);
await page.click('button:has-text("Keep")');
await page.waitForTimeout(400);
// reset the working state (filters off, All mail) — the run must restore the capture
await page
  .click(
    'section[aria-label="Message list"] button[aria-label="Only unread messages"]',
  )
  .catch(() => {});
await page.locator("aside button", { hasText: "All mail" }).first().click();
await page.waitForTimeout(1_000);
const headBefore = await page.$eval(
  'section[aria-label="Message list"] h2',
  (el) => el.textContent?.trim(),
);
await page
  .locator("aside button", { hasText: "Unread Logo in Inbox" })
  .first()
  .click();
await page.waitForTimeout(1_500);
result.steps["2.15.headBeforeRun"] = headBefore;
result.steps["2.15.headAfterRun"] = await page.$eval(
  'section[aria-label="Message list"] h2',
  (el) => el.textContent?.trim(),
);
result.steps["2.15.scopeRestored"] =
  result.steps["2.15.headAfterRun"] === "Inbox";
result.steps["2.15.unreadFilterLit"] = await page.$$eval(
  'section[aria-label="Message list"] button[aria-pressed]',
  (els) =>
    els.some(
      (el) =>
        el.getAttribute("aria-pressed") === "true" &&
        el.getAttribute("aria-label") === "Only unread messages",
    ),
);
result.steps["2.15.queryRestored"] =
  (await page.$eval("#letterfold-search", (el) => el.value)) === "Logo";
// the agate suffix names the capture
result.steps["2.15.railSuffix"] = await page.$$eval("aside button", (els) =>
  els.some(
    (b) =>
      (b.textContent ?? "").includes("Unread Logo in Inbox") &&
      /(unread|Inbox)/.test(b.textContent ?? ""),
  ),
);

/* ---- Tier 4 WP 4.4: the scoped search fast path ----
 * Fresh state, then spy on the backend's searchMessages: a typed query
 * under the "Current folder" scope issues folder-scoped wire args (no
 * date bound — folder walks are cheap), while an unscoped typed query
 * stays date-bounded (wide, hour-floored) so the full-corpus walk stays
 * opt-in. Results render scoped either way. The wire args are computed
 * with the REAL builder imported through the dev server.
 *
 * Module-identity note: the spy must land on the SAME backend instance
 * the app uses. After an HMR invalidation the dev server serves the app
 * graph with ?t=<ms> specifiers, and a bare import("/src/api/index.ts")
 * would create a SECOND instance. So the import URL is read off the
 * transformed importer source first (plain path when no stamp exists). */
// fresh state: All mail, empty search (the 2.15 block left Inbox + query)
await page.evaluate(() => localStorage.clear());
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
async function appModuleUrl(page, modulePath, importerPath) {
  return page.evaluate(
    async ({ modulePath: mod, importerPath: imp }) => {
      const src = await fetch(imp)
        .then((r) => r.text())
        .catch(() => "");
      const stamp = src.match(
        new RegExp(`${mod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\?t=(\\d+)`),
      )?.[1];
      return `${mod}${stamp ? `?t=${stamp}` : ""}`;
    },
    { modulePath, importerPath },
  );
}
const apiIndexUrl = await appModuleUrl(
  page,
  "/src/api/index.ts",
  "/src/stores/mail.ts",
);
const realBackendUrl = await appModuleUrl(
  page,
  "/src/api/real-backend.ts",
  "/src/api/index.ts",
);
await page.evaluate(
  async ({ apiIndexUrl: apiUrl, realBackendUrl: rbUrl }) => {
    const m = await import(/* @vite-ignore */ apiUrl);
    const b = m.getBackend();
    const orig = b.searchMessages.bind(b);
    window.__searchCalls = [];
    b.searchMessages = (q) => {
      window.__searchCalls.push(q);
      return orig(q);
    };
    window.__searchArgsModule = await import(/* @vite-ignore */ rbUrl);
  },
  { apiIndexUrl, realBackendUrl },
);
result.steps["4.4.spyInstalled"] = await page.evaluate(() =>
  Array.isArray(window.__searchCalls),
);
// unscoped typed query (All mail, default scope setting)
await page.fill("#letterfold-search", "logo");
await page.waitForTimeout(1_400);
const unscoped = await page.evaluate(() => {
  const call = window.__searchCalls[window.__searchCalls.length - 1] ?? null;
  return {
    call,
    wire: call ? window.__searchArgsModule.searchArgs(call) : null,
  };
});
result.steps["4.4.unscopedTyped"] = unscoped.call?.text === "logo";
result.steps["4.4.unscopedNoScope"] = unscoped.call?.scopeFolder == null;
result.steps["4.4.unscopedBounded"] =
  typeof unscoped.wire?.startDate === "string" &&
  unscoped.wire?.folderPath === undefined;
result.steps["4.4.unscopedRows"] = await page.$$eval(
  '[aria-label="Messages"] [role=option]',
  (els) => els.length,
);
await page.fill("#letterfold-search", "");
await page.waitForTimeout(900);

// chip-scoped typing: rail scope = Inbox, Search scope = Current folder
await page.locator("aside button", { hasText: "All mail" }).first().click();
await page.waitForTimeout(800);
await page.locator("aside button", { hasText: "Inbox" }).first().click();
await page.waitForTimeout(1_000);
await page.click('button[aria-label="Settings"]');
await page.waitForTimeout(500);
await page.click('label:has-text("Current folder") input[type=radio]');
await page.waitForTimeout(300);
// the page-head back button is lg:hidden — desktop leaves via the rail switcher
await page.locator("aside [role=tab]:has-text('Mail')").click();
await page.waitForTimeout(700);
await page.fill("#letterfold-search", "logo");
await page.waitForTimeout(1_400);
const scoped = await page.evaluate(() => {
  const call = window.__searchCalls[window.__searchCalls.length - 1] ?? null;
  return {
    call,
    wire: call ? window.__searchArgsModule.searchArgs(call) : null,
  };
});
// The scope the call carries IS the inbox scope (the rail's folder URI —
// there is no data-folder-scope attribute on the rail to read it from).
const inboxPath = scoped.call?.scopeFolder ?? null;
result.steps["4.4.scopedCallFolder"] =
  inboxPath !== null && /\/Inbox$/.test(inboxPath);
result.steps["4.4.scopedWireNoBound"] =
  scoped.wire?.folderPath === inboxPath && scoped.wire?.startDate === undefined;
result.steps["4.4.scopedRowsInFolder"] = await page.evaluate((path) => {
  const rows = [...document.querySelectorAll("[data-row-id]")];
  return (
    rows.length > 0 &&
    rows.every((r) => r.getAttribute("data-folder-path") === path)
  );
}, inboxPath);

// The verdict (shared contract, review fix): true / "captured" pass;
// everything else — including undefined steps and failure-marker strings —
// fails. Informational captures (counts, labels, debug dumps) are listed.
finish("stage2-mock-check", result, {
  info: [
    "mockRows",
    "savedDebug",
    "mockEml.filename",
    "mockEml.bytes",
    "mockAttListed",
    "mockAtt.filename",
    "mockAtt.bytes",
    "mockAccounts",
    "mockVisibility.firstLabel",
    "mockVisibility.rowsBefore",
    "mockVisibility.rowsAfter",
    "mockGuardrail.stillVisible",
    "rangeLabelDefault",
    "rangeLabelAllTime",
    "rangeAllTimeRows",
    "rangeTodayLabel",
    "previewButtons",
    "virtualScopeHead",
    "virtualSeedsFound",
    "2.15.capturePreview",
    "2.15.headBeforeRun",
    "2.15.headAfterRun",
    "4.4.unscopedRows",
  ],
});
await browser.close();
