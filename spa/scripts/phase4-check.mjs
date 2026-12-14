/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Phase 4 visual + functional proof.
 *
 *   MODE=mock  — vite dev server (demo register): threaded reader, contacts,
 *                agenda (docked + page), desktop + mobile.
 *   MODE=real  — the live sidecar: real thread, real contacts, real agenda,
 *                real web-push subscribe + receipt.
 *
 * Output: docs/local/screenshots/phase4/*.png and a JSON verdict.
 *
 * Env: MODE=mock|real (default mock), BASE (default per mode), SHOTS_OUT.
 */

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { finish, isBenignPageError } from "./verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const MODE = process.env.MODE ?? "mock";
const BASE =
  process.env.BASE ??
  (MODE === "real" ? "http://thunderbird:8942" : "http://localhost:5173");
const out = resolve(
  here,
  process.env.SHOTS_OUT ?? "../../docs/local/screenshots/phase4",
);
mkdirSync(out, { recursive: true });

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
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
  // In real mode the browser reaches the sidecar over plain http on the
  // compose network — not a secure context, so service workers and the Push
  // API are disabled. The flag marks the origin trusted for this test run
  // (the production origin is https behind Cloudflare Access, where no flag
  // is needed).
  args: ["--no-sandbox", "--disable-dev-shm-usage"].concat(
    MODE === "real"
      ? [`--unsafely-treat-insecure-origin-as-secure=${BASE}`]
      : [],
  ),
});

const result = { mode: MODE, base: BASE, shots: [], checks: {}, errors: [] };
const shot = async (page, name) => {
  const path = join(out, `${name}.png`);
  await page.screenshot({ path });
  result.shots.push(`${name}.png`);
  console.log("wrote", path);
};

async function newPage(width, height, mobile = false) {
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: mobile,
    hasTouch: mobile,
  });
  if (MODE === "real") {
    // Web-push needs the permission granted up front (no dialog in headless).
    await context.grantPermissions(["notifications"], { origin: BASE });
  }
  const page = await context.newPage();
  page.on("pageerror", (err) => {
    if (!isBenignPageError(String(err)))
      result.errors.push(String(err).slice(0, 140));
  });
  return { context, page };
}

