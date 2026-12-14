/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Mock backend: an in-memory demo register with the exact MailBackend
 * interface. Three accounts, ~70 messages with realistic senders/subjects
 * (mixed DE/EN like the real mailbox), real search-operator behaviour, and
 * two scheduled "arrivals" so the SSE folio flip can be demonstrated in dev.
 * VITE_BACKEND=mock selects it; the UI labels the session "Demo data".
 */

import { PartialUpdateError } from "../stores/mail";
import { useSettingsStore } from "../stores/settings";
import type {
  AttachmentPayload,
  ComposeTarget,
  CreateFolderResult,
  DraftFields,
  DraftResult,
  MailBackend,
  MessageHeaders,
  MessagePatch,
  MessageRef,
  MessageSource,
  Recipient,
  SavedSearchCondition,
  SendFields,
  UpdateResult,
} from "./backend-interface";
import { fetchMessagePayload } from "./body-cache";
import { base64ToBytes } from "./mime";
import { ACCOUNT_PALETTE_SIZE, parseUnsubscribeInfo } from "./real-backend";
import type {
  Account,
  AttachmentInfo,
  ContactSearchResult,
  DateRange,
  Folder,
  FolderKind,
  GroupRow,
  HealthInfo,
  MailEvent,
  MailEventCallback,
  MessageAuthentication,
  MessageDetail,
  MessageQuery,
  MessageSummary,
  SearchResult,
} from "./types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Clamp a "minutes ago" seed so the mail stays INSIDE today (after the
 *  local midnight) no matter when the demo boots — the register's first
 *  divider must read "Today" at 00:16 UTC as much as at noon. The cap is
 *  the elapsed part of the day minus five minutes: a 35-minute floor here
 *  DEFEATED the clamp in the first hour after midnight and threw the
 *  newest seeds back to yesterday (review fix, Greptile P2 + CodeRabbit).
 *  Before 00:05 several clamped seeds share one early-morning timestamp —
 *  acceptable; the divider stays honest. */
function clampToToday(ago: number): number {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const sinceMidnight = Date.now() - midnight.getTime();
  const max = Math.max(sinceMidnight - 5 * MINUTE, 0);
  return Math.min(ago, max);
}

/** The demo register's tag vocabulary (mirrors TB defaults + the seeds). */
const KNOWN_TAGS = [
  "Important",
  "Work",
  "Personal",
  "To Do",
  "Later",
  "Travel",
];

/** A 1×1 transparent PNG — the demo register's inline (cid:) image. */
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Small pause so the mock's optimistic-UI paths are observable. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

interface Seed {
  id: string;
  /** Folder name within the account (resolved against the account's folders). */
  folder: string;
  subject: string;
  author: string;
  recipients: string;
  ccList?: string;
  /** Milliseconds before "now". NOTE: values that must land on TODAY
   *  (for the register's first divider) should go through
   *  `clampToToday()` at seed time — a raw 42-minute offset authors
   *  yesterday's mail whenever the demo boots between 23:18 and
   *  00:00 local (CI runs at all hours; first seen 2026-12-06 00:16 UTC). */
  ago: number;
  read?: boolean;
  flagged?: boolean;
  tags?: string[];
  preview: string;
  attachments?: AttachmentInfo[];
  auth?: MessageAuthentication;
  body?: string;
  /** Messages sharing a thread key form one conversation (`threadOf`). */
  thread?: string;
  /** Messages sharing a dedup key are copies of one message in several
   *  folders (dedupByMessageId parity — newest wins, others listed). */
  dupKey?: string;
  /** List-Unsubscribe demo flags: "oneclick" = all three forms in one. */
  unsub?: "oneclick" | "https" | "mailto";
  /** Inline cid: images demo: the body references these part names. */
  inlineCid?: boolean;
}

interface AccountSeed {
  id: string;
  label: string;
  email: string;
  type: string;
  folders: Array<{ name: string; kind: FolderKind; depth: number }>;
  messages: Seed[];
}

const ALL_PASS: MessageAuthentication = {
  authservId: "mx01.wernerstudio.de",
  spf: { result: "pass", domain: "mail.wernerstudio.de" },
  dkim: [{ result: "pass", domain: "wernerstudio.de", selector: "sel2026" }],
  dmarc: { result: "pass", domain: "wernerstudio.de" },
};

const GOOGLE_PASS: MessageAuthentication = {
  authservId: "mx.google.com",
  spf: { result: "pass", domain: "amazonses.com" },
  dkim: [
    { result: "pass", domain: "github.com", selector: "githubmail" },
    { result: "pass", domain: "amazonses.com", selector: "hsbnp7" },
  ],
  dmarc: { result: "pass", domain: "github.com" },
};

const SPAM_AUTH: MessageAuthentication = {
  authservId: "unknown",
  spf: { result: "fail", domain: "mailer.delivery-parcel-notify.top" },
  dmarc: { result: "fail", domain: "delivery-parcel-notify.top" },
};

