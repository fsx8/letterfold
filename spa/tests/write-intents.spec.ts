import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, MessageSummary, UpdateResult } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";
import { useMailStore, writeIntents } from "../src/stores/mail";
import { useToastStore } from "../src/stores/toast";
import { CONFIRM_WINDOW_MS, WriteIntents } from "../src/stores/write-intents";

/**
 * 2026-12-14 ("I mark it read / delete it, and a few seconds later the old
 * state is back"): optimistic changes lived only on the row objects on
 * screen, so any refresh answered with pre-write data — the write still
 * queued, in flight, or accepted but applied late by IMAP — painted the
 * old state back. The ledger re-applies pending intents over every
 * incoming row until the server agrees; moves/deletes stay suppressed for
 * as long as their write is pending, then MAX_HOLD_MS after the ack.
 */

function row(id: string, over: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id,
    folderPath: "imap://a/INBOX",
    subject: id,
    author: "a@example.org",
    recipients: "",
    date: "2026-12-14T10:00:00Z",
    read: false,
    flagged: false,
    tags: [],
    ...over,
  } as MessageSummary;
}

describe("WriteIntents (the ledger)", () => {
  it("overlays a queued/in-flight intent unconditionally", () => {
    const ledger = new WriteIntents();
    ledger.record(["m1"], { read: true, addTags: ["$label1"] });
    const server = [row("m1"), row("m2")];
    const shown = ledger.overlay(server, 0);
    expect(shown[0]).toMatchObject({ read: true, tags: ["$label1"] });
    expect(server[0]!.read).toBe(false); // server rows are copied, not mutated
    expect(shown[1]).toBe(server[1]); // untouched rows pass through
    // no clock runs before the ack — the write may sit in the queue
    expect(ledger.overlay([row("m1")], 10 * CONFIRM_WINDOW_MS)[0]!.read).toBe(
      true,
    );
    expect(ledger.takeContradictions()).toEqual([]);
  });

  it("an agreeing server answer after the ack confirms at once", () => {
    const ledger = new WriteIntents();
    const token = ledger.record(["m1"], { read: true });
    ledger.ack(token, 1_000);
    expect(ledger.overlay([row("m1")], 2_000)[0]!.read).toBe(true); // not yet
    ledger.overlay([row("m1", { read: true })], 3_000);
    expect(ledger.has("m1")).toBe(false);
    // from here on the server speaks — no masking of a later change
    expect(ledger.overlay([row("m1")], 4_000)[0]!.read).toBe(false);
  });

  it("past the window a disagreeing server wins and is reported", () => {
    const ledger = new WriteIntents();
    const token = ledger.record(["m1"], { flagged: true, read: true });
    ledger.ack(token, 0);
    expect(ledger.nextDeadline()).toBe(CONFIRM_WINDOW_MS);
    const late = ledger.overlay([row("m1")], CONFIRM_WINDOW_MS)[0]!;
    expect(late).toMatchObject({ flagged: false, read: false });
    expect(ledger.has("m1")).toBe(false);
    expect(ledger.takeContradictions()).toEqual([
      {
        id: "m1",
        folderPath: "imap://a/INBOX",
        patch: { read: true, flagged: true },
      },
    ]);
    expect(ledger.takeContradictions()).toEqual([]); // drained
  });

  it("an accepted intent never seen again retires silently at the window", () => {
    const ledger = new WriteIntents();
    const token = ledger.record(["m1"], { read: true });
    ledger.ack(token, 0);
    ledger.overlay([row("m2")], CONFIRM_WINDOW_MS);
    expect(ledger.has("m1")).toBe(false);
    expect(ledger.takeContradictions()).toEqual([]);
  });

  it("drop removes only its own token's fields — the newest hand wins", () => {
    const ledger = new WriteIntents();
    const first = ledger.record(["m1"], { read: true, flagged: true });
    const second = ledger.record(["m1"], { read: false });
    ledger.drop(first);
    const shown = ledger.overlay([row("m1", { read: true })], 0)[0]!;
    expect(shown.read).toBe(false); // the second write's intent survives
    expect(shown.flagged).toBe(false); // the first write's flag was dropped
    ledger.drop(second);
    expect(ledger.has("m1")).toBe(false);
  });

  it("partial acks and drops are scoped to the named ids", () => {
    const ledger = new WriteIntents();
    const token = ledger.record(["m1", "m2"], { read: true });
    ledger.ack(token, 0, ["m1"]);
    ledger.drop(token, ["m2"]);
    expect(ledger.has("m1")).toBe(true);
    expect(ledger.has("m2")).toBe(false);
  });

  it("tag removal intents strip the tag; contradicted tags are named", () => {
    const ledger = new WriteIntents();
    const token = ledger.record(["m1"], { removeTags: ["$label2"] });
    const shown = ledger.overlay([row("m1", { tags: ["$label2", "x"] })], 0);
    expect(shown[0]!.tags).toEqual(["x"]);
    ledger.ack(token, 0);
    ledger.overlay([row("m1", { tags: ["$label2"] })], CONFIRM_WINDOW_MS);
    expect(ledger.takeContradictions()[0]!.patch).toEqual({
      removeTags: ["$label2"],
    });
  });
});

/* ---- the store: refreshes while a write is pending ---- */

