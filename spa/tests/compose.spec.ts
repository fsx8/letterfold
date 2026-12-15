import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBackend } from "../src/api";
import type { Account, Folder, MessageSummary } from "../src/api/types";
import { useAccountsStore } from "../src/stores/accounts";
import { useCapabilitiesStore } from "../src/stores/capabilities";
import {
  forwardQuoteHtml,
  newestNonDraft,
  replyQuoteHtml,
  useComposeStore,
} from "../src/stores/compose";
import { useMailStore } from "../src/stores/mail";

/** Minimal account/folder seeds: the composer needs one visible identity
 *  with a Drafts-capable account in the rail. */
const account: Account = {
  id: "acc-1",
  label: "Ada Werner",
  email: "ada@wernerstudio.example",
  type: "imap",
  colorIndex: 0,
  identities: [
    {
      id: "id1",
      email: "ada@wernerstudio.example",
      name: "Ada Werner",
      isDefault: true,
    },
  ],
  favorite: false,
};

const folder = (path: string, kind: Folder["kind"], unread = 0): Folder => ({
  path,
  name: path.split("/").pop() ?? path,
  kind,
  accountId: "acc-1",
  total: 5,
  unread,
  depth: 0,
  favorite: false,
});

function seedAccount() {
  const accounts = useAccountsStore();
  accounts.applySnapshot([account], {
    "acc-1": [
      folder("imap://ada@wernerstudio.example/INBOX", "inbox", 3),
      folder("imap://ada@wernerstudio.example/Drafts", "drafts"),
      folder("imap://ada@wernerstudio.example/Trash", "trash"),
    ],
  });
  return accounts;
}

/** Open a fresh composer (probed once per fresh pinia). */
async function openComposer() {
  const compose = useComposeStore();
  await useComposeStore().probeCapability();
  compose.openNew();
  return compose;
}

