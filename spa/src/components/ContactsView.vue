<script setup lang="ts">
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import IconGlyph from "./IconGlyph.vue";
import { groupCount, initials } from "../composables/format";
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

/** Review #25: the index shows the WHOLE alphabet — absent letters muted
 *  (an index, not a scratch pad of the letters that happen to exist). */
const ALPHABET = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

const availableInitials = computed(() => {
  const set = new Set<string>();
  for (const contact of contacts.contacts) {
    const initial = contact.displayName.trim().charAt(0).toUpperCase();
    if (initial) set.add(initial);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
});

const visibleContacts = computed(() => {
  if (!initialFilter.value) return contacts.contacts;
  return contacts.contacts.filter((c) => c.displayName.trim().charAt(0).toUpperCase() === initialFilter.value);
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
    <div class="flex min-h-12 flex-none flex-wrap items-center gap-2 border-b border-base-300 px-[var(--inset)] py-1.5">
      <h2 class="flex-none text-[18px] font-semibold tracking-[-0.01em]">Contacts</h2>
      <!-- the re-search line rides the tally's slot (nothing inside the
           300 ms window) -->
      <span v-if="searchPending" class="pending-line flex-none" role="status" data-testid="contacts-pending">
        Searching the books…
      </span>
      <span v-else-if="!contacts.loading" class="agate flex-none">{{ groupCount(contacts.totalKnown) }}</span>
      <!-- min-w-0 + flex-1: the field yields to narrow phones instead of
           pushing the head past the viewport (review #1 discipline) -->
      <div class="relative ml-auto h-7 w-full max-w-[300px] min-w-0 flex-1 sm:flex-none">
        <label class="input input-sm h-7 w-full items-center gap-0 pl-1.5 pr-0.5">
          <IconGlyph
            name="search"
            :size="14"
            class="pointer-events-none text-base-content/55"
          />
          <input
            ref="searchInput"
            type="search"
            class="grow bg-transparent px-1.5 text-[12.5px]"
            placeholder="Search name, address, organization…"
            aria-label="Search contacts"
            :value="contacts.query"
            @input="onSearchInput"
            @keydown.escape="clearSearch"
          />
          <button
            v-if="contacts.query"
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
        class="flex flex-none flex-wrap items-center gap-1 border-b border-base-300 px-[var(--inset)] py-1.5"
      >
        <button
          v-if="contacts.books.length > 1"
          type="button"
          class="badge h-6 cursor-pointer px-2 agate"
          :class="contacts.activeBook === null ? 'bg-primary/10 !text-current font-medium' : 'badge-ghost text-base-content/70'"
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
          class="badge h-6 cursor-pointer px-2 agate"
          :class="contacts.activeBook === book.id ? 'bg-primary/10 !text-current font-medium' : 'badge-ghost text-base-content/70'"
          :aria-pressed="contacts.activeBook === book.id"
          :title="book.name"
          @click="contacts.setBook(book.id)"
        >
          {{ book.name }}
        </button>
        <span v-if="contacts.books.length > 1 && availableInitials.length > 0" class="mx-1 h-4 w-px bg-base-300 max-sm:hidden" aria-hidden="true" />
        <!-- review #25: the full alphabet — present letters jump, absent
             letters sit muted. Round-2 finding 4: below sm the letters take
             their OWN full-width line (26 narrow cells never fit beside the
             book chips — they wrapped to two rows and sat under the 44 px
             touch floor); every cell keeps the ≥44 px touch ring. On sm+
             they flow inline after the books as before. -->
        <div class="order-last flex w-full items-center sm:order-none sm:contents">
          <button
            v-for="letter in ALPHABET"
            :key="letter"
            type="button"
            class="inline-flex h-7 w-[13px] cursor-pointer items-center justify-center rounded-sm agate touch-target [--hit-inset:-8px]"
            :class="initialFilter === letter
              ? 'bg-primary/10 !text-current font-medium'
              : availableInitials.includes(letter)
                ? 'text-base-content/70 hover:bg-base-300/50'
                : 'pointer-events-none opacity-30'"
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
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        :class="contacts.selectedId ? 'max-md:hidden' : ''"
      >
        <!-- loading skeleton (delayed: earned only past the 300 ms window) -->
        <div v-if="listPending && contacts.contacts.length === 0" class="space-y-3 px-3 py-3" aria-hidden="true" data-testid="contacts-skeleton">
          <div v-for="i in 8" :key="i" class="flex items-center gap-3 py-1">
            <div class="skeleton h-7 w-7 rounded-full" />
            <div class="space-y-1.5" :style="{ width: `${40 + ((i * 11) % 35)}%` }">
              <div class="skeleton h-3" />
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

        <!-- rows -->
        <div v-else-if="visibleContacts.length > 0" role="listbox" aria-label="Contacts">
          <button
            v-for="contact in visibleContacts"
            :key="contact.id"
            class="grid w-full grid-cols-[32px_1fr] items-center gap-x-2 border-b border-base-300 px-3 py-2 text-left"
            :class="contacts.selectedId === contact.id ? 'bg-primary/10' : 'hover:bg-base-300/50'"
            role="option"
            :aria-selected="contacts.selectedId === contact.id"
            @click="contacts.select(contact.id)"
          >
            <span
              class="col-span-1 flex h-7 w-7 items-center justify-center rounded-full bg-base-300 text-[10px] font-bold text-base-content/70"
              aria-hidden="true"
            >
              {{ initials(contact.displayName) }}
            </span>
            <span class="min-w-0">
              <span class="block truncate text-[13px] font-semibold">{{ contact.displayName }}</span>
              <span class="block truncate agate">
                {{ contact.email || "—"}}<template v-if="contact.organization"> · {{ contact.organization }}</template>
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
        class="min-h-0 w-full overflow-y-auto border-l border-base-300 md:flex-1"
        :class="contacts.selectedId ? '' : 'max-md:hidden md:flex'"
      >
        <!-- phone back row -->
        <div v-if="contacts.selectedId" class="flex h-10 items-center gap-1 border-b border-base-300 px-2 md:hidden">
          <button
            class="btn btn-ghost btn-sm gap-0.5 px-2"
            @click="backToList"
          >
            <IconGlyph name="arrow-left" :size="14" /> Contacts
          </button>
        </div>

        <!-- the contact card skeleton (delayed: earned past 300 ms) -->
        <div v-if="detailPending" class="space-y-4 px-6 py-6" aria-hidden="true" data-testid="contact-detail-skeleton">
          <div class="skeleton h-4 w-1/2" />
          <div class="skeleton h-3 w-1/3" />
          <div class="space-y-2 pt-4">
            <div class="skeleton h-3 w-2/3" />
            <div class="skeleton h-3 w-1/2" />
          </div>
        </div>

        <div v-else-if="contacts.detailError" class="px-6 py-6">
          <p class="text-[13px] text-base-content/70">{{ contacts.detailError }}</p>
        </div>

        <article v-else-if="contacts.selectedDetail" class="record-sheet mx-2 my-2 rounded-[var(--radius-box)] border border-base-300 px-5 py-4 md:mx-2">
          <div class="flex items-center gap-3">
            <span
              class="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-base-300 text-[14px] font-bold text-base-content/70"
              aria-hidden="true"
            >
              {{ initials(contacts.selectedDetail.displayName) }}
            </span>
            <div class="min-w-0">
              <h2 class="truncate text-[17px] font-semibold leading-snug tracking-[-0.01em]">
                {{ contacts.selectedDetail.displayName }}
              </h2>
              <p v-if="contacts.selectedDetail.organization || contacts.selectedDetail.title" class="truncate text-[12.5px] text-base-content/70">
                <template v-if="contacts.selectedDetail.title">{{ contacts.selectedDetail.title }}, </template>
                {{ contacts.selectedDetail.organization }}
              </p>
            </div>
          </div>

          <hr class="my-4 border-base-300" />

          <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5">
            <template v-for="line in contacts.selectedDetail.emails" :key="`e-${line.value}`">
              <dt class="w-14 text-right agate">{{ line.type }}</dt>
              <dd class="min-w-0 truncate text-[13px]">{{ line.value }}</dd>
            </template>
            <template v-for="line in contacts.selectedDetail.phones" :key="`p-${line.value}`">
              <dt class="w-14 text-right agate">{{ line.type }}</dt>
              <dd class="min-w-0 truncate text-[13px] tabular">{{ line.value }}</dd>
            </template>
            <template v-for="line in contacts.selectedDetail.addresses" :key="`a-${line.value}`">
              <dt class="w-14 text-right agate">{{ line.type }}</dt>
              <dd class="text-[13px]">{{ line.value }}</dd>
            </template>
            <template v-if="contacts.selectedDetail.birthday">
              <dt class="w-14 text-right agate">Birthday</dt>
              <dd class="text-[13px] tabular">{{ birthdayLabel(contacts.selectedDetail.birthday) }}</dd>
            </template>
          </dl>

          <p v-if="contacts.selectedDetail.note" class="mt-4 border-t border-base-300 pt-3 text-[12.5px] leading-relaxed text-base-content/70">
            {{ contacts.selectedDetail.note }}
          </p>

          <div class="mt-4 flex flex-wrap items-center gap-2 border-t border-base-300 pt-3">
            <!-- the full-width line above the buttons: a long book name
                 must never wrap three lines inside the squeezed flex box -->
            <span class="agate w-full min-w-0 truncate sm:w-auto sm:max-w-[60%] sm:flex-1" :title="contacts.selectedDetail.addressBookName">In {{ contacts.selectedDetail.addressBookName }}</span>
            <!-- WP 2.18: compose-to (the sheet's Send stays probe-gated) -->
            <button
              v-if="compose.entryVisible && (contacts.selectedDetail.emails.length > 0 || contacts.selectedDetail.email)"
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
              class="btn btn-outline btn-sm h-7 gap-1 px-2.5"
              title="Show all mail from this contact"
              @click="showMail"
            >
              <IconGlyph name="search" :size="13" />
              Show mail
            </button>
            <button
              v-if="domainOf"
              class="btn btn-ghost btn-sm h-7 gap-1 px-2.5 text-base-content/70"
              :title="`Search every message from @${domainOf}`"
              @click="searchDomain"
            >
              <IconGlyph name="people" :size="13" />
              @{{ domainOf }}
            </button>
            <button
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

        <!-- nothing selected (desktop) -->
        <div v-else-if="!contacts.selectedId" class="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <IconGlyph name="people" :size="28" class="text-base-content/55" />
          <p class="text-[13px] font-semibold">Choose a contact</p>
          <p class="max-w-[34ch] text-[12.5px] text-base-content/65">
            The card opens here — addresses, phones and notes, exactly as Thunderbird files them.
          </p>
        </div>
      </div>
      </div>
    </div>
  </section>
</template>
