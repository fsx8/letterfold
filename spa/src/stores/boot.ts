/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * The boot snapshot (Round-2 perf): the server state a repeat visit needs
 * to render the shell instantly — accounts, folders, the recent first page
 * and the global unread — persisted in localStorage and re-validated by
 * `GET /api/bootstrap` right after mount.
 *
 * Deliberate decision (recorded in tb-webclient-build-plan.md § Round 2):
 * a hand-rolled snapshot, NOT `@tanstack/vue-query` — no new dependency,
 * and Pinia stays the sole owner of server state. The sidecar's bootstrap
 * answer carries its own freshness (`generatedAt` = the oldest cache
 * ingredient), so a snapshot older than the sidecar's answer triggers a
 * quiet background refetch; `refreshSeq` remains the single ordering guard
 * for every in-flight query.
 */

import { getBackend } from "../api";
import type {
  Account,
  Folder,
  MessageSummary,
  SearchResult,
} from "../api/types";
import { useAccountsStore } from "./accounts";
import { useMailStore } from "./mail";

export interface BootSnapshot {
  version: 1;
  accounts: Account[];
  foldersByAccount: Record<string, Folder[]>;
  /** The default register view's first page (exactly what `refresh()` loads). */
  recent: SearchResult;
  unread: number | null;
  /** When this snapshot was last written from successful server data. */
  generatedAt: string;
}

const STORAGE_KEY = "letterfold.boot";
const MAX_BYTES = 1_500_000; // 50 rows + ~230 folders ≈ 60 KB; the cap only guards pathological data
const PERSIST_DEBOUNCE_MS = 400;

/** Validated read — a corrupt or foreign snapshot is simply no snapshot. */
export function loadBootSnapshot(): BootSnapshot | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BootSnapshot> | null;
    if (!parsed || parsed.version !== 1) return null;
    if (
      !Array.isArray(parsed.accounts) ||
      !isFolderMap(parsed.foldersByAccount)
    )
      return null;
    if (!isSearchResult(parsed.recent)) return null;
    const generatedAt =
      typeof parsed.generatedAt === "string" ? parsed.generatedAt : "";
    if (!generatedAt || Number.isNaN(Date.parse(generatedAt))) return null;
    return {
      version: 1,
      accounts: parsed.accounts.filter((a): a is Account => isAccount(a)),
      foldersByAccount: parsed.foldersByAccount,
      recent: parsed.recent,
      unread: typeof parsed.unread === "number" ? parsed.unread : null,
      generatedAt,
    };
  } catch {
    return null;
  }
}

/** Collect the current server state from the stores and persist it. */
export function persistBootSnapshot(): void {
  const accounts = useAccountsStore();
  const mail = useMailStore();
  const snapshot: BootSnapshot = {
    version: 1,
    accounts: accounts.accounts,
    foldersByAccount: accounts.foldersByAccount,
    recent: {
      messages: mail.messages,
      totalMatches: mail.totalMatches,
      offset: 0,
      limit: mail.pageSize,
      hasMore: mail.hasMore,
    },
    unread: mail.lastMailEvent?.unread ?? null,
    generatedAt: new Date().toISOString(),
  };
  try {
    const raw = JSON.stringify(snapshot);
    if (raw.length <= MAX_BYTES) localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    /* storage unavailable (private mode, quota) — the app boots un-snapshotted */
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced persist — refresh + tally refresh can land within one tick. */
export function scheduleBootSnapshotPersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistBootSnapshot();
  }, PERSIST_DEBOUNCE_MS);
}

export function clearBootSnapshot(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/* ---- WP 1.9: last-visit bookkeeping + the "new since last visit" digest ---- */

const LAST_VISIT_KEY = "letterfold.lastVisit";
/** The digest never walks more than 30 days back (the tool's honest cap). */
const DIGEST_MAX_DAYS = 30;

/** The ISO instant of the previous visit, or null on a first visit. */
export function loadLastVisit(): string | null {
  try {
    const raw = localStorage.getItem(LAST_VISIT_KEY);
    if (!raw) return null;
    const time = Date.parse(raw);
    return Number.isNaN(time) ? null : new Date(time).toISOString();
  } catch {
    return null;
  }
}

/** Record "now" as the visit being left (called on visibility hidden). */
export function stampLastVisit(): void {
  try {
    localStorage.setItem(LAST_VISIT_KEY, new Date().toISOString());
  } catch {
    /* storage unavailable — the digest simply never shows */
  }
}

let visitListenerWired = false;

/** Wire the visibility-hidden stamp once per page life. */
export function trackLastVisit(): void {
  if (visitListenerWired) return;
  visitListenerWired = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") stampLastVisit();
  });
  window.addEventListener("pagehide", stampLastVisit);
}

/** daysBack for the digest query: the whole absence + 1 day of slack,
 *  capped at 30 ("> 30 d" visits get the newest 30 days and the popover
 *  says so). Exported pure for the seam tests. */
export function digestDaysBack(lastVisit: string, now = Date.now()): number {
  const since = Math.max(0, now - Date.parse(lastVisit));
  return Math.min(Math.floor(since / 86_400_000) + 1, DIGEST_MAX_DAYS);
}

/** True when the absence outran the cap — the popover labels the digest
 *  "newest 30 days" instead of naming a day. */
export function digestIsCapped(lastVisit: string, now = Date.now()): boolean {
  return now - Date.parse(lastVisit) > DIGEST_MAX_DAYS * 86_400_000;
}

/**
 * Fetch the "new since <lastVisit>" rows via the getRecentMessages seam
 * (optional — backends without it answer with an empty digest). The rows
 * render outside `mail.messages` on purpose: they never inherit the
 * register's filter state.
 */
export async function loadRecentDigest(): Promise<{
  rows: MessageSummary[];
  lastVisit: string | null;
  capped: boolean;
}> {
  const lastVisit = loadLastVisit();
  if (!lastVisit) return { rows: [], lastVisit: null, capped: false };
  const backend = getBackend();
  if (typeof backend.getRecentMessages !== "function") {
    return { rows: [], lastVisit, capped: false };
  }
  try {
    const result = await backend.getRecentMessages({
      daysBack: digestDaysBack(lastVisit),
      maxResults: 50,
    });
    const rows = result.messages.filter((m) => m.date > lastVisit);
    return { rows, lastVisit, capped: digestIsCapped(lastVisit) };
  } catch {
    return { rows: [], lastVisit, capped: false };
  }
}

/* ---- shape guards (never trust storage) ---- */

function isAccount(value: unknown): value is Account {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Account).id === "string"
  );
}

function isFolder(value: unknown): value is Folder {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Folder).path === "string" &&
    typeof (value as Folder).accountId === "string"
  );
}

function isFolderMap(value: unknown): value is Record<string, Folder[]> {
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).every(
    (folders) => Array.isArray(folders) && folders.every(isFolder),
  );
}

function isSearchResult(value: unknown): value is SearchResult {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as SearchResult).messages) &&
    (value as SearchResult).messages.every(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        typeof m.id === "string" &&
        typeof m.folderPath === "string",
    )
  );
}
