# Letterfold — the unofficial Thunderbird web client (SPA)

Vue 3 + Vite + TypeScript (strict) + Tailwind CSS v4 + **daisyUI 5** + Pinia PWA.
The mail triage surface and its breadth pass (threads, contacts, docked agenda,
real web push), served by the sidecar (`../sidecar`, same-origin — no CORS).
Round 2 (2026-11-23) added the **theme system** (daisyUI semantic tokens, 37
themes incl. two Letterfold identities), a **Settings page** (`/settings`), the
**account-label mode**, and the performance work (bootstrap endpoint, TTL cache,
localStorage snapshot). Round 3 (2026-11-24) added the **write tiers**: W1
organize (read/flag/move/batch/folder-create), W2 **drafts composer** (rich
text, recipient chips, autosave, discard-to-Trash), plus keyboard
navigation, saved searches, `.eml` export, attachment download, print styles,
and the remote-image consent gate. Tier 3 (2026-11-25) then flipped the
send/delete gates live (double-gated — see "Honest limitations"); the
2026-12-15 polish added the non-blocking floating composer (minimize/expand,
opt-in Undo Send), a resizable message list, per-message notes, Save-all
`.zip`, and the dedicated push-notification settings.

**License: MPL-2.0** (see `LICENSE`). Clean-room: no code from Bulwark, plMail or
MailFlow (all AGPL) — interface patterns only. daisyUI is MIT.

## Layout

```
src/
  api/          the interface seam (Bulwark pattern)
    types.ts               domain types (Account, Folder, MessageSummary, Contact…)
    backend-interface.ts   the MailBackend contract (+ optional PushBackend)
    real-backend.ts        the sidecar: POST /api/tools/call + SSE /events + /push/*
    mock-backend.ts        seeded demo register (3 accounts, ~70 messages, threads,
                           contacts, calendars, tasks)
    mime.ts                client-side MIME extraction for .eml export +
                           attachment download (RFC 2047, base64/QP decode)
    index.ts               factory — VITE_BACKEND=mock|real
  theming.ts    theme registry: the two Letterfold identities + all daisyUI built-ins,
                grouped (Letterfold / Light / Dark / Colorful) with color-scheme metadata
  stores/       Pinia: settings (theme, labels, density, privacy — localStorage),
                boot (localStorage snapshot for instant repeat-visit paint),
                ui (views + /settings route sync), accounts (rail, visibility),
                mail (list+reader+threads+organize), compose (draft tiers),
                contacts, searches (client-side saved searches),
                agenda (7-day events + open tasks), toast (marginalia),
                notes (device-local per-message notes), write-intents
                (optimistic-write confirmation), connection (health/stale state),
                capabilities (live tools/list probe)
  components/   TopBar (+ ThemeMenu, compose, search + SaveSearchControl, folio,
                PushControl, gear), SidebarPane (+ docked agenda widget, saved
                searches), MessageListPane (virtualized, batch bar, resizable),
                MessageRow, ReaderPane (+ ThreadSection, MoveMenu, RowContextMenu,
                export/print/consent, unsubscribe bar, notes),
                ComposerSheet (+ RecipientField), ContactsView, AgendaView,
                AgendaWidget, SettingsView (+ ThemePicker), ShortcutsHelp,
                PhoneNav, ConnectionBanner, ToastOutlet, IconGlyph
  composables/  format.ts (names, dates, sizes)
  style.css     daisyUI plugin + letterfold-light/letterfold-dark theme definitions,
                app tokens mapped onto semantic vars, shell layout, prose rules
                (see ../DESIGN.md for the contract)
public/         PWA assets + push-sw.js (SW push/notificationclick handlers,
                importScripts'd by the generated workbox sw.js)
scripts/        regression harnesses (Playwright): real-check, w1-check,
                stage2-check, stage3-check, settings-check, phase4-check (each
                with a *-mock-check.mjs offline twin where applicable),
                screenshot.mjs, make-icons.mjs
```

## Theming (Round 2)

- All components speak **daisyUI semantic tokens** (`base-100/200/300`,
  `base-content`, `primary/secondary/accent`, `neutral`,
  `info/success/warning/error`) — no hand-rolled colors left, so every theme
  restyles the whole app with zero component changes.
- `letterfold-light` / `letterfold-dark` (registered via `@plugin "daisyui/theme"`)
  carry the Thunderbird-adjacent blue identity on **neutral** surfaces
  (2026-12-10 overhaul — color means something): primary `#0a6ce0` (light) /
  `#4b97f7` (dark, with dark ink), accent `#0a84ff` (light) / `#5ea8ff` (dark)
  for the masthead rule + unread marks, near-white light grounds and flat
  graphite dark grounds (canvas `#0e0f10`, base-100 `#17181a`), and the old
  registrar red surviving only as `error`.
- The picker (ThemeMenu dropdown in the top bar + swatch grid on the Settings
  page) offers **system** plus all 37 themes, grouped Letterfold / Light / Dark /
  Colorful, each entry annotated with its color-scheme. Selection persists in
  `localStorage["letterfold.settings"]`, applies via `data-theme` on `<html>` with
  an anti-FOUC inline script in `index.html`; unset = OS preference onto the
  Letterfold identity. The Round-1 `letterfold.theme` key is migrated once.