const ACCOUNT_SEEDS: AccountSeed[] = [
  {
    id: "account1",
    label: "Ada Werner",
    email: "ada@wernerstudio.de",
    type: "imap",
    folders: [
      { name: "Inbox", kind: "inbox", depth: 0 },
      { name: "Clients", kind: "folder", depth: 0 },
      { name: "Bauhaus-Medien", kind: "folder", depth: 1 },
      { name: "Newsletter", kind: "folder", depth: 0 },
      { name: "Drafts", kind: "drafts", depth: 0 },
      { name: "Sent", kind: "sent", depth: 0 },
      { name: "Archive", kind: "archive", depth: 0 },
      { name: "Junk", kind: "junk", depth: 0 },
      { name: "Trash", kind: "trash", depth: 0 },
    ],
    messages: [
      {
        id: "m-100",
        folder: "Archive",
        subject: "Logo refresh — first round of variants",
        author: "Mareike Sander <mareike@sander-bauhaus.de>",
        recipients: "ada@wernerstudio.de",
        ago: 12 * DAY,
        read: true,
        preview:
          "Liebe Ada, hier die erste Runde: drei Varianten für das Redesign des Logos…",
        thread: "t-logo",
        body: `Liebe Ada,

anbei die **erste Runde**: drei Varianten für das Redesign des Vereinslogos.

- **Variante A**: Schraffur, sehr fein — DruckReserved für den Katalog
- **Variante B**: flächige Farbe, kräftig — für Stempel und Social Media
- **Variante C**: Mischform — Fläche + Linie

Schau sie dir in Ruhe an, wir reden nächste Woche darüber.

Liebe Grüße
Mareike`,
      },
      {
        id: "m-101",
        folder: "Inbox",
        subject: "Re: Logo refresh — second round of variants",
        author: "Mareike Sander <mareike@sander-bauhaus.de>",
        recipients: "ada@wernerstudio.de",
        ccList: "Jonas Feld <jonas@sander-bauhaus.de>",
        ago: clampToToday(42 * MINUTE),
        tags: ["Important"],
        thread: "t-logo",
        preview:
          "Danke für die erste Runde! Die Vorstandschaft hat sich gestern zwei Stunden damit…",
        attachments: [
          {
            name: "logo-varianten-r2.pdf",
            size: 2_417_000,
            contentType: "application/pdf",
            part: "1.2",
          },
          {
            name: "logo-varianten-r2.png",
            size: 540_000,
            contentType: "image/png",
            part: "1.3",
          },
        ],
        auth: ALL_PASS,
        body: `Danke für die erste Runde, Ada!

Die Vorstandschaft hat gestern zwei Stunden darüber gesprochen (wirklich, zwei Stunden) und ist zu einem überraschend klaren Ergebnis gekommen:

- **Variante C** ist der Favorit — die Reduktion kommt gut an
- Bei Variante A sollen die Schraffuren **deutlich feiner** laufen, sonst wirkt der Katalog „gestrickt“.
- Variante B ist raus, aber die Farbfläche gefiel ihnen — sie fragen, ob das mit C kombinierbar ist

Zwei praktische Fragen:

1. Kriegen wir die Endfassung auch als **SVG mit umgewandelten Pfaden**? Die Druckerei der Mitgliederzeitschrift braucht das.
2. Der Haushalt für diese Runde ist mit 1.800 € veranschlagt — passt Stunde für Stunde, oder müssen wir nachschießen?

Nächster Termin: **Dienstag, 10:00**, Atelier oder per Meet — sagt mir, was besser ist.

Liebe Grüße
Mareike

--
Mareike Sander · Geschäftsführung
Sander-Bauhaus Medien GmbH`,
      },
      {
        id: "m-102",
        folder: "Inbox",
        subject: "[wernerstudio/atelier-api] CI failed on main (run #1 284)",
        author: "GitHub Actions <notifications@github.com>",
        recipients: "ada@wernerstudio.de",
        ago: clampToToday(2 * HOUR + 12 * MINUTE),
        preview:
          "Run #1284 failed: 2 tests in exports/pdf-export.test.ts timed out after 60 s…",
        auth: GOOGLE_PASS,
        body: `**Run #1284 failed** on \`main\` — 2 failures.

| Check | Result |
| --- | --- |
| lint | pass |
| typecheck | pass |
| unit (214) | **2 failed** |

\`\`\`
FAIL  exports/pdf-export.test.ts
  ● renders umlauts correctly in embedded fonts (11.2 s)
  ● flushes pending pages before stream end (60.0 s timeout)
\`\`\`

Zeynep hat in der ähnlichen Richtung umgebaut ([#412](https://github.com/wernerstudio/atelier-api/pull/412)) — vermutlich ein Rebase-Detail.

You are receiving this because you are a maintainer of wernerstudio/atelier-api.`,
      },
      {
        id: "m-103",
        folder: "Inbox",
        subject: "Ihre Rechnung 24816/11 — Hetzner Online GmbH",
        author: "Hetzner Online GmbH <rechnung@hetzner.de>",
        recipients: "ada@wernerstudio.de",
        ago: 5 * HOUR,
        read: true,
        dupKey: "dup-rechnung-24816",
        preview:
          "Rechnungsbetrag: 41,76 € · fällig am 30.11.2026 · SEPA-Lastschrift in 4 Tagen…",
        attachments: [
          {
            name: "rechnung-24816.pdf",
            size: 82_400,
            contentType: "application/pdf",
            part: "1",
          },
        ],
        auth: {
          authservId: "mx.hetzner.de",
          spf: { result: "pass", domain: "hetzner.de" },
          dkim: [{ result: "pass", domain: "hetzner.de", selector: "hx2025" }],
          dmarc: { result: "pass", domain: "hetzner.de" },
        },
        body: `Guten Tag Ada Werner,

unsere Rechnung **Nr. 24816/11** für Ihren Server CX42 (atelier-host) ist verfügbar.

| Position | Betrag |
| --- | --- |
| Cloud Server CX42 | 26,91 € |
| Backups (7 Tage) | 4,90 € |
| Traffic-Flat | 9,95 € |
| **Gesamt (brutto)** | **41,76 €** |

Fällig am **30.11.2026** per SEPA-Lastschrift. Details im PDF.

Mit freundlichen Grüßen
Ihr Hetzner Team`,
      },
      {
        id: "m-104",
        folder: "Inbox",
        subject: "Fahrkarte Berlin Hbf → Leipzig Hbf, Sa 29.11.",
        author: "Deutsche Bahn <noreply@bahn.de>",
        recipients: "ada@wernerstudio.de",
        ago: 8 * HOUR,
        read: true,
        flagged: true,
        tags: ["Travel"],
        preview:
          "BahnCard-Rabatt berücksichtigt · Abfahrt 09:34 ab Gleis 4 · Barkasse im DB Navigator…",
        attachments: [
          {
            name: "ticket-9f3k2.pdf",
            size: 180_200,
            contentType: "application/pdf",
            part: "1",
          },
        ],
        auth: {
          authservId: "mx.bahn.de",
          spf: { result: "pass", domain: "bahn.de" },
          dkim: [{ result: "pass", domain: "bahn.de", selector: "db" }],
          dmarc: { result: "pass", domain: "bahn.de" },
        },
      },
      {
        id: "m-105",
        folder: "Inbox",
        subject: "Frage zu Großformatdruck für die Vernissage",
        author: "Zeynep Aydın <zeynep@druckwerk-nk.de>",
        recipients: "ada@wernerstudio.de",
        ago: 26 * HOUR,
        tags: ["Work"],
        preview:
          "Wir könnten 3 Banner (200×120) auf dem neuen UV-Gerät machen — Papier würde ich…",
        auth: ALL_PASS,
        body: `Hallo Ada,

kurz vor dem Wochenende noch die Druckfrage für die Vernissage am 5.12.:

Wir könnten **drei Banner (200 × 120 cm)** auf dem neuen UV-Gerät laufen lassen. Papier hätte ich da — **Gmund Bio Matt, 240 g** — aber wenn du lieber auf Stoff willst, muss ich Freitag entscheiden bestellen.

Kosten: ca. **68 €/Banner** auf Papier, Stoff käme auf ~110 €.

Gib mir bis Freitag Mittag Bescheid, dann plane ich die Maschine ein.

Beste Grüße
Zeynep

Druckwerk Neukölln · Werkstraßen-Druckerei`,
      },
      {
        id: "m-106",
        folder: "Inbox",
        subject: "Kurz: Montag-Status Atelier API",
        author: "Jannis Roth <jannis@wernerstudio.de>",
        recipients: "ada@wernerstudio.de",
        ago: 3 * DAY + 1 * HOUR,
        read: true,
        preview:
          "PDF-Export steht, Umlaute müssen noch ins Subset. Katalog-Import: 80 %…",
        auth: ALL_PASS,
        body: `Moin Ada,

kurzer Stand vor dem Montag:

- **PDF-Export**: steht, Umlaute müssen noch ins Font-Subset (siehe CI-Fail von heute)
- **Katalog-Import**: 80 %, fehlt noch die Bildseiten-Zuordnung
- Ich bin Do+Fr in Leipzig bei der Messe — erreichbar per Signal

Jannis`,
      },
      {
        id: "m-107",
        folder: "Newsletter",
        subject: "Your weekly briefing from Thunderbird",
        author: "Thunderbird <news@thunderbird.net>",
        recipients: "ada@wernerstudio.de",
        ago: 4 * DAY,
        read: true,
        preview:
          "This week: Monthly release 140.3.0 ships a new address book cache; plus community…",
        unsub: "oneclick",
      },
      {
        id: "m-108",
        folder: "Inbox",
        subject: "Paket kommt heute zwischen 14:00 und 18:00 — Sendung 0034…K2",
        author: "DHL Paket <noreply@dhl.de>",
        recipients: "ada@wernerstudio.de",
        ago: 5 * DAY + 3 * HOUR,
        read: true,
        preview:
          "Ihr Paket mit 3 Positionen (Papiermuster Gmund) ist in der Zustellung…",
      },
      {
        // The WP 4.2 demo target: a manually-run filter files it away.
        id: "m-108a",
        folder: "Inbox",
        subject: "Zwischenablage für den filter demo Lauf",
        author: "Durchlaufring <ablage@druckwerk-nk.example>",
        recipients: "ada@wernerstudio.de",
        ago: 7 * HOUR,
        preview:
          "Bitte einsortieren — der Ablage-Ring gehört in den Newsletter-Ordner…",
      },
      {
        id: "m-109",
        folder: "Inbox",
        subject: "Domain wernerstudio.de: Zertifikat in 14 Tagen fällig",
        author: "cron <root@atelier-host.wernerstudio.de>",
        recipients: "root@wernerstudio.de",
        ago: 6 * DAY,
        read: true,
        preview:
          "certbot renewal due: wernerstudio.de, www.wernerstudio.de expire 2026-12-05…",
      },
      {
        id: "m-110",
        folder: "Inbox",
        subject: "Re: Server-Quote backups — bitte auf 14 Tage erhöhen",
        author: "Jannis Roth <jannis@wernerstudio.de>",
        recipients: "ada@wernerstudio.de",
        ago: 7 * DAY,
        read: true,
        preview:
          "Erledigt — liegt jetzt bei 14 Tagen, 62 GB. Der Spike kam vom Katalog-Import…",
      },
      {
        id: "m-111",
        folder: "Archive",
        subject: "Ihre Kommunalen Angaben 2026 — bitte prüfen",
        author: "Amt für Statistik <noreply@berlin.de>",
        recipients: "ada@wernerstudio.de",
        ago: 9 * DAY,
        read: true,
        preview: "Bitte prüfen Sie die übermittelten Angaben bis 30.11.2026…",
      },
      {
        // A copy of m-103 (the Hetzner invoice) filed elsewhere — the dedup
        // demo pair for the ×N copies affordance (WP 1.6).
        id: "m-113a",
        folder: "Archive",
        subject: "Ihre Rechnung 24816/11 — Hetzner Online GmbH",
        author: "Hetzner Online GmbH <rechnung@hetzner.de>",
        recipients: "ada@wernerstudio.de",
        ago: 5 * HOUR,
        read: true,
        dupKey: "dup-rechnung-24816",
        preview:
          "Rechnungsbetrag: 41,76 € · fällig am 30.11.2026 · SEPA-Lastschrift in 4 Tagen…",
        attachments: [
          {
            name: "rechnung-24816.pdf",
            size: 82_400,
            contentType: "application/pdf",
            part: "1",
          },
        ],
      },
      {
        id: "m-112",
        folder: "Inbox",
        subject: "Atelier-Termine KW 48",
        author: "Mareike Sander <mareike@sander-bauhaus.de>",
        // review #21 fixture: ada is on the Cc line (the one badge-worthy
        // self case — "To me" rows are the norm and stay unbadged)
        recipients: "Jannis Roth <jannis@wernerstudio.de>",
        ccList: "ada@wernerstudio.de",
        ago: 11 * DAY,
        read: true,
        tags: ["Work"],
        preview:
          "Dienstag 10:00 Vorstand, Donnerstag Druckabnahme, Freitag Vernissage-Bau…",
        attachments: [
          {
            name: "atelier-termine.ics",
            size: 640,
            contentType: "text/calendar",
            part: "2",
          },
        ],
      },
      {
        id: "m-113",
        folder: "Archive",
        subject: "Verlängerung Hosting atelier-host bis 2027 bestätigt",
        author: "Hetzner Online GmbH <rechnung@hetzner.de>",
        recipients: "ada@wernerstudio.de",
        ago: 13 * DAY,
        read: true,
        preview:
          "Ihre Verlängerung ist bestätigt: CX42, 12 Monate ab 01.12.2026…",
      },
      {
        id: "m-114",
        folder: "Sent",
        subject: "Rechnung 2026-11 — Atelier-API Wartung",
        author: "Ada Werner <ada@wernerstudio.de>",
        recipients: "jonas@sander-bauhaus.de",
        ago: 12 * DAY,
        read: true,
        preview:
          "Guten Tag Jonas, anbei die Wartungsrechnung November: 18 Std à 85 €…",
      },
      {
        id: "m-115",
        folder: "Inbox",
        subject: "AW: Rechnung 2026-10",
        author: "Jonas Feld <jonas@sander-bauhaus.de>",
        recipients: "ada@wernerstudio.de",
        ago: 16 * DAY,
        read: true,
        preview:
          "Rechnung ist zur Zahlung freigegeben, läuft mit der nächsten Sammelzahlung…",
      },
      {
        id: "m-116",
        folder: "Sent",
        subject: "Kickoff Katalog Frühjahr — Notizen",
        author: "Ada Werner <ada@wernerstudio.de>",
        recipients: "mareike@sander-bauhaus.de",
        ago: 21 * DAY,
        read: true,
        preview:
          "Zusammenfassung vom Kickoff: 84 Seiten, Umschlag 4/1, Innenteil 1/1…",
      },
      {
        id: "m-117",
        folder: "Drafts",
        subject: "Entwurf: Antwort an Mareike (Varianten R2)",
        author: "Ada Werner <ada@wernerstudio.de>",
        recipients: "mareike@sander-bauhaus.de",
        ago: 30 * MINUTE,
        preview:
          "Liebe Mareike, danke für die klare Rückmeldung — Variante C kommt am Dienstag…",
        body: `Liebe Mareike,

danke für die klare Rückmeldung. Variante C kommt am Dienstag in die Abstimmung — falls der Vorstand zurückwill, bereite ich die Schraffuren von A derweil feiner auf.

Viele Grüße
Ada`,
      },
      {
        id: "m-118",
        folder: "Sent",
        subject: "Re: Logo refresh — first round of variants",
        author: "Ada Werner <ada@wernerstudio.de>",
        recipients: "mareike@sander-bauhaus.de",
        ago: 11 * DAY,
        read: true,
        thread: "t-logo",
        preview:
          "Variante A hat den besten Charakter — ich baue die Schraffuren aber feiner…",
        body: `Liebe Mareike,

danke für die Runde. Kurz mein Eindruck:

- **Variante A** hat den besten Charakter — die Schraffuren baue ich feiner aus
- Variante B wirkt auf den ersten Blick, erschöpft aber schnell
- Bei C stört mich die Fläche — sie konkurriert mit der Linie

Ich bringe eine überarbeitete Fassung von A zur Vorstandssitzung mit.

Ada`,
      },
      {
        id: "m-120",
        folder: "Clients",
        subject: "Freigabe Unterseiten Katalog (Ende der Woche)",
        author: "Jonas Feld <jonas@sander-bauhaus.de>",
        recipients: "ada@wernerstudio.de",
        ago: 2 * DAY,
        read: true,
        preview:
          "Seiten 12–40 sind freigegeben, Bildseiten folgen Mittwoch. Impressum…",
      },
      {
        id: "m-121",
        folder: "Clients",
        subject: "Bildrechte: drei Fotos von Ruster benötigen",
        author: "Foto Ruster <studio@ruster-foto.de>",
        recipients: "ada@wernerstudio.de",
        ago: 8 * DAY,
        read: true,
        preview:
          "Für die Bildseiten brauchen wir drei Motive aus der Atelier-Serie…",
      },
      {
        id: "m-122",
        folder: "Clients",
        subject: "Druckdaten: Beschnitt 3 mm, Profile im Anhang",
        author: "Druckwerk Neukölln <produktion@druckwerk-nk.de>",
        recipients: "ada@wernerstudio.de",
        ago: 15 * DAY,
        read: true,
        preview:
          "Anbei die ICC-Profile und die Beschnittvorgaben für den Katalog…",
      },
      {
        id: "m-123",
        folder: "Bauhaus-Medien",
        subject: "Unterlagen Vorstandssitzung (intern)",
        author: "Mareike Sander <mareike@sander-bauhaus.de>",
        recipients: "ada@wernerstudio.de",
        ago: 18 * DAY,
        read: true,
        preview:
          "Die Protokolle und die Budgettabelle für die Sitzung im Anhang…",
      },
      {
        id: "m-130",
        folder: "Newsletter",
        subject: "The Counterfeit Coffee Club — Issue #42",
        author: "Counterfeit Coffee <hello@counterfeit.coffee>",
        recipients: "ada@wernerstudio.de",
        ago: 20 * HOUR,
        read: true,
        preview:
          "This week: the filter revival nobody asked for, and why your kettle matters…",
        unsub: "https",
        inlineCid: true,
        body: `Good morning, brewer.

This week's banner says it all:

<img src="cid:banner@counterfeit.coffee" alt="The filter revival" />

The filter revival nobody asked for — and why your kettle matters more
than your grinder. Plus: three roasters we actually trust.`,
      },
      {
        id: "m-131",
        folder: "Newsletter",
        subject: "c't magazin: Wochenrückblick KW 47",
        author: "c't <newsletter@ct.de>",
        recipients: "ada@wernerstudio.de",
        ago: 3 * DAY,
        read: true,
        preview:
          "AMD-Update, IPv6-Deadline verschoben, und: Tastatur der Woche…",
        unsub: "mailto",
      },
      {
        id: "m-132",
        folder: "Newsletter",
        subject: "Monotype Monthly: Neue Grotesk releases",
        author: "Monotype <news@monotype.com>",
        recipients: "ada@wernerstudio.de",
        ago: 10 * DAY,
        read: true,
        preview:
          "This month: three grotesk cuts, one variable serif, and a specimen film…",
      },
      {
        id: "m-140",
        folder: "Junk",
        subject: "YOUR PARCEL IS HELD - PAY RELEASE FEE €1.95",
        author: "Parcel Release <no-reply@delivery-parcel-notify.top>",
        recipients: "ada@wernerstudio.de",
        ago: 7 * HOUR,
        preview:
          "Your parcel 0034-K2 awaits customs release. Pay €1.95 within 24h to…",
        auth: SPAM_AUTH,
      },
      {
        id: "m-141",
        folder: "Junk",
        subject: "congratulationz!! you are WINNER",
        author: "International Lottery <claims@lott0-intl.biz>",
        recipients: "ada@wernerstudio.de",
        ago: 2 * DAY + 5 * HOUR,
        preview:
          "Dear winner your email has been selected in our quarterly draw of 2.4…",
        auth: {
          authservId: "unknown",
          spf: { result: "none" },
          dmarc: { result: "none" },
        },
      },
    ],
  },
  {
    id: "account2",
    label: "",
    email: "ada.werner@gmail.com",
    type: "imap",
    folders: [
      { name: "Inbox", kind: "inbox", depth: 0 },
      { name: "Archive", kind: "archive", depth: 0 },
      { name: "Sent", kind: "sent", depth: 0 },
      { name: "Trash", kind: "trash", depth: 0 },
    ],
    messages: [
      {
        id: "m-201",
        folder: "Inbox",
        subject: "Dein Kontoauszug für November ist bereit",
        author: "Stadtsparkasse <konto@sparkasse.example>",
        recipients: "ada.werner@gmail.com",
        ago: 1 * DAY + 4 * HOUR,
        tags: ["Important"],
        preview:
          "Ihr Kontoauszug 11/2026: 142 Umsätze, Saldo +2.845,10 €. Im banking-Portal…",
        auth: {
          authservId: "mx.sparkasse.example",
          spf: { result: "pass", domain: "sparkasse.example" },
          dkim: [
            { result: "pass", domain: "sparkasse.example", selector: "sk" },
          ],
          dmarc: { result: "pass", domain: "sparkasse.example" },
        },
        body: `Guten Tag Ada Werner,

Ihr Kontoauszug für **November 2026** ist im Banking-Portal bereit.

- 142 Umsätze
- Saldo: **+2.845,10 €**
- Größter Einzelumsatz: Miete 940,00 €

Zur Sicherheit: Wir fragen **niemals** per E-Mail nach TAN oder Passwort.

Ihre Stadtsparkasse`,
      },
      {
        id: "m-202",
        folder: "Inbox",
        subject: "Security alert: new sign-in from Firefox on Linux",
        author: "Google <no-reply@accounts.google.com>",
        recipients: "ada.werner@gmail.com",
        ago: 6 * HOUR,
        preview:
          "A new sign-in to ada.werner@gmail.com from Firefox 140 on Linux (Berlin, DE)…",
        auth: GOOGLE_PASS,
        body: `**New sign-in**

Firefox 140 · Linux · Berlin, DE · 21 Nov, 18:12

If this was you: nothing to do.
If not: [check activity](https://accounts.google.com) and change your password.`,
      },
      {
        id: "m-203",
        folder: "Inbox",
        subject: "Buchgruppe Dezember: „Der Zinkelhof“ — Termin & Snacks",
        author: "Lena Buchbach <lena@buchgruppe-nk.de>",
        recipients: "ada.werner@gmail.com",
        ago: 2 * DAY,
        read: true,
        preview:
          "Wir treffen uns am 11.12., diesmal bei Miriam. Bringst du das Brot mit?…",
      },
      {
        id: "m-205x",
        folder: "Inbox",
        subject: "Weihnachtsmarkt: Schichtplan — Bitte um Rückmeldung",
        author: "Lena Buchbach <lena@buchgruppe-nk.de>",
        recipients: "ada.werner@gmail.com",
        ago: 6 * DAY,
        read: true,
        thread: "t-markt",
        preview:
          "Liebe alle, der Stand braucht noch zwei Personen für den Samstagvormittag…",
        body: `Liebe alle,

der Stand auf dem Weihnachtsmarkt braucht noch **zwei Personen für den Samstagvormittag** (10–14 Uhr). Sonntag ist komplett offen.

Bitte meldet euch bei mir, ich trage euch in den Plan ein.

Lena`,
      },
      {
        id: "m-204",
        folder: "Inbox",
        subject: "Re: Weihnachtsmarkt Schichtplan",
        author: "Miriam Stall <miriam@buchgruppe-nk.de>",
        recipients: "ada.werner@gmail.com",
        ago: 4 * DAY,
        read: true,
        thread: "t-markt",
        preview: "Samstag 14–16 Uhr wäre frei, Sonntag ist noch alles offen…",
        body: `Hi,

Samstag **14–16 Uhr** wäre bei mir frei — ich übernehme die Kasse.

Sonntag ist noch alles offen, vielleicht finden sich noch zwei Leute.

Miriam`,
      },
      {
        id: "m-205",
        folder: "Inbox",
        subject: "Dein Patreon: druckwerk-nk posted a new post",
        author: "Patreon <noreply@patreon.com>",
        recipients: "ada.werner@gmail.com",
        ago: 5 * DAY,
        read: true,
        preview: "„Siebdruck-Session Nr. 12“ — Fotos von der Maschine und ein…",
      },
      {
        id: "m-206",
        folder: "Archive",
        subject: "Flugbestätigung: XQ 342 Antalya, 14.03.2027",
        author: "SunExpress <ticketing@sunexpress.example>",
        recipients: "ada.werner@gmail.com",
        ago: 9 * DAY,
        read: true,
        flagged: true,
        preview:
          "Buchung 7XQK2L bestätigt. Hinflug 14.03.2027 10:45, Rückflug 28.03.…",
      },
      {
        id: "m-207",
        folder: "Archive",
        subject: "Ihre Rechnung für den Speicherplatz",
        author: "Fotobuch-Service <rechnung@fotobuch.example>",
        recipients: "ada.werner@gmail.com",
        ago: 30 * DAY,
        read: true,
        preview:
          "Speicherplatz 200 GB, 12 Monate: 59,40 € — bezahlt am 22.10.…",
      },
      {
        id: "m-208",
        folder: "Inbox",
        subject: "Re: Wanderweekend Harz — Anzahlung",
        author: "Lena Buchbach <lena@buchgruppe-nk.de>",
        recipients: "ada.werner@gmail.com",
        ago: 34 * DAY,
        read: true,
        preview:
          "Die Hütte ist fix, 240 € Anzahlung ist überwiesen. Liste der…",
      },
      {
        id: "m-209",
        folder: "Inbox",
        subject: "Ihre Impf-Erinnerung: Tetanus auffrischen",
        author: "Praxis Dr. Hoffmann <praxis@hoffmann.example>",
        recipients: "ada.werner@gmail.com",
        ago: 40 * DAY,
        read: true,
        preview:
          "Ihre letzte Tetanus-Impfung liegt 11 Jahre zurück. Termin online…",
      },
      {
        id: "m-210",
        folder: "Inbox",
        subject: "Bahncard: Rechnung für dein Abo",
        author: "Deutsche Bahn <noreply@bahn.de>",
        recipients: "ada.werner@gmail.com",
        ago: 44 * DAY,
        read: true,
        preview:
          "Abo-Abrechnung BahnCard 25: 41,25 € monatlich, nächste Abbuchung…",
      },
    ],
  },
  {
    id: "account3",
    label: "Feldverein Neukölln",
    email: "vorstand@feldverein.org",
    type: "imap",
    folders: [
      { name: "Inbox", kind: "inbox", depth: 0 },
      { name: "Protokolle", kind: "folder", depth: 0 },
      { name: "Sent", kind: "sent", depth: 0 },
      { name: "Trash", kind: "trash", depth: 0 },
    ],
    messages: [
      {
        id: "m-301",
        folder: "Inbox",
        subject: "Gartenfest am Samstag — letzte Absprachen",
        author: "Tuana Kaya <tuana@feldverein.org>",
        recipients: "vorstand@feldverein.org",
        ccList: "alle@feldverein.org",
        ago: 3 * HOUR,
        tags: ["Important"],
        preview:
          "Kuchen-Plan: Ada (Apfel), Rainer (Zwetschgen), Tuana (Rhubarb). Grill übernimmt…",
        auth: {
          authservId: "mx.feldverein.org",
          spf: { result: "pass", domain: "feldverein.org" },
          dkim: [{ result: "pass", domain: "feldverein.org", selector: "fv" }],
          dmarc: { result: "pass", domain: "feldverein.org" },
        },
        body: `Hallo Vorstand,

kurz die letzte Absprache für **Samstag, 14 Uhr**:

- **Kuchen**: Ada (Apfel), Rainer (Zwetschgen), Tuana (Rhabarber)
- **Grill**: übernimmt Rainer mit eigenem Gerät
- **Kasse**: Schwarmkasse auf den Tisch, Tuana zählt um 17 Uhr
- **Wetter**: 11 °C, bewölkt — das Zelt steht schon

Der neue **Wasserhahn** am Geräteschuppen ist eingebaut (Danke, Rainer!). Die Rechnung liegt im Ordner Protokolle.

Bitte alle 15 Minuten früher — die ersten Gäste kommen bestimmt wieder zu früh.

Grüße
Tuana`,
      },
      {
        id: "m-302",
        folder: "Inbox",
        subject: "Wasserhahn Rechnung — 84,50 €",
        author: "Baumarkt Neukölln <rechnung@baumarkt-nk.example>",
        recipients: "vorstand@feldverein.org",
        ago: 1 * DAY,
        read: true,
        attachments: [
          {
            name: "rechnung-88412.pdf",
            size: 44_800,
            contentType: "application/pdf",
            part: "1",
          },
        ],
        preview:
          "Rechnung 88412, bezahlt auf das Vereinskonto, Position: Außenarmatur…",
      },
      {
        id: "m-303",
        folder: "Protokolle",
        subject: "Protokoll Vorstandssitzung 12.11.",
        author: "Rainer Stemm <rainer@feldverein.org>",
        recipients: "vorstand@feldverein.org",
        ago: 9 * DAY,
        read: true,
        preview:
          "Anwesend: alle. TOP 1 Wasserhahn, TOP 2 Gartenfest, TOP 3 Saatgut…",
      },
      {
        id: "m-304",
        folder: "Inbox",
        subject: "Frühjahrs-Saatgut: Bestellliste bis Ende Januar",
        author: "Tuana Kaya <tuana@feldverein.org>",
        recipients: "vorstand@feldverein.org",
        ago: 14 * DAY,
        read: true,
        preview:
          "Wir bestellen wieder bei der Genossenschaft — diesmal Sorten für…",
      },
      {
        id: "m-305",
        folder: "Inbox",
        subject: "Re: Vereinskonto — neue Karte für Tuana",
        author: "Rainer Stemm <rainer@feldverein.org>",
        recipients: "vorstand@feldverein.org",
        ago: 20 * DAY,
        read: true,
        preview:
          "Karte ist beantragt, PIN kommt getrennt. Unterschriftsberechtigung…",
      },
      {
        id: "m-306",
        folder: "Inbox",
        subject: "Herbstabschluss: Laubsäcke, Kompost, Rückfragen",
        author: "Nachbarschaftshilfe <buero@nhn-nk.example>",
        recipients: "vorstand@feldverein.org",
        ago: 25 * DAY,
        read: true,
        preview:
          "Die 12 Laubsäcke sind abgeholt. Kompostplatz bleibt bis Dezember…",
      },
      {
        id: "m-307",
        folder: "Inbox",
        subject: "Mitgliedsbeitrag 2026: 24 Überweisungen offen",
        author: "Rainer Stemm <rainer@feldverein.org>",
        recipients: "vorstand@feldverein.org",
        ago: 30 * DAY,
        read: true,
        preview:
          "Stand heute: 24 Mitglieder haben noch nicht überwiesen. Liste…",
      },
    ],
  },
];

