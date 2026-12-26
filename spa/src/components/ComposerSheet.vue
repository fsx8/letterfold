<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import Image from "@tiptap/extension-image";
import { computed, nextTick, ref, watch } from "vue";
import { EditorContent, useEditor } from "@tiptap/vue-3";
import StarterKit from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extensions";
import IconGlyph from "./IconGlyph.vue";
import RecipientField from "./RecipientField.vue";
import { byteSize, clockTime } from "../composables/format";
import { createFocusTrap } from "../composables/focusTrap";
import { useAccountsStore } from "../stores/accounts";
import { sanitizeComposerBody, useComposeStore } from "../stores/compose";
import { useToastStore } from "../stores/toast";
import { useUiStore } from "../stores/ui";

/**
 * The drafts composer (Round 3, Stage 3): a record sheet placed on top of
 * the register — same paper, same rules. Every path here ends in a DRAFT:
 * the footer says so, always, and (until the WP 7.1 probe opens it) there
 * is no send affordance. WP 5.1 adds the attachment row, WP 5.2 the
 * Link/Image controls and the data:-image sanitizer policy, WP 5.3 the
 * plain-text mode whose format locks at first save.
 *
 * Editor: Tiptap 3 (Vue binding). Its schema is the paste sanitizer —
 * scripts and styles cannot survive parsing — and stored draft bodies are
 * additionally round-tripped through DOMPurify when a draft is reopened.
 */

const compose = useComposeStore();
const accounts = useAccountsStore();
const toast = useToastStore();
const ui = useUiStore();

/** Every identity of every visible account, flattened for the From select. */
const identities = computed(() =>
  accounts.visibleAccounts.flatMap((account) =>
    account.identities.map((identity) => ({
      email: identity.email,
      label:
        identity.name && identity.name !== identity.email ? `${identity.name} — ${identity.email}` : identity.email,
    })),
  ),
);

const showCc = ref(false);
const showBcc = ref(false);

/* ---- WP 2.16: focus trap + restore ---- */

const overlayRef = ref<HTMLElement | null>(null);
const trap = createFocusTrap();

watch(
  () => [compose.open, compose.minimized] as const,
  ([open, minimized]) => {
    if (open && !minimized) {
      showCc.value = compose.cc.length > 0;
      showBcc.value = compose.bcc.length > 0;
      void nextTick(() => {
        const overlay = overlayRef.value;
        if (!overlay) return;
        const initial =
          compose.mode === "new" || compose.mode === "draft"
            ? overlay.querySelector<HTMLElement>('[aria-label="To recipients"]')
            : null;
        trap.engage(overlay, initial);
        if (!initial) editor.value?.commands.focus("end");
      });
    } else {
      trap.release(); // hands focus back to the trigger (guarded)
    }
  },
  { immediate: true },
);

watch(
  () => ui.isPhone,
  (isPhone) => {
    if (isPhone && compose.minimized) compose.minimized = false;
  },
);

// The nested confirm takes focus (its primary action) so Enter/Escape
// answer the question instead of the sheet behind it.
watch(
  () => compose.confirm,
  (confirm) => {
    if (!confirm) return;
    void nextTick(() => {
      overlayRef.value?.querySelector<HTMLElement>("[data-confirm-primary]")?.focus();
    });
  },
);

/** The sheet owns Escape and Ctrl+Enter even while the editor has focus —
 *  the app-level typing guard would otherwise swallow them. Escape closes
 *  (the draft saves first, or asks when the save failed); Ctrl+Enter saves.
 *  WP 2.16: Tab cycles inside the sheet (the handler sits on the overlay so
 *  the nested confirm cycles too). */
function onSheetKeydown(event: KeyboardEvent) {
  if (event.key === "Tab") {
    trap.cycle(event);
    return;
  }
  if (event.key === "Escape" && !compose.confirm) {
    event.preventDefault();
    event.stopPropagation();
    void compose.attemptClose();
    return;
  }
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    event.stopPropagation();
    saveDraft();
  }
}

/** Show Cc/Bcc rows on demand (agate links while both are empty). */
function revealCc() {
  showCc.value = true;
}
function revealBcc() {
  showBcc.value = true;
}

/* ---- the editor ---- */

/** Stored bodies are sanitized before they enter the editor — WP 5.2's
 *  policy lives in the store (data:image/* survives, remote sources and
 *  script-y markup never). */
function sanitizeBody(html: string): string {
  return sanitizeComposerBody(html);
}

const sanitizedOriginal = computed(() => sanitizeBody(compose.targetBodyHtml));

const lastEmitted = ref<string>("");

