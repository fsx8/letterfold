/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Generates the PWA icon set from the owner's mark by rasterizing it with
 * the local Playwright chromium (no system image tools needed).
 * Output: public/pwa-192.png, public/pwa-512.png,
 * public/pwa-192-maskable.png, public/pwa-512-maskable.png,
 * public/apple-touch-icon.png — provenance: rasterized from
 * public/logo_letterfold.svg (the favicon.svg adaptation matches it exactly;
 * re-run after any artwork change).
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "..", "public");
const cacheRoot =
  process.env.PLAYWRIGHT_BROWSERS_PATH ??
  join(process.env.HOME ?? "/root", ".cache", "ms-playwright");

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const entry of readdirSync(cacheRoot)) {
    if (!entry.startsWith("chromium-")) continue;
    for (const arch of ["chrome-linux-arm64", "chrome-linux"]) {
      const candidate = join(cacheRoot, entry, arch, "chrome");
      try {
        readdirSync(join(cacheRoot, entry, arch));
        return candidate;
      } catch {
        /* try next */
      }
    }
  }
  throw new Error(
    "No cached Playwright chromium found — install one or set CHROME_PATH.",
  );
}

// The master art and the favicon adaptation must carry the same wing
// geometry (the adaptation only strips the tool namespace, the white
// card rect and the clip id — the paths themselves are identical).
const geometry = (svg) =>
  [...svg.matchAll(/<path\b([^>]*)>/g)]
    .map(
      (m) =>
        `${m[1].match(/\bd="([^"]*)"/)?.[1] ?? ""}|${m[1].match(/\bfill="([^"]*)"/)?.[1] ?? ""}`,
    )
    .join(";");
const MARK = readFileSync(join(publicDir, "logo_letterfold.svg"), "utf8");
const FAVICON = readFileSync(join(publicDir, "favicon.svg"), "utf8");
if (geometry(MARK) !== geometry(FAVICON)) {
  console.error(
    "public/favicon.svg and public/logo_letterfold.svg carry different wing geometry — regenerate the favicon adaptation from the master before building icons.",
  );
  process.exit(1);
}
// Always rasterize from the transparent FAVICON adaptation (verified above to
// share identical wing geometry with logo_letterfold.svg, without its baked-in
// white artboard <rect>). Rasterizing logo_letterfold.svg inside a padded
// dark maskable canvas previously produced a white square inside Android's
// adaptive icon circle/squircle.
const MARK_TRANSPARENT = FAVICON;

function htmlFor(w, h, scale) {
  return `<!doctype html><html><head><style>
    * { margin: 0; padding: 0; }
    body { width: ${w}px; height: ${h}px; background: transparent; }
    .target { width: ${w}px; height: ${h}px; }
    .target svg { width: 100%; height: 100%; display: block; }
  </style></head><body>
    <div class="target" style="transform-origin: 0 0; ${scale ? `transform: scale(${scale});` : ""}"></div>
  </body></html>`;
}

async function shoot(browser, { size, svg, background, padding = 0, out }) {
  const context = await browser.newContext({
    viewport: { width: size, height: size },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await page.setContent(htmlFor(size, size, 1));
  const holder = await page.$(".target");
  await page.$eval(
    ".target",
    (el, { svg, background, padding }) => {
      el.style.background = background;
      el.innerHTML = `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:${padding}px;box-sizing:border-box;">${svg}</div>`;
    },
    { svg, background, padding },
  );
  await holder.screenshot({
    path: join(publicDir, out),
    omitBackground: background === "transparent",
  });
  await context.close();
  console.log("wrote", out);
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH ?? findChrome(),
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  // Standard ("any") icons: transparent wing with light breathing margin so
  // desktop taskbars, install dialogs and dark surfaces show no boxed edge.
  await shoot(browser, {
    size: 512,
    svg: MARK_TRANSPARENT,
    background: "transparent",
    padding: 16,
    out: "pwa-512.png",
  });
  // Maskable icons: full-bleed white ground edge-to-edge (matches the owner
  // artwork's intended contrast for the #1a2940 navy wing and #cedff0 shadow)
  // with ~17.2% safe-zone padding so Android's circular/squircle adaptive
  // mask clips cleanly with no inner square border.
  await shoot(browser, {
    size: 512,
    svg: MARK_TRANSPARENT,
    background: "#FFFFFF",
    padding: 88,
    out: "pwa-512-maskable.png",
  });
  // 192 is the same mark at its own viewport for crispness at size.
  await shoot(browser, {
    size: 192,
    svg: MARK_TRANSPARENT,
    background: "transparent",
    padding: 6,
    out: "pwa-192.png",
  });
  // Maskable at launch density too: Android picks the closest-size maskable
  // for the home screen; same 17.2% safe-zone padding (88/512 → 33/192).
  await shoot(browser, {
    size: 192,
    svg: MARK_TRANSPARENT,
    background: "#FFFFFF",
    padding: 33,
    out: "pwa-192-maskable.png",
  });
  // iOS apple-touch-icon fills transparency with black, so it carries the
  // same solid white ground with 10% breathing padding.
  await shoot(browser, {
    size: 180,
    svg: MARK_TRANSPARENT,
    background: "#FFFFFF",
    padding: 18,
    out: "apple-touch-icon.png",
  });
} finally {
  await browser.close();
}