- Unset stores default sensibly: label mode **email address** (identity names
  collide across accounts), density comfortable (`data-density="compact"`
  tightens register rows and hides previews).

## Settings page (`/settings`)

- **Appearance**: theme picker (live swatches render each theme's real tokens
  via nested `data-theme` scopes), account-label mode, list density.
- **Reading & mail**: mark-as-read-on-open, organize controls, drafts composer
  visibility, Undo send delay (off / 5 s / 10 s).
- **Notifications**: per-device push toggle + Send test, sender/subject
  content opt-in, quiet hours, per-account push filter.
- **Search**: result scope (all mail / current account / current folder).
- **Privacy**: remote-image defaults (always load / never ask), the
  per-sender-domain image whitelist, and the opt-in offline body cache.
- **Accounts**: per-account visibility (the rail never goes blank).
- **Diagnostics**: app version, sidecar/commonpost health (name, version,
  port, bridge status), SSE/poll cadence, uptime, the "Session posture"
  line stating what this session may do, and the Reset-app-shell repair.
- Routed through history API (`pushState` + `popstate`) — the sidecar's SPA
  fallback serves `/settings` directly; no router dependency.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm dev           # mock backend; proxies /api,/events → http://thunderbird:8942
                   #   (override the proxy target with LETTERFOLD_ORIGIN=http://host:port)
pnpm run build     # vue-tsc --noEmit && vp build → ../sidecar/public (deployed in place)
pnpm test          # vitest unit suite (spa/tests/)
pnpm icons         # regenerate the PWA PNGs from the authored mark
pnpm shots         # Playwright screenshots → ../../docs/screenshots (dev server must be running)
```

## Backend modes

- `VITE_BACKEND=mock` (default in dev): the in-memory demo register — three
  accounts, realistic senders/subjects, working search operators, and two
  scheduled "arrivals" that fire the same `mail` event the real sidecar sends,
  so the live folio flip is demoable offline. The UI labels mock sessions
  "Demo data".
- `VITE_BACKEND=real` (default in production builds): the sidecar,
  same-origin. `POST /api/tools/call` for tools, `GET /events` for live
  unread changes, `GET /api/health` for the status dot in the rail footer.

## Honest limitations (send/delete are live, double-gated)

- The write tiers: **W1 organize** (read/unread, flag, move, folder creation) and
  **W2 drafts** (compose, reply, reply-all, forward — every path saves into the
  identity's Drafts folder). Since the Tier 3 flip (2026-11-25), `sendMail`
  and the delete tools are enabled server-side and the UI renders send/delete
  affordances **only where the live `tools/list` probe lists the tool** (the
  seam's safety tests pin that the default mock probe never lists them);
  rolling either server gate back re-hides the affordances. Delete-to-Trash
  is undoable; permanence (empty Trash/Junk) stays behind a confirm dialog.
  Settings → Diagnostics states the active session posture. Bulk changes
  above the add-on's confirm threshold surface its
  `pending_user_confirmation` state plainly ("approve the dialog in
  Thunderbird").
- Forward drafts are composed **client-side** (quoted original from the reader's
  sanitized body; attachments are not copied — Thunderbird does that on send).
  Reply drafts are client-side too (2026-11-24: the add-on's `replyToMessage
  mode:"draft"` hangs on IMAP exactly like `forwardMessage`, and the hang
  wedges the whole compose service — even `saveDraft` — until Thunderbird
  restarts). The sidecar refuses both tools; the seam keeps `replyDraft`/
  `forwardDraft` for when the add-on fixes them upstream. Consequence: reply
  drafts carry the quote in the body but no In-Reply-To/References headers,
  so mail clients may not auto-thread them to the original.
- Attachment downloads, Save-all `.zip`, and `.eml` export are extracted
  **client-side** from the message's raw source (`api/mime.ts`, `api/zip.ts`;
  ≤25 MB guard) — no third party involved.
- Remote images in bodies are stripped (DOMPurify) — no tracking pixels;
  per-message "Load images" consent plus the Settings → Privacy switches
  (including the per-sender-domain whitelist and the opt-in offline body
  cache, which keeps up to 100 record texts in browser storage).
- Per-row attachment indicators are **cache-derived** (Phase 4): rows show a
  paperclip once a full record for that message passed through a cache
  (opened, preloaded, or thread batch) — unknown rows show nothing.
- Threads: the register page stays flat (no grouping); the conversation
  renders inside the reader (`searchMessages {threadOf}` + `getMessages`
  batch). `threadOf` needs the message's own folderPath — details always
  pair with their summary.
- Web push needs HTTPS (secure context): the production origin behind
  your authenticating proxy qualifies; on a plain-http hostname the bell
  stays inert and tooltips say why. Subscriptions (with their rich-content,
  quiet-hours, and account-filter prefs) are stored server-side under
  `../sidecar/data/` (gitignored; reset on `--force-recreate`).
- Calendar colors are not exposed by the API — agenda chips use a stable
  per-calendar hue from the account palette (legend on the agenda page).