if (MODE === "mock") {
  /* ---------- mock: deterministic demo register ---------- */
  const { context, page } = await newPage(1440, 900);
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });

  // threaded reader: open the logo-refresh thread member
  await page
    .getByText("Re: Logo refresh — second round of variants")
    .first()
    .click();
  await page.waitForFunction(
    () => {
      const heading = [...document.querySelectorAll("h3")].find((h) =>
        h.textContent?.includes("Thread ·"),
      );
      return (
        heading &&
        document.querySelectorAll("section[aria-label='Conversation'] li")
          .length > 1
      );
    },
    { timeout: 20_000 },
  );
  result.checks.mockThreadHeader = await page.evaluate(() => {
    const el = [...document.querySelectorAll("h3")].find((h) =>
      h.textContent?.includes("Thread ·"),
    );
    return el?.textContent?.trim() ?? null;
  });
  // expand all so the transcript shows
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Expand all"),
    );
    btn?.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(300);
  await page.evaluate(() =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.includes("Expand all"))
      ?.click(),
  );
  await page.waitForTimeout(400);
  await shot(page, "mock-threaded-reader-desktop");
  await page.evaluate(() =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.includes("Collapse all"))
      ?.click(),
  );

  // contacts view
  await page.getByRole("tab", { name: "Contacts" }).first().click();
  await page
    .waitForSelector("[role=option][aria-label='Contacts'] >> nth=2", {
      timeout: 10_000,
    })
    .catch(() => {});
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[aria-label="Contacts"] [role=option]')
        .length > 3,
    { timeout: 10_000 },
  );
  await page.getByText("Zeynep Aydın").first().click();
  await page.waitForFunction(
    () => document.body.innerText.includes("Druckwerk Neukölln"),
    { timeout: 8000 },
  );

  // WP 2.18: address-book chips, Compose-to, vCard download, domain shortcut
  const contactsSteps = {};
  contactsSteps.chips =
    (await page.$$eval(
      "button[aria-pressed]",
      (els) =>
        els.filter((b) =>
          /All books|Collected|Personal|Colleagues/i.test(b.textContent ?? ""),
        ).length,
    )) >= 1;
  contactsSteps.composeTo = await page.isVisible('[data-testid="compose-to"]');
  contactsSteps.vcardButton = await page.isVisible(
    '[data-testid="vcard-export"]',
  );
  contactsSteps.domainChip = await page.isVisible(
    'button:has-text("@druckwerk-nk.de")',
  );
  // vCard download: capture the blob the same way the .eml assertion does
  contactsSteps.vcardDownload = await page.evaluate(() => {
    return new Promise((resolve) => {
      const anchorClick = HTMLAnchorElement.prototype.click;
      let caught = false;
      HTMLAnchorElement.prototype.click = function () {
        if (this.download?.endsWith(".vcf")) caught = true;
        return anchorClick.call(this);
      };
      document
        .querySelector('[data-testid="vcard-export"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      setTimeout(() => {
        HTMLAnchorElement.prototype.click = anchorClick;
        resolve(caught);
      }, 600);
    });
  });
  // Compose-to opens the sheet prefilled — and (pre-flip) with NO Send button
  await page.click('[data-testid="compose-to"]');
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    timeout: 8_000,
  });
  contactsSteps.composeToPrefilled = await page.evaluate(() => {
    const sheet = document.querySelector('[aria-label="Drafts composer"]');
    return (
      sheet !== null &&
      (sheet.textContent ?? "").toLowerCase().includes("zeynep")
    );
  });
  contactsSteps.noSendPreFlip =
    (await page.$$eval(
      ".compose-sheet button",
      (els) =>
        els.filter((b) => /^send\b/i.test(b.textContent?.trim() ?? "")).length,
    )) === 0;
  await page.keyboard.press("Escape");
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    state: "detached",
    timeout: 10_000,
  });
  result.checks["2.18"] = contactsSteps;

  // A–Z jump: the full alphabet renders (review #25); the first letter
  // that HAS contacts narrows honestly
  result.checks["2.18"].initialJump = await page.evaluate(async () => {
    const buttons = [
      ...document.querySelectorAll("button[aria-pressed]"),
    ].filter(
      (b) =>
        /^[A-ZÄÖÜ]$/.test((b.textContent ?? "").trim()) &&
        b.getAttribute("aria-disabled") !== "true",
    );
    if (buttons.length === 0) return false;
    const initial = buttons[0].textContent.trim();
    buttons[0].click();
    await new Promise((r) => setTimeout(r, 400));
    const rows = [
      ...document.querySelectorAll('[aria-label="Contacts"] [role=option]'),
    ];
    const ok =
      rows.length > 0 &&
      rows.every((r) =>
        (r.textContent ?? "").trim().toUpperCase().startsWith(initial),
      );
    buttons[0].click(); // restore
    return ok;
  });
  await shot(page, "mock-contacts-desktop");

  // agenda page
  await page.getByRole("tab", { name: "Agenda" }).first().click();
  await page.waitForFunction(() => document.body.innerText.includes("Today"), {
    timeout: 8000,
  });
  await shot(page, "mock-agenda-desktop");

  // rail with docked agenda widget (back to mail view)
  await page.getByRole("tab", { name: "Mail" }).first().click();
  await page.waitForTimeout(400);
  await shot(page, "mock-mail-agenda-docked-desktop");

  // WP 6.1: the capability matrix — renders from the mock's live mirror
  // (send/deletes never enabled). Review #19: the matrix lives inside the
  // collapsed Diagnostics disclosure; the posture legend lives in the top
  // bar (one chip, one place).
  await page.getByRole("button", { name: "Settings" }).first().click();
  await page.waitForSelector('[data-testid="diagnostics-summary"]', {
    timeout: 15_000,
  });
  await page.click('summary[aria-label="Diagnostics — expand or collapse"]');
  await page.waitForSelector("text=What this session may do", {
    timeout: 15_000,
  });
  result.checks.mockCapabilityCard = true;
  result.checks.mockCapabilityLegend = (
    (await page.$eval(
      '[data-testid="diagnostics-posture"]',
      (el) => el.textContent,
    )) ?? ""
  ).includes("drafts enabled");
  result.checks.mockCapabilityNoSend = !(await page.$$eval("li", (els) =>
    els.some(
      (el) =>
        (el.textContent ?? "").includes("Send mail") &&
        el.querySelector(".status-success"),
    ),
  ));
  result.checks.mockCapabilityDisabledNote = await page.isVisible(
    "text=disabled in Thunderbird's add-on settings",
  );

  // WP 4.7: ops/status honesty — the feed status block announces the
  // simulated cadence in plain words; the rail footer stays QUIET while
  // healthy (2026-12-10: no permanent cadence line — only the degraded
  // form and the mock note render there), and the answer-cache widget
  // renders (the demo snapshot is honestly empty).
  result.checks.mockFeedStatus = await page.isVisible(
    '[data-testid="feed-status"]',
  );
  result.checks.mockFeedStatusText = (
    (await page.$eval('[data-testid="feed-status"]', (el) => el.textContent)) ??
    ""
  ).includes("every 60 s");
  result.checks.mockRailFeedQuiet =
    !(await page.isVisible('aside [data-testid="feed-line"]')) &&
    (await page.evaluate(
      () =>
        document
          .querySelector("aside")
          ?.textContent?.includes("Demo data — mock backend") ?? false,
    ));
  result.checks.mockCacheWidget = await page.isVisible(
    '[data-testid="cache-widget"]',
  );
  result.checks.mockCacheWidgetText = (
    (await page.$eval(
      '[data-testid="cache-widget"]',
      (el) => el.textContent,
    )) ?? ""
  ).includes("0 answers");
  await page.evaluate(() => {
    document
      .querySelector('[data-testid="cache-widget"]')
      ?.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(300);
  await shot(page, "mock-ops-status");

  // WP 6.2: the agenda's honest chips render on the fixture days.
  await page.getByRole("tab", { name: "Agenda" }).first().click();
  await page.waitForFunction(() => document.body.innerText.includes("Today"), {
    timeout: 10_000,
  });
  result.checks.mockAgendaChips = await page.evaluate(() => {
    const text = document.body.innerText;
    return {
      tentative: text.includes("tentative"),
      cancelled: text.includes("cancelled"),
      free: text.includes("free"),
      reminder: text.includes("reminder"),
    };
  });
  await page.getByRole("tab", { name: "Mail" }).first().click();

  // WP 1.9: the "new since last visit" digest popover — a lastVisit two
  // days back must surface the younger fixture rows from the TopBar folio.
  // Seeded via addInitScript: a plain setItem would be re-stamped by the
  // pagehide "visit left" bookkeeping during the reload itself.
  await context.addInitScript(() => {
    localStorage.setItem(
      "letterfold.lastVisit",
      new Date(Date.now() - 2 * 86_400_000).toISOString(),
    );
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  await page.waitForTimeout(1_000);
  result.checks.mockDigestBadge = await page.isVisible(
    '[aria-label*="messages arrived since your last visit"]',
  );
  result.checks.mockDigestHeading = await page
    .waitForFunction(
      () =>
        document.querySelector(
          'div[role="menu"][aria-label="New since last visit"]',
        ) !== null,
      { timeout: 8_000 },
    )
    .then(() =>
      page.evaluate(
        () =>
          document
            .querySelector(
              'div[role="menu"][aria-label="New since last visit"] p',
            )
            ?.textContent?.trim() ?? null,
      ),
    )
    .catch(() => null);
  await shot(page, "mock-digest-popover");
  await context.close();

  // mobile: stacked reader with thread + contacts + agenda
  const m = await newPage(390, 844, true);
  await m.page.goto(BASE, { waitUntil: "networkidle" });
  await m.page.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 20_000,
  });
  await m.page
    .getByText("Re: Logo refresh — second round of variants")
    .first()
    .click();
  await m.page.waitForFunction(
    () => {
      const heading = [...document.querySelectorAll("h3")].find((h) =>
        h.textContent?.includes("Thread ·"),
      );
      return (
        heading &&
        document.querySelectorAll("section[aria-label='Conversation'] li")
          .length > 1
      );
    },
    { timeout: 20_000 },
  );
  await m.page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Expand all"),
    );
    btn?.scrollIntoView({ block: "center" });
  });
  await m.page.waitForTimeout(300);
  await m.page.evaluate(() =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.includes("Expand all"))
      ?.click(),
  );
  await m.page.waitForTimeout(400);
  await shot(m.page, "mock-threaded-reader-mobile");
  // on phones the bottom nav owns views while the drawer is closed (the
  // drawer's switcher carries its own icon+label rows when open). Part 3:
  // the reader's ONE app bar owns Back (aria "Back to the list") — the old
  // Back/Prev/Next bottom pager is gone.
  await m.page
    .getByRole("button", { name: "Back to the list", exact: true })
    .click();
  await m.page
    .locator('nav[aria-label="Phone navigation"] button', {
      hasText: "Contacts",
    })
    .click();
  await m.page.waitForFunction(
    () =>
      document.querySelectorAll('[aria-label="Contacts"] [role=option]')
        .length > 3,
    { timeout: 10_000 },
  );
  await shot(m.page, "mock-contacts-mobile");
  await m.page
    .locator('nav[aria-label="Phone navigation"] button', { hasText: "Agenda" })
    .click();
  await m.page.waitForFunction(
    () => document.body.innerText.includes("Today"),
    { timeout: 8000 },
  );
  await shot(m.page, "mock-agenda-mobile");
  await m.context.close();
} else {
  /* ---------- real: the live sidecar ---------- */
  // Persistent (non-incognito) profile: Chromium disables the Push API in
  // incognito contexts, and Playwright's default contexts are incognito.
  const profileDir = "/tmp/opencode/letterfold-chrome-profile";
  rmSync(profileDir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: findChrome(),
    viewport: { width: 1440, height: 900 },
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--unsafely-treat-insecure-origin-as-secure=${BASE}`,
    ],
  });
  await context.grantPermissions(["notifications"], { origin: BASE });

  async function realPage(width, height) {
    const p = await context.newPage();
    await p.setViewportSize({ width, height });
    p.on("pageerror", (err) => {
      if (!isBenignPageError(String(err)))
        result.errors.push(String(err).slice(0, 140));
    });
    return p;
  }

  const page = await realPage(1440, 900);
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 60_000,
  });

  // real thread: open register rows until the conversation panel appears
  // (cross-folder threadOf — real mailbox subjects never enter a published
  // harness). Records honestly when no threaded mail is among the rows.
  const openRealThread = async (p) => {
    const rows = await p.$$('[aria-label="Messages"] [role=option]');
    for (let i = 0; i < Math.min(rows.length, 12); i++) {
      await rows[i].click({ timeout: 20_000 }).catch(() => {});
      await p
        .waitForSelector("article.record-sheet", { timeout: 20_000 })
        .catch(() => {});
      const got = await p
        .waitForFunction(
          () =>
            [...document.querySelectorAll("h3")].some((h) =>
              h.textContent?.includes("Thread ·"),
            ),
          { timeout: 10_000 },
        )
        .then(() => true)
        .catch(() => false);
      if (got) return true;
      await p.keyboard.press("Escape").catch(() => {});
      await p.waitForTimeout(400);
    }
    return false;
  };
  result.checks.realThreadOpened = await openRealThread(page);
  if (result.checks.realThreadOpened) {
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Expand all"),
      );
      btn?.scrollIntoView({ block: "center" });
    });
    await page.waitForTimeout(500);
    await page.evaluate(() =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.includes("Expand all"))
        ?.click(),
    );
    await page
      .waitForSelector("section[aria-label='Conversation'] .thread-prose", {
        timeout: 45_000,
      })
      .catch(() => {});
    await page.waitForTimeout(600);
  }
  await shot(page, "real-threaded-reader-desktop");
  await page.evaluate(() =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.includes("Collapse all"))
      ?.click(),
  );

  // push: subscribe through the real control
  const bell = page.getByRole("button", { name: /Push notifications/ });
  await bell.click({ timeout: 10_000 });
  await page.waitForFunction(
    () =>
      document.querySelector(
        "button[aria-pressed='true'][aria-label^='Push notifications']",
      ) !== null,
    { timeout: 30_000 },
  );
  result.checks.pushSubscribed = true;
  await shot(page, "real-push-enabled-desktop");

  // real contacts
  await page.getByRole("tab", { name: "Contacts" }).first().click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[aria-label="Contacts"] [role=option]')
        .length > 3,
    { timeout: 40_000 },
  );
  result.checks.realContactRows = await page.evaluate(
    () =>
      document.querySelectorAll('[aria-label="Contacts"] [role=option]').length,
  );
  await shot(page, "real-contacts-desktop");

  // real agenda
  await page.getByRole("tab", { name: "Agenda" }).first().click();
  await page.waitForFunction(
    () =>
      document.body.innerText.includes("Today") ||
      document.body.innerText.includes("No calendar entries"),
    { timeout: 40_000 },
  );
  result.checks.realAgendaEntries = await page.evaluate(() => {
    const text = document.body.innerText;
    const match = text.match(/(\d+)\s+open tasks/);
    return {
      hasToday: text.includes("Today"),
      tasks: match ? Number(match[1]) : 0,
    };
  });
  await shot(page, "real-agenda-desktop");
  await page.close();

  // mobile real: reader thread (a new page in the same persistent profile)
  const mPage = await realPage(390, 844);
  const m = { page: mPage, context };
  mPage.on("console", (msg) => {
    if (msg.type() === "error" && !isBenignPageError(msg.text()))
      result.errors.push("mobile console: " + msg.text().slice(0, 120));
  });
  await m.page.goto(BASE, { waitUntil: "domcontentloaded" });
  await m.page.waitForSelector('[aria-label="Messages"] [role=option]', {
    timeout: 60_000,
  });
  result.checks.realThreadMobileOpened = await openRealThread(m.page);
  await m.page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Expand all"),
    );
    btn?.scrollIntoView({ block: "center" });
  });
  await m.page.waitForTimeout(500);
  await m.page.evaluate(() =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.includes("Expand all"))
      ?.click(),
  );
  await m.page
    .waitForSelector("section[aria-label='Conversation'] .thread-prose", {
      timeout: 45_000,
    })
    .catch(() => {});
  await m.page.waitForTimeout(600);
  await shot(m.page, "real-threaded-reader-mobile");
  await m.page.close();

  // mobile real: contacts + agenda via the drawer
  const m2Page = await realPage(390, 844);
  const m2 = { page: m2Page, context };
  await m2.page.goto(BASE, { waitUntil: "domcontentloaded" });
  await m2.page.waitForSelector("header", { timeout: 60_000 });
  await m2.page.getByRole("button", { name: "Open folders" }).click();
  await m2.page.getByRole("tab", { name: "Contacts" }).first().click();
  // The drawer's contacts list is its own bespoke list (buttons in the
  // drawer scroller), NOT the register listbox the original assertion
  // targeted — that selector never matched and the step was never run
  // until the Tier 3 real pass (observed 2026-11-25: 50 contacts render,
  // zero [aria-label="Messages"] [role=option] nodes).
  await m2.page.waitForFunction(
    () => {
      const scroller = document.querySelector(
        "div.min-h-0.flex-1.overflow-y-auto",
      );
      return (
        Boolean(scroller) &&
        [...scroller.querySelectorAll("button")].filter((b) =>
          /.+@.+/.test(b.textContent ?? ""),
        ).length > 3
      );
    },
    { timeout: 60_000 },
  );
  await shot(m2.page, "real-contacts-mobile");
  await m2.page.getByRole("button", { name: "Open folders" }).click();
  await m2.page.getByRole("tab", { name: "Agenda" }).first().click();
  await m2.page.waitForFunction(
    () =>
      document.body.innerText.includes("Today") ||
      document.body.innerText.includes("No calendar entries"),
    { timeout: 60_000 },
  );
  await shot(m2.page, "real-agenda-mobile");
  await m2.page.close();
  await context.close();
}

writeFileSync(
  join(out, `result-${MODE}.json`),
  JSON.stringify(result, null, 1),
);
// The verdict (shared contract, review fix — this harness used to print
// JSON and exit 0 in BOTH modes). Informational captures: rendered
// headings/counts, and the real-mode observations that honestly record
// "no threaded mail among the top rows" without failing the run.
finish(`phase4-check (${MODE})`, result, {
  info: [
    "mockThreadHeader",
    "mockDigestHeading",
    "realThreadOpened",
    "realThreadMobileOpened",
    "realContactRows",
    "realAgendaEntries",
  ],
});
await browser.close();