const editor = useEditor({
  content: "",
  extensions: [
    StarterKit.configure({
      heading: false,
      codeBlock: false,
      code: false,
      horizontalRule: false,
      // WP 5.2: the Link control drives StarterKit's built-in link mark
      // (adding the separate extension would register it twice).
    }),
    Image.configure({ inline: true, allowBase64: true }),
    Placeholder.configure({ placeholder: "Write your message…" }),
  ],
  editorProps: {
    attributes: {
      class: "compose-prose",
      "aria-label": "Message body",
      spellcheck: "true",
    },
  },
  onUpdate: ({ editor: instance }) => {
    const html = instance.getHTML();
    lastEmitted.value = html;
    compose.setBody(html);
  },
  onTransaction: () => {
    tick.value += 1;
  },
  onBlur: () => compose.flushOnBlur(),
});

/** Store-driven body changes (draft opened, reset) seed the editor;
 *  editor-driven changes come back identical and are ignored (no loop). */
watch(
  () => [compose.body, compose.plainText, editor.value] as const,
  ([value, plain, instance]) => {
    if (!instance || plain) return; // the textarea owns the body in plain mode
    if (value === lastEmitted.value && instance.getHTML() === value) return;
    lastEmitted.value = value;
    instance.commands.setContent(sanitizeBody(value), { emitUpdate: false });
  },
  { immediate: true },
);

/** Plain-text mode swaps the editor for a textarea — the body is the raw
 *  escaped text, stored verbatim. */
function onPlainTextInput(event: Event) {
  compose.setBody((event.target as HTMLTextAreaElement).value);
}

/* Reactive toolbar state: the editor instance is shallow, so transactions
 * bump a tick to re-evaluate the active/can queries. */
const tick = ref(0);

const editorReady = computed(() => {
  void tick.value;
  return editor.value !== undefined && !compose.plainText;
});

function isActive(kind: string): boolean {
  void tick.value;
  return editor.value?.isActive(kind) ?? false;
}

function canUndo(): boolean {
  void tick.value;
  return editor.value?.can().undo() ?? false;
}

function run(command: (chain: ReturnType<NonNullable<typeof editor.value>["chain"]>) => unknown) {
  const instance = editor.value;
  if (!instance) return;
  command(instance.chain().focus());
  tick.value += 1;
}

/* ---- WP 5.2: the Link control ---- */

const linkInputVisible = ref(false);
const linkDraft = ref("");
const linkField = ref<HTMLInputElement | null>(null);

function openLinkInput() {
  linkInputVisible.value = true;
  linkDraft.value = "";
  requestAnimationFrame(() => linkField.value?.focus());
}

function cancelLink() {
  linkInputVisible.value = false;
  linkDraft.value = "";
}

function applyLink() {
  const href = linkDraft.value.trim();
  cancelLink();
  if (!/^https?:\/\//i.test(href)) return;
  const instance = editor.value;
  if (!instance) return;
  const { empty } = instance.state.selection;
  if (empty) {
    // No selection: insert the URL itself as the link text.
    const safe = href.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
    run((chain) => chain.insertContent(`<a href="${safe}">${safe}</a>`).run());
  } else {
    run((chain) => chain.extendMarkRange("link").setLink({ href }).run());
  }
}

function removeLink() {
  cancelLink();
  run((chain) => chain.extendMarkRange("link").unsetLink().run());
}

/* ---- WP 5.2: the Image control (data URIs only — they cannot phone home) ---- */

const imageInput = ref<HTMLInputElement | null>(null);
/** ≤1 MB per image, ≤4 MB total — deliberately the addon's inline caps. */
const IMAGE_MAX_BYTES = 1024 * 1024;
const IMAGE_TOTAL_MAX = 4 * 1024 * 1024;

function pickImage() {
  imageInput.value?.click();
}

async function onImagePicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ""; // re-picking the same file must fire change again
  if (!file) return;
  if (file.size > IMAGE_MAX_BYTES) {
    toast.err("Inline images stay under 1 MB — attach bigger ones instead.");
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength + compose.attachmentsTotal() > IMAGE_TOTAL_MAX) {
    toast.err("Inline images together stay under 4 MB.");
    return;
  }
  const mime = file.type.startsWith("image/") ? file.type : "image/png";
  let binaryString = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binaryString += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const dataUri = `data:${mime};base64,${btoa(binaryString)}`;
  run((chain) => chain.setImage({ src: dataUri, alt: file.name }).run());
}

/* ---- WP 5.1: the attachment row ---- */

const attachInput = ref<HTMLInputElement | null>(null);

function pickAttachments() {
  attachInput.value?.click();
}

async function onAttachmentsPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  if (!input.files?.length) return;
  await compose.addAttachments(input.files);
  input.value = "";
}

/* ---- saved indicator ---- */

const savedLabel = computed(() => {
  if (compose.saving) return "Saving…";
  if (compose.saveError) return "Not saved";
  if (compose.savedAt) return `Draft saved · ${clockTime(new Date(compose.savedAt).toISOString())}`;
  if (compose.draftId) return "Draft in your mailbox";
  return "";
});