/* ---------- seed compilation ---------- */

interface CompiledMessage {
  summary: MessageSummary;
  detail: Omit<
    MessageDetail,
    | "id"
    | "folderPath"
    | "subject"
    | "author"
    | "recipients"
    | "ccList"
    | "date"
    | "tags"
  >;
}

function compile(): {
  accounts: Account[];
  folders: Folder[];
  messages: Map<string, CompiledMessage>;
} {
  const accounts: Account[] = [];
  const folders: Folder[] = [];
  const messages = new Map<string, CompiledMessage>();
  const now = Date.now();

  ACCOUNT_SEEDS.forEach((seed, index) => {
    accounts.push({
      id: seed.id,
      label: seed.label || seed.email,
      email: seed.email,
      type: seed.type,
      colorIndex: index % ACCOUNT_PALETTE_SIZE,
      identities: [
        {
          id: `${seed.id}-id1`,
          email: seed.email,
          name: seed.label || seed.email,
          isDefault: true,
        },
      ],
    });
    const pathByFolder = new Map<string, string>();
    /** WP 3.3: folder paths nest by depth — a depth-1 folder is a child of
     *  the nearest preceding shallower folder, so collapse/chevron logic
     *  sees real parent-child structure (like Thunderbird's tree). */
    const depthPaths = new Map<number, string>();
    depthPaths.set(-1, `imap://${encodeURIComponent(seed.email)}@mail.example`);
    for (const folderSeed of seed.folders) {
      const parent =
        depthPaths.get(folderSeed.depth - 1) ?? depthPaths.get(-1)!;
      const path = `${parent}/${folderSeed.name}`;
      depthPaths.set(folderSeed.depth, path);
      pathByFolder.set(folderSeed.name, path);
      folders.push({
        path,
        name: folderSeed.name,
        kind: folderSeed.kind,
        accountId: seed.id,
        total: 0,
        unread: 0,
        depth: folderSeed.depth,
        favorite: folderSeed.kind === "inbox",
      });
    }
    for (const m of seed.messages) {
      const folderPath =
        pathByFolder.get(m.folder) ?? pathByFolder.get("Inbox")!;
      const date = new Date(now - m.ago).toISOString();
      const plainBody = m.body ?? generatedBody(m);
      // Demo drafts open in the composer too (drafts register → Tiptap),
      // and Tiptap is no markdown renderer — store them as HTML so the
      // composer shows exactly what the reader shows. (Real IMAP text
      // drafts land as plain text the same way.)
      const isDraftSeed = m.folder === "Drafts";
      messages.set(m.id, {
        summary: {
          id: m.id,
          folderPath,
          subject: m.subject,
          author: m.author,
          recipients: m.recipients,
          ccList: m.ccList ?? "",
          date,
          read: m.read ?? false,
          flagged: m.flagged ?? false,
          tags: m.tags ?? [],
          preview: m.preview,
          hasAttachments:
            m.attachments && m.attachments.length > 0 ? true : undefined,
        },
        detail: {
          body: isDraftSeed
            ? `<p>${escapeHtml(plainBody).replaceAll("\n", "<br />")}</p>`
            : plainBody,
          bodyFormat: isDraftSeed ? "html" : "markdown",
          attachments: m.attachments ?? [],
          authentication: m.auth,
          bodyTruncated: false,
        },
      });
    }
  });

  for (const folder of folders) {
    let total = 0;
    let unread = 0;
    for (const row of messages.values()) {
      if (row.summary.folderPath !== folder.path) continue;
      total += 1;
      if (!row.summary.read) unread += 1;
    }
    folder.total = total;
    folder.unread = unread;
  }
  return { accounts, folders, messages };
}

function generatedBody(seed: Seed): string {
  // review #20: the body is the entry's content — demo meta commentary
  // lives in exactly one place (the rail footer's demo banner), never in
  // a row preview or a body paragraph.
  return seed.preview;
}

