/* One-off: Round-3 Stage 3 — mock-mode regression (in-memory demo register).
 * The composer works against the mock backend: new draft, drafts-register
 * integration (immediate in-memory settle), draftId edit, reply prefill,
 * forward quote, discard, settings toggle. Zero page errors expected. */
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
// Explicit test context (review fix): the mock backend honors the
// letterfold.mockTools localStorage override only when the harness left this
// marker — a plain demo session always gets the honest live mirror.
await context.addInitScript(() => {
  sessionStorage.setItem("letterfold.e2e", "1");
});
// Second edition (2026-12-06): every harness evaluate imports app modules
// through THIS helper — a bare `import("/src/…")` can create a second
// module instance whose in-memory mock state the app never sees (saves
// land in one corpus, searches read another). Resolving the graph's own
// ?t= stamp keeps evaluates on the app's single instance. Re-installed
// per navigation via addInitScript.
await context.addInitScript(() => {
  window.__appImport = async (mod) => {
    const src = await fetch("/src/App.vue")
      .then((r) => r.text())
      .catch(() => "");
    const stamp = src.match(
      new RegExp(mod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\?t=(\\d+)"),
    )?.[1];
    return import(/* @vite-ignore */ mod + (stamp ? `?t=${stamp}` : ""));
  };
});

const page = await context.newPage();
// MOCK_BASE honors the shared dev-server contract (like the other mock
// harnesses; CI points this at its own :5173 server).
const BASE = process.env.MOCK_BASE ?? "http://localhost:5173";
const errors = [];
page.on("pageerror", (e) => {
  if (!isBenignPageError(String(e))) errors.push(String(e).slice(0, 140));
});
page.on("console", (m) => {
  if (m.type() === "error" && !isBenignPageError(m.text()))
    errors.push(`console: ${m.text().slice(0, 120)}`);
});

const result = { steps: {}, errors };

await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});

/* 1. compose new → chips → save (mock saves instantly) */
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
result.steps.composerOpens = true;
result.steps.draftOnlyNotice = await page.isVisible(
  "text=Saved to Drafts · sending happens in Thunderbird",
);
// WP 7.1: pre-flip (the DEFAULT mock probe mirrors the live deployment),
// no Send button exists. Post-flip the probe lists sendMail and the
// button appears + works — asserted at the end of this file via the
// letterfold.mockTools override.
result.steps.noSendButtonPreFlip =
  (await page.$$eval(
    ".compose-sheet button",
    (els) =>
      els.filter((b) => /^send\b/i.test(b.textContent?.trim() ?? "")).length,
  )) === 0;

await page.fill('[aria-label="To recipients"]', "mareike@sander-bauhaus.de");
await page.keyboard.press("Enter");
await page.fill("#compose-subject", "Mock composer round-trip");
await page.click(".compose-prose");
await page.keyboard.type("Demo register draft — saved in memory.");
await page.click('.compose-sheet button:has-text("Save draft")');
await page.waitForSelector(".compose-sheet >> text=Draft saved", {
  timeout: 20_000,
});
result.steps.saveIndicator = true;
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});

/* 2. drafts register (g d) shows the draft; click re-opens the composer */
await page.keyboard.press("g");
await page.keyboard.press("d");
await page.waitForTimeout(1200);
result.steps.draftsRow = await page.isVisible(
  '[aria-label="Messages"] [role=option]:has-text("Mock composer round-trip")',
);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Mock composer round-trip",
  })
  .first()
  .click();
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 15_000,
});
result.steps.reopenPrefilled =
  (await page.$eval("#compose-subject", (el) => el.value)) ===
  "Mock composer round-trip";
result.steps.reopenBody = await page.isVisible(
  ".compose-sheet >> text=Demo register draft",
);
await page.click(".compose-prose");
await page.keyboard.press("Control+End");
await page.keyboard.type(" Edited in the demo register.");
await page.click('.compose-sheet button:has-text("Save draft")');
await page.waitForSelector(".compose-sheet >> text=Draft saved", {
  timeout: 20_000,
});
result.steps.editAccepted = true;
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});

