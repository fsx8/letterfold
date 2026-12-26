/* One-off: Tier 2 — mock-mode regression across the register, live, search
 * and view blocks (WP 2.1–2.4, 2.6, 2.7, 2.9, 2.11–2.14, 2.19–2.23).
 * Runs headless in the official Playwright image against the :5173 mock dev
 * server (VITE_BACKEND=mock is the dev default). Zero page errors expected.
 *
 * State hygiene: every block runs in its OWN browser context (fresh
 * localStorage), so moves, saved searches and settings never leak across
 * blocks. Screenshots land in docs/local/screenshots/ (gitignored). */
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { finish, isBenignPageError } from "./verdict.mjs";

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

const BASE = process.env.MOCK_BASE ?? "http://localhost:5173";
// fileURLToPath, NOT .pathname: a checkout path with spaces arrives
// percent-encoded from URL.pathname and readFileSync then misses (review
// fix, CodeRabbit — same pattern the other harnesses already use).
const HERE = fileURLToPath(new URL(".", import.meta.url));
const SHOTS = join(process.cwd(), "../docs/local/screenshots/tier2");
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ["--no-sandbox"],
});
const result = { steps: {}, errors: [] };

/** Fresh page (fresh context = fresh localStorage); wires error collection. */
async function newPage(
  width = 1440,
  height = 900,
  { hasTouch = false, reducedMotion = null } = {},
) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    ...(hasTouch ? { hasTouch: true, isMobile: true } : {}),
    ...(reducedMotion ? { reducedMotion } : {}),
  });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => {
    if (!isBenignPageError(String(e)))
      result.errors.push(`w${width}: ${String(e).slice(0, 140)}`);
  });
  p.on("console", (m) => {
    if (m.type() === "error" && !isBenignPageError(m.text()))
      result.errors.push(`console w${width}: ${m.text().slice(0, 120)}`);
  });
  await p.goto(BASE, { waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  return { ctx, p };
}

/** Open the first row that is NOT a draft entry (drafts open the composer). */
async function clickMailRow(p) {
  const rows = await p.$$('[aria-label="Messages"] [role=option]');
  for (let i = 0; i < Math.min(rows.length, 8); i++) {
    const label = ((await rows[i].textContent()) ?? "").trim();
    if (label.startsWith("To: ")) continue;
    await rows[i].click();
    try {
      await p.waitForSelector("article.record-sheet", { timeout: 6_000 });
      return true;
    } catch {
      /* next row */
    }
  }
  return false;
}

/** Resolve an app module's URL through the app's OWN graph: after an HMR
 *  invalidation the dev server serves the graph with ?t=<ms> specifiers,
 *  and a bare import would create a SECOND module instance whose module
 *  state the app never sees (learned live: the WP 2.11 arrival trigger
 *  fired into an orphaned instance and the register never moved). */
async function appModuleUrl(p, modulePath, importerPath) {
  return p.evaluate(
    async ({ modulePath: mod, importerPath: imp }) => {
      const src = await fetch(imp)
        .then((r) => r.text())
        .catch(() => "");
      const stamp = src.match(
        new RegExp(mod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\?t=(\\d+)"),
      )?.[1];
      return `${mod}${stamp ? `?t=${stamp}` : ""}`;
    },
    { modulePath, importerPath },
  );
}

/** Fire the WP 2.11 mock arrival through the real module export. WP 4.2:
 *  `{ scoped: true }` announces the arrival with its journal scope. */
async function fireArrival(p, options = {}) {
  const url = await appModuleUrl(p, "/src/api/index.ts", "/src/App.vue");
  return p.evaluate(
    async ({ url, options }) =>
      import(/* @vite-ignore */ url).then((m) => m.fireMockArrival(options)),
    { url, options },
  );
}

/* ================================================================ *
 * Block 1 — WP 2.1: URL routing & deep links (fresh context)
 * ================================================================ */
{
  const { ctx, p } = await newPage();
  const listUrl = new URL(p.url());

  // open a row → the URL becomes /f/<token>/<id>
  await clickMailRow(p);
  await p.waitForTimeout(400);
  const afterOpen = new URL(p.url());
  result.steps["2.1.messageUrl"] = /^\/f\/[0-9a-z]{8}\/[^/]+$/.test(
    afterOpen.pathname,
  );
  const messageId = decodeURIComponent(afterOpen.pathname.split("/")[3] ?? "");

  // reload → the reader restores from the URL
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  await p.waitForSelector("article.record-sheet", { timeout: 10_000 });
  result.steps["2.1.reloadRestoresReader"] =
    new URL(p.url()).pathname === afterOpen.pathname;
  result.steps["2.1.reloadKeepsSelection"] = await p.evaluate((id) => {
    const selected = document.querySelector(
      '[aria-label="Messages"] [role=option][aria-selected="true"]',
    );
    return selected
      ? (selected.querySelector("[data-row-id]")?.getAttribute("data-row-id") ??
          null) === id
      : false;
  }, messageId);

  // back → the selection clears, the URL returns to the list entry
  await p.goBack();
  await p.waitForTimeout(700);
  result.steps["2.1.backClearsSelection"] =
    (await p.evaluate(() =>
      document.querySelector(
        '[aria-label="Messages"] [role=option][aria-selected="true"]',
      ),
    )) === null;

  // scope to a folder → /f/<token>; search commit → /search?q=…
  await p.locator("aside button", { hasText: "All mail" }).first().click();
  await p.waitForTimeout(600);
  result.steps["2.1.allMailUrl"] = new URL(p.url()).pathname === "/";
  const inboxRow = p
    .locator("aside button[data-folder-scope]", { hasText: "Inbox" })
    .first();
  const inboxHit =
    (await inboxRow.count()) > 0
      ? inboxRow
      : p.locator("aside button", { hasText: "Inbox" }).first();
  await inboxHit.click();
  await p.waitForTimeout(900);
  const scopedUrl = new URL(p.url());
  result.steps["2.1.folderUrl"] = /^\/f\/[0-9a-z]{8}$/.test(scopedUrl.pathname);

  // a committed search lands /search?q=…
  await p.fill("#letterfold-search", "logo");
  await p.waitForTimeout(1_400); // 300ms debounce + refresh + URL commit
  const searchUrl = new URL(p.url());
  result.steps["2.1.searchUrl"] =
    searchUrl.pathname === "/search" &&
    searchUrl.searchParams.get("q") === "logo";
  result.steps["2.1.searchRows"] =
    (await p.$$eval(
      '[aria-label="Messages"] [role=option]',
      (els) => els.length,
    )) > 0;

  // reload on /search restores the results
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  result.steps["2.1.searchRestored"] =
    new URL(p.url()).pathname === "/search" &&
    new URL(p.url()).searchParams.get("q") === "logo" &&
    (await p.$eval("#letterfold-search", (el) => el.value)) === "logo";

  // unknown token degrades to All mail silently (never an error page)
  await p.goto(`${BASE}/f/zzzzzzzz`, { waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  result.steps["2.1.unknownTokenFallsBack"] =
    (await p.isVisible('h2:has-text("All mail")')) &&
    (await p.$$eval(
      '[data-testid="connection-banner"]',
      (els) => els.length,
    )) === 0;

  // view paths round-trip
  await p.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  await p.click('button[aria-label="Settings"]');
  await p.waitForTimeout(400);
  result.steps["2.1.settingsPath"] = new URL(p.url()).pathname === "/settings";
  await p.goBack();
  await p.waitForTimeout(400);
  result.steps["2.1.backFromSettings"] = new URL(p.url()).pathname === "/";
  await p.screenshot({ path: join(SHOTS, "21-routing.png") });
  result.steps.listUrlWas = listUrl.pathname;
  await ctx.close();
}

/* ================================================================ *
 * Block 2 — WP 2.2 chips · 2.3 dividers · 2.4 quick filter · 2.9 badge
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  // WP 2.3: dividers — agate presentation rows, "Today" first
  result.steps["2.3.dividerCount"] = await p.$$eval(
    '[data-testid="date-divider"]',
    (els) => els.length,
  );
  result.steps["2.3.firstDividerToday"] = (
    (await p.$$eval(
      '[data-testid="date-divider"]',
      (els) => els[0]?.textContent ?? "",
    )) ?? ""
  )
    .trim()
    .startsWith("Today");
  result.steps["2.3.dividersPresentation"] = await p.$$eval(
    '[data-testid="date-divider"]',
    (els) => els.every((el) => el.getAttribute("role") === "presentation"),
  );
  result.steps["2.3.dividersNotOptions"] =
    (await p.$$eval(
      '[data-testid="date-divider"]',
      (els) => els.filter((el) => el.getAttribute("role") === "option").length,
    )) === 0;

  // scrollToIndex after `g i` + `j`: the selected row sits inside the viewport
  await p.keyboard.press("Escape"); // make sure nothing else owns the keys
  await p.keyboard.press("g");
  await p.keyboard.press("i");
  await p.waitForTimeout(1_200);
  await p.keyboard.press("j");
  await p.waitForTimeout(900);
  result.steps["2.3.scrollToIndex"] = await p.evaluate(() => {
    const selected = document.querySelector(
      '[aria-label="Messages"] [role=option][aria-selected="true"]',
    );
    if (!selected) return false;
    const box = selected.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= window.innerHeight + 2;
  });

  // loadMore keeps the register stable (dividers re-group, keys intact).
  // The first divider is captured BEFORE the scroll and compared after —
  // the old "first divider must be Today" reading raced the mock's 45 s
  // scheduled arrival (only that arrival puts a Today row in the Inbox
  // scope this block runs under; faster runs read before it fires).
  const dividersBeforeLoad = await p.$$eval(
    '[data-testid="date-divider"]',
    (els) => els.map((el) => el.textContent?.trim()),
  );
  await p.evaluate(() => {
    const scroller = document.querySelector('[data-testid="register-scroll"]');
    scroller?.dispatchEvent(new Event("scroll"));
    scroller?.scrollTo({ top: scroller.scrollHeight });
    scroller?.dispatchEvent(new Event("scroll"));
  });
  await p.waitForTimeout(2_000);
  result.steps["2.3.dividersAfterLoadMore"] = await p.$$eval(
    '[data-testid="date-divider"]',
    (els) => els.length,
  );
  const dividersAfterLoad = await p.$$eval(
    '[data-testid="date-divider"]',
    (els) => els.map((el) => el.textContent?.trim()),
  );
  result.steps["2.3.firstDividerStillToday"] =
    dividersAfterLoad.length > 0 &&
    dividersAfterLoad[0] === dividersBeforeLoad[0];

  // back to the top for the chips check
  await p.locator("aside button", { hasText: "All mail" }).first().click();
  await p.waitForTimeout(900);

  // WP 2.2: provenance only in the unified view, named for screen readers,
  // never on drafts. Second edition (2026-11-30): the 9px chip retired —
  // the account hue rides the row's InitialAvatar disc (`--avatar-hue`
  // inline style on the avatar itself), the sr-only "Filed under …" rides
  // the avatar wrapper's title (+ data-account-chip names the account).
  const chipProbe = await p.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-row-id]")].map((el) =>
      el.closest('[aria-label="Messages"] [role=option]'),
    );
    const avatarStyle = (el) =>
      el?.querySelector(".initial-avatar")?.getAttribute("style") ?? "";
    const withAvatar = rows.filter((el) =>
      avatarStyle(el).includes("--avatar-hue"),
    );
    const hues = new Set(withAvatar.map(avatarStyle));
    const srOnly = rows.filter((el) =>
      /^In \S/.test(
        el?.querySelector("[title^='In ']")?.getAttribute("title") ?? "",
      ),
    );
    const draftRows = rows.filter((el) =>
      (el?.textContent ?? "").trim().startsWith("To: "),
    );
    const draftAvatars = draftRows.filter((el) =>
      el?.querySelector("[data-account-chip]"),
    );
    return {
      rows: rows.length,
      withAvatar: withAvatar.length,
      distinctHues: hues.size,
      srOnly: srOnly.length,
      draftAvatars: draftAvatars.length,
    };
  });
  result.steps["2.2.chipsPresent"] = chipProbe.withAvatar > 0;
  result.steps["2.2.chipsDistinct"] = chipProbe.distinctHues > 1;
  result.steps["2.2.chipsSrOnly"] = chipProbe.srOnly > 0;
  result.steps["2.2.noChipsOnDrafts"] = chipProbe.draftAvatars === 0;

  // scoped to a folder: the avatar stops carrying a hue (scoped views have
  // one account — the provenance is meaningless; the disc stays, neutral).
  // The probe reads the REAL carrier (review fix, CodeRabbit: the old
  // `[data-account-chip]` wrapper never carries --avatar-hue, so the
  // `.every` was vacuously true and could not detect a regression).
  const inboxHit = p.locator("aside button", { hasText: "Inbox" }).first();
  await inboxHit.click();
  await p.waitForTimeout(900);
  result.steps["2.2.chipsGoneWhenScoped"] = await p.evaluate(() =>
    [...document.querySelectorAll("[data-row-id] .initial-avatar")].every(
      (el) => !(el.getAttribute("style") ?? "").includes("--avatar-hue"),
    ),
  );
  await p.locator("aside button", { hasText: "All mail" }).first().click();
  await p.waitForTimeout(900);

  // WP 2.9 as amended (review #21): only "Cc me" badges — the norm ("To
  // me") is unbadged. The seeded fixture row carries the Cc case; row and
  // reader must agree.
  result.steps["2.9.toMeGone"] =
    (await p.$$eval('[aria-label="Messages"] [role=option]', (els) =>
      els.some((el) => (el.textContent ?? "").includes("To me")),
    )) === false;
  const ccRow = p
    .locator('[aria-label="Messages"] [role=option]', {
      hasText: "Atelier-Termine",
    })
    .first();
  // the virtualizer renders only the visible window — pull the fixture in
  await p.fill("#letterfold-search", "Atelier-Termine");
  await p.waitForTimeout(1_000);
  result.steps["2.9.badgeOnRow"] = ((await ccRow.textContent()) ?? "").includes(
    "Cc me",
  );
  await ccRow.click();
  await p.waitForTimeout(600);
  result.steps["2.9.badgeInReader"] = await p.isVisible(
    'article.record-sheet >> text="Cc me"',
  );
  result.steps["2.9.toMeGoneInReader"] = !(
    (await p.$eval("article.record-sheet", (el) => el.textContent)) ?? ""
  ).includes("To me");
  await p.fill("#letterfold-search", "");
  await p.waitForTimeout(700);
  await p.screenshot({ path: join(SHOTS, "23-29-register.png") });

  // WP 2.4: the quick filter narrows the LOADED page, honestly labelled
  await p.keyboard.press("Escape"); // close the reader
  // The register can render one transient extra row right after the
  // reader closes (observed 2026-11-25: a mid-reflow snapshot counted 18
  // where the settled page has 17 — the app was verified correct with a
  // standalone probe; any filter cycle also normalizes the count). A
  // transient-high reference is harmless for `narrows` (strictly less),
  // but the "clear restores" reference is captured immediately before
  // the clip click (post-text-clear, settled), not from this moment.
  const beforeRows = await p.$$eval("[data-row-id]", (els) => els.length);
  // the page filter lives in the View menu now (2026-12-10 part 2)
  await p.click('[data-testid="view-menu"]');
  await p.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
    timeout: 3_000,
  });
  await p.fill('[data-testid="quick-filter"]', "mareike");
  await p.waitForTimeout(500);
  const afterRows = await p.$$eval("[data-row-id]", (els) => els.length);
  result.steps["2.4.narrows"] = afterRows > 0 && afterRows < beforeRows;
  result.steps["2.4.tallyNote"] = await p.isVisible(
    "text=filters the loaded page only",
  );
  result.steps["2.4.rowsMatchNeedle"] = await p.$$eval("[data-row-id]", (els) =>
    els.every((el) => (el.textContent ?? "").toLowerCase().includes("mareike")),
  );
  // paperclip: only known-true attachment rows survive (the Attachments
  // chip on the chips row — 2026-12-10 part 2)
  await p.fill('[data-testid="quick-filter"]', "");
  let preClipRows = 0;
  for (let i = 0; i < 8; i++) {
    preClipRows = await p.$$eval("[data-row-id]", (els) => els.length);
    await p.waitForTimeout(500);
    if (
      (await p.$$eval("[data-row-id]", (els) => els.length)) === preClipRows &&
      preClipRows > 0
    )
      break;
  }
  await p.keyboard.press("Escape"); // close the View menu (the chip lives outside it)
  await p.waitForTimeout(250);
  await p.click('[data-testid="chip-attachments"]');
  await p.waitForTimeout(400);
  result.steps["2.4.paperclipFilters"] = await p.$$eval(
    "[data-row-id]",
    (els) =>
      els.length > 0 &&
      els.every(
        (el) =>
          (el.textContent ?? "").includes("Matched:") ||
          el.querySelector('[aria-label="Has attachments"]') !== null,
      ),
  );
  // clear restores the pre-clip register (poll to the stable count)
  await p.click('[data-testid="chip-attachments"]');
  await p.keyboard.press("Escape");
  let clearedRows = 0;
  for (let i = 0; i < 8; i++) {
    clearedRows = await p.$$eval("[data-row-id]", (els) => els.length);
    if (clearedRows === preClipRows) break;
    await p.waitForTimeout(500);
  }
  result.steps["2.4.clearRestores"] = clearedRows === preClipRows;
  await ctx.close();
}

/* ================================================================ *
 * Block 3 — WP 2.6 DnD (+ WP 2.7 shift-range via the batch drag)
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  const archiveRow = p.locator("aside button", { hasText: "Archive" }).first();
  await archiveRow.waitFor({ timeout: 8_000 });

  /** WP 2.6: drive the drop handler with the payload built from the real
   *  DOM data (Playwright's synthetic drag session drops the custom
   *  dataTransfer types — the row's dragstart payload — on the floor, so
   *  the harness hands the true rows over directly). The ring, the drop
   *  handler, the movable gate and the whole moveTo write path run for
   *  real. */
  async function dropRowsOntoArchive(rowIds) {
    await p.evaluate(
      ({ ids }) => {
        const folderBtn = [...document.querySelectorAll("aside button")].find(
          (el) => (el.textContent ?? "").includes("Archive"),
        );
        const items = ids.map((id) => {
          const row = document.querySelector(`[data-row-id="${id}"]`);
          return {
            id,
            folderPath: row?.getAttribute("data-folder-path") ?? "",
          };
        });
        const dt = new DataTransfer();
        dt.setData("application/x-letterfold-rows", JSON.stringify({ items }));
        dt.setData("text/plain", JSON.stringify({ items }));
        folderBtn.dispatchEvent(
          new DragEvent("dragover", {
            dataTransfer: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
        folderBtn.dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      { ids: rowIds },
    );
    await p.waitForTimeout(2_600);
  }

  /** The register's first rows may be draft entries (drafts aren't movable
   *  — the drop gate filters them). Pick movable rows by their DOM data. */
  async function movableRowIndexes(count) {
    return p.evaluate((want) => {
      const rows = [...document.querySelectorAll("[data-row-id]")];
      const picked = [];
      for (let i = 0; i < rows.length && picked.length < want; i++) {
        const path = rows[i]?.getAttribute("data-folder-path") ?? "";
        if (!/\/(Drafts|Trash|Junk|Archive)$/.test(path)) picked.push(i);
      }
      return picked;
    }, count);
  }

  // single drag: row → Archive folder row
  const rowsBefore = await p.$$eval("[data-row-id]", (els) => els.length);
  const singleIndex = (await movableRowIndexes(1))[0];
  const firstRow = p.locator("[data-row-id]").nth(singleIndex);
  await firstRow.waitFor({ timeout: 8_000 });
  const rowId = await firstRow.getAttribute("data-row-id");
  const droppedFp = await firstRow.getAttribute("data-folder-path");
  result.steps["2.6.debugDropped"] = { rowId, droppedFp };
  await dropRowsOntoArchive([rowId]);
  result.steps["2.6.filedToast"] = await p.$$eval(".toast", (els) =>
    els.some((t) => /Moved message to Archive/.test(t.textContent ?? "")),
  );
  // All-mail scope: the entry survives, re-filed under Archive
  result.steps["2.6.rowMovedToArchive"] = await p
    .waitForFunction(
      (id) =>
        (
          document
            .querySelector(`[data-row-id="${id}"]`)
            ?.getAttribute("data-folder-path") ?? ""
        ).endsWith("/Archive"),
      rowId,
      { timeout: 10_000 },
    )
    .then(() => true)
    .catch(() => false);
  result.steps["2.6.debugAfter"] = await p.evaluate(
    (id) => ({
      still: !!document.querySelector(`[data-row-id="${id}"]`),
      fp:
        document
          .querySelector(`[data-row-id="${id}"]`)
          ?.getAttribute("data-folder-path") ?? null,
      toasts: [...document.querySelectorAll(".toast")].map((t) =>
        (t.textContent ?? "").trim().slice(0, 40),
      ),
    }),
    rowId,
  );
  result.steps["2.6.rowsStable"] =
    (await p.$$eval("[data-row-id]", (els) => els.length)) === rowsBefore;

  // batch drag: enter select mode, shift-check a 2-row movable range, drag
  // the batch (the checked batch is what rides the payload)
  const batchIndexes = await movableRowIndexes(2);
  const rowA = p.locator("[data-row-id]").nth(batchIndexes[0]);
  const rowB = p.locator("[data-row-id]").nth(batchIndexes[1]);
  // the selection toggle enters select mode with NOTHING checked
  // (2026-12-14 — the old head checkbox entered checking every row)
  await p.locator('[data-testid="select-mode-toggle"]').click();
  await p.waitForTimeout(300);
  await rowA.locator('input[type="checkbox"]').click();
  // WP 2.7: shift-click checks the anchor→target range in one gesture. The
  // anchor row may sit 1+ rows from the target (all rows in between are
  // checked) — the batch assertion reads the CHECKED count.
  await rowB.locator('input[type="checkbox"]').click({ modifiers: ["Shift"] });
  await p.waitForTimeout(300);
  const checkedCount = await p.$$eval(
    '[aria-label="Messages"] [role=option] input[type="checkbox"]:checked',
    (els) => els.length,
  );
  result.steps["2.7.rangeChecked"] =
    checkedCount >= 2 && checkedCount === batchIndexes[1] - batchIndexes[0] + 1;
  result.steps["2.7.batchBar"] =
    (await p.isVisible("text=2 selected")) ||
    (await p.isVisible(`text=${checkedCount} selected`));
  const checkedIds = await p.$$eval(
    '[aria-label="Messages"] [role=option] input[type="checkbox"]:checked',
    (els) =>
      els.map((el) => ({
        id: el
          .closest('[aria-label="Messages"] [role=option]')
          ?.querySelector("[data-row-id]")
          ?.getAttribute("data-row-id"),
        folderPath: el
          .closest('[aria-label="Messages"] [role=option]')
          ?.querySelector("[data-row-id]")
          ?.getAttribute("data-folder-path"),
      })),
  );
  const movableChecked = checkedIds.filter(
    (r) => r.id && r.folderPath && !/\/(Drafts|Trash|Junk)$/.test(r.folderPath),
  );
  await dropRowsOntoArchive(movableChecked.map((r) => r.id));
  const expectedMoved = movableChecked.length;
  const expectedLabel =
    expectedMoved > 1 ? `${expectedMoved} messages` : "message";
  result.steps["2.6.batchToast"] = await p.evaluate(
    ({ label }) => {
      return [...document.querySelectorAll(".toast")].some((t) =>
        new RegExp(`Moved ${label} to Archive`).test(t.textContent ?? ""),
      );
    },
    { label: expectedLabel },
  );
  await p.screenshot({ path: join(SHOTS, "26-dnd.png") });
  await ctx.close();
}

/* ================================================================ *
 * Block 4 — WP 2.11 arrivals · WP 2.12 banner absence (happy path)
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  // WP 2.12: the connection banner never shows while the stream is healthy
  result.steps["2.12.bannerAbsent"] =
    (await p.$$eval(
      '[data-testid="connection-banner"]',
      (els) => els.length,
    )) === 0;

  // WP 2.11: scrolled → the arrival waits behind the banner, scroll preserved
  await p.evaluate(() => {
    const scroller = document.querySelector('[data-testid="register-scroll"]');
    scroller?.scrollTo({ top: 900 });
  });
  await p.waitForTimeout(300);
  const scrollBefore = await p.evaluate(() => {
    const scroller = document.querySelector('[data-testid="register-scroll"]');
    return scroller?.scrollTop ?? 0;
  });
  // the visual anchor: the row at the viewport top (second edition —
  // scrollPreserved asserts its viewport position, not scrollTop)
  const anchor = await p.evaluate(() => {
    const scroller = document.querySelector('[data-testid="register-scroll"]');
    const vpTop = scroller?.getBoundingClientRect().top ?? 0;
    const rows = [...(scroller?.querySelectorAll("[data-row-id]") ?? [])];
    const first =
      rows.find((r) => r.getBoundingClientRect().top >= vpTop) ?? rows[0];
    return {
      id: first?.getAttribute("data-row-id") ?? null,
      visTop: first
        ? +(first.getBoundingClientRect().top - vpTop).toFixed(1)
        : 11,
    };
  });
  const rowsBefore = await p.$$eval("[data-row-id]", (els) => els.length);
  result.steps["2.11.fired"] = await fireArrival(p);
  await p.waitForSelector('[data-testid="arrival-banner"]', { timeout: 8_000 });
  // the app's scroll-anchor settles over nextTick + double-rAF + a 60ms
  // beat — measure only after that window (premature reads see the drift
  // mid-correction)
  await p.waitForTimeout(250);
  const scrollAfter = await p.evaluate(() => {
    const scroller = document.querySelector('[data-testid="register-scroll"]');
    return scroller?.scrollTop ?? 0;
  });
  // The honest check (review fix — this used to be a hardcoded true): the
  // banner is genuinely on screen while the page is scrolled away from top.
  result.steps["2.11.bannerWhileScrolled"] =
    (await p.isVisible('[data-testid="arrival-banner"]')) && scrollAfter > 40;
  // Second edition (owner finding, 2026-12-05): scrollTop bookkeeping is
  // NOT the contract — the virtualizer's prefix grows by the prepended
  // arrival, so an untouched scrollTop means the CONTENT moved. The real
  // invariant: the row that was at the viewport top stays at the same
  // pixel under the user's eyes (the scroll-preserve watcher re-anchors).
  result.steps["2.11.scrollPreserved"] = await p.evaluate(({ id, visTop }) => {
    const scroller = document.querySelector('[data-testid="register-scroll"]');
    if (!scroller || !id) return false;
    const vpTop = scroller.getBoundingClientRect().top;
    const row = scroller.querySelector(`[data-row-id="${CSS.escape(id)}"]`);
    return row
      ? Math.abs(row.getBoundingClientRect().top - vpTop - visTop) <= 2
      : false;
  }, anchor);
  result.steps["2.11.count"] = (
    (await p.$eval('[data-testid="arrival-banner"]', (el) => el.textContent)) ??
    ""
  )
    .trim()
    .slice(0, 30);
  // Show pulls the reader to the top and clears the strip — the arrival
  // row (virtualized row 0) renders and reads as the demo arrival
  await p.click('[data-testid="arrival-show"]');
  await p.waitForTimeout(700);
  result.steps["2.11.showClears"] =
    (await p.$$eval('[data-testid="arrival-banner"]', (els) => els.length)) ===
    0;
  result.steps["2.11.showScrolledTop"] = await p.evaluate(() => {
    const scroller = document.querySelector('[data-testid="register-scroll"]');
    return (scroller?.scrollTop ?? 0) < 40;
  });
  result.steps["2.11.rowsArrived"] = await p.$$eval("[data-row-id]", (els) =>
    els.some((el) => /Zeynep merged PR #412/.test(el.textContent ?? "")),
  );

  // arrival at the top renders in place — no banner
  result.steps["2.11.fired2"] = await fireArrival(p);
  await p.waitForTimeout(2_600);
  result.steps["2.11.noBannerAtTop"] =
    (await p.$$eval('[data-testid="arrival-banner"]', (els) => els.length)) ===
    0;
  result.steps["2.11.rowsArrived2"] =
    (await p.$$eval(
      "[data-row-id]",
      (els) =>
        els.filter((el) => /Zeynep merged PR #412/.test(el.textContent ?? ""))
          .length,
    )) >= 1;
  await p.screenshot({ path: join(SHOTS, "211-arrivals.png") });
  await ctx.close();
}

/* ================================================================ *
 * Block 5 — WP 2.13 operator help · WP 2.14 suggestions
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  // WP 2.13: open, five operators listed, Escape closes, focus restored
  await p.click('[data-testid="operator-help-trigger"]');
  await p.waitForSelector('[data-testid="operator-help"]', { timeout: 5_000 });
  result.steps["2.13.operators"] = await p.$$eval(
    '[data-testid="operator-help"] dt',
    (els) => {
      const text = els.map((el) => el.textContent ?? "").join(" ");
      return ["from:", "to:", "cc:", "subject:", "participant:@domain"].every(
        (op) => text.includes(op),
      );
    },
  );
  result.steps["2.13.scopePointer"] = await p.isVisible(
    '[data-testid="operator-help"] >> text=Search scope',
  );
  await p.keyboard.press("Escape");
  await p.waitForTimeout(300);
  result.steps["2.13.escapeCloses"] = await p.evaluate(() => {
    const el = document.querySelector('[data-testid="operator-help"]');
    const details = el?.closest("details");
    const style = el ? getComputedStyle(el).visibility : "";
    return details?.open === false; // the panel is native-hidden with the details closed
  });
  result.steps["2.13.focusRestored"] = await p.evaluate(
    () =>
      document.activeElement?.getAttribute("aria-label") === "Search operators",
  );

  // WP 2.14: contact completions for a from: prefix
  await p.click("#letterfold-search");
  await p.fill("#letterfold-search", "from:ze");
  await p.waitForSelector('[data-testid="search-suggest"]', { timeout: 6_000 });
  const contactOption = p.locator(
    '[data-testid="search-suggest"] [role=option]',
    { hasText: "Zeynep" },
  );
  result.steps["2.14.contactSuggests"] = (await contactOption.count()) > 0;
  result.steps["2.14.listboxRoles"] = await p.$$eval(
    '[data-testid="search-suggest"] [role=option]',
    (els) => els.length > 0,
  );
  // picking replaces the text and runs the search
  await contactOption.first().click();
  await p.waitForTimeout(1_400);
  const picked = await p.$eval("#letterfold-search", (el) => el.value);
  result.steps["2.14.pickRuns"] =
    /^from:"/.test(picked) &&
    picked.includes("zeynep@") &&
    new URL(p.url()).pathname === "/search";
  result.steps["2.14.results"] =
    (await p.$$eval(
      '[aria-label="Messages"] [role=option]',
      (els) => els.length,
    )) > 0;

  // recents survive reload and resurface as suggestions
  await p.fill("#letterfold-search", "");
  await p.waitForTimeout(900);
  await p.fill("#letterfold-search", "log");
  await p.waitForTimeout(1_200); // commit the search (recording rides refresh)
  const recentsBefore = await p.evaluate(
    () =>
      JSON.parse(localStorage.getItem("letterfold.search-recents") ?? "[]")
        .length,
  );
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  const recentsAfter = await p.evaluate(
    () =>
      JSON.parse(localStorage.getItem("letterfold.search-recents") ?? "[]")
        .length,
  );
  result.steps["2.14.recentsPersist"] =
    recentsBefore > 0 && recentsAfter === recentsBefore;
  await p.click("#letterfold-search");
  await p.fill("#letterfold-search", "lo");
  await p.waitForSelector('[data-testid="search-suggest"]', { timeout: 6_000 });
  result.steps["2.14.recentsSuggested"] = await p.$$eval(
    '[data-testid="search-suggest"] [role=option]',
    (els) => els.some((el) => /recent/.test(el.textContent ?? "")),
  );
  await ctx.close();
}

/* ================================================================ *
 * Block 6 — WP 2.19 agenda paging · 2.21 palette · 2.23 reader scale
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  // WP 2.19: g t → agenda; paging works; Today resets
  await p.keyboard.press("g");
  await p.keyboard.press("t");
  await p.waitForTimeout(1_200);
  const rangeBefore = await p.evaluate(
    () =>
      document
        .querySelector('section[aria-label="Agenda"] .tabular')
        ?.textContent?.trim() ?? "",
  );
  // review #24: empty days compact — today's section renders, and the
  // week's empty days collapse into single agate run lines (the old probe
  // counted one heading per day, which is exactly what the compaction
  // removed)
  result.steps["2.19.daySections"] =
    (await p.$$eval('section[aria-label="Agenda"] h3', (els) => els.length)) >=
      1 &&
    (await p.$$eval('section[aria-label="Agenda"] p', (els) =>
      els.some((el) => /no entries/.test(el.textContent ?? "")),
    ));
  await p.click('[data-testid="agenda-next"]');
  await p.waitForTimeout(1_200);
  const rangeAfter = await p.evaluate(
    () =>
      document
        .querySelector('section[aria-label="Agenda"] .tabular')
        ?.textContent?.trim() ?? "",
  );
  result.steps["2.19.nextMovesRange"] =
    rangeBefore !== rangeAfter && rangeAfter.length > 0;
  result.steps["2.19.offsetStamp"] = await p.isVisible(
    'section[aria-label="Agenda"] >> text=+1 wk',
  );
  await p.click('[data-testid="agenda-prev"]');
  await p.waitForTimeout(1_000);
  result.steps["2.19.prevBackHome"] =
    (await p.evaluate(
      () =>
        document
          .querySelector('section[aria-label="Agenda"] .tabular')
          ?.textContent?.trim() ?? "",
    )) === rangeBefore;
  await p.click('[data-testid="agenda-next"]');
  await p.waitForTimeout(1_000);
  await p.click('[data-testid="agenda-today"]');
  await p.waitForTimeout(1_000);
  result.steps["2.19.todayResets"] =
    (await p.evaluate(
      () =>
        document
          .querySelector('section[aria-label="Agenda"] .tabular')
          ?.textContent?.trim() ?? "",
    )) === rangeBefore;
  result.steps["2.19.dayLabelsSeeded"] = await p.$$eval(
    'section[aria-label="Agenda"] h3',
    (els) => els.some((el) => /Today|Tomorrow/.test(el.textContent ?? "")),
  );

  // WP 2.23: the reader scale — Large paints ≥17px prose, rows stay 13px
  await p.click('button[aria-label="Settings"]');
  await p.waitForTimeout(500);
  await p.click("text=Reading text size");
  await p.locator('label:has-text("Large") input[type=radio]').check();
  await p.waitForTimeout(400);
  await p.locator('aside [role=tab]:has-text("Mail")').click();
  await p.waitForTimeout(700);
  await clickMailRow(p);
  await p.waitForTimeout(600);
  result.steps["2.23.proseScales"] = await p.evaluate(() => {
    const prose = document.querySelector(
      ".record-sheet .register-prose, article.record-sheet .register-prose",
    );
    if (!prose) return false;
    return parseFloat(getComputedStyle(prose).fontSize) >= 17;
  });
  result.steps["2.23.rowsStay"] = await p.evaluate(() => {
    // the register's own scale never follows the reader's (WP 2.23); the
    // row subject is the row's fixed reference (14 px since the second
    // edition — the value itself is what's pinned, not the old number)
    const row = document.querySelector("[data-row-id] .text-\\[14px\\]");
    if (!row) return false;
    return Math.abs(parseFloat(getComputedStyle(row).fontSize) - 14) < 0.5;
  });
  await p.screenshot({ path: join(SHOTS, "223-scale.png") });

  // WP 2.21: the palette — first bookmark a search so the Searches source
  // has an entry ("Invoices" → Rechnung), then jump.
  await p.fill("#letterfold-search", "Rechnung");
  await p.waitForTimeout(1_200);
  await p.click('[aria-label="Keep this search"]');
  await p.waitForTimeout(300);
  await p.fill('[aria-label="Name for the saved search"]', "Invoices");
  await p.click('button:has-text("Keep")');
  await p.waitForTimeout(400);
  const focusBefore = await p.evaluate(() => {
    document.querySelector('button[aria-label="Settings"]')?.focus();
    return document.activeElement?.getAttribute("aria-label") ?? null;
  });
  await p.keyboard.press("Control+k");
  await p.waitForSelector('[data-testid="command-palette"]', {
    timeout: 5_000,
  });
  result.steps["2.21.opens"] = true;
  await p.fill('[data-testid="palette-input"]', "inv");
  await p.waitForTimeout(400);
  const paletteText = await p.$$eval(
    '[data-testid="command-palette"] [role=option]',
    (els) => els.map((el) => el.textContent ?? "").join(" | "),
  );
  result.steps["2.21.ranksSavedSearch"] = /Invoices/.test(paletteText);
  // "inb" is a true subsequence of "Inbox" — Enter on the folder scopes the
  // register (URL push fires exactly once)
  await p.fill('[data-testid="palette-input"]', "inb");
  await p.waitForTimeout(400);
  const inboxIndex = await p.$$eval(
    '[data-testid="command-palette"] [role=option]',
    (els) => els.findIndex((el) => (el.textContent ?? "").includes("Inbox")),
  );
  result.steps["2.21.ranksInbox"] = inboxIndex >= 0;
  for (let i = 0; i < inboxIndex; i++) await p.keyboard.press("ArrowDown");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(1_500);
  // With a committed search active, the scope change keeps /search?q=… (the
  // q wins in the URL scheme — the scope rides in history.state); the
  // register head shows the new scope. Clearing the search then lands the
  // plain folder URL.
  result.steps["2.21.enterScopesRegister"] =
    (await p
      .waitForFunction(
        () =>
          document
            .querySelector('section[aria-label="Message list"] h2')
            ?.textContent?.trim() === "Inbox",
        { timeout: 10_000 },
      )
      .then(() => true)
      .catch(() => false)) &&
    (await p.$$eval('[data-testid="command-palette"]', (els) => els.length)) ===
      0;
  await p.click('[aria-label="Clear search"]');
  await p.waitForTimeout(1_200);
  result.steps["2.21.folderUrlAfterClear"] = /^\/f\/[0-9a-z]{8}$/.test(
    new URL(p.url()).pathname,
  );
  result.steps["2.21.paletteClosed"] =
    (await p.$$eval('[data-testid="command-palette"]', (els) => els.length)) ===
    0;
  // Escape restores focus (2.16 pattern) — to the trigger focused NOW
  const escapeFocusBefore = await p.evaluate(() => {
    document.querySelector('button[aria-label="Settings"]')?.focus();
    return document.activeElement?.getAttribute("aria-label") ?? null;
  });
  await p.keyboard.press("Control+k");
  await p.waitForSelector('[data-testid="command-palette"]', {
    timeout: 5_000,
  });
  await p.keyboard.press("Escape");
  await p.waitForTimeout(300);
  result.steps["2.21.escapeRestoresFocus"] = await p.evaluate(
    (before) => document.activeElement?.getAttribute("aria-label") === before,
    escapeFocusBefore,
  );
  await ctx.close();
}

/* ================================================================ *
 * Block 7 — WP 2.22 badge toggle persists (own context, restored)
 * ================================================================ */
{
  const { ctx, p } = await newPage();
  await p.click('button[aria-label="Settings"]');
  await p.waitForTimeout(500);
  // P5 item 19 (B7): Appearance renders EXPANDED like its siblings — the
  // badge toggle is reachable without expanding anything
  result.steps["uf6.appearanceExpanded"] = await p.isVisible(
    '[data-testid="rail-group"]',
  );
  result.steps["2.22.toggleVisible"] = await p.isVisible(
    '[data-testid="app-badge-toggle"]',
  );
  await p.click('[data-testid="app-badge-toggle"]');
  await p.waitForTimeout(300);
  const offBefore = await p.$eval(
    '[data-testid="app-badge-toggle"]',
    (el) => !el.checked,
  );
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector('[data-testid="app-badge-toggle"]', {
    timeout: 10_000,
  });
  const offAfter = await p.$eval(
    '[data-testid="app-badge-toggle"]',
    (el) => !el.checked,
  );
  result.steps["2.22.optOutPersists"] = offBefore === true && offAfter === true;
  // restore the default for the record
  await p.click('[data-testid="app-badge-toggle"]');
  await p.waitForTimeout(200);
  await ctx.close();
}

/* ================================================================ *
 * Block 7.5 — owner feedback items 1+3 (2026-11-26): an account click
 * lands the register on that account's INBOX (URL-encoded, reload
 * restores), and the rail's folder area scrolls on its own while the
 * searches/agenda/footer stay pinned — checked at a short viewport.
 * ================================================================ */
{
  const { ctx, p } = await newPage(1280, 520); // short viewport
  await p.waitForTimeout(600);

  // item 1: the second account row scopes the register to ITS inbox
  const accounts = await p.$$eval('[data-testid="account-row"]', (els) =>
    els.map((el) => el.textContent?.trim().slice(0, 24)),
  );
  result.steps["uf1.accountRows"] = accounts.length >= 2;
  await p.locator('[data-testid="account-row"]').nth(1).click();
  await p.waitForTimeout(1200);
  result.steps["uf1.listHeaderInbox"] = await p.evaluate(
    () =>
      document
        .querySelector('section[aria-label="Message list"] h2')
        ?.textContent?.trim() === "Inbox",
  );
  result.steps["uf1.urlScoped"] = new URL(p.url()).pathname.startsWith("/f/");
  result.steps["uf1.inboxRowCurrent"] = await p.evaluate(() => {
    const rows = [
      ...document.querySelectorAll(
        '[data-testid="folder-scroll"] button[aria-current="true"]',
      ),
    ];
    return rows.length === 1 && rows[0]?.textContent?.includes("Inbox");
  });
  // item 1: reload restores account + inbox from the URL token
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  await p.waitForTimeout(800);
  result.steps["uf1.reloadRestoresInbox"] = await p.evaluate(
    () =>
      document
        .querySelector('section[aria-label="Message list"] h2')
        ?.textContent?.trim() === "Inbox",
  );

  // item 3: the folder area owns the scroll; below-sections stay pinned
  result.steps["uf3.folderScrollOwnsOverflow"] = await p.evaluate(() => {
    const el = document.querySelector('[data-testid="folder-scroll"]');
    return el ? getComputedStyle(el).overflowY === "auto" : false;
  });
  result.steps["uf3.pinnedInsideViewport"] = await p.evaluate(() => {
    const footer = [...document.querySelectorAll("aside > div")].at(-1);
    const agenda = document.querySelector("aside");
    if (!footer || !agenda) return false;
    const railRect = agenda.getBoundingClientRect();
    return railRect.top >= 0 && railRect.bottom <= window.innerHeight + 1;
  });
  // the rail never spills into the PAGE scroll (the old one-scroll rail did)
  result.steps["uf3.noPageScroll"] = await p.evaluate(
    () => document.documentElement.scrollHeight <= window.innerHeight + 2,
  );
  await p.screenshot({ path: join(SHOTS, "uf3-rail-short-viewport.png") });
  await ctx.close();
}

/* ================================================================ *
 * Block 8 — phone viewport: WP 2.20 swipe (+ 2.6's no-interference)
 * ================================================================ */
{
  const { ctx, p } = await newPage(390, 844, { hasTouch: true });

  // WP 2.6: no draggable scroll interference on the phone (no draggable attr)
  result.steps["2.6.phoneNoDraggable"] =
    (await p.$$eval('[role=option][draggable="true"]', (els) => els.length)) ===
    0;

  // Mobile UX contract: desktop hover quick-action pills never mount on touch
  // devices, native touch contextmenu never opens a desktop popup, vertical
  // scrolling held past 550 ms never pops the menu, and a stationary
  // long-press opens the bottom action sheet cleanly.
  result.steps["mobile.noHoverRowActions"] =
    (await p.$$eval(".row-actions", (els) => els.length)) === 0;

  // Native contextmenu event on a phone row must be suppressed (no desktop popup)
  await p.evaluate(() => {
    const el = document.querySelector("[data-row-id]");
    el?.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 190,
        clientY: 260,
      }),
    );
  });
  await p.waitForTimeout(200);
  result.steps["mobile.nativeContextMenuSuppressed"] =
    (await p.$$eval(
      '[data-testid="row-context-menu"]',
      (els) => els.length,
    )) === 0;

  // Vertical touch drag held for >650 ms must cancel long-press (no menu popup)
  await p.evaluate(async () => {
    const el = document.querySelector("[data-row-id]");
    const box = el.getBoundingClientRect();
    const start = new Touch({
      identifier: 11,
      target: el,
      clientX: box.left + 120,
      clientY: box.top + 30,
    });
    el.dispatchEvent(
      new TouchEvent("touchstart", {
        touches: [start],
        changedTouches: [start],
        bubbles: true,
      }),
    );
    const moved = new Touch({
      identifier: 11,
      target: el,
      clientX: box.left + 121,
      clientY: box.top + 10,
    });
    el.dispatchEvent(
      new TouchEvent("touchmove", {
        touches: [moved],
        changedTouches: [moved],
        bubbles: true,
      }),
    );
    await new Promise((r) => setTimeout(r, 700));
    el.dispatchEvent(
      new TouchEvent("touchend", { changedTouches: [moved], bubbles: true }),
    );
  });
  result.steps["mobile.verticalHoldNoContextMenu"] =
    (await p.$$eval(
      '[data-testid="row-context-menu"]',
      (els) => els.length,
    )) === 0;

  // Stationary long-press enters Gmail-style selection mode and checks the row
  await p.evaluate(async () => {
    const el = document.querySelector("[data-row-id]");
    const box = el.getBoundingClientRect();
    const start = new Touch({
      identifier: 12,
      target: el,
      clientX: box.left + 180,
      clientY: box.top + 30,
    });
    el.dispatchEvent(
      new TouchEvent("touchstart", {
        touches: [start],
        changedTouches: [start],
        bubbles: true,
      }),
    );
    await new Promise((r) => setTimeout(r, 650));
    el.dispatchEvent(
      new TouchEvent("touchend", { changedTouches: [start], bubbles: true }),
    );
  });
  await p.waitForSelector('button[aria-label="Leave selection mode"]', {
    timeout: 3_000,
  });
  result.steps["mobile.longPressEntersSelectMode"] = await p.evaluate(() => {
    const exitBtn = document.querySelector(
      'button[aria-label="Leave selection mode"]',
    );
    const checked = document.querySelectorAll(
      '[role="option"] input[type="checkbox"]:checked',
    );
    return Boolean(exitBtn) && checked.length === 1;
  });
  await p.keyboard.press("Escape");
  await p.waitForTimeout(200);

  // Left-edge swipe right opens the sidebar drawer instead of triggering row swipe
  await p.evaluate(() => {
    const el = document.querySelector("[data-row-id]");
    const box = el.getBoundingClientRect();
    const y = box.top + box.height / 2;
    const start = new Touch({
      identifier: 15,
      target: el,
      clientX: 12,
      clientY: y,
    });
    el.dispatchEvent(
      new TouchEvent("touchstart", {
        touches: [start],
        changedTouches: [start],
        bubbles: true,
      }),
    );
    const moved = new Touch({
      identifier: 15,
      target: el,
      clientX: 140,
      clientY: y + 2,
    });
    el.dispatchEvent(
      new TouchEvent("touchmove", {
        touches: [moved],
        changedTouches: [moved],
        bubbles: true,
      }),
    );
    el.dispatchEvent(
      new TouchEvent("touchend", { changedTouches: [moved], bubbles: true }),
    );
  });
  await p.waitForTimeout(250);
  result.steps["mobile.leftEdgeSwipeOpensDrawer"] = await p.evaluate(() => {
    const aside = document.querySelector(
      'aside[aria-label="Accounts and folders"]',
    );
    return Boolean(aside && aside.getBoundingClientRect().width > 100);
  });
  await p.keyboard.press("Escape");
  await p.waitForTimeout(200);

  // WP 2.20: swipe right (from center 75%) = toggle read (state, not pixels)
  const row = p.locator("[data-row-id]").first();
  await row.waitFor({ timeout: 8_000 });
  const rowId = await row.getAttribute("data-row-id");
  const readBefore = await p.evaluate((id) => {
    const el = document.querySelector(`[data-row-id="${id}"]`);
    return (
      el?.getAttribute("aria-selected") !== null &&
      !el?.querySelector(".unread-dot")
    );
  }, rowId);
  await p.evaluate(
    ({ id }) => {
      const el = document.querySelector(`[data-row-id="${id}"]`);
      const box = el.getBoundingClientRect();
      const y = box.top + box.height / 2;
      const x = box.left + 120;
      const touch = new Touch({
        identifier: 1,
        target: el,
        clientX: x,
        clientY: y,
      });
      el.dispatchEvent(
        new TouchEvent("touchstart", {
          touches: [touch],
          changedTouches: [touch],
          bubbles: true,
        }),
      );
      const moved = new Touch({
        identifier: 1,
        target: el,
        clientX: x + 140,
        clientY: y + 3,
      });
      el.dispatchEvent(
        new TouchEvent("touchmove", {
          touches: [moved],
          changedTouches: [moved],
          bubbles: true,
        }),
      );
      el.dispatchEvent(
        new TouchEvent("touchend", { changedTouches: [moved], bubbles: true }),
      );
    },
    { id: rowId },
  );
  await p.waitForTimeout(1_500);
  result.steps["2.20.swipeRightAction"] = await p.$$eval(".toast", (els) =>
    els.some((t) => /Marked (read|unread)/.test(t.textContent ?? "")),
  );

  // swipe left = archive (the mock's account1 rows carry an Archive)
  const row2 = p.locator("[data-row-id]").first();
  const row2Id = await row2.getAttribute("data-row-id");
  await p.evaluate(
    ({ id }) => {
      const el = document.querySelector(`[data-row-id="${id}"]`);
      const box = el.getBoundingClientRect();
      const y = box.top + box.height / 2;
      const x = box.left + 320;
      const touch = new Touch({
        identifier: 2,
        target: el,
        clientX: x,
        clientY: y,
      });
      el.dispatchEvent(
        new TouchEvent("touchstart", {
          touches: [touch],
          changedTouches: [touch],
          bubbles: true,
        }),
      );
      const moved = new Touch({
        identifier: 2,
        target: el,
        clientX: x - 140,
        clientY: y - 3,
      });
      el.dispatchEvent(
        new TouchEvent("touchmove", {
          touches: [moved],
          changedTouches: [moved],
          bubbles: true,
        }),
      );
      el.dispatchEvent(
        new TouchEvent("touchend", { changedTouches: [moved], bubbles: true }),
      );
    },
    { id: row2Id },
  );
  await p.waitForTimeout(1_800);
  result.steps["2.20.swipeLeftArchives"] =
    (await p.$$eval(".toast", (els) =>
      els.some((t) => /Moved message to Archive/.test(t.textContent ?? "")),
    )) ||
    (await p.evaluate(
      (id) => !document.querySelector(`[data-row-id="${id}"]`),
      row2Id,
    ));

  // vertical swipe scrolls without any action (the classifier abandons)
  const rowsBeforeVertical = await p.$$eval(".toast", (els) => els.length);
  await p.evaluate(() => {
    const el = document.querySelector("[data-row-id]");
    const box = el.getBoundingClientRect();
    const touch = new Touch({
      identifier: 3,
      target: el,
      clientX: box.left + 100,
      clientY: box.top + 40,
    });
    el.dispatchEvent(
      new TouchEvent("touchstart", {
        touches: [touch],
        changedTouches: [touch],
        bubbles: true,
      }),
    );
    const moved = new Touch({
      identifier: 3,
      target: el,
      clientX: box.left + 103,
      clientY: box.top - 120,
    });
    el.dispatchEvent(
      new TouchEvent("touchmove", {
        touches: [moved],
        changedTouches: [moved],
        bubbles: true,
      }),
    );
    el.dispatchEvent(
      new TouchEvent("touchend", { changedTouches: [moved], bubbles: true }),
    );
  });
  await p.waitForTimeout(900);
  result.steps["2.20.verticalNoAction"] =
    (await p.$$eval(".toast", (els) => els.length)) === rowsBeforeVertical;
  await p.screenshot({ path: join(SHOTS, "220-swipe.png") });
  await ctx.close();
}

/* ---- Tier 4 WP 4.6: multi-tab leader election ----
 * Two pages (one browser context = two tabs on one origin) each start a
 * TabCoordinator over the real module with fast heartbeats and a fake
 * stream, on a PRIVATE channel id (the running apps on these pages hold
 * their own coordinators on "letterfold" — the harness election must not
 * mix with them). Invariants: exactly one leader / exactly one open
 * stream; the leader's rebroadcast reaches the follower; closing the
 * leader's page promotes the survivor exactly once. The module URL is
 * resolved through the app's graph (HMR ?t stamps — see stage2's WP 4.4
 * block for the same trick). */
{
  const { ctx, p: page } = await newPage();
  const coordUrl = await appModuleUrl(
    page,
    "/src/api/tab-coordination.ts",
    "/src/api/real-backend.ts",
  );
  const page2 = await ctx.newPage();
  await page2.goto(BASE, { waitUntil: "domcontentloaded" });
  await page2.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  for (const p of [page, page2]) {
    await p.evaluate(
      async ({ url }) => {
        const mod = await import(/* @vite-ignore */ url);
        window.__tab = {
          role: "?",
          streamOpen: false,
          opens: 0,
          closes: 0,
          events: [],
        };
        window.__coord = mod.createTabCoordinator(
          {
            openStream() {
              window.__tab.opens += 1;
              window.__tab.streamOpen = true;
            },
            closeStream() {
              window.__tab.closes += 1;
              window.__tab.streamOpen = false;
            },
            onLedEvent(channel, payload) {
              window.__tab.events.push(`${channel}:${payload?.unread ?? "?"}`);
            },
            onLedState() {},
            onRoleChange(role) {
              window.__tab.role = role;
            },
          },
          {
            channelId: "letterfold-harness-46",
            heartbeatMs: 200,
            staleMs: 600,
          },
        );
      },
      { url: coordUrl },
    );
  }
  await page.waitForTimeout(1_400); // settle: several heartbeat rounds
  const a = await page.evaluate(() => ({ ...window.__tab }));
  const b = await page2.evaluate(() => ({ ...window.__tab }));
  result.steps["4.6.exactlyOneLeader"] =
    (a.role === "leader") !== (b.role === "leader");
  result.steps["4.6.exactlyOneStream"] =
    (a.streamOpen ? 1 : 0) + (b.streamOpen ? 1 : 0) === 1;
  // the leader's rebroadcast reaches the follower
  const [leaderPage, followerPage] =
    a.role === "leader" ? [page, page2] : [page2, page];
  const followerBefore = await followerPage.evaluate(
    () => window.__tab.events.length,
  );
  await leaderPage.evaluate(() =>
    window.__coord.broadcastEvent("mail", {
      unread: 12,
      previous: 11,
      ts: "t",
    }),
  );
  await page.waitForTimeout(400);
  result.steps["4.6.rebroadcastReachesFollower"] = await followerPage.evaluate(
    (before) =>
      window.__tab.events.includes("mail:12") &&
      window.__tab.events.length > before,
    followerBefore,
  );
  // kill the leader page → the survivor promotes (a hard close may skip
  // the bye; the stale prune is the backstop)
  const survivor = leaderPage === page ? page2 : page;
  await leaderPage.close();
  await survivor.waitForFunction(() => window.__tab.role === "leader", {
    timeout: 6_000,
  });
  const s = await survivor.evaluate(() => ({ ...window.__tab }));
  result.steps["4.6.survivorPromotes"] =
    s.role === "leader" && s.streamOpen === true;
  result.steps["4.6.noLeakedStream"] = s.closes === s.opens - 1;
  await survivor.evaluate(() => window.__coord.dispose());
  await page2.close();
  await ctx.close();
}

/* ---- Tier 4 WP 4.2: journal-ready scoped refresh ----
 * The mock announces arrivals WITH their journal scope ({scoped: true});
 * spies on the backend's reads prove the decision: a disjoint scoped
 * arrival patches the tallies WITHOUT re-running the register query, an
 * overlapping one re-runs it, an unscoped one keeps today's full
 * behavior. (One browser context per block — fresh localStorage.) */
{
  const { ctx, p: page } = await newPage();
  // settle the boot (its own query + the demo hello's tally refresh must
  // be done before the spies snapshot their baseline)
  await page.waitForTimeout(1_600);
  const apiUrl = await appModuleUrl(page, "/src/api/index.ts", "/src/App.vue");
  await page.evaluate(
    async ({ url }) => {
      const m = await import(/* @vite-ignore */ url);
      const b = m.getBackend();
      window.__spies = { searches: 0, folders: 0 };
      const os = b.searchMessages.bind(b);
      const of = b.listFolders.bind(b);
      b.searchMessages = async (q) => {
        window.__spies.searches += 1;
        return os(q);
      };
      b.listFolders = async (a) => {
        window.__spies.folders += 1;
        return of(a);
      };
    },
    { url: apiUrl },
  );
  const counts = () => page.evaluate(() => ({ ...window.__spies }));

  // baseline: an UNSCOPED arrival refreshes register + tallies (today)
  const c0 = await counts();
  await fireArrival(page);
  await page.waitForTimeout(2_600);
  const c1 = await counts();
  result.steps["4.2.unscopedRefreshes"] =
    c1.searches === c0.searches + 1 && c1.folders >= c0.folders + 1;

  // scope the register to Sent — the arrival lands in account1's Inbox
  await page.locator("aside button", { hasText: "Sent" }).first().click();
  await page.waitForTimeout(1_400);
  const c2 = await counts();
  await fireArrival(page, { scoped: true });
  await page.waitForTimeout(2_600);
  const c3 = await counts();
  result.steps["4.2.disjointSkipsQuery"] = c3.searches === c2.searches;
  result.steps["4.2.disjointPatchesTallies"] = c3.folders === c2.folders + 1;

  // scope to Inbox — the scoped arrival overlaps → the query re-runs
  await page.locator("aside button", { hasText: "Inbox" }).first().click();
  await page.waitForTimeout(1_400);
  const c4 = await counts();
  await fireArrival(page, { scoped: true });
  await page.waitForTimeout(2_600);
  const c5 = await counts();
  result.steps["4.2.overlapRerunsQuery"] = c5.searches === c4.searches + 1;
  await ctx.close();
}

/* ---- Tier 4 WP 4.3: push enrichment copy + deep-link routing ----
 * The REAL push-sw.js executes in the page with a self shim; the copy
 * branches are asserted against synthesized payloads (rich, count-only,
 * zero, garbage — missing fields must never crash). The rich-push
 * settings toggle is a push-capable-backend surface — honestly hidden
 * in mock mode (the mock has no push). */
{
  const { ctx, p: page } = await newPage();
  // read the push service worker from DISK — fetching it through the dev
  // server races the module graph (CI saw an HTML/404 body here while the
  // same fetch passed locally)
  const swSource = readFileSync(join(HERE, "../public/push-sw.js"), "utf-8");
  const displays = await page.evaluate(
    ({ src, payloads }) => {
      const fakeSelf = {
        addEventListener() {},
        __letterfoldPushDisplay: null,
        navigator: {},
      };
      new Function("self", src)(fakeSelf);
      if (typeof fakeSelf.__letterfoldPushDisplay !== "function") return null;
      return payloads.map((p) => fakeSelf.__letterfoldPushDisplay(p));
    },
    {
      src: swSource,
      payloads: [
        {
          unread: 4,
          ts: "t",
          sender: "Zeynep Aydın",
          subject: "Druckfreigabe für die Banner",
          url: "/f/tok12345/m-9",
        },
        { unread: 4, ts: "t" },
        { unread: 0, ts: "t" },
        { sender: 5, subject: null, url: "https://evil.example" },
      ],
    },
  );
  result.steps["4.3.swDisplayExposed"] =
    Array.isArray(displays) && displays.length === 4;
  result.steps["4.3.richCopy"] =
    displays?.[0]?.body === "Zeynep Aydın — Druckfreigabe für die Banner" &&
    displays?.[0]?.url === "/f/tok12345/m-9" &&
    displays?.[0]?.title === "Letterfold — 4 unread";
  result.steps["4.3.countOnlyCopy"] =
    displays?.[1]?.body === "New mail arrived in the register";
  result.steps["4.3.zeroCopy"] =
    displays?.[2]?.body === "The register was updated";
  result.steps["4.3.garbageSafe"] =
    displays?.[3]?.body === "The register was updated" &&
    displays?.[3]?.url === null;
  result.steps["4.3.swRoutes"] =
    swSource.includes("focused.navigate") &&
    swSource.includes("letterfold-navigate") &&
    swSource.includes("setAppBadge");
  result.steps["4.3.mockHidesRichToggle"] =
    (await page.$$eval(
      '[data-testid="rich-push-toggle"]',
      (els) => els.length,
    )) === 0;
  await ctx.close();
}

/* ================================================================ *
 * Block 9 — the pending vocabulary (slow-load honesty, 2026-11-27):
 * one-shot delayed responses over the app's own module graph (the
 * established spy-wrap pattern) prove the contract with STATE assertions:
 *   - the delayed-render rule — a pending state is NOT visible inside the
 *     first ~150 ms of a wait, appears once the wait has earned it
 *     (300 ms), and is replaced by the real content;
 *   - the reader's record skeleton (slow getMessage);
 *   - the register's head pending line on a scope switch (slow
 *     searchMessages) with the stale page staying visible;
 *   - the agenda's week-paging pending line (slow listEvents);
 *   - reduced motion: the skeleton's pulse collapses to a static block.
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  // -- the reader skeleton: the FIRST getMessage runs slow, then the sheet
  //    replaces the skeleton
  const apiUrl = await appModuleUrl(p, "/src/api/index.ts", "/src/App.vue");
  await p.evaluate(
    async ({ url }) => {
      const m = await import(/* @vite-ignore */ url);
      const b = m.getBackend();
      const om = b.getMessage.bind(b);
      window.__slow = { opens: 0, searchLatched: false };
      b.getMessage = async (id, folderPath) => {
        window.__slow.opens += 1;
        if (window.__slow.opens === 1)
          await new Promise((r) => setTimeout(r, 2_000));
        return om(id, folderPath);
      };
    },
    { url: apiUrl },
  );

  const openRows = await p.$$('[aria-label="Messages"] [role=option]');
  let opened = false;
  for (let i = 0; i < Math.min(openRows.length, 8); i++) {
    const label = ((await openRows[i].textContent()) ?? "").trim();
    if (label.startsWith("To: ")) continue; // drafts open the composer
    await openRows[i].click();
    opened = true;
    break;
  }
  result.steps["load.rowOpened"] = opened;
  // inside the window: NO skeleton (the 300 ms delayed-render rule)
  await p.waitForTimeout(150);
  result.steps["load.readerSkeletonDelayed"] =
    (await p.$$eval('[data-testid="reader-pending"]', (els) => els.length)) ===
    0;
  // earned: the skeleton shows, then the real sheet replaces it
  await p.waitForSelector('[data-testid="reader-pending"]', { timeout: 5_000 });
  result.steps["load.readerSkeletonShown"] = true;
  await p.waitForSelector("article.record-sheet", { timeout: 8_000 });
  result.steps["load.readerSkeletonReplaced"] =
    (await p.$$eval('[data-testid="reader-pending"]', (els) => els.length)) ===
    0;
  await p.keyboard.press("Escape"); // close the reader
  await p.waitForTimeout(500);

  // -- the register's head pending line: the NEXT searchMessages runs slow
  //    on a scope switch; the stale page stays visible while the line is up
  await p.evaluate(
    async ({ url }) => {
      const m = await import(/* @vite-ignore */ url);
      const b = m.getBackend();
      const os = b.searchMessages.bind(b);
      b.searchMessages = async (q) => {
        if (!window.__slow.searchLatched) {
          window.__slow.searchLatched = true;
          await new Promise((r) => setTimeout(r, 2_000));
        }
        return os(q);
      };
    },
    { url: apiUrl },
  );
  await p.locator("aside button", { hasText: "Sent" }).first().click();
  // Scope switch clears stale rows and shows the skeleton immediately (no 300ms delay)
  await p.waitForTimeout(150);
  result.steps["load.scopeSwitchShowsSkeleton"] = await p.evaluate(
    () =>
      document.querySelectorAll('[data-testid="register-skeleton"]').length >
        0 &&
      document.querySelectorAll('[aria-label="Messages"] [role=option]')
        .length === 0,
  );
  result.steps["load.registerPendingDelayed"] =
    (await p.$$eval(
      '[data-testid="register-pending"]',
      (els) => els.length,
    )) === 0;
  await p.waitForSelector('[data-testid="register-pending"]', {
    timeout: 5_000,
  });
  result.steps["load.registerPendingShown"] = true;
  await p.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="register-pending"]').length ===
      0,
    undefined,
    { timeout: 10_000 },
  );
  result.steps["load.registerPendingReplaced"] = await p.evaluate(
    () =>
      document
        .querySelector('section[aria-label="Message list"] h2')
        ?.textContent?.trim() === "Sent",
  );
  await p.screenshot({ path: join(SHOTS, "load-pending.png") });
  await ctx.close();
}

