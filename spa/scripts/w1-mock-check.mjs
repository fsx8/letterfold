/* One-off: mock-mode regression with the W1 write tier (in-memory demo register).
 * Covers: register + reader + move picker flows (original scope) plus the
 * reviewer regressions: batch bar inside its pane (1440 + 390), reader
 * sheet inside the phone viewport (390), reader toolbar counter/Print
 * visible on narrow desktops (1366), folio ⇄ rail sync, and no ghost Move
 * picker after a scope switch. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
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
      } catch {}
    }
  }
  throw new Error("no chrome");
}

const BASE = process.env.MOCK_BASE ?? "http://localhost:5173";
const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ["--no-sandbox"],
});
const result = { steps: {}, errors: [] };

/** Fresh page; wires page-error collection. */
async function newPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => {
    if (!isBenignPageError(String(e)))
      result.errors.push(`w${width}: ${String(e).slice(0, 120)}`);
  });
  await p.goto(BASE, { waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  return { ctx, p };
}

/** Click the first row that is a mail (rows may lead with a draft entry —
 *  "To: " prefix — which opens the composer, not the reader). */
async function clickMailRow(p) {
  const rows = await p.$$('[aria-label="Messages"] [role=option]');
  for (let i = 0; i < Math.min(rows.length, 6); i++) {
    const label = ((await rows[i].textContent()) ?? "").trim();
    if (label.startsWith("To: ")) continue; // draft row → composer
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

const batchButtonsInsidePane = (p) =>
  p.evaluate(() => {
    const section = document.querySelector(
      'section[aria-label="Message list"]',
    );
    const pane = section.getBoundingClientRect();
    const bar = section.querySelector('[data-testid="register-head"]');
    const els = [...(bar?.querySelectorAll("button, summary") ?? [])].filter(
      (el) => el.getClientRects().length > 0,
    );
    const rects = els.map((b) => {
      const r = b.getBoundingClientRect();
      return {
        label: (b.getAttribute("aria-label") ?? b.textContent ?? "")
          .trim()
          .slice(0, 12),
        left: Math.round(r.left),
        right: Math.round(r.right),
      };
    });
    return {
      rects,
      offenders: rects.filter(
        (r) => r.left < pane.left - 0.5 || r.right > pane.right + 0.5,
      ),
      paneRight: Math.round(pane.right),
    };
  });

/* ---- desktop 1440×900: reader, move picker, batch bar, folio ---- */
{
  const { ctx, p } = await newPage(1440, 900);
  result.steps.rows = await p.$$eval(
    '[aria-label="Messages"] [role=option]',
    (els) => els.length,
  );
  result.steps.selectVisible = await p.isVisible(
    '[data-testid="select-all-visible"]',
  );

  // open a demo message and use the reader Move picker — NOT the seeded demo
  // draft: since W2 (Stage 3) a drafts-folder row opens the composer, which
  // would block the move-picker flow this check exercises.
  result.steps.openedReader = await clickMailRow(p);

  await p.click("article details.dropdown summary");
  await p.waitForSelector("article .dropdown-content:visible", {
    timeout: 3000,
  });
  await p.click('article .dropdown-content button:has-text("Newsletter")');
  await p.waitForTimeout(900);
  result.steps.moveToast = await p
    .$eval(".toast", (el) => el.textContent?.trim().slice(0, 60))
    .catch(() => null);

  /* F6: the batch-bar Move picker must not linger open (and disabled) after
   * the scope switch dropped its entries; Escape must close a live one. */
  /* The entry is the head select-all checkbox (2026-12-10 part 2): one
   * click enters select mode with every loaded row checked — click it
   * again to clear, so the flow resumes from an EMPTY batch exactly as
   * the old Select button left it. */
  const ensureSelectMode = async () => {
    if (!(await p.isVisible('button[aria-label="Leave selection mode"]'))) {
      await p.locator('[data-testid="select-all-visible"]').click();
      await p.waitForTimeout(200);
      await p.locator('[data-testid="select-all-visible"]').click();
      await p.waitForTimeout(150);
    }
  };
  await p.waitForSelector('[data-testid="select-all-visible"]', {
    timeout: 8000,
  });
  await ensureSelectMode();
  await p
    .locator('[aria-label="Messages"] [role=option] input[type=checkbox]')
    .first()
    .click();
  await p.click('section[aria-label="Message list"] details.dropdown summary');
  await p.waitForSelector(
    'section[aria-label="Message list"] .dropdown-content:visible',
    { timeout: 3000 },
  );
  await p.locator("aside button", { hasText: "Newsletter" }).first().click();
  await p.waitForTimeout(1200);
  result.steps.noGhostPicker = await p.evaluate(() => {
    const list = document.querySelector('section[aria-label="Message list"]');
    return [...list.querySelectorAll("details.dropdown")].every(
      (d) => !d.hasAttribute("open"),
    );
  });
  // a live picker closes on Escape
  await ensureSelectMode();
  await p
    .locator('[aria-label="Messages"] [role=option] input[type=checkbox]')
    .first()
    .click();
  await p.click('section[aria-label="Message list"] details.dropdown summary');
  await p.waitForSelector(
    'section[aria-label="Message list"] .dropdown-content:visible',
    { timeout: 3000 },
  );
  await p.keyboard.press("Escape");
  await p.waitForTimeout(300);
  result.steps.escapeClosesPicker = await p.evaluate(() => {
    const list = document.querySelector('section[aria-label="Message list"]');
    return [...list.querySelectorAll("details.dropdown")].every(
      (d) => !d.hasAttribute("open"),
    );
  });

  /* F2 (desktop): every batch-bar control inside the pane (Done!). */
  await ensureSelectMode();
  await p.locator("input[type=checkbox]").first().click();
  await p.waitForTimeout(300);
  result.steps.batchBarDesktop = await batchButtonsInsidePane(p);
  // the derived gate (the raw rects stay informational)
  result.steps.batchBarFitsDesktop =
    result.steps.batchBarDesktop.offenders.length === 0;
  if (await p.isVisible('button[aria-label="Leave selection mode"]')) {
    await p.click('button[aria-label="Leave selection mode"]');
  }

  /* F5: the rail's All-mail tally is locally reconciled — a read toggle
   * moves it immediately, without waiting on the 60 s poll. (The header
   * folio pill was retired 2026-12-10; the rail row is the tally's home.) */
  const railText = () =>
    p.evaluate(() => {
      const btn = [...document.querySelectorAll("aside button")].find((b) =>
        (b.textContent ?? "").trim().startsWith("All mail"),
      );
      return btn?.querySelector("span.tabular")?.textContent?.trim() ?? "0";
    });
  result.folioUnread = { start: await railText(), rail: await railText() };
  const unreadRow = p
    .locator('[aria-label="Messages"] [role=option]:has(.unread-dot)')
    .filter({ hasNotText: "To: " })
    .first();
  await unreadRow.hover();
  await unreadRow
    .locator('button[title="Mark read"], button[aria-label="Mark read"]')
    .first()
    .click();
  await p
    .waitForFunction(
      (prev) => {
        const btn = [...document.querySelectorAll("aside button")].find((b) =>
          (b.textContent ?? "").trim().startsWith("All mail"),
        );
        const rail =
          btn?.querySelector("span.tabular")?.textContent?.trim() ?? "0";
        return rail !== prev && Number(rail) >= 0;
      },
      result.folioUnread.start,
      { timeout: 8_000, polling: 250 },
    )
    .catch(() => {});
  result.folioUnread.end = await railText();
  result.folioUnread.endRail = result.folioUnread.end;
  result.steps.folioSyncs = result.folioUnread.end !== result.folioUnread.start;

  await ctx.close();
}

/* ---- desktop 1366×768: reader counter + Print in viewport ---- */
{
  const { ctx, p } = await newPage(1366, 768);
  await clickMailRow(p);
  result.steps.toolbar1366 = await p.evaluate(() => {
    // part 3: the counter + prev/next sit at the toolbar's right end;
    // Print lives in the More-actions kebab (a summary's
    // next element sibling chain), so the viewport check reads the kebab
    const counter = [
      ...document.querySelectorAll("article.record-sheet span"),
    ].find((s) => /^\d+ \/ [\d,]+$/.test((s.textContent ?? "").trim()));
    const toolbar = document.querySelector('[data-testid="reader-toolbar"]');
    const printBtn = toolbar?.querySelector(
      'summary[aria-label="More actions"]',
    );
    const cr = counter?.getBoundingClientRect();
    const pr = printBtn?.getBoundingClientRect();
    return {
      counterLines: cr ? Math.round(cr.height / 16) : null,
      counterRight: cr ? Math.round(cr.right) : null,
      printRight: pr ? Math.round(pr.right) : null,
      innerWidth: window.innerWidth,
      docScroll: document.documentElement.scrollWidth,
    };
  });
  result.steps.toolbarFits1366 =
    result.steps.toolbar1366.counterLines === 1 &&
    (result.steps.toolbar1366.counterRight ?? 9e9) <=
      result.steps.toolbar1366.innerWidth &&
    (result.steps.toolbar1366.printRight ?? 9e9) <=
      result.steps.toolbar1366.innerWidth &&
    result.steps.toolbar1366.docScroll <= result.steps.toolbar1366.innerWidth;
  await ctx.close();
}

/* ---- phone 390×844: the reader sheet never overflows; batch bar wraps ---- */
{
  const { ctx, p } = await newPage(390, 844);
  await clickMailRow(p);
  const readerFit = await p.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    sectionW: Math.round(
      document
        .querySelector('[aria-label="Message reader"]')
        ?.getBoundingClientRect().width ?? 0,
    ),
    toolbarOverflow: (() => {
      const t = document.querySelector('[data-testid="reader-toolbar"]');
      return t ? t.scrollWidth - t.clientWidth : 0;
    })(),
  }));
  result.steps.reader390 = readerFit;
  result.steps.readerFits390 =
    readerFit.docScroll <= readerFit.innerWidth &&
    readerFit.sectionW === readerFit.innerWidth;

  /* review #1: EVERY route must fit the phone viewport — settings (527 px)
   * and agenda (472 px) used to slice off-screen because the shell's grid
   * track was `1fr` (= minmax(auto, 1fr)) and a wide child widened it. */
  result.steps.routeOverflow390 = {};
  for (const route of ["/", "/settings", "/agenda", "/contacts"]) {
    await p.goto(`${BASE}${route}`, { waitUntil: "domcontentloaded" });
    await p.waitForTimeout(900);
    result.steps.routeOverflow390[route] = await p.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
  }
  result.steps.routeFits390 = Object.values(
    result.steps.routeOverflow390,
  ).every((m) => m.scrollWidth <= m.innerWidth);

  // back to the list; select mode on a phone — the entry is the head
  // select-all checkbox (2026-12-10 part 2), the batch bar must wrap,
  // not clip
  await p.goto(BASE, { waitUntil: "domcontentloaded" });
  await p.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  await p.waitForTimeout(600);
  await p.locator('[data-testid="select-all-visible"]').click();
  await p.waitForTimeout(300);
  await p.locator("input[type=checkbox]").first().click();
  await p.waitForTimeout(300);
  result.steps.batchBarPhone = await batchButtonsInsidePane(p);
  result.steps.batchBarFits390 =
    result.steps.batchBarPhone.offenders.length === 0;
  // leaving selection mode must be reachable (tap Done)
  await p.click('button[aria-label="Leave selection mode"]');
  result.steps.doneTappable =
    (await p.locator('button[aria-label="Leave selection mode"]').count()) ===
    0;
  await ctx.close();
}