describe("compose store — the honest close guard (review finding 3)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    seedAccount();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("closes a pristine composer silently — no guard, no lie", async () => {
    const compose = await openComposer();
    await compose.attemptClose();
    expect(compose.open).toBe(false);
    expect(compose.confirm).toBeNull();
    expect(compose.closeReason).toBeNull();
  });

  it("typed body → close runs the save and closes silently (no false failure)", async () => {
    const compose = await openComposer();
    const backend = getBackend();
    const spy = vi.spyOn(backend, "saveDraft");
    compose.setBody("<p>Danke für die erste Runde!</p>");
    expect(compose.dirty).toBe(true);
    await compose.attemptClose();
    expect(compose.confirm).toBeNull();
    expect(compose.closeReason).toBeNull();
    expect(compose.open).toBe(false);
    expect(spy).toHaveBeenCalled();
  });

  it("a save racing the close is awaited, never misread as failure", async () => {
    const compose = await openComposer();
    const backend = getBackend();
    const slow = Promise.resolve(true);
    const spy = vi.spyOn(backend, "saveDraft").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return {
        success: true,
        messageId: "d-race",
        folderPath: "imap://ada@wernerstudio.example/Drafts",
      };
    });
    void slow;
    compose.setBody("<p>race</p>");
    const inflight = compose.save({ manual: false }); // blur flush in flight
    await compose.attemptClose(); // close arrives while the save runs
    await inflight;
    expect(compose.confirm).toBeNull();
    expect(compose.closeReason).not.toBe("saveFailed");
    expect(compose.open).toBe(false);
    spy.mockRestore();
  });

  it("a REAL save failure asks honestly with closeReason saveFailed", async () => {
    const compose = await openComposer();
    const backend = getBackend();
    const spy = vi
      .spyOn(backend, "saveDraft")
      .mockRejectedValue(new Error("sidecar down"));
    compose.setBody("<p>unsaved</p>");
    await compose.attemptClose();
    expect(compose.confirm).toBe("close");
    expect(compose.closeReason).toBe("saveFailed");
    expect(compose.open).toBe(true); // the sheet stays — the text is not stored
    spy.mockRestore();
  });

  it("uncommitted recipient text asks with closeReason edits (never a save lie)", async () => {
    const compose = await openComposer();
    compose.setRecipientPending("to", true);
    await compose.attemptClose();
    expect(compose.confirm).toBe("close");
    expect(compose.closeReason).toBe("edits");
  });

  it("the seam carries sendMail and canSend probe-gates it (WP 7.1 invariant rewrite)", async () => {
    const backend = getBackend() as unknown as Record<string, unknown>;
    expect(typeof backend.sendMail).toBe("function");
    // The DEFAULT mock probe never lists sendMail → the affordance is hidden.
    const compose = useComposeStore();
    expect(compose.canSend).toBe(false);
  });

  /** WP 7.1: the send pipeline — save → send → draft to Trash — and the
   *  honest failure path (a seeded provider-error fixture). */
  describe("the send pipeline (WP 7.1, probe-on)", () => {
    beforeEach(() => {
      localStorage.clear();
      setActivePinia(createPinia());
      seedAccount();
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function openSendableComposer() {
      const compose = useComposeStore();
      await compose.probeCapability();
      // The store snapshot must carry the singleton mock's real folder
      // paths — the send pipeline resolves the Trash via the store.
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
      // Force the probe ON (mirrors the Tier 3 server flip; the DEFAULT
      // mock probe never lists sendMail).
      const caps = useCapabilitiesStore();
      const report = await backend.getCapabilityReport!();
      vi.spyOn(backend, "getCapabilityReport").mockResolvedValue({
        ...report,
        tools: [...report.tools, "sendMail"],
        mode: "read-write",
      });
      caps.report = null;
      caps.probeFailed = false;
      await caps.probe();
      compose.openNew();
      return compose;
    }

    it("send() saves, sends, files the redundant draft to Trash and closes", async () => {
      const compose = await openSendableComposer();
      const accounts = useAccountsStore();
      expect(compose.canSend).toBe(true);
      compose.to = [{ name: "", email: "mareike@wernerstudio.example" }];
      compose.subject = "Send pipeline round-trip";
      compose.setBody("<p>Sent from the pipeline test.</p>");
      const backend = getBackend();
      const draftsBefore = await backend.searchMessages({
        text: "Send pipeline round-trip",
      });
      const sentSpy = vi.spyOn(backend, "sendMail");
      expect(await compose.send()).toBe(true);
      expect(sentSpy).toHaveBeenCalledTimes(1);
      expect(compose.open).toBe(false); // the sheet closes after a settled send
      // The redundant draft was filed to Trash (the move rides the write
      // queue — settle before reading server truth).
      await useMailStore().whenWritesSettle();
      const trash = (await backend.listFolders(null)).find(
        (f) => f.kind === "trash",
      )!;
      const trashRows = await backend.searchMessages({
        text: "Send pipeline round-trip",
        scopeFolder: trash.path,
      });
      expect(trashRows.totalMatches).toBe(draftsBefore.totalMatches + 1);
      // The marginalia says Sent.
      const { useToastStore } = await import("../src/stores/toast");
      expect(
        useToastStore().items.some((t) => (t.text ?? "").startsWith("Sent ·")),
      ).toBe(true);
      sentSpy.mockRestore();
    });

    it("a provider error answers honestly and keeps the draft", async () => {
      const compose = await openSendableComposer();
      compose.to = [{ name: "", email: "void@wernerstudio.example" }];
      compose.subject = "Trigger the provider error";
      compose.setBody("<p>This send must fail.</p>");
      expect(await compose.send()).toBe(false);
      expect(compose.sendState).toBe("failed");
      expect(compose.sendError).toMatch(/550 mailbox unavailable/i);
      expect(compose.open).toBe(true); // the sheet stays — nothing was sent
    });

    it("a save failure before send aborts the pipeline honestly", async () => {
      const compose = await openSendableComposer();
      const backend = getBackend();
      vi.spyOn(backend, "saveDraft").mockRejectedValue(
        new Error("sidecar down"),
      );
      compose.subject = "Never sent";
      compose.setBody("<p>x</p>");
      expect(await compose.send()).toBe(false);
      expect(compose.sendState).toBe("failed");
      expect(compose.sendError).toMatch(/draft could not be saved/i);
    });

    it("sendWithUndo() fires sendMail after the grace window even when closed or another draft opens", async () => {
      const compose = await openSendableComposer();
      const { useSettingsStore } = await import("../src/stores/settings");
      const settings = useSettingsStore();
      settings.setUndoSendSeconds(5);
      compose.to = [{ name: "", email: "mareike@wernerstudio.example" }];
      compose.subject = "Delayed send test";
      compose.setBody("<p>Queued with undo.</p>");
      const backend = getBackend();
      vi.spyOn(backend, "saveDraft").mockResolvedValue({
        success: true,
        messageId: "draft-undo-1",
        folderPath: "/Drafts",
      });
      const sentSpy = vi
        .spyOn(backend, "sendMail")
        .mockResolvedValue({ success: true });

      vi.useFakeTimers();
      try {
        expect(await compose.sendWithUndo()).toBe(true);
        expect(compose.open).toBe(false);
        expect(sentSpy).not.toHaveBeenCalled();

        // Opening a new composer during the window must not cancel the pending send.
        compose.openNew();
        expect(compose.open).toBe(true);

        await vi.advanceTimersByTimeAsync(5_000);
        expect(sentSpy).toHaveBeenCalledTimes(1);
        expect(sentSpy.mock.calls[0]?.[0]?.subject).toBe("Delayed send test");
      } finally {
        vi.useRealTimers();
        settings.setUndoSendSeconds(0);
      }
    });

    it("sendWithUndo() cancels and restores the composer when Undo is clicked before deadline", async () => {
      const compose = await openSendableComposer();
      const { useSettingsStore } = await import("../src/stores/settings");
      const { useToastStore } = await import("../src/stores/toast");
      const settings = useSettingsStore();
      settings.setUndoSendSeconds(5);
      compose.to = [{ name: "", email: "mareike@wernerstudio.example" }];
      compose.subject = "Cancel me";
      compose.setBody("<p>Wait, forgot attachment.</p>");
      const backend = getBackend();
      vi.spyOn(backend, "saveDraft").mockResolvedValue({
        success: true,
        messageId: "draft-undo-2",
        folderPath: "/Drafts",
      });
      const sentSpy = vi
        .spyOn(backend, "sendMail")
        .mockResolvedValue({ success: true });

      vi.useFakeTimers();
      try {
        expect(await compose.sendWithUndo()).toBe(true);
        expect(compose.open).toBe(false);

        const undoToast = useToastStore().items.find(
          (t) => t.action?.label === "Undo",
        );
        expect(undoToast).toBeDefined();
        undoToast!.action!.run();

        expect(compose.open).toBe(true);
        expect(compose.subject).toBe("Cancel me");

        await vi.advanceTimersByTimeAsync(6_000);
        expect(sentSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        settings.setUndoSendSeconds(0);
      }
    });
  });
});

/** WP 2.6: reply-to-newest picks the newest NON-draft thread row. */
/** WP 5.1/5.2/5.3 (Tier 1): draft attachments, the composer sanitizer
 *  policy, and the plain-text format rules. */
describe("composer attachments (WP 5.1)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    seedAccount();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fields() carries a non-empty attachment list (and omits an empty one)", async () => {
    const compose = await openComposer();
    const ok = await compose.addAttachments([
      new File([new Uint8Array(1024)], "brief.pdf", {
        type: "application/pdf",
      }),
    ]);
    expect(ok).toBe(true);
    expect(compose.fields().attachments?.[0]?.name).toBe("brief.pdf");
    expect(compose.fields().attachments?.[0]?.content.length).toBeGreaterThan(
      0,
    );
    expect(compose.dirty).toBe(true);
    compose.removeAttachment("brief.pdf");
    expect(compose.fields().attachments).toBeUndefined();
  });

  it("refuses a list over the 20 MB total cap, honestly", async () => {
    const compose = await openComposer();
    const big = new File([new Uint8Array(11 * 1024 * 1024)], "big.bin", {
      type: "application/octet-stream",
    });
    const second = new File([new Uint8Array(11 * 1024 * 1024)], "big2.bin", {
      type: "application/octet-stream",
    });
    expect(await compose.addAttachments([big])).toBe(true);
    expect(await compose.addAttachments([second])).toBe(false); // refused
    expect(compose.attachments.length).toBe(1);
  });

  it("the wire builder maps attachments to {name, contentType, base64} + keepAttachments:false", async () => {
    const { draftCallArgs } = await import("../src/api/real-backend");
    const args = draftCallArgs(
      {
        subject: "S",
        body: "B",
        attachments: [
          { name: "a.pdf", contentType: "application/pdf", content: "QUJD" },
        ],
      },
      "draft-1",
      true,
    );
    expect(args.attachments).toEqual([
      { name: "a.pdf", contentType: "application/pdf", base64: "QUJD" },
    ]);
    expect(args.keepAttachments).toBe(false);
    // An update WITHOUT attachments keeps the draft's own set.
    const keeping = draftCallArgs({ subject: "S", body: "B" }, "draft-1", true);
    expect(keeping.attachments).toBeUndefined();
    expect(keeping.keepAttachments).toBeUndefined();
  });

  it("the send wire builder passes skipReview:true (direct send, WP 3.6 live schema)", async () => {
    const { sendCallArgs } = await import("../src/api/real-backend");
    const args = sendCallArgs({
      from: "self@example.test",
      to: [
        { name: "", email: "a@example.test" },
        { name: "", email: "b@example.test" },
      ],
      cc: [{ name: "", email: "c@example.test" }],
      subject: "S",
      body: "<p>B</p>",
      attachments: [
        { name: "a.pdf", contentType: "application/pdf", content: "QUJD" },
      ],
    });
    // Confirmed live schema (Tier 3 flip, 2026-11-25): skipReview defaults
    // FALSE — which opens Thunderbird's compose window on the host — so
    // direct send passes it explicitly, alongside isHtml (addon default
    // false, composer body HTML).
    expect(args.skipReview).toBe(true);
    expect(args.isHtml).toBe(true);
    expect(args.to).toBe("a@example.test, b@example.test");
    expect(args.cc).toBe("c@example.test");
    expect(args.bcc).toBeUndefined();
    expect(args.subject).toBe("S");
    expect(args.from).toBe("self@example.test");
    expect(args.attachments).toEqual([
      { name: "a.pdf", contentType: "application/pdf", base64: "QUJD" },
    ]);
    // Minimal fields: only the required pair plus the two flags.
    const minimal = sendCallArgs({ subject: "S", body: "B" });
    expect(Object.keys(minimal).sort()).toEqual([
      "body",
      "isHtml",
      "skipReview",
      "subject",
    ]);
  });

  it("the mock stores attachments on the draft and lists them on reopen", async () => {
    const compose = await openComposer();
    compose.subject = "Attachment round-trip";
    await compose.addAttachments([
      new File([new Uint8Array(2048)], "demo.txt", { type: "text/plain" }),
    ]);
    await compose.save({ manual: false });
    const id = compose.draftId!;
    const backend = getBackend();
    const draftsPath = backend.listFolders(null).then
      ? (await backend.listFolders(null)).find((f) => f.kind === "drafts")!.path
      : "";
    const detail = await backend.getMessage(id, draftsPath);
    expect(detail.attachments.map((a) => a.name)).toContain("demo.txt");
  });
});