/* ---- Block 9b — agenda week-paging pending + reduced-motion collapse ---- */
{
  const { ctx, p } = await newPage();

  // g t → agenda; then ONE slow listEvents earns the paging pending line
  await p.keyboard.press("g");
  await p.keyboard.press("t");
  await p.waitForTimeout(1_200);
  const apiUrl = await appModuleUrl(p, "/src/api/index.ts", "/src/App.vue");
  await p.evaluate(
    async ({ url }) => {
      const m = await import(/* @vite-ignore */ url);
      const b = m.getBackend();
      const oe = b.listEvents.bind(b);
      window.__slowAgenda = { latched: false };
      b.listEvents = async (q) => {
        if (!window.__slowAgenda.latched) {
          window.__slowAgenda.latched = true;
          await new Promise((r) => setTimeout(r, 2_000));
        }
        return oe(q);
      };
    },
    { url: apiUrl },
  );
  await p.click('[data-testid="agenda-next"]');
  await p.waitForTimeout(150);
  result.steps["load.agendaPendingDelayed"] =
    (await p.$$eval('[data-testid="agenda-pending"]', (els) => els.length)) ===
    0;
  await p.waitForSelector('[data-testid="agenda-pending"]', { timeout: 5_000 });
  result.steps["load.agendaPendingShown"] = true;
  await p.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="agenda-pending"]').length === 0,
    undefined,
    { timeout: 10_000 },
  );
  result.steps["load.agendaPendingReplaced"] = await p.isVisible(
    'section[aria-label="Agenda"] >> text=+1 wk',
  );
  await ctx.close();
}