const savedDot = computed(() =>
  compose.saving ? "status-warning" : compose.saveError ? "status-error" : "status-success",
);

/** Honest draft-only footer posture (when !compose.canSend): never claims
 *  "Saved to Drafts" before a save has actually happened. */
const draftFooterNote = computed(() => {
  if (compose.saving) return "Saving to Drafts · sending happens in Thunderbird";
  if (compose.saveError) return "Not saved · sending happens in Thunderbird";
  if (compose.savedAt) {
    return `Draft saved · ${clockTime(new Date(compose.savedAt).toISOString())} · sending happens in Thunderbird`;
  }
  return "Saves to Drafts · sending happens in Thunderbird";
});

function saveDraft() {
  void compose.save({ manual: true });
}

/** WP 7.1: the send indicator — replaces the plain "sending happens in
 *  Thunderbird" agate line wherever the probe passed. */
const sendLabel = computed(() => {
  if (compose.sendState === "sending") return "Sending…";
  if (compose.sendState === "failed") return "Send failed";
  if (compose.sendState === "sent" && compose.sentAt) {
    return `Sent · ${clockTime(new Date(compose.sentAt).toISOString())}`;
  }
  return "";
});

const sendDot = computed(() =>
  compose.sendState === "sending"
    ? "status-warning"
    : compose.sendState === "failed"
      ? "status-error"
      : "status-success",
);

function sendNow() {
  void compose.sendWithUndo();
}

function onFromChange(event: Event) {
  compose.from = (event.target as HTMLSelectElement).value;
  compose.markDirty();
}

function onSubjectInput(event: Event) {
  compose.subject = (event.target as HTMLInputElement).value;
  compose.markDirty();
}
</script>

