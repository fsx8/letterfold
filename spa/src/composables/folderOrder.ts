/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Folder } from "../api/types";

/**
 * Classic folder ordering (owner feedback item 2, 2026-11-26): the rail
 * used to render server order ("randomly"). Fixed priority for the
 * special folders first — inbox, drafts, sent, outbox, archive — then
 * ALL custom folders alphabetically (case-insensitive), then junk and
 * trash LAST (owner decision, item 4: the Discarded section folds back
 * into the list as ordinary bottom rows). The same comparator orders
 * the move picker's groups (moveTargets.ts) so both surfaces agree.
 *
 * The sort is tree-aware: a child sorts within its parent subtree (each
 * ancestor contributes a rank+name key), so a custom branch stays
 * together under its root. Junk and trash are the deliberate exception —
 * they sort as TOP-LEVEL entries after every custom folder, i.e. at the
 * account list's absolute bottom, wherever they nest on the server.
 */

const SPECIAL_RANK: Readonly<Record<string, number>> = {
  inbox: 0,
  drafts: 1,
  sent: 2,
  outbox: 3,
  archive: 4,
};

const CUSTOM_RANK = 50;
const JUNK_RANK = 96;
const TRASH_RANK = 97;

function rankOf(folder: Folder): number {
  const special = SPECIAL_RANK[folder.kind];
  if (special !== undefined) return special;
  if (folder.kind === "junk") return JUNK_RANK;
  if (folder.kind === "trash") return TRASH_RANK;
  return CUSTOM_RANK;
}

/** The folder map of one account: path → folder (for ancestor ranks). */
function folderMap(folders: readonly Folder[]): Map<string, Folder> {
  const map = new Map<string, Folder>();
  for (const folder of folders) map.set(folder.path, folder);
  return map;
}

/** The sort key: one [rank, name] pair per path segment, root → leaf.
 *  Junk/trash skip their ancestors (they surface at the very bottom). */
function sortKey(
  folder: Folder,
  map: Map<string, Folder>,
): Array<[number, string]> {
  if (folder.kind === "junk" || folder.kind === "trash") {
    return [[rankOf(folder), folder.name.toLowerCase()]];
  }
  const segments = folder.path.split("/");
  // Skip the scheme://authority prefix (every folder of an account shares
  // it — "imap://user@example.org"); plain paths start at segment 0.
  const start = /^[a-z][a-z0-9+.-]*:\/\//i.test(folder.path) ? 2 : 0;
  const keys: Array<[number, string]> = [];
  for (let i = start; i < segments.length - 1; i++) {
    const ancestorPath = segments.slice(0, i + 1).join("/");
    const ancestor = map.get(ancestorPath);
    if (ancestor) keys.push([rankOf(ancestor), ancestor.name.toLowerCase()]);
    else keys.push([CUSTOM_RANK, (segments[i] ?? "").toLowerCase()]);
  }
  keys.push([rankOf(folder), folder.name.toLowerCase()]);
  return keys;
}

function compareKeys(
  a: Array<[number, string]>,
  b: Array<[number, string]>,
): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i]![0] !== b[i]![0]) return a[i]![0] - b[i]![0];
    if (a[i]![1] !== b[i]![1]) return a[i]![1] < b[i]![1] ? -1 : 1;
  }
  return a.length - b.length;
}

/** Pure, stable comparator over one account's folders. */
export function compareFolders(
  a: Folder,
  b: Folder,
  accountFolders: readonly Folder[] = [],
): number {
  const map = folderMap([...accountFolders, a, b]);
  const order = compareKeys(sortKey(a, map), sortKey(b, map));
  // Deterministic tie-break for identical keys (same name in two trees).
  return order !== 0 ? order : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** The rail/picker order for one account's folders. Returns a new array. */
export function sortFolders(folders: readonly Folder[]): Folder[] {
  const map = folderMap(folders);
  return [...folders].sort((a, b) => {
    const order = compareKeys(sortKey(a, map), sortKey(b, map));
    return order !== 0 ? order : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}