{
  // reduced motion: the same slow open (a LONG one — the assertions must
  // have a wide, load-proof window between reveal and replacement), but
  // the skeleton's pulse must be collapsed to a static block
  const { ctx, p } = await newPage(1440, 900, { reducedMotion: "reduce" });
  const apiUrl = await appModuleUrl(p, "/src/api/index.ts", "/src/App.vue");
  await p.evaluate(
    async ({ url }) => {
      const m = await import(/* @vite-ignore */ url);
      const b = m.getBackend();
      const om = b.getMessage.bind(b);
      window.__slowReduce = { opens: 0 };
      b.getMessage = async (id, folderPath) => {
        window.__slowReduce.opens += 1;
        if (window.__slowReduce.opens === 1)
          await new Promise((r) => setTimeout(r, 2_500));
        return om(id, folderPath);
      };
    },
    { url: apiUrl },
  );
  const reduceRows = await p.$$('[aria-label="Messages"] [role=option]');
  for (let i = 0; i < Math.min(reduceRows.length, 8); i++) {
    const label = ((await reduceRows[i].textContent()) ?? "").trim();
    if (label.startsWith("To: ")) continue;
    await reduceRows[i].click();
    break;
  }
  // compound selector: the element we assert on IS the one waited for
  await p.waitForSelector('[data-testid="reader-pending"] .skeleton', {
    timeout: 5_000,
  });
  result.steps["load.reducedMotionSkeletonShown"] = true;
  result.steps["load.reducedMotionPulseCollapsed"] = await p.$eval(
    '[data-testid="reader-pending"] .skeleton',
    (el) => parseFloat(getComputedStyle(el).animationDuration || "0") <= 1,
  );
  await p.waitForSelector("article.record-sheet", { timeout: 8_000 });
  result.steps["load.reducedMotionStillReplaced"] =
    (await p.$$eval('[data-testid="reader-pending"]', (els) => els.length)) ===
    0;
  await ctx.close();
}