/* 3. reply prefill on a demo record */
await page.keyboard.press("g");
await page.keyboard.press("i");
await page.waitForTimeout(1200);
await page.fill("#letterfold-search", "Logo refresh");
await page.waitForFunction(
  () =>
    [
      ...document.querySelectorAll('[aria-label="Messages"] [role=option]'),
    ].some((r) => (r.textContent ?? "").includes("second round")),
  { timeout: 20_000 },
);
await page.waitForTimeout(1000);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "second round of variants",
  })
  .first()
  .click();
await page.waitForSelector("article.record-sheet", { timeout: 15_000 });
result.steps.replyButtons = await page.isVisible(
  'article button[aria-label="Reply all as a draft"]',
);
await page.click('article button[aria-label="Reply all as a draft"]');
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 10_000,
});
result.steps.replyAllPrefilled = (
  await page.$eval("#compose-subject", (el) => el.value)
).startsWith("Re: ");
result.steps.replyAllChips = await page.isVisible(".recipient-chip");
await page.click(".compose-prose");
await page.keyboard.type("Reply-all drafted in the mock register.");
await page.click('.compose-sheet button:has-text("Save draft")');
await page.waitForSelector(".compose-sheet >> text=Draft saved", {
  timeout: 20_000,
});
result.steps.replySaveAccepted = true;
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});

/* 4. forward quote in the editor */
await page.waitForTimeout(800);
await page.click('article button[aria-label="Forward as a draft"]');
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 10_000,
});
result.steps.forwardPrefilled = (
  await page.$eval("#compose-subject", (el) => el.value)
).startsWith("Fwd: ");
result.steps.forwardQuote = await page.isVisible(
  ".compose-sheet >> text=-------- Original Message --------",
);
await page.click('.compose-sheet button:has-text("Save draft")');
await page.waitForSelector(".compose-sheet >> text=Draft saved", {
  timeout: 20_000,
});
result.steps.forwardSaveAccepted = true;
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});

/* 5. discard: the mock draft moves to Trash (in-memory move) */
await page.fill("#letterfold-search", "");
await page.evaluate(() =>
  document.activeElement instanceof HTMLElement
    ? document.activeElement.blur()
    : null,
);
await page.waitForTimeout(1000);
await page.keyboard.press("g");
await page.keyboard.press("d");
await page.waitForTimeout(1200);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Mock composer round-trip",
  })
  .first()
  .click();
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 15_000,
});
await page.click('[data-testid="discard-draft"]');
await page.waitForSelector("text=Discard this draft?", { timeout: 6_000 });
await page.click(
  '[aria-label="Drafts composer"] button:has-text("Move to Trash")',
);
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});
result.steps.discardToast = await page
  .$eval(".toast", (el) => el.textContent?.trim().slice(0, 60))
  .catch(() => null);
await page.waitForTimeout(1000);
result.steps.discardRowGone = !(await page.isVisible(
  '[aria-label="Messages"] [role=option]:has-text("Mock composer round-trip")',
));
await page.screenshot({
  path: "../docs/local/screenshots/stage3/stage3-mock-compose.png",
});
result.steps["stage3-mock-compose"] = "captured";

/* 6. the close-guard must never lie: type → immediate Close (the blur
 *    autosave races the close path; the draft saves, no failure dialog) */
await page.keyboard.press("g");
await page.keyboard.press("i");
await page.waitForTimeout(1200);
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
await page.fill('[aria-label="To recipients"]', "mareike@sander-bauhaus.de");
await page.keyboard.press("Enter");
await page.fill("#compose-subject", "Close-guard race");
await page.click(".compose-prose");
await page.keyboard.type("Type then close at once.");
await page.click('button[aria-label="Close composer"]');
await page.waitForTimeout(2_000);
result.steps.closeGuardRace = await page.evaluate(() => ({
  guard:
    document
      .querySelector('[role="alertdialog"]')
      ?.querySelector("p")
      ?.textContent?.trim() ?? null,
  composerOpen: !!document.querySelector('[aria-label="Drafts composer"]'),
}));
result.steps.closeGuardHonest =
  result.steps.closeGuardRace.guard === null &&
  !result.steps.closeGuardRace.composerOpen;