describe("the composer sanitizer (WP 5.2)", () => {
  it("keeps data:image sources, drops remote img and script-y markup", async () => {
    const { sanitizeComposerBody } = await import("../src/stores/compose");
    const html = [
      "<p>Hi</p>",
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="ok">',
      '<img src="https://x.example/pixel.png" alt="remote">',
      '<a href="https://ok.example">link</a>',
      '<a href="javascript:alert(1)">bad</a>',
      "<script>alert(1)</script>",
    ].join("");
    const out = sanitizeComposerBody(html);
    expect(out).toContain("data:image/png;base64,iVBORw0KGgo=");
    expect(out).not.toContain("https://x.example/pixel.png");
    expect(out).toContain('href="https://ok.example"');
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("<script");
  });

  it("strips a data: href (the image policy never widens anchors)", async () => {
    const { sanitizeComposerBody } = await import("../src/stores/compose");
    const out = sanitizeComposerBody(
      '<a href="data:text/html;base64,PHNjcmlwdD4=">sneaky</a>',
    );
    expect(out).not.toContain('href="data:');
  });

  it("strips every remote image form — https://, http://, // and CSS background urls — keeping only data:image/*", async () => {
    const { sanitizeComposerBody } = await import("../src/stores/compose");
    const html = [
      '<img src="https://tracker.example/https.png" alt="https">',
      '<img src="http://tracker.example/http.png" alt="http">',
      '<img src="//tracker.example/protocol-relative.png" alt="protocol-relative">',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline">',
      '<div style="background-image: url(https://tracker.example/bg-https.png)">bg https</div>',
      '<p style="background: url(http://tracker.example/bg-http.png)">bg http</p>',
      "<span style=\"background-image:url('//tracker.example/bg-relative.png')\">bg // </span>",
    ].join("");
    const out = sanitizeComposerBody(html);
    expect(out).not.toContain("tracker.example");
    expect(out).not.toContain("https://tracker.example/https.png");
    expect(out).not.toContain("http://tracker.example/http.png");
    expect(out).not.toContain("//tracker.example/protocol-relative.png");
    expect(out).not.toContain("bg-https.png");
    expect(out).not.toContain("bg-http.png");
    expect(out).not.toContain("bg-relative.png");
    expect(out).not.toContain("background-image");
    expect(out).not.toContain("background:");
    expect(out).toContain("data:image/png;base64,iVBORw0KGgo=");
  });
});

