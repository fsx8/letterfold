/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import DOMPurify from "dompurify";
import { defineStore } from "pinia";
import { getBackend } from "../api";
import type {
  ComposeTarget,
  DraftAttachment,
  DraftFields,
  Recipient,
} from "../api/backend-interface";
import { base64FromBytes } from "../api/mime";
import type {
  AttachmentInfo,
  MessageDetail,
  MessageSummary,
} from "../api/types";
import { fullDate, parseAddress } from "../composables/format";
import { useAccountsStore } from "./accounts";
import { useCapabilitiesStore } from "./capabilities";
import { useMailStore } from "./mail";
import { useSettingsStore } from "./settings";
import { useToastStore } from "./toast";

/**
 * The drafts composer (Round 3, Stage 3): reply, reply-all, forward and
 * new mail — all saving as DRAFTS into the identity's Drafts folder.
 *
 * Send + delete are product features since the Tier 3 flip (owner decision
 * 2026-11-25), gated TWICE: the addon's write-tool gate lives in the TB
 * profile's user.js (disabledTools), and the UI gate is the tools/list
 * probe — every send affordance renders only where the probe lists
 * sendMail (see canSend / capabilities.hasTool). A rollback of either gate
 * re-hides the affordances without an error surface.
 *
 * Save routing per mode (the addon's compose tools stay refused — the
 * sidecar rejects replyToMessage/forwardMessage outright because
 * mode:"draft" hangs on IMAP and wedges TB's whole compose service):
 * - new/draft   → saveDraft (draftId rewrites; keepQuote=false — the editor
 *                 holds the full body, so what it shows is what stores)
 * - reply/reply-all, first save → saveDraft with the quote composed
 *                 client-side (openReply); later saves → saveDraft with
 *                 draftId and keepQuote=true
 * - forward     → saveDraft, quote composed client-side (openForward); the
 *                 composer then behaves exactly like a new draft, quote
 *                 included in the editable body
 * - send (probe-on) → save → sendMail (skipReview:true) → file the
 *                 redundant draft to Trash
 *
 * Autosave: debounced (20 s) after any change + on editor blur; failures
 * surface honestly (indicator + toast) — nothing is queued.
 */

export type ComposeMode = "new" | "reply" | "replyAll" | "forward" | "draft";

/** Debounce window for the autosave while typing. */
const AUTO_SAVE_MS = 20_000;

/** Cap for the quoted original in a client-side forward — the register's
 *  bodies are already capped at 200 KB; drafts stay well under that. */
const FORWARD_QUOTE_MAX = 40_000;

/** WP 5.1: total attachment weight per draft (deliberately the addon's
 *  own comfort zone; each file additionally rides the download cap). */
export const ATTACH_TOTAL_MAX = 20 * 1024 * 1024;

/** Defense-in-depth: a narrow regex pass that removes exactly what the
 *  policy forbids. In a real browser DOMPurify has already removed all of
 *  this and the pass is a no-op; it exists so the honest policy holds even
 *  where DOMPurify cannot operate (and it keeps the seam tests honest). */
