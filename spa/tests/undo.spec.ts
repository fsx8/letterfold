import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Folder } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";
import { useMailStore } from "../src/stores/mail";
import { useToastStore } from "../src/stores/toast";

/**
 * WP 4.4 + 7.2 (Tier 1): the undo slips and the Trash-semantics delete.
 * The file runs against ONE fresh mock instance (vi.mock below) so the
 * write tests here can't fight the app-singleton's accumulated state from
 * other specs; within the file, the 7.2 block runs first by declaration.
 */
vi.mock("../src/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/api")>();
  const { createMockBackend } = await import("../src/api/mock-backend");
  const instance = createMockBackend();
  return { ...mod, getBackend: () => instance };
});

const { getBackend } = await import("../src/api");

/** WP 4.4 (Tier 1): the undo-move marginalia — the origin map, the undo
 *  round-trip through the mock seam, the pendingMoves cleanup, and the
 *  composer-discard opt-out. */

const account: Account = {
  id: "acc-1",
  label: "Ada",
  email: "ada@demo.example",
  type: "imap",
  colorIndex: 0,
  identities: [
    { id: "id1", email: "ada@demo.example", name: "Ada", isDefault: true },
  ],
};

const folder = (path: string, kind: Folder["kind"]): Folder => ({
  path,
  name: path.split("/").pop() ?? path,
  kind,
  accountId: "acc-1",
  total: 0,
  unread: 0,
  depth: 0,
  favorite: false,
});

describe("delete to Trash (WP 7.2)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot([account], {
      "acc-1": [
        folder("imap://ada@demo.example/INBOX", "inbox"),
        folder("imap://ada@demo.example/Newsletter", "folder"),
        folder("imap://ada@demo.example/Trash", "trash"),
      ],
    });
  });

  it("patchOf refuses trash + moveTo in one call", async () => {
    const { patchOf } = await import("../src/api/real-backend");
    expect(() =>
      patchOf({ trash: true, moveTo: "imap://ada@demo.example/Newsletter" }),
    ).toThrow(/mutually exclusive/i);
    expect(patchOf({ trash: true })).toEqual({ trash: true });
  });

  it("the mock moves trashed fixtures to the account's Trash folder", async () => {
    const backend = getBackend();
    const result = await backend.searchMessages({ text: "", maxResults: 3 });
    const row = result.messages[0]!;
    const update = await backend.updateMessages!(
      [{ id: row.id, folderPath: row.folderPath }],
      { trash: true },
    );
    expect(update.updated).toBe(1);
    const trashPath = (await backend.listFolders(null)).find(
      (f) => f.kind === "trash",
    )!.path;
    const after = await backend.getMessage(row.id, trashPath);
    expect(after.id).toBe(row.id);
  });

  it("deleteItems removes optimistically and the undo slip restores from Trash", async () => {
    // The store snapshot must carry the SINGLETON mock's real folder paths,
    // or the trash lookup can't resolve the account.
    const backend = getBackend();
    const accounts = useAccountsStore();
    const [mockAccounts, mockFolders] = await Promise.all([
      backend.listAccounts(),
      backend.listFolders(null),
    ]);
    const grouped: Record<string, Folder[]> = {};
    for (const folder of mockFolders)
      (grouped[folder.accountId] ??= []).push(folder);
    accounts.applySnapshot(mockAccounts, grouped);
    const mail = useMailStore();
    await mail.refresh();
    const toast = useToastStore();
    const target = mail.messages[0]!;
    await mail.deleteItems([{ id: target.id, folderPath: target.folderPath }]);
    await mail.whenWritesSettle(); // the write queue settles before the slip exists
    const slip = toast.items.find((t) => t.action);
    expect(slip?.text.startsWith("Moved message to Trash")).toBe(true);
    slip!.action!.run();
    await vi.waitFor(() => {
      expect(
        mail.messages.some(
          (m) => m.id === target.id && m.folderPath === target.folderPath,
        ),
      ).toBe(true);
    });
  });

  it("delete is refused in the Discarded scopes", async () => {
    const accounts = useAccountsStore();
    accounts.scopeFolder = "imap://ada@demo.example/Trash";
    const mail = useMailStore();
    await mail.refresh();
    const before = mail.messages.length;
    await mail.deleteItems(
      mail.messages.map((m) => ({ id: m.id, folderPath: m.folderPath })),
    );
    expect(mail.messages.length).toBe(before); // nothing happened
    accounts.scopeFolder = null;
  });

  it("canDelete rides the write tier, not a probe", () => {
    const mail = useMailStore();
    expect(mail.canDelete).toBe(true); // the mock carries updateMessages
  });
});