/* 7. the dirty model: pristine closes silently; typed recipient text that
 *    never became a chip asks first ("Unsaved edits"); a fully typed
 *    address commits on close and saves */
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
await page.waitForTimeout(600);
await page.click('button[aria-label="Close composer"]');
await page.waitForTimeout(1_200);
result.steps.pristineClose = await page.evaluate(() => ({
  guard: !!document.querySelector('[role="alertdialog"]'),
  composerOpen: !!document.querySelector('[aria-label="Drafts composer"]'),
}));
result.steps.pristineClean =
  !result.steps.pristineClose.guard && !result.steps.pristineClose.composerOpen;

// half-typed recipient → close must ask, with honest copy
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
await page.click('[aria-label="To recipients"]');
await page.keyboard.type("marei");
await page.click('button[aria-label="Close composer"]');
await page.waitForSelector('[role="alertdialog"]', { timeout: 6_000 });
result.steps.recipientGuard = await page.evaluate(() => ({
  h3:
    document
      .querySelector('[role="alertdialog"]')
      ?.querySelector("h3")
      ?.textContent?.trim() ?? null,
  p:
    document
      .querySelector('[role="alertdialog"]')
      ?.querySelector("p")
      ?.textContent?.trim() ?? null,
}));
result.steps.recipientGuardHonest =
  result.steps.recipientGuard.h3 === "Unsaved edits";
await page.click('[role="alertdialog"] button:has-text("Keep editing")');
await page.waitForTimeout(300);
// full address without Enter commits on close (blur-commit) and saves
await page.fill('[aria-label="To recipients"]', "jannis@tinteundton.de");
await page.fill("#compose-subject", "Blur-commit on close");
await page.click('button[aria-label="Close composer"]');
await page.waitForTimeout(2_000);
result.steps.recipientCommit = await page.evaluate(() => ({
  guard: !!document.querySelector('[role="alertdialog"]'),
  composerOpen: !!document.querySelector('[aria-label="Drafts composer"]'),
}));
result.steps.recipientCommitCloses =
  !result.steps.recipientCommit.guard &&
  !result.steps.recipientCommit.composerOpen;

/* 8. the seeded demo draft opens in the composer without raw markdown —
 *    what the reader renders is what the editor shows */
