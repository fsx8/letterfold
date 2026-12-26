<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import IconGlyph from "./IconGlyph.vue";
import InitialAvatar from "./ui/InitialAvatar.vue";
import { groupCount } from "../composables/format";
import { useDelayedFlag } from "../composables/pending";
import { downloadVcard } from "../composables/vcard";
import { useComposeStore } from "../stores/compose";
import { useContactsStore } from "../stores/contacts";
import { useMailStore } from "../stores/mail";
import { useUiStore } from "../stores/ui";

const contacts = useContactsStore();
const mail = useMailStore();
const ui = useUiStore();
const compose = useComposeStore();

/* The pending vocabulary (composables/pending.ts): the first-page
 * skeleton and the contact-card skeleton are earned, the re-search line
 * rides the head bar in the tally's slot, and the load-more footer line
 * is delayed like the register's. */
const listPending = useDelayedFlag(() => contacts.loading && contacts.contacts.length === 0);
const searchPending = useDelayedFlag(() => contacts.loading && contacts.contacts.length > 0);
const detailPending = useDelayedFlag(() => contacts.detailLoading);
const appendingPending = useDelayedFlag(() => contacts.appending);

const searchInput = ref<HTMLInputElement | null>(null);
let debounce: ReturnType<typeof setTimeout> | null = null;

onMounted(() => {
  void contacts.load();
});

onBeforeUnmount(() => {
  if (debounce) clearTimeout(debounce);
});

function onSearchInput(event: Event) {
  const value = (event.target as HTMLInputElement).value;
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(() => void contacts.search(value, 0), 250);
}

function clearSearch() {
  contacts.query = "";
  void contacts.search("", 0);
  searchInput.value?.focus();
}

/* ---- WP 2.18: the A–Z jump — a client-side view over the LOADED page;
 *  the honest note points at the search field for everything beyond it. ---- */

const initialFilter = ref<string | null>(null);

watch(
  () => contacts.activeBook,
  () => {
    initialFilter.value = null;
  },
);

/** Review #25: the index shows the WHOLE alphabet — absent letters muted
 *  (an index, not a scratch pad of the letters that happen to exist). */
const ALPHABET = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

function contactSortKey(contact: { displayName: string; email: string }): string {
  return contact.displayName.trim() || contact.email.trim();
}

function contactInitial(contact: { displayName: string; email: string }): string {
  return contactSortKey(contact).charAt(0).toUpperCase();
}

/** Deterministic hue index 0–5 for InitialAvatar (--acct-0..5), keyed on
 *  email (falling back to id) so each contact keeps a stable tint. */
function contactHue(contact: { email?: string; id: string }): number {
  const seed = (contact.email || contact.id).toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 6;
}