/* ---------- Phase 4 demo data: contacts, agenda ---------- */

const CONTACT_BOOKS = [
  {
    addressBookId: "jsaddrbook://abook.sqlite",
    name: "Personal Address Book",
    readOnly: false,
    default: true,
  },
  {
    addressBookId: "jsaddrbook://history.sqlite",
    name: "Collected Addresses",
    readOnly: false,
    default: false,
  },
];

interface ContactSeed {
  id: string;
  book: string;
  displayName: string;
  firstName?: string;
  lastName?: string;
  emails: string[];
  phones?: Array<{ type: string; number: string }>;
  addresses?: Array<{
    type: string;
    street?: string;
    city?: string;
    postalCode?: string;
  }>;
  organization?: string;
  title?: string;
  note?: string;
  birthday?: string;
}

const CONTACT_SEEDS: ContactSeed[] = [
  {
    id: "c-mareike",
    book: "jsaddrbook://abook.sqlite",
    displayName: "Mareike Sander",
    firstName: "Mareike",
    lastName: "Sander",
    emails: ["mareike@sander-bauhaus.de"],
    phones: [{ type: "mobile", number: "+49 172 5350081" }],
    organization: "Sander-Bauhaus Medien GmbH",
    title: "Geschäftsführung",
    note: "Bevorzugt Montags-Voicecalls. Katalog-Druck läuft immer über Druckwerk Neukölln.",
    birthday: "1984-03-17",
  },
  {
    id: "c-jonas",
    book: "jsaddrbook://abook.sqlite",
    displayName: "Jonas Feld",
    firstName: "Jonas",
    lastName: "Feld",
    emails: ["jonas@sander-bauhaus.de"],
    organization: "Sander-Bauhaus Medien GmbH",
    title: "Projektleitung",
  },
  {
    id: "c-zeynep",
    book: "jsaddrbook://abook.sqlite",
    displayName: "Zeynep Aydın",
    firstName: "Zeynep",
    lastName: "Aydın",
    emails: ["zeynep@druckwerk-nk.de"],
    phones: [
      { type: "work", number: "+49 30 63901728" },
      { type: "mobile", number: "+49 176 44223009" },
    ],
    organization: "Druckwerk Neukölln",
    addresses: [
      {
        type: "work",
        street: "Werkstraße 12",
        city: "Berlin",
        postalCode: "12043",
      },
    ],
    note: "UV-Großformat seit 2026. Papierbestellungen bis Freitag 12 Uhr für die Folgewoche.",
  },
  {
    id: "c-jannis",
    book: "jsaddrbook://abook.sqlite",
    displayName: "Jannis Roth",
    firstName: "Jannis",
    lastName: "Roth",
    emails: ["jannis@wernerstudio.de"],
    phones: [{ type: "mobile", number: "+49 157 81234867" }],
  },
  {
    id: "c-tuana",
    book: "jsaddrbook://abook.sqlite",
    displayName: "Tuana Kaya",
    firstName: "Tuana",
    lastName: "Kaya",
    emails: ["tuana@feldverein.org"],
    organization: "Feldverein Neukölln",
    birthday: "1991-11-30",
  },
  {
    id: "c-rainer",
    book: "jsaddrbook://abook.sqlite",
    displayName: "Rainer Stemm",
    firstName: "Rainer",
    lastName: "Stemm",
    emails: ["rainer@feldverein.org"],
    phones: [{ type: "home", number: "+49 30 5512944" }],
  },
  {
    id: "c-lena",
    book: "jsaddrbook://abook.sqlite",
    displayName: "Lena Buchbach",
    firstName: "Lena",
    lastName: "Buchbach",
    emails: ["lena@buchgruppe-nk.de"],
    phones: [{ type: "mobile", number: "+49 176 90877612" }],
  },
  {
    id: "c-hetzner",
    book: "jsaddrbook://history.sqlite",
    displayName: "Hetzner Online GmbH",
    emails: ["rechnung@hetzner.de"],
    organization: "Hetzner Online GmbH",
  },
  {
    id: "c-dhl",
    book: "jsaddrbook://history.sqlite",
    displayName: "DHL Paket",
    emails: ["noreply@dhl.de"],
  },
];

const CALENDAR_SEEDS = [
  {
    id: "cal-atelier",
    name: "Atelier",
    supportsEvents: true,
    supportsTasks: true,
    disabled: false,
  },
  {
    id: "cal-holidays",
    name: "Feiertage",
    supportsEvents: true,
    supportsTasks: false,
    disabled: false,
  },
  {
    id: "cal-archive",
    name: "Archiv (lokal)",
    supportsEvents: true,
    supportsTasks: true,
    disabled: true,
  },
];

/** An event at `day` offset from today, `hour`:{minute} local, lasting minutes. */
function at(
  day: number,
  hour?: number,
  minute = 0,
  durationMinutes = 60,
): { start: string; end: string; allDay: boolean } {
  const start = new Date();
  start.setDate(start.getDate() + day);
  if (hour === undefined) {
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { start: start.toISOString(), end: end.toISOString(), allDay: true };
  }
  start.setHours(hour, minute, 0, 0);
  const end = new Date(start.getTime() + durationMinutes * 60_000);
  return { start: start.toISOString(), end: end.toISOString(), allDay: false };
}

const EVENT_SEEDS: Array<{
  id: string;
  calendarId: string;
  title: string;
  location?: string;
  slot: ReturnType<typeof at>;
  recurring?: boolean;
  status?: "tentative" | "confirmed" | "cancelled";
  showAs?: "busy" | "free";
  reminders?: number[];
}> = [
  {
    id: "e-vorstand",
    calendarId: "cal-atelier",
    title: "Vorstandssitzung — Logo R2",
    location: "Atelier / Meet",
    slot: at(0, 10, 0, 90),
    status: "confirmed",
    showAs: "busy",
    reminders: [15],
  },
  {
    id: "e-druck",
    calendarId: "cal-atelier",
    title: "Druckabnahme Banner",
    location: "Druckwerk Neukölln",
    slot: at(0, 14, 0, 90),
    status: "tentative",
    showAs: "busy",
  },
  {
    id: "e-geburtstag",
    calendarId: "cal-atelier",
    title: "Tuana hat Geburtstag",
    slot: at(0),
    recurring: true,
    showAs: "free",
  },
  {
    id: "e-essen",
    calendarId: "cal-atelier",
    title: "Familienessen",
    slot: at(4, 12, 30, 120),
  },
  // TODAY evening — the cancelled chip must render on the DEFAULT agenda
  // page for every run date (at +5 it fell outside the week window unless
  // the run happened on a Monday/Tuesday — a date-dependent flake the
  // verdict contract exposed).
  {
    id: "e-vernissage",
    calendarId: "cal-atelier",
    title: "Vernissage Katalog",
    location: "Sander-Bauhaus Foyer",
    slot: at(0, 18, 0, 180),
    status: "cancelled",
    reminders: [30, 10],
  },
  {
    id: "e-advent",
    calendarId: "cal-holidays",
    title: "Erster Advent",
    slot: at(5),
  },
];

const TASK_SEEDS = [
  {
    id: "t-saatgut",
    calendarId: "cal-atelier",
    title: "Saatgut-Bestellung stellen",
    dueInDays: 5,
    completed: false,
    priority: 5,
  },
  {
    id: "t-bildrechte",
    calendarId: "cal-atelier",
    title: "Bildrechte Ruster klären",
    dueInDays: 2,
    completed: false,
    priority: 1,
  },
  {
    id: "t-rechnung",
    calendarId: "cal-atelier",
    title: "Wasserhahn-Rechnung einreichen",
    dueInDays: -3,
    completed: true,
    priority: 9,
  },
];

/* ---------- operator-aware mock search ---------- */

function tokenize(query: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(query)) !== null) {
    tokens.push(match[1] !== undefined ? `"${match[1]}"` : match[2]);
  }
  return tokens;
}

interface ParsedQuery {
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  participant?: string;
  words: string[];
}

function parseQuery(query: string): ParsedQuery {
  const parsed: ParsedQuery = { words: [] };
  let leadOperator: keyof Omit<ParsedQuery, "words"> | null = null;
  for (const token of tokenize(query)) {
    const lead = token.match(/^(from|to|cc|subject|participant):$/i);
    if (lead) {
      leadOperator = lead[1]!.toLowerCase() as keyof Omit<ParsedQuery, "words">;
      continue;
    }
    const op = token.match(/^(from|to|cc|subject|participant):(.*)$/i);
    if (op) {
      const key = op[1]!.toLowerCase() as keyof Omit<ParsedQuery, "words">;
      const value = op[2].replace(/^"|"$/g, "");
      parsed[key] =
        key === "subject" ? `${parsed[key] ?? ""} ${value}`.trim() : value;
      leadOperator = null;
      continue;
    }
    if (leadOperator) {
      const value = token.replace(/^"|"$/g, "");
      parsed[leadOperator] = `${parsed[leadOperator] ?? ""} ${value}`.trim();
      leadOperator = null;
      continue;
    }
    parsed.words.push(token.replace(/^"|"$/g, "").toLowerCase());
  }
  return parsed;
}

function textMatch(hay: string, needle: string): boolean {
  return hay.toLowerCase().includes(needle.toLowerCase());
}

/** True when the folder URI is a Drafts folder (group picks skip drafts). */
function isDraftFolder(folderPath: string): boolean {
  return folderPath.endsWith("/Drafts");
}

/** Mock stand-in for the addon's date filter: a DateRange → the inclusive
 *  [start, end) ISO instants a fixture's `ago:`-derived date must satisfy.
 *  null = unbounded on that side. */
function dateRangeCutoff(range: DateRange): {
  start: string | null;
  end: string | null;
} {
  if (range === "default" || range === "all") return { start: null, end: null };
  const now = Date.now();
  const DAY = 86_400_000;
  if (range === "today") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const end = new Date(now);
    end.setHours(23, 59, 59, 999);
    return { start: start.toISOString(), end: end.toISOString() };
  }
  if (range === "7d" || range === "30d") {
    return {
      start: new Date(now - (range === "7d" ? 7 : 30) * DAY).toISOString(),
      end: null,
    };
  }
  if (range === "month") {
    const start = new Date(now);
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    return { start: start.toISOString(), end: null };
  }
  return {
    start: range.start ? new Date(range.start).toISOString() : null,
    end: range.end ? new Date(range.end).toISOString() : null,
  };
}

/* ---------- the backend ---------- */

/** The mock's probe fixture: the tools the LIVE deployment listed BEFORE
 *  the Tier 3 gate flip (the enabled 21, send/deletes never enabled).
 *  Deliberately kept at the pre-flip mirror so the offline suite's
 *  pre-flip assertions stay deterministic — the deployment itself flipped
 *  on 2026-11-25 (tools/list is now 25 incl. sendMail/deleteMessages/
 *  emptyTrash/emptyJunk; verified live 2026-12-06), and the real backend
 *  probes tools/list directly, so the live UI lights up from the probe,
 *  not from this fixture. WP 7.x flows simulate the flipped state via
 *  `options.tools` (tests) or the harness-only localStorage
 *  "letterfold.mockTools" (honored only in an explicit test context —
 *  sessionStorage "letterfold.e2e" — so no demo session can reshape the
 *  mirror). */
export const MOCK_LIVE_TOOLS = [
  "listAccounts",
  "listFolders",
  "searchMessages",
  "getMessage",
  "getMessages",
  "saveDraft",
  "listCalendars",
  "listEvents",
  "listCategories",
  "listTasks",
  "listAddressBooks",
  "searchContacts",
  "getContact",
  "replyToMessage",
  "forwardMessage",
  "getRecentMessages",
  "updateMessage",
  "createFolder",
  "listFilters",
  "applyFilters",
  "getAccountAccess",
];

/** Tools the seam may never report as enabled, whatever the override says
 *  (the UI mirrors the server gate; the mock must not fantasize). Overridable
 *  ONLY for the send/delete pair (Tier 3 flips them server-side). */
const FORBIDDEN_TOOLS = new Set([
  "displayMessage",
  "deleteFolder",
  "renameFolder",
  "moveFolder",
]);

/** WP 2.11: the live backend's arrival trigger lives here so the harnesses
 *  can fire a demo arrival deterministically (45 s/120 s timers are too
 *  slow and too flaky). A real exported trigger — importable, testable —
 *  never a window shim. WP 4.2: `{ scoped: true }` announces the arrival
 *  WITH its journal scope (the real journal always does). */
const mockArrivalTriggers: Array<(options?: { scoped?: boolean }) => void> = [];

/** Fire one demo arrival on the current mock backend. No-op when no mock
 *  backend has been created yet. */
export function __letterfoldMockArrive(options?: { scoped?: boolean }): void {
  for (const trigger of mockArrivalTriggers) trigger(options);
}

export interface MockBackendOptions {
  /** Overrides the probe fixture (tests/harnesses). Filtered against the
   *  seam's hard-forbidden list; the default stays the honest mirror. */
  tools?: string[];
  /** P2 item 9: fail updateMessages AFTER this many applied items,
   *  throwing a PartialUpdateError carrying the applied ids. Undefined =
   *  never fails. Tests-only injection of the chunked-batch failure. */
  failUpdatesAfter?: number;
}

