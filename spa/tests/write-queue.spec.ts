import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, MessageSummary } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";
import { useMailStore } from "../src/stores/mail";
import { afterMoveTargetId, PartialUpdateError } from "../src/stores/mail";
import { useToastStore } from "../src/stores/toast";

/**
 * P1 item 1 (bug A1) + P1 item 2 (bug A2) + P2 item 9 (bug A9): the write
 * queue — rapid actions enqueue instead of dropping; a failure rolls back
 * only its own captured state; ordering is preserved; the auto-advance
 * target is computed per the afterMoveSelect setting.
 *
 * The mock shares ONE backend instance through createMockBackend itself
 * (the api/index singleton and every import graph see the same demo
 * register), with a per-test failure injection for the partial-batch case.
 */

const queueState = {
  instance: null as ReturnType<
    (typeof import("../src/api/mock-backend"))["createMockBackend"]
  > | null,
  failAfter: undefined as number | undefined,
};

vi.mock("../src/api/mock-backend", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/api/mock-backend")>();
  return {
    ...mod,
    createMockBackend: (
      options?: Parameters<typeof mod.createMockBackend>[0],
    ) => {
      if (!queueState.instance) {
        queueState.instance = mod.createMockBackend({
          ...options,
          get failUpdatesAfter() {
            return queueState.failAfter;
          },
        });
      }
      return queueState.instance;
    },
  };
});

const { getBackend } = await import("../src/api");
const backend = getBackend();

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  queueState.failAfter = undefined;
  setActivePinia(createPinia());
});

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

describe("the write queue (P1 item 1, bug A1)", () => {
  it("concurrent flag + move both land (nothing dropped)", async () => {
    const mail = await seedMail();
    const accounts = useAccountsStore();
    const a = mail.messages[0]!;
    const b = mail.messages[1]!;
    const newsletter = accounts.visibleFolders.find(
      (f) => f.name === "Newsletter",
    )!;
    // Fire both without awaiting the first — the old writeBusy gate
    // silently dropped the second action.
    void mail.setFlagged([{ id: a.id, folderPath: a.folderPath }], true);
    await mail.moveTo([{ id: b.id, folderPath: b.folderPath }], newsletter);
    await mail.whenWritesSettle();
    // Server truth = a fresh search, not the optimistic store.
    const fresh = await backend.searchMessages({ text: "", maxResults: 200 });
    expect(fresh.messages.find((m) => m.id === a.id)?.flagged).toBe(true);
    expect(fresh.messages.find((m) => m.id === b.id)?.folderPath).toBe(
      newsletter.path,
    );
    expect(mail.pendingWrites).toBe(0);
  });

  it("a failure in the middle of the queue rolls back only that item", async () => {
    // The first write applies 1 item then fails; a queued second write for
    // a DIFFERENT message must survive untouched.
    queueState.failAfter = 1;
    const mail = await seedMail();
    const toast = useToastStore();
    const rows = mail.messages.filter((m) => !m.folderPath.endsWith("/Drafts"));
    const first = rows[0]!;
    const second = rows[1]!;
    // First action: batch of 2 (first applies, failure at the boundary).
    const batch = [
      { id: first.id, folderPath: first.folderPath },
      { id: second.id, folderPath: second.folderPath },
    ];
    await mail.setFlagged(batch, true);
    await mail.whenWritesSettle();
    // first keeps its optimistic flip (its chunk landed), second rolls back.
    expect(mail.messages.find((m) => m.id === first.id)?.flagged).toBe(true);
    expect(mail.messages.find((m) => m.id === second.id)?.flagged).toBe(false);
    expect(toast.items.some((t) => t.kind === "err")).toBe(true);
    queueState.failAfter = undefined;
  });

  it("ordering is preserved (FIFO)", async () => {
    const mail = await seedMail();
    const accounts = useAccountsStore();
    // The first register row may be a draft entry (drafts aren't movable).
    const target = mail.messages.find(
      (m) => !m.folderPath.endsWith("/Drafts"),
    )!;
    const newsletter = accounts.visibleFolders.find(
      (f) => f.name === "Newsletter",
    )!;
    const archive = accounts.visibleFolders.find((f) => f.name === "Archive")!;
    // Two moves enqueued in order — the final destination is the LAST call's.
    void mail.moveTo(
      [{ id: target.id, folderPath: target.folderPath }],
      newsletter,
    );
    await mail.moveTo(
      [{ id: target.id, folderPath: newsletter.path }],
      archive,
    );
    await mail.whenWritesSettle();
    const fresh = await backend.searchMessages({ text: "", maxResults: 200 });
    expect(fresh.messages.find((m) => m.id === target.id)?.folderPath).toBe(
      archive.path,
    );
  });
});

describe("auto-advance (P1 item 2, bug A2)", () => {
  it("middle row → next", () => {
    const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(afterMoveTargetId(rows, "b", "next")).toBe("c");
  });
  it("last row falls back to the previous row", () => {
    const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(afterMoveTargetId(rows, "c", "next")).toBe("b");
  });
  it("previous mode walks upward", () => {
    const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(afterMoveTargetId(rows, "b", "previous")).toBe("a");
    expect(afterMoveTargetId(rows, "a", "previous")).toBe("b");
  });
  it("the only row advances to nothing", () => {
    expect(afterMoveTargetId([{ id: "a" }], "a", "next")).toBeNull();
  });
  it('"list" advances to nothing', () => {
    const rows = [{ id: "a" }, { id: "b" }];
    expect(afterMoveTargetId(rows, "a", "list")).toBeNull();
  });
  it("a removed id not on the page answers nothing", () => {
    expect(afterMoveTargetId([{ id: "a" }], "zzz", "next")).toBeNull();
    expect(afterMoveTargetId([], null, "next")).toBeNull();
  });
});

describe("partial batch failure (P2 item 9, bug A9)", () => {
  it("the mock throws PartialUpdateError carrying the applied ids", async () => {
    await seedMail();
    queueState.failAfter = 1;
    const result = await backend.searchMessages({ text: "", maxResults: 5 });
    const ids = result.messages
      .slice(0, 3)
      .map((m: MessageSummary) => ({ id: m.id, folderPath: m.folderPath }));
    let caught: unknown = null;
    try {
      await backend.updateMessages!(ids, { read: true });
    } catch (cause) {
      caught = cause;
    }
    queueState.failAfter = undefined;
    expect(caught).toBeInstanceOf(PartialUpdateError);
    const applied = (caught as PartialUpdateError).appliedIds;
    expect(applied.length).toBeGreaterThanOrEqual(1);
    expect(applied.length).toBeLessThan(3);
    // The applied rows DID change server-side (fresh search, not the store).
    const after = await backend.searchMessages({ text: "", maxResults: 200 });
    for (const id of applied) {
      expect(after.messages.find((m) => m.id === id)?.read).toBe(true);
    }
    // ...and the unapplied ones did not.
    const unapplied = ids
      .map((i) => i.id)
      .filter((id) => !applied.includes(id));
    for (const id of unapplied) {
      expect(after.messages.find((m) => m.id === id)?.read).toBe(false);
    }
  });
});