/* ================================================================ *
 * Block — review round 2, finding 1: the shared dismissal contract.
 * daisyUI <details class="dropdown"> only toggles on its own summary —
 * every floating surface now closes on (a) a pointerdown outside the
 * popover, (b) Escape with focus returned to the trigger, and (c) a view
 * or scope change. Probed state-based (details.open) on the theme picker,
 * the Filter disclosure and the date-range menu.
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  const detailsOf = (testid) =>
    `document.querySelector('[data-testid="${testid}"]')?.closest("details")`;
  const isOpen = (testid) =>
    p.evaluate((expr) => Boolean(eval(expr)?.open), detailsOf(testid));

  // -- theme picker: Escape closes and hands focus back to the trigger --
  await p.click('summary[aria-label="Choose theme"]');
  await p.waitForSelector('[data-testid="theme-menu"]', { timeout: 5_000 });
  result.steps["r2f1.themeOpens"] = await isOpen("theme-menu");
  await p.keyboard.press("Escape");
  await p.waitForTimeout(250);
  result.steps["r2f1.themeEscapeCloses"] = await p.evaluate(
    () =>
      !document.querySelector('[data-testid="theme-menu"]')?.closest("details")
        ?.open,
  );
  result.steps["r2f1.themeFocusBack"] = await p.evaluate(
    () => document.activeElement?.getAttribute("aria-label") === "Choose theme",
  );

  // -- theme picker: an outside pointerdown closes it --
  await p.click('summary[aria-label="Choose theme"]');
  await p.waitForSelector('[data-testid="theme-menu"]', { timeout: 5_000 });
  await p.click('section[aria-label="Message list"] h2');
  await p.waitForTimeout(250);
  result.steps["r2f1.themeOutsideCloses"] = await p.evaluate(
    () =>
      !document.querySelector('[data-testid="theme-menu"]')?.closest("details")
        ?.open,
  );

  // -- View menu (2026-12-10 part 2): outside click AND Escape --
  await p.click('[data-testid="view-menu"]');
  await p.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
    timeout: 5_000,
  });
  result.steps["r2f1.filtersOpen"] = await isOpen("view-menu");
  await p.click('section[aria-label="Message list"] h2');
  await p.waitForTimeout(250);
  result.steps["r2f1.filtersOutsideCloses"] = await p.evaluate(
    () =>
      !document.querySelector('[data-testid="view-menu"]')?.closest("details")
        ?.open,
  );
  await p.click('[data-testid="view-menu"]');
  await p.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
    timeout: 5_000,
  });
  await p.keyboard.press("Escape");
  await p.waitForTimeout(250);
  result.steps["r2f1.filtersEscapeCloses"] = await p.evaluate(
    () =>
      !document.querySelector('[data-testid="view-menu"]')?.closest("details")
        ?.open,
  );
  result.steps["r2f1.filtersFocusBack"] = await p.evaluate(
    () => document.activeElement?.getAttribute("data-testid") === "view-menu",
  );

  // -- the date presets ride inside the View menu: Escape closes it --
  await p.click('[data-testid="view-menu"]');
  await p.waitForSelector('[data-testid="date-range-value"]', {
    timeout: 5_000,
  });
  result.steps["r2f1.rangeOpens"] = await p.evaluate(() =>
    Boolean(
      [...document.querySelectorAll("details")].find(
        (d) => d.open && d.querySelector('[data-testid="date-range-value"]'),
      ),
    ),
  );
  await p.keyboard.press("Escape");
  await p.waitForTimeout(250);
  result.steps["r2f1.rangeEscapeCloses"] = await p.evaluate(
    () =>
      ![...document.querySelectorAll("details")].some(
        (d) => d.open && d.querySelector('[data-testid="date-range-value"]'),
      ),
  );

  // -- a scope change closes whatever floats (the operators-help panel too) --
  await p.click('summary[aria-label="Choose theme"]');
  await p.waitForSelector('[data-testid="theme-menu"]', { timeout: 5_000 });
  await p.click('summary[data-testid="operator-help-trigger"]');
  await p.waitForSelector('[data-testid="operator-help"]', { timeout: 5_000 });
  await p.locator("aside button", { hasText: "Inbox" }).first().click();
  await p.waitForTimeout(600);
  result.steps["r2f1.scopeChangeClosesAll"] = await p.evaluate(() => {
    const theme =
      document.querySelector('[data-testid="theme-menu"]')?.closest("details")
        ?.open ?? false;
    const help =
      document
        .querySelector('[data-testid="operator-help"]')
        ?.closest("details")?.open ?? false;
    return !theme && !help;
  });
  await ctx.close();
}

/* ================================================================ *
 * Block — 2026-12-10 part 2 head contract (supersedes the round-2
 * "one line" pin): row 1 = select-all + title + ONE View trigger;
 * below it a labelled chips row (Unread / Flagged / Attachments). The
 * trigger names its badge in the aria-label.
 * ================================================================ */
{
  const { ctx, p } = await newPage();
  const head = await p.evaluate(() => {
    const title = document
      .querySelector('[data-testid="register-head"] h2')
      ?.getBoundingClientRect();
    const chip = document
      .querySelector('[data-testid="chip-unread"]')
      ?.getBoundingClientRect();
    const chipTexts = ["chip-unread", "chip-flagged", "chip-attachments"].map(
      (id) =>
        (
          document.querySelector(`[data-testid="${id}"]`)?.textContent ?? ""
        ).trim(),
    );
    return {
      chipBelowTitle: chip && title ? chip.top >= title.bottom - 4 : false,
      chipTexts,
      aria: document
        .querySelector('[data-testid="view-menu"]')
        ?.getAttribute("aria-label"),
      paneW:
        document
          .querySelector('[data-testid="register-head"]')
          ?.closest("section")
          ?.getBoundingClientRect().width ?? 0,
    };
  });
  result.steps["r2f2.headChipsRow"] =
    head.chipBelowTitle &&
    head.chipTexts.join(" ") === "Unread Flagged Attachments" &&
    head.paneW > 350;
  result.steps["r2f2.triggerNamed"] =
    (head.aria ?? "") === "View and filters" ||
    /^View and filters — \d+ active$/.test(head.aria ?? "");
  await ctx.close();
}

