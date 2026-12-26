<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { marked } from "marked";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import InitialAvatar from "./ui/InitialAvatar.vue";
import IconGlyph from "./IconGlyph.vue";
import MoveMenu from "./MoveMenu.vue";
import TagPicker from "./TagPicker.vue";
import ThreadSection from "./ThreadSection.vue";
import { byteSize, clockTime, dayMonthFormat, fullDate, groupCount, parseAddress, selfRecipientKind } from "../composables/format";
import { vDismiss } from "../composables/dismiss";
import type { AttachmentInfo, MessageRef } from "../api";
import { getBackend } from "../api";
import { parseIcsSummary, type IcsSummary } from "../api/ics";
import { countRemoteImages, isTrackingPixel } from "../api/mime";
import { sanitizeMailHtml } from "../api/sanitize";
import { buildZip } from "../api/zip";
import { useDelayedFlag } from "../composables/pending";
import { isSenderWhitelisted, senderDomainOf } from "../composables/senderDomain";
import { useAccountsStore } from "../stores/accounts";
import { useComposeStore } from "../stores/compose";
import { useMailStore } from "../stores/mail";
import { useNotesStore } from "../stores/notes";
import { useSettingsStore } from "../stores/settings";
import { useToastStore } from "../stores/toast";

const mail = useMailStore();
const accounts = useAccountsStore();
const settings = useSettingsStore();
const toast = useToastStore();
const compose = useComposeStore();
const notes = useNotesStore();

/* The record-skeleton is earned, not flashed: a cached or fast record
 * never shows it (the 300 ms rule — composables/pending.ts). The
 * nothing-selected branch still hides INSTANTLY on selection, so a slow
 * open shows a quiet sheet, never the empty state blinking back. */
const detailPending = useDelayedFlag(() => mail.detailLoading);

// Sanitized rendering: the HTML gate lives in api/sanitize.ts (item 8:
// inline style attributes pass with their content sanitized; scripts,
// handlers, forms and <style> tags stay dead). Remote images are
// consent-gated (Stage 2) with the per-sender-domain whitelist (owner
// decision, item 7): blocked by default, per-message "Load images"
// opt-in, "always allow from <domain>", "always" / "never ask" in
// Settings → Privacy. Tracking-pixel-sized images (≤2px) stay stripped
// even when allowed — no read-receipts over Access. Inline cid: images
// (WP 2.1) are PARTS of the message, not remote fetches: they render
// outside the consent gate and are excluded from the blocked-image count.

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/* ---- Stage 2: the remote-image consent gate ---- */

/** silent = keep stripping without a placeholder ("never ask"); blocked =
 *  strip + placeholder + per-message buttons; allowed = render (minus
 *  pixels). Owner decision (item 7): a per-sender-domain whitelist joins
 *  the per-message consent — a whitelisted sender's domain loads without
 *  asking, exact match only. */
const remoteImages = computed<"silent" | "blocked" | "allowed">(() => {
  const detail = mail.selectedDetail;
  if (!detail || settings.neverAskRemoteImages) return "silent";
  if (
    settings.alwaysLoadRemoteImages ||
    isSenderWhitelisted(settings.remoteImageDomains, detail.author) ||
    mail.remoteImagesAllowedFor(detail.id)
  ) {
    return "allowed";
  }
  return "blocked";
});

/** The sender's domain for the "Always allow from …" offer (null when the
 *  From line parses to nothing usable — the offer then stays honest and
 *  simply doesn't render; the images load anyway once whitelisted, since
 *  the gate checks the whitelist before the card ever shows). */
const senderDomain = computed<string | null>(() => {
  const detail = mail.selectedDetail;
  return detail ? senderDomainOf(detail.author) : null;
});

/** Remote, non-pixel images in the raw body — the number the card reports. */
const blockedImageCount = computed<number>(() => {
  const detail = mail.selectedDetail;
  if (!detail || remoteImages.value !== "blocked") return 0;
  return countRemoteImages(rawBodyHtml(detail));
});

function allowImages() {
  const detail = mail.selectedDetail;
  if (detail) mail.allowRemoteImages(detail.id);
}

/** Owner decision (item 7): remember this sender's domain — its images
 *  load without asking from now on (exact domain match only). */
function allowSenderDomain() {
  const domain = senderDomain.value;
  if (domain) settings.allowSenderDomain(domain);
}

/** Markdown/plain → HTML, before sanitization (for image counting). */
function rawBodyHtml(detail: { body: string; bodyFormat: "markdown" | "text" | "html" }): string {
  if (detail.bodyFormat === "html") {
    // Raw HTML from the sidecar (bodyIsHtml) — the sanitizer is the gate.
    return detail.body;
  }
  if (detail.bodyFormat === "markdown") {
    return marked.parse(detail.body, { async: false, gfm: true, breaks: true }) as string;
  }
  return `<p>${escapeHtml(detail.body).replaceAll("\n", "<br />")}</p>`;
}

/** Remove tracking-pixel images (≤2px) from sanitized HTML. */
function stripTrackingPixels(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const img of [...doc.querySelectorAll("img")]) {
      if (isTrackingPixel(img)) img.remove();
    }
    return doc.body.innerHTML;
  } catch {
    return html;
  }
}

/* ---- WP 2.1: inline cid: images, spliced client-side ---- */

/** The seam carries the inline-image tier? */
const canInlineImages = computed(() => typeof getBackend().getMessageInlineImages === "function");

/** cid → blob-object URL for the open record (revoked on selection change). */
const cidImages = ref<Record<string, string>>({});

/** True while the inline parts fetch: the splicer marks those images
 *  "arriving" instead of "missing" — a slow part fetch reads as pending,
 *  never as unrecoverable (the pending vocabulary at the part level). */
const cidLoading = ref(false);

function revokeCidImages() {
  for (const url of Object.values(cidImages.value)) URL.revokeObjectURL(url);
  cidImages.value = {};
}

watch(
  () => [mail.selectedId, mail.selectedDetail?.body] as const,
  async ([id]) => {
    const detail = mail.selectedDetail;
    revokeCidImages();
    if (!detail || !canInlineImages.value || mail.selectedId !== id) return;
    if (!/src=["']cid:/i.test(rawBodyHtml(detail))) return;
    const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
    cidLoading.value = true;
    try {
      const images = await getBackend().getMessageInlineImages!(detail.id, folderPath);
      if (mail.selectedId !== detail.id) return; // the reader moved on
      const map: Record<string, string> = {};
      for (const [cid, bytes] of Object.entries(images)) {
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        map[cid] = URL.createObjectURL(new Blob([buffer]));
      }
      cidImages.value = map;
    } catch {
      /* no splice — the body renders its alt texts; honest */
    } finally {
      if (mail.selectedId === detail.id) cidLoading.value = false;
    }
  },
  { immediate: true },
);

/** Blocked mode: every non-cid image goes (the consent gate); cid: hrefs
 *  never survive as links. Allowed mode: tracking pixels go instead. */
function consentPass(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const img of [...doc.querySelectorAll("img")]) {
      const src = (img.getAttribute("src") ?? "").trim();
      if (!/^cid:/i.test(src)) img.remove();
    }
    for (const a of [...doc.querySelectorAll("a[href]")]) {
      if (/^cid:/i.test((a.getAttribute("href") ?? "").trim())) a.removeAttribute("href");
    }
    return doc.body.innerHTML;
  } catch {
    return html;
  }
}

/** Post-sanitize splice: img[src^="cid:"] → blob URLs. A missing part gets
 *  a data marker — the sheet renders a broken indicator for it. */
function spliceCidImages(html: string): string {
  if (!Object.keys(cidImages.value).length && !html.includes("cid:")) return html;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let touched = false;
    for (const img of [...doc.querySelectorAll("img")]) {
      const src = (img.getAttribute("src") ?? "").trim();
      if (!/^cid:/i.test(src)) continue;
      touched = true;
      const cid = src.slice(4).replace(/^<|>$/g, "");
      const url = cidImages.value[cid];
      if (url) {
        img.setAttribute("src", url);
        // Marked: an inline part is message content, not a remote pixel —
        // the loaded-pixel stripper must never eat it.
        img.setAttribute("data-cid-spliced", cid);
        img.removeAttribute("data-cid-loading");
        img.removeAttribute("data-cid-missing");
        // Any width/height attributes the sender carried stay on the tag:
        // the browser reserves that aspect ratio while the blob decodes,
        // so the text after the image does not jump when it lands. For
        // dimension-less parts the scoped loading placeholder (below)
        // held the reserved box until this swap.
      } else if (cidLoading.value) {
        // The part's fetch is still in flight — "arriving", not "missing".
        // The body text renders around a reserved placeholder (the
        // data-cid-loading box in the scoped styles) right away: removing
        // src (alt text stays) keeps the cached text visible immediately
        // instead of holding the whole sheet for the part fetch.
        img.removeAttribute("src");
        img.setAttribute("data-cid-loading", cid);
        img.removeAttribute("data-cid-missing");
      } else {
        img.removeAttribute("src");
        img.removeAttribute("data-cid-loading");
        img.setAttribute("data-cid-missing", cid);
      }
    }
    return touched ? doc.body.innerHTML : html;
  } catch {
    return html;
  }
}