describe("plain-text mode (WP 5.3)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    seedAccount();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a plain draft omits isHtml on the wire; an HTML draft declares isHtml: true", async () => {
    const compose = await openComposer();
    compose.plainText = true;
    expect(compose.fields().isHtml).toBeUndefined();
    compose.plainText = false;
    expect(compose.fields().isHtml).toBe(true);
  });

  it("the mock stores a plain draft as text and it reopens in plain mode", async () => {
    const compose = await openComposer();
    compose.subject = "Plain round-trip";
    compose.plainText = true;
    compose.setBody("Just text — no markup at all.");
    await compose.save({ manual: false });
    const id = compose.draftId!;
    const backend = getBackend();
    const draftsPath = (await backend.listFolders(null)).find(
      (f) => f.kind === "drafts",
    )!.path;
    const detail = await backend.getMessage(id, draftsPath);
    expect(detail.bodyFormat).toBe("text");
    expect(detail.body).toBe("Just text — no markup at all.");
    // Reopen: the store reads the format back (locked, draftId set).
    const accounts = useAccountsStore();
    accounts.applySnapshot([account], {
      "acc-1": [
        folder("imap://ada@wernerstudio.example/INBOX", "inbox"),
        folder("imap://ada@wernerstudio.example/Drafts", "drafts"),
        folder("imap://ada@wernerstudio.example/Trash", "trash"),
      ],
    });
    const mail = useMailStore();
    mail.messages = [
      {
        id,
        folderPath: draftsPath,
        subject: "Plain round-trip",
        author: "ada@wernerstudio.example",
        recipients: "",
        ccList: "",
        date: new Date().toISOString(),
        read: true,
        flagged: false,
        tags: [],
        preview: "",
      },
    ];
    await compose.openDraft(id);
    expect(compose.plainText).toBe(true);
    expect(compose.draftId).toBe(id);
  });

  it("the wire builder never sends isHtml on a plain update", async () => {
    const { draftCallArgs } = await import("../src/api/real-backend");
    const args = draftCallArgs(
      { body: "plain text", isHtml: undefined },
      "draft-9",
      true,
    );
    expect(args.isHtml).toBeUndefined();
    const html = draftCallArgs(
      { body: "<p>rich</p>", isHtml: true },
      "draft-9",
      true,
    );
    expect(html.isHtml).toBe(true);
  });
});