const availableInitials = computed(() => {
  const set = new Set<string>();
  for (const contact of contacts.contacts) {
    const initial = contactInitial(contact);
    if (initial) set.add(initial);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
});

const sortedContacts = computed(() =>
  [...contacts.contacts].sort((a, b) =>
    contactSortKey(a).localeCompare(contactSortKey(b), undefined, { sensitivity: "base" }),
  ),
);

const visibleContacts = computed(() => {
  const list = sortedContacts.value;
  if (!initialFilter.value) return list;
  return list.filter((c) => contactInitial(c) === initialFilter.value);
});

function toggleInitial(initial: string) {
  initialFilter.value = initialFilter.value === initial ? null : initial;
}

/* ---- WP 2.18: card actions ---- */

function backToList() {
  contacts.selectedId = null;
}

function birthdayLabel(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long" }).format(date);
}

/* ---- Stage 2: contact → mail integration ---- */

/** Jump into the register with this contact's address as a from: query. */
function showMail() {
  const detail = contacts.selectedDetail;
  if (!detail) return;
  const email = detail.emails[0]?.value || detail.email;
  if (!email || !email.includes("@")) return;
  ui.openView("mail");
  mail.setSearchText(`from:"${email}"`);
}

/** WP 2.18: every record from this contact's domain. */
function searchDomain() {
  const detail = contacts.selectedDetail;
  if (!detail) return;
  const email = detail.emails[0]?.value || detail.email;
  const domain = email.split("@")[1]?.trim();
  if (!domain) return;
  ui.openView("mail");
  mail.setSearchText(`participant:@${domain}`);
}

/** The domain shortcut's label/target (null when there is none). */
const domainOf = computed<string | null>(() => {
  const detail = contacts.selectedDetail;
  if (!detail) return null;
  const email = detail.emails[0]?.value || detail.email;
  const domain = email.split("@")[1]?.trim();
  return domain || null;
});

/** WP 2.18: a new draft addressed to the contact (probe-gated Send as ever). */
function composeTo() {
  const detail = contacts.selectedDetail;
  if (!detail) return;
  const email = detail.emails[0]?.value || detail.email;
  if (!email) return;
  compose.openTo({ name: detail.displayName, email });
}
</script>

<template>
  <section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Contacts">
    <!-- page head -->
    <div class="flex min-h-12 flex-none flex-wrap items-center gap-2.5 border-b border-base-300 px-[var(--inset)] py-2">
      <h2 class="flex-none text-[18px] font-semibold tracking-[-0.01em]">Contacts</h2>
      <!-- the re-search line rides the tally's slot (nothing inside the
           300 ms window) -->
      <span v-if="searchPending" class="pending-line flex-none" role="status" data-testid="contacts-pending">
        Searching the books…
      </span>
      <span v-else-if="!contacts.loading" class="agate flex-none">{{ groupCount(contacts.totalKnown) }}</span>
      <!-- min-w-0 + flex-1: the field yields to narrow phones instead of
           pushing the head past the viewport (review #1 discipline) -->
      <div class="relative ml-auto w-full max-w-[300px] min-w-0 flex-1 sm:flex-none">
        <label class="search-pill flex h-8 w-full items-center gap-1 rounded-full border border-base-300/80 bg-base-200/70 pl-2.5 pr-1 transition-colors duration-[160ms]">
          <IconGlyph
            name="search"
            :size="14"
            class="pointer-events-none text-base-content/55"
          />
          <input
            ref="searchInput"
            type="search"
            class="search-input min-w-0 grow bg-transparent px-1 text-[12.5px] placeholder:text-base-content/65"
            placeholder="Search name, address, organization…"
            aria-label="Search contacts"
            :value="contacts.query"
            @input="onSearchInput"
            @keydown.escape="clearSearch"
          />
          <button
            v-if="contacts.query"
            type="button"
            class="btn btn-ghost btn-xs btn-circle"
            aria-label="Clear contact search"
            @click="clearSearch"
          >
            <IconGlyph name="close" :size="12" />
          </button>
        </label>
      </div>
    </div>

    <div class="flex min-h-0 flex-1 flex-col">
      <!-- WP 2.18: address-book chips + the A–Z jump (client-side views
           over the loaded page; the search field covers everything beyond) -->
      <div
        v-if="contacts.books.length > 1 || availableInitials.length > 0"
        class="flex flex-none flex-wrap items-center gap-x-1.5 gap-y-1.5 border-b border-base-300 px-[var(--inset)] py-2"
      >
        <button
          v-if="contacts.books.length > 1"
          type="button"
          class="inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-[12px] leading-none transition-colors duration-[160ms]"
          :class="contacts.activeBook === null ? 'bg-primary/10 font-semibold text-primary' : 'text-base-content/70 hover:bg-base-200/80 hover:text-base-content'"
          :aria-pressed="contacts.activeBook === null"
          @click="contacts.setBook(null)"
        >
          All books
        </button>
        <button
          v-for="book in contacts.books"
          v-show="contacts.books.length > 1"
          :key="book.id"
          type="button"
          class="inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-[12px] leading-none transition-colors duration-[160ms]"
          :class="contacts.activeBook === book.id ? 'bg-primary/10 font-semibold text-primary' : 'text-base-content/70 hover:bg-base-200/80 hover:text-base-content'"
          :aria-pressed="contacts.activeBook === book.id"
          :title="book.name"
          @click="contacts.setBook(book.id)"
        >
          {{ book.name }}
        </button>
        <span v-if="contacts.books.length > 1 && availableInitials.length > 0" class="mx-1 h-4 w-px bg-base-300 max-sm:hidden" aria-hidden="true" />
        <!-- review #25: the full alphabet — present letters jump, absent
             letters sit muted. Round-2 finding 4: below sm the letters take
             their OWN full-width line (26 narrow cells stay on one row and
             keep the ≥44 px touch ring); on sm+ they expand to crisp pills. -->
        <div class="order-last flex w-full items-center justify-between sm:order-none sm:w-auto sm:flex-wrap sm:justify-start sm:gap-0.5">
          <button
            v-for="letter in ALPHABET"
            :key="letter"
            type="button"
            class="inline-flex h-7 w-[13px] cursor-pointer items-center justify-center rounded-md text-[12px] leading-none tabular transition-colors duration-[160ms] touch-target [--hit-inset:-8px] sm:w-[22px]"
            :class="initialFilter === letter
              ? 'bg-primary/10 font-semibold text-primary'
              : availableInitials.includes(letter)
                ? 'font-medium text-base-content/75 hover:bg-base-200/80 hover:text-base-content'
                : 'pointer-events-none text-base-content/35'"
            :aria-pressed="initialFilter === letter"
            :aria-label="availableInitials.includes(letter) ? `Jump to names starting with ${letter}` : `No loaded name starts with ${letter}`"
            :aria-disabled="!availableInitials.includes(letter)"
            :tabindex="availableInitials.includes(letter) ? 0 : -1"
            @click="availableInitials.includes(letter) && toggleInitial(letter)"
          >
            {{ letter }}
          </button>
        </div>
        <span
          v-if="initialFilter"
          class="agate ml-auto flex-none text-base-content/65"
          role="note"
          data-testid="initial-note"
        >
          Jump filters the loaded page — type to search everything.
        </span>
      </div>

      <div class="flex min-h-0 flex-1">
      <!-- the contacts register page -->
      <div
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain md:w-[320px] md:flex-none lg:w-[380px]"
        :class="contacts.selectedId ? 'max-md:hidden' : ''"
      >
        <!-- loading skeleton: immediate when switching address books/queries,
             delayed 300 ms on cold boot -->
        <div
          v-if="(contacts.switching && contacts.loading) || (listPending && contacts.contacts.length === 0)"
          class="space-y-2.5 px-3 py-3"
          aria-hidden="true"
          data-testid="contacts-skeleton"
        >
          <div v-for="i in 8" :key="i" class="flex items-center gap-3 px-1.5 py-1.5">
            <div class="skeleton h-[34px] w-[34px] flex-none rounded-full" />
            <div class="space-y-1.5" :style="{ width: `${40 + ((i * 11) % 35)}%` }">
              <div class="skeleton h-3 w-full" />
              <div class="skeleton h-2.5 w-3/4" />
            </div>
          </div>
          <span class="sr-only">Loading contacts…</span>
        </div>

        <!-- error -->
        <div v-else-if="contacts.error && contacts.contacts.length === 0" class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <IconGlyph name="alert" :size="26" class="text-base-content/55" />
          <p class="max-w-[36ch] text-[13px] text-base-content/70">{{ contacts.error }}</p>
          <button class="btn btn-neutral btn-sm" @click="contacts.load()">
            Try again
          </button>
        </div>

        <!-- empty -->
        <div v-else-if="!contacts.loading && contacts.contacts.length === 0" class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <IconGlyph name="people" :size="26" class="text-base-content/55" />
          <p class="text-[13px] font-semibold">
            {{ contacts.query ? "No contact matches your search" : "The address books are empty" }}
          </p>
          <p v-if="contacts.query" class="max-w-[34ch] text-[12.5px] text-base-content/65">
            Fewer words match more — the search covers names, addresses and organizations.
          </p>
          <button
            v-if="contacts.query"
            class="btn btn-outline btn-sm text-base-content/70"
            @click="clearSearch"
          >
            Clear search
          </button>
        </div>

        <!-- rows (rule-free list rhythm matching the message list) -->
        <div v-else-if="visibleContacts.length > 0" role="listbox" aria-label="Contacts" class="space-y-0.5 px-2 py-2">
          <button
            v-for="contact in visibleContacts"
            :key="contact.id"
            type="button"
            class="grid w-full cursor-pointer grid-cols-[34px_1fr] items-center gap-x-3 rounded-lg px-2.5 py-2 text-left transition-colors duration-[160ms]"
            :class="contacts.selectedId === contact.id ? 'bg-primary/10' : 'hover:bg-base-200/70'"
            role="option"
            :aria-selected="contacts.selectedId === contact.id"
            @click="contacts.select(contact.id)"
          >
            <InitialAvatar
              :name="contact.displayName || contact.email || '?'"
              :hue="contactHue(contact)"
              size="md"
            />
            <span class="min-w-0">
              <span class="block truncate text-[13.5px] font-semibold leading-snug">
                {{ contact.displayName || contact.email || "—" }}
              </span>
              <span class="block truncate agate">
                {{ contact.email || "—" }}<template v-if="contact.organization"> · {{ contact.organization }}</template>
              </span>
            </span>
          </button>

          <!-- pagination foot -->
          <div v-if="contacts.contacts.length > 0" class="px-3 pb-4 pt-2 text-center">
            <p v-if="appendingPending" class="pending-line" role="status" data-testid="contacts-foot-pending">Filing more contacts…</p>
            <button
              v-else-if="contacts.hasMore"
              class="btn btn-outline btn-sm text-base-content/70"
              @click="contacts.loadMore()"
            >
              Load more
            </button>
          </div>
        </div>

        <!-- A–Z jump narrowed the page to nothing -->
        <div v-else class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <IconGlyph name="people" :size="26" class="text-base-content/55" />
          <p class="text-[13px] font-semibold">No loaded contact starts with “{{ initialFilter }}”</p>
          <button class="btn btn-outline btn-sm text-base-content/70" @click="initialFilter = null">
            Clear the jump
          </button>
        </div>
      </div>

      <!-- the contact card -->
      <div
        class="min-h-0 w-full overflow-y-auto md:flex-1 md:border-l md:border-base-300"
        :class="contacts.selectedId ? '' : 'max-md:hidden md:flex'"
      >
        <!-- phone back row -->
        <div v-if="contacts.selectedId" class="flex h-11 items-center gap-1 border-b border-base-300 px-2 md:hidden">
          <button
            type="button"
            class="btn btn-ghost btn-sm gap-1 px-2"
            @click="backToList"
          >
            <IconGlyph name="arrow-left" :size="14" /> Contacts
          </button>
        </div>

        <!-- the contact card skeleton (delayed: earned past 300 ms) -->
        <div v-if="detailPending" class="max-w-[600px] space-y-4 p-5 md:p-6" aria-hidden="true" data-testid="contact-detail-skeleton">
          <div class="flex items-center gap-3.5">
            <div class="skeleton h-11 w-11 rounded-full" />
            <div class="space-y-2">
              <div class="skeleton h-4 w-44" />
              <div class="skeleton h-3 w-32" />
            </div>
          </div>
          <div class="space-y-2.5 pt-3">
            <div class="skeleton h-3 w-2/3" />
            <div class="skeleton h-3 w-1/2" />
          </div>
        </div>

        <div v-else-if="contacts.detailError" class="p-6">
          <p class="text-[13px] text-base-content/70">{{ contacts.detailError }}</p>
        </div>

        <div v-else-if="contacts.selectedDetail" class="p-4 md:p-6">
          <article class="record-sheet max-w-[600px] rounded-[var(--radius-box)] border border-base-300/80 px-5 py-5 sm:px-6">
            <div class="flex items-center gap-3.5">
              <InitialAvatar
                :name="contacts.selectedDetail.displayName || contacts.selectedDetail.email || '?'"
                :hue="contactHue(contacts.selectedDetail)"
                size="lg"
              />
              <div class="min-w-0">
                <h2 class="truncate text-[18px] font-semibold leading-snug tracking-[-0.01em]">
                  {{ contacts.selectedDetail.displayName || contacts.selectedDetail.email || "—" }}
                </h2>
                <p v-if="contacts.selectedDetail.organization || contacts.selectedDetail.title" class="mt-0.5 truncate text-[12.5px] text-base-content/70">
                  <template v-if="contacts.selectedDetail.title">{{ contacts.selectedDetail.title }}<template v-if="contacts.selectedDetail.organization">, </template></template>
                  {{ contacts.selectedDetail.organization }}
                </p>
              </div>
            </div>

            <hr class="my-4 border-base-300/80" />

            <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-2">
              <template v-for="line in contacts.selectedDetail.emails" :key="`e-${line.value}`">
                <dt class="w-16 text-right agate">{{ line.type }}</dt>
                <dd class="min-w-0 truncate select-text text-[13px]">{{ line.value }}</dd>
              </template>
              <template v-for="line in contacts.selectedDetail.phones" :key="`p-${line.value}`">
                <dt class="w-16 text-right agate">{{ line.type }}</dt>
                <dd class="min-w-0 truncate select-text text-[13px] tabular">{{ line.value }}</dd>
              </template>
              <template v-for="line in contacts.selectedDetail.addresses" :key="`a-${line.value}`">
                <dt class="w-16 text-right agate">{{ line.type }}</dt>
                <dd class="select-text text-[13px]">{{ line.value }}</dd>
              </template>
              <template v-if="contacts.selectedDetail.birthday">
                <dt class="w-16 text-right agate">Birthday</dt>
                <dd class="select-text text-[13px] tabular">{{ birthdayLabel(contacts.selectedDetail.birthday) }}</dd>
              </template>
            </dl>

            <p v-if="contacts.selectedDetail.note" class="mt-4 border-t border-base-300/80 pt-3.5 text-[12.5px] leading-relaxed text-base-content/75">
              {{ contacts.selectedDetail.note }}
            </p>

            <div class="mt-5 flex flex-wrap items-center gap-2 border-t border-base-300/80 pt-3.5">
              <!-- the full-width line above the buttons: a long book name
                   must never wrap three lines inside the squeezed flex box -->
              <span class="agate w-full min-w-0 truncate sm:w-auto sm:max-w-[60%] sm:flex-1" :title="contacts.selectedDetail.addressBookName">In {{ contacts.selectedDetail.addressBookName }}</span>
              <!-- WP 2.18: compose-to (the sheet's Send stays probe-gated) -->
              <button
                v-if="compose.entryVisible && (contacts.selectedDetail.emails.length > 0 || contacts.selectedDetail.email)"
                type="button"
                class="btn btn-outline btn-sm h-7 gap-1 px-2.5"
                title="New draft addressed to this contact"
                data-testid="compose-to"
                @click="composeTo"
              >
                <IconGlyph name="compose" :size="13" />
                Compose to
              </button>
              <button
                v-if="contacts.selectedDetail.emails.length > 0"
                type="button"
                class="btn btn-outline btn-sm h-7 gap-1 px-2.5"
                title="Show all mail from this contact"
                @click="showMail"
              >
                <IconGlyph name="search" :size="13" />
                Show mail
              </button>
              <button
                v-if="domainOf"
                type="button"
                class="btn btn-ghost btn-sm h-7 gap-1 px-2.5 text-base-content/70"
                :title="`Search every message from @${domainOf}`"
                @click="searchDomain"
              >
                <IconGlyph name="people" :size="13" />
                @{{ domainOf }}
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm h-7 gap-1 px-2.5 text-base-content/70"
                title="Export the card as a vCard (.vcf)"
                aria-label="Export as vCard"
                data-testid="vcard-export"
                @click="downloadVcard(contacts.selectedDetail)"
              >
                <IconGlyph name="download" :size="13" />
                vCard
              </button>
              <span class="agate" title="The address book is managed in Thunderbird">read-only</span>
            </div>
          </article>
        </div>

        <!-- nothing selected (desktop) -->
        <div v-else-if="!contacts.selectedId" class="flex h-full w-full flex-col items-center justify-center gap-2.5 px-6 text-center">
          <IconGlyph name="people" :size="28" class="text-base-content/40" />
          <p class="text-[13.5px] font-semibold">Choose a contact</p>
          <p class="max-w-[34ch] text-[12.5px] text-base-content/65">
            The card opens here — addresses, phones and notes, exactly as Thunderbird files them.
          </p>
        </div>
      </div>
      </div>
    </div>
  </section>
</template>