const bodyHtml = computed(() => {
  const detail = mail.selectedDetail;
  if (!detail) return "";
  const raw = rawBodyHtml(detail);
  const sanitized = sanitizeMailHtml(raw);
  let html = remoteImages.value === "allowed" ? stripTrackingPixels(sanitized) : consentPass(sanitized);
  html = spliceCidImages(html);
  return html;
});

/** True when the open message body is sender-authored HTML (rendered on a
 *  light paper surface with responsive viewport-fit scaling). Plain-text and
 *  markdown messages keep adapting natively to the active theme. */
const isHtmlBody = computed(() => mail.selectedDetail?.bodyFormat === "html");

/** Item 8: table-heavy mail bodies escape the 68ch prose measure — the
 *  register's reading width stays for text mails (DESIGN.md). */
const bodyHasTables = computed(() => /<table[\s>]/i.test(bodyHtml.value));

/** Agate note for inline parts the raw source didn't carry. */
const cidMissingVisible = computed(() => /<img [^>]*data-cid-missing/i.test(bodyHtml.value));

/* ---- Responsive viewport-fit scaling for fixed-width HTML emails ----
 * Marketing/HTML newsletters frequently hardcode `width="600"` or multi-column
 * tables that overflow a 390px phone screen. Measuring the natural scrollWidth
 * against the container's available width lets us scale wide HTML layouts down
 * cleanly (down to MIN_HTML_FIT_SCALE, with horizontal scroll fallback beyond
 * that) while keeping the exact scaled height so there is zero clipping and
 * zero empty scroll tail. ResizeObserver watches ONLY the outer container width
 * so an infinite feedback loop is impossible. */
const MIN_HTML_FIT_SCALE = 0.5;
const bodyContainerRef = ref<HTMLElement | null>(null);
const proseRef = ref<HTMLElement | null>(null);
const htmlScale = ref(1);
const htmlNaturalWidth = ref(0);
const htmlScaledHeight = ref(0);
let fitRaf: number | null = null;
let containerResizeObserver: ResizeObserver | null = null;

function resetHtmlFit() {
  htmlScale.value = 1;
  htmlNaturalWidth.value = 0;
  htmlScaledHeight.value = 0;
}

function measureHtmlFit() {
  if (!isHtmlBody.value) {
    resetHtmlFit();
    return;
  }
  const container = bodyContainerRef.value;
  const prose = proseRef.value;
  if (!container || !prose) return;
  const styles = window.getComputedStyle(container);
  const padX =
    (parseFloat(styles.paddingLeft) || 0) +
    (parseFloat(styles.paddingRight) || 0);
  const availW = Math.floor(container.clientWidth - padX);
  if (availW <= 0) {
    resetHtmlFit();
    return;
  }
  // Measure unscaled natural width in the same synchronous turn (before paint).
  const prevWidth = prose.style.width;
  const prevTransform = prose.style.transform;
  const prevOrigin = prose.style.transformOrigin;
  prose.style.width = "";
  prose.style.transform = "";
  prose.style.transformOrigin = "";
  const naturalW = Math.ceil(prose.scrollWidth);
  if (naturalW > availW + 2) {
    const scale = Math.max(MIN_HTML_FIT_SCALE, availW / naturalW);
    prose.style.width = `${naturalW}px`;
    const naturalH = Math.ceil(prose.scrollHeight);
    prose.style.width = prevWidth;
    prose.style.transform = prevTransform;
    prose.style.transformOrigin = prevOrigin;
    htmlScale.value = scale;
    htmlNaturalWidth.value = naturalW;
    htmlScaledHeight.value = Math.ceil(naturalH * scale);
  } else {
    prose.style.width = prevWidth;
    prose.style.transform = prevTransform;
    prose.style.transformOrigin = prevOrigin;
    resetHtmlFit();
  }
}

function scheduleMeasureHtmlFit() {
  if (fitRaf !== null) cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(() => {
    fitRaf = null;
    measureHtmlFit();
  });
}

const htmlSizerStyle = computed(() => {
  if (htmlScale.value >= 1 || htmlNaturalWidth.value <= 0 || htmlScaledHeight.value <= 0) {
    return undefined;
  }
  return {
    width: `${Math.ceil(htmlNaturalWidth.value * htmlScale.value)}px`,
    height: `${htmlScaledHeight.value}px`,
    overflow: "hidden",
  };
});

const htmlTransformStyle = computed(() => {
  if (htmlScale.value >= 1 || htmlNaturalWidth.value <= 0) return undefined;
  return {
    width: `${htmlNaturalWidth.value}px`,
    transform: `scale(${htmlScale.value})`,
    transformOrigin: "top left",
  };
});

function onProseMediaSettled(event: Event) {
  if (!isHtmlBody.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.tagName === "IMG") scheduleMeasureHtmlFit();
}

watch(
  bodyContainerRef,
  (el) => {
    containerResizeObserver?.disconnect();
    containerResizeObserver = null;
    if (el && typeof ResizeObserver !== "undefined") {
      containerResizeObserver = new ResizeObserver(() => {
        scheduleMeasureHtmlFit();
      });
      containerResizeObserver.observe(el);
    }
    if (el) scheduleMeasureHtmlFit();
  },
  { flush: "post" },
);

onMounted(() => {
  if (typeof document !== "undefined" && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (isHtmlBody.value) scheduleMeasureHtmlFit();
    });
  }
});

/* Pixels that only reveal their size on load (no width/height attributes)
 * are removed after the render pass — the sheet never keeps them visible. */
const sheetRef = ref<HTMLElement | null>(null);

function stripLoadedPixels() {
  const article = sheetRef.value;
  if (!article) return;
  for (const img of [...article.querySelectorAll("img")]) {
    // cid: parts are message content, not remote pixels — never stripped.
    if (img.hasAttribute("data-cid-missing") || img.hasAttribute("data-cid-spliced")) continue;
    const check = () => {
      if (img.isConnected && img.naturalWidth > 0 && img.naturalWidth <= 2 && img.naturalHeight > 0 && img.naturalHeight <= 2) {
        img.remove();
      }
    };
    if (img.complete) check();
    else img.addEventListener("load", check, { once: true });
  }
}

watch(bodyHtml, () => {
  void nextTick(() => {
    stripLoadedPixels();
    scheduleMeasureHtmlFit();
  });
});

const sender = computed(() => parseAddress(mail.selectedDetail?.author ?? ""));
const recipients = computed(() => parseAddress(mail.selectedDetail?.recipients ?? "").name);

/** WP 2.9 (amended by review #21): only the "Cc me" case is badge-worthy —
 *  "To me" was on eight of ten rows and carried nothing. */
const selfCc = computed(() => {
  const detail = mail.selectedDetail;
  if (!detail) return false;
  return selfRecipientKind(detail.recipients, detail.ccList, accounts.selfAddresses) === "cc";
});

/** The account the open record is filed under (null when unresolvable). */
const readerAccount = computed(() => {
  const folderPath = mail.selectedDetail?.folderPath;
  if (!folderPath) return null;
  for (const folders of Object.values(accounts.foldersByAccount)) {
    const hit = folders.find((f) => folderPath.startsWith(f.path));
    if (hit) {
      const account = accounts.accounts.find((a) => a.id === hit.accountId);
      if (account) return account;
    }
  }
  return null;
});

/** The chip tint — the account's pinned hue when set, the auto index else. */
const accountColor = computed(() => {
  if (readerAccount.value) return settings.accountHue(readerAccount.value);
  return 5;
});

type Verdict = "pass" | "fail" | "other";

