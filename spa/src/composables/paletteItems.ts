/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The command palette's item sources (WP 2.21, review #26) — extracted
 * from CommandPalette.vue in review round 2 (finding 5) so the vitest
 * pins ("density" ranks the density commands above the themes, "garden"
 * lands the Garden theme) run against the REAL pool, not a copy.
 *
 * Every builder resolves its stores at CALL time (fresh Pinia in tests is
 * enough). The contact source stays in the component — it is async and
 * debounced, nothing the ranking pins need.
 */

import type { IconName } from "../components/IconGlyph.vue";
import { useAccountsStore } from "../stores/accounts";
import { useComposeStore } from "../stores/compose";
import { useMailStore } from "../stores/mail";
import { useSearchesStore } from "../stores/searches";
import { useSettingsStore } from "../stores/settings";
import { useUiStore } from "../stores/ui";
import { ALL_THEMES } from "../theming";
import { groupCount } from "./format";
import { fuzzyScore } from "./fuzzyMatch";

export interface PaletteItem {
  section: string;
  label: string;
  hint: string;
  icon: IconName;
  run: () => void;
}

export function actionItems(): PaletteItem[] {
  const ui = useUiStore();
  const mail = useMailStore();
  const compose = useComposeStore();
  const accounts = useAccountsStore();
  const items: PaletteItem[] = [
    {
      section: "Actions",
      label: "Contacts",
      hint: "View",
      icon: "people",
      run: () => ui.openView("contacts"),
    },
    {
      section: "Actions",
      label: "Agenda",
      hint: "View",
      icon: "calendar",
      run: () => ui.openView("agenda"),
    },
    {
      section: "Actions",
      label: "Settings",
      hint: "View",
      icon: "gear",
      run: () => ui.openView("settings"),
    },
    {
      section: "Actions",
      label: "Toggle the unread filter",
      hint: "Register",
      icon: "mail",
      run: () => {
        ui.openView("mail");
        mail.toggleUnreadFilter();
      },
    },
    {
      section: "Actions",
      label: "Keyboard map",
      hint: "Help",
      icon: "keyboard",
      run: () => ui.openShortcuts(),
    },
  ];
  if (compose.entryVisible) {
    items.unshift({
      section: "Actions",
      label: "New message",
      hint: "Draft",
      icon: "compose",
      run: () => compose.openNew(),
    });
  }
  // review #26: the batch control the register offers, from anywhere
  if (mail.canOrganize && !accounts.scopeIsDiscarded) {
    items.push({
      section: "Actions",
      label: "Mark every match read",
      hint:
        mail.matchCount !== null
          ? `${groupCount(mail.matchCount)} matches`
          : "the whole query",
      icon: "check",
      run: () => {
        ui.openView("mail");
        void mail.applyToAllMatching({ read: true });
      },
    });
  }
  return items;
}

/** Review #26: the product's own look commands — the theme palettes.
 *  Round 2 finding 5: the hint is the color-scheme, EXCEPT where it would
 *  repeat the name ("Theme: Light … light" rendered the kind twice). */
export function themeItems(): PaletteItem[] {
  const settings = useSettingsStore();
  return ALL_THEMES.map((entry) => ({
    section: "Themes",
    label: `Theme: ${entry.name}`,
    hint: entry.name.toLowerCase() === entry.scheme ? "" : entry.scheme,
    icon: entry.scheme === "dark" ? "moon" : "sun",
    run: () => settings.setTheme(entry.id),
  }));
}

/** Review #26: density as a command (the two real choices). */
export function densityItems(): PaletteItem[] {
  const settings = useSettingsStore();
  return [
    {
      section: "Settings",
      label: "Density: Comfortable",
      hint: "Rows with previews",
      icon: "menu",
      run: () => settings.setDensity("comfortable"),
    },
    {
      section: "Settings",
      label: "Density: Compact",
      hint: "Previews hidden",
      icon: "menu",
      run: () => settings.setDensity("compact"),
    },
  ];
}

export function folderItems(): PaletteItem[] {
  const accounts = useAccountsStore();
  const items: PaletteItem[] = [
    {
      section: "Folders",
      label: "All mail",
      hint: "The whole register",
      icon: "book",
      run: () => void accounts.selectScope("all"),
    },
  ];
  for (const account of accounts.visibleAccounts) {
    for (const folder of accounts.foldersByAccount[account.id] ?? []) {
      items.push({
        section: "Folders",
        label: folder.name,
        hint: useSettingsStore().accountLabel(account),
        icon: "folder",
        run: () => void accounts.selectScope(folder.path),
      });
    }
  }
  return items;
}

export function accountItems(): PaletteItem[] {
  const accounts = useAccountsStore();
  const settings = useSettingsStore();
  return accounts.visibleAccounts.map((account) => ({
    section: "Accounts",
    label: settings.accountLabel(account),
    hint:
      account.email !== settings.accountLabel(account)
        ? account.email
        : account.type.toUpperCase(),
    icon: "people",
    run: () => void accounts.selectAccount(account.id),
  }));
}

export function searchItems(): PaletteItem[] {
  const searches = useSearchesStore();
  return searches.sorted.map((entry) => ({
    section: "Searches",
    label: searches.displayName(entry),
    hint: entry.query,
    icon: "search",
    run: () => searches.run(entry.id),
  }));
}

/** The whole static pool (everything but the async contact source). */
export function staticPool(): PaletteItem[] {
  return [
    ...actionItems(),
    ...densityItems(),
    ...accountItems(),
    ...searchItems(),
    ...folderItems(),
    ...themeItems(),
  ];
}

/** Review #26: no match is not a dead end — the actions stay, joined by
 *  one "search the register for this" command. */
export function fallbackItems(needle: string): PaletteItem[] {
  const trimmed = needle.trim();
  if (!trimmed) return [];
  const ui = useUiStore();
  const mail = useMailStore();
  return [
    ...actionItems().filter((item) => item.section === "Actions"),
    {
      section: "Search",
      label: `Search mail for “${trimmed}”`,
      hint: "Register",
      icon: "search",
      run: () => {
        ui.openView("mail");
        mail.setSearchText(trimmed);
      },
    },
  ];
}

/** The scored, capped ranking — one implementation for the component and
 *  the tests: every item scores against the needle, sources below the
 *  scorer's floor contribute nothing, ties sort by score, the palette
 *  shows at most 12. */
export function rankedItems(
  pool: PaletteItem[],
  needle: string,
): Array<PaletteItem & { score: number }> {
  return pool
    .map((item) => ({ ...item, score: fuzzyScore(needle, item.label) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);
}
