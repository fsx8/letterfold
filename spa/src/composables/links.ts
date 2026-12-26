/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 2.1: the URL scheme and its codecs — hand-rolled history wiring, no
 * vue-router (Pinia stays the sole state owner, no new runtime dependency).
 *
 * Scheme:
 *   /                      the register (All mail, or whatever the state carries)
 *   /contacts /agenda /settings   the other views
 *   /f/<token>             folder scope — token = 8-char base36 FNV-1a of
 *                          the long IMAP folder URI (folder URIs are far too
 *                          unwieldy for a URL path)
 *   /f/<token>/<id>        an open record
 *   /search?q=<enc>        a committed search — query text ONLY; the filter
 *                          toggles stay out of the URL (plan open question 2.1)
 *
 * `history.state` carries the RESOLVED route ({view, folderPath, messageId,
 * q, viaMessage}) so `popstate` never re-parses tokens — parsing happens
 * exactly once, at boot. A token with no entry in the folder map (rename,
 * gone account) falls back to All mail silently, never an error. A hash
 * collision (two paths, one token — a 2⁴¹ space, negligible at realistic
 * folder counts) resolves deterministically to the path the map kept (first
 * insertion wins); the other folder stays reachable by browsing, not by URL.
 */

/** The top-level views behind the rail switcher (mirrors stores/ui.ts). */
export type RouteView = "mail" | "contacts" | "agenda" | "settings";

/** What one history entry means — the resolved route, stored in
 *  `history.state`. All fields optional; `folderPath: null` = All mail. */
export interface RouteState {
  view?: RouteView;
  /** Resolved folder URI; null = All mail; absent = "not applicable". */
  folderPath?: string | null;
  messageId?: string;
  /** Committed search text (operators verbatim). */
  q?: string;
  /** This entry was pushed by opening a record — PhoneNav's Back walks
   *  history only then; otherwise it returns to the list in place. */
  viaMessage?: boolean;
}

/* ---- token codec ---- */

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

const TOKEN_CHARS = 8;
/** 36⁸ ≈ 2⁴¹ — the token space. */
const TOKEN_SPACE = 36n ** BigInt(TOKEN_CHARS);

/** The 8-char base36 FNV-1a token of a folder URI (two rounds widened and
 *  folded into the 36⁸ space). Deterministic across sessions — the same
 *  folder URI always yields the same token. */
export function folderToken(path: string): string {
  const hi = fnv1a32(path, 0x811c9dc5);
  const lo = fnv1a32(`\u0000${path}`, 0x811c9dc5);
  const combined = (BigInt(hi) << 21n) | BigInt(lo >>> 11);
  return (combined % TOKEN_SPACE).toString(36).padStart(TOKEN_CHARS, "0");
}

/** token → folder URI over every known folder. Rebuilt by the accounts
 *  store whenever the folder tree changes (boot, loadFolders). On a token
 *  collision the FIRST insertion wins — deterministic for a given folder
 *  order; the losing folder stays reachable by browsing, not by URL. */
export function tokenMapFromFolders(
  folders: Iterable<{ path: string }>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const folder of folders) {
    const token = folderToken(folder.path);
    if (!map.has(token)) map.set(token, folder.path);
  }
  return map;
}

/** Token → URI, or null on a miss (renamed/gone folder) — the caller falls
 *  back to All mail silently. */
export function resolveFolderToken(
  map: Map<string, string>,
  token: string,
): string | null {
  return map.get(token) ?? null;
}

/* ---- URL shapes ---- */

export function viewPath(view: RouteView): string {
  switch (view) {
    case "settings":
      return "/settings";
    case "contacts":
      return "/contacts";
    case "agenda":
      return "/agenda";
    default:
      return "/";
  }
}

export function messageUrl(token: string, id: string): string {
  return `/f/${token}/${encodeURIComponent(id)}`;
}

export function folderUrl(token: string): string {
  return `/f/${token}`;
}

export function searchUrl(q: string): string {
  return `/search?q=${encodeURIComponent(q)}`;
}

/** The URL for a resolved route. Priority: open record > search > folder > view. */
export function urlForState(state: RouteState): string {
  if (state.view === undefined || state.view === "mail") {
    if (state.messageId && state.folderPath) {
      return messageUrl(folderToken(state.folderPath), state.messageId);
    }
    if (state.q) return searchUrl(state.q);
    if (state.folderPath) return folderUrl(folderToken(state.folderPath));
    return "/";
  }
  return viewPath(state.view);
}

/* ---- parse (boot only — popstate reads history.state instead) ---- */

export interface ParsedRoute {
  view: RouteView;
  folderToken: string | null;
  messageId: string | null;
  q: string | null;
}

/** Parse a location into the route shape. Token resolution is the caller's
 *  job — it owns the folder map. An unknown path (stale bookmark, old
 *  scheme) parses as the register root, never an error. */
export function parseUrl(pathname: string, search: string): ParsedRoute {
  const q = new URLSearchParams(search).get("q");
  if (pathname === "/contacts")
    return { view: "contacts", folderToken: null, messageId: null, q };
  if (pathname === "/agenda")
    return { view: "agenda", folderToken: null, messageId: null, q };
  if (pathname === "/settings")
    return { view: "settings", folderToken: null, messageId: null, q };
  if (pathname === "/search")
    return { view: "mail", folderToken: null, messageId: null, q };
  const match = pathname.match(/^\/f\/([0-9a-zA-Z]{1,8})(?:\/([^/]+))?$/);
  if (match) {
    return {
      view: "mail",
      folderToken: match[1]!.toLowerCase(),
      messageId: match[2] ? decodeURIComponent(match[2]) : null,
      q,
    };
  }
  return { view: "mail", folderToken: null, messageId: null, q: null };
}

/** Parse PWA app-icon shortcut query intents (`/?action=compose`,
 *  `/?filter=unread`) without changing `ParsedRoute`'s shape. */
export type ShortcutIntent = "compose" | "unread";

export function parseShortcutIntent(search: string): ShortcutIntent | null {
  const params = new URLSearchParams(search);
  if (params.get("action") === "compose") return "compose";
  if (params.get("filter") === "unread") return "unread";
  return null;
}

/** Validated read of `history.state` (external tools can push anything). */
export function normalizeRouteState(value: unknown): RouteState | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Partial<RouteState>;
  const out: RouteState = {};
  if (
    row.view === "mail" ||
    row.view === "contacts" ||
    row.view === "agenda" ||
    row.view === "settings"
  ) {
    out.view = row.view;
  }
  if (row.folderPath === null || typeof row.folderPath === "string")
    out.folderPath = row.folderPath;
  if (typeof row.messageId === "string") out.messageId = row.messageId;
  if (typeof row.q === "string") out.q = row.q;
  if (row.viaMessage === true) out.viaMessage = true;
  return Object.keys(out).length > 0 ? out : null;
}
