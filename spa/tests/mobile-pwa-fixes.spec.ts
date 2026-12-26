/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBackend } from "../src/api";
import type { MessageDetail, MessageSummary } from "../src/api/types";
import ReaderPane from "../src/components/ReaderPane.vue";
import { useAccountsStore } from "../src/stores/accounts";
import { useAgendaStore } from "../src/stores/agenda";
import { useContactsStore } from "../src/stores/contacts";
import { useMailStore } from "../src/stores/mail";

const baseDetail: MessageDetail = {
  id: "html-1",
  folderPath: "imap://ada@wernerstudio.example/INBOX",
  subject: "SparMed Newsletter",
  author: "SparMed <newsletter@news.sparmed.de>",
  recipients: "ada@wernerstudio.example",
  ccList: "",
  date: "2026-12-26T10:00:00.000Z",
  read: true,
  flagged: false,
  tags: [],
  body: '<table width="600"><tr><td style="color:#000000">Guten Tag <img src="https://news.sparmed.de/hero.jpg" width="600" height="200"></td></tr></table>',
  bodyFormat: "html",
  bodyTruncated: false,
  attachments: [],
};

const sampleRow: MessageSummary = {
  id: "m-1",
  folderPath: "imap://ada@wernerstudio.example/INBOX",
  subject: "Old folder message",
  author: "Ada <ada@example.org>",
  recipients: "you@example.org",
  ccList: "",
  date: "2026-12-26T10:00:00.000Z",
  read: false,
  flagged: false,
  tags: [],
  preview: "Preview",
};

describe("Scope-switch immediate skeleton vs same-key refresh", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clears stale mail rows and sets listSwitching on scope change, but preserves rows on same-key refresh", async () => {
    const accounts = useAccountsStore();
    const mail = useMailStore();
    const backend = getBackend();

    let release!: () => void;
    const gate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });

    const spy = vi
      .spyOn(backend, "searchMessages")
      .mockImplementation(async () => {
        await gate();
        return { messages: [sampleRow], totalMatches: 1, hasMore: false };
      });

    // Seed an already-loaded INBOX page
    accounts.scopeFolder = "imap://ada@wernerstudio.example/INBOX";
    mail.applyRecentPage({
      messages: [sampleRow],
      totalMatches: 1,
      hasMore: false,
    });
    expect(mail.messages).toHaveLength(1);

    // 1) Same-key refresh (e.g. SSE / manual refresh): rows stay visible, listSwitching stays false
    const sameKeyPromise = mail.refresh();
    expect(mail.listLoading).toBe(true);
    expect(mail.listSwitching).toBe(false);
    expect(mail.messages).toHaveLength(1);
    release();
    await sameKeyPromise;
    expect(mail.listLoading).toBe(false);

    // 2) Switching to a different folder: stale rows clear immediately and listSwitching is true
    accounts.scopeFolder = "imap://ada@wernerstudio.example/Sent";
    const switchPromise = mail.refresh();
    expect(mail.listLoading).toBe(true);
    expect(mail.listSwitching).toBe(true);
    expect(mail.messages).toHaveLength(0);
    release();
    await switchPromise;
    expect(mail.listLoading).toBe(false);
    expect(mail.listSwitching).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("clears stale contacts immediately when switching address books", async () => {
    const contacts = useContactsStore();
    const backend = getBackend();
    contacts.contacts = [
      {
        id: "c-1",
        displayName: "Old Contact",
        email: "old@example.org",
        addressBookId: "book-1",
      },
    ];
    contacts.activeBook = "book-1";

    let release!: () => void;
    vi.spyOn(backend, "searchContacts").mockImplementation(async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return { contacts: [], hasMore: false };
    });

    const p = contacts.setBook("book-2");
    expect(contacts.loading).toBe(true);
    expect(contacts.switching).toBe(true);
    expect(contacts.contacts).toHaveLength(0);
    release();
    await p;
    expect(contacts.loading).toBe(false);
    expect(contacts.switching).toBe(false);
  });

  it("clears stale agenda events immediately when paging weeks, but preserves them on same-week refresh", async () => {
    const agenda = useAgendaStore();
    const backend = getBackend();
    agenda.events = [
      {
        id: "ev-1",
        calendarId: "cal-1",
        title: "Standup",
        startDate: new Date().toISOString(),
        endDate: new Date().toISOString(),
        allDay: false,
      },
    ];

    let release!: () => void;
    vi.spyOn(backend, "listCalendars").mockResolvedValue([]);
    vi.spyOn(backend, "listTasks").mockResolvedValue([]);
    vi.spyOn(backend, "listEvents").mockImplementation(async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return [];
    });

    // Same-week refresh keeps events visible
    const refreshP = agenda.goToday();
    expect(agenda.loading).toBe(true);
    expect(agenda.switching).toBe(false);
    expect(agenda.events).toHaveLength(1);
    release();
    await refreshP;

    // Paging to next week clears stale events immediately and sets switching = true
    agenda.events = [
      {
        id: "ev-1",
        calendarId: "cal-1",
        title: "Standup",
        startDate: new Date().toISOString(),
        endDate: new Date().toISOString(),
        allDay: false,
      },
    ];
    const nextP = agenda.goNextWeek();
    expect(agenda.loading).toBe(true);
    expect(agenda.switching).toBe(true);
    expect(agenda.events).toHaveLength(0);
    release();
    await nextP;
    expect(agenda.switching).toBe(false);
  });
});

describe("ReaderPane HTML paper surface & responsive remote-image banner", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("renders HTML emails on .mail-html-surface and stacks the remote-image banner cleanly on narrow viewports", () => {
    const mail = useMailStore();
    mail.selectedId = baseDetail.id;
    mail.detailById.set(baseDetail.id, baseDetail);

    const wrapper = mount(ReaderPane, {
      global: {
        stubs: {
          IconGlyph: true,
          MoveMenu: true,
          TagPicker: true,
          ThreadSection: true,
          Teleport: true,
        },
      },
    });

    const frame = wrapper.find('[data-testid="mail-body-frame"]');
    expect(frame.exists()).toBe(true);
    expect(frame.classes()).toContain("mail-html-surface");
    expect(wrapper.find(".register-prose").classes()).toContain(
      "mail-html-prose",
    );

    const banner = wrapper.find('[data-testid="remote-images-banner"]');
    expect(banner.exists()).toBe(true);
    expect(banner.classes()).toContain("flex-col");
    expect(banner.text()).toContain("1 remote image blocked");
    expect(banner.text()).toContain("Always allow from news.sparmed.de");
    wrapper.unmount();
  });

  it("keeps plain-text and markdown emails off .mail-html-surface so they adapt naturally to dark mode", () => {
    const mail = useMailStore();
    const plainDetail: MessageDetail = {
      ...baseDetail,
      id: "plain-1",
      body: "Hello from plain text.",
      bodyFormat: "text",
    };
    mail.selectedId = plainDetail.id;
    mail.detailById.set(plainDetail.id, plainDetail);

    const wrapper = mount(ReaderPane, {
      global: {
        stubs: {
          IconGlyph: true,
          MoveMenu: true,
          TagPicker: true,
          ThreadSection: true,
          Teleport: true,
        },
      },
    });

    const frame = wrapper.find('[data-testid="mail-body-frame"]');
    expect(frame.exists()).toBe(true);
    expect(frame.classes()).not.toContain("mail-html-surface");
    expect(wrapper.find(".register-prose").classes()).not.toContain(
      "mail-html-prose",
    );
    wrapper.unmount();
  });
});