const { getBackend } = await import("../src/api");
const backend = getBackend();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function seedMail() {
  const accounts = useAccountsStore();
  const [mockAccounts, mockFolders] = await Promise.all([
    backend.listAccounts(),
    backend.listFolders(null),
  ]);
  const grouped: Record<string, Folder[]> = {};
  for (const f of mockFolders) (grouped[f.accountId] ??= []).push(f);
  accounts.applySnapshot(mockAccounts, grouped);
  const mail = useMailStore();
  await mail.refresh();
  return mail;
}

describe("the store: optimistic, but honest", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setActivePinia(createPinia());
    writeIntents.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("a mark-read survives a refresh that answers before the write lands, marked syncing", async () => {
    const mail = await seedMail();
    const target = mail.messages.find((m) => !m.read)!;
    const gate = deferred<UpdateResult>();
    vi.spyOn(backend, "updateMessages").mockImplementation(() => gate.promise);
    void mail.setRead(
      [{ id: target.id, folderPath: target.folderPath }],
      true,
      { silent: true },
    );
    expect(mail.syncingIds.has(target.id)).toBe(true);
    // the server still says unread (the write has not landed)
    await mail.refresh();
    expect(mail.messages.find((m) => m.id === target.id)!.read).toBe(true);
    // accepted, Thunderbird applies late: still shown, still syncing
    gate.resolve({ updated: 1, notFound: [] });
    await mail.whenWritesSettle();
    await mail.refresh();
    expect(mail.messages.find((m) => m.id === target.id)!.read).toBe(true);
    expect(mail.syncingIds.has(target.id)).toBe(true);
  });

  it("an accepted change the server never applies goes back after the window and says so", async () => {
    const mail = await seedMail();
    const target = mail.messages.find((m) => !m.read)!;
    vi.spyOn(backend, "updateMessages").mockResolvedValue({
      updated: 1,
      notFound: [],
    });
    await mail.setRead(
      [{ id: target.id, folderPath: target.folderPath }],
      true,
      { silent: true },
    );
    await mail.whenWritesSettle();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + CONFIRM_WINDOW_MS + 1_000);
    await mail.refresh();
    expect(mail.messages.find((m) => m.id === target.id)!.read).toBe(false);
    expect(mail.syncingIds.has(target.id)).toBe(false);
    const toast = useToastStore().items.at(-1)!;
    expect(toast.kind).toBe("err");
    expect(toast.text).toContain("hasn't applied “Marked read” yet");
    expect(toast.action?.label).toBe("Retry");
  });

  it("a confirmed change stops syncing and stays", async () => {
    const mail = await seedMail();
    const target = mail.messages.find((m) => !m.read)!;
    await mail.setRead(
      [{ id: target.id, folderPath: target.folderPath }],
      true,
      { silent: true },
    );
    await mail.whenWritesSettle();
    await mail.refresh(); // the mock applies at once — the server agrees
    expect(mail.syncingIds.has(target.id)).toBe(false);
    expect(mail.messages.find((m) => m.id === target.id)!.read).toBe(true);
  });

  it("a failed mark-read rolls back and stops overlaying", async () => {
    const mail = await seedMail();
    const target = mail.messages.find((m) => !m.read)!;
    vi.spyOn(backend, "updateMessages").mockRejectedValue(new Error("boom"));
    await mail.setRead(
      [{ id: target.id, folderPath: target.folderPath }],
      true,
      { silent: true },
    );
    await mail.whenWritesSettle();
    expect(writeIntents.has(target.id)).toBe(false);
    await mail.refresh();
    expect(mail.messages.find((m) => m.id === target.id)!.read).toBe(false);
  });

  it("a delete stays hidden while queued, then reappears with a note if the server never moved it", async () => {
    const mail = await seedMail();
    const target = mail.messages.find(
      (m) => useAccountsStore().trashOfFolderPath(m.folderPath) !== null,
    )!;
    const gate = deferred<UpdateResult>();
    vi.spyOn(backend, "updateMessages").mockImplementation(() => gate.promise);
    void mail.deleteItems([{ id: target.id, folderPath: target.folderPath }]);
    expect(mail.messages.some((m) => m.id === target.id)).toBe(false);
    expect(mail.syncingCount).toBe(1);
    // well past the window, but the write is still queued → still hidden
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await mail.refresh();
    expect(mail.messages.some((m) => m.id === target.id)).toBe(false);
    // accepted, the server still lists it under its old folder: hidden
    // inside the window…
    gate.resolve({ updated: 1, notFound: [] });
    await mail.whenWritesSettle();
    await mail.refresh();
    expect(mail.messages.some((m) => m.id === target.id)).toBe(false);
    expect(mail.syncingCount).toBe(1);
    // …and back, with a note, once the window closed
    vi.setSystemTime(Date.now() + CONFIRM_WINDOW_MS + 1_000);
    await mail.refresh();
    expect(mail.messages.some((m) => m.id === target.id)).toBe(true);
    expect(mail.syncingCount).toBe(0);
    expect(useToastStore().items.at(-1)!.text).toContain(
      "hasn't applied “Moved to Trash” yet",
    );
  });

  it("a delete the server applied is confirmed by the next refresh", async () => {
    const mail = await seedMail();
    const target = mail.messages.find(
      (m) => useAccountsStore().trashOfFolderPath(m.folderPath) !== null,
    )!;
    await mail.deleteItems([{ id: target.id, folderPath: target.folderPath }]);
    await mail.whenWritesSettle();
    await mail.refresh();
    expect(mail.syncingCount).toBe(0);
    expect(mail.messages.some((m) => m.id === target.id)).toBe(false);
  });
});