await page.keyboard.press("g");
await page.keyboard.press("d");
await page.waitForTimeout(1_200);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Entwurf: Antwort an Mareike",
  })
  .first()
  .click();
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 15_000,
});
await page.waitForTimeout(600);
result.steps.demoDraftBody = await page.evaluate(() => {
  const prose = document.querySelector(".compose-prose");
  const text = prose?.textContent ?? "";
  return {
    head: text.slice(0, 80),
    rawMarkdown: /\*\*|`VITE_BACKEND/.test(text),
  };
});
result.steps.demoDraftClean =
  !result.steps.demoDraftBody.rawMarkdown &&
  result.steps.demoDraftBody.head.includes("Liebe Mareike");
await page.keyboard.press("Escape"); // close without touching it
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});

/* ---- Tier 1 composer group (WP 5.1/5.2/5.3) ---- */
import { writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath, dirname } from "node:path";

// 5.1: attach a file → save → reopen shows it in the composer list.
// The scratch dir must exist in every environment (CI has no /tmp/opencode).
const attachPath = joinPath(tmpdir(), "stage3-attachment.txt");
mkdirSync(dirname(attachPath), { recursive: true });
writeFileSync(attachPath, "Tier 1 demo attachment for the stage3 harness.");
await page.keyboard.press("g");
await page.keyboard.press("i");
await page.waitForTimeout(1200);
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
await page.fill("#compose-subject", "Attachment harness draft");
await page.setInputFiles('input[type="file"][multiple]', attachPath);
await page.waitForTimeout(400);
result.steps.attachListed = await page.isVisible("text=stage3-attachment.txt");
await page.click('.compose-sheet button:has-text("Save draft")');
await page.waitForSelector(".compose-sheet >> text=Draft saved", {
  timeout: 20_000,
});
// The real check (review fix): the SAVED draft carries the attachment —
// read back through the seam (via window.__appImport — the app's own
// module instance), never a hardcoded marker.
result.steps.attachSaved = await page.evaluate(async () => {
  const { getBackend } = await window.__appImport("/src/api/index.ts");
  const drafts = await getBackend().searchMessages({
    text: "Attachment harness draft",
  });
  if (drafts.totalMatches === 0) return false;
  const row = drafts.messages[0];
  const detail = await getBackend().getMessage(row.id, row.folderPath);
  return (detail.attachments?.length ?? 0) > 0;
});
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});
await page.keyboard.press("g");
await page.keyboard.press("d");
await page.waitForTimeout(1200);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Attachment harness draft",
  })
  .first()
  .click();
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 15_000,
});
result.steps.attachReopened = await page.isVisible(
  "text=stage3-attachment.txt",
);
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});
await page.waitForTimeout(600);

// 5.1: forward prefills the original's attachments.
await page.keyboard.press("g");
await page.keyboard.press("i");
await page.waitForTimeout(1200);
await page.fill("#letterfold-search", "second round of variants");
await page.waitForTimeout(900);
// click the MAIL row — the reply DRAFT ("To: …") also matches this search
// and a drafts row re-opens the composer instead of the reader
const mailRows = await page.$$('[aria-label="Messages"] [role=option]');
for (let i = 0; i < Math.min(mailRows.length, 6); i++) {
  const label = ((await mailRows[i].textContent()) ?? "").trim();
  if (label.startsWith("To: ")) continue;
  await mailRows[i].click();
  break;
}
await page.waitForSelector("article.record-sheet", { timeout: 10_000 });
await page.waitForTimeout(800);
result.steps.forwardBtnPresent = await page.isVisible(
  'article button[aria-label="Forward as a draft"]',
);
if (!result.steps.forwardBtnPresent) {
  result.steps.forwardDebug = await page.evaluate(() => ({
    subject: document
      .querySelector("article.record-sheet h2")
      ?.textContent?.trim(),
    composerOpen: !!document.querySelector('[aria-label="Drafts composer"]'),
    articlePresent: !!document.querySelector("article.record-sheet"),
  }));
} else {
  await page.click('article button[aria-label="Forward as a draft"]');
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    timeout: 10_000,
  });
  await page.waitForTimeout(2_000);
  result.steps.forwardPrefillsAttachments = await page.isVisible(
    "text=logo-varianten-r2.pdf",
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    state: "detached",
    timeout: 10_000,
  });
  await page.waitForTimeout(600);
}
// the search field still carries the forward step's query — clear it and
// blur (the single-key shortcuts ignore keys typed into the search field)
await page.fill("#letterfold-search", "");
await page.evaluate(() =>
  document.activeElement instanceof HTMLElement
    ? document.activeElement.blur()
    : null,
);
await page.waitForTimeout(800);

// 5.2: insert a data:image and an https link → save → reopen, both survive.
const imagePath = joinPath(tmpdir(), "stage3-inline.png");
mkdirSync(dirname(imagePath), { recursive: true });
writeFileSync(
  imagePath,
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);
await page.keyboard.press("g");
await page.keyboard.press("i");
await page.waitForTimeout(1200);
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
await page.fill("#compose-subject", "Rich body harness draft");
await page.click(".compose-prose");
await page.keyboard.type("Body with assets.");
await page.setInputFiles('input[type="file"][accept="image/*"]', imagePath);
await page.waitForTimeout(500);
await page.click('button[aria-label="Insert link"]');
await page.waitForTimeout(300);
await page.fill(
  '[aria-label="Link URL (https only)"]',
  "https://demo.letterfold/notes",
);
await page.keyboard.press("Enter");
await page.waitForTimeout(300);
await page.click('.compose-sheet button:has-text("Save draft")');
await page.waitForSelector(".compose-sheet >> text=Draft saved", {
  timeout: 20_000,
});
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});
await page.keyboard.press("g");
await page.keyboard.press("d");
await page.waitForTimeout(1200);
const richRow = page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Rich body harness draft",
  })
  .first();
if (!(await richRow.isVisible().catch(() => false))) {
  result.steps.richDebug = {
    rows: await page.$$eval('[aria-label="Messages"] [role=option]', (els) =>
      els.map((e) =>
        (e.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40),
      ),
    ),
    scope: await page.$eval('section[aria-label="Message list"] h2', (el) =>
      el.textContent?.trim(),
    ),
  };
} else {
  await richRow.click();
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(800);
  result.steps.richReopenImage =
    (await page.$$eval(".compose-prose img", (els) => els.length)) > 0;
  result.steps.richReopenImageIsData = await page.$$eval(
    ".compose-prose img",
    (els) =>
      els.some((i) => (i.getAttribute("src") ?? "").startsWith("data:image/")),
  );
  result.steps.richReopenLink =
    (await page.$$eval(
      ".compose-prose a",
      (els) =>
        els.filter(
          (a) =>
            (a.getAttribute("href") ?? "") === "https://demo.letterfold/notes",
        ).length,
    )) > 0;
  await page.keyboard.press("Escape");
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    state: "detached",
    timeout: 10_000,
  });
  await page.waitForTimeout(600);
}

// 5.3: a plain-text draft round-trips as text.
await page.keyboard.press("g");
await page.keyboard.press("i");
await page.waitForTimeout(1200);
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
result.steps.plainToggleOffered = await page.isVisible(
  '[aria-label="Plain-text mode"]',
);
await page.click('[aria-label="Plain-text mode"]');
await page.waitForTimeout(300);
result.steps.plainTextareaShown = await page.isVisible(
  '[aria-label="Message body (plain text)"]',
);
await page.fill("#compose-subject", "Plain harness draft");
await page.fill(
  '[aria-label="Message body (plain text)"]',
  "Line one of plain text.\nLine two — **not bold**.",
);
await page.click('.compose-sheet button:has-text("Save draft")');
await page.waitForSelector(".compose-sheet >> text=Draft saved", {
  timeout: 20_000,
});
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});
await page.keyboard.press("g");
await page.keyboard.press("d");
await page.waitForTimeout(1200);
const plainRow = page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "Plain harness draft",
  })
  .first();
if (!(await plainRow.isVisible().catch(() => false))) {
  result.steps.plainDebug = {
    rows: await page.$$eval('[aria-label="Messages"] [role=option]', (els) =>
      els.map((e) =>
        (e.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 44),
      ),
    ),
    scope: await page.$eval('section[aria-label="Message list"] h2', (el) =>
      el.textContent?.trim(),
    ),
    composerOpen: await page.isVisible('[aria-label="Drafts composer"]'),
    toasts: await page.$$eval(".toast", (els) =>
      els.map((t) => t.textContent?.trim().slice(0, 60)),
    ),
  };
} else {
  await plainRow.click();
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    timeout: 15_000,
  });
  await page.waitForTimeout(800);
  result.steps.plainReopenedAsTextarea = await page.isVisible(
    '[aria-label="Message body (plain text)"]',
  );
  result.steps.plainReopenLocked = await page.$$eval(
    'button[aria-label="Plain-text mode"], button[aria-label="Rich text mode"]',
    (els) => els.every((el) => el.disabled),
  );
  result.steps.plainBodyVerbatim = await page.$eval(
    '[aria-label="Message body (plain text)"]',
    (el) => el.value.includes("**not bold**"),
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    state: "detached",
    timeout: 10_000,
  });
}

/* 9. settings: the composer toggle exists and works in mock */
await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("text=Drafts composer", { timeout: 15_000 });
result.steps.settingsTogglePresent = true;

/* ---- Tier 1 WP 7.1: the probe-on send flow ----
 * The DEFAULT probe fixture never lists sendMail (the honest live
 * mirror); the letterfold.mockTools localStorage override mirrors the Tier 3
 * server flip so this harness can exercise the send pipeline offline. */
const MOCK_LIVE_TOOLS_FOR_SEND = [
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
await page.evaluate((tools) => {
  localStorage.setItem(
    "letterfold.mockTools",
    JSON.stringify([...tools, "sendMail"]),
  );
}, MOCK_LIVE_TOOLS_FOR_SEND);
await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
result.steps.sendButtonProbeOn = await page.isVisible(
  '.compose-sheet button:has-text("Send")',
);
result.steps.sendFooterCopy = await page.isVisible(
  "text=Sending hands the message to Thunderbird's outbox",
);
await page.fill('[aria-label="To recipients"]', "mareike@sander-bauhaus.de");
await page.keyboard.press("Enter");
await page.fill("#compose-subject", "Mock send pipeline");
await page.click(".compose-prose");
await page.keyboard.type("Sent through the mock sendMail.");
await page.click('.compose-sheet button:has-text("Send")');
await page.waitForSelector(".toast >> text=Sent ·", { timeout: 30_000 });
result.steps.sendToast = true;
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});
result.steps.sendClosesSheet = true;
// the redundant draft was filed to Trash: scope into Trash, the row is there
await page.locator("aside button", { hasText: "Trash" }).first().click();
await page.waitForTimeout(1_200);
result.steps.sendDraftInTrash = await page.isVisible(
  '[aria-label="Messages"] [role=option]:has-text("Mock send pipeline")',
);
// a seeded provider-error fixture drives the honest failure state
await page.locator("aside button", { hasText: "All mail" }).first().click();
await page.waitForTimeout(1_000);
await page.keyboard.press("c");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 8_000,
});
await page.fill('[aria-label="To recipients"]', "void@sander-bauhaus.de");
await page.keyboard.press("Enter");
await page.fill("#compose-subject", "Trigger the provider error");
await page.click(".compose-prose");
await page.keyboard.type("This must fail honestly.");
await page.click('.compose-sheet button:has-text("Send")');
await page.waitForSelector(".compose-sheet >> text=Send failed", {
  timeout: 30_000,
});
result.steps.providerErrorShown = await page.isVisible(
  "text=550 mailbox unavailable",
);
result.steps.providerErrorKeepsSheet = await page.isVisible(
  '[aria-label="Drafts composer"]',
);
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});
// restore the honest default probe for any later page load
await page.evaluate(() => localStorage.removeItem("letterfold.mockTools"));

/* ---- Tier 1 WP 2.2/2.3: List-Unsubscribe + raw headers viewer ---- */
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[aria-label="Messages"] [role=option]', {
  timeout: 20_000,
});
await page.fill("#letterfold-search", "weekly briefing");
await page.waitForTimeout(900);
await page
  .locator('[aria-label="Messages"] [role=option]', {
    hasText: "weekly briefing",
  })
  .first()
  .click();
await page.waitForSelector("article.record-sheet", { timeout: 10_000 });
await page.waitForTimeout(1_200);

// WP 2.2: the unsubscribe routes line — the one-click demo carries both a
// link and a mailto route plus the honest one-click note.
result.steps.unsubLine = await page.isVisible(
  "article.record-sheet >> text=Unsubscribe:",
);
result.steps.unsubLink = await page.isVisible(
  'article.record-sheet button:has-text("Open list page")',
);
result.steps.unsubMailto = await page.isVisible(
  'article.record-sheet button:has-text("Draft a leave note")',
);
result.steps.unsubOneClickNote = await page.isVisible(
  "text=One-click unsubscribe needs a sending account",
);
// The mailto click prefills a DRAFT (subject "unsubscribe") — no send.
await page.click('article.record-sheet button:has-text("Draft a leave note")');
await page.waitForSelector('[aria-label="Drafts composer"]', {
  timeout: 10_000,
});
result.steps.unsubDraftOpens = true;
result.steps.unsubDraftSubject =
  (await page.$eval("#compose-subject", (el) => el.value)) === "unsubscribe";
result.steps.unsubDraftBody = await page.isVisible(
  ".compose-sheet >> text=unsubscribe",
);
result.steps.unsubDraftNoSend =
  (await page.$$eval(
    ".compose-sheet button",
    (els) => els.filter((b) => /\bsend\b/i.test(b.textContent ?? "")).length,
  )) === 0;
await page.keyboard.press("Escape");
await page.waitForSelector('[aria-label="Drafts composer"]', {
  state: "detached",
  timeout: 10_000,
});

// WP 2.3: "Headers as received" lives inside the reader's Details
// disclosure (part 3) — open it first, then the sub-disclosure expands,
// renders < literally, copy btn.
await page.click('article.record-sheet button:has-text("Details")');
await page.waitForTimeout(250);
await page.click(
  'article.record-sheet summary:has-text("Headers as received")',
);
await page.waitForTimeout(400);
result.steps.headersExpanded = await page.isVisible("article.record-sheet pre");
result.steps.headersAngleLiteral = await page.$$eval(
  "article.record-sheet pre",
  (els) => (els[0]?.textContent ?? "").includes("<"),
);
result.steps.headersCopyButton = await page.isVisible(
  'article.record-sheet button[aria-label="Copy headers"]',
);

/* ---- Tier 2 WP 2.16: composer focus trap + restore · WP 2.17: draft
 * conflict notice. The mock's stored draft is mutated "server-side"
 * through the seam (getBackend().saveDraft with the draftId), then the
 * autosave probe must raise the conflict and block the write. ---- */
{
  // 2.16: click the Compose button (the trigger; the rail pill since the
  // second edition moved the entry there), Tab cycles INSIDE the
  // sheet, Escape closes and hands focus back to the trigger.
  await page.click('aside button:has-text("Compose")');
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    timeout: 8_000,
  });
  // 2.17 setup: a real saved draft with an aged open timestamp
  await page.evaluate(async () => {
    const { useComposeStore } = await window.__appImport(
      "/src/stores/compose.ts",
    );
    const compose = useComposeStore();
    compose.subject = "Conflict probe draft";
    compose.setBody("<p>first version</p>");
    await compose.save({ manual: true });
    compose.draftOpenedAt = Date.now() - 6_000; // past the fresh-sheet guard
  });
  await page.waitForTimeout(400);

  // focus trap: walk Tab 12 times, never leave the overlay
  result.steps["2.16.trapHolds"] = await page.evaluate(async () => {
    let stayed = true;
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 40));
      const ev = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      document
        .querySelector('[aria-label="Drafts composer"]')
        ?.dispatchEvent(ev);
      const overlay = document.querySelector('[aria-label="Drafts composer"]');
      const active = document.activeElement;
      if (!overlay || !active || !overlay.contains(active)) stayed = false;
    }
    return stayed;
  });
  // the nested confirm takes focus on its primary action (raise it directly)
  await page.evaluate(async () => {
    const { useComposeStore } = await window.__appImport(
      "/src/stores/compose.ts",
    );
    useComposeStore().confirmDiscard();
  });
  await page.waitForTimeout(300);
  result.steps["2.16.confirmTakesFocus"] = await page.evaluate(() => {
    const active = document.activeElement;
    return (
      active?.getAttribute("data-confirm-primary") !== null &&
      !!document.querySelector("[role=alertdialog]")
    );
  });
  await page.evaluate(async () => {
    const { useComposeStore } = await window.__appImport(
      "/src/stores/compose.ts",
    );
    useComposeStore().cancelConfirm();
  });
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape"); // close the composer (draft saves)
  await page.waitForSelector('[aria-label="Drafts composer"]', {
    state: "detached",
    timeout: 10_000,
  });
  result.steps["2.16.focusRestoredToTrigger"] = await page.evaluate(
    () =>
      document.activeElement?.textContent?.trim().startsWith("Compose") ??
      false,
  );

  // 2.17: Thunderbird rewrites the draft under the sheet → the autosave
  // probe raises the conflict and blocks the write; Overwrite lands once.
  await page.evaluate(async () => {
    const { useComposeStore } = await window.__appImport(
      "/src/stores/compose.ts",
    );
    const { getBackend } = await window.__appImport("/src/api/index.ts");
    const compose = useComposeStore();
    const drafts = await getBackend().searchMessages({
      text: "Conflict probe draft",
    });
    const row = drafts.messages[0];
    const mail = (
      await window.__appImport("/src/stores/mail.ts")
    ).useMailStore();
    mail.messages = [row];
    await compose.openDraft(row.id);
    compose.draftOpenedAt = Date.now() - 6_000;
    // Thunderbird's edit rides the same seam (the mock stores in memory)
    await getBackend().saveDraft(
      { subject: "Conflict probe draft — TB edit", body: "<p>theirs</p>" },
      compose.draftId,
      false,
    );
  });
  await page.waitForTimeout(600);
  await page.evaluate(async () => {
    const { useComposeStore } = await window.__appImport(
      "/src/stores/compose.ts",
    );
    const compose = useComposeStore();
    compose.setBody("<p>mine</p>");
    await compose.save({ manual: false }); // the AUTOSAVE — must be blocked
  });
  await page.waitForTimeout(400);
  result.steps["2.17.conflictRaised"] = await page.evaluate(async () => {
    const { useComposeStore } = await window.__appImport(
      "/src/stores/compose.ts",
    );
    return (
      useComposeStore().confirm === "conflict" &&
      !!document.querySelector("[role=alertdialog]")
    );
  });
  result.steps["2.17.noWriteBeforeAnswer"] = await page.evaluate(async () => {
    const { getBackend } = await window.__appImport("/src/api/index.ts");
    const drafts = await getBackend().searchMessages({
      text: "Conflict probe draft",
    });
    return drafts.totalMatches === 1; // the TB edit rewrote it — no second version from us
  });
  await page.evaluate(async () => {
    const { useComposeStore } = await window.__appImport(
      "/src/stores/compose.ts",
    );
    await useComposeStore().overwriteConflict();
  });
  await page.waitForTimeout(1_500);
  result.steps["2.17.overwriteLands"] = await page.evaluate(async () => {
    const composeModule = await window.__appImport("/src/stores/compose.ts");
    const apiModule = await window.__appImport("/src/api/index.ts");
    const compose = composeModule.useComposeStore();
    const drafts = await apiModule
      .getBackend()
      .searchMessages({ text: "Conflict probe draft" });
    return (
      compose.confirm === null &&
      drafts.totalMatches === 1 &&
      drafts.messages[0] !== undefined
    );
  });
}

result.steps.errorsCount = errors.length;
// The verdict (shared contract, review fix). Informational captures and
// diagnostic-only composites are listed; everything else must pass.
finish("stage3-mock-check", result, {
  info: [
    "discardToast",
    "closeGuardRace",
    "pristineClose",
    "recipientGuard",
    "recipientCommit",
    "demoDraftBody",
    "forwardDebug",
    "richDebug",
    "plainDebug",
    "errorsCount",
  ],
});
await browser.close();