describe("quote fidelity (review fix: raw ISO dates + raw markdown in quotes)", () => {
  const detail = (
    overrides: Partial<Parameters<typeof forwardQuoteHtml>[0]> = {},
  ) => ({
    author: "Mareike Sander <mareike@sander-bauhaus.example>",
    date: "2026-11-25T14:32:00Z",
    subject: "Logo refresh",
    recipients: "ada@wernerstudio.example",
    body: "<p>Original text</p>",
    bodyFormat: "html" as const,
    bodyTruncated: false,
    ...overrides,
  });

  it("formats the quote header date — never the raw ISO instant", () => {
    const html = replyQuoteHtml(detail());
    expect(html).toContain("wrote:");
    expect(html).not.toContain("2026-11-25T");
    const fwd = forwardQuoteHtml(detail());
    expect(fwd).not.toContain("2026-11-25T");
  });

  it("an HTML body passes its sanitized markup through", () => {
    const html = replyQuoteHtml(
      detail({
        body: "<p>Keep <strong>this</strong></p><script>alert(1)</script>",
      }),
    );
    expect(html).toContain("<blockquote>");
    expect(html).not.toContain("<script");
  });

  it("a markdown body is quoted as ESCAPED TEXT — no raw `**` source interpreted as HTML", () => {
    const html = replyQuoteHtml(
      detail({
        body: "**bold** stays literal\nsecond line <em>not markup</em>",
        bodyFormat: "markdown",
      }),
    );
    // the literal source characters survive (escaped), never become markup
    expect(html).toContain("**bold** stays literal");
    expect(html).toContain("&lt;em&gt;not markup&lt;/em&gt;");
    expect(html).not.toContain("<em>");
    // line breaks stay visible in the HTML draft
    expect(html).toContain("<br />");
  });

  it("a plain-text body quotes the same way (escaped, br-joined)", () => {
    const html = forwardQuoteHtml(
      detail({ body: "Line one.\nLine two.", bodyFormat: "text" }),
    );
    expect(html).toContain("Line one.<br />Line two.");
    expect(html).toContain("-------- Original Message --------");
  });

  it("the truncation note still rides a truncated body", () => {
    const html = replyQuoteHtml(detail({ bodyTruncated: true }));
    expect(html).toContain("The full original is longer");
  });
});

