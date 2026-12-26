/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The theme registry: every theme the pickers offer — the two Letterfold
 * identities (registered in style.css via `@plugin "daisyui/theme"`) plus
 * daisyUI's built-ins (enabled with `themes: all`) — grouped for display.
 * Each entry carries its color-scheme so the OS-preference default and the
 * picker's sun/moon markers work for every theme alike.
 */

export interface ThemeEntry {
  /** The `data-theme` value. */
  id: string;
  name: string;
  scheme: "light" | "dark";
}

export interface ThemeGroup {
  label: string;
  entries: ThemeEntry[];
}

export const LETTERFOLD_THEMES: ThemeEntry[] = [
  { id: "letterfold-light", name: "Letterfold Day", scheme: "light" },
  { id: "letterfold-dark", name: "Letterfold Night", scheme: "dark" },
];

const theme = (
  id: string,
  name: string,
  scheme: "light" | "dark",
): ThemeEntry => ({ id, name, scheme });

export const THEME_GROUPS: ThemeGroup[] = [
  { label: "Letterfold", entries: LETTERFOLD_THEMES },
  {
    label: "Light",
    entries: [
      theme("light", "Light", "light"),
      theme("corporate", "Corporate", "light"),
      theme("caramellatte", "Caramel Latte", "light"),
      theme("lofi", "Lofi", "light"),
      theme("wireframe", "Wireframe", "light"),
      theme("nord", "Nord", "light"),
      theme("winter", "Winter", "light"),
    ],
  },
  {
    label: "Dark",
    entries: [
      theme("dark", "Dark", "dark"),
      theme("black", "Black", "dark"),
      theme("business", "Business", "dark"),
      theme("dim", "Dim", "dark"),
      theme("night", "Night", "dark"),
      theme("forest", "Forest", "dark"),
      theme("aqua", "Aqua", "dark"),
    ],
  },
  {
    label: "Colorful",
    entries: [
      theme("cupcake", "Cupcake", "light"),
      theme("bumblebee", "Bumblebee", "light"),
      theme("emerald", "Emerald", "light"),
      theme("synthwave", "Synthwave", "dark"),
      theme("retro", "Retro", "light"),
      theme("cyberpunk", "Cyberpunk", "light"),
      theme("valentine", "Valentine", "light"),
      theme("halloween", "Halloween", "dark"),
      theme("garden", "Garden", "light"),
      theme("pastel", "Pastel", "light"),
      theme("fantasy", "Fantasy", "light"),
      theme("luxury", "Luxury", "dark"),
      theme("dracula", "Dracula", "dark"),
      theme("cmyk", "CMYK", "light"),
      theme("autumn", "Autumn", "light"),
      theme("acid", "Acid", "light"),
      theme("lemonade", "Lemonade", "light"),
      theme("coffee", "Coffee", "dark"),
      theme("sunset", "Sunset", "dark"),
      theme("abyss", "Abyss", "dark"),
      theme("silk", "Silk", "light"),
    ],
  },
];

export const ALL_THEMES: ThemeEntry[] = THEME_GROUPS.flatMap(
  (group) => group.entries,
);

export function themeEntry(id: string): ThemeEntry | undefined {
  return ALL_THEMES.find((entry) => entry.id === id);
}

/**
 * "system" is not a theme — it resolves through the OS preference onto the
 * Letterfold identity, so an unset install lands on the brand in the right
 * color-scheme. Concrete ids pass through (validated by the caller).
 */
export function resolveThemeId(preference: string): string {
  if (preference !== "system") return preference;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "letterfold-dark"
    : "letterfold-light";
}

/** Exact ground colors for Letterfold's identity themes (also used as
 *  pre-paint fallbacks before computed styles are available). */
export const LETTERFOLD_THEME_COLORS: Readonly<Record<string, string>> = {
  "letterfold-light": "#f4f4f5",
  "letterfold-dark": "#0e0f10",
};

const DEFAULT_LIGHT_GROUND = "#f4f4f5";
const DEFAULT_DARK_GROUND = "#0b1220";

/** True when a CSS color string is usable for `<meta name="theme-color">`
 *  (non-empty and not transparent). */
function isUsableColor(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === "transparent") return false;
  if (
    trimmed === "rgba(0, 0, 0, 0)" ||
    trimmed === "rgb(0 0 0 / 0)" ||
    trimmed === "rgba(0,0,0,0)"
  ) {
    return false;
  }
  return true;
}

/** Resolve the best status-bar / system-chrome color for an active theme.
 *  Prefers the live painted canvas color (when available) so every one of
 *  the 37 themes blends cleanly with Android/iOS system bars, falling back
 *  deterministically by theme identity and color scheme. */
export function resolveThemeColor(
  themeId: string,
  readComputedColor?: () => string,
): string {
  if (readComputedColor) {
    try {
      const computed = readComputedColor().trim();
      if (isUsableColor(computed)) return computed;
    } catch {
      /* fall through to deterministic fallback */
    }
  }
  const exact = LETTERFOLD_THEME_COLORS[themeId];
  if (exact) return exact;
  return themeEntry(themeId)?.scheme === "dark"
    ? DEFAULT_DARK_GROUND
    : DEFAULT_LIGHT_GROUND;
}

/** Read the active ground color from the live document (computed body
 *  background first so CSS variables / color-mix resolve to standard rgb(),
 *  then `--color-canvas` / `--color-base-200`). */
function readDocumentGroundColor(doc: Document): string {
  const win = doc.defaultView;
  if (!win || typeof win.getComputedStyle !== "function") return "";
  if (doc.body) {
    const bodyBg = win.getComputedStyle(doc.body).backgroundColor?.trim() ?? "";
    if (isUsableColor(bodyBg)) return bodyBg;
  }
  const rootStyles = win.getComputedStyle(doc.documentElement);
  return (
    rootStyles.getPropertyValue("--color-canvas").trim() ||
    rootStyles.getPropertyValue("--color-base-200").trim()
  );
}

/** Sync `<meta name="theme-color">` and root `color-scheme` to the active
 *  theme so Android status/nav bars, iOS Safari chrome, and native mobile
 *  keyboards match Letterfold Day, Letterfold Night, or any custom theme. */
export function syncThemeColor(
  themeId: string,
  doc: Document = document,
): string {
  const scheme = themeEntry(themeId)?.scheme;
  if (scheme) {
    doc.documentElement.style.colorScheme = scheme;
  }
  const color = resolveThemeColor(themeId, () => readDocumentGroundColor(doc));
  const metas = doc.querySelectorAll('meta[name="theme-color"]');
  if (metas.length > 0) {
    for (const meta of metas) {
      meta.setAttribute("content", color);
    }
  } else if (doc.head) {
    const meta = doc.createElement("meta");
    meta.name = "theme-color";
    meta.content = color;
    doc.head.appendChild(meta);
  }
  return color;
}