export function createMockBackend(
  options: MockBackendOptions = {},
): MailBackend {
  /** The probe fixture: an explicit override (tests), or the localStorage
   *  override in an EXPLICIT TEST CONTEXT (harnesses), else the honest
   *  live mirror. The test context is opt-in: a harness leaves
   *  sessionStorage "letterfold.e2e" = "1" via addInitScript before the app
   *  boots. A plain demo visitor with a stray "letterfold.mockTools" key gets
   *  the honest mirror — the knob must not be reachable from any demo
   *  session (review fix). */
  const overrideTools =
    options.tools ??
    (() => {
      try {
        if (sessionStorage.getItem("letterfold.e2e") !== "1") return null;
        const raw = localStorage.getItem("letterfold.mockTools");
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
          ? parsed.filter((t): t is string => typeof t === "string")
          : null;
      } catch {
        return null;
      }
    })();
  const probeTools = (overrideTools ?? MOCK_LIVE_TOOLS).filter(
    (t) => !FORBIDDEN_TOOLS.has(t),
  );

  const compiled = compile();
  const threadKeys = new Map<string, string>();
  /** Draft id → the message it quotes (reply/forward drafts keep the quote on autosave). */
  const draftQuotes = new Map<string, string>();
  for (const seed of ACCOUNT_SEEDS) {
    for (const m of seed.messages) {
      if (m.thread) threadKeys.set(m.id, m.thread);
    }
  }
  /** Copy collapsing (dedupByMessageId defaults true live): dupKey → member ids. */
  const dupKeys = new Map<string, string[]>();
  const dupKeyByMessage = new Map<string, string>();
  for (const seed of ACCOUNT_SEEDS) {
    for (const m of seed.messages) {
      if (!m.dupKey) continue;
      const ids = dupKeys.get(m.dupKey) ?? [];
      if (!ids.includes(m.id)) ids.push(m.id);
      dupKeys.set(m.dupKey, ids);
      dupKeyByMessage.set(m.id, m.dupKey);
    }
  }
  /** The dedup key of a message id, or undefined when it has no copies. */
  function findDupKey(id: string): string | undefined {
    return dupKeyByMessage.get(id);
  }

  /** WP 3.2: the demo virtual folders (created in "Thunderbird" — i.e.
   *  seeded) plus whatever the session created. Scoped searches re-run the
   *  conditions instead of prefix-matching a path (the honest fallback). */
  const savedSearches: Array<{
    folder: Folder;
    conditions: SavedSearchCondition[];
  }> = [
    {
      folder: {
        path: "imap://ada%40wernerstudio.de@mail.example/Rechnungen",
        name: "Invoices",
        kind: "savedsearch",
        accountId: "account1",
        total: 0,
        unread: 0,
        depth: 0,
        favorite: false,
      },
      conditions: [{ field: "subject", op: "contains", value: "Rechnung" }],
    },
    {
      folder: {
        path: "imap://vorstand%40feldverein.org@mail.example/Vereins-Druck",
        name: "Print jobs",
        kind: "savedsearch",
        accountId: "account3",
        total: 0,
        unread: 0,
        depth: 0,
        favorite: false,
      },
      conditions: [{ field: "subject", op: "contains", value: "Druck" }],
    },
  ];
  function savedSearchByPath(path: string) {
    return savedSearches.find((s) => s.folder.path === path) ?? null;
  }

  /** WP 3.1: the Sync-now demo arrival — one fixture mail per refresh,
   *  capped so the demo register doesn't grow without bound. */
  const syncArrivals = new Set<string>();

  let lastUnread = countUnread();

  /** The demo mail-event listeners (WP 2.11: backend-level set so both the
   *  scheduled and the harness-triggered arrivals reach every listener). */
  const mailListeners = new Set<MailEventCallback>();

  /** Monotonic suffix so two arrivals in the same millisecond (a harness
   *  burst) can never collide on one register id. */
  let demoArrivalSeq = 0;

  /** Inject one demo arrival into the register and announce it. WP 4.2:
   *  `scoped` rides the journal scope of the arrival's folder. */
  function fireArrival(seed: {
    subject: string;
    author: string;
    accountId: string;
    scoped?: boolean;
  }) {
    const account = compiled.accounts.find((a) => a.id === seed.accountId);
    const inbox = compiled.folders.find(
      (f) => f.accountId === seed.accountId && f.kind === "inbox",
    );
    if (!account || !inbox) return;
    const id = `demo-${Date.now().toString(36)}-${demoArrivalSeq++}`;
    const row: CompiledMessage = {
      summary: {
        id,
        folderPath: inbox.path,
        subject: seed.subject,
        author: seed.author,
        recipients: account.email,
        ccList: "",
        date: new Date().toISOString(),
        read: false,
        flagged: false,
        tags: [],
        // review #20: the arrival reads as MAIL — plausible fictional
        // content, no harness commentary in the row or the body
        preview:
          "PR #412 merged — the release notes still name the Logo refresh entry; worth a look before Friday…",
        hasAttachments: undefined,
      },
      detail: {
        body: "**PR #412 merged into main.** The rebase landed Variant C's reductions. The release notes still carry the old Logo refresh wording — worth checking before Friday's build.",
        bodyFormat: "markdown",
        attachments: [],
        authentication: undefined,
        bodyTruncated: false,
      },
    };
    compiled.messages.set(id, row);
    inbox.total += 1;
    inbox.unread += 1;
    const unread = countUnread();
    const event: MailEvent = {
      unread,
      previous: lastUnread,
      ts: new Date().toISOString(),
      ...(seed.scoped
        ? { changed: [{ accountId: seed.accountId, folderPath: inbox.path }] }
        : {}),
    };
    lastUnread = unread;
    for (const listener of mailListeners) listener(event);
  }

  /** WP 2.11: the harness trigger registry — last backend wins (one app
   *  instance per run). */
  mockArrivalTriggers.length = 0;
  mockArrivalTriggers.push((options?: { scoped?: boolean }) => {
    fireArrival({
      subject: "[wernerstudio/atelier-api] Zeynep merged PR #412 into main",
      author: "GitHub <notifications@github.com>",
      accountId: "account1",
      scoped: options?.scoped === true,
    });
  });

  function countUnread(): number {
    let unread = 0;
    for (const folder of compiled.folders) {
      if (folder.kind === "trash" || folder.kind === "junk") continue;
      unread += folder.unread;
    }
    return unread;
  }

  /** Folder tallies after an in-memory write (same loop compile() runs). */
  function recomputeTallies() {
    for (const folder of compiled.folders) {
      let total = 0;
      let unread = 0;
      for (const row of compiled.messages.values()) {
        if (row.summary.folderPath !== folder.path) continue;
        total += 1;
        if (!row.summary.read) unread += 1;
      }
      folder.total = total;
      folder.unread = unread;
    }
  }

  /** Thread membership is transitive: any member id resolves the whole thread. */
  function threadOfMessage(id: string): string | null {
    return threadKeys.get(id) ?? null;
  }

  /* ---- W2 drafts: the demo compose helpers (closure over the register) ---- */

  function recipientsHeader(recipients?: Recipient[]): string {
    return (recipients ?? [])
      .filter((r) => r.email)
      .map((r) =>
        r.name && r.name !== r.email ? `${r.name} <${r.email}>` : r.email,
      )
      .join(", ");
  }

  /** The register's preview line from any body: tags stripped, whitespace
   *  collapsed — a saved HTML draft's preview must never leak raw markup
   *  into the list (the real addon previews rendered text too). */
  function previewOf(body: string): string {
    return body
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
  }

  /** The demo Drafts folder of an account — made on first use. */
  function draftsFolderFor(accountId: string): Folder {
    const existing = compiled.folders.find(
      (f) => f.accountId === accountId && f.kind === "drafts",
    );
    if (existing) return existing;
    const root = compiled.folders.find((f) => f.accountId === accountId);
    const path = `${root ? root.path.slice(0, root.path.lastIndexOf("/")) : "imap://demo@mail.example"}/Drafts`;
    const folder: Folder = {
      path,
      name: "Drafts",
      kind: "drafts",
      accountId,
      total: 0,
      unread: 0,
      depth: 0,
      favorite: false,
    };
    compiled.folders.push(folder);
    return folder;
  }

  /** Store (or rewrite) one demo draft, mirroring the addon's contract.
   *  keepQuote=true with draftId replaces the typed text and keeps the
   *  quote block the demo added when the draft was created (reply/fwd);
   *  undefined fields keep what the demo draft already has. WP 5.1:
   *  a provided attachment list REPLACES the draft's set (the composer
   *  sends full lists); WP 5.3: isHtml false (omitted) stores text. */
  function storeDraft(
    fields: DraftFields,
    draftId: string | undefined,
    keepQuote: boolean,
    meta: { from: string; subject?: string; quoteOf?: CompiledMessage },
  ): DraftResult {
    let row = draftId ? compiled.messages.get(draftId) : undefined;
    const identityAccount =
      compiled.accounts.find((a) =>
        a.identities.some((i) => i.email === meta.from),
      ) ?? compiled.accounts[0]!;
    const drafts = draftsFolderFor(identityAccount.id);
    const to = recipientsHeader(fields.to);
    const cc = recipientsHeader(fields.cc);
    const subject =
      fields.subject !== undefined
        ? fields.subject
        : (row?.summary.subject ?? "");
    const quoteId =
      meta.quoteOf?.summary.id ??
      (draftId ? draftQuotes.get(draftId) : undefined);
    const quoted = quoteId ? compiled.messages.get(quoteId) : undefined;
    // Quote block: appended when a reply/forward creates the draft, and kept
    // on updates only while keepQuote asks for it (autosave path).
    const keepQuoteBlock =
      meta.quoteOf !== undefined || (draftId !== undefined && keepQuote);
    const isText = fields.isHtml !== true;
    const quote =
      quoted && keepQuoteBlock && fields.body !== undefined
        ? `\n\n<blockquote><p>On ${quoted.summary.date}, ${quoted.summary.author} wrote:</p><p>${escapeHtml(quoted.detail.body)}</p></blockquote>`
        : "";
    const bodyHtml =
      fields.body !== undefined
        ? isText
          ? fields.body // plain-text draft: stored verbatim, format "text"
          : /<[a-z][\s\S]*>/i.test(fields.body)
            ? fields.body // already HTML (forward quotes): store verbatim
            : `<p>${escapeHtml(fields.body).replaceAll("\n", "<br />")}</p>${quote}`
        : (row?.detail.body ?? "");
    if (row) {
      row.summary.subject = subject;
      if (fields.to !== undefined) row.summary.recipients = to;
      if (fields.cc !== undefined) row.summary.ccList = cc;
      if (fields.body !== undefined) {
        row.detail.body = bodyHtml;
        row.detail.bodyFormat = isText ? "text" : "html";
        // Derived fields ride every body rewrite (the addon's rewrite is a
        // new IMAP APPEND — the register's row moves with it).
        row.summary.preview = previewOf(bodyHtml);
        row.summary.date = new Date().toISOString();
      }
      // WP 5.1: a provided list replaces the draft's set (WYSIWYG); an
      // omitted list keeps whatever the draft already holds.
      if (fields.attachments !== undefined)
        row.detail.attachments = fields.attachments.map((a) => ({
          name: a.name,
          contentType: a.contentType,
          size: Math.floor((a.content.length * 3) / 4),
        }));
      // the summary's attachment badge follows the draft's ACTUAL set
      row.summary.hasAttachments =
        row.detail.attachments.length > 0 ? true : undefined;
      // An identity switch between saves re-files the draft under the new
      // account's Drafts folder (the addon files by the From identity).
      if (row.summary.folderPath !== drafts.path)
        row.summary.folderPath = drafts.path;
      if (quoteId) draftQuotes.set(row.summary.id, quoteId);
    } else {
      const id = `m-draft-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4)}`;
      const summary: MessageSummary = {
        id,
        folderPath: drafts.path,
        subject: subject || "(no subject)",
        author: meta.from,
        recipients: to,
        ccList: cc,
        date: new Date().toISOString(),
        read: true,
        flagged: false,
        tags: [],
        preview: previewOf(bodyHtml || (fields.body ?? "")),
        hasAttachments:
          fields.attachments && fields.attachments.length > 0
            ? true
            : undefined,
      };
      row = {
        summary,
        detail: {
          body: bodyHtml,
          bodyFormat: isText ? "text" : "html",
          attachments: (fields.attachments ?? []).map((a) => ({
            name: a.name,
            contentType: a.contentType,
            size: Math.floor((a.content.length * 3) / 4),
          })),
          authentication: undefined,
          bodyTruncated: false,
        },
      };
      compiled.messages.set(id, row);
      if (quoteId) draftQuotes.set(id, quoteId);
    }
    recomputeTallies();
    lastUnread = countUnread();
    return {
      success: true,
      messageId: row.summary.id,
      folderPath: drafts.path,
      subject,
      to,
    };
  }

  return {
    kind: "mock",

    async listAccounts() {
      return compiled.accounts;
    },

    async listFolders(accountId) {
      return compiled.folders.filter(
        (f) => !accountId || f.accountId === accountId,
      );
    },

    async searchMessages(query: MessageQuery): Promise<SearchResult> {
      const parsed = parseQuery(query.text ?? "");
      // Per-query copies: this pass annotates summaries (matched
      // attachments, dup locations) — the compiled register stays pristine.
      let rows = [...compiled.messages.values()].map((m) => ({
        ...m,
        summary: { ...m.summary },
      }));
      /** Addon-voice warnings (unknown tag, ignored short terms) ride the
       *  same envelope field the real sidecar surfaces. */
      const warnings: string[] = [];

      if (query.scopeFolder) {
        const saved = savedSearchByPath(query.scopeFolder);
        if (saved) {
          // A virtual folder is not a path scope — its conditions re-run
          // over the visible corpus (subject contains …). The corpus stays
          // VISIBLE: Trash and Junk never surface through a saved search
          // (same posture as the whole-register search below).
          const trashish = new Set(
            compiled.folders
              .filter((f) => f.kind === "trash" || f.kind === "junk")
              .map((f) => f.path),
          );
          rows = rows.filter((m) => !trashish.has(m.summary.folderPath));
          for (const condition of saved.conditions) {
            if (condition.field === "subject" && condition.op === "contains") {
              const needle = condition.value.toLowerCase();
              rows = rows.filter((m) =>
                m.summary.subject.toLowerCase().includes(needle),
              );
            }
          }
        } else {
          const prefix = query.scopeFolder;
          rows = rows.filter((m) => m.summary.folderPath.startsWith(prefix));
        }
      }
      if (query.unreadOnly) rows = rows.filter((m) => !m.summary.read);
      if (query.flaggedOnly) rows = rows.filter((m) => m.summary.flagged);
      if (query.tag) {
        if (!KNOWN_TAGS.includes(query.tag)) {
          warnings.push(
            `Unknown tag “${query.tag}” — known tags: ${KNOWN_TAGS.join(", ")}`,
          );
        }
        rows = rows.filter((m) => m.summary.tags.includes(query.tag!));
      }
      if (query.dateRange && query.dateRange !== "default") {
        const cutoff = dateRangeCutoff(query.dateRange);
        if (cutoff.start !== null)
          rows = rows.filter((m) => m.summary.date >= cutoff.start!);
        if (cutoff.end !== null)
          rows = rows.filter((m) => m.summary.date <= cutoff.end!);
      } else {
        // Mirror the real wire builder (searchArgs, WP 4.4): the DEFAULT
        // view bounds to the last 14 days (the full-corpus walk stays
        // opt-in via "All time"), an unscoped TYPED query gets the wide
        // 365-day bound, and scoped/grouped queries stay unbounded — a
        // folder walk is cheap by construction. The demo register used to
        // show everything on boot, diverging from the live default page.
        const isDefaultView =
          !(query.text ?? "") &&
          !query.scopeFolder &&
          !query.unreadOnly &&
          !query.flaggedOnly &&
          !query.searchBody &&
          !query.tag &&
          !query.attachmentName &&
          !query.attachmentType &&
          !query.groupBy;
        const days = isDefaultView
          ? 14
          : (query.text || query.searchBody) &&
              !query.scopeFolder &&
              !query.groupBy
            ? 365
            : null;
        if (days !== null) {
          const bound = new Date(Date.now() - days * DAY).toISOString();
          rows = rows.filter((m) => m.summary.date >= bound);
        }
      }
      if (!query.scopeFolder) {
        // Mirror the sidecar: whole-register searches skip Trash and Junk.
        const trashish = new Set(
          compiled.folders
            .filter((f) => f.kind === "trash" || f.kind === "junk")
            .map((f) => f.path),
        );
        rows = rows.filter((m) => !trashish.has(m.summary.folderPath));
      }
      rows.sort((a, b) => b.summary.date.localeCompare(a.summary.date));

      // WP 1.6: the addon collapses copies by default (dedupByMessageId
      // defaults true) — newest copy wins, others listed in dupLocations.
      // Membership is computed within the scoped corpus (a folder-scoped
      // query only knows the copies it can see).
      const seenDup = new Map<string, string[]>();
      rows = rows.filter((m) => {
        const key = findDupKey(m.summary.id);
        if (!key) return true;
        const members = seenDup.get(key);
        if (members) {
          members.push(m.summary.id);
          return false;
        }
        seenDup.set(key, [m.summary.id]);
        return true;
      });

      rows = rows.filter((m) => {
        const s = m.summary;
        if (parsed.from && !textMatch(s.author, parsed.from)) return false;
        if (parsed.to && !textMatch(`${s.recipients} ${s.ccList}`, parsed.to))
          return false;
        if (parsed.cc && !textMatch(s.ccList, parsed.cc)) return false;
        if (parsed.subject && !textMatch(s.subject, parsed.subject))
          return false;
        if (parsed.participant) {
          const domains = parsed.participant
            .split(",")
            .map((d) => d.trim().replace(/^@?/, "").toLowerCase())
            .filter(Boolean);
          const addresses =
            `${s.author} ${s.recipients} ${s.ccList}`.toLowerCase();
          if (!domains.some((d) => addresses.includes(`@${d}`))) return false;
        }
        if (query.attachmentName || query.attachmentType) {
          // WP 1.2: the filename substring and the MIME prefix must both
          // hold; matching files ride the row (matchedAttachments).
          const wantedName = query.attachmentName?.toLowerCase();
          const wantedType =
            query.attachmentType === "pdf"
              ? "application/pdf"
              : query.attachmentType === "image"
                ? "image/"
                : null;
          const hits = m.detail.attachments.filter((a) => {
            const nameOk =
              !wantedName || a.name.toLowerCase().includes(wantedName);
            const type = (a.contentType ?? "").toLowerCase();
            const typeOk = !wantedType || type.startsWith(wantedType);
            return nameOk && typeOk;
          });
          if (hits.length === 0) return false;
          m.summary.matchedAttachments = hits;
          return true;
        }
        if (query.searchBody) {
          // Gloda stand-in: quoted phrases or bare words, ALL must match in
          // the body; terms under 3 characters are ignored (addon rule) and
          // reported honestly.
          const terms = (
            parsed.words.length > 0 ? parsed.words : [parsed.subject ?? ""]
          ).filter(Boolean);
          const body = m.detail.body.toLowerCase();
          for (const term of terms) {
            if (term.length < 3) {
              if (
                !warnings.includes(
                  `Body search ignores terms under 3 characters (kept: “${term}”)`,
                )
              ) {
                warnings.push(
                  `Body search ignores terms under 3 characters (kept: “${term}”)`,
                );
              }
              continue;
            }
            if (!body.includes(term)) return false;
          }
          if (terms.every((t) => t.length < 3)) return true; // nothing left to require
          return true;
        }
        for (const word of parsed.words) {
          const hay =
            `${s.subject} ${s.author} ${s.recipients} ${s.ccList} ${s.preview}`.toLowerCase();
          if (!hay.includes(word)) return false;
        }
        return true;
      });

      // WP 1.6: dupLocations on the surviving copies (in-scope siblings).
      for (const row of rows) {
        const key = findDupKey(row.summary.id);
        if (!key) continue;
        const others = (seenDup.get(key) ?? [])
          .filter((id) => id !== row.summary.id)
          .map((id) => compiled.messages.get(id)?.summary.folderPath)
          .filter((p): p is string => Boolean(p));
        if (others.length > 0) row.summary.dupLocations = others;
      }

      const offset = query.offset ?? 0;
      const limit = query.maxResults ?? 50;

      if (query.groupBy === "sender" || query.groupBy === "thread") {
        const groups = new Map<string, typeof rows>();
        for (const row of rows) {
          const key =
            query.groupBy === "sender"
              ? row.summary.author
              : (threadOfMessage(row.summary.id) ?? row.summary.id);
          const bucket = groups.get(key) ?? [];
          if (bucket.length === 0) groups.set(key, bucket);
          bucket.push(row);
        }
        const mapped: Array<{
          row: (typeof rows)[number];
          members: typeof rows;
        }> = [];
        for (const [key, members] of groups) {
          void key;
          const newest = [...members]
            .sort((a, b) => b.summary.date.localeCompare(a.summary.date))
            .find((m) => !isDraftFolder(m.summary.folderPath));
          if (!newest) continue;
          mapped.push({ row: newest, members });
        }
        mapped.sort((a, b) =>
          b.row.summary.date.localeCompare(a.row.summary.date),
        );
        const page = mapped.slice(offset, offset + limit);
        const groupRows: GroupRow[] = page.map(({ row, members }) => ({
          kind: query.groupBy!,
          label:
            query.groupBy === "sender"
              ? row.summary.author
              : row.summary.subject,
          detail:
            query.groupBy === "sender"
              ? row.summary.subject
              : row.summary.author,
          count: members.length,
          unread: members.filter((m) => !m.summary.read).length,
          latestId: row.summary.id,
          latestFolderPath: row.summary.folderPath,
          latestDate: row.summary.date,
          firstDate: [...members].sort((a, b) =>
            a.summary.date.localeCompare(b.summary.date),
          )[0]!.summary.date,
        }));
        const warning = warnings[0];
        return {
          messages: [],
          groups: groupRows,
          totalMatches: mapped.length,
          offset,
          limit,
          hasMore: offset + limit < mapped.length,
          ...(warning ? { warning } : {}),
        };
      }

      const page = rows.slice(offset, offset + limit);
      const warning = warnings[0];
      return {
        messages: page.map((m) => m.summary),
        totalMatches: rows.length,
        offset,
        limit,
        hasMore: offset + limit < rows.length,
        ...(warning ? { warning } : {}),
      };
    },

    /** WP 1.8: countOnly totals from the same filter chain, no rows. */
    async countMessages(
      query: MessageQuery,
    ): Promise<{ count: number; incomplete: boolean }> {
      const full = await this.searchMessages({
        ...query,
        maxResults: 1,
        offset: 0,
      });
      return { count: full.totalMatches, incomplete: false };
    },

    /** WP 1.9: the recents digest from the fixture dates (same envelope as
     *  searchMessages; the demo register skips Trash/Junk like the tool). */
    async getRecentMessages(query: {
      daysBack?: number;
      unreadOnly?: boolean;
      maxResults?: number;
      offset?: number;
    }): Promise<SearchResult> {
      const days = query.daysBack ?? 7;
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      const trashish = new Set(
        compiled.folders
          .filter((f) => f.kind === "trash" || f.kind === "junk")
          .map((f) => f.path),
      );
      let rows = [...compiled.messages.values()].filter(
        (m) => m.summary.date >= cutoff && !trashish.has(m.summary.folderPath),
      );
      if (query.unreadOnly) rows = rows.filter((m) => !m.summary.read);
      rows.sort((a, b) => b.summary.date.localeCompare(a.summary.date));
      const offset = query.offset ?? 0;
      const limit = query.maxResults ?? 50;
      const page = rows.slice(offset, offset + limit);
      return {
        messages: page.map((m) => m.summary),
        totalMatches: rows.length,
        offset,
        limit,
        hasMore: offset + limit < rows.length,
      };
    },

    async getMessage(id, folderPath) {
      // WP 4.5: the honest equivalent of the real transport switch — in
      // the PREVIEW build (production bundle over demo data) the body
      // rides the GET route, exercising the workbox runtime cache exactly
      // as production does. Dev harnesses keep the in-memory register:
      // dev has no service worker, and the dev /api proxy must never see
      // demo ids.
      if (useSettingsStore().offlineBodyCache && import.meta.env.PROD) {
        const cached = await fetchMessagePayload(folderPath, id);
        if (cached) {
          const text = (value: unknown, fallback = ""): string =>
            typeof value === "string" ? value : fallback;
          return {
            id: text(cached.id) || id,
            folderPath: text(cached.folderPath) || folderPath,
            subject: text(cached.subject, "(no subject)"),
            author: text(cached.author),
            recipients: text(cached.recipients),
            ccList: text(cached.ccList),
            date: text(cached.date),
            tags: Array.isArray(cached.tags)
              ? cached.tags.filter((t): t is string => typeof t === "string")
              : [],
            body: text(cached.body),
            // The GET route pins bodyFormat html (sidecar parity): a
            // non-HTML cached body is the raw PLAIN part — mapping it as
            // markdown broke the WP 5.3 draft format lock exactly like the
            // real-backend bug this mirrors.
            bodyFormat:
              cached.bodyIsHtml === true
                ? ("html" as const)
                : ("text" as const),
            attachments: [],
            authentication: undefined,
            bodyTruncated: cached.bodyTruncated === true,
            ...(typeof cached.nextBodyOffset === "number" &&
            cached.nextBodyOffset > 0
              ? { nextBodyOffset: cached.nextBodyOffset }
              : {}),
          } satisfies MessageDetail;
        }
      }
      const row = compiled.messages.get(id);
      if (!row || row.summary.folderPath !== folderPath) {
        throw new Error("Message not found in the demo register.");
      }
      const s = row.summary;
      const detail: MessageDetail = {
        id: s.id,
        folderPath: s.folderPath,
        subject: s.subject,
        author: s.author,
        recipients: s.recipients,
        ccList: s.ccList,
        date: s.date,
        tags: s.tags,
        ...row.detail,
      };
      return detail;
    },

    async getThread(id) {
      // Demo conversations are keyed; the thread answer is cross-folder and
      // chronological (oldest first), mirroring the sidecar's threadOf.
      const key = threadOfMessage(id);
      const rows = key
        ? [...compiled.messages.values()].filter(
            (m) => threadOfMessage(m.summary.id) === key,
          )
        : [compiled.messages.get(id)].filter(
            (m): m is CompiledMessage => m !== undefined,
          );
      rows.sort((a, b) => a.summary.date.localeCompare(b.summary.date));
      return {
        messages: rows.map((m) => m.summary),
        totalMatches: rows.length,
        offset: 0,
        limit: 50,
        hasMore: false,
      };
    },

    async getMessages(items) {
      const details: MessageDetail[] = [];
      for (const item of items) {
        try {
          details.push(await this.getMessage(item.id, item.folderPath));
        } catch {
          /* per-item failures are tolerated, like the real batch tool */
        }
      }
      return details;
    },

    async getMessageBodyChunk(id, folderPath, offset) {
      const detail = await this.getMessage(id, folderPath);
      if (offset <= 0 || offset >= detail.body.length) {
        return { text: "", nextBodyOffset: undefined, bodyTruncated: false };
      }
      // The demo register never truncates; chunking is emulated for parity.
      return {
        text: detail.body.slice(offset),
        nextBodyOffset: undefined,
        bodyTruncated: false,
      };
    },

    /* ---- Stage 2: read-for-export (fabricated raw source, honest bytes) ---- */

    /** A minimal RFC 822 rendering of a demo record — enough for the .eml
     *  export flow to behave exactly as it does against the real sidecar.
     *  Honest MIME: a blank line separates headers from body (the old
     *  filter-on-empty-string dropped it), and the Content-Type names what
     *  the body actually is. */
    async getMessageSource(id, folderPath): Promise<MessageSource> {
      const detail = await this.getMessage(id, folderPath);
      const headers = [
        `Message-ID: <${detail.id}>`,
        `Date: ${detail.date}`,
        `From: ${detail.author}`,
        `To: ${detail.recipients || "(undisclosed-recipients)"}`,
        ...(detail.ccList ? [`Cc: ${detail.ccList}`] : []),
        `Subject: ${detail.subject}`,
        "MIME-Version: 1.0",
        `Content-Type: ${detail.bodyFormat === "html" ? "text/html" : "text/plain"}; charset=utf-8`,
        "Content-Transfer-Encoding: 8bit",
      ];
      const source = `${headers.join("\r\n")}\r\n\r\n${detail.body}`;
      return { bytes: new TextEncoder().encode(source) };
    },

    async getAttachment(
      id,
      folderPath,
      attachment,
    ): Promise<AttachmentPayload> {
      const detail = await this.getMessage(id, folderPath);
      const known = detail.attachments.find((a) => a.name === attachment.name);
      if (!known) throw new Error("Attachment not found in the demo register.");
      // Calendar invites carry honest VEVENT bytes so the .ics card (WP 2.7)
      // exercises the real parser against the demo register.
      if ((known.contentType ?? "").toLowerCase() === "text/calendar") {
        const ics = [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Letterfold Demo//EN",
          "BEGIN:VEVENT",
          `UID:${detail.id}-demo@letterfold`,
          `SUMMARY:${detail.subject}`,
          "DTSTART:20261201T090000Z",
          "DTEND:20261201T103000Z",
          "LOCATION:Atelier / Meet",
          "RRULE:FREQ=WEEKLY;COUNT=4",
          "END:VEVENT",
          "END:VCALENDAR",
          "",
        ].join("\r\n");
        return { bytes: new TextEncoder().encode(ics) };
      }
      // Deterministic demo bytes (never a real document): a header line, the
      // attachment name and padding — enough to prove the download path.
      const text = [
        `Letterfold demo attachment — ${known.name}`,
        `content-type: ${known.contentType ?? "application/octet-stream"}`,
        "",
      ]
        .join(" ")
        .padEnd(Math.min(known.size ?? 512, 640), "·");
      return { bytes: new TextEncoder().encode(text) };
    },

    /** WP 2.2: fabricated raw headers — the demo newsletter seeds carry
     *  List-Unsubscribe in all three shapes; parsed by the SAME exported
     *  parser the real backend uses (honest parity). */
    async getMessageHeaders(id, folderPath): Promise<MessageHeaders> {
      const row = compiled.messages.get(id);
      if (!row || row.summary.folderPath !== folderPath) {
        throw new Error("Message not found in the demo register.");
      }
      void folderPath;
      const seed = ACCOUNT_SEEDS.flatMap((a) => a.messages).find(
        (m) => m.id === id,
      );
      const lines = [
        "Message-ID: <" + id + "@demo.letterfold>",
        `From: ${row.summary.author}`,
        `To: ${row.summary.recipients}`,
        `Subject: ${row.summary.subject}`,
        `Date: ${row.summary.date}`,
        "MIME-Version: 1.0",
      ];
      if (seed?.unsub === "oneclick") {
        lines.push(
          "List-Unsubscribe: <mailto:leave-news@demo.letterfold>, <https://demo.letterfold/unsubscribe>",
          "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
        );
      } else if (seed?.unsub === "https") {
        lines.push("List-Unsubscribe: <https://demo.letterfold/unsubscribe>");
      } else if (seed?.unsub === "mailto") {
        lines.push("List-Unsubscribe: <mailto:leave-news@demo.letterfold>");
      }
      const headers = lines.join("\r\n");
      return { headers, unsubscribe: parseUnsubscribeInfo(headers) };
    },

    /** WP 2.1: the demo inline image — a tiny deterministic PNG for the
     *  seeded cid: reference (multipart/related stand-in). */
    async getMessageInlineImages(id): Promise<Record<string, Uint8Array>> {
      const row = compiled.messages.get(id);
      const seed = ACCOUNT_SEEDS.flatMap((a) => a.messages).find(
        (m) => m.id === id,
      );
      if (!row || !seed?.inlineCid) return {};
      return {
        "banner@counterfeit.coffee": base64ToBytes(PNG_1PX),
      };
    },

    /* ---- W1 organize (Round 3): demo writes, strictly in memory ---- */

    async updateMessages(
      items: MessageRef[],
      patch: MessagePatch,
    ): Promise<UpdateResult> {
      await delay(180); // let the optimistic UI be visible
      const tagChange =
        (patch.addTags?.length ?? 0) > 0 || (patch.removeTags?.length ?? 0) > 0;
      if (patch.moveTo !== undefined && patch.trash !== undefined) {
        throw new Error(
          "trash and moveTo are mutually exclusive — pick one destination.",
        );
      }
      if (
        (patch.moveTo !== undefined || patch.trash !== undefined) &&
        tagChange
      ) {
        throw new Error(
          "Tags and a move must not be combined in one call — apply them separately.",
        );
      }
      // WP 7.2: trash rides the same move machinery, destination = the
      // account's Trash folder (like the addon's updateMessage trash flag).
      let trashTargets: Map<string, Folder> | null = null;
      let accountRoots: Map<string, string> | null = null;
      if (patch.trash) {
        trashTargets = new Map();
        accountRoots = new Map();
        for (const folder of compiled.folders) {
          if (folder.kind === "trash")
            trashTargets.set(folder.accountId, folder);
          if (folder.depth === 0) {
            accountRoots.set(
              folder.accountId,
              folder.path.slice(0, folder.path.lastIndexOf("/")),
            );
          }
        }
      }
      let updated = 0;
      const notFound: string[] = [];
      let warning: string | undefined;
      // P2 item 9: the applied ids so far — an injected failure throws a
      // PartialUpdateError carrying them, mirroring the real backend's
      // chunked-batch contract (the store rolls back only the rest).
      const appliedIds: string[] = [];
      const failAfter = options.failUpdatesAfter;
      for (const item of items) {
        if (failAfter !== undefined && appliedIds.length >= failAfter) {
          throw new PartialUpdateError(
            "Demo batch failure — everything before this applied.",
            appliedIds,
          );
        }
        const row = compiled.messages.get(item.id);
        if (!row || row.summary.folderPath !== item.folderPath) {
          notFound.push(item.id);
          continue;
        }
        if (patch.read !== undefined) row.summary.read = patch.read;
        if (patch.flagged !== undefined) row.summary.flagged = patch.flagged;
        if (patch.moveTo !== undefined) row.summary.folderPath = patch.moveTo;
        if (patch.trash === true) {
          let trash: Folder | undefined;
          for (const [accountId, root] of accountRoots!) {
            if (item.folderPath.startsWith(`${root}/`)) {
              trash = trashTargets!.get(accountId);
              break;
            }
          }
          if (!trash) {
            warning =
              "This account has no Trash folder — the entry stays where it is.";
            continue;
          }
          row.summary.folderPath = trash.path;
        }
        if (tagChange) {
          const tags = new Set(row.summary.tags);
          for (const tag of patch.addTags ?? []) {
            // WP 4.1: unknown names are answered with the known list — the
            // addon's warning contract, honest in the demo register too.
            if (!KNOWN_TAGS.includes(tag)) {
              warning = `Unknown tag “${tag}” — known tags: ${KNOWN_TAGS.join(", ")}`;
              continue;
            }
            tags.add(tag);
          }
          for (const tag of patch.removeTags ?? []) {
            if (!KNOWN_TAGS.includes(tag)) {
              warning = `Unknown tag “${tag}” — known tags: ${KNOWN_TAGS.join(", ")}`;
              continue;
            }
            tags.delete(tag);
          }
          row.summary.tags = [...tags];
        }
        updated += 1;
        appliedIds.push(item.id);
      }
      recomputeTallies();
      lastUnread = countUnread();
      return { updated, notFound, ...(warning ? { warning } : {}) };
    },

    /** WP 4.2: the demo filter run — moves the seeded "file me" fixture
     *  into Newsletter and reports the rule Thunderbird would skip. */
    async runFilters(
      folderPath,
    ): Promise<{ ran: boolean; skipped?: string[]; warning?: string }> {
      await delay(220);
      const target = [...compiled.messages.values()].find(
        (m) =>
          m.summary.folderPath === folderPath &&
          m.summary.subject.includes("filter demo"),
      );
      const newsletter = compiled.folders.find(
        (f) => f.kind === "folder" && f.name === "Newsletter",
      );
      if (!target || !newsletter) {
        return {
          ran: true,
          warning: "No manually-run filters matched anything in this folder.",
        };
      }
      target.summary.folderPath = newsletter.path;
      recomputeTallies();
      lastUnread = countUnread();
      return { ran: true, skipped: ["Weekly digest (not Manually Run)"] };
    },

    /** WP 7.3: empty a Discarded folder — the fixtures leave the register.
     *  Only Trash/Junk folders qualify (the real backend maps the kind to
     *  emptyTrash/emptyJunk). */
    async emptyFolder(folderPath): Promise<{ ok: boolean }> {
      await delay(300);
      const folder = compiled.folders.find((f) => f.path === folderPath);
      if (!folder) throw new Error("Unknown folder in the demo register.");
      if (folder.kind !== "trash" && folder.kind !== "junk") {
        throw new Error("Only Trash or Junk can be emptied.");
      }
      for (const [id, row] of compiled.messages) {
        if (row.summary.folderPath === folderPath) compiled.messages.delete(id);
      }
      recomputeTallies();
      lastUnread = countUnread();
      return { ok: true };
    },

    /** WP 4.3: four fixture rules — enabled/manual variety, read-only. */
    async listFilters(): Promise<
      Array<{
        name: string;
        enabled: boolean;
        manual?: boolean;
        conditions?: string[];
        actions?: string[];
      }>
    > {
      return [
        {
          name: "Newsletters → Newsletter",
          enabled: true,
          manual: true,
          conditions: ["subject contains briefing", "from contains newsletter"],
          actions: ["move to Newsletter"],
        },
        {
          name: "Receipts → Archive",
          enabled: true,
          manual: false,
          conditions: ["subject contains Rechnung"],
          actions: ["move to Archive"],
        },
        {
          name: "Flag invoices from the client",
          enabled: true,
          conditions: ["from contains sander-bauhaus"],
          actions: ["add tag Important"],
        },
        {
          name: "Weekly digest cleanup",
          enabled: false,
          conditions: ["subject contains digest"],
          actions: ["mark read"],
        },
      ];
    },

    async createFolder(parentPath, name): Promise<CreateFolderResult> {
      await delay(180);
      const taken = compiled.folders.some(
        (f) => f.path === `${parentPath}/${name}`,
      );
      if (taken)
        throw new Error(
          "A folder with that name already exists in the demo register.",
        );
      const parent = compiled.folders.find((f) => f.path === parentPath);
      compiled.folders.push({
        path: `${parentPath}/${name}`,
        name,
        kind: "folder",
        accountId: parent?.accountId ?? compiled.accounts[0]?.id ?? "account1",
        total: 0,
        unread: 0,
        depth: (parent?.depth ?? -1) + 1,
        favorite: false,
      });
      return { name, path: `${parentPath}/${name}` };
    },

    /** WP 3.1: pull new mail for one folder — resolves after ~300 ms and
     *  a demo message "arrives" (end-to-end assertable in the harness). */
    async refreshFolder(folderPath): Promise<void> {
      await delay(300);
      const folder = compiled.folders.find((f) => f.path === folderPath);
      if (!folder) throw new Error("Unknown folder in the demo register.");
      const arrivals = [...syncArrivals].length;
      if (arrivals >= 3) return; // the demo well runs dry, honestly
      const id = `m-sync-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4)}`;
      const now = new Date().toISOString();
      compiled.messages.set(id, {
        summary: {
          id,
          folderPath,
          subject: `Sync-now arrival #${arrivals + 1}`,
          author: "Demo Mailer Daemon <sync@demo.letterfold>",
          recipients:
            compiled.accounts.find((a) => a.id === folder.accountId)?.email ??
            "",
          ccList: "",
          date: now,
          read: false,
          flagged: false,
          tags: [],
          preview: "The scheduled check found nothing new outside this folder.",
        },
        detail: {
          body: "The scheduled check ran over this folder and found nothing new — this note is the check's receipt.",
          bodyFormat: "markdown",
          attachments: [],
          authentication: undefined,
          bodyTruncated: false,
        },
      });
      syncArrivals.add(id);
      recomputeTallies();
      lastUnread = countUnread();
    },

    /** WP 3.2: the seeded + session-created virtual folders. */
    async listSavedSearches(): Promise<Folder[]> {
      return savedSearches.map((s) => ({ ...s.folder, total: 0, unread: 0 }));
    },

    /** WP 3.2: in-memory creation, validating the required args. */
    async createSavedSearch(
      name,
      scopePaths,
      conditions,
    ): Promise<CreateFolderResult> {
      await delay(180);
      const trimmed = name.trim();
      if (!trimmed) throw new Error("A saved search needs a name.");
      if (!scopePaths.length)
        throw new Error("A saved search needs at least one folder scope.");
      if (!conditions.length)
        throw new Error("A saved search needs at least one condition.");
      const parent = compiled.folders.find((f) => f.path === scopePaths[0]);
      const path = `${scopePaths[0]}/«${trimmed}»`;
      if (savedSearchByPath(path))
        throw new Error("A saved search with that name already exists.");
      savedSearches.push({
        folder: {
          path,
          name: trimmed,
          kind: "savedsearch",
          accountId:
            parent?.accountId ?? compiled.accounts[0]?.id ?? "account1",
          total: 0,
          unread: 0,
          depth: 0,
          favorite: false,
        },
        conditions: conditions.map((c) => ({ ...c })),
      });
      return { name: trimmed, path };
    },

    /* ---- W2 drafts composer (Round 3, Stage 3): demo drafts, in memory ----
     * Same shapes the real backend answers: a Drafts folder per identity
     * (created on demand, like Thunderbird's drafts-folder pref), messageId +
     * folderPath back, updates rewrite in place, replies/forwards prefill
     * recipients the way Thunderbird computes them (simplified). */

    async saveDraft(
      fields: DraftFields,
      draftId?: string,
      keepQuote = true,
    ): Promise<DraftResult> {
      await delay(160);
      const from = fields.from || compiled.accounts[0]!.identities[0]!.email;
      return storeDraft(fields, draftId, keepQuote, {
        from,
        subject: fields.subject || "(no subject)",
      });
    },

    async replyDraft(
      target: ComposeTarget,
      fields: DraftFields,
      replyAll: boolean,
    ): Promise<DraftResult> {
      await delay(160);
      const original = compiled.messages.get(target.id);
      if (!original) throw new Error("Message not found in the demo register.");
      const from =
        fields.from ||
        original.summary.recipients ||
        compiled.accounts[0]!.identities[0]!.email;
      const subject = /^re:/i.test(original.summary.subject)
        ? original.summary.subject
        : `Re: ${original.summary.subject}`;
      // The prefill (reply: the author; reply-all: author + everyone else) is
      // authoritative here — the demo stores exactly the fields passed.
      void replyAll;
      return storeDraft(fields, undefined, true, {
        from,
        subject,
        quoteOf: original,
      });
    },

    async forwardDraft(
      target: ComposeTarget,
      fields: DraftFields,
    ): Promise<DraftResult> {
      await delay(160);
      const original = compiled.messages.get(target.id);
      if (!original) throw new Error("Message not found in the demo register.");
      const from = fields.from || compiled.accounts[0]!.identities[0]!.email;
      const subject = `Fwd: ${original.summary.subject}`;
      return storeDraft(fields, undefined, true, {
        from,
        subject,
        quoteOf: original,
      });
    },

    async hasComposeTools(): Promise<boolean> {
      return ["saveDraft", "replyToMessage", "forwardMessage"].every((name) =>
        probeTools.includes(name),
      );
    },

    /**
     * WP 7.1: the demo send — the draft moves into the account's Sent
     *  folder (that becomes the durable copy). A seeded provider-error
     *  fixture (subject contains "provider error") drives the honest
     *  failure state. Only meaningful post-flip: the DEFAULT probe fixture
     *  never lists sendMail, so the UI hides the affordance entirely. */
    async sendMail(
      fields: SendFields,
    ): Promise<{ success: boolean; warning?: string; error?: string }> {
      await delay(400);
      if (/provider error/i.test(fields.subject)) {
        return {
          success: false,
          error:
            "SMTP rejected — 550 mailbox unavailable (demo provider error).",
        };
      }
      const from = fields.from || compiled.accounts[0]!.identities[0]!.email;
      const identityAccount =
        compiled.accounts.find((a) =>
          a.identities.some((i) => i.email === from),
        ) ?? compiled.accounts[0]!;
      let sent = compiled.folders.find(
        (f) => f.accountId === identityAccount.id && f.kind === "sent",
      );
      if (!sent) {
        const root = compiled.folders.find(
          (f) => f.accountId === identityAccount.id,
        );
        const path = `${root ? root.path.slice(0, root.path.lastIndexOf("/")) : "imap://demo@mail.example"}/Sent`;
        sent = {
          path,
          name: "Sent",
          kind: "sent",
          accountId: identityAccount.id,
          total: 0,
          unread: 0,
          depth: 0,
          favorite: false,
        };
        compiled.folders.push(sent);
      }
      const id = `m-sent-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4)}`;
      // The Sent copy shows the full recipient picture: To + Bcc in the
      // recipients header (it is the user's own record — Thunderbird's Sent
      // copy names the bcc'd addresses too), Cc on its own line.
      const bccHeader = recipientsHeader(fields.bcc);
      const summary: MessageSummary = {
        id,
        folderPath: sent.path,
        subject: fields.subject || "(no subject)",
        author: from,
        recipients: [recipientsHeader(fields.to), bccHeader]
          .filter(Boolean)
          .join(", "),
        ccList: recipientsHeader(fields.cc),
        date: new Date().toISOString(),
        read: true,
        flagged: false,
        tags: [],
        preview: previewOf(fields.body),
        hasAttachments:
          fields.attachments && fields.attachments.length > 0
            ? true
            : undefined,
      };
      compiled.messages.set(id, {
        summary,
        detail: {
          body: fields.body,
          bodyFormat: "html",
          attachments: (fields.attachments ?? []).map((a) => ({
            name: a.name,
            contentType: a.contentType,
            size: Math.floor((a.content.length * 3) / 4),
          })),
          authentication: undefined,
          bodyTruncated: false,
        },
      });
      recomputeTallies();
      lastUnread = countUnread();
      return { success: true };
    },

    /** WP 6.1: the capability report from the probe fixture + the demo
     *  demo accounts. The fixture mirrors the live deployment — send/deletes
     *  are never listed as enabled (unless a Tier 3 override says so). The
     *  access mode mirrors the addon's getAccountAccess answer ("all" —
     *  verified live 2026-11-26); "drafts"/"read-write" were fabrications
     *  the live seam never answers. */
    async getCapabilityReport(): Promise<{
      tools: string[];
      mode: string;
      accounts: Array<{ id: string; name: string; type: string }>;
    }> {
      return {
        tools: [...probeTools],
        mode: "all",
        accounts: compiled.accounts.map((a) => ({
          id: a.id,
          name: a.label || a.email,
          type: a.type,
        })),
      };
    },

    async listAddressBooks() {
      return CONTACT_BOOKS.map((b) => ({
        id: b.addressBookId,
        name: b.name,
        readOnly: b.readOnly,
        isDefault: b.default,
      }));
    },

    async searchContacts(
      query,
      offset = 0,
      addressBookId?: string,
    ): Promise<ContactSearchResult> {
      const q = (query ?? "").trim().toLowerCase();
      const matched = CONTACT_SEEDS.filter((c) => {
        // WP 2.18: an explicit book scopes the demo search (honest seam
        // parity with the addon's addressBookId arg).
        if (addressBookId && c.book !== addressBookId) return false;
        if (!q) return true;
        const hay =
          `${c.displayName} ${c.emails.join(" ")} ${c.organization ?? ""} ${c.lastName ?? ""}`.toLowerCase();
        return q.split(/\s+/).every((word) => hay.includes(word));
      });
      const page = matched.slice(offset, offset + 50);
      return {
        contacts: page.map((c) => ({
          id: c.id,
          addressBookId: c.book,
          displayName: c.displayName,
          email: c.emails[0] ?? "",
          organization: c.organization ?? "",
        })),
        hasMore: offset + 50 < matched.length,
        nextOffset: offset + 50 < matched.length ? offset + 50 : undefined,
      };
    },

    async getContact(id) {
      const c = CONTACT_SEEDS.find((contact) => contact.id === id);
      if (!c) throw new Error("Unknown contact in the demo register.");
      const book = CONTACT_BOOKS.find((b) => b.addressBookId === c.book);
      return {
        id: c.id,
        addressBookId: c.book,
        displayName: c.displayName,
        email: c.emails[0] ?? "",
        organization: c.organization ?? "",
        firstName: c.firstName ?? "",
        lastName: c.lastName ?? "",
        emails: c.emails.map((value, i) => ({
          type: i === 0 ? "primary" : "email",
          value,
        })),
        phones: (c.phones ?? []).map((p) => ({
          type: p.type,
          value: p.number,
        })),
        addresses: (c.addresses ?? []).map((a) => ({
          type: a.type,
          value: [a.street, a.postalCode, a.city].filter(Boolean).join(", "),
        })),
        title: c.title ?? "",
        note: c.note ?? "",
        birthday: c.birthday ?? "",
        addressBookName: book?.name ?? "Address book",
      };
    },

    async listCalendars() {
      return CALENDAR_SEEDS.map((c, i) => ({
        id: c.id,
        name: c.name,
        readOnly: false,
        disabled: c.disabled,
        supportsEvents: c.supportsEvents,
        supportsTasks: c.supportsTasks,
        colorIndex: i % ACCOUNT_PALETTE_SIZE,
      }));
    },

    async listEvents(range) {
      const start = new Date(range.start).getTime();
      const end = new Date(range.end).getTime();
      return EVENT_SEEDS.filter((e) => {
        const t = new Date(e.slot.start).getTime();
        return t >= start && t <= end;
      }).map((e) => ({
        id: e.id,
        calendarId: e.calendarId,
        calendarName:
          CALENDAR_SEEDS.find((c) => c.id === e.calendarId)?.name ?? "Calendar",
        title: e.title,
        startDate: e.slot.start,
        endDate: e.slot.end,
        allDay: e.slot.allDay,
        location: e.location ?? "",
        isRecurring: e.recurring ?? false,
        ...(e.status ? { status: e.status } : {}),
        ...(e.showAs ? { showAs: e.showAs } : {}),
        ...(e.reminders ? { reminders: e.reminders } : {}),
      }));
    },

    async listTasks() {
      return TASK_SEEDS.filter((t) => !t.completed).map((t) => ({
        id: t.id,
        calendarId: t.calendarId,
        title: t.title,
        dueDate: at(t.dueInDays).start,
        completed: t.completed,
        priority: t.priority,
      }));
    },

    async getHealth(): Promise<HealthInfo> {
      return {
        ok: true,
        commonpost: {
          reachable: true,
          port: 8780,
          serverInfo: { name: "mock-commonpost", version: "0.0.0-demo" },
        },
        uptime: Math.round(performance.now() / 1000),
      };
    },

    /** WP 4.7: the honest equivalent of the sidecar's answer-cache stats —
     *  the demo register computes every answer in memory and caches
     *  nothing, so the snapshot is truthfully empty. */
    async getCacheSnapshot() {
      return { size: 0, entries: [] };
    },

    onMailEvent(callback: MailEventCallback) {
      // WP 2.11: the listeners live in a set at the backend level so the
      // demo arrivals (scheduled AND harness-triggered) reach them all.
      mailListeners.add(callback);
      // WP 4.7: the honest equivalent of the real backend's connect-time
      // hello — one seed announcing the simulated feed cadence, so the
      // feed-status line renders with the same shape in both modes.
      const unread = countUnread();
      callback({
        unread,
        previous: unread,
        ts: new Date().toISOString(),
        isHello: true,
        pollMs: 60_000,
      });
      // Two scheduled demo arrivals make the folio flip observable in dev.
      const timers: ReturnType<typeof setTimeout>[] = [
        setTimeout(() => {
          fireArrival({
            subject: "Druckfreigabe für die Banner — können wir starten?",
            author: "Zeynep Aydın <zeynep@druckwerk-nk.de>",
            accountId: "account1",
          });
        }, 45_000),
        setTimeout(() => {
          fireArrival({
            subject:
              "[wernerstudio/atelier-api] Zeynep merged PR #412 into main",
            author: "GitHub <notifications@github.com>",
            accountId: "account1",
          });
        }, 120_000),
      ];
      return () => {
        mailListeners.delete(callback);
        for (const timer of timers) clearTimeout(timer);
      };
    },

    /** WP 2.12: the demo stream never drops — an honest no-op (required by
     *  the optional-seam pattern; the banner leans on the failed-call
     *  counter alone in mock mode). */
    onConnectionChange(_cb: (up: boolean) => void) {
      return () => {};
    },
  };
}