/* settings still work in mock (kept from the original check) */
{
  const { ctx, p } = await newPage(1440, 900);
  await p.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(800);
  result.steps.actionsCard = await p.isVisible("text=Mark as read on open");
  result.steps.demoNote = await p.isVisible("text=Demo data");
  await p.screenshot({
    path: "../docs/local/screenshots/round3/w1-mock-demo.png",
  });
  result.steps["w1-mock-demo"] = "captured";
  await ctx.close();
}

/* ---- Tier 1 WP 1.7, updated by owner feedback item 4 (2026-11-26): the
 * "Discarded — kept by Thunderbird" SECTION is gone — junk/trash render
 * as ordinary muted rows at the list's bottom. The behavioral protections
 * stay: no Select / batch controls in those scopes. ---- */
{
  const { ctx, p } = await newPage(1440, 900);
  result.steps.discardedHeadingGone = !(await p.isVisible(
    "text=Discarded — kept by Thunderbird",
  ));
  // trash and junk are rows of the account's folder list, at its bottom
  result.steps.discardedAsOrdinaryRows = await p.evaluate(() => {
    const rows = [
      ...document.querySelectorAll(
        '[data-testid="folder-scroll"] .group\\/folder',
      ),
    ];
    const names = rows.map((el) => el.textContent?.trim() ?? "");
    const trashIdx = names.findIndex((n) => n.includes("Trash"));
    const junkIdx = names.findIndex((n) => n.includes("Junk"));
    if (trashIdx < 0 || junkIdx < 0) return false;
    const lastIdx = rows.length - 1;
    // both sit in the last third of the list and AFTER every normal folder
    return (
      trashIdx > lastIdx - 3 && junkIdx > lastIdx - 3 && junkIdx < trashIdx
    );
  });
  result.steps.discardedMuted = await p.evaluate(() => {
    const row = [
      ...document.querySelectorAll(
        '[data-testid="folder-scroll"] .group\\/folder',
      ),
    ].find((el) => el.textContent?.includes("Trash"));
    const label = row?.querySelector("button.flex-1");
    return label?.className.includes("text-base-content/65") ?? false;
  });
  // scope into the account's Trash via its ordinary row
  const trashBtn = p.locator("aside button", { hasText: "Trash" }).first();
  await trashBtn.click();
  await p.waitForTimeout(1_200);
  result.steps.discardedScopeSelectHidden =
    (await p.$$eval(
      '[data-testid="select-all-visible"]',
      (els) => els.length,
    )) === 0;
  result.steps.discardedScopeHead = await p.$eval(
    'section[aria-label="Message list"] h2',
    (el) => el.textContent?.trim(),
  );
  // the scope renders rows (the demo Trash seeds junk mail via discard flows —
  // honest empty is also acceptable, but Select must stay hidden either way)
  result.steps.discardedRows = await p.$$eval(
    '[aria-label="Messages"] [role=option]',
    (els) => els.length,
  );
  // back to All mail → Select returns
  await p.locator("aside button", { hasText: "All mail" }).first().click();
  await p.waitForTimeout(1_200);
  result.steps.selectBackAfterDiscarded = await p.isVisible(
    '[data-testid="select-all-visible"]',
  );
  await ctx.close();
}