/* ================================================================ *
 * Block — review round 2, finding 3: the agenda row STACKS below md.
 * The 11em time column + meta chips left ~100 px for titles on a phone
 * ("Vorstands…"), and a cancelled 18:00 event showed no title at all.
 * At 390 the title takes the full width; at desktop the register row
 * stays single-line (md:contents dissolves the stack).
 * ================================================================ */
{
  const { ctx, p } = await newPage(390, 844, { hasTouch: true });
  await p.click('nav[aria-label="Phone navigation"] button:has-text("Agenda")');
  await p.waitForSelector('section[aria-label="Agenda"] li .block.truncate', {
    timeout: 10_000,
  });
  const stacked = await p.evaluate(() => {
    const titles = [
      ...document.querySelectorAll(
        'section[aria-label="Agenda"] li .block.truncate',
      ),
    ];
    const first = titles[0];
    const time = first?.closest("li")?.querySelector(".tabular");
    if (!first || !time) return { w: 0, stacked: false };
    const tb = first.getBoundingClientRect();
    const sb = time.getBoundingClientRect();
    return { w: Math.round(tb.width), stacked: tb.top >= sb.bottom - 2 };
  });
  result.steps["r2f3.titleFullWidthAt390"] = stacked.w >= 120;
  result.steps["r2f3.titleStacksBelowTime"] = stacked.stacked;
  const cancelled = await p.evaluate(() => {
    const el = [
      ...document.querySelectorAll(
        'section[aria-label="Agenda"] li .block.truncate',
      ),
    ].find((n) => /Vernissage/.test(n.textContent ?? ""));
    if (!el) return false;
    const box = el.getBoundingClientRect();
    return box.width >= 80 && box.height > 0;
  });
  result.steps["r2f3.cancelledTitleVisible"] = cancelled;
  await ctx.close();

  // desktop parity: the event row stays one line (title on the time's line)
  const { ctx: dctx, p: dp } = await newPage();
  await dp.keyboard.press("g");
  await dp.keyboard.press("t");
  await dp.waitForSelector('section[aria-label="Agenda"] li .block.truncate', {
    timeout: 10_000,
  });
  result.steps["r2f3.desktopSingleLine"] = await dp.evaluate(() => {
    const li = document.querySelector('section[aria-label="Agenda"] li');
    const title = li?.querySelector(".block.truncate")?.getBoundingClientRect();
    const time = li?.querySelector(".tabular")?.getBoundingClientRect();
    const box = li?.getBoundingClientRect();
    if (!title || !time || !box) return false;
    return Math.abs(title.top - time.top) < 6 && box.height < 60;
  });
  await dctx.close();
}