describe("send() cleanup (review fix: a filing failure must not un-send)", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    seedAccount();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function openSendable() {
    // Mirrors openSendableComposer (WP 7.1): probe the singleton mock with
    // sendMail listed, then open the composer.
    const compose = useComposeStore();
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
    const caps = useCapabilitiesStore();
    const report = await backend.getCapabilityReport!();
    vi.spyOn(backend, "getCapabilityReport").mockResolvedValue({
      ...report,
      tools: [...report.tools, "sendMail"],
      mode: "read-write",
    });
    caps.report = null;
    caps.probeFailed = false;
    await caps.probe();
    compose.openNew();
    compose.to = [{ name: "", email: "mareike@sander-bauhaus.example" }];
    compose.subject = "Filing failure draft";
    compose.setBody("<p>Sent, but the draft filing will fail.</p>");
    return compose;
  }

  it("a draft-filing failure keeps the send successful and says so honestly", async () => {
    const compose = await openSendable();
    const mail = useMailStore();
    // The cleanup's move-to-Trash explodes after the send succeeded.
    vi.spyOn(mail, "moveTo").mockRejectedValue(new Error("IMAP boom"));
    const { useToastStore } = await import("../src/stores/toast");
    const toast = useToastStore();
    expect(await compose.send()).toBe(true); // the send itself succeeded
    expect(
      toast.items.some((t) =>
        (t.text ?? "").includes("Sent — filing the draft copy failed"),
      ),
    ).toBe(true);
    // The generic send-failure surface never fired.
    expect(
      toast.items.some((t) => /The send failed\./.test(t.text ?? "")),
    ).toBe(false);
    expect(
      toast.items.some((t) => /could not be saved/.test(t.text ?? "")),
    ).toBe(false);
  });
});