/* ---- Tier 1 WP 2.6: thread row actions + reply-to-newest ---- */
{
  const { ctx, p } = await newPage(1440, 900);
  await p.fill("#letterfold-search", "second round of variants");
  await p.waitForTimeout(900);
  await p
    .locator('[aria-label="Messages"] [role=option]', {
      hasText: "second round",
    })
    .first()
    .click();
  await p.waitForSelector("article.record-sheet", { timeout: 10_000 });
  await p.waitForSelector('section[aria-label="Conversation"]', {
    timeout: 15_000,
  });
  // reply-to-newest opens the composer prefilled as a reply draft
  result.steps.threadReplyButton = await p.isVisible(
    'button[aria-label="Reply to the newest message in this thread"]',
  );
  await p.click(
    'button[aria-label="Reply to the newest message in this thread"]',
  );
  await p.waitForSelector('[aria-label="Drafts composer"]', {
    timeout: 10_000,
  });
  result.steps.threadReplyPrefilled = (
    await p.$eval("#compose-subject", (el) => el.value)
  ).startsWith("Re:");
  await p.keyboard.press("Escape");
  await p.waitForSelector('[aria-label="Drafts composer"]', {
    state: "detached",
    timeout: 10_000,
  });
  // per-row flag toggle: hover a non-current row, click its flag action.
  // The honest signal is the row's own state: the action's title flips
  // Flag ⇄ Remove flag with summary.flagged (the toast is transient and
  // may already have rotated away — the rendered title cannot lie).
  const rows = p
    .locator('section[aria-label="Conversation"] li')
    .filter({ hasNotText: "this message" });
  const first = rows.first();
  await first.locator("button").first().hover();
  const flagBefore = await first
    .locator('button[title="Flag"], button[title="Remove flag"]')
    .first()
    .getAttribute("title");
  await first
    .locator('button[title="Flag"], button[title="Remove flag"]')
    .first()
    .click();
  await p.waitForTimeout(900);
  const flagAfter = await first
    .locator('button[title="Flag"], button[title="Remove flag"]')
    .first()
    .getAttribute("title")
    .catch(() => null);
  result.steps.threadRowFlagToggled =
    flagAfter !== null && flagAfter !== flagBefore;
  // jump-to-folder: the expanded transcript's "in <folder>" link re-scopes
  // (the row's own toggle button carries aria-expanded; the link lives in
  // the row's meta paragraph, so hidden Move-menu folder buttons named
  // "…" can't shadow it)
  await first.locator("button[aria-expanded]").click();
  await p.waitForTimeout(600);
  const jump = first.locator("p button", { hasText: "in " }).first();
  if (await jump.isVisible().catch(() => false)) {
    const before = await p.$eval(
      'section[aria-label="Message list"] h2',
      (el) => el.textContent?.trim(),
    );
    await jump.click();
    await p.waitForTimeout(1_200);
    const after = await p.$eval('section[aria-label="Message list"] h2', (el) =>
      el.textContent?.trim(),
    );
    result.steps.threadJumpRescopes = before !== after;
  } else {
    result.steps.threadJumpRescopes = "no folded transcript shown";
  }
  await ctx.close();
}