/* ================================================================ *
 * Block — review round 2, finding 4: the contacts A–Z index at 390.
 * One row of 26 letters (own full-width line below sm), every cell on
 * the ≥44 px touch ring, and a tap still filters. The org line's
 * ellipsis truncation is pinned too (the reviewer read it as clipping —
 * the honest assertion: ellipsis style active, no hidden overflow).
 * ================================================================ */
{
  const { ctx, p } = await newPage(390, 844, { hasTouch: true });
  await p.click(
    'nav[aria-label="Phone navigation"] button:has-text("Contacts")',
  );
  await p.waitForSelector('button[aria-label^="Jump to names"]', {
    timeout: 10_000,
  });
  const index = await p.evaluate(() => {
    const letters = [
      ...document.querySelectorAll(
        'button[aria-label^="Jump to names"], button[aria-label^="No loaded name"]',
      ),
    ];
    const tops = new Set(
      letters.map((el) => Math.round(el.getBoundingClientRect().top)),
    );
    const first = letters[0]?.getBoundingClientRect();
    const line2 = document.querySelector(
      '[aria-label="Contacts"] [role=option] span.block.truncate.agate, [aria-label="Contacts"] [role=option] .agate.block',
    );
    return {
      count: letters.length,
      rows: tops.size,
      cellW: Math.round(first?.width ?? 0),
      hitH: Math.round((first?.height ?? 0) + 16), // --hit-inset:-8px → +16
      orgEllipsis: line2
        ? getComputedStyle(line2).textOverflow === "ellipsis"
        : false,
      // "ellipsizes" means the CSS contract (ellipsis + no visible overflow),
      // NOT "the string happens to fit" — at 390px every real org line is
      // expected to truncate
      orgClips: line2
        ? getComputedStyle(line2).overflow === "hidden" ||
          getComputedStyle(line2).overflowX === "hidden"
        : false,
    };
  });
  result.steps["r2f4.alphabetOneRowAt390"] =
    index.count === 26 && index.rows === 1;
  result.steps["r2f4.cellsNarrow"] = index.cellW <= 16;
  result.steps["r2f4.touchRing44"] = index.hitH >= 44;
  result.steps["r2f4.orgLineEllipsizes"] = index.orgEllipsis && index.orgClips;
  // a jump still filters (behavior intact under the new cells)
  await p.click('button[aria-label="Jump to names starting with D"]');
  await p.waitForTimeout(700);
  result.steps["r2f4.jumpFilters"] = await p.evaluate(() => {
    const note = !!document.querySelector('[data-testid="initial-note"]');
    const rows = document.querySelectorAll(
      '[aria-label="Contacts"] [role=option]',
    ).length;
    return note && rows > 0;
  });
  await ctx.close();
}