describe("undo-move (WP 4.4)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useAccountsStore().applySnapshot([account], {
      "acc-1": [
        folder("imap://ada@demo.example/INBOX", "inbox"),
        folder("imap://ada@demo.example/Newsletter", "folder"),
        folder("imap://ada@demo.example/Trash", "trash"),
      ],
    });
  });

  async function seedRegister() {
    const mail = useMailStore();
    await mail.refresh();
    return mail;
  }

  it("a settled move carries an Undo action; undo restores the row and clears the echo window", async () => {
    const mail = await seedRegister();
    const toast = useToastStore();
    const target = mail.messages[0]!;
    expect(target).toBeTruthy();
    const newsletter = useAccountsStore().folderByPath(
      "imap://ada@demo.example/Newsletter",
    )!;
    await mail.moveTo(
      [{ id: target.id, folderPath: target.folderPath }],
      newsletter,
    );
    await mail.whenWritesSettle(); // the write queue settles before the slip exists
    const slip = toast.items.find((t) => t.action);
    expect(slip).toBeTruthy();
    expect(slip?.action?.label).toBe("Undo");
    // The undo re-files the captured ids from the destination; the register
    // (unscoped) then shows the row back under its origin folder.
    slip!.action!.run();
    await vi.waitFor(() => {
      expect(
        mail.messages.some(
          (m) => m.id === target.id && m.folderPath === target.folderPath,
        ),
      ).toBe(true);
    });
  });

  it("the composer-discard move declines the undo slip (final by design)", async () => {
    const mail = await seedRegister();
    const toast = useToastStore();
    const target = mail.messages[0]!;
    const trash = useAccountsStore().folderByPath(
      "imap://ada@demo.example/Trash",
    )!;
    await mail.moveTo(
      [{ id: target.id, folderPath: target.folderPath }],
      trash,
      { undoable: false },
    );
    await mail.whenWritesSettle();
    expect(toast.items.some((t) => t.action)).toBe(false);
    expect(
      toast.items.some((t) =>
        (t.text ?? "").startsWith("Moved message to Trash"),
      ),
    ).toBe(true);
  });

  it("action slips outlive plain slips and evict expired ones first", async () => {
    const toast = useToastStore();
    toast.ok("plain slip one");
    toast.ok("plain slip two");
    toast.okWithAction("Filed under X", {
      label: "Undo",
      run: () => undefined,
    });
    toast.ok("plain slip three");
    // VISIBLE_MAX = 3: the newest slip is the action slip, an expired-less
    // plain slip got evicted, and the action slip is still present.
    expect(toast.items.length).toBeLessThanOrEqual(3);
    expect(toast.items.some((t) => t.action)).toBe(true);
    expect(toast.items[toast.items.length - 1]!.text).toBe("plain slip three");
  });
});

/** WP 7.2 (Tier 1): delete to Trash — the patch discipline, the optimistic
 *  removal, and the undo round-trip. */
/** WP 4.1 (Tier 1): tags never ride a move — the patch builder refuses. */
describe("tag patch discipline (WP 4.1)", () => {
  it("patchOf refuses a tag+move combination", async () => {
    const { patchOf } = await import("../src/api/real-backend");
    expect(() =>
      patchOf({
        moveTo: "imap://ada@demo.example/Newsletter",
        addTags: ["Important"],
      }),
    ).toThrow(/separately/i);
    expect(patchOf({ addTags: ["Important"] })).toEqual({
      addTags: ["Important"],
    });
    expect(patchOf({ removeTags: ["Work"], addTags: ["Later"] })).toEqual({
      addTags: ["Later"],
      removeTags: ["Work"],
    });
  });

  it("the mock applies tag patches and warns on unknown names", async () => {
    setActivePinia(createPinia());
    const backend = getBackend();
    const result = await backend.searchMessages({ text: "", maxResults: 5 });
    const row =
      result.messages.find((m) => m.tags.length > 0) ?? result.messages[0]!;
    const update = await backend.updateMessages!(
      [{ id: row.id, folderPath: row.folderPath }],
      { addTags: ["Later"], removeTags: [row.tags[0]!] },
    );
    expect(update.updated).toBe(1);
    const after = await backend.getMessage(row.id, row.folderPath);
    expect(after.tags).toContain("Later");
    expect(after.tags).not.toContain(row.tags[0]);
    // Unknown name → warning, no corruption.
    const unknown = await backend.updateMessages!(
      [{ id: row.id, folderPath: row.folderPath }],
      { addTags: ["Nope"] },
    );
    expect(unknown.warning).toMatch(/known tags/i);
    const untouched = await backend.getMessage(row.id, row.folderPath);
    expect(untouched.tags).not.toContain("Nope");
  });
});