function verdict(result?: string): Verdict {
  if (!result) return "other";
  const r = result.toLowerCase();
  if (r === "pass") return "pass";
  if (r === "fail" || r === "hardfail") return "fail";
  return "other";
}

function dkimVerdict(): { verdict: Verdict; domains: string } {
  const dkim = mail.selectedDetail?.authentication?.dkim ?? [];
  if (dkim.length === 0) return { verdict: "other", domains: "no DKIM signature" };
  const domains = dkim.map((d) => d.domain ?? "?").join(", ");
  if (dkim.some((d) => verdict(d.result) === "fail")) return { verdict: "fail", domains };
  if (dkim.some((d) => verdict(d.result) === "pass")) return { verdict: "pass", domains };
  return { verdict: "other", domains };
}

const seals = computed(() => {
  const auth = mail.selectedDetail?.authentication;
  if (!auth) return [];
  const dkim = dkimVerdict();
  return [
    { label: "SPF", verdict: verdict(auth.spf?.result), detail: auth.spf?.domain ?? "no record" },
    { label: "DKIM", verdict: dkim.verdict, detail: dkim.domains },
    { label: "DMARC", verdict: verdict(auth.dmarc?.result), detail: auth.dmarc?.domain ?? "no record" },
  ];
});

/** Review #14 (amended part 3): passing verdicts are quiet metadata
 *  inside Details; only a failure is named outside it. */
const allSealsPass = computed(() => seals.value.every((seal) => seal.verdict === "pass"));

/** 2026-12-10 part 3: a FAILED check stays visible outside Details;
 *  passing/other verdicts live only inside the disclosure. */
const authFailedSeals = computed(() => seals.value.filter((s) => s.verdict === "fail"));
const authFailed = computed(() => authFailedSeals.value.length > 0);
const authFailedLine = computed(() =>
  authFailedSeals.value.map((s) => `${s.label} failed`).join(" · "),
);

/** The Details disclosure (auth + raw headers) — closed per message. */
const detailsOpen = ref(false);
watch(
  () => mail.selectedId,
  () => {
    detailsOpen.value = false;
  },
);

/** Phone-width stamp: "11 Dec, 08:55" beside the sender (the full date
 *  would crowd the name+address off a 390px line). */
const shortDate = computed(() => {
  const iso = mail.selectedDetail?.date ?? "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return fullDate(iso);
  return `${dayMonthFormat.format(date)}, ${clockTime(iso)}`;
});

/** The muted recipients line: "to …, cc …" (Cc me rides its own badge). */
const recipientsLine = computed(() => {
  const detail = mail.selectedDetail;
  if (!detail) return "";
  const to = recipients.value || detail.recipients;
  const parts = [to ? `to ${to}` : ""];
  if (detail.ccList) parts.push(`cc ${detail.ccList}`);
  return parts.filter(Boolean).join(", ");
});

const position = computed(() => {
  // P4 item 15: the compact "2 / 33" form on every breakpoint.
  if (mail.selectedIndex < 0) return "";
  return `${mail.selectedIndex + 1} / ${groupCount(mail.messages.length)}`;
});

function retryDetail() {
  mail.retryFailedSelect();
}

onBeforeUnmount(() => {
  if (fitRaf !== null) cancelAnimationFrame(fitRaf);
  containerResizeObserver?.disconnect();
  revokeCidImages();
  closePreview();
});

/* ---- W1 organize (Round 3): reader-side write affordances ---- */

/** The open record as a movable reference (summary carries the folder). */
const currentRef = computed<MessageRef[]>(() => {
  const detail = mail.selectedDetail;
  if (!detail) return [];
  return [{ id: detail.id, folderPath: mail.selectedSummary?.folderPath || detail.folderPath }];
});

/** Read/flag state as visible in the register or the thread panel. */
const currentRow = computed(() => {
  const id = mail.selectedDetail?.id;
  if (!id) return null;
  return mail.messages.find((m) => m.id === id) ?? mail.threadSummaries.find((m) => m.id === id) ?? null;
});

const isRead = computed(() => currentRow.value?.read ?? false);
const isFlagged = computed(() => currentRow.value?.flagged ?? false);

function toggleRead() {
  void mail.setRead(currentRef.value, !isRead.value);
}
function toggleFlag() {
  void mail.setFlagged(currentRef.value, !isFlagged.value);
}

/* ---- Stage 3 (W2 drafts): reply / reply-all / forward entry points ----
 * Draft-only: the composer opens prefilled; nothing is ever sent here. */

const canCompose = computed(() => compose.entryVisible);
const isDraftRecord = computed(() => mail.selectedIsDraft);

/* ---- Stage 2: export, print, attachment download ---- */

/** The seam carries the read-for-export tier? */
const canExport = computed(() => typeof getBackend().getMessageSource === "function");
const canDownload = computed(() => typeof getBackend().getAttachment === "function");
/** WP 2.2/2.3: the seam carries the raw-headers tier? */
const canHeaders = computed(() => typeof getBackend().getMessageHeaders === "function");

const exporting = ref(false);
const downloadingName = ref<string | null>(null);

/** ~25 MB comfort cap before we refuse (paged raw-source reads are costly). */
const DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** Filesystem-safe name: separators and control chars out, length capped. */
function sanitizeFilename(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .trim();
  return cleaned || fallback;
}