/* ================================================================ *
 * Block — review round 2, finding 6 + the 2026-12-10 overhaul, probed
 * in mock mode. (a) chosen settings speak in tint alone (part 3: no
 * .active-rule anywhere); (b) the header carries NO global
 * unread pill (retired) — the rail's All-mail row carries the reconciled
 * tally; (c) account and folder rows show the unread count ONLY (no
 * total · unread pairs; Drafts shows its total); (d) tag chips are
 * quiet solid chips, not dashed placeholders.
 * ================================================================ */
{
  const { ctx, p } = await newPage();

  // (b) no global unread pill in the header; the rail tally is present
  result.steps["r2f6.noGlobalUnreadPill"] = await p.evaluate(() => {
    const pill = document.querySelector('header [title^="Unread across"]');
    const allMail = [...document.querySelectorAll("aside button")].find((b) =>
      (b.textContent ?? "").trim().startsWith("All mail"),
    );
    const tally =
      allMail?.querySelector("span.tabular")?.textContent?.trim() ?? "";
    return !pill && /^\d+$/.test(tally) && Number(tally) > 0;
  });

  // (c) one number per row: no "·" pair anywhere in the folder tree, and
  // at least one folder row shows a lone unread count
  result.steps["r2f6.unreadOnlyCounts"] = await p.evaluate(() => {
    const rows = [
      ...document.querySelectorAll('[data-testid="folder-scroll"] button'),
    ];
    if (rows.some((el) => /·/.test(el.textContent ?? ""))) return false;
    const withCount = rows.filter((el) => {
      const span = el.querySelector("span.tabular");
      return span && /^\d+$/.test((span.textContent ?? "").trim());
    });
    return withCount.length > 0;
  });

  // (a) a chosen settings card speaks in tint alone — part 3 retires
  // the .active-rule left rule everywhere (it curved oddly on rounded
  // rows); the checked option's label carries the primary tint and NO
  // inset-shadow rule (Appearance renders expanded — P5 item 19).
  await p.click('button[aria-label="Settings"]');
  await p.waitForTimeout(500);
  result.steps["r2f6.tintSelectionNoRule"] = await p.evaluate(() => {
    const checked = document.querySelector(
      'label:has(input[type="radio"]:checked)',
    );
    if (!checked) return false;
    const cls = typeof checked.className === "string" ? checked.className : "";
    return (
      cls.includes("bg-primary/10") &&
      !cls.includes("active-rule") &&
      getComputedStyle(checked).boxShadow === "none"
    );
  });

  // (d) tag chips render as quiet solid chips inside the View menu
  await p.click('aside [role=tab]:has-text("Mail")');
  await p.waitForTimeout(700);
  await p.click('[data-testid="view-menu"]');
  await p.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
    timeout: 3_000,
  });
  result.steps["r2f6.tagChipsSolid"] = await p.evaluate(() => {
    const chips = [
      ...document.querySelectorAll(
        'div[role="menu"][aria-label="View and filters"] .tag-chip',
      ),
    ];
    if (chips.length === 0) return false;
    return chips.every(
      (el) => parseFloat(getComputedStyle(el).borderLeftWidth) === 0,
    );
  });
  await p.keyboard.press("Escape");
  await ctx.close();

  // (b) phone (2026-12-10): the header row is menu + search pill + gear —
  // no unread pill, no status chip, no "?" help, no New/Compose button;
  // compose is the floating button above the bottom nav instead
  const { ctx: pctx, p: pp } = await newPage(390, 844, { hasTouch: true });
  result.steps["r2f6.phoneQuietHeader"] = await pp.evaluate(() => {
    const header = document.querySelector("header");
    if (!header) return false;
    const visible = (el) =>
      !!el &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).display !== "none";
    const noPill = !header.querySelector('[title^="Unread across"]');
    const statusChip = header.querySelector('[data-testid="status-chip"]');
    const noStatus = !visible(statusChip);
    const help = header.querySelector('[data-testid="operator-help-trigger"]');
    const noHelp = !visible(help);
    const composeBtn = [...header.querySelectorAll("button")].some((b) =>
      /^\s*(New|Compose)\s*$/.test(b.textContent ?? ""),
    );
    const fab = [
      ...document.querySelectorAll(
        'button[aria-label="Compose — new message"]',
      ),
    ].some(visible);
    return noPill && noStatus && noHelp && !composeBtn && fab;
  });
  await pctx.close();
}

result.steps.errorsCount = result.errors.length;
// The verdict (shared contract, review fix — the old filter missed
// string/undefined failure markers). Informational captures and
// diagnostics are listed; everything else must pass.
finish("tier2-mock-check", result, {
  info: [
    "listUrlWas",
    "2.3.dividerCount",
    "2.3.dividersAfterLoadMore",
    "2.6.debugDropped",
    "2.6.debugAfter",
    "2.11.count",
    "errorsCount",
  ],
});
await browser.close();