describe("newestNonDraft (WP 2.6)", () => {
  const row = (
    id: string,
    date: string,
    folderPath: string,
  ): MessageSummary => ({
    id,
    folderPath,
    subject: `S ${id}`,
    author: "Someone <someone@demo.example>",
    recipients: "ada@demo.example",
    ccList: "",
    date,
    read: true,
    flagged: false,
    tags: [],
    preview: "",
  });

  it("picks the newest row that is not filed under Drafts", () => {
    const rows = [
      row("old", "2026-11-01T10:00:00Z", "imap://x@demo/INBOX"),
      row("draft", "2026-11-03T10:00:00Z", "imap://x@demo/Drafts"),
      row("new", "2026-11-02T10:00:00Z", "imap://x@demo/INBOX"),
    ];
    expect(newestNonDraft(rows)?.id).toBe("new");
  });

  it("answers null when every member is a draft", () => {
    const rows = [row("d1", "2026-11-03T10:00:00Z", "imap://x@demo/Drafts")];
    expect(newestNonDraft(rows)).toBeNull();
  });
});

/** WP 2.17 (Tier 2): the draft-conflict probe — the baseline is recorded on
 *  open and after every save; a drifted server copy raises the conflict and
 *  blocks the AUTOSAVE write (manual saves are explicit intent); both
 *  answers reset honestly. Thunderbird's edit is simulated by a second
 *  seam-level saveDraft on the same draftId. */