function saveBlob(bytes: Uint8Array, filename: string, contentType: string) {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const url = URL.createObjectURL(new Blob([buffer], { type: contentType }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Export .eml: exact RFC 2822 bytes, named from subject (+ date). */
async function exportEml() {
  const detail = mail.selectedDetail;
  if (!detail || !canExport.value || exporting.value) return;
  exporting.value = true;
  try {
    const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
    const { bytes } = await getBackend().getMessageSource!(detail.id, folderPath);
    const stamp = detail.date ? ` — ${detail.date.slice(0, 10)}` : "";
    const filename = `${sanitizeFilename(detail.subject, "message")}${stamp}.eml`;
    saveBlob(bytes, filename, "message/rfc822");
    toast.ok(`Exported as ${filename}`);
  } catch (cause) {
    toast.err(cause instanceof Error ? cause.message : "The export failed.");
  } finally {
    exporting.value = false;
  }
}

/** Download one attachment via the raw-source extraction (≤25 MB guard). */
async function downloadAttachment(attachment: AttachmentInfo) {
  const detail = mail.selectedDetail;
  if (!detail || !canDownload.value || downloadingName.value) return;
  if ((attachment.size ?? 0) > DOWNLOAD_MAX_BYTES) {
    toast.err(`“${attachment.name}” is over the 25 MB download limit — use Thunderbird.`);
    return;
  }
  downloadingName.value = attachment.name;
  try {
    const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
    const { bytes } = await getBackend().getAttachment!(detail.id, folderPath, attachment);
    saveBlob(
      bytes,
      sanitizeFilename(attachment.name, "attachment"),
      attachment.contentType || "application/octet-stream",
    );
    toast.ok(`Saved ${sanitizeFilename(attachment.name, "attachment")}`);
  } catch (cause) {
    toast.err(cause instanceof Error ? cause.message : "The download failed.");
  } finally {
    downloadingName.value = null;
  }
}

/* ---- WP 2.5: inline previews + Save all ---- */

interface Preview {
  name: string;
  contentType: string;
  url: string;
}
const preview = ref<Preview | null>(null);
const previewOverlay = ref<HTMLElement | null>(null);

const isPreviewable = (attachment: AttachmentInfo): boolean =>
  /^(image\/|application\/pdf)/i.test(attachment.contentType ?? "");

async function openPreview(attachment: AttachmentInfo) {
  const detail = mail.selectedDetail;
  if (!detail || !canDownload.value || preview.value) return;
  if ((attachment.size ?? 0) > DOWNLOAD_MAX_BYTES) {
    toast.err(`“${attachment.name}” is over the 25 MB preview limit — download it instead.`);
    return;
  }
  downloadingName.value = attachment.name;
  try {
    const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
    const { bytes } = await getBackend().getAttachment!(detail.id, folderPath, attachment);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    const url = URL.createObjectURL(
      new Blob([buffer], { type: attachment.contentType || "application/octet-stream" }),
    );
    preview.value = {
      name: attachment.name,
      contentType: attachment.contentType || "application/octet-stream",
      url,
    };
    void nextTick(() => previewOverlay.value?.focus());
  } catch (cause) {
    toast.err(cause instanceof Error ? cause.message : "The preview could not be read.");
  } finally {
    downloadingName.value = null;
  }
}

function closePreview() {
  if (preview.value) URL.revokeObjectURL(preview.value.url);
  preview.value = null;
}

/** "Save all (.zip)": with 2+ attachments, fetch every file's bytes and
 *  download ONE <subject>-attachments.zip (built client-side by
 *  api/zip.ts) instead of firing one browser download per file — multi-
 *  download prompts and half-saved sets are the old loop's failure mode.
 *  A single attachment still saves as itself. Oversize files are skipped
 *  with an honest note; a failure names the file, stops, and downloads
 *  nothing (no partial zip dressed up as a complete one). */
const saveAllBusy = ref(false);

async function saveAllAttachments() {
  const detail = mail.selectedDetail;
  if (!detail || !canDownload.value || saveAllBusy.value) return;
  const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
  const attachments = detail.attachments;
  if (attachments.length === 0) return;
  saveAllBusy.value = true;
  let saved = 0;
  let skipped = 0;
  try {
    const files: Array<{ name: string; bytes: Uint8Array }> = [];
    for (const attachment of attachments) {
      if ((attachment.size ?? 0) > DOWNLOAD_MAX_BYTES) {
        skipped += 1;
        continue;
      }
      downloadingName.value = attachment.name;
      const { bytes } = await getBackend().getAttachment!(detail.id, folderPath, attachment);
      files.push({
        name: sanitizeFilename(attachment.name, "attachment"),
        bytes,
      });
    }
    if (files.length > 0) {
      if (attachments.length > 1) {
        const filename = `${sanitizeFilename(detail.subject, "message")}-attachments.zip`;
        saveBlob(buildZip(files), filename, "application/zip");
        saved = files.length;
        toast.ok(
          `Saved ${saved} attachment${saved === 1 ? "" : "s"} as ${filename}`,
        );
      } else {
        saveBlob(
          files[0]!.bytes,
          files[0]!.name,
          attachments[0]?.contentType || "application/octet-stream",
        );
        saved = files.length;
        toast.ok(`Saved ${files[0]!.name}`);
      }
    }
    if (skipped > 0) toast.err(`${skipped} over the 25 MB limit — use Thunderbird for ${skipped === 1 ? "it" : "them"}.`);
  } catch (cause) {
    toast.err(
      `${downloadingName.value ?? "An attachment"} failed: ${cause instanceof Error ? cause.message : "read error"}`,
    );
  } finally {
    downloadingName.value = null;
    saveAllBusy.value = false;
  }
}

/* ---- WP 2.7: read-only .ics invite cards ---- */

const icsSummaries = ref<Map<string, IcsSummary | null>>(new Map());

watch(
  () => mail.selectedDetail?.attachments,
  async (attachments) => {
    const detail = mail.selectedDetail;
    icsSummaries.value = new Map();
    if (!detail || !canDownload.value) return;
    const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
    for (const attachment of attachments ?? []) {
      if ((attachment.contentType ?? "").toLowerCase() !== "text/calendar") continue;
      try {
        const { bytes } = await getBackend().getAttachment!(detail.id, folderPath, attachment);
        if (mail.selectedId !== detail.id) return; // moved on
        icsSummaries.value.set(attachment.name, parseIcsSummary(bytes));
      } catch {
        icsSummaries.value.set(attachment.name, null);
      }
    }
  },
  { immediate: true },
);

/* ---- WP 2.2: List-Unsubscribe routes ---- */

const unsubscribe = computed(() => mail.headersFor(mail.selectedId)?.unsubscribe);

/** Dismissed mailing-list notices, per message id (this session only —
 *  re-opening the reader in a fresh tab shows the bar again). */
const dismissedUnsubscribeIds = ref<string[]>([]);

const showUnsubscribeBar = computed(() => {
  const info = unsubscribe.value;
  if (!info || (!info.https && !info.mailto)) return false;
  const id = mail.selectedId;
  if (!id) return false;
  return !dismissedUnsubscribeIds.value.includes(id);
});

function dismissUnsubscribe() {
  const id = mail.selectedId;
  if (!id || dismissedUnsubscribeIds.value.includes(id)) return;
  dismissedUnsubscribeIds.value = [...dismissedUnsubscribeIds.value, id];
}

/** mailto route → a prefilled DRAFT via compose.openTo (never a send —
 *  Letterfold drafts only; the subject/body prefill rides along). */
function unsubscribeByMail() {
  const mailto = unsubscribe.value?.mailto;
  if (!mailto || !compose.entryVisible) return;
  const address = mailto.replace(/^mailto:/i, "").split("?")[0]!.trim();
  if (!address) return;
  compose.openTo({ name: "", email: address });
  if (!compose.open) return;
  compose.subject = "unsubscribe";
  compose.body = "<p>unsubscribe</p>";
  compose.markDirty();
}

function unsubscribeByLink() {
  const url = unsubscribe.value?.https;
  if (!url) return;
  window.open(url, "_blank", "noopener,noreferrer");
}

/** The one labelled action: the https page when the message advertises
 *  one, else the prefilled mailto draft. */
function unsubscribeAction() {
  if (unsubscribe.value?.https) unsubscribeByLink();
  else unsubscribeByMail();
}

/* ---- WP 2.3: the raw-headers viewer ---- */

const headersText = computed(() => mail.headersFor(mail.selectedId)?.headers ?? "");

async function copyHeaders() {
  if (!headersText.value) return;
  try {
    await navigator.clipboard.writeText(headersText.value);
    toast.ok("Headers copied");
  } catch {
    toast.err("The clipboard refused this copy — select the text instead.");
  }
}

/* ---- WP 2.4: the raw-source viewer ---- */

const sourceOpen = ref(false);
const sourceText = ref("");
const sourceLoading = ref(false);
const sourceError = ref<string | null>(null);
const sourceOverlay = ref<HTMLElement | null>(null);

async function openSource() {
  const detail = mail.selectedDetail;
  if (!detail || !canExport.value || sourceOpen.value) return;
  sourceOpen.value = true;
  sourceLoading.value = true;
  sourceError.value = null;
  try {
    const folderPath = mail.selectedSummary?.folderPath || detail.folderPath;
    const { bytes } = await getBackend().getMessageSource!(detail.id, folderPath);
    sourceText.value = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch (cause) {
    sourceError.value = cause instanceof Error ? cause.message : "The source could not be read.";
  } finally {
    sourceLoading.value = false;
  }
  // Focus the overlay so ITS Escape closes it before the app-level guard.
  void nextTick(() => sourceOverlay.value?.focus());
}

function closeSource() {
  sourceOpen.value = false;
  sourceText.value = "";
}

async function copySource() {
  if (!sourceText.value) return;
  try {
    await navigator.clipboard.writeText(sourceText.value);
    toast.ok("Source copied");
  } catch {
    toast.err("The clipboard refused this copy — select the text instead.");
  }
}

/** Print: the sheet only (dedicated print CSS isolates it from the chrome). */
function printSheet() {
  window.print();
}

/* ---- Private device-local message notes (stores/notes.ts) ----
 * Quiet and compact: a subtle "Add note" affordance under the body that
 * expands an inline editor; an existing note shows its text plus a dot
 * indicator. Notes live only in this browser's localStorage. */

const noteOpen = ref(false);
const noteDraft = ref("");
const noteTextarea = ref<HTMLTextAreaElement | null>(null);

const currentNote = computed(() =>
  mail.selectedId ? notes.noteFor(mail.selectedId) : "",
);
const hasCurrentNote = computed(() => currentNote.value.trim().length > 0);

watch(
  () => mail.selectedId,
  (id) => {
    noteOpen.value = false;
    noteDraft.value = id ? notes.noteFor(id) : "";
  },
  { immediate: true },
);

function openNoteEditor() {
  noteDraft.value = currentNote.value;
  noteOpen.value = true;
  void nextTick(() => noteTextarea.value?.focus());
}

function saveNote() {
  const id = mail.selectedId;
  if (!id) return;
  notes.setNote(id, noteDraft.value);
  noteOpen.value = false;
}

function clearNote() {
  const id = mail.selectedId;
  if (!id) return;
  notes.clearNote(id);
  noteDraft.value = "";
  noteOpen.value = false;
}

function cancelNote() {
  noteDraft.value = currentNote.value;
  noteOpen.value = false;
}

/* ---- Review #3: the phone toolbar keeps 4–5 primary actions; the rest
 * moves into the ⋯ menu (one toolbar row, every control a ≥44 px target).
 * The desktop toolbar keeps its full inline set. ---- */
const moreMenu = ref<HTMLDetailsElement | null>(null);

/** Run an action from the ⋯ menu, then close it. */
function fromMore(action: () => void) {
  moreMenu.value?.removeAttribute("open");
  action();
}

</script>

<template>
  <section class="flex min-h-0 min-w-0 flex-1" aria-label="Message reader">
    <!-- nothing selected: a single calm, centered sheet (no empty bordered
         toolbar strip and no fake ghost buttons) -->
    <div
      v-if="!mail.selectedDetail && !mail.detailLoading && !mail.detailError"
      class="flex h-full w-full flex-col items-center justify-center gap-3 px-[var(--inset)] text-center"
    >
      <span class="flex h-12 w-12 items-center justify-center rounded-full border border-base-300/60 bg-base-200/70" aria-hidden="true">
        <IconGlyph name="mail" :size="22" class="text-base-content/45" />
      </span>
      <div class="space-y-1">
        <p class="text-[14px] font-medium text-base-content/75">Select a message to read</p>
        <p class="agate hidden text-base-content/65 md:block">
          Press <kbd class="kbd kbd-xs font-sans">C</kbd> to compose or <kbd class="kbd kbd-xs font-sans">/</kbd> to search
        </p>
      </div>
    </div>

    <!-- loading (delayed: earned only past the 300 ms window) -->
    <div v-else-if="detailPending" class="w-full space-y-4 px-[var(--inset)] py-6" aria-hidden="true" data-testid="reader-pending">
      <div class="skeleton h-4 w-2/3" />
      <div class="skeleton h-3 w-1/3" />
      <div class="space-y-2 pt-4">
        <div class="skeleton h-3 w-full" />
        <div class="skeleton h-3 w-11/12" />
        <div class="skeleton h-3 w-9/12" />
        <div class="skeleton h-3 w-10/12" />
      </div>
      <span class="sr-only">Opening message…</span>
    </div>

    <!-- error -->
    <div v-else-if="mail.detailError" class="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
      <IconGlyph name="alert" :size="26" class="text-base-content/55" />
      <p class="max-w-[36ch] text-[13px] text-base-content/70">{{ mail.detailError }}</p>
      <button class="btn btn-neutral btn-sm" @click="retryDetail">
        Try again
      </button>
    </div>

    <!-- the record sheet -->
    <article v-else-if="mail.selectedDetail" ref="sheetRef" class="record-sheet flex min-h-0 min-w-0 flex-1 flex-col">
      <div class="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain">
        <!-- toolbar (2026-12-10 part 3 + R0-12): grouped — reply |
             archive/delete/move | read/flag/tags | more — with the position
             counter + prev/next together on the right. Desktop/tablet only:
             on phones the TopBar app bar (back/archive/delete/more) and the
             labelled bottom bar below own these actions. Every icon-only
             control carries .touch-target. Labelled Reply/Reply all/Forward
             outline buttons remain below the body as well. -->
        <div data-testid="reader-toolbar" class="sticky top-0 z-20 hidden items-center gap-0.5 border-b border-base-300/70 bg-base-100 px-[var(--inset)] py-1.5 print:hidden md:flex">
          <template v-if="canCompose && !isDraftRecord">
            <button
              type="button"
              class="btn btn-ghost btn-sm gap-1 px-1.5 touch-target [--hit-inset:-6px] text-base-content/70 hover:text-base-content"
              title="Reply"
              aria-label="Reply"
              data-testid="reader-toolbar-reply"
              @click="compose.openReply(false)"
            >
              <IconGlyph name="reply" :size="15" />
            </button>
            <span v-if="mail.actionsVisible" class="mx-1 h-5 w-px flex-none bg-base-300" aria-hidden="true" />
          </template>
          <template v-if="mail.actionsVisible">
            <!-- group 1: file it away -->
            <button
              class="btn btn-ghost btn-sm gap-1 px-1.5 touch-target [--hit-inset:-6px] text-base-content/70"
              title="Archive — moves to this account's Archive folder (E)"
              aria-label="Archive this message"
              data-testid="archive-button"
              :disabled="mail.writeBusy"
              @click="mail.archiveItems(currentRef)"
            >
              <IconGlyph name="archive" :size="15" />
            </button>
            <button
              v-if="mail.canDelete && !accounts.scopeIsDiscarded"
              class="btn btn-ghost btn-sm gap-1 px-1.5 touch-target [--hit-inset:-6px] text-base-content/70 hover:text-error"
              title="Delete — moves to Trash (undo from the slip)"
              aria-label="Delete this message (moves to Trash)"
              :disabled="mail.writeBusy"
              @click="mail.deleteItems(currentRef)"
            >
              <IconGlyph name="trash" :size="15" />
            </button>
            <MoveMenu :items="currentRef" />
            <span class="mx-1 h-5 w-px flex-none bg-base-300" aria-hidden="true" />
            <!-- group 2: read state, flag, tags -->
            <button
              class="btn btn-ghost btn-sm gap-1 px-1.5 touch-target [--hit-inset:-6px]"
              :class="isRead ? 'text-base-content/70' : 'text-primary'"
              :title="isRead ? 'Mark unread' : 'Mark read'"
              :aria-label="isRead ? 'Mark unread' : 'Mark read'"
              :disabled="mail.writeBusy"
              @click="toggleRead"
            >
              <IconGlyph :name="isRead ? 'mail' : 'mail-open'" :size="15" />
            </button>
            <button
              class="btn btn-ghost btn-sm gap-1 px-1.5 touch-target [--hit-inset:-6px]"
              :class="isFlagged ? 'text-warning' : 'text-base-content/70'"
              :title="isFlagged ? 'Remove flag' : 'Flag'"
              :aria-label="isFlagged ? 'Remove flag' : 'Flag'"
              :aria-pressed="isFlagged"
              :disabled="mail.writeBusy"
              @click="toggleFlag"
            >
              <IconGlyph name="flag" :size="15" />
            </button>
            <TagPicker :items="currentRef" :disabled="mail.writeBusy" :compact="true" />
          </template>

          <!-- kebab: export / source / print (every width that shows this
               toolbar); phone actions ride the app-bar menu in TopBar -->
          <details v-if="mail.actionsVisible || canCompose || canExport" ref="moreMenu" v-dismiss class="dropdown dropdown-end">
            <summary
              class="btn btn-ghost btn-sm gap-1 px-1.5 touch-target [--hit-inset:-6px] text-base-content/70"
              aria-label="More actions"
              title="More actions"
            >
              <IconGlyph name="dots" :size="16" />
            </summary>
            <div class="dropdown-content right-0 left-auto z-30 mt-1 w-56 rounded-[var(--radius-box)] border border-base-300 bg-base-100 p-1.5 shadow-[0_8px_28px_var(--sheet-shadow)]" role="menu" aria-label="More message actions">
              <button
                v-if="canExport"
                type="button"
                class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
                role="menuitem"
                @click.prevent="fromMore(exportEml)"
              >
                <IconGlyph name="download" :size="14" />
                Export as .eml
              </button>
              <button
                v-if="canExport"
                type="button"
                class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
                role="menuitem"
                @click.prevent="fromMore(openSource)"
              >
                <IconGlyph name="code" :size="14" />
                Message source
              </button>
              <button
                type="button"
                class="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] hover:bg-base-300/60"
                role="menuitem"
                @click.prevent="fromMore(printSheet)"
              >
                <IconGlyph name="print" :size="14" />
                Print
              </button>
            </div>
          </details>

          <!-- right: position + prev/next together -->
          <div class="ml-auto flex flex-none items-center gap-0.5 whitespace-nowrap">
            <span v-if="position" class="agate hidden tabular xl:inline">{{ position }}</span>
            <button
              class="btn btn-ghost btn-sm px-1.5 touch-target [--hit-inset:-6px] disabled:opacity-40"
              :disabled="!mail.prevId"
              aria-label="Previous message"
              title="Previous (k)"
              @click="mail.selectPrev()"
            >
              <IconGlyph name="chevron-left" :size="15" />
            </button>
            <button
              class="btn btn-ghost btn-sm px-1.5 touch-target [--hit-inset:-6px] disabled:opacity-40"
              :disabled="!mail.nextId"
              aria-label="Next message"
              title="Next (j)"
              @click="mail.selectNext()"
            >
              <IconGlyph name="chevron-right" :size="15" />
            </button>
          </div>
        </div>

        <div class="px-[var(--inset)] pb-8 pt-4 md:pt-5">
        <!-- subject (printed once — the phone app bar carries no subject) -->
        <h2 class="min-w-0 text-[20px] font-semibold leading-[1.3] tracking-[-0.015em] text-base-content md:text-[22px]">
          {{ mail.selectedDetail.subject }}
        </h2>

        <p v-if="isDraftRecord && canCompose" class="agate mt-2" role="note">
          Draft — open it again from the list (or press O) to keep writing in the composer.
        </p>

        <!-- sender block (part 3): avatar + name/address left, date right
             on one line; "to …, cc …" on the next muted line with the
             Details disclosure. A failed auth check stays visible here;
             passing verdicts and the raw headers live inside Details. -->
        <div class="mt-4 flex min-w-0 items-start gap-3">
          <span
            class="flex flex-none items-center pt-0.5"
            :title="readerAccount ? `Account: ${settings.accountLabel(readerAccount)}` : undefined"
          >
            <InitialAvatar :name="sender.name" :hue="accountColor" size="md" />
          </span>
          <div class="min-w-0 flex-1">
            <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span class="truncate text-[14px] font-semibold">{{ sender.name }}</span>
              <span v-if="sender.email !== sender.name" class="hidden truncate text-[12.5px] text-base-content/65 md:inline">{{ sender.email }}</span>
              <span
                v-if="selfCc"
                class="badge badge-ghost badge-sm agate flex-none !font-normal"
                title="Your address is on the Cc line"
              >
                Cc me
              </span>
            </div>
            <div class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span class="min-w-0 truncate text-[12.5px] text-base-content/65" :title="`${mail.selectedDetail.recipients}${mail.selectedDetail.ccList ? `, cc ${mail.selectedDetail.ccList}` : ''}`">
                {{ recipientsLine }}
              </span>
              <span
                v-if="authFailed"
                class="flex flex-none items-center gap-1 text-[12px] font-medium text-warning"
                role="note"
                :title="authFailedSeals.map((s) => `${s.label} ${s.verdict} — ${s.detail}`).join(' · ')"
              >
                <IconGlyph name="alert" :size="12" aria-hidden="true" />
                {{ authFailedLine }}
              </span>
              <button
                v-if="seals.length > 0 || (canHeaders && headersText)"
                type="button"
                class="flex-none text-[12.5px] font-medium text-base-content/70 underline decoration-base-300 underline-offset-2 transition-colors hover:text-base-content"
                :aria-expanded="detailsOpen"
                aria-controls="reader-details-panel"
                @click="detailsOpen = !detailsOpen"
              >
                Details
              </button>
            </div>
            <div v-if="mail.selectedDetail.tags.length" class="mt-1.5 flex flex-wrap gap-1">
              <span
                v-for="tag in mail.selectedDetail.tags"
                :key="tag"
                class="badge tag-chip badge-sm agate !h-auto !py-0.5 !font-normal"
              >
                {{ tag }}
              </span>
            </div>
          </div>
          <time class="agate ml-auto flex-none whitespace-nowrap pt-0.5 tabular" :datetime="mail.selectedDetail.date"><span class="md:hidden">{{ shortDate }}</span><span class="hidden md:inline">{{ fullDate(mail.selectedDetail.date) }}</span></time>
        </div>

        <!-- WP 2.2: a dismissible mailing-list bar under the sender block
             (right above the body): one labelled Unsubscribe action —
             the https page in a new tab when advertised, else a prefilled
             mailto DRAFT (never a send) — plus a × to put it away for
             this message. The mailto route stays offered alongside a
             link, as before. -->
        <div
          v-if="showUnsubscribeBar && unsubscribe"
          class="mt-3 flex flex-wrap items-center gap-2 rounded-field border border-base-300 bg-base-200 px-3 py-2 print:hidden"
          role="note"
          data-testid="unsubscribe-bar"
        >
          <span class="agate">Mailing list</span>
          <button
            type="button"
            class="btn btn-outline btn-xs h-6 min-h-6"
            :title="unsubscribe.https ? 'Unsubscribe — opens the list page in a new tab' : 'Unsubscribe — drafts a leave note'"
            @click="unsubscribeAction"
          >
            Unsubscribe
          </button>
          <button
            v-if="unsubscribe.https && unsubscribe.mailto && compose.entryVisible"
            type="button"
            class="btn btn-outline btn-xs h-6 min-h-6"
            title="Draft a leave note instead"
            @click="unsubscribeByMail"
          >
            Draft a leave note
          </button>
          <span v-if="unsubscribe.oneClick" class="agate text-base-content/65">
            One-click unsubscribe needs a sending account — use the link or Thunderbird.
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-xs btn-circle ml-auto flex-none"
            aria-label="Dismiss mailing list notice"
            title="Dismiss"
            data-testid="unsubscribe-dismiss"
            @click="dismissUnsubscribe"
          >
            <IconGlyph name="close" :size="13" />
          </button>
        </div>

        <!-- Details panel: the authentication result + headers as received -->
        <div
          v-if="detailsOpen && (seals.length > 0 || (canHeaders && headersText))"
          id="reader-details-panel"
          class="mt-3 rounded-[var(--radius-box)] border border-base-300 bg-base-200 px-3.5 py-3"
        >
          <p class="agate mb-2 truncate" :title="mail.selectedDetail.author">From {{ mail.selectedDetail.author }}</p>
          <div v-if="seals.length > 0" class="space-y-1">
            <p class="flex items-center gap-1.5 text-[12.5px] font-medium" :class="authFailed ? 'text-warning' : ''">
              <IconGlyph :name="allSealsPass ? 'check' : 'alert'" :size="13" :class="allSealsPass ? 'text-success' : 'text-warning'" aria-hidden="true" />
              {{ allSealsPass ? "Authentication passed" : authFailed ? authFailedLine : "Authentication incomplete" }}
            </p>
            <p v-for="seal in seals" :key="seal.label" class="agate break-words pl-5 leading-snug">
              <span class="font-semibold">{{ seal.label }}</span>
              {{ seal.verdict }} — {{ seal.detail }}
            </p>
          </div>
          <details v-if="canHeaders && headersText" class="mt-2.5 print:hidden" :class="seals.length > 0 ? 'border-t border-base-300 pt-2.5' : ''">
            <summary class="flex w-fit cursor-pointer list-none items-center gap-1.5 agate hover:text-base-content">
              <IconGlyph name="chevron-down" :size="12" />
              Headers as received
            </summary>
            <div class="mt-1.5 rounded-field border border-base-300 bg-base-100 p-2">
              <pre class="agate overflow-x-auto whitespace-pre">{{ headersText }}</pre>
              <button
                type="button"
                class="btn btn-ghost btn-xs mt-1.5 gap-1"
                aria-label="Copy headers"
                title="Copy headers"
                @click="copyHeaders"
              >
                Copy headers
              </button>
            </div>
          </details>
        </div>

        <hr class="my-5 border-base-300/70" />

        <!-- Stage 2 + item 7: the remote-image consent card. Stacked cleanly on
             phones (icon + text on top, wrapping actions below) and inline on
             wider viewports so narrow screens never crush text into a tower. -->
        <div
          v-if="blockedImageCount > 0"
          class="mb-3 flex flex-col gap-2 rounded-field border border-warning/40 bg-warning/10 px-3 py-2.5 sm:flex-row sm:flex-wrap sm:items-center print:hidden"
          data-testid="remote-images-banner"
        >
          <div class="flex min-w-0 items-start gap-2.5 sm:min-w-[220px] sm:flex-1 sm:items-center">
            <IconGlyph name="image-off" :size="15" class="mt-0.5 flex-none text-warning sm:mt-0" />
            <span class="min-w-0 flex-1 text-[12.5px] leading-snug text-base-content/80">
              {{ blockedImageCount }} remote {{ blockedImageCount === 1 ? "image" : "images" }} blocked — senders can track opens.
            </span>
          </div>
          <div class="flex flex-wrap items-center gap-2 pl-6 sm:flex-none sm:pl-0">
            <button type="button" class="btn btn-outline btn-xs h-7 min-h-7 flex-none" @click="allowImages">
              Load images
            </button>
            <button
              v-if="senderDomain"
              type="button"
              class="btn btn-outline btn-xs h-7 min-h-7 max-w-full flex-none"
              :title="`Images from ${senderDomain} load without asking from now on — exact domain match, tracked pixels included.`"
              data-testid="whitelist-sender"
              @click="allowSenderDomain"
            >
              <span class="truncate">Always allow from {{ senderDomain }}</span>
            </button>
          </div>
        </div>

        <!-- body: HTML emails render on an isolated light paper surface with
             auto-fit viewport scaling (plus horizontal-scroll fallback for
             extreme >2× tables); plain/markdown emails adapt natively to theme. -->
        <div
          ref="bodyContainerRef"
          class="min-w-0 max-w-full overflow-x-auto"
          :class="{ 'mail-html-surface': isHtmlBody }"
          data-testid="mail-body-frame"
        >
          <div class="mail-body-sizer min-w-0" :style="htmlSizerStyle">
            <div
              ref="proseRef"
              class="register-prose"
              :class="{ 'prose-wide': bodyHasTables, 'mail-html-prose': isHtmlBody }"
              :style="htmlTransformStyle"
              @load.capture="onProseMediaSettled"
              @error.capture="onProseMediaSettled"
              v-html="bodyHtml"
            />
          </div>
        </div>

        <p v-if="cidMissingVisible" class="agate mt-2 text-base-content/65" role="note">
          Some inline images could not be recovered from this copy of the message.
        </p>

        <div v-if="mail.selectedDetail.bodyTruncated" class="mt-4 flex flex-wrap items-center gap-2 print:hidden">
          <p class="agate min-w-0 flex-1">{{ mail.bodyError ?? "This message is truncated." }}</p>
          <button
            class="btn btn-outline btn-xs flex-none"
            :disabled="mail.loadingMoreBody"
            @click="mail.loadMoreBody()"
          >
            {{ mail.loadingMoreBody ? "Loading…" : "Load full message" }}
          </button>
        </div>

        <!-- private device-local note: a quiet collapsible section under
             the body. Closed, it is one subtle button (with a dot when a
             note exists) and, when noted, the note text itself; open, an
             inline textarea with Save/Clear and the honest caption. -->
        <div class="mt-5 print:hidden" data-testid="message-note">
          <button
            v-if="!noteOpen"
            type="button"
            class="btn btn-ghost btn-xs gap-1.5 px-1.5 text-base-content/70"
            :aria-label="hasCurrentNote ? 'Edit note' : 'Add note'"
            :aria-expanded="noteOpen"
            data-testid="add-note-button"
            @click="openNoteEditor"
          >
            <IconGlyph name="file-text" :size="13" />
            {{ hasCurrentNote ? "Note" : "Add note" }}
            <span
              v-if="hasCurrentNote"
              class="h-1.5 w-1.5 flex-none rounded-full bg-primary"
              aria-hidden="true"
            />
            <span v-if="hasCurrentNote" class="sr-only">This message has a note</span>
          </button>
          <div
            v-if="!noteOpen && hasCurrentNote"
            class="mt-1.5 rounded-field border border-base-300 bg-base-200 px-3 py-2"
          >
            <p class="whitespace-pre-line text-[12.5px] text-base-content/70">{{ currentNote }}</p>
            <p class="agate mt-1 text-base-content/65">Saved on this device</p>
          </div>

          <div v-else-if="noteOpen">
            <label class="agate mb-1 block" for="reader-note-text">Note</label>
            <textarea
              id="reader-note-text"
              ref="noteTextarea"
              v-model="noteDraft"
              rows="3"
              placeholder="Add a private note…"
              aria-label="Message note"
              class="textarea textarea-bordered w-full text-[13px]"
            />
            <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
              <button type="button" class="btn btn-primary btn-xs" @click="saveNote">
                Save
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-xs"
                :disabled="!hasCurrentNote && !noteDraft.trim()"
                @click="clearNote"
              >
                Clear
              </button>
              <button type="button" class="btn btn-ghost btn-xs" @click="cancelNote">
                Cancel
              </button>
              <span class="agate ml-auto text-base-content/65">Saved on this device</span>
            </div>
          </div>
        </div>

        <!-- attachments inventory (Stage 2: entries download via raw-source extraction) -->
        <div v-if="mail.selectedDetail.attachments.length > 0" class="mt-6 border-t border-base-300 pt-3">
          <div class="flex items-baseline gap-2">
            <h3 class="text-[12px] font-semibold">Attachments</h3>
            <button
              v-if="canDownload && mail.selectedDetail.attachments.length > 1"
              type="button"
              class="btn btn-ghost btn-xs ml-auto"
              :disabled="saveAllBusy"
              @click="saveAllAttachments"
            >
              <IconGlyph
                :name="saveAllBusy ? 'refresh' : 'download'"
                :size="12"
                :class="saveAllBusy ? 'animate-spin' : ''"
              />
              {{ saveAllBusy ? "Saving…" : "Save all (.zip)" }}
            </button>
          </div>
          <ul class="mt-2 flex flex-wrap items-start gap-1.5">
            <li
              v-for="attachment in mail.selectedDetail.attachments"
              :key="attachment.part ?? attachment.name"
              class="w-fit max-w-full"
            >
              <!-- WP 2.7: the read-only .ics invite card -->
              <div
                v-if="(attachment.contentType ?? '').toLowerCase() === 'text/calendar' && icsSummaries.get(attachment.name)"
                class="w-full max-w-full rounded-field border border-base-300 bg-base-200 px-3 py-2 sm:w-max sm:min-w-[300px]"
              >
                <div class="flex items-center gap-2">
                  <IconGlyph name="calendar" :size="15" class="flex-none text-base-content/70" />
                  <span class="min-w-0 flex-1 truncate text-[12.5px] font-semibold">
                    {{ icsSummaries.get(attachment.name)?.summary || attachment.name }}
                  </span>
                  <span
                    v-if="icsSummaries.get(attachment.name)?.recurring"
                    class="badge badge-ghost badge-sm agate flex-none !font-normal"
                  >
                    recurring
                  </span>
                  <button
                    v-if="canDownload"
                    type="button"
                    class="btn btn-ghost btn-xs btn-circle flex-none print:hidden"
                    :aria-label="`Save ${attachment.name}`"
                    :disabled="downloadingName !== null"
                    @click="downloadAttachment(attachment)"
                  >
                    <IconGlyph name="download" :size="13" />
                  </button>
                </div>
                <p class="agate mt-1">
                  <template v-if="icsSummaries.get(attachment.name)?.dtStart">
                    {{ icsSummaries.get(attachment.name)!.dtStart }}<template v-if="icsSummaries.get(attachment.name)?.dtEnd"> – {{ icsSummaries.get(attachment.name)!.dtEnd }}</template>
                  </template>
                  <template v-if="icsSummaries.get(attachment.name)?.location">
                    · {{ icsSummaries.get(attachment.name)!.location }}
                  </template>
                </p>
                <p class="agate mt-0.5 text-base-content/65">Import into Thunderbird to respond.</p>
              </div>

              <!-- generic attachment chip: glyph + name + size, actions on
                   hover/focus (the chip voice, not a table row) -->
              <div v-else class="group flex w-fit max-w-full items-center gap-2 rounded-field border border-base-300 bg-base-200 px-2.5 py-1.5 text-[12.5px] transition-colors hover:bg-base-300/50">
                <IconGlyph name="paperclip" :size="13" class="flex-none text-base-content/55" />
                <span class="min-w-0 truncate font-medium">{{ attachment.name }}</span>
                <span class="agate flex-none">{{ byteSize(attachment.size) }}</span>
                <span class="ml-auto flex flex-none items-center gap-0.5 print:hidden">
                  <button
                    v-if="canDownload && isPreviewable(attachment)"
                    type="button"
                    class="btn btn-ghost btn-xs btn-circle transition-opacity md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
                    :class="downloadingName === attachment.name ? 'opacity-100' : ''"
                    :title="`Preview ${attachment.name}`"
                    :aria-label="`Preview ${attachment.name}`"
                    :disabled="downloadingName !== null"
                    @click="openPreview(attachment)"
                  >
                    <IconGlyph name="image" :size="13" />
                  </button>
                  <button
                    v-if="canDownload"
                    type="button"
                    class="btn btn-ghost btn-xs btn-circle transition-opacity md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
                    :class="downloadingName === attachment.name ? 'opacity-100' : ''"
                    :title="downloadingName === attachment.name ? `Saving ${attachment.name}…` : `Download ${attachment.name}`"
                    :aria-label="`Download ${attachment.name}`"
                    :disabled="downloadingName !== null"
                    @click="downloadAttachment(attachment)"
                  >
                    <IconGlyph
                      :name="downloadingName === attachment.name ? 'refresh' : 'download'"
                      :size="13"
                      :class="downloadingName === attachment.name ? 'animate-spin' : ''"
                    />
                  </button>
                </span>
              </div>
            </li>
          </ul>
          <p class="agate mt-2">
            {{ canDownload
              ? "Attachments download exactly as the sender saved them — 25 MB per file at most."
              : "Downloads stay in Thunderbird — this view only lists them." }}
          </p>
        </div>

        <!-- labelled reply actions under the message (part 3): the
             desktop/tablet row; phones get the same labelled actions in
             the bottom bar below the scroller. Gated exactly as the old
             toolbar glyphs were (canCompose && !isDraftRecord). -->
        <div
          v-if="canCompose && !isDraftRecord"
          class="mt-6 hidden flex-wrap items-center gap-2 print:hidden md:flex"
          data-testid="reader-reply-actions"
        >
          <button
            type="button"
            class="btn btn-outline btn-sm gap-1.5 px-3.5"
            title="Reply — saves a draft (R)"
            aria-label="Reply as a draft"
            @click="compose.openReply(false)"
          >
            <IconGlyph name="reply" :size="14" />
            Reply
          </button>
          <button
            type="button"
            class="btn btn-outline btn-sm gap-1.5 px-3.5"
            title="Reply all — saves a draft (A)"
            aria-label="Reply all as a draft"
            @click="compose.openReply(true)"
          >
            <IconGlyph name="reply-all" :size="14" />
            Reply all
          </button>
          <button
            type="button"
            class="btn btn-outline btn-sm gap-1.5 px-3.5"
            title="Forward — saves a draft (Shift+F)"
            aria-label="Forward as a draft"
            @click="compose.openForward()"
          >
            <IconGlyph name="forward" :size="14" />
            Forward
          </button>
        </div>

        <!-- the conversation this record belongs to -->
        <ThreadSection class="print:hidden" />

        </div>
      </div>

      <!-- phone bottom bar (part 3): the labelled message actions, always
           in thumb reach below the scroller. Replaces the old
           Back/Prev/Next PhoneNav pager (PhoneNav renders nothing while
           reading now); prev/next live in the TopBar app bar. -->
      <div
        v-if="canCompose && !isDraftRecord"
        class="flex flex-none items-center gap-1.5 border-t border-base-300 bg-base-100 pb-[max(env(safe-area-inset-bottom),0.5rem)] pl-[max(var(--inset),env(safe-area-inset-left))] pr-[max(var(--inset),env(safe-area-inset-right))] pt-2 print:hidden md:hidden"
        data-testid="reader-phone-actions"
        aria-label="Message actions"
      >
        <button
          type="button"
          class="btn btn-outline btn-sm h-9 flex-1 gap-1.5 px-2 text-[12.5px]"
          title="Reply — saves a draft (R)"
          aria-label="Reply as a draft"
          @click="compose.openReply(false)"
        >
          <IconGlyph name="reply" :size="14" />
          Reply
        </button>
        <button
          type="button"
          class="btn btn-outline btn-sm h-9 flex-1 gap-1.5 px-2 text-[12.5px]"
          title="Reply all — saves a draft (A)"
          aria-label="Reply all as a draft"
          @click="compose.openReply(true)"
        >
          <IconGlyph name="reply-all" :size="14" />
          Reply all
        </button>
        <button
          type="button"
          class="btn btn-outline btn-sm h-9 flex-1 gap-1.5 px-2 text-[12.5px]"
          title="Forward — saves a draft (Shift+F)"
          aria-label="Forward as a draft"
          @click="compose.openForward()"
        >
          <IconGlyph name="forward" :size="14" />
          Forward
        </button>
      </div>
    </article>

    <!-- WP 2.4: the raw-source overlay sheet -->
    <Teleport to="body">
      <div
        v-if="sourceOpen"
        ref="sourceOverlay"
        tabindex="-1"
        class="fixed inset-0 z-[60] flex items-center justify-center bg-[rgba(8,14,22,0.45)] p-4 outline-none print:hidden"
        role="dialog"
        aria-modal="true"
        aria-label="Message source"
        @click.self="closeSource"
        @keydown.esc.prevent.stop="closeSource"
      >
        <div class="flex h-full max-h-[85vh] w-full max-w-[900px] flex-col overflow-hidden rounded-field border border-base-300 bg-base-100 shadow-[0_18px_56px_var(--sheet-shadow)]">
          <div class="flex flex-none items-center gap-2 border-b border-base-300 px-4 py-2">
            <h3 class="text-[13px] font-semibold">Message source</h3>
            <span class="agate">Exact RFC 2822 source — {{ groupCount(sourceText.length) }} bytes</span>
            <div class="ml-auto flex items-center gap-1">
              <button
                type="button"
                class="btn btn-ghost btn-xs"
                :disabled="!sourceText"
                @click="copySource"
              >
                Copy
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-xs btn-circle"
                aria-label="Close source viewer"
                @click="closeSource"
              >
                <IconGlyph name="close" :size="13" />
              </button>
            </div>
          </div>
          <div class="min-h-0 flex-1 overflow-auto px-4 py-3">
            <p v-if="sourceLoading" class="agate">Reading the source…</p>
            <p v-else-if="sourceError" class="agate text-error">{{ sourceError }}</p>
            <pre v-else class="agate overflow-x-auto whitespace-pre-wrap">{{ sourceText }}</pre>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- WP 2.5: the attachment preview overlay -->
    <Teleport to="body">
      <div
        v-if="preview"
        ref="previewOverlay"
        tabindex="-1"
        class="fixed inset-0 z-[60] flex items-center justify-center bg-[rgba(8,14,22,0.45)] p-4 outline-none print:hidden"
        role="dialog"
        aria-modal="true"
        :aria-label="`Preview of ${preview.name}`"
        @click.self="closePreview"
        @keydown.esc.prevent.stop="closePreview"
      >
        <div class="flex h-full max-h-[88vh] w-full max-w-[860px] flex-col overflow-hidden rounded-field border border-base-300 bg-base-100 shadow-[0_18px_56px_var(--sheet-shadow)]">
          <div class="flex flex-none items-center gap-2 border-b border-base-300 px-4 py-2">
            <IconGlyph name="paperclip" :size="14" class="text-base-content/70" />
            <h3 class="min-w-0 truncate text-[13px] font-semibold">{{ preview.name }}</h3>
            <span class="agate hidden md:inline">{{ preview.contentType }}</span>
            <div class="ml-auto flex items-center gap-1">
              <a
                v-if="/pdf/i.test(preview.contentType)"
                :href="preview.url"
                target="_blank"
                rel="noopener"
                class="btn btn-ghost btn-xs"
              >
                Open in new tab
              </a>
              <button
                type="button"
                class="btn btn-ghost btn-xs btn-circle"
                aria-label="Close preview"
                @click="closePreview"
              >
                <IconGlyph name="close" :size="13" />
              </button>
            </div>
          </div>
          <div class="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-base-300/40 p-3">
            <img
              v-if="/^image\//i.test(preview.contentType)"
              :src="preview.url"
              :alt="preview.name"
              class="max-h-full max-w-full object-contain"
            />
            <iframe
              v-else
              :src="preview.url"
              class="h-full w-full rounded-field border border-base-300 bg-white"
              :title="`PDF preview of ${preview.name}`"
            />
          </div>
          <p v-if="/pdf/i.test(preview.contentType)" class="agate border-t border-base-300 px-4 py-1.5 text-base-content/65">
            Hardened browsers sometimes refuse PDFs from object URLs — “Open in new tab” is the honest fallback.
          </p>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
/* Inline cid: images must not shove the body text around while they
 * arrive. The loading placeholder reserves its box up front (min-height
 * matching the global 180×64 treatment in style.css, plus the pulse
 * there) so the cached text below it stays put; the spliced part then
 * swaps in at the same inline position — early (blob URL, decodes at
 * once) and, when the sender carried width/height attributes, with
 * that aspect ratio already reserving the height before decode. */
:deep(.register-prose img[data-cid-loading]) {
  min-width: 180px;
  min-height: 64px;
  box-sizing: border-box;
  vertical-align: middle;
  background: var(--color-base-200);
}

</style>