/* ---- Tier 1 WP 3.1/3.3: Sync-now + collapse + rail-side create ---- */
{
  const { ctx, p } = await newPage(1440, 900);
  // WP 3.3: collapse the Clients branch → its child leaves the rail; reopen.
  const clientsRow = () =>
    p.locator("aside button", { hasText: "Clients" }).first();
  await clientsRow().waitFor({ timeout: 8_000 });
  const collapseBtn = p.locator('aside button[aria-label="Collapse Clients"]');
  result.steps.collapseChevronShown = await collapseBtn.isVisible();
  await collapseBtn.click();
  await p.waitForTimeout(400);
  result.steps.collapseHidesChild =
    (await p.$$eval("aside button", (els) =>
      els.some((b) => (b.textContent ?? "").includes("Bauhaus-Medien")),
    )) === false;
  await p.click('aside button[aria-label="Expand Clients"]');
  await p.waitForTimeout(400);
  result.steps.collapseReopens = await p.$$eval("aside button", (els) =>
    els.some((b) => (b.textContent ?? "").includes("Bauhaus-Medien")),
  );

  // WP 3.3: rail-side folder create under Clients.
  await p.fill("#letterfold-search", "");
  await p.waitForTimeout(600);
  await clientsRow().hover();
  await p.click('aside button[aria-label="New folder under Clients"]');
  await p.waitForSelector('aside input[aria-label="New folder name"]', {
    timeout: 5_000,
  });
  await p.fill('aside input[aria-label="New folder name"]', "Rail-made");
  await p.press('aside input[aria-label="New folder name"]', "Enter");
  await p.waitForTimeout(1_200);
  result.steps.railCreateToast = await p.$$eval(".toast", (els) =>
    els.some((t) => (t.textContent ?? "").includes("Folder Rail-made created")),
  );
  result.steps.railCreateRow = await p.$$eval("aside button", (els) =>
    els.some((b) => (b.textContent ?? "").includes("Rail-made")),
  );

  // WP 3.1: per-row Sync-now — a demo message arrives, the register picks it up.
  await p.locator("aside button", { hasText: "Inbox" }).first().click();
  await p.waitForTimeout(1_000);
  const inboxRow = p
    .locator("aside div", {
      has: p.locator('button[aria-label^="Sync now: Inbox"]'),
    })
    .first();
  await p
    .locator('aside button[aria-label^="Sync now: Inbox"]')
    .first()
    .hover();
  await p.click('aside button[aria-label^="Sync now: Inbox"]').catch(() => {});
  // The busy window is the mock's own 300 ms refresh delay — poll for the
  // spinner/disabled state instead of a fixed sleep that can land late
  // (the old 300 ms sleep raced the delay and read the settled button).
  result.steps.syncPending = await p
    .waitForFunction(
      () =>
        [
          ...document.querySelectorAll(
            'aside button[aria-label^="Sync now: Inbox"]',
          ),
        ].some((b) => b.disabled || b.querySelector(".animate-spin") !== null),
      { timeout: 1_000 },
    )
    .then(() => true)
    .catch(() => false);
  await p.waitForTimeout(1_800);
  result.steps.syncToast = await p.$$eval(".toast", (els) =>
    els.some((t) =>
      (t.textContent ?? "").includes("Checked Inbox for new mail"),
    ),
  );
  result.steps.syncArrival = await p.$$eval(
    '[aria-label="Messages"] [role=option]',
    (els) =>
      els.some((r) => (r.textContent ?? "").includes("Sync-now arrival")),
  );
  result.steps.syncSpinnerCleared = !(await p.$$eval(
    'aside button[aria-label^="Sync now: Inbox"]',
    (els) => els.some((b) => b.disabled),
  ));
  await ctx.close();
}

