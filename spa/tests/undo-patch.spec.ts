import { describe, expect, it } from "vitest";
import { undoGroupsOf, undoLabelOf } from "../src/stores/mail";

/**
 * P5 item 18 follow-up: the undo of a read/flag/tag slip restores each
 * item's OWN pre-patch state (a mixed batch must not come back uniform),
 * skips items the patch never changed, and confirms what the reversal
 * actually did — never the original action's label.
 */

const ref = (id: string) => ({ id, folderPath: "imap://a/INBOX" });
const prior = (
  id: string,
  read: boolean,
  flagged: boolean,
  tags: string[] = [],
) => ({
  row: { id },
  read,
  flagged,
  tags,
});

describe("undoGroupsOf", () => {
  it("inverts a single flag", () => {
    expect(
      undoGroupsOf([ref("a")], [prior("a", true, false)], { flagged: true }),
    ).toEqual([{ items: [ref("a")], patch: { flagged: false } }]);
  });

  it("leaves items the patch did not change out of the undo", () => {
    const groups = undoGroupsOf(
      [ref("a"), ref("b")],
      [prior("a", true, false), prior("b", true, true)],
      { flagged: true },
    );
    expect(groups).toEqual([{ items: [ref("a")], patch: { flagged: false } }]);
  });

  it("restores each item's own read state in a mixed batch", () => {
    const groups = undoGroupsOf(
      [ref("a"), ref("b"), ref("c")],
      [
        prior("a", false, false),
        prior("b", true, false),
        prior("c", false, false),
      ],
      { read: true },
    );
    expect(groups).toEqual([
      { items: [ref("a"), ref("c")], patch: { read: false } },
    ]);
  });

  it("only removes tags the patch actually added, re-adds only tags it removed", () => {
    const groups = undoGroupsOf(
      [ref("a"), ref("b")],
      [prior("a", true, false, ["Work"]), prior("b", true, false, [])],
      { addTags: ["Work"], removeTags: ["Later"] },
    );
    expect(groups).toEqual([
      { items: [ref("b")], patch: { removeTags: ["Work"] } },
    ]);
  });

  it("returns nothing for items it never captured", () => {
    expect(undoGroupsOf([ref("x")], [], { read: true })).toEqual([]);
  });
});

describe("undoLabelOf", () => {
  it("names what the reversal did", () => {
    expect(undoLabelOf({ flagged: false })).toBe("Flag removed");
    expect(undoLabelOf({ flagged: true })).toBe("Flag restored");
    expect(undoLabelOf({ read: false })).toBe("Marked unread again");
    expect(undoLabelOf({ read: true })).toBe("Marked read again");
    expect(undoLabelOf({ removeTags: ["Work"] })).toBe("Tags restored");
  });
});