<template>
  <Teleport to="body">
    <!-- Minimized floating pill (desktop): click anywhere to restore -->
    <div
      v-if="compose.open && compose.minimized"
      class="fixed bottom-4 right-5 z-50 hidden items-center gap-2 rounded-full border border-base-300 bg-base-100 py-2 pl-4 pr-2 shadow-[0_12px_36px_var(--sheet-shadow)] md:flex print:hidden"
      role="region"
      aria-label="Minimized draft"
    >
      <button
        type="button"
        class="flex min-w-0 max-w-[260px] items-center gap-2 text-left"
        title="Restore composer"
        @click="compose.toggleMinimized()"
      >
        <IconGlyph name="compose" :size="14" class="flex-none text-primary" />
        <span class="truncate text-[13px] font-semibold text-base-content">
          {{ compose.subject.trim() || compose.title }}
        </span>
        <span v-if="savedLabel" class="agate flex-none">{{ savedLabel }}</span>
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-xs btn-circle flex-none"
        title="Restore composer"
        aria-label="Restore composer"
        @click="compose.toggleMinimized()"
      >
        <IconGlyph name="chevron-down" :size="13" class="rotate-180" />
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-xs btn-circle flex-none"
        :title="compose.dirty ? 'Close — the draft saves first' : 'Close'"
        aria-label="Close composer"
        @click="compose.attemptClose()"
      >
        <IconGlyph name="close" :size="13" />
      </button>
    </div>

    <div
      ref="overlayRef"
      v-if="compose.open && !compose.minimized"
      class="compose-overlay fixed inset-0 z-50 flex flex-col items-stretch justify-end bg-[rgba(8,14,22,0.45)] flip-step print:hidden"
      :class="compose.expanded
        ? 'md:items-center md:justify-center md:bg-[rgba(8,14,22,0.35)] md:p-6'
        : 'md:pointer-events-none md:items-end md:justify-end md:bg-transparent md:px-5 md:pb-4 md:pt-6'"
      role="dialog"
      :aria-modal="compose.expanded ? 'true' : undefined"
      aria-label="Drafts composer"
      @click.self="compose.attemptClose()"
      @keydown="onSheetKeydown"
    >
      <div
        class="compose-sheet pointer-events-auto flex h-[100dvh] w-full flex-col overflow-hidden bg-base-100 md:rounded-2xl md:border md:border-base-300 md:shadow-[0_12px_32px_var(--sheet-shadow),0_24px_64px_var(--sheet-shadow)]"
        :class="compose.expanded
          ? 'md:h-[min(86vh,860px)] md:w-[min(92vw,920px)]'
          : 'md:h-auto md:max-h-[min(78vh,680px)] md:w-[min(580px,calc(100vw-2.5rem))]'"
      >
        <!-- head (part 3): what this sheet is + where the last save stands + window controls -->
        <header class="flex flex-none items-center gap-2 border-b border-base-300/60 pb-3 pl-[max(var(--inset),env(safe-area-inset-left))] pr-[max(var(--inset),env(safe-area-inset-right))] pt-[max(0.75rem,env(safe-area-inset-top))] md:px-[var(--inset)] md:py-3">
          <h2 class="text-[14px] font-semibold">{{ compose.title }}</h2>
          <span v-if="compose.mode !== 'new'" class="agate hidden min-w-0 truncate md:inline" :title="compose.targetSubject">
            {{ compose.targetSubject }}
          </span>
          <span v-if="savedLabel" class="ml-auto flex flex-none items-center gap-1.5" aria-live="polite">
            <span class="status" :class="savedDot" aria-hidden="true" />
            <span class="agate" :class="compose.saveError ? 'text-error' : ''">{{ savedLabel }}</span>
          </span>
          <div class="flex flex-none items-center gap-0.5" :class="savedLabel ? '' : 'ml-auto'">
            <button
              type="button"
              class="btn btn-ghost btn-xs btn-circle hidden md:inline-flex"
              title="Minimize composer"
              aria-label="Minimize composer"
              @click="compose.toggleMinimized()"
            >
              <IconGlyph name="chevron-down" :size="13" />
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs btn-circle hidden md:inline-flex"
              :title="compose.expanded ? 'Dock composer' : 'Expand composer'"
              :aria-label="compose.expanded ? 'Dock composer' : 'Expand composer'"
              @click="compose.toggleExpanded()"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path v-if="!compose.expanded" d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                <path v-else d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
              </svg>
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs btn-circle flex-none"
              :title="compose.dirty ? 'Close — the draft saves first' : 'Close'"
              aria-label="Close composer"
              @click="compose.attemptClose()"
            >
              <IconGlyph name="close" :size="13" />
            </button>
          </div>
        </header>

        <!-- fields: one boxed stack, one grammar — From / To / Cc / Bcc /
             Subject as stacked rows with inline labels. NO overflow-hidden
             here (review fix, CodeRabbit): the recipient fields' suggestion
             dropdowns are absolutely positioned BELOW their rows — the clip
             amputated them at the group's bottom edge. The rows paint no
             backgrounds, so the rounded corners stay clean without it (the
             sheet's own overflow-hidden still guards its corners). -->
        <div class="compose-fields flex flex-none flex-col px-[var(--inset)]">
          <div class="compose-field-row flex items-center gap-2 border-b border-base-300/70 transition-colors">
            <label class="w-12 flex-none text-[12.5px] text-base-content/65 transition-colors" for="compose-from">From</label>
            <select
              id="compose-from"
              class="compose-field-control h-11 w-full min-w-0 flex-1 border-0 bg-transparent pl-0 text-[13.5px] focus:outline-hidden"
              :value="compose.from"
              @change="onFromChange"
            >
              <option v-if="!identities.some((i) => i.email === compose.from)" :value="compose.from">
                {{ compose.from }}
              </option>
              <option v-for="identity in identities" :key="identity.email" :value="identity.email">
                {{ identity.label }}
              </option>
            </select>
          </div>

          <div class="compose-field-row flex items-start gap-2 border-b border-base-300/70 py-1 transition-colors">
            <label class="w-12 flex-none pt-[9px] text-[12.5px] text-base-content/65 transition-colors">To</label>
            <div class="flex min-w-0 flex-1 items-center gap-1">
              <RecipientField
                class="min-w-0 flex-1"
                :model-value="compose.to"
                aria-label="To recipients"
                placeholder="name@example.de"
                @change="(value) => { compose.to = value; compose.markDirty(); }"
                @pending="(value) => compose.setRecipientPending('to', value)"
              />
              <button
                v-if="!showCc && !showBcc"
                type="button"
                class="agate btn btn-ghost btn-xs h-7 flex-none px-1.5 text-base-content/65"
                aria-label="Show Cc field"
                @click="revealCc"
              >
                Cc
              </button>
              <button
                v-if="!showBcc"
                type="button"
                class="agate btn btn-ghost btn-xs h-7 flex-none px-1.5 text-base-content/65"
                aria-label="Show Bcc field"
                @click="revealBcc"
              >
                Bcc
              </button>
            </div>
          </div>

          <div v-if="showCc" class="compose-field-row flex items-start gap-2 border-b border-base-300/70 py-1 transition-colors">
            <label class="w-12 flex-none pt-[9px] text-[12.5px] text-base-content/65 transition-colors">Cc</label>
            <RecipientField
              class="min-w-0 flex-1"
              :model-value="compose.cc"
              aria-label="Cc recipients"
              placeholder="name@example.de"
              @change="(value) => { compose.cc = value; compose.markDirty(); }"
              @pending="(value) => compose.setRecipientPending('cc', value)"
            />
          </div>

          <div v-if="showBcc" class="compose-field-row flex items-start gap-2 border-b border-base-300/70 py-1 transition-colors">
            <label class="w-12 flex-none pt-[9px] text-[12.5px] text-base-content/65 transition-colors">Bcc</label>
            <RecipientField
              class="min-w-0 flex-1"
              :model-value="compose.bcc"
              aria-label="Bcc recipients"
              placeholder="name@example.de"
              @change="(value) => { compose.bcc = value; compose.markDirty(); }"
              @pending="(value) => compose.setRecipientPending('bcc', value)"
            />
          </div>

          <div class="compose-field-row flex items-center gap-2 border-b border-base-300/70 transition-colors">
            <label class="w-12 flex-none text-[12.5px] text-base-content/65 transition-colors" for="compose-subject">Subject</label>
            <input
              id="compose-subject"
              type="text"
              class="compose-field-control h-11 w-full min-w-0 flex-1 border-0 bg-transparent pl-0 text-[14px] placeholder:text-base-content/40 focus:outline-hidden"
              placeholder="Subject"
              :value="compose.subject"
              @input="onSubjectInput"
            />
          </div>
        </div>

        <!-- format bar: the things email needs (+ WP 5.2 link/image, WP 5.3
             plain-text mode; the format locks at first save) -->
        <div class="flex flex-none flex-wrap items-center gap-0.5 px-[var(--inset)] py-1.5">
          <template v-if="!compose.plainText">
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0 font-semibold"
              :class="isActive('bold') ? 'bg-base-300 text-base-content' : 'text-base-content/70'"
              :disabled="!editorReady"
              title="Bold (Ctrl+B)"
              aria-label="Bold"
              @click="run((chain) => chain.toggleBold().run())"
            >
              B
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0 font-semibold italic"
              :class="isActive('italic') ? 'bg-base-300 text-base-content' : 'text-base-content/70'"
              :disabled="!editorReady"
              title="Italic (Ctrl+I)"
              aria-label="Italic"
              @click="run((chain) => chain.toggleItalic().run())"
            >
              I
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0"
              :class="isActive('bulletList') ? 'bg-base-300 text-base-content' : 'text-base-content/70'"
              :disabled="!editorReady"
              title="Bullet list"
              aria-label="Bullet list"
              @click="run((chain) => chain.toggleBulletList().run())"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
                <path d="M9 6.5h11M9 12h11M9 17.5h11" />
                <circle cx="5" cy="6.5" r="1.1" fill="currentColor" stroke="none" />
                <circle cx="5" cy="12" r="1.1" fill="currentColor" stroke="none" />
                <circle cx="5" cy="17.5" r="1.1" fill="currentColor" stroke="none" />
              </svg>
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0"
              :class="isActive('orderedList') ? 'bg-base-300 text-base-content' : 'text-base-content/70'"
              :disabled="!editorReady"
              title="Numbered list"
              aria-label="Numbered list"
              @click="run((chain) => chain.toggleOrderedList().run())"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
                <path d="M10 6.5h10M10 12h10M10 17.5h10" />
                <path d="M4 6h1.4v3M4 10.5h2M4 13.5h1.5a1 1 0 0 1 0 2H5a1 1 0 0 0 0 2h1.5" />
              </svg>
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0"
              :class="isActive('blockquote') ? 'bg-base-300 text-base-content' : 'text-base-content/70'"
              :disabled="!editorReady"
              title="Quote"
              aria-label="Quote"
              @click="run((chain) => chain.toggleBlockquote().run())"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M8 6.5c-2.5 1-4 3-4 6V18h5v-5H6c0-2 .8-3.4 2-4.2z" />
                <path d="M19 6.5c-2.5 1-4 3-4 6V18h5v-5h-3c0-2 .8-3.4 2-4.2z" />
              </svg>
            </button>
            <!-- WP 5.2: link (selection → inline https?-only input) -->
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0"
              :class="isActive('link') ? 'bg-base-300 text-base-content' : 'text-base-content/70'"
              :disabled="!editorReady"
              title="Link (https-only)"
              aria-label="Insert link"
              @click="linkInputVisible ? cancelLink() : openLinkInput()"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10 14a4.5 4.5 0 0 0 6.4 0l2.5-2.5a4.5 4.5 0 1 0-6.4-6.4L11 6.6" />
                <path d="M14 10a4.5 4.5 0 0 0-6.4 0L5.1 12.5a4.5 4.5 0 1 0 6.4 6.4l1.5-1.4" />
              </svg>
            </button>
            <!-- WP 5.2: inline image (data URI, ≤1 MB) -->
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0"
              :disabled="!editorReady"
              title="Insert image (data URI — never a remote fetch)"
              aria-label="Insert image"
              @click="pickImage"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3.5" y="5" width="17" height="14" rx="1.5" />
                <circle cx="9" cy="10" r="1.8" />
                <path d="m6 18.5 4.8-4.8a1.2 1.2 0 0 1 1.7 0l2.3 2.3" />
                <path d="m13.5 14.5 2-2a1.2 1.2 0 0 1 1.7 0l3.3 3.3" />
              </svg>
            </button>
            <input ref="imageInput" type="file" accept="image/*" class="hidden" @change="onImagePicked" />
            <!-- the inline link input (Esc cancels) -->
            <span v-if="linkInputVisible" class="ml-1 flex items-center gap-1">
              <input
                ref="linkField"
                v-model="linkDraft"
                type="url"
                class="input input-ghost input-xs h-6 min-h-6 w-48 border border-base-300 px-1 text-[12px]"
                placeholder="https://…"
                aria-label="Link URL (https only)"
                @keydown.enter.prevent="applyLink"
                @keydown.escape.prevent="cancelLink"
              />
              <button type="button" class="btn btn-primary btn-xs btn-circle" :disabled="!linkDraft.trim()" aria-label="Apply link" @click.prevent="applyLink">
                <IconGlyph name="check" :size="11" />
              </button>
              <button type="button" class="btn btn-ghost btn-xs btn-circle" aria-label="Cancel link" @click.prevent="cancelLink">
                <IconGlyph name="close" :size="11" />
              </button>
              <button v-if="isActive('link')" type="button" class="btn btn-ghost btn-xs" aria-label="Remove link" @click.prevent="removeLink">
                Remove
              </button>
            </span>
            <button
              type="button"
              class="btn btn-ghost btn-xs h-7 w-7 p-0"
              :disabled="!editorReady || !canUndo()"
              title="Undo (Ctrl+Z)"
              aria-label="Undo"
              @click="run((chain) => chain.undo().run())"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M8.5 5.5 4 10l4.5 4.5" />
                <path d="M4 10h10a6 6 0 0 1 6 6v1.5" />
              </svg>
            </button>
          </template>
          <span v-else class="agate px-1" aria-hidden="true">Plain text — no formatting</span>
          <!-- WP 5.3: the format toggle — a segmented pill, locked once the
               draft exists, never offered on reply/forward (they quote HTML) -->
          <div
            v-if="compose.mode === 'new' || compose.mode === 'draft'"
            class="ml-auto hidden items-center rounded-full border border-base-300 p-0.5 md:flex"
            :class="compose.draftId ? 'opacity-45' : ''"
            :title="compose.draftId ? 'Format is fixed at first save' : 'Compose this draft in plain text'"
          >
            <button
              type="button"
              class="rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors"
              :class="!compose.plainText ? 'bg-primary/12 font-semibold text-primary' : 'text-base-content/65'"
              :disabled="Boolean(compose.draftId)"
              aria-label="Rich text mode"
              :aria-pressed="!compose.plainText"
              @click="if (compose.plainText) { compose.plainText = false; compose.markDirty(); }"
            >
              Rich
            </button>
            <button
              type="button"
              class="rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors"
              :class="compose.plainText ? 'bg-primary/12 font-semibold text-primary' : 'text-base-content/65'"
              :disabled="Boolean(compose.draftId)"
              aria-label="Plain-text mode"
              :aria-pressed="compose.plainText"
              @click="if (!compose.plainText) { compose.plainText = true; compose.markDirty(); }"
            >
              Plain
            </button>
          </div>
          <span
            v-if="compose.mode === 'forward' && !compose.plainText && compose.attachments.length === 0 && !compose.attachmentsLoading"
            class="agate ml-auto hidden xl:inline"
          >
            Forwarded attachments are not copied — Thunderbird does that on send
          </span>
        </div>

        <!-- the writing surface (WP 5.3: plain mode = an honest textarea) -->
        <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[var(--inset)]">
          <textarea
            v-if="compose.plainText"
            class="h-full min-h-[240px] w-full resize-none border-0 bg-transparent py-3 font-mono text-[13.5px] leading-[1.6] text-base-content outline-none"
            aria-label="Message body (plain text)"
            spellcheck="true"
            :value="compose.body"
            @input="onPlainTextInput"
            @blur="compose.flushOnBlur()"
          />
          <EditorContent v-else :editor="editor" class="compose-editor" />
        </div>

        <!-- reply: the original, for reference (Thunderbird builds the quote
             at save time; forwards carry theirs inside the editor) -->
        <details
          v-if="compose.mode === 'reply' || compose.mode === 'replyAll'"
          class="group flex-none border-t border-base-300"
        >
          <summary class="flex cursor-pointer list-none items-center gap-2 px-4 py-1.5 transition-colors hover:bg-base-300/40">
            <IconGlyph name="chevron-down" :size="12" class="text-base-content/55 transition-transform group-open:rotate-180" />
            <span class="agate font-semibold uppercase tracking-[0.06em]">Original message</span>
            <span class="agate min-w-0 truncate">{{ compose.targetAuthor }} · {{ compose.targetSubject }}</span>
          </summary>
          <div
            class="compose-original register-prose max-h-[220px] overflow-y-auto border-t border-base-300 px-[var(--inset)] py-3"
            v-html="sanitizedOriginal"
          />
        </details>

        <!-- WP 5.1: the attachment row — what the editor lists is what the
             draft stores -->
        <div
          v-if="compose.attachments.length > 0 || compose.attachmentsLoading"
          class="flex flex-none flex-col gap-1 border-t border-base-300 px-[var(--inset)] py-2"
        >
          <p v-if="compose.attachmentsLoading" class="agate" role="status">
            Copying the original's attachments…
          </p>
          <div
            v-for="attachment in compose.attachments"
            :key="attachment.name"
            class="group flex items-center gap-2 text-[12.5px]"
          >
            <IconGlyph name="paperclip" :size="13" class="flex-none text-base-content/55" />
            <span class="min-w-0 flex-1 truncate font-medium">{{ attachment.name }}</span>
            <span class="agate flex-none">{{ byteSize(Math.floor((attachment.content.length * 3) / 4)) }}</span>
            <button
              type="button"
              class="btn btn-ghost btn-xs btn-circle flex-none"
              :aria-label="`Remove attachment ${attachment.name}`"
              @click="compose.removeAttachment(attachment.name)"
            >
              <IconGlyph name="close" :size="12" />
            </button>
          </div>
          <p v-if="compose.attachments.length > 0" class="agate text-base-content/65">
            Attachments ride every save — up to 20 MB in total.
          </p>
        </div>

        <!-- footer (part 3): the honest note on its own line, the primary
             action bottom-LEFT, then the quiet attach/discard glyphs -->
        <footer class="flex flex-none flex-col gap-2 border-t border-base-300 pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(var(--inset),env(safe-area-inset-left))] pr-[max(var(--inset),env(safe-area-inset-right))] pt-3 md:px-[var(--inset)] md:py-3">
          <template v-if="compose.canSend">
            <p v-if="sendLabel" class="agate flex items-center gap-1.5" aria-live="polite">
              <span class="status" :class="sendDot" aria-hidden="true" />
              <span :class="compose.sendState === 'failed' ? 'text-error' : ''">
                {{ compose.sendState === "failed" && compose.sendError ? compose.sendError : sendLabel }}
              </span>
            </p>
            <p v-else-if="compose.mode === 'reply' || compose.mode === 'replyAll'" class="agate flex items-center gap-1.5">
              <IconGlyph name="alert" :size="12" class="flex-none text-base-content/55" />
              Sending a reply this way loses the threading headers (In-Reply-To) until the addon's reply tool is restored.
            </p>
            <p v-else class="agate flex items-center gap-1.5">
              <IconGlyph name="mail" :size="12" class="flex-none text-base-content/55" />
              Sending hands the message to Thunderbird's outbox — the Sent copy is the durable one.
            </p>
          </template>
          <p v-else class="agate flex items-center gap-1.5" aria-live="polite">
            <IconGlyph name="mail" :size="12" class="flex-none text-base-content/55" />
            <span :class="compose.saveError ? 'text-error' : ''">{{ draftFooterNote }}</span>
          </p>

          <div class="flex flex-wrap items-center gap-1.5">
            <button
              v-if="compose.canSend"
              type="button"
              class="btn btn-primary btn-sm h-9 gap-1.5 px-4"
              :disabled="compose.sendState === 'sending'"
              @click="sendNow"
            >
              <IconGlyph :name="compose.sendState === 'sending' ? 'refresh' : compose.sendState === 'sent' ? 'check' : 'forward'" :size="14" :class="compose.sendState === 'sending' ? 'animate-spin' : ''" />
              {{ compose.sendState === "sent" ? "Sent" : "Send" }}
            </button>
            <button
              v-if="compose.canSend"
              type="button"
              class="btn btn-ghost btn-sm h-9 gap-1.5 px-3 text-base-content/75"
              :disabled="compose.saving || compose.sendState === 'sending'"
              @click="saveDraft"
            >
              <IconGlyph :name="compose.saving ? 'refresh' : 'check'" :size="14" :class="compose.saving ? 'animate-spin' : ''" />
              Save draft
            </button>
            <button
              v-else
              type="button"
              class="btn btn-primary btn-sm h-9 gap-1.5 px-4"
              :disabled="compose.saving"
              @click="saveDraft"
            >
              <IconGlyph :name="compose.saving ? 'refresh' : 'check'" :size="14" :class="compose.saving ? 'animate-spin' : ''" />
              Save draft
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm h-9 gap-1 px-2 text-base-content/70"
              title="Attach files (up to 20 MB in total)"
              aria-label="Attach files"
              @click="pickAttachments"
            >
              <IconGlyph name="paperclip" :size="15" />
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm h-9 gap-1 px-2 text-base-content/70 transition-colors hover:text-error"
              :title="compose.draftId ? 'Move this draft to Trash' : 'Close without saving'"
              :aria-label="compose.draftId ? 'Move this draft to Trash' : 'Discard draft'"
              data-testid="discard-draft"
              @click="compose.confirmDiscard()"
            >
              <IconGlyph name="trash" :size="15" />
            </button>
            <input ref="attachInput" type="file" multiple class="hidden" @change="onAttachmentsPicked" />
            <!-- the phone's format control (one honest text button) -->
            <button
              v-if="compose.mode === 'new' || compose.mode === 'draft'"
              type="button"
              class="btn btn-ghost btn-sm h-9 gap-1 px-2 text-base-content/70 md:hidden"
              :disabled="Boolean(compose.draftId)"
              :aria-pressed="compose.plainText"
              :title="compose.draftId ? 'Format is fixed at first save' : compose.plainText ? 'Switch this draft to rich text' : 'Compose this draft in plain text'"
              @click="compose.plainText = !compose.plainText; compose.markDirty()"
            >
              {{ compose.plainText ? "Rich text" : "Plain text" }}
            </button>
          </div>
        </footer>
      </div>

      <!-- nested confirm: discard / close-unsaved -->
      <div
        v-if="compose.confirm"
        class="fixed inset-0 z-[60] flex items-center justify-center bg-[rgba(8,14,22,0.35)] p-4"
        role="alertdialog"
        aria-modal="true"
        :aria-label="compose.confirm === 'discard' ? 'Discard draft' : compose.confirm === 'conflict' ? 'Draft conflict' : compose.closeReason === 'edits' ? 'Unsaved edits' : 'Draft not saved'"
        @click.self="compose.cancelConfirm()"
      >
        <div class="w-full max-w-[380px] rounded-field border border-base-300 bg-base-100 p-4 shadow-[0_16px_48px_var(--sheet-shadow)]">
          <template v-if="compose.confirm === 'discard'">
            <h3 class="text-[13px] font-semibold">Discard this draft?</h3>
            <p class="mt-1 text-[12.5px] leading-snug text-base-content/70">
              {{
                compose.draftId
                  ? "The saved copy moves to Trash — Thunderbird can still recover it there."
                  : "Nothing has been saved yet; closing loses what you typed."
              }}
            </p>
            <div class="mt-3 flex justify-end gap-2">
              <button type="button" class="btn btn-ghost btn-sm" @click="compose.cancelConfirm()">Keep editing</button>
              <button type="button" class="btn btn-error btn-sm" data-confirm-primary @click="compose.discard()">
                {{ compose.draftId ? "Move to Trash" : "Discard" }}
              </button>
            </div>
          </template>
          <template v-else-if="compose.confirm === 'conflict'">
            <!-- WP 2.17: the autosave probe found a newer Thunderbird copy -->
            <h3 class="text-[13px] font-semibold">This draft changed in Thunderbird</h3>
            <p class="mt-1 text-[12.5px] leading-snug text-base-content/70">
              The copy in Thunderbird is not the version this sheet opened with. Whose text wins?
            </p>
            <div class="mt-3 flex flex-wrap justify-end gap-2">
              <button type="button" class="btn btn-ghost btn-sm" @click="compose.cancelConfirm()">Keep editing</button>
              <button
                type="button"
                class="btn btn-neutral btn-sm"
                data-testid="conflict-keep"
                data-confirm-primary
                @click="compose.keepServerDraft()"
              >
                Keep the Thunderbird version
              </button>
              <button
                type="button"
                class="btn btn-warning btn-sm"
                data-testid="conflict-overwrite"
                @click="compose.overwriteConflict()"
              >
                Overwrite with your version
              </button>
            </div>
          </template>
          <template v-else>
            <h3 class="text-[13px] font-semibold">{{ compose.closeReason === "edits" ? "Unsaved edits" : "Draft not saved" }}</h3>
            <p class="mt-1 text-[12.5px] leading-snug text-base-content/70">
              {{
                compose.closeReason === "edits"
                  ? "Some recipient text is not part of the draft yet — closing loses it."
                  : "The last save failed — the mailbox does not have your latest text. Close anyway?"
              }}
            </p>
            <div class="mt-3 flex justify-end gap-2">
              <button type="button" class="btn btn-ghost btn-sm" @click="compose.cancelConfirm()">Keep editing</button>
              <button type="button" class="btn btn-neutral btn-sm" data-confirm-primary @click="compose.close()">Close without saving</button>
            </div>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* Unified focus-within hairline across the composer field stack: replaces
 * the global unlayered :focus-visible box on field inputs/selects with a
 * clear 2px primary bottom accent across the full row, while buttons and
 * recipient chips retain their normal :focus-visible ring. */
.compose-field-row:focus-within {
  border-bottom-color: var(--color-primary);
  box-shadow: inset 0 -1px 0 0 var(--color-primary);
}

.compose-field-row:focus-within > label {
  color: var(--color-primary);
}

.compose-field-control:focus,
.compose-field-control:focus-visible {
  outline: none;
}
</style>