/* ---- Tier 1 organize group (WP 4.1/4.2/4.4/4.5) ---- */
{
  const { ctx, p } = await newPage(1440, 900);

  // WP 4.1: tag a row from the reader toolbar; the chip appears.
  await clickMailRow(p);
  const tagPicker = p
    .locator("article details.dropdown", {
      has: p.locator('summary:has-text("Tags")'),
    })
    .first();
  result.steps.readerTagPicker = await tagPicker.isVisible();
  await tagPicker.locator("summary").click();
  await p.waitForSelector('[role="menu"][aria-label="Tags"]', {
    timeout: 3_000,
  });
  await p.click('[role="menu"][aria-label="Tags"] button:has-text("To Do")');
  await p.waitForTimeout(900);
  result.steps.tagChipAppears = await p.$$eval(
    "article.record-sheet .tag-chip",
    (els) =>
      els.some(
        (b) =>
          (b.textContent ?? "").trim() === "To Do" &&
          b.closest('[role="menu"]') === null &&
          b.offsetParent !== null,
      ),
  );
  result.steps.tagToast = await p.$$eval(".toast", (els) =>
    els.some((t) => /Tags updated/.test(t.textContent ?? "")),
  );
  // remove it again (the sheet is clean for the batch-tag below); only
  // VISIBLE badges count — the picker's own menu keeps a hidden copy in DOM.
  await tagPicker.locator("summary").click();
  await p.waitForSelector('[role="menu"][aria-label="Tags"]', {
    timeout: 3_000,
  });
  await p.click('[role="menu"][aria-label="Tags"] button:has-text("To Do")');
  await p.waitForTimeout(700);
  result.steps.tagChipRemoved = await p.$$eval(
    "article.record-sheet .tag-chip",
    (els) =>
      !els.some(
        (b) =>
          (b.textContent ?? "").trim() === "To Do" &&
          b.closest('[role="menu"]') === null &&
          b.offsetParent !== null,
      ),
  );

  // WP 4.1: batch-tag two rows. (Head-checkbox entry checks all — the
  // second click clears to an empty batch before the row clicks.)
  if (!(await p.isVisible('button[aria-label="Leave selection mode"]'))) {
    await p.locator('[data-testid="select-all-visible"]').click();
    await p.waitForTimeout(200);
    await p.locator('[data-testid="select-all-visible"]').click();
    await p.waitForTimeout(150);
  }
  await p
    .locator('[aria-label="Messages"] [role=option] input[type=checkbox]')
    .first()
    .click();
  await p
    .locator('[aria-label="Messages"] [role=option] input[type=checkbox]')
    .nth(1)
    .click();
  const batchTagPicker = p
    .locator('section[aria-label="Message list"] details.dropdown', {
      has: p.locator('summary:has-text("Tags")'),
    })
    .first();
  await batchTagPicker.locator("summary").click();
  await p.waitForSelector('[role="menu"][aria-label="Tags"]', {
    timeout: 3_000,
  });
  await p.click('[role="menu"][aria-label="Tags"] button:has-text("Later")');
  await p.waitForTimeout(900);
  result.steps.batchTagToast = await p.$$eval(".toast", (els) =>
    els.some((t) => /Tags updated · 2/.test(t.textContent ?? "")),
  );
  await p.click('button[aria-label="Leave selection mode"]');
  await p.waitForTimeout(500);

  // WP 4.4: move → Undo within the slip's lifetime → the row returns.
  // Capture the OPEN record's subject (that's what the reader's Move
  // picker moves) — the first register row may be a draft nobody moved.
  const movedSubject = await p.$eval("article.record-sheet h2", (el) =>
    (el.textContent ?? "").trim(),
  );
  await p.click("article details.dropdown summary"); // the reader's Move picker (record still open)
  await p.waitForSelector("article .dropdown-content:visible", {
    timeout: 3_000,
  });
  await p.click('article .dropdown-content button:has-text("Newsletter")');
  await p.waitForTimeout(900);
  const undoSlip = p.locator(".toast", { hasText: "Undo" }).first();
  result.steps.undoSlipShown = await undoSlip.isVisible();
  await undoSlip
    .locator(".marginalia > button:has-text('Undo')")
    .first()
    .click();
  await p.waitForTimeout(3_000);
  result.steps.undoRestored = await p.$$eval(
    '[aria-label="Messages"] [role=option]',
    (els, subject) => els.some((r) => (r.textContent ?? "").includes(subject)),
    movedSubject,
  );

  // WP 4.2: Run filters appears only when scoped; running files the seeded
  // row away and the toast names the skipped rule. The control lives in
  // the View menu (2026-12-10 part 2) — open it to reach it; selectors
  // scope to that menu so a stray same-labelled control can't satisfy them.
  await p.click('[data-testid="view-menu"]');
  await p.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
    timeout: 3_000,
  });
  result.steps.runFiltersUnscoped = !(await p.isVisible(
    'div[role="menu"][aria-label="View and filters"] button[aria-label="Run filters"]',
  ));
  await p.keyboard.press("Escape");
  await p.waitForTimeout(250);
  await p.locator("aside button", { hasText: "Inbox" }).first().click();
  await p.waitForTimeout(1_200);
  await p.click('[data-testid="view-menu"]');
  const runBtn = p.locator(
    'div[role="menu"][aria-label="View and filters"] button[aria-label="Run filters"]',
  );
  result.steps.runFiltersScoped = await runBtn.isVisible();
  await runBtn.click();
  await p.waitForTimeout(1_500);
  await p.keyboard.press("Escape"); // the menu re-closes over the rows otherwise
  await p.waitForTimeout(300);
  result.steps.runFiltersSkipToast = await p.$$eval(".toast", (els) =>
    els.some((t) =>
      (t.textContent ?? "").includes("Weekly digest (not Manually Run)"),
    ),
  );
  result.steps.filterDemoMoved = !(await p.$$eval(
    '[aria-label="Messages"] [role=option]',
    (els) => els.some((r) => (r.textContent ?? "").includes("filter demo")),
  ));

  // WP 4.5: Match all (N) marks every match read — the head count settles.
  // (The control lives inside the View menu.)
  await p.fill("#letterfold-search", "Rechnung");
  await p.waitForTimeout(1_000);
  await p.click('[data-testid="view-menu"]');
  await p.waitForSelector('div[role="menu"][aria-label="View and filters"]', {
    timeout: 3_000,
  });
  const matchBtn = p
    .locator(
      'div[role="menu"][aria-label="View and filters"] button:has-text("Match all")',
    )
    .first();
  result.steps.matchAllShown = await matchBtn.isVisible();
  await matchBtn.click();
  await p
    .waitForFunction(() => document.body.innerText.includes("Marked read ·"), {
      timeout: 20_000,
    })
    .catch(() => {});
  result.steps.matchAllToast = await p.$$eval(".toast", (els) =>
    els.some((t) => /Marked read ·/.test(t.textContent ?? "")),
  );
  await ctx.close();
}