function stripForbiddenLeftovers(html: string): string {
  return (
    html
      .replace(/<script[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<style[\s\S]*?<\/style\s*>/gi, "")
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\ssrcset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      // A style carrying a non-data url(...) (background-image included) goes
      // entirely; a data:image url may stand in this regex-only fallback.
      .replace(
        /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
        (
          match,
          doubleQuoted: string | undefined,
          singleQuoted: string | undefined,
          unquoted: string | undefined,
        ) => {
          const value = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
          const urls = [
            ...value.matchAll(/url\s*\(\s*['"]?([^)'"]+)['"]?\s*\)/gi),
          ];
          return urls.some((u) => !/^data:image\//i.test(u[1]!.trim()))
            ? ""
            : match;
        },
      )
      // Only data:image/* img sources survive — http:, https: and
      // protocol-relative // sources are dropped (regex fallback path).
      .replace(
        /(<img\b[^>]*?)\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
        (
          match,
          tagStart: string,
          doubleQuoted: string | undefined,
          singleQuoted: string | undefined,
          unquoted: string | undefined,
        ) => {
          const value = (doubleQuoted ?? singleQuoted ?? unquoted ?? "").trim();
          return /^data:image\//i.test(value) ? match : tagStart;
        },
      )
      .replace(
        /href\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*'|javascript:[^\s>]*)/gi,
        'href="#"',
      )
  );
}

/** WP 5.2: the composer sanitizer. Draft bodies may carry data:image/*
 *  (they do not phone home); remote http(s) image sources and script-y
 *  tags stay forbidden; anchors keep the reader's URI discipline
 *  (https?/mailto only — a data: href is stripped even though the image
 *  policy allows data: sources). */
export function sanitizeComposerBody(html: string): string {
  if (!html) return "";
  const clean = DOMPurify.sanitize(html, {
    FORBID_TAGS: ["style", "form", "input", "link", "meta"],
    FORBID_ATTR: ["style", "srcset"],
    ALLOWED_URI_REGEXP:
      /^(?:https?|mailto|data:image\/(?:png|gif|jpeg|webp);base64,)/i,
  });
  try {
    const doc = new DOMParser().parseFromString(clean, "text/html");
    // Remote image sources never enter a draft from here — they phone home
    // the moment the draft renders anywhere. Only data:image/* survives
    // (http:, https:, // and every other scheme dropped), regardless of the
    // reader's sender-domain whitelist — composer bodies never consult it.
    for (const img of [...doc.querySelectorAll("img")]) {
      const src = (img.getAttribute("src") ?? "").trim();
      if (src && !/^data:image\//i.test(src)) img.removeAttribute("src");
      img.removeAttribute("srcset");
    }
    // No inline styles in a draft body (DOMPurify already forbids them):
    // a background-image url(...) must never phone home either.
    for (const el of [...doc.querySelectorAll("[style]")]) {
      el.removeAttribute("style");
    }
    for (const el of [...doc.querySelectorAll("[srcset]")]) {
      el.removeAttribute("srcset");
    }
    for (const a of [...doc.querySelectorAll("a[href]")]) {
      if (/^\s*data:/i.test(a.getAttribute("href") ?? ""))
        a.removeAttribute("href");
    }
    return stripForbiddenLeftovers(doc.body.innerHTML);
  } catch {
    return stripForbiddenLeftovers(String(clean));
  }
}

/** The quote header's date: the register's full localized stamp — never the
 *  raw ISO instant the summary row carries (quote fidelity: what Thunderbird
 *  shows in its own cites is a formatted date, and so is ours). */
function quoteDate(iso: string): string {
  return fullDate(iso);
}

/** Quote the original body for an HTML draft. HTML bodies pass their
 *  sanitized markup through (DOMPurify + the file's regex belt, same
 *  posture as sanitizeComposerBody); markdown/plain bodies are quoted as
 *  ESCAPED TEXT (pre-wrap via <br /> joins) — quoting their raw source as
 *  HTML put literal `**` markers into drafts and could swallow `<` as
 *  markup. */
function quoteBodyHtml(detail: {
  body: string;
  bodyFormat: MessageDetail["bodyFormat"];
  bodyTruncated: boolean;
}): { html: string; truncated: boolean } {
  const cap = (html: string): string =>
    html.length > FORWARD_QUOTE_MAX
      ? `${html.slice(0, FORWARD_QUOTE_MAX)} …`
      : html;
  if (detail.bodyFormat === "html") {
    // Same sanitizer posture as the reader: no scripts, no remote images.
    const quoted = stripForbiddenLeftovers(
      DOMPurify.sanitize(detail.body, {
        FORBID_TAGS: ["img", "style", "form", "input", "link", "meta"],
        FORBID_ATTR: ["style", "srcset"],
        ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
      }),
    ).trim();
    return { html: cap(quoted), truncated: detail.bodyTruncated };
  }
  const text = escapeText(detail.body.trim());
  return {
    html: cap(`<p>${text.replaceAll("\n", "<br />")}</p>`),
    truncated: detail.bodyTruncated,
  };
}

/** The forward quote block, built from the READER's detail (the html
 *  pipeline already stripped scripts; images are stripped here). What
 *  the editor shows is exactly what the draft stores — Thunderbird renders
 *  this structure like its own inline forwards. Exported for the seam
 *  tests (quote fidelity: formatted dates, honest text quoting). */
export function forwardQuoteHtml(detail: {
  author: string;
  date: string;
  subject: string;
  recipients: string;
  body: string;
  bodyFormat: MessageDetail["bodyFormat"];
  bodyTruncated: boolean;
}): string {
  const quoted = quoteBodyHtml(detail);
  const truncation = quoted.truncated
    ? `<p>[The full original is longer — it stays in the register.]</p>`
    : "";
  return [
    "<p></p>",
    "<p>-------- Original Message --------</p>",
    `<p>From: ${escapeText(detail.author)}<br />`,
    `Date: ${escapeText(quoteDate(detail.date))}<br />`,
    `Subject: ${escapeText(detail.subject)}<br />`,
    `To: ${escapeText(detail.recipients || "(no recipients)")}</p>`,
    truncation,
    `<blockquote>${quoted.html}</blockquote>`,
  ].join("\n");
}

/** The reply quote block: Thunderbird's classic "On <date>, <author> wrote:"
 *  inline form, built from the READER's detail (same posture as the
 *  forward quote — no scripts, no remote images, honest text quoting).
 *  Exported for the seam tests. */
export function replyQuoteHtml(detail: {
  author: string;
  date: string;
  subject: string;
  recipients: string;
  body: string;
  bodyFormat: MessageDetail["bodyFormat"];
  bodyTruncated: boolean;
}): string {
  const quoted = quoteBodyHtml(detail);
  const truncation = quoted.truncated
    ? `<p>[The full original is longer — it stays in the register.]</p>`
    : "";
  return [
    "<p></p>",
    `<p>On ${escapeText(quoteDate(detail.date))}, ${escapeText(detail.author)} wrote:</p>`,
    truncation,
    `<blockquote>${quoted.html}</blockquote>`,
  ].join("\n");
}

function escapeText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** The newest non-draft row of a conversation (WP 2.6): reply-to-newest
 *  targets it — a draft is the composer's material, never a reply target.
 *  Pure + exported for the seam tests. */
export function newestNonDraft(rows: MessageSummary[]): MessageSummary | null {
  return (
    rows
      .filter((r) => !r.folderPath.endsWith("/Drafts"))
      .sort((a, b) => b.date.localeCompare(a.date))[0] ?? null
  );
}

export const useComposeStore = defineStore("compose", {
  state: () => ({
    open: false,
    minimized: false,
    expanded: false,
    sessionSeq: 0,
    mode: "new" as ComposeMode,
    /** The saved draft's message id — set after the first save; also the
     *  edit path when a draft is opened from the Drafts folder. */
    draftId: null as string | null,
    draftFolderPath: null as string | null,
    /** Reply/forward: the message being answered (quote composed client-side). */
    target: null as ComposeTarget | null,
    targetSubject: "",
    targetAuthor: "",
    targetDate: "",
    targetBodyHtml: "",

    from: "",
    to: [] as Recipient[],
    cc: [] as Recipient[],
    bcc: [] as Recipient[],
    subject: "",
    body: "",

    /** WP 5.1: the draft's attachment list — what the editor shows is what
     *  the draft stores (full-replace on update). */
    attachments: [] as DraftAttachment[],
    /** WP 5.1: honest busy note while a forward's original attachments are
     *  being copied into the list. */
    attachmentsLoading: false,
    /** WP 5.3: plain-text mode. Format locks at first save — the toggle
     *  disables once draftId exists; reply/forward never offer it. */
    plainText: false,

    dirty: false,
    saving: false,
    savedAt: 0,
    saveError: null as string | null,
    /** Pending confirmation: "close" (unsaved), "discard", or WP 2.17's
     *  "conflict" (the server copy moved under the sheet).
     *  closeReason says WHY close needs asking — a failed save ("saveFailed")
     *  or edits that the draft does not hold ("edits", e.g. recipient text
     *  that never became a chip). Never claim a failure that did not happen. */
    confirm: null as "close" | "discard" | "conflict" | null,
    closeReason: null as "saveFailed" | "edits" | null,
    /** WP 2.17: what the server held when the sheet opened / last saved —
     *  the baseline the autosave probe compares against. */
    serverSnapshot: null as { subject: string; body: string } | null,
    /** WP 2.17: when the sheet opened — the probe skips the first 5 s. */
    draftOpenedAt: 0,
    /** WP 2.17: one-shot bypass after the user answered the conflict (the
     *  overwrite save must not re-probe into the same notice). */
    conflictBypass: false,
    /** Field keys (to/cc/bcc) holding typed-but-uncommitted recipient text —
     *  honest dirty: this text is not in the draft yet and close must not
     *  drop it silently. */
    pendingRecipients: [] as string[],

    /** Honest capability: does the add-on serve the draft tier? Probed
     *  lazily once per session (null = not yet asked). */
    capability: null as boolean | null,

    /** WP 7.1: the send pipeline state — null idle, "sending", "sent",
     *  "failed" (honest per the stateless-addon rule: sent = accepted,
     *  never durable). */
    sendState: null as null | "sending" | "sent" | "failed",
    sentAt: 0,
    sendError: null as string | null,

    autoTimer: null as ReturnType<typeof setTimeout> | null,

    /** The in-flight save (blur flush racing an explicit one). Close paths
     *  await it instead of misreading the collision as a failure. */
    inflightSave: null as Promise<boolean> | null,
  }),

  getters: {
    /** The seam carries the composer AND the add-on answered to the probe. */
    available(state): boolean {
      const backend = getBackend();
      if (typeof backend.saveDraft !== "function") return false;
      return state.capability !== false;
    },
    /** Entry points also respect the courtesy switch. */
    entryVisible(): boolean {
      return this.available && useSettingsStore().showComposer;
    },
    /**
     * WP 7.1: the Send gate probes ONLY its own tool name — sendMail in
     * tools/list (plus the seam method). hasComposeTools' reply/forward
     * requirement must NOT gate Send: those names persist in tools/list
     * while the sidecar refuses their calls (listed ≠ callable). Pre-flip
     * sendMail is simply not listed → false → no Send button anywhere.
     */
    canSend(): boolean {
      const backend = getBackend();
      if (typeof backend.sendMail !== "function") return false;
      return useCapabilitiesStore().hasTool("sendMail");
    },
    title(state): string {
      switch (state.mode) {
        case "reply":
          return "Reply";
        case "replyAll":
          return "Reply all";
        case "forward":
          return "Forward";
        case "draft":
          return "Draft";
        default:
          return "New message";
      }
    },
  },

  actions: {
    /** Ask the backend once whether the draft tier is enabled server-side. */
    async probeCapability() {
      if (this.capability !== null) return;
      const backend = getBackend();
      if (typeof backend.hasComposeTools !== "function") {
        this.capability = typeof backend.saveDraft === "function";
        return;
      }
      try {
        this.capability = await backend.hasComposeTools();
      } catch {
        this.capability = false;
      }
      // WP 7.1: the Send gate rides the same lazy probe cycle.
      void useCapabilitiesStore().ensureProbed();
    },

    /** Ask lazily from the entry points; the probe result flips the chip. */
    ensureProbed() {
      if (this.capability === null) void this.probeCapability();
    },

    /* ---- opening ---- */

    openNew() {
      if (!this.entryVisible || this.open) return;
      const accounts = useAccountsStore();
      const first = accounts.visibleAccounts[0];
      this.resetFields();
      this.mode = "new";
      this.target = null;
      this.from =
        first?.identities.find((i) => i.isDefault)?.email ?? first?.email ?? "";
      this.open = true;
    },

    /** WP 2.18: compose-to — a new sheet with the recipient pre-filled.
     *  The sheet itself stays probe-gated as ever (Send renders only where
     *  the sendMail probe lists the tool). */
    openTo(recipient: Recipient) {
      if (!this.entryVisible || this.open) return;
      const accounts = useAccountsStore();
      const first = accounts.visibleAccounts[0];
      this.resetFields();
      this.mode = "new";
      this.target = null;
      this.from =
        first?.identities.find((i) => i.isDefault)?.email ?? first?.email ?? "";
      this.to = recipient.email ? [recipient] : [];
      this.open = true;
    },

    /** Reply (all=false) or reply-all (all=true) to the open record. */
    openReply(all: boolean) {
      const mail = useMailStore();
      const accounts = useAccountsStore();
      const detail = mail.selectedDetail;
      const summary = mail.selectedSummary;
      if (!detail || !summary || !this.entryVisible || this.open) return;
      if (this.isDraftsRow(summary.folderPath)) return;
      const self = accounts.selfAddresses;
      const recipientsOf = (raw: string): Recipient[] =>
        raw
          .split(/[,;]+/)
          .map((piece) => piece.trim())
          .filter(Boolean)
          .map((piece) => parseAddress(piece))
          .filter((r) => r.email && !self.has(r.email.toLowerCase()));
      const to: Recipient[] = recipientsOf(detail.author);
      const cc: Recipient[] = [];
      if (all) {
        const hasEmail = (list: Recipient[], email: string) =>
          list.some((r) => r.email.toLowerCase() === email.toLowerCase());
        for (const piece of recipientsOf(detail.recipients)) {
          if (!hasEmail(to, piece.email)) to.push(piece);
        }
        cc.push(
          ...recipientsOf(detail.ccList).filter(
            (r) => !hasEmail(to, r.email) && !hasEmail(cc, r.email),
          ),
        );
      }
      this.resetFields();
      this.mode = all ? "replyAll" : "reply";
      this.target = {
        id: detail.id,
        folderPath: summary.folderPath || detail.folderPath,
      };
      this.targetSubject = detail.subject;
      this.targetAuthor = detail.author;
      this.targetDate = detail.date;
      this.targetBodyHtml = detail.body;
      this.from = this.receivingIdentity(detail, summary.folderPath);
      this.to = to;
      this.cc = cc;
      this.subject = this.prefixedSubject(detail.subject, "Re");
      // The reply quote is composed CLIENT-side (same pipeline as the
      // forward): the add-on's replyToMessage mode:"draft" hangs on IMAP
      // exactly like its forwardMessage sibling — verified live on a
      // freshly restarted Thunderbird 2026-11-24, and the hang wedges the
      // whole compose service (even plain saveDraft) until TB restarts.
      // Reply drafts therefore store our quote and lose In-Reply-To/
      // References threading until the add-on fixes the compose tools.
      this.body = replyQuoteHtml(detail);
      this.open = true;
    },

    /** WP 2.6: reply to the NEWEST member of the open conversation —
     *  client-side (the addon's reply tools stay refused upstream). Picks
     *  the newest non-draft thread row, opens it (follow the openDraft
     *  await pattern: select() is async), then runs the openReply
     *  pipeline. all=true widens to reply-all. */
    async openReplyToThread(all: boolean) {
      const mail = useMailStore();
      if (!this.entryVisible || this.open) return;
      const newest = newestNonDraft(mail.threadSummaries);
      if (!newest) return;
      if (mail.selectedId !== newest.id) {
        await mail.select(newest.id, newest);
      }
      // The selection moved (or failed) — only reply when the newest row
      // is genuinely the open record now.
      if (mail.selectedId !== newest.id) return;
      this.openReply(all);
    },

    /** Forward: the quote is composed CLIENT-side into the editor (wysiwyg —
     *  the user edits exactly what stores). The addon's forwardMessage
     *  mode:"draft" hangs on IMAP in this environment (verified live: no
     *  draft ever lands, even after minutes — its window-less ForwardInline
     *  compose never completes its IMAP body stream; replyToMessage hangs
     *  the same way, see openReply), so the forward goes through the proven
     *  saveDraft path instead. Attachments are not copied — noted in the
     *  sheet. */
    openForward() {
      const mail = useMailStore();
      const detail = mail.selectedDetail;
      const summary = mail.selectedSummary;
      if (!detail || !summary || !this.entryVisible || this.open) return;
      if (this.isDraftsRow(summary.folderPath)) return;
      this.resetFields();
      this.mode = "forward";
      this.target = {
        id: detail.id,
        folderPath: summary.folderPath || detail.folderPath,
      };
      this.targetSubject = detail.subject;
      this.targetAuthor = detail.author;
      this.targetDate = detail.date;
      this.targetBodyHtml = detail.body;
      this.from = this.receivingIdentity(detail, summary.folderPath);
      this.subject = this.prefixedSubject(detail.subject, "Fwd");
      // The quoted original, built from the reader's sanitized body — what
      // the editor shows is what the draft stores.
      this.body = forwardQuoteHtml(detail);
      this.open = true;
      // WP 5.1: the original's attachments join the forward (read-only
      // bytes pulled through the seam; the sheet's note stays when none
      // could be copied).
      void this.loadAttachmentsFrom({
        id: detail.id,
        folderPath: summary.folderPath || detail.folderPath,
        attachments: detail.attachments,
      });
    },

    /** Open a Drafts-folder row back in the composer (draftId update path). */
    async openDraft(id: string) {
      const mail = useMailStore();
      if (!this.entryVisible || this.open) return;
      const summary =
        mail.messages.find((m) => m.id === id) ?? mail.selectedSummary;
      if (!summary) return;
      this.resetFields();
      this.mode = "draft";
      this.draftId = summary.id;
      this.draftFolderPath = summary.folderPath;
      this.subject = summary.subject;
      this.from = parseAddress(summary.author).email;
      this.to = this.parseRecipients(summary.recipients);
      this.cc = this.parseRecipients(summary.ccList);
      this.open = true;
      // The register's select() has usually cached the detail already —
      // otherwise fetch it for the body.
      let detail = mail.detailById.get(id) ?? null;
      if (!detail) {
        try {
          detail = await getBackend().getMessage(id, summary.folderPath);
        } catch (cause) {
          this.open = false;
          useToastStore().err(
            cause instanceof Error
              ? cause.message
              : "The draft could not be opened.",
          );
          return;
        }
      }
      if (!this.open || this.draftId !== id) return; // closed meanwhile
      this.targetBodyHtml = detail.body;
      // WP 5.3: the format is what the draft already has — a text draft
      // reopens in plain mode (the toggle stays disabled: draftId set).
      this.plainText = detail.bodyFormat === "text";
      this.body = detail.body; // sanitized by the editor on bind (strip scripts)
      this.subject = detail.subject || summary.subject;
      this.cc = this.cc.length ? this.cc : this.parseRecipients(detail.ccList);
      this.dirty = false;
      // WP 2.17: the baseline for the autosave conflict probe.
      this.serverSnapshot = { subject: this.subject, body: this.body };
      this.draftOpenedAt = Date.now();
      this.conflictBypass = false;
      // WP 5.1: the draft's stored attachments rejoin the editable list.
      if (detail.attachments.length > 0) {
        void this.loadAttachmentsFrom({
          id: detail.id,
          folderPath: summary.folderPath,
          attachments: detail.attachments,
        });
      }
    },

    /* ---- editing ---- */

    /** Called by the editor component on every content change. */
    setBody(html: string) {
      if (this.body === html) return;
      this.body = html;
      this.markDirty();
    },

    /* ---- WP 5.1: the attachment list ---- */

    /** The total attachment weight (the 20 MB refusal). */
    attachmentsTotal(): number {
      return this.attachments.reduce((sum, a) => {
        const approx = Math.floor((a.content.length * 3) / 4);
        return sum + approx;
      }, 0);
    },

    /** Add files from a file input: bytes → base64 (no data: prefix), a
     *  20 MB total cap refused with a toast, name collisions suffixed. */
    async addAttachments(files: FileList | File[]): Promise<boolean> {
      const toast = useToastStore();
      const list = Array.from(files);
      if (list.length === 0) return false;
      const proposed = [...this.attachments];
      for (const file of list) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let name = file.name || "attachment";
        let n = 2;
        while (proposed.some((a) => a.name === name)) {
          name = `${file.name} (${n++})`;
        }
        proposed.push({
          name,
          contentType: file.type || undefined,
          content: base64FromBytes(bytes),
        });
      }
      if (this.attachmentsTotalOf(proposed) > ATTACH_TOTAL_MAX) {
        toast.err(
          "Attachments are over the 20 MB total limit — drop a file or send smaller ones.",
        );
        return false;
      }
      this.attachments = proposed;
      this.markDirty();
      return true;
    },

    attachmentsTotalOf(list: DraftAttachment[]): number {
      return list.reduce(
        (sum, a) => sum + Math.floor((a.content.length * 3) / 4),
        0,
      );
    },

    removeAttachment(name: string) {
      this.attachments = this.attachments.filter((a) => a.name !== name);
      this.markDirty();
    },

    /** Pull an original's attachments into the list (forward-with-
     *  attachments): bytes via the read-for-export seam, then base64.
     *  Failures are honest — the composer note stays visible instead. */
    async loadAttachmentsFrom(detail: {
      id: string;
      folderPath: string;
      attachments: AttachmentInfo[];
    }) {
      const backend = getBackend();
      if (
        typeof backend.getAttachment !== "function" ||
        detail.attachments.length === 0
      )
        return;
      const session = this.sessionSeq;
      this.attachmentsLoading = true;
      try {
        const pulled: DraftAttachment[] = [];
        for (const attachment of detail.attachments) {
          if (this.sessionSeq !== session || !this.open) return;
          try {
            const { bytes } = await backend.getAttachment!(
              detail.id,
              detail.folderPath,
              attachment,
            );
            if (this.sessionSeq !== session || !this.open) return;
            pulled.push({
              name: attachment.name,
              contentType: attachment.contentType,
              content: base64FromBytes(bytes),
            });
          } catch {
            /* an unreadable original attachment is skipped — noted below */
          }
        }
        if (this.sessionSeq !== session || !this.open) return;
        if (pulled.length > 0) {
          if (this.attachmentsTotalOf(pulled) > ATTACH_TOTAL_MAX) {
            useToastStore().err(
              "The original's attachments are over the 20 MB total — they stay with the original.",
            );
            return;
          }
          this.attachments = pulled;
        }
      } finally {
        if (this.sessionSeq === session) this.attachmentsLoading = false;
      }
    },

    markDirty() {
      this.dirty = true;
      this.saveError = null;
      this.scheduleAutoSave();
    },
    scheduleAutoSave() {
      if (this.autoTimer) clearTimeout(this.autoTimer);
      this.autoTimer = setTimeout(() => {
        this.autoTimer = null;
        if (this.open && this.dirty && !this.saving)
          void this.save({ manual: false });
      }, AUTO_SAVE_MS);
    },
    /** Editor focus lost — flush now rather than in 20 s. */
    flushOnBlur() {
      if (this.open && this.dirty && !this.saving)
        void this.save({ manual: false });
    },

    /* ---- saving ---- */

    fields(): DraftFields {
      return {
        from: this.from || undefined,
        to: this.to,
        cc: this.cc,
        bcc: this.bcc,
        subject: this.subject,
        body: this.body,
        // WP 5.1: the composer list IS the draft's list — a non-empty list
        // rides every save (full-replace semantics via keepAttachments:
        // false in the wire builder); an empty list on the update path
        // keeps whatever Thunderbird holds.
        attachments: this.attachments.length > 0 ? this.attachments : undefined,
        // WP 5.3: HTML drafts declare themselves; plain-text drafts omit
        // isHtml entirely (the addon defaults to text).
        isHtml: this.plainText ? undefined : true,
      };
    },

    /** Save the draft. A second call while one is in flight (blur autosave
     *  racing the Save button, or Close racing a blur flush) queues behind
     *  the in-flight save and reports ITS result — never a synthetic
     *  failure. */
    async save(
      opts: { manual?: boolean; thenClose?: boolean } = {},
    ): Promise<boolean> {
      if (!this.open) return false;
      if (this.saving) {
        return this.inflightSave ? await this.inflightSave : false;
      }
      const run = this.performSave(opts);
      this.inflightSave = run;
      const result = await run.finally(() => {
        if (this.inflightSave === run) this.inflightSave = null;
      });
      return result;
    },

    async performSave(
      opts: { manual?: boolean; thenClose?: boolean } = {},
    ): Promise<boolean> {
      if (!this.open || this.saving) return false;
      const backend = getBackend();
      if (typeof backend.saveDraft !== "function") return false;
      const toast = useToastStore();
      const manual = opts.manual ?? true;
      // WP 2.17: the AUTOSAVE of an existing draft probes the server first —
      // accepted ≠ durable, and Thunderbird may hold a newer version of the
      // same draft. Manual saves skip the probe (explicit intent); so do a
      // sheet opened <5 s ago, a failing seam, and the post-conflict
      // overwrite (one bypass). The probe runs strictly BEFORE the write,
      // behind the save() inflight serialization.
      if (
        !manual &&
        this.mode === "draft" &&
        this.draftId &&
        this.draftFolderPath &&
        !this.saveError &&
        !this.conflictBypass &&
        this.serverSnapshot &&
        Date.now() - this.draftOpenedAt >= 5_000
      ) {
        try {
          const server = await backend.getMessage(
            this.draftId,
            this.draftFolderPath,
          );
          const drifted =
            server.subject !== this.serverSnapshot.subject ||
            server.body !== this.serverSnapshot.body;
          if (drifted) {
            this.confirm = "conflict";
            return false; // the write is blocked until the user answers
          }
        } catch {
          /* the probe failed — we don't know; the write proceeds */
        }
      }
      if (this.autoTimer) {
        clearTimeout(this.autoTimer);
        this.autoTimer = null;
      }
      this.saving = true;
      this.saveError = null;
      try {
        const fields = this.fields();
        let result;
        if (this.draftId) {
          // Draft edit: replace only the typed text, keep the stored quote.
          result = await backend.saveDraft!(fields, this.draftId, true);
        } else {
          // First save — new, reply, reply-all, forward: full body via the
          // proven saveDraft path (the editor holds everything: reply and
          // forward quotes are composed client-side; see openReply for why
          // the addon's reply/forward compose tools must not be called).
          result = await backend.saveDraft!(fields, undefined, false);
        }
        if (result.messageId) this.draftId = result.messageId;
        if (result.folderPath) this.draftFolderPath = result.folderPath;
        if (result.warning) toast.err(`Note: ${result.warning}`);
        this.dirty = false;
        this.savedAt = Date.now();
        // WP 2.17: what we just wrote IS the server's next state (the addon
        // accepted these fields) — the baseline moves with every save.
        this.serverSnapshot = { subject: this.subject, body: this.body };
        if (manual) toast.ok(this.draftId ? "Draft saved" : "Draft saved");
        if (opts.thenClose) this.close();
        return true;
      } catch (cause) {
        this.saveError =
          cause instanceof Error
            ? cause.message
            : "The draft could not be saved.";
        if (manual) toast.err(this.saveError);
        return false;
      } finally {
        this.saving = false;
      }
    },

    /** WP 2.17: the conflict answer "Overwrite with your version" — run the
     *  pending save with a one-shot probe bypass. */
    async overwriteConflict(): Promise<boolean> {
      this.confirm = null;
      this.conflictBypass = true;
      try {
        return await this.save({ manual: false });
      } finally {
        this.conflictBypass = false;
      }
    },

    /** WP 2.17: the conflict answer "Keep the Thunderbird version" — reload
     *  the server copy into the fields, drop dirty, close the sheet. */
    async keepServerDraft() {
      this.confirm = null;
      const id = this.draftId;
      const folderPath = this.draftFolderPath;
      if (id && folderPath) {
        try {
          const server = await getBackend().getMessage(id, folderPath);
          if (!this.open) return; // closed meanwhile
          this.plainText = server.bodyFormat === "text";
          this.body = server.body;
          this.subject = server.subject;
          this.serverSnapshot = { subject: server.subject, body: server.body };
          this.dirty = false;
        } catch (cause) {
          useToastStore().err(
            cause instanceof Error
              ? cause.message
              : "The Thunderbird version could not be reloaded — yours stays open.",
          );
          return;
        }
      }
      this.close();
    },

    /**
     * WP 7.1: the send pipeline — save → send → file the redundant draft
     * to Trash. The Sent copy becomes the durable one; success is the
     * addon's "accepted" (never durable — the Sent-folder read-back is an
     * L3 matter, so the footer labels it "Sent · HH:MM", honestly bounded).
     * Probe-gated: only reachable when canSend passed.
     */
    async send(): Promise<boolean> {
      const backend = getBackend();
      if (!this.open || typeof backend.sendMail !== "function" || !this.canSend)
        return false;
      // The editor's blur flush may fire as the Send button takes focus —
      // let that save land (its result IS the draft we want to send), then
      // proceed on the settled state.
      if (this.saving && this.inflightSave) {
        await this.inflightSave.catch(() => null);
      }
      if (!this.open) return false;
      if (this.saving) return false;
      const toast = useToastStore();
      const mail = useMailStore();
      const accounts = useAccountsStore();
      this.sendState = "sending";
      this.sendError = null;
      try {
        // 1. persist the draft (the send rides the saved body).
        const saved = await this.save({ manual: false });
        if (!saved) {
          if (this.confirm === "conflict") {
            this.sendState = null;
            return false;
          }
          this.sendState = "failed";
          this.sendError = "The draft could not be saved — nothing was sent.";
          toast.err(this.sendError);
          return false;
        }
        // 2. send.
        const result = await backend.sendMail({
          from: this.from || undefined,
          to: this.to,
          cc: this.cc,
          bcc: this.bcc,
          subject: this.subject,
          body: this.body,
          isHtml: !this.plainText,
          attachments:
            this.attachments.length > 0 ? this.attachments : undefined,
        });
        if (!result.success) {
          this.sendState = "failed";
          this.sendError = result.error ?? "The send failed.";
          toast.err(this.sendError);
          return false;
        }
        if (result.warning) toast.err(`Note: ${result.warning}`);
        this.sendState = "sent";
        this.sentAt = Date.now();
        toast.ok(
          `Sent · ${new Date(this.sentAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`,
        );
        // 3. file the redundant draft to Trash (the Sent copy is durable).
        // BEST-EFFORT and outside the send's try-block on purpose: the mail
        // IS sent — a filing failure must never flip sendState to "failed"
        // (the old shared try-block could un-send a sent mail). The honest
        // note names what actually failed.
        const draftId = this.draftId;
        const draftFolderPath = this.draftFolderPath;
        if (draftId && draftFolderPath) {
          const trash = accounts.trashOfFolderPath(draftFolderPath);
          if (trash) {
            try {
              await mail.moveTo(
                [{ id: draftId, folderPath: draftFolderPath }],
                trash,
                { undoable: false },
              );
            } catch {
              toast.err(
                "Sent — filing the draft copy failed. The draft stays in Drafts.",
              );
            }
          }
        }
        this.close();
        return true;
      } catch (cause) {
        this.sendState = "failed";
        this.sendError =
          cause instanceof Error ? cause.message : "The send failed.";
        toast.err(this.sendError);
        return false;
      }
    },

    /** Close (keeps the draft): let an in-flight autosave land first, then
     *  save if dirty. The confirm dialog only asks for REAL reasons — a
     *  failed save, or edits the draft does not hold (uncommitted recipient
     *  text). A save that merely raced this close never claims failure. */ async attemptClose() {
      if (this.confirm) return;
      if (this.saving && this.inflightSave) {
        try {
          await this.inflightSave;
        } catch {
          /* the retry below reports honestly */
        }
      }
      if (!this.open) return; // the save path already closed (thenClose)
      if (this.dirty) {
        const saved = await this.save({ manual: false });
        if (!saved) {
          this.confirm = "close"; // honest: the draft is NOT in the mailbox
          this.closeReason = "saveFailed";
          return;
        }
      }
      if (this.pendingRecipients.length > 0) {
        // Typed recipient text that never became a chip cannot be saved —
        // closing would drop it silently, so ask first.
        this.confirm = "close";
        this.closeReason = "edits";
        return;
      }
      this.close();
    },

    /** RecipientField reports its uncommitted draft text (blur commits valid
     *  addresses; leftovers like "marei" stay pending until resolved). */
    setRecipientPending(key: string, pending: boolean) {
      const has = this.pendingRecipients.includes(key);
      if (pending && !has) this.pendingRecipients.push(key);
      if (!pending && has)
        this.pendingRecipients = this.pendingRecipients.filter(
          (k) => k !== key,
        );
    },

    /** Discard: existing draft → move to Trash via the W1 move path. */
    async discard() {
      const mail = useMailStore();
      const accounts = useAccountsStore();
      const toast = useToastStore();
      this.confirm = null;
      const id = this.draftId;
      const folderPath = this.draftFolderPath;
      this.close();
      if (id && folderPath) {
        const trash = accounts.trashOfFolderPath(folderPath);
        if (trash) {
          // WP 4.4: the composer's discard is FINAL — no undo slip.
          await mail.moveTo([{ id, folderPath }], trash, { undoable: false });
          return;
        }
        toast.err(
          "The Trash folder of this account is unknown — discard it in Thunderbird.",
        );
      }
    },

    close() {
      if (this.autoTimer) {
        clearTimeout(this.autoTimer);
        this.autoTimer = null;
      }
      this.open = false;
      this.confirm = null;
      this.closeReason = null;
      this.resetFields();
    },

    confirmDiscard() {
      this.confirm = "discard";
    },
    cancelConfirm() {
      this.confirm = null;
    },

    /* ---- helpers ---- */

    toggleMinimized() {
      this.minimized = !this.minimized;
      if (this.minimized) this.expanded = false;
    },

    toggleExpanded() {
      this.expanded = !this.expanded;
      if (this.expanded) this.minimized = false;
    },

    /** Client-side Undo Send grace window: saves the draft, snapshots the
     *  message, closes the sheet, and waits `undoSendSeconds` before sending
     *  from the snapshot (independent of `open` and `resetFields`). Clicking
     *  Undo before the deadline cancels and restores the draft; once the timer
     *  fires, the Undo slip is dismissed immediately and cannot fire late. */
    async sendWithUndo(): Promise<boolean> {
      const graceSeconds = useSettingsStore().undoSendSeconds;
      if (!graceSeconds || graceSeconds <= 0) return this.send();
      const backend = getBackend();
      if (
        !this.open ||
        !this.canSend ||
        typeof backend.sendMail !== "function" ||
        this.sendState === "sending" ||
        this.saving
      ) {
        return false;
      }
      const toast = useToastStore();
      if (this.pendingRecipients.length > 0) {
        toast.err("Finish or clear the typed recipient before sending.");
        return false;
      }
      if (this.to.length === 0) {
        toast.err("Add at least one recipient before sending.");
        return false;
      }
      // Persist draft immediately so the message is safe during the grace window.
      const saved = await this.save({ manual: false });
      if (!saved) {
        if (this.confirm === "conflict") return false;
        this.sendState = "failed";
        this.sendError = "The draft could not be saved — nothing was sent.";
        toast.err(this.sendError);
        return false;
      }
      const snap = {
        mode: this.mode,
        draftId: this.draftId,
        draftFolderPath: this.draftFolderPath,
        target: this.target ? { ...this.target } : null,
        targetSubject: this.targetSubject,
        targetAuthor: this.targetAuthor,
        targetDate: this.targetDate,
        targetBodyHtml: this.targetBodyHtml,
        from: this.from,
        to: this.to.map((r) => ({ ...r })),
        cc: this.cc.map((r) => ({ ...r })),
        bcc: this.bcc.map((r) => ({ ...r })),
        subject: this.subject,
        body: this.body,
        plainText: this.plainText,
        attachments: this.attachments.map((a) => ({ ...a })),
      };
      const restoreSnap = (errMsg?: string) => {
        this.resetFields();
        this.mode = snap.mode;
        this.draftId = snap.draftId;
        this.draftFolderPath = snap.draftFolderPath;
        this.target = snap.target;
        this.targetSubject = snap.targetSubject;
        this.targetAuthor = snap.targetAuthor;
        this.targetDate = snap.targetDate;
        this.targetBodyHtml = snap.targetBodyHtml;
        this.from = snap.from;
        this.to = snap.to;
        this.cc = snap.cc;
        this.bcc = snap.bcc;
        this.subject = snap.subject;
        this.body = snap.body;
        this.plainText = snap.plainText;
        this.attachments = snap.attachments;
        if (errMsg) {
          this.sendState = "failed";
          this.sendError = errMsg;
        }
        this.open = true;
        this.minimized = false;
      };

      this.open = false;
      this.minimized = false;
      this.expanded = false;

      let state: "pending" | "cancelled" | "sending" | "done" = "pending";
      let toastId = -1;
      const timer = setTimeout(async () => {
        if (state !== "pending") return;
        state = "sending";
        if (toastId >= 0) toast.dismiss(toastId);
        const mail = useMailStore();
        const accounts = useAccountsStore();
        try {
          const result = await backend.sendMail!({
            from: snap.from || undefined,
            to: snap.to,
            cc: snap.cc,
            bcc: snap.bcc,
            subject: snap.subject,
            body: snap.body,
            isHtml: !snap.plainText,
            attachments:
              snap.attachments.length > 0 ? snap.attachments : undefined,
          });
          if (!result.success) {
            const msg = result.error ?? "The send failed.";
            toast.err(msg);
            if (!this.open) restoreSnap(msg);
            return;
          }
          state = "done";
          if (result.warning) toast.err(`Note: ${result.warning}`);
          const sentAt = Date.now();
          toast.ok(
            `Sent · ${new Date(sentAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`,
          );
          if (snap.draftId && snap.draftFolderPath) {
            const trash = accounts.trashOfFolderPath(snap.draftFolderPath);
            if (trash) {
              try {
                await mail.moveTo(
                  [{ id: snap.draftId, folderPath: snap.draftFolderPath }],
                  trash,
                );
              } catch {
                toast.err(
                  "Sent, but the draft copy could not be moved to Trash — remove it from Drafts.",
                );
              }
            }
          }
          void mail.refresh();
          void accounts.refreshUnread();
        } catch (cause) {
          const msg =
            cause instanceof Error ? cause.message : "The send failed.";
          toast.err(msg);
          if (!this.open) restoreSnap(msg);
        }
      }, graceSeconds * 1000);

      toastId = toast.okWithAction(`Sending in ${graceSeconds}s…`, {
        label: "Undo",
        run: () => {
          if (state !== "pending") return;
          state = "cancelled";
          clearTimeout(timer);
          restoreSnap();
          toast.ok("Send cancelled — draft restored");
        },
      });
      return true;
    },

    resetFields() {
      this.minimized = false;
      this.expanded = false;
      this.sessionSeq += 1;
      this.draftId = null;
      this.draftFolderPath = null;
      this.target = null;
      this.targetSubject = "";
      this.targetAuthor = "";
      this.targetDate = "";
      this.targetBodyHtml = "";
      this.from = "";
      this.to = [];
      this.cc = [];
      this.bcc = [];
      this.subject = "";
      this.body = "";
      this.attachments = [];
      this.attachmentsLoading = false;
      this.plainText = false;
      this.dirty = false;
      this.saving = false;
      this.savedAt = 0;
      this.saveError = null;
      this.sendState = null;
      this.sentAt = 0;
      this.sendError = null;
      this.pendingRecipients = [];
      this.closeReason = null;
      this.serverSnapshot = null;
      this.draftOpenedAt = 0;
      this.conflictBypass = false;
    },

    isDraftsRow(folderPath: string): boolean {
      return useAccountsStore().folderByPath(folderPath)?.kind === "drafts";
    },

    /** The identity of the account the message was addressed to — the From
     *  a reply should carry (Thunderbird applies the same rule server-side). */
    receivingIdentity(
      detail: { recipients: string; author: string },
      folderPath: string,
    ): string {
      const accounts = useAccountsStore();
      const accountId = accounts.accountOfFolder(folderPath);
      const account = accounts.accounts.find((a) => a.id === accountId);
      const email =
        account?.identities.find((i) => i.isDefault)?.email ?? account?.email;
      if (email) return email;
      // Cross-folder fallback: scan the recipients for a known self address.
      for (const piece of detail.recipients.split(/[,;]+/)) {
        const parsed = parseAddress(piece.trim());
        const hit = [...accounts.selfAddresses].find(
          (self) => self === parsed.email.toLowerCase(),
        );
        if (hit) return hit;
      }
      return accounts.visibleAccounts[0]?.email ?? "";
    },

    /** Re:/Fwd: without stacking (Re: Re:). */
    prefixedSubject(subject: string, prefix: string): string {
      const trimmed = subject.trim();
      if (prefix === "Re" && /^re:/i.test(trimmed)) return trimmed;
      if (prefix === "Fwd" && /^(fwd|fw):/i.test(trimmed)) return trimmed;
      return `${prefix}: ${trimmed}`;
    },

    parseRecipients(raw: string): Recipient[] {
      return raw
        .split(/[,;]+/)
        .map((piece) => piece.trim())
        .filter(Boolean)
        .map((piece) => parseAddress(piece))
        .filter((r) => r.email);
    },
  },
});
