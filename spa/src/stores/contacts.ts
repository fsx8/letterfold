/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { defineStore } from "pinia";
import { getBackend } from "../api";
import type { AddressBook, ContactDetail, ContactSummary } from "../api/types";

/**
 * The contacts register: address books, a paged search over them, and a
 * small detail cache. Strictly read-only — edits live in Thunderbird.
 */

const DETAIL_CACHE_MAX = 40;

export const useContactsStore = defineStore("contacts", {
  state: () => ({
    books: [] as AddressBook[],
    query: "",
    /** WP 2.18: the pinned address book (null = All books). */
    activeBook: null as string | null,
    contacts: [] as ContactSummary[],
    totalKnown: 0,
    hasMore: false,
    nextOffset: undefined as number | undefined,
    loading: false,
    /** True while switching address books or running a new search query so
     *  stale rows clear immediately into the skeleton. */
    switching: false,
    searchSeq: 0,
    appending: false,
    error: null as string | null,

    selectedId: null as string | null,
    detailById: new Map<string, ContactDetail>(),
    detailOrder: [] as string[],
    detailLoading: false,
    detailSeq: 0,
    detailError: null as string | null,
  }),

  getters: {
    selectedDetail(state): ContactDetail | null {
      return state.selectedId
        ? (state.detailById.get(state.selectedId) ?? null)
        : null;
    },
    bookName(state) {
      return (id: string): string =>
        state.books.find((b) => b.id === id)?.name ?? "Address book";
    },
  },

  actions: {
    async load() {
      if (this.books.length > 0 || this.loading) return;
      this.loading = true;
      this.error = null;
      try {
        const backend = getBackend();
        this.books = await backend.listAddressBooks();
        await this.search("", 0);
      } catch (cause) {
        this.error =
          cause instanceof Error
            ? cause.message
            : "The address books could not be loaded.";
      } finally {
        this.loading = false;
      }
    },

    async search(query: string, offset = 0, opts?: { switching?: boolean }) {
      this.error = null;
      const isReset = offset === 0;
      const seq = isReset ? ++this.searchSeq : this.searchSeq;
      if (isReset) {
        const switching =
          opts?.switching ??
          (query !== this.query &&
            (this.contacts.length > 0 || this.switching));
        this.loading = true;
        this.switching = switching;
        this.query = query;
        if (switching) {
          this.contacts = [];
          this.totalKnown = 0;
          this.hasMore = false;
          this.nextOffset = undefined;
        }
      } else {
        this.appending = true;
      }
      try {
        // WP 2.18: the pinned book threads through the seam (undefined =
        // every book).
        const result = await getBackend().searchContacts(
          query,
          offset,
          this.activeBook ?? undefined,
        );
        if (seq !== this.searchSeq) return;
        if (isReset) {
          this.contacts = result.contacts;
        } else {
          const seen = new Set(this.contacts.map((c) => c.id));
          this.contacts.push(...result.contacts.filter((c) => !seen.has(c.id)));
        }
        this.hasMore = result.hasMore;
        this.nextOffset = result.nextOffset;
        this.totalKnown = this.contacts.length;
      } catch (cause) {
        if (seq !== this.searchSeq) return;
        this.error =
          cause instanceof Error ? cause.message : "The contact search failed.";
      } finally {
        if (seq === this.searchSeq) {
          this.loading = false;
          this.switching = false;
          this.appending = false;
        }
      }
    },

    async loadMore() {
      if (!this.hasMore || this.appending || this.loading) return;
      await this.search(this.query, this.nextOffset ?? this.contacts.length);
    },

    /** WP 2.18: pin (or unpin) an address book and re-run the current
     *  query against it, clearing stale rows from the previous book immediately. */
    async setBook(bookId: string | null) {
      if (this.activeBook === bookId) return;
      this.activeBook = bookId;
      await this.search(this.query, 0, { switching: true });
    },

    async select(id: string) {
      if (this.selectedId === id) return;
      const seq = ++this.detailSeq;
      this.selectedId = id;
      this.detailError = null;
      if (this.detailById.has(id)) {
        this.detailLoading = false;
        return;
      }
      this.detailLoading = true;
      try {
        const detail = await getBackend().getContact(id);
        this.detailById.set(id, detail);
        this.detailOrder.push(id);
        while (this.detailOrder.length > DETAIL_CACHE_MAX) {
          const evicted = this.detailOrder.shift();
          if (evicted && evicted !== this.selectedId)
            this.detailById.delete(evicted);
        }
      } catch (cause) {
        if (seq !== this.detailSeq) return;
        this.detailError =
          cause instanceof Error
            ? cause.message
            : "Opening the contact card failed.";
        this.selectedId = null;
      } finally {
        if (seq === this.detailSeq) this.detailLoading = false;
      }
    },
  },
});
