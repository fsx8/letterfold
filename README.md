# Letterfold

*Formerly Talaria.*

**An unofficial web client for Thunderbird.** A PWA webmail UI on
top of the [commonpost](https://github.com/commonpost/thunderbird-mcp) MCP
addon: your mail, natively rendered in any browser, on desktop and phone.

Letterfold is for people who run Thunderbird as their mail hub and want to
triage it from anywhere — the same folders, threads and contacts, but as a
fast web app instead of a remote-desktop session. You can read, search,
organize (read/flag/move/tag, delete-to-Trash with undo), compose drafts,
send directly, and empty Trash/Junk — every affordance probe-gated against
the addon's live tool list, and every server gate flippable back to
hidden-affordance mode (Tier 3).

| Desktop (1440×900) | Phone — list | Phone — reader |
| --- | --- | --- |
| ![Desktop](docs/screenshots/desktop.png) | ![Mobile list](docs/screenshots/mobile-list.png) | ![Mobile reader](docs/screenshots/mobile-reader.png) |

| Dark mode | Composer | Agenda |
| --- | --- | --- |
| ![Desktop dark mode](docs/screenshots/desktop-dark.png) | ![Desktop composer](docs/screenshots/desktop-composer.png) | ![Desktop agenda](docs/screenshots/desktop-agenda.png) |

*(Screenshots use the built-in demo backend — all data shown is fictional.)*

## How it works

```
browser (Letterfold PWA)
   │ HTTPS, behind your authenticating proxy
   ▼
sidecar  (Node.js + Fastify, this repo: sidecar/)
   │  serves the built SPA + PWA assets
   │  POST /api/tools/call  — JSON-RPC proxy to the addon (token stays here)
   │  GET  /events          — SSE: unread-count changes (polling, 60 s)
   │  POST /push/*          — VAPID web push for new mail
   ▼ HTTP, loopback / private network only
Thunderbird (desktop) + commonpost addon
   │  the addon's experiment-API server: search, threads, contacts, calendar
   ▼
your IMAP / SMTP accounts — exactly as Thunderbird sees them
```

Thunderbird stays the backend: its folders, its filters, its indexes, its
credentials. Letterfold renders what the commonpost addon exposes — nothing
more, nothing less. The SPA also ships an in-memory **demo backend** with
fictional data, so you can develop and demo the whole UI without a
Thunderbird anywhere near it (`VITE_BACKEND=mock`).

## Prerequisites

- **Thunderbird 140 ESR or newer** — the addon is an unsigned experiment
  addon; ESR pinning is the supported posture.
- **commonpost v0.29.0** (current tested version; the sidecar speaks
  bridge `0.28.0; packaging=file; ro=0` and handles 0.29's inline-attachment
  flags and its `pending_user_confirmation` bulk-action state) with the HTTP
  server enabled and a **stable token** configured (addon preference
  `extensions.commonpost-mcp.stableAuthToken`). See the addon's README:
  <https://github.com/commonpost/thunderbird-mcp>
- **Node.js 26** for the sidecar, and for building the SPA. Both packages
  are managed with **pnpm** (the version is pinned in each `package.json`).
- An authenticating reverse proxy in front of the sidecar — Cloudflare
  Access, Authelia, oauth2-proxy, or a private network you trust. The
  sidecar has **no application-level authentication** by design.

## Quickstart

**With Docker (recommended)** — the image contains the sidecar and the
built SPA:

```sh
echo "COMMONPOST_MCP_TOKEN=<the addon's stable token>" >> .env
docker compose -f sidecar/compose.example.yaml up -d letterfold
```

Generate VAPID keys once with `npx web-push generate-vapid-keys` and add
`LETTERFOLD_VAPID_PUBLIC_KEY` / `LETTERFOLD_VAPID_PRIVATE_KEY` to `.env` for web
push (optional — push is disabled without them). Then put the sidecar
behind your authenticating proxy and open it from a desktop or phone
browser. `docker compose pull letterfold` updates to the latest build.

**From source**:

```sh
# 1. Build the SPA (writes straight into sidecar/public/)
cd spa
pnpm install --frozen-lockfile
pnpm run build

# 2. Run the sidecar
cd ../sidecar
pnpm install --frozen-lockfile
COMMONPOST_MCP_TOKEN=<the addon's stable token> \
LETTERFOLD_VAPID_PUBLIC_KEY=<public key> \
LETTERFOLD_VAPID_PRIVATE_KEY=<private key> \
pnpm start                               # listens on 0.0.0.0:8942
```

Environment contract (all sidecar env vars documented in
[`sidecar/README.md`](sidecar/README.md)):

| Var | Meaning |
| --- | --- |
| `COMMONPOST_MCP_TOKEN` | **required** — the addon's stable token; the sidecar refuses to start without it |
| `LETTERFOLD_VAPID_PUBLIC_KEY` / `LETTERFOLD_VAPID_PRIVATE_KEY` | VAPID identity for web push (private key never leaves the process) |
| `PORT` | listen port (default `8942`) |
| `COMMONPOST_PORTS` | addon probe/failover range (default `8780-8789`) |

## Features

- **Unified view across accounts** — all accounts in one rail, all folders
  with unread tallies, one live unread folio; hide accounts you don't need.
- **Fast boot** — one prewarmed bootstrap call plus a localStorage snapshot:
  first mail row in under a second, repeat visits paint instantly.
- **Organize** — mark read/unread and flag (single or batch — a selection
  mode with Shift-click ranges), move entries to any folder (with inline
  folder creation), mark-as-read-on-open. Changes show at once; anything
  Thunderbird hasn't confirmed yet is marked "syncing", and a change it
  still hasn't applied after 90 s is reverted to the server's state with
  a note and a Retry.
- **Drafts composer** — reply / reply-all / forward / new, rich-text
  editing (inline images and links, plain-text mode, attachments),
  recipient chips with address-book autocomplete, autosave, and
  discard-to-Trash. On desktop the composer is a non-blocking floating
  sheet: it can be minimized to a pill and expanded again without losing
  the draft, and an opt-in **Undo send delay** (Settings → Reading & mail,
  5 s or 10 s, off by default) holds outgoing mail briefly in the browser
  so a send can be cancelled. The composer carries a probe-gated **Send** button
  (WP 7.1): it exists only where the addon lists `sendMail` — the gate is
  flipped live since 2026-11-25 (Tier 3 WP 3.6), so Send sends directly
  (the redundant draft is filed to Trash; the Sent copy is the durable
  one). Roll the gate back and the button hides itself via the probe.
  Reply/forward drafts are composed client-side (the addon's own
  reply/forward draft tools hang on IMAP — an upstream bug this project
  refuses to trigger), so their quotes live in the draft body; draft
  threading headers are not set until the addon fixes those tools.
- **Search operators** — `from:`, `to:`, `cc:`, `subject:`,
  `participant:@domain`, plus free text; unread/flagged filters, per-account
  or per-folder scope, and client-side saved searches.
- **Keyboard-driven** — `j/k` to move, `x` to select, `m` to move, `c` to
  compose, `g`-chords to jump between views and folders, `?` for the map.
- **Threads** — the conversation renders in the reader (cross-folder via
  `threadOf`); per-message SPF/DKIM/DMARC results read as one quiet
  "Verified" line with the per-check detail behind a disclosure. Mailing
  lists get a dismissible unsubscribe bar (https link, or a mailto leave
  draft), and you can keep a private device-local note on any message.
- **Attachments & export** — per-attachment download, a **Save all (.zip)**
  archive built client-side when a message has 2+ attachments, and exact
  `.eml` export, all extracted client-side from the RFC 822 source;
  print stylesheet for a clean paper record.
- **Resizable register & collapsible rail** — drag the right edge of the
  message list on desktop (double-click resets), and collapse the rail
  from the header (a Compose button appears there while it is collapsed).
- **Contacts** — address-book search, paged results, contact cards, and
  "show their mail" integration.
- **Agenda** — docked "next 7 days" rail widget plus a full agenda page
  (calendars, expanded recurring events, open tasks badge).
- **Web push** — self-hosted VAPID notifications on unread-count change; no
  third-party push service configuration beyond the browser vendors'. The
  dedicated Settings → Notifications section carries a per-device on/off
  toggle with a **Send test** button, the count-only vs sender-and-subject
  content choice (count-only by default), timezone-aware **quiet hours**,
  and a per-account delivery filter.
- **Remote-image consent** — bodies render without remote images; a
  per-message "Load images" consent, with tracking pixels always stripped.
  A per-sender-domain whitelist can remember a sender ("Always allow from
  <domain>", Settings → Privacy); tracked pixels from whitelisted senders
  will load.
- **Themes & settings** — 37 themes (two Letterfold identities + daisyUI
  built-ins) with live switching, density, account-label mode, search
  scope, and privacy defaults on a real settings page.
- **PWA** — installable, offline app shell, standalone on phone home
  screens; responsive from 3-pane desktop down to stacked phone layout.
- **Virtualized message list** — smooth on five-digit-folder corpora;
  paginate or load more.

## Install as an app

Chrome (desktop and Android): open Letterfold, then use the **Install** offer in
the address bar or the ⋮ menu (**Install app** / **Add to Home screen**). The
installed app opens in its own window without browser chrome and gets the
offline shell, push notifications, and the unread badge. iOS has no install
menu item — use **Share → Add to Home Screen**; the app then opens standalone.

Updates reach an installed app at its next open or when it returns to the
foreground: the refreshed service worker activates in the background and the
app swaps in the new build with a single automatic reload. Update checks
bypass the HTTP cache (`updateViaCache: "none"`, and the sidecar serves
`sw.js` and `push-sw.js` with `Cache-Control: no-cache`), so no proxy or
browser cache can pin an old worker. Navigations are network-first: a reload
always fetches the current shell from the server, and the precached shell is
an offline-only fallback (a resolved response — the login page included —
always wins; only a network failure or a 10-second stall falls back) —
behind a login-gated proxy, a reload after your session expired shows the
proxy's login page instead of a stale register.

The manifest link carries `crossorigin="use-credentials"` on purpose: Chrome
fetches manifests without cookies by default, so behind a cookie-gating proxy
such as Cloudflare Access the manifest request would otherwise be redirected
to the login page and Chrome would never offer install at all.

### Installing behind an access proxy

On Android, the in-page manifest fetch is not the whole story: Chrome's
WebAPK minting and its icon fetching can happen outside the browser
session, without the proxy cookie. Behind Cloudflare Access those
requests then answer `302` to the login page, the install can hang on
"Installing…" and eventually degrade to a mere home-screen shortcut
(not a real installed app) — even though the same files served without
the proxy gate are perfectly installable. The `use-credentials` link
above cannot cover that out-of-browser path.

The likely fix is a proxy-side one: add an unauthenticated **Bypass**
policy for just the static PWA files —

- `/manifest.webmanifest`
- `/pwa-*.png` (the 192/512 and maskable icons)
- `/apple-touch-icon.png`
- `/favicon.svg`

— and nothing else. `/` and `/api/*` stay gated exactly as before.
These files contain nothing private: the manifest is the app name,
colors and icon paths, and the rest is the logo artwork. No accounts,
tokens or mail ever ride along.

Check it from outside the authenticated session (a shell with no proxy
cookies, or a private window signed out):

```sh
curl -I https://<your-host>/manifest.webmanifest
curl -I https://<your-host>/pwa-512.png
```

Both should answer `200` (`application/manifest+json` / `image/png`),
not a `302` to the login page. Treat this as **likely, not guaranteed**:
Chrome's minting path varies by version and platform, and public
reports are mixed — at least one project saw a manifest-less install
persist even with such a bypass in place. Verify on the device: remove
the old shortcut, reinstall, and open `chrome://webapks` — a real
installed app shows Letterfold there **with a manifest URL**; a shortcut
fallback does not.

**Behind such a proxy, know how an expired proxy session presents.** When the
proxy cookie runs out mid-session, the app does not crash — it keeps
rendering your last known register while every live request is redirected to
the proxy's login page, and a banner names the expiry ("Session expired",
with an open-a-new-tab remedy). Opening a fresh tab and signing in there
lets the original tab recover on its own (the live stream reconnects and the
next request succeeds). Before the network-first navigation change, a reload
served the stale offline shell instead of the login page — an installed app
could sit on a weeks-old version; if that ever happens (the app renders a
version that should be long gone), Settings → Diagnostics → **Reset app
shell** wipes the installed worker, caches and stored settings, and hands
you to a fresh tab that signs in and installs the current version cleanly.


## Security notes

- **Expose the sidecar only behind an authenticating proxy.** There is no
  application-level auth; the design assumes the proxy is the gate.
- **The commonpost token never reaches the browser.** It lives in the
  sidecar process and is attached to upstream calls server-side.
- **Send and delete are double-gated.** The addon's server gate
  (`user.js` disabledTools + the skipReview block) comes first; Letterfold's
  UI adds the second: send/delete affordances render only where the live
  `tools/list` probe lists the tool. Both gates were opened deliberately
  for send + delete (owner decision, flipped 2026-11-25 after a rollback
  rehearsal); rolling either gate back re-hides the affordances with no
  error surfaces — except that Trash-moves ride the never-disabled
  `updateMessage { trash }` flag (their rollback switch is the SPA-side
  `canDelete` flag), and a rolled-back Send degrades to host-review mode
  (the probe lists the tool even while the skipReview block is on).
  Delete-to-Trash is undoable; permanence (empty Trash/Junk) stays behind
  an explicit confirm dialog, always scoped to one account. The probes
  and their honesty are asserted in the regression harnesses.
- **Remote images in bodies are stripped by default** (DOMPurify) — no
  tracking pixels on your readers. A per-message "Load images" consent
  exists; 2×2 tracking pixels are stripped even when you consent. A
  per-sender-domain whitelist can remember a sender (exact domain match
  only) — tracked pixels from whitelisted senders will load, so whitelist
  deliberately.
- **Push notifications carry an unread count only** — sender and subject
  enrichment is opt-in per subscription (Settings → Privacy), because
  that text is visible on the lock screen before you unlock. Clicking a
  notification opens the record via the same deep links the app uses.
- **Opened records stay offline only if you ask** — the optional offline
  body cache (Settings → Privacy) keeps up to 100 record texts in the
  browser's profile storage so the PWA reads them without a connection.
  Image consent applies on every render, offline included; filing or
  deleting a record clears its cached copy.
- Attachment downloads and `.eml` export are extracted client-side from the
  message source your sidecar already proxies — bytes never pass through a
  third party.
- Keep the addon's HTTP server off public interfaces; the sidecar should be
  the only reachable hop, and the addon itself refuses public listen
  addresses.

## Roadmap

- **Lower-latency live events** — SSE is currently fed by a 60 s unread
  poll; the sidecar's journal client (Tier 4) already falls back to that
  poll automatically, and porting the community change-journal approach
  into the addon would cut delivery to seconds without touching the
  frontend contract (SSE stays).
- **Push polish** — end-to-end tests on real installed PWAs (desktop and
  phone) on a production origin.

## Status: alpha, works on our machine

This is a young single-maintainer project, built against one real
deployment. It works there, on desktop and phone, but treat it as an alpha:
API surface = whatever the commonpost addon exposes, behavior may change,
and there are certainly rough edges. Issues and PRs are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgements

- **[commonpost/thunderbird-mcp](https://github.com/commonpost/thunderbird-mcp)**
  — the backend addon this whole thing stands on, and the community
  continuation of TKasperczyk's thunderbird-mcp.
- **[thunderbird/stormbox](https://github.com/thunderbird/stormbox)** —
  Mozilla's own Thundermail webmail; a design-language reference (no code
  reused).
- UX and architecture patterns studied (observation, not copying) from
  **Bulwark**, **plMail**, **Gofer** and **root-fr/jmap-webmail** — the
  client/server interface seam in `spa/src/api/` follows the Bulwark
  pattern.

## License & trademark notice

[MPL-2.0](LICENSE) — file-level copyleft, Mozilla-native.

**Letterfold is an independent project. It is not affiliated with, endorsed by,
or connected to Mozilla, the Thunderbird project, or the commonpost
project. "Thunderbird" and the Thunderbird logos are trademarks of the
Mozilla Foundation; "Letterfold" is an unofficial fan-made client and does not
claim any association with them.**