describe("compose store — the draft-conflict probe (WP 2.17)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    seedAccount();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function openDraftSheet() {
    const backend = getBackend();
    const compose = useComposeStore();
    await compose.probeCapability();
    const created = await backend.saveDraft!(
      {
        from: "ada@wernerstudio.example",
        subject: "Conflict probe",
        body: "<p>first</p>",
        isHtml: true,
      },
      undefined,
      false,
    );
    const id = created.messageId!;
    const draftsPath = (await backend.listFolders(null)).find(
      (f) => f.kind === "drafts",
    )!.path;
    const summary: MessageSummary = {
      id,
      folderPath: draftsPath,
      subject: "Conflict probe",
      author: "ada@wernerstudio.example",
      recipients: "",
      ccList: "",
      date: new Date().toISOString(),
      read: true,
      flagged: false,
      tags: [],
      preview: "",
    };
    useMailStore().messages = [summary];
    await compose.openDraft(id);
    // Earlier tests schedule real-timer mark-as-read callbacks; under
    // full-suite load one can fire into this test's fresh pinia between
    // openDraft's awaits — wait for the sheet state to settle instead of
    // racing it. The settle can outrun vi.waitFor's 1s default on a cold
    // runner (seen in CI twice), so give it the explicit 8s window.
    await vi.waitFor(() => expect(compose.open).toBe(true), { timeout: 8_000 });
    expect(compose.draftId).toBe(id);
    return { compose, backend, id, draftsPath };
  }

  it(
    "openDraft records the server baseline; a successful save refreshes it",
    { timeout: 20_000 },
    async () => {
      const { compose, backend, id, draftsPath } = await openDraftSheet();
      expect(compose.serverSnapshot?.subject).toBe("Conflict probe");
      expect(compose.serverSnapshot?.body).toContain("first");
      compose.setBody("<p>second</p>");
      const wrote = await compose.save({ manual: true });
      expect(wrote).toBe(true);
      expect(compose.serverSnapshot?.body).toContain("second");
      const stored = await backend.getMessage(id, draftsPath);
      expect(stored.body).toContain("second");
    },
  );

  it(
    "a drifted server copy raises the conflict and blocks the autosave write",
    { timeout: 20_000 },
    async () => {
      const { compose, backend, id, draftsPath } = await openDraftSheet();
      compose.draftOpenedAt = Date.now() - 6_000; // past the fresh-sheet guard
      // Thunderbird rewrites the same draft under our feet:
      await backend.saveDraft!(
        { subject: "Conflict probe — TB edit", body: "<p>theirs</p>" },
        id,
        false,
      );
      const saveSpy = vi.spyOn(backend, "saveDraft"); // watches OUR autosave only
      compose.subject = "my version wins";
      compose.setBody("<p>mine</p>");
      const wrote = await compose.save({ manual: false });
      expect(wrote).toBe(false);
      expect(compose.confirm).toBe("conflict");
      expect(saveSpy).not.toHaveBeenCalled(); // the write never crossed the seam
      // Overwrite: one bypass, the pending save lands.
      const overwrote = await compose.overwriteConflict();
      expect(overwrote).toBe(true);
      expect(compose.confirm).toBeNull();
      const stored = await backend.getMessage(id, draftsPath);
      expect(stored.subject).toBe("my version wins");
    },
  );

  it(
    "Keep the Thunderbird version reloads the server copy, drops dirty, closes",
    { timeout: 20_000 },
    async () => {
      const { compose, backend, id, draftsPath } = await openDraftSheet();
      compose.draftOpenedAt = Date.now() - 6_000;
      await backend.saveDraft!(
        { subject: "Conflict probe — TB edit", body: "<p>theirs</p>" },
        id,
        false,
      );
      compose.setBody("<p>mine</p>");
      await compose.save({ manual: false });
      expect(compose.confirm).toBe("conflict");
      await compose.keepServerDraft();
      expect(compose.open).toBe(false);
      expect(compose.dirty).toBe(false);
      // The stored copy is untouched — Thunderbird's version won.
      const stored = await backend.getMessage(id, draftsPath);
      expect(stored.subject).toBe("Conflict probe — TB edit");
    },
  );

  it(
    "manual saves skip the probe (explicit intent)",
    { timeout: 20_000 },
    async () => {
      const { compose, backend } = await openDraftSheet();
      compose.draftOpenedAt = Date.now() - 6_000;
      await backend.saveDraft!(
        { subject: "Conflict probe — TB edit" },
        compose.draftId!,
        false,
      );
      compose.setBody("<p>mine, deliberately</p>");
      const wrote = await compose.save({ manual: true });
      expect(wrote).toBe(true);
      expect(compose.confirm).toBeNull();
    },
  );

  it(
    "a freshly opened sheet (<5s) skips the probe",
    { timeout: 20_000 },
    async () => {
      const { compose, backend } = await openDraftSheet();
      await backend.saveDraft!(
        { subject: "Conflict probe — TB edit" },
        compose.draftId!,
        false,
      );
      compose.setBody("<p>mine, too</p>");
      // PIN the freshness premise: on a slow runner the openDraft awaits
      // alone can exceed the 5s window, and the probe would legitimately
      // run (raising the conflict) instead of being skipped. The test is
      // about the SKIPP state, so freshness is set explicitly.
      compose.draftOpenedAt = Date.now();
      const wrote = await compose.save({ manual: false });
      expect(wrote).toBe(true);
      expect(compose.confirm).toBeNull();
    },
  );
});
