/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * WP 2.5: the move targets, extracted from MoveMenu.vue so the picker,
 * the row context menu and the WP 2.6 drop targets share ONE source of
 * truth. Folders a move may target are real mail places only — no
 * delete-ish ends (Trash, Junk, Drafts, Outbox); hidden accounts are not
 * offered.
 */

import type { Folder } from "../api/types";
import { useAccountsStore } from "../stores/accounts";
import { useSettingsStore } from "../stores/settings";
import { sortFolders } from "./folderOrder";

export const MOVABLE_KINDS = new Set([
  "inbox",
  "sent",
  "archive",
  "folder",
  "savedsearch",
]);

export interface FolderGroup {
  accountId: string;
  label: string;
  /** The account root URI (a depth-0 path minus its last segment) — the
   *  parent for inline folder creation. */
  rootPath: string | null;
  folders: Folder[];
}

/** The move groups for the CURRENT rail state (visible accounts only).
 *  Each group's folders carry the rail's classic order (item 2) so the
 *  picker and the rail agree. */
export function moveTargets(): FolderGroup[] {
  const accounts = useAccountsStore();
  const settings = useSettingsStore();
  const out: FolderGroup[] = [];
  for (const account of accounts.visibleAccounts) {
    const folders = sortFolders(
      (accounts.foldersByAccount[account.id] ?? []).filter((f) =>
        MOVABLE_KINDS.has(f.kind),
      ),
    );
    if (folders.length === 0) continue;
    const top = folders.find((f) => f.depth === 0);
    out.push({
      accountId: account.id,
      label: settings.accountLabel(account),
      rootPath: top ? top.path.slice(0, top.path.lastIndexOf("/")) : null,
      folders,
    });
  }
  return out;
}