/* ---- Tier 1 WP 7.2: delete to Trash (always-enabled trash flag) ---- */
{
  const { ctx, p } = await newPage(1440, 900);
  // single-row delete: hover → trash → gone from the register, undo returns it
  await p.fill("#letterfold-search", "");
  await p.waitForTimeout(600);
  const victim = p
    .locator('[aria-label="Messages"] [role=option]')
    .filter({ hasNotText: "To: " })
    .first();
  const victimSubject = ((await victim.textContent()) ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  await victim.hover();
  await victim
    .locator('button[aria-label^="Delete (moves to Trash)"]')
    .first()
    .click();
  await p.waitForTimeout(900);
  result.steps.deleteSlipShown = await p.isVisible(
    ".toast >> text=Moved message to Trash",
  );
  result.steps.deleteRowGone = !(await p.$$eval(
    '[aria-label="Messages"] [role=option]',
    (els, label) =>
      els.some(
        (r) =>
          (r.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60) ===
          label,
      ),
    victimSubject,
  ));
  const undoSlip = p.locator(".toast", { hasText: "Undo" }).first();
  await undoSlip
    .locator(".marginalia > button:has-text('Undo')")
    .first()
    .click();
  await p.waitForTimeout(2_500);
  result.steps.deleteUndoRestores = await p.$$eval(
    '[aria-label="Messages"] [role=option]',
    (els, label) =>
      els.some(
        (r) =>
          (r.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60) ===
          label,
      ),
    victimSubject,
  );

  // batch delete from the batch bar (head-checkbox entry checks all —
  // the second click clears to an empty batch; row clicks then scope to
  // exactly the two intended rows)
  await p.locator('[data-testid="select-all-visible"]').click();
  await p.waitForTimeout(200);
  await p.locator('[data-testid="select-all-visible"]').click();
  await p.waitForTimeout(150);
  await p
    .locator('[aria-label="Messages"] [role=option] input[type=checkbox]')
    .first()
    .click();
  await p
    .locator('[aria-label="Messages"] [role=option] input[type=checkbox]')
    .nth(1)
    .click();
  await p.click('button[aria-label="Delete selected — moves to Trash"]');
  await p.waitForTimeout(900);
  result.steps.batchDeleteToast = await p.$$eval(".toast", (els) =>
    els.some((t) => /Moved 2 messages to Trash/.test(t.textContent ?? "")),
  );
  const batchUndo = p.locator(".toast", { hasText: "Undo" }).first();
  await batchUndo
    .locator(".marginalia > button:has-text('Undo')")
    .first()
    .click();
  await p.waitForTimeout(2_500);

  // the keyboard path (#) deletes the open record
  await clickMailRow(p);
  await p.keyboard.press("#");
  await p.waitForTimeout(900);
  result.steps.keyboardDelete = await p.$$eval(".toast", (els) =>
    els.some((t) => /Moved message to Trash/.test(t.textContent ?? "")),
  );

  // Discarded scopes offer no delete (one semantics per surface)
  await p.keyboard.press("Escape");
  await p.waitForTimeout(400);
  await p.locator("aside button", { hasText: "Trash" }).first().click();
  await p.waitForTimeout(1_200);
  result.steps.noDeleteInDiscarded =
    (await p.$$eval(
      'button[aria-label^="Delete (moves to Trash)"]',
      (els) => els.length,
    )) === 0;
  await ctx.close();
}

/* ---- Tier 1 WP 7.3: Empty Trash/Junk — dialog + confirm, probe-on ---- */
{
  const { ctx, p } = await newPage(1440, 900);
  // Pre-flip (default probe): no Empty affordance in the Discarded scope.
  const trashBtn = p.locator("aside button", { hasText: "Trash" }).first();
  await trashBtn.waitFor({ timeout: 8_000 });
  await trashBtn.click();
  await p.waitForTimeout(1_200);
  result.steps.emptyHiddenPreFlip =
    (await p.$$eval(
      'button[aria-label^="Empty Trash"], button[aria-label^="Empty Junk"]',
      (els) => els.length,
    )) === 0;
  await ctx.close();

  // Probe-on (mirrors the Tier 3 flip): the dialog + confirm + rows gone.
  const ctx2 = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  await ctx2.addInitScript(() => {
    // Explicit test context (review fix): the mockTools override is honored
    // only with this marker present.
    sessionStorage.setItem("letterfold.e2e", "1");
    const base = [
      "listAccounts",
      "listFolders",
      "searchMessages",
      "getMessage",
      "getMessages",
      "saveDraft",
      "listCalendars",
      "listEvents",
      "listCategories",
      "listTasks",
      "listAddressBooks",
      "searchContacts",
      "getContact",
      "replyToMessage",
      "forwardMessage",
      "getRecentMessages",
      "updateMessage",
      "createFolder",
      "listFilters",
      "applyFilters",
      "getAccountAccess",
    ];
    localStorage.setItem(
      "letterfold.mockTools",
      JSON.stringify([...base, "emptyTrash", "emptyJunk"]),
    );
  });
  const p2 = await ctx2.newPage();
  await p2.goto(BASE, { waitUntil: "domcontentloaded" });
  await p2.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  const trashBtn2 = p2.locator("aside button", { hasText: "Trash" }).first();
  // put a row into Trash first (move via the reader picker)
  await clickMailRow(p2);
  await p2.click("article details.dropdown summary");
  await p2.waitForSelector("article .dropdown-content:visible", {
    timeout: 3_000,
  });
  await p2
    .click('article .dropdown-content button:has-text("Trash")')
    .catch(() => {});
  // MoveMenu refuses Trash as a move target — use delete instead (trashes it)
  await p2.waitForTimeout(800);
  await p2
    .locator('article button[aria-label^="Delete this message"]')
    .first()
    .click()
    .catch(() => {});
  await p2.waitForTimeout(900);
  await trashBtn2.click();
  await p2.waitForTimeout(1_200);
  // the Empty control lives in the View menu (2026-12-10 part 2)
  await p2.click('[data-testid="view-menu"]');
  result.steps.emptyButtonProbeOn = await p2.isVisible(
    'div[role="menu"][aria-label="View and filters"] button[aria-label="Empty Trash — permanent"]',
  );
  await p2.click(
    'div[role="menu"][aria-label="View and filters"] button[aria-label="Empty Trash — permanent"]',
  );
  await p2.keyboard.press("Escape"); // the menu re-closes over the rows otherwise
  await p2.waitForTimeout(300);
  await p2.waitForSelector("[role=alertdialog]", { timeout: 6_000 });
  // the count comes from a fresh countOnly call — wait for it to land
  result.steps.emptyDialogCount = await p2
    .waitForFunction(
      () =>
        /\d+ messages?\b/.test(
          document.querySelector("[role=alertdialog] p")?.textContent ?? "",
        ),
      { timeout: 8_000 },
    )
    .then(() => true)
    .catch(() => false);
  if (!result.steps.emptyDialogCount) {
    result.steps.emptyDialogDebug = await p2.evaluate(() => ({
      dialog: !!document.querySelector("[role=alertdialog]"),
      pText:
        document.querySelector("[role=alertdialog] p")?.textContent?.trim() ??
        null,
      allText:
        document
          .querySelector("[role=alertdialog]")
          ?.textContent?.trim()
          .slice(0, 120) ?? null,
    }));
  }
  await p2.click('[role=alertdialog] button:has-text("Empty")');
  await p2.waitForTimeout(1_500);
  result.steps.emptyToast = await p2.$$eval(".toast", (els) =>
    els.some((t) => /Emptied Trash/.test(t.textContent ?? "")),
  );
  result.steps.emptyRowsGone =
    (await p2.$$eval(
      '[aria-label="Messages"] [role=option]',
      (els) => els.length,
    )) === 0;
  // the dialog is refused unscoped (no Empty button on All mail)
  await p2.locator("aside button", { hasText: "All mail" }).first().click();
  await p2.waitForTimeout(1_200);
  result.steps.emptyRefusedUnscoped =
    (await p2.$$eval(
      '[aria-label="Empty Trash — permanent"]',
      (els) => els.length,
    )) === 0;
  await ctx2.close();
}

/* ---- Item B: scope-switch sanity (owner report 2026-12). The boot walk
 * auto-selects account 1 for the folder tree while the register sits on
 * All mail — clicking THAT account row used to dead-end on the
 * selectedAccountId early-return (head stayed "All mail"). After the fix
 * the click lands the INBOX scope; account 2 → Sent → All mail → account 1
 * walks every branch of the same seam. ---- */
{
  const { ctx, p } = await newPage(1440, 900);
  const headText = () =>
    p.$eval('[data-testid="register-head"] h2', (el) => el.textContent?.trim());
  // fresh boot: register on All mail, account 1 pre-marked current
  result.steps["scope.startAllMail"] = (await headText()) === "All mail";
  await p.locator('[data-testid="account-row"]').first().click();
  await p.waitForTimeout(1_200);
  result.steps["scope.firstAccountLandsInbox"] = /Inbox/i.test(
    (await headText()) ?? "",
  );
  result.steps["scope.inboxRowMarkedCurrent"] = await p.evaluate(() => {
    const rows = [
      ...document.querySelectorAll(
        '[data-testid="folder-scroll"] button[aria-current="true"]',
      ),
    ];
    return rows.length === 1 && /Inbox/i.test(rows[0]?.textContent ?? "");
  });
  await p.locator('[data-testid="account-row"]').nth(1).click();
  await p.waitForTimeout(1_200);
  result.steps["scope.secondAccountLandsInbox"] = /Inbox/i.test(
    (await headText()) ?? "",
  );
  await p.locator("aside button", { hasText: "Sent" }).first().click();
  await p.waitForTimeout(1_200);
  result.steps["scope.sentScope"] = (await headText()) === "Sent";
  await p.locator("aside button", { hasText: "All mail" }).first().click();
  await p.waitForTimeout(1_200);
  result.steps["scope.backToAllMail"] = (await headText()) === "All mail";
  // and the fixed path again, now from a real account switch
  await p.locator('[data-testid="account-row"]').first().click();
  await p.waitForTimeout(1_200);
  result.steps["scope.firstAccountAgainInbox"] = /Inbox/i.test(
    (await headText()) ?? "",
  );
  await ctx.close();
}

result.steps.errorsCount = result.errors.length;

/* ---- Tier 2 WP 2.5 row context menu · 2.8 select-all-from-sender ·
 * 2.10 archive quick action (E key + reader button + honest fallback).
 * Register rows are scoped via [data-row-id]; the suggestion panel's
 * role=option rows never collide with them. ---- */
{
  const { ctx, p } = await newPage(1440, 900);

  // 2.5: right-click a movable (non-draft) row → the menu opens with the
  // probe-gated items; "Search from this sender" lands from:"<email>"
  const movableIdx = await p.evaluate(() => {
    const els = [...document.querySelectorAll("[data-row-id]")];
    for (let i = 0; i < els.length; i++) {
      const path = els[i]?.getAttribute("data-folder-path") ?? "";
      if (!/\/(Drafts|Trash|Junk|Archive)$/.test(path)) return i;
    }
    return -1;
  });
  const row = p.locator("[data-row-id]").nth(movableIdx);
  const rowId = await row.getAttribute("data-row-id");
  await row.click({ button: "right" });
  await p.waitForSelector('[data-testid="row-context-menu"]', {
    timeout: 5_000,
  });
  result.steps["2.5.menuOpens"] = true;
  result.steps["2.5.deletePresent"] = await p.isVisible(
    '[data-testid="ctx-delete"]',
  );
  result.steps["2.5.copyAndSearch"] =
    (await p.isVisible('[data-testid="ctx-copy"]')) &&
    (await p.isVisible('[data-testid="ctx-search-sender"]'));
  await p.click('[data-testid="ctx-search-sender"]');
  await p.waitForTimeout(1_400);
  const senderQuery = await p.$eval("#letterfold-search", (el) => el.value);
  result.steps["2.5.searchSender"] =
    /^from:"/.test(senderQuery) && new URL(p.url()).pathname === "/search";
  await p.fill("#letterfold-search", "");
  await p.waitForTimeout(1_000);
  // Escape closes and focus restores to the row
  await row.click({ button: "right" });
  await p.waitForSelector('[data-testid="row-context-menu"]', {
    timeout: 5_000,
  });
  await p.keyboard.press("Escape");
  await p.waitForTimeout(400);
  result.steps["2.5.escapeCloses"] =
    (await p.$$eval(
      '[data-testid="row-context-menu"]',
      (els) => els.length,
    )) === 0;
  result.steps["2.5.focusRestoredToRow"] = await p.evaluate(
    (id) => document.activeElement?.getAttribute("data-row-id") === id,
    rowId,
  );

  // 2.8: "Select all from this sender (on this page)" — a from:-search
  // gives a multi-row page (the honest "on this page" scenario)
  const senderPick = await p.evaluate(() => {
    const counts = new Map();
    for (const el of document.querySelectorAll("[data-row-id]")) {
      const email = el.getAttribute("data-sender-email") ?? "";
      if (email) counts.set(email, (counts.get(email) ?? 0) + 1);
    }
    let best = null;
    for (const [email] of counts) {
      if (email.includes("mareike")) best = email;
    }
    return best;
  });
  if (senderPick) {
    await p.fill("#letterfold-search", `from:${senderPick}`);
    await p.waitForTimeout(1_500);
    const pageRows = await p.$$eval("[data-row-id]", (els) => els.length);
    if (pageRows >= 2) {
      const senderRow = p.locator("[data-row-id]").first();
      await senderRow.click({ button: "right" });
      await p.waitForSelector('[data-testid="row-context-menu"]', {
        timeout: 5_000,
      });
      await p.click('[data-testid="ctx-select-sender"]');
      await p.waitForTimeout(600);
      result.steps["2.8.senderChecked"] =
        (await p.$$eval(
          '[aria-label="Messages"] [role=option] input[type="checkbox"]:checked',
          (els) => els.length,
        )) === pageRows;
      result.steps["2.8.batchBarNamesIt"] = await p
        .getByText(`${pageRows} selected`)
        .first()
        .isVisible();
      await p.click('button[aria-label="Leave selection mode"]');
    } else {
      result.steps["2.8.senderChecked"] =
        `from: search yielded ${pageRows} rows`;
    }
    await p.fill("#letterfold-search", "");
    await p.waitForTimeout(1_000);
  } else {
    result.steps["2.8.senderChecked"] = "no mareike row on the page";
  }

  // 2.10: E on an open record files it into the account's Archive
  await p.waitForTimeout(600);
  const archivableIdx = await p.evaluate(() => {
    const els = [...document.querySelectorAll("[data-row-id]")];
    for (let i = 0; i < els.length; i++) {
      if (/\/Inbox$/.test(els[i]?.getAttribute("data-folder-path") ?? ""))
        return i;
    }
    return -1;
  });
  const archRow = p.locator("[data-row-id]").nth(archivableIdx);
  const archRowId = await archRow.getAttribute("data-row-id");
  await archRow.click();
  await p.waitForSelector("article.record-sheet", { timeout: 6_000 });
  result.steps["2.10.readerArchiveButton"] = await p.isVisible(
    '[data-testid="archive-button"]',
  );
  await p.keyboard.press("e");
  await p.waitForTimeout(2_600);
  result.steps["2.10.archiveToast"] = await p.$$eval(".toast", (els) =>
    els.some((t) => /Moved message to Archive/.test(t.textContent ?? "")),
  );
  result.steps["2.10.rowRefiled"] = await p
    .waitForFunction(
      (id) =>
        (
          document
            .querySelector(`[data-row-id="${id}"]`)
            ?.getAttribute("data-folder-path") ?? ""
        ).endsWith("/Archive"),
      archRowId,
      { timeout: 10_000 },
    )
    .then(() => true)
    .catch(() => false);

  // 2.10: the honest error toast on an Archive-less account (account3 /
  // Feldverein has none)
  await p.locator("aside button", { hasText: "All mail" }).first().click();
  await p.waitForTimeout(800);
  const feldvereinRow = p
    .locator("aside button", { hasText: "Feldverein" })
    .first();
  if ((await feldvereinRow.count()) > 0) {
    await feldvereinRow.click();
    await p.waitForTimeout(1_200);
    const noArchiveIdx = await p.evaluate(() => {
      const els = [...document.querySelectorAll("[data-row-id]")];
      for (let i = 0; i < els.length; i++) {
        const path = els[i]?.getAttribute("data-folder-path") ?? "";
        if (/feldverein/.test(path) && /\/(Inbox|Protokolle)$/.test(path))
          return i;
      }
      return -1;
    });
    if (noArchiveIdx >= 0) {
      const noArchRow = p.locator("[data-row-id]").nth(noArchiveIdx);
      await noArchRow.click();
      await p.waitForSelector("article.record-sheet", { timeout: 6_000 });
      await p.keyboard.press("e");
      await p.waitForTimeout(1_200);
      result.steps["2.10.honestFallbackToast"] = await p.$$eval(
        ".toast",
        (els) =>
          els.some((t) =>
            /No Archive folder in this account/.test(t.textContent ?? ""),
          ),
      );
    } else {
      result.steps["2.10.honestFallbackToast"] = "no feldverein row rendered";
    }
  }
  await ctx.close();
}

result.steps.errorsCount = result.errors.length;

// The verdict (shared contract, review fix). Informational captures and
// raw-geometry diagnostics are listed; everything else must pass.
finish("w1-mock-check", result, {
  info: [
    "rows",
    "moveToast",
    "batchBarDesktop",
    "batchBarPhone",
    "reader390",
    "routeOverflow390",
    "toolbar1366",
    "discardedScopeHead",
    "discardedRows",
    "errorsCount",
  ],
});
await browser.close();
