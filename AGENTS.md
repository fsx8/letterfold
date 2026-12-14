# AGENTS.md — Letterfold (unofficial Thunderbird web client)

Working rules for agents and humans in this repo. Companion docs: `README.md`
(project + self-hosting), `DESIGN.md` (the design contract), `CONTRIBUTING.md`
(conventions + clean-room rule). A local, untracked `HANDOVER.md` may hold
private ops notes for the maintainer's own deployment — it is intentionally
**not** part of the repository.

## What this is

A webmail UI for Thunderbird, built on the
[commonpost/thunderbird-mcp](https://github.com/commonpost/thunderbird-mcp)
experiment-API addon: browser SPA (`spa/`, Vue 3 + TS strict + Tailwind v4 +
daisyUI 5 + Pinia) → `sidecar/` (Fastify: static hosting, JSON-RPC proxy with
port failover + Bearer + bridge header, SSE hub with 60 s unread poll, VAPID
web push) → commonpost addon inside the Thunderbird container (loopback
:8780, stable token) → the user's IMAP accounts. Email credentials never
leave Thunderbird.

## Deployment model

- The published image **ghcr.io/fsx8/letterfold** (built by GitHub Actions on
  every push to main, `Dockerfile` at the repo root) contains the sidecar
  AND the built SPA. In deployment it shares the Thunderbird container's
  network namespace (`network_mode: service:thunderbird` in compose) so
  the addon stays loopback-only. See `sidecar/compose.example.yaml` for
  the shape; push subscriptions persist in a volume at `/app/data`.
- Deploy = `docker compose pull letterfold && docker compose up -d letterfold`
  on the deployment host (or however your stack updates images). There is
  no bind-mount and no in-container build step.
- After any **Thunderbird container restart**: recreate the addon sidecar
  AND the letterfold sidecar — a plain container `restart` re-attaches the TB
  netns and the shared-netns services die.

## Verification discipline (every change)

`pnpm exec vue-tsc --noEmit` → `pnpm run build` (in spa/) → deploy →
real-mode checks against your sidecar (accounts render, list + reader
work) → regression harnesses in `spa/scripts/`:

- **Mock (offline, authored demo data, `VITE_BACKEND=mock`, dev server on
  :5173 / :5174):** `stage2-mock-check.mjs`, `w1-mock-check.mjs`,
  `stage3-mock-check.mjs`, `phase4-check.mjs MODE=mock`,
  `tier2-mock-check.mjs`. These run **in CI** on every push inside the
  official Playwright image (no install step — the bare
  `npx playwright install --with-deps` stalled twice on the runner), and
  locally while iterating. `sw-navigation-check.mjs` (the stale-PWA
  incident's navigation contract: network-first reload, login redirect
  renders, offline shell boots; own origin on :5177) runs in CI too.
  `settings-check.mjs` needs a production build + a reachable sidecar.
  `offline-body-check.mjs` (production SW + preview on :5176) also runs
  in CI **with `continue-on-error`**: its workbox runtime-cache fixture
  never populates on the runner (timeline dumped on failure —
  environment issue, under investigation; the same flow is green locally
  and the step carries watchdogs + a 8min step cap).
- **Real (against the live sidecar):** `real-check.mjs` (read-only smoke),
  `settings-check.mjs`, `w1-check.mjs`, `stage2-check.mjs`,
  `stage3-check.mjs` (writes drafts — slow on rate-limiting providers),
  `phase4-check.mjs MODE=real`.

Playwright screenshots go to `docs/screenshots/<phase>/` — **never commit
`real-*` screenshots or anything showing your real mailbox** (gitignored,
kept that way). Mock-mode shots are the only publishable ones.

Sidecar tooling (since 2026-11-24): **both `spa/` and `sidecar/` use
pnpm**, not npm — the version is pinned in each `packageManager`, and
`spa/pnpm-lock.yaml` + `sidecar/pnpm-lock.yaml` (plus the sidecar's
`pnpm-workspace.yaml`) are the lockfiles (no `package-lock.json`).
Formatting + linting is Vite+ (`vp`, config in `sidecar/vite.config.ts`):
`pnpm check` in the sidecar is the gate (Oxfmt + Oxlint; type-aware
linting stays off — plain JS with JSDoc, no tsconfig). The SPA joined the
same setup 2026-12-13 (`spa/vite.config.ts` lint/fmt blocks; `pnpm check`
chains `vue-tsc --noEmit && vp check` since tsgolint cannot type-check
.vue SFCs — vue-tsc stays the SFC gate; `.vue` files are lint/fmt-excluded). The sidecar's
`vite-plus` is aligned estate-wide to 1.10.0 (2026-12-13) like the other
Tier-1 integrations; its `.vscode/` pins the Oxc formatter + Vite Plus
extension pack. Docker + CI
install pnpm directly (node:26 images ship no corepack). Dependency
bumps go to the newest versions that actually work as a set — as of
2026-11-24: TS 6.0.3 (not 7: vue-tsc 3.3 cannot drive the native TS7
package), vite 8, pinia 4, web-push 4 (ESM — named imports only),
playwright-core 1.65.1 (CI image pinned to the matching
v1.65.1-noble).

## Security posture — Tier 3 flip live (owner decisions 2026-11-24 + 2026-11-25) supersedes the older "no send" lines

- The addon's write-tool gate lives in the TB profile's `user.js`
  (`extensions.commonpost-mcp.disabledTools`, JSON array with `\"` escaping;
  applies at TB start). **Enabled today: `updateMessage` (incl. `trash` and
  tag fields), `createFolder`, `applyFilters`, `saveDraft`,
  `replyToMessage`, `forwardMessage` — and, flipped 2026-11-25 (Tier 3
  WP 3.6/3.7, after a full rollback rehearsal): `sendMail`,
  `deleteMessages`, `emptyTrash`, `emptyJunk`. Still disabled:
  `deleteFolder`, folder rename/move, filter/contact/calendar/task writes,
  `displayMessage`.** The Send-Safety "Block `skipReview`" pref
  (`extensions.commonpost-mcp.blockSkipReview`) is set `false` in the same
  flip — without it the addon refuses `skipReview: true` sends and "Send"
  would merely open a compose window on the TB host.
- **Send and delete are product features now, gated TWICE.** The server
  gate comes first (the `user.js` disabledTools list + the addon's
  skipReview block); the UI gate is the `tools/list` probe: every
  send/delete affordance renders only where the probe lists the tool, and
  the seam's safety tests assert the DEFAULT mock probe never lists them.
  Both gates are open today; the framing stands — a rollback of either
  gate re-hides the affordances without error surfaces. The sidecar
  refuses `replyToMessage`/`forwardMessage` outright (upstream hang) —
  listed ≠ callable.
- **Rollback notes (from the 2026-11-25 rehearsal — read before rolling
  back):** (1) re-disabling the three delete tools cannot re-close the
  `updateMessage { trash: true }` path — that tool was never disabled; the
  SPA-side `canDelete` flag is the gate for Trash-moves. (2) After a
  rollback Send degrades to host-review mode rather than vanishing: the
  probe reflects the `sendMail` TOOL, not the skipReview block, so the
  button stays while sends open TB's compose window until the block is
  re-set. (3) Removing the `blockSkipReview` line from `user.js` does NOT
  restore the block — the pref persists in `prefs.js` across restarts; a
  real rollback must write `user_pref("extensions.commonpost-mcp.blockSkipReview", true);`.
- `COMMONPOST_MCP_TOKEN` (stable token, 64-hex) lives in your compose
  `.env` + the TB profile pref — **never print, never commit, never embed in
  the SPA**. Real account URIs/addresses never get committed either — the
  real-mode harnesses discover them at runtime.
- The sidecar has no user auth: your authenticating proxy is the gate. Keep
  it that way (or add explicit auth as a deliberate feature), never bind it
  to a public interface.
- Remote images in bodies are stripped by default; per-message "Load images"
  consent; a per-sender-domain whitelist can remember a sender (exact domain
  match only, stored client-side) — tracked pixels from whitelisted senders
  will load.
- Clean-room rule: **no AGPL code** from Bulwark/plMail/MailFlow (patterns +
  screenshots-as-inspiration are fine). MPL-2.0 project license (stormbox
  component reuse is MPL-clean).

## Design language

"The Registrar" — the mailbox as a bound register you consult, never amend
(that's why read-only was the natural first posture). **2026-12-10
overhaul:** surfaces are NEUTRAL (color means something — the blue
primary/accent is the only working color; Letterfold Night is flat graphite
`#0e0f10/#17181a`, not blue; the canvas is flat, no drift tints; panels
16px radius with a barely-there shadow). Light = day register (near-white
neutrals, iron ink); dark = night register. Agate tabular meta columns,
record-sheet reader/composer sheets, per-account hue chips. Contract:
`DESIGN.md`; tokens and rules live in `spa/src/style.css`. Use the
`impeccable` skill for any UI work.

## Known gotchas (verified — don't rediscover)

- **This provider's IMAP round-trips can exceed 10 minutes under load**
  (observed 2026-11-27/28: moves, flag writes and draft appends all
  affected; the addon answers "accepted" while the server applies late).
  Consequences: real-mode harnesses must poll server truth (count deltas,
  folder searches) instead of sleeping fixed naps, and tolerate the
  raced-completion error ("No matching messages found" = the first write
  landed between poll and retry). w1-check's seed and unread-restore do
  this; expect long runtimes on bad days and re-run later rather than
  loosening assertions.
- **Product gap (follow-up): after an IMAP move, a reader sheet holding
  the moved mail keeps the PRE-MOVE identity** — a toolbar flag write
  from that sheet is "accepted" against the dead copy while the live
  INBOX copy stays unchanged (verified live 2026-11-28: the same write
  applied instantly via the API). Fix direction: on the move settle,
  re-point a selected reader to the moved mail's new id (the settle pass
  knows it), or close the sheet. Until then, users moving an open mail
  should expect reader flag writes to need a re-open.

- **No change feed** in the addon: SSE is 60 s poll-based. The change
  journal (`getChangesSince`/`waitForNewMail`, MIT, from
  StefanoSalsano/thunderbird-mcp-rag) is the planned upgrade — port it
  addon-side, wrap as SSE in the sidecar, keep the SPA contract. (The
  sidecar half shipped dormant in Tier 4; it probes at boot and
  self-activates if the addon ever offers the journal.)
- **`forwardMessage mode:"draft"` AND `replyToMessage mode:"draft"` hang on
  IMAP** (upstream: commonpost/thunderbird-mcp#233; reply verified live
  2026-11-24 on a freshly restarted Thunderbird) and the hang **wedges
  TB's whole compose service** — even plain `saveDraft` stops answering
  until TB restarts. 0.26.2's bridge-version guard mitigates: timed-out
  saves abort instead of ghosting, errors name the folder — the add-on
  still cannot free the stuck connection, and **#233 is still open as of
  0.27.1** (checked 2026-11-28: no compose fix in 0.26.3/0.27.0/0.27.1;
  the bridge stays 0.20.0, so the sidecar's bridge header remains
  correct). **Observed live 2026-11-26:** after a >90 s in-flight draft
  save was orphaned, the addon's JSON-RPC server vanished from the whole
  failover range (8780–8789) for several minutes while `/api/health`
  stayed green, then self-recovered without a restart — health now
  separates the layers (`commonpost` = the initialize probe, `bridge` =
  the tools/call status derived from the SSE poller's own observation;
  the 2026-11-28 drill reproduced the split state and it reports
  honestly: initialize green + bridge down), and never abandon an
  in-flight save (the harnesses poll instead of crashing for exactly
  this reason). Letterfold composes reply AND forward drafts client-side
  via `saveDraft` (quotes in the editor), and the sidecar refuses both
  tools outright (guard at `sidecar/src/index.js` ~line 990) so no path
  can re-trigger the wedge. Do not call them. WP 7.4 lifts the guard
  only after a version actually closing #233 ships and passes the live
  probe-then-adopt check.
- **The addon auto-updates itself** (manifest `update_url` →
  commonpost.github.io/thunderbird-mcp/updates.json): new releases
  hot-land in the profile and reload without a Thunderbird restart —
  observed 2026-11-26, 0.26.1 → 0.26.2 while running, and again
  2026-11-28, 0.26.2 → 0.27.1 overnight with no trace in the sidecar log
  (the reload outran the 60 s poll). After any addon release, re-check
  `/api/health` `serverInfo.version` and re-run the real harness line; do
  not assume the pinned version from an old note. Note that
  `ExtensionSettings force_installed` in TB enterprise policies pins the
  INSTALL SOURCE, not the version — the update_url wins while TB runs;
  holding a version needs the `Preferences` policy locking
  `extensions.update.enabled=false` (staged on the deployment host
  2026-11-28; see docs/local/outage-2026-11-28.md for the recipe).
- **Behind a cookie-gating proxy (Cloudflare Access), an expired proxy
  session looks exactly like an outage** (verified live 2026-11-28; the
  SPA fetches to `/api/*` get `302 → < Access login page >`, the JSON
  parse fails on the login HTML, and every live surface reports
  "unreachable" while LAN probes of the same sidecar are green; the
  sidecar CANNOT see this layer — Access blocks at the edge, the only
  witness is the tab). SHIPPED (2026-11-29): client-side detection
  names the expiry — JSON endpoints answering `text/html` raise a
  "Session expired" banner with the open-a-new-tab remedy
  (`stores/connection.ts` + `ConnectionBanner.vue`, pinned by
  `spa/tests/session-expiry.spec.ts`); the register state survives and
  self-heals after re-auth (SSE reconnect + next successful call).
  SHIPPED (2026-12-07, stale-PWA follow-up): navigations are NETWORK-FIRST
  (`public/push-sw.js` owns the fetch handler; vite.config.ts sets no
  workbox `navigateFallback`) — a reload after session death shows the
  Access login page instead of the precached stale shell, which also
  un-wedges the update path (302 HTML answers no longer fail worker
  installs silently; the precache is an offline-only fallback, plus a
  10 s stall bound — any resolved response incl. the login redirect
  still wins verbatim, only rejection/timeout falls back). The old
  "a reload serves the offline shell" behavior is gone; `push-sw.js` is
  served `no-cache` like `sw.js`. Last-resort repair for a still-wedged
  installed app: Settings → Diagnostics → Reset app shell (unregisters
  workers, clears caches + storage, opens a fresh tab).
  The original spec is `docs/local/spa-spec-session-expiry.md`
  (local-only). Triage unchanged: LAN sidecar green + in-tab `/api/*`
  response is HTML → expired proxy session, remedy = re-auth in a new
  tab. Interplay note:
  the `crossorigin="use-credentials"` manifest fix and this detection
  touch the same gate from opposite directions — credentials must ride
  the manifest request for install to work, and the app must NAME it when
  the session those cookies buy runs out. Both needed.
- **Android install behind Access can degrade to a shortcut** (owner
  report: "Installing…" hangs, only a home-screen shortcut appears,
  even after clearing site data). Our side verified clean on an
  ungated origin (CDP `Page.getAppManifest` errors `[]`,
  `Page.getInstallabilityErrors` `[]` in a persistent profile,
  `beforeinstallprompt` fires; icons/manifest/HEAD/MIME all correct —
  see README "Installing behind an access proxy"). Likely cause,
  NOT proven: WebAPK minting/icon fetching runs without the Access
  cookie and gets the login page. Mitigation is proxy-side: an
  unauthenticated Bypass for `/manifest.webmanifest`, `/pwa-*.png`,
  `/apple-touch-icon.png`, `/favicon.svg` only (never `/`, never
  `/api`) — likely, not guaranteed (mixed public reports). Verify on
  device via `chrome://webapks` showing a manifest URL.
- **Availability triage order for "Letterfold is down" reports** (the
  2026-11-28 morning report was an expired Access session — the full
  timeline + evidence lives in `docs/local/outage-2026-11-28.md`): (1)
  did ANY request reach the origin? (`docker logs letterfold` access lines —
  that morning had zero origin traffic all day), (2) is the tunnel alive?
  (cloudflared: sibling hostnames passing = connector fine), (3) sidecar
  uptime/RestartCount, (4) `poll failed` lines vs health `bridge.status`.
  The layers are independent; from a phone, an expired Access session, a
  Cloudflare edge incident and dead cellular all look identical, and the
  origin is the only witness that can rule itself out. During a real
  bridge-down window, cached reads now keep answering (`stale: true` +
  `dataAsOf` on the envelope, 15 min cap via `LETTERFOLD_MAX_STALE_MS`)
  while cold keys 502 honestly — tool-level errors are never masked by
  stale data.
- **The policy pin recipe (durable addon version across restarts)**: any
  addon release that must survive a TB restart needs BOTH
  `/config/commonpost-<ver>.xpi` placed in the TB volume (sha256-verify
  against the manifest's `update_hash` AND the GitHub release asset
  digest — 0.27.1: `49958139…0317`) AND the `install_url` in
  `/config/policies/policies.json` switched (keep the previous `.bak`;
  the 0.26.2 rollback file is still in place). Current pin: **0.27.1**,
  staged 2026-11-28; it applies at the next owner-approved TB restart
  (the running profile already hot-landed 0.27.1, so that restart should
  be a fast same-version boot — allow ~2.5 min if TB treats the policy
  install as fresh).
- **The 0.27.x problem-report feature is NOT on the tools/list surface**
  (verified live 2026-11-28 against the running 0.27.1): the addon
  registers `reportProblem` (in-memory report the user opens as a
  prefilled GitHub issue — nothing is sent by the call), but keeps it off
  the MCP surface (`group: "system"` in its registration) — tools/list
  stayed at **25** before and after the 0.26.2 → 0.27.1 hot update, and
  reportProblem is absent from the answer even though it is NOT in the
  profile's disabledTools list. Do not expect it via the sidecar; and do
  not hard-code the tool count in harnesses regardless.
- **`stale: true` means "bridge unreachable", never "past its TTL"**
  (fixed 2026-12-14): `cache.js` serves TTL-aged entries
  stale-while-revalidate as `stale: false`; an entry earns `stale: true`
  only when a flush/refresh failed with `down`/`forbidden` (the failed
  background refresh marks it flushed, so the next read retries
  synchronously and heals at once). Before the fix every read past the 60 s
  TTL — i.e. most plain reloads after a minute of idle — rendered the
  "Showing saved data … Thunderbird isn't answering" banner on a healthy
  bridge, and it vanished on the next load only because the first one had
  already triggered the background refresh (looked like a hard reload
  "fixing" it; it was timing). `spa/tests/cache-stale.spec.ts` pins both
  halves. The SPA side of the same banner: a degraded answer must not wipe
  its own saved-data line — `mail.refresh` passes the store's `staleSeq`
  mark to `noteSuccess(mark)`, which keeps `staleReadAsOf` when a stale
  answer arrived during the request; the SSE reconnect does NOT clear it
  (the stream only proves the sidecar is up); the line ends on a FRESH
  answer, or when the 60 s health probe sees `bridge.status: "ok"` and
  re-reads the register via `retryAll()` (`stale-banner.spec.ts`).
- **Addon is stateless**: `initialize` does not gate `tools/call`; treat
  `success:true` as "accepted", never durable — read back before trusting
  (IMAP moves settle async under new message ids; drafts APPEND slowly,
  rate-limiting providers need minutes).
- `searchMessages` rows carry no `folderPath`-safe `getMessage` pairing:
  details always need the summary's folderPath (`threadOf` is
  folder-anchored). The `fields` param is load-bearing; `bodyFormat:"html"`
  is required to keep images in bodies (markdown mode silently drops them);
  `<email-content>` wrappers must be stripped in mappers.
- Typed queries walk the full corpus (~2.5 s) — debounce 300 ms and prefer
  scoped/date-bounded queries (the 14-day `startDate` boot query is
  ~145 ms). The sidecar cache key depends on **hour-floored** `startDate` —
  keep `real-backend.ts` and sidecar `recentQueryArgs()` in sync.
- **Emptying a large IMAP Trash can exceed the sidecar's 60 s RPC window**
  (verified 2026-11-25: the first Empty of a 203-entry Trash expunged ~142
  and the proxy aborted; a second Empty finished the remainder to 0). The
  affordance is re-runnable — after an Empty, check the folder count and
  run it again if rows remain.
- The first register row may be a draft entry: clicking it opens the
  composer, not the reader (by design — harnesses must not assume row 1 is
  a mail).
- **Vite dev servers stamp `?t=` on the module graph after an HMR
  invalidation** (e.g. editing spa/src while a harness's dev server is
  running): a bare `import("/src/api/index.ts")` in a page then creates a
  SECOND module instance whose module state the app never sees — saves
  land in one corpus, searches read another. tier2/stage2 resolve module
  URLs through the app's own graph (fetch the transformed importer
  source, reuse its `?t=` stamp); stage3 installs a `window.__appImport`
  helper via addInitScript that does the same for every evaluate — use
  it for ALL stage3 module imports, never a bare `import("/src/…")`.
  Symptom seen live: the WP 2.11 arrival trigger fired into an orphan
  instance and the register never moved; the same split once made
  stage3's 2.17 save→search run against an empty corpus. Restart dev
  servers after SPA edits instead of trusting them.
- **`vite preview` binds ::1 only** on this host: node's `fetch` (v4
  resolver) fails silently against `localhost`. offline-body-check spawns
  its preview with `--host 127.0.0.1`. Browsers are unaffected (Chromium
  falls back).
- `sidebarPane`'s account entries show email addresses per the
  `accountLabel` setting ("identity" is opt-in) — with many accounts on one
  identity name, email mode is the disambiguator.

## Second-edition UI invariants (2026-11-30 uplift — do not regress)

- **Optimistic mark-read ownership** (`mail.ts`): `armReadFlip(id)` paints
  the opened row read instantly; `scheduleMarkRead(id)` owns the delayed
  write and refuses to arm for a record that is no longer selected;
  `cancelMarkRead()` un-flips on abandoned opens; an explicit read write
  bumps `readPatchSeq` and cancels the timer ONLY when the patch touches
  the selected message. Every exit path rolls the visual flip back —
  accepted ≠ durable, the next folder refresh reconciles.
- **Writes queue, they never drop** (2026-12 polish, bug A1): every write
  action applies its optimistic change immediately and enqueues its
  backend call (`enqueueWrite`); the FIFO drains serially. `writeBusy`
  guards ONLY the long batch paths (`applyToAllMatching`, `runFilters`,
  `createFolderUnder`, undo loops) — never as an early-return gate on
  rapid user actions. `mail.pendingWrites` is the UI spinner count;
  `whenWritesSettle()` is the tests'/harnesses' drain point (await it
  before reading server truth — an action returning no longer means the
  backend call finished). A failure rolls back only its own captured
  rows; `PartialUpdateError.appliedIds` names what landed in a chunked
  batch (roll back only the rest).
- **Optimistic, but honest** (2026-12-14, owner report: marked read /
  deleted mail "came back" after a few seconds; owner decision on how far
  optimism may go). Every server row enters the register through
  `mail.ingestRows()` (move-echo filter → hidden accounts →
  `writeIntents.overlay` → `reportContradictions`). A change shows at once
  and is re-applied over every refresh while it is queued/in flight
  (failures roll back with a toast, as before). Once the add-on ACCEPTS it,
  it may keep showing for at most `CONFIRM_WINDOW_MS` (90 s,
  `stores/write-intents.ts`): a server answer that agrees confirms it
  immediately; one that still disagrees after the window wins — the row
  shows the server's state and ONE err toast says "Thunderbird hasn't
  applied … yet — showing its current state." with Retry. Moves/deletes
  follow the same rule via `pendingMoves` (`until: Infinity` before the
  ack, `ackMoves` opens the window; a row absent from a complete refresh
  page confirms). Unconfirmed changes are VISIBLE: rows carry
  `row-syncing` (pulsing refresh glyph), the register head shows
  `syncing-count` ("N syncing" — moved/deleted rows are gone from the list,
  so this is where they stay visible), both fed by `mail.syncingIds`.
  `armConfirmTimer()` refreshes when the earliest window closes, so a
  contradiction surfaces on an idle tab too. Never assign server rows to
  `messages`/`threadSummaries` without the overlay; never hold an accepted
  change past the window (`tests/write-intents.spec.ts`). The sidecar half:
  `cache.js` orders fetches against flushes with a monotonic clock — a
  read that started before a write's flush is never joined by a post-flush
  caller and never stored as a fresh entry (`cache-stale.spec.ts` "reads
  racing a write").
- **Read/flag/tag undo restores per item** (`undoGroupsOf` in `mail.ts`):
  each item goes back to ITS captured pre-patch state (a mixed batch
  never comes back uniform; unchanged items are skipped), and the
  reversal confirms what it did ("Flag removed", "Marked unread again",
  "Tags restored") with NO further Undo — never the original label.
- **Auto-advance after move/delete** (bug A2): the open row's removal
  selects the neighbour per `settings.afterMoveSelect` (next | previous |
  list, default next), computed BEFORE the optimistic removal, routed
  with `route: "replace"`.
- **The arrival banner floats** inside the register scroller (`sticky
  top-0` over the absolutely-positioned row stack): it takes NO flow
  height, so mounting/unmounting it never shifts the reading position —
  the tier2 `2.11.scrollPreserved` assertion pins the anchor row's
  viewport position across an arrival. Never move it back into flow.
  `diffArrivals` runs ONLY when a refresh serves the query already shown
  (`shownQueryKey`); a scope/query change scrolls to top instead.
- **The row stack is absolutely positioned** inside the register
  scroller (virtualizer translate): the only in-flow children allowed in
  the scroller are sticky overlays (the banner). Any in-flow sibling
  shifts every row.
- **detailLoading is owned by the latest open** (`openSeq` in `mail.ts`):
  a cached open clears it; a stale fetch's finally only clears when its
  open is still the latest. Opening a cached message while an uncached
  fetch is in flight must never show the skeleton over the cached reader.
- **Prefetch timers are cancelled** on pointerleave, blur and unmount —
  a pointer sweep across rows must not fetch every body it passed.
- **Rail sections collapse** (persisted `railCollapsedSections`) and the
  Virtual-folders/Agenda sections are **off by default**
  (Settings → Appearance → Rail). Rail-side create/open flows must
  expand their collapsed section first.
- **Connection status lives in the header as a permanent pill** (shared
  `connectionHealth.ts` — one probe, one `checkedAt`/`lastOkAt`, 10s bound,
  consumed by the header pill and Settings diagnostics): desktop only
  (phones rely on the ConnectionBanner). Healthy = green dot + "Connected ·
  2m ago" (age of the last probe that found Thunderbird reachable); the
  unhealthy states keep their named copy in red. Changed 2026-12-14 (owner
  request) from the 2026-12-10 "only when checking/unhealthy" rule. The age
  stays true because `startHealthPolling()` re-probes SILENTLY every 60 s
  while the tab is visible (`checkHealth({ silent: true })` never flips
  `checking`, so the pill does not flash "Checking…").
  The rail footer keeps only the DEGRADED feed line and the mock note —
  the permanent healthy cadence line is retired (Settings →
  Diagnostics still announces the cadence). There is no global unread
  pill in the header: the rail's All-mail/account/folder rows carry the
  reconciled tally (unread only; Drafts shows its total).
- **The logo is the owner's artwork** (`spa/public/logo_letterfold.svg` is
  the tracked master; `LogoMark.vue` + favicon/PWA set adapt it —
  `pnpm icons` rasterizes from the master and asserts favicon.svg
  matches its wing geometry): brand hues ride theme variables
  (`--mark-navy/sky/…`, dark overrides NEUTRAL since the 2026-12-10
  overhaul) — never hard-code the artwork hexes outside
  `style.css`/the component's vars.
- **CI harness notes**: `tier2-mock-check.mjs` is a fifth canonical mock
  harness (CI runs it after phase4); the offline-body harness runs
  `continue-on-error` (see the harness list above); stage3 imports app
  modules only via `window.__appImport`.
- **2026-12 polish copy pins** (harnesses assert the NEW intended copy —
  do not revert): list-mode "Messages" (was "Entries"), toasts "Moved N
  message(s) to Trash / to <folder>" (was "Filed entry/entries under"),
  "Only unread messages", select "Select messages for batch actions",
  reader kebab "More message actions", thread link "in <folder>", reader
  counter "2 / 33" (was "2 of 33 shown"), composer footer "Saved to
  Drafts · sending happens in Thunderbird", Settings Diagnostics carries
  the "Session posture: … drafts enabled …" line (the header badge is
  gone; phase4 reads it from `[data-testid="diagnostics-posture"]`),
  body-search chip `[data-testid="body-search-chip"]` ("Search bodies",
  aria-label "Search message bodies") in the list head
  (the header toggle is gone; stage2 pins it). Appearance renders
  EXPANDED (no summary toggle — tier2/settings-check updated). The rail
  switcher has no Settings tab (phone nav below md, header gear md+);
  phase4 reaches Settings via the header gear and the phone views via
  PhoneNav buttons. The batch bar leads with the selection toggle, then
  the select-all checkbox (2026-12-14); row checkboxes LEAD the row, left
  of the avatar; in select mode a row click toggles and Shift-click checks
  the anchor→row range, outside it Cmd/Ctrl-click and Shift-click enter
  select mode from the open message (desktop); Escape leaves select mode
  (also from a focused checkbox) — harnesses scope row-checkbox clicks to
  `[aria-label="Messages"] [role=option] input[type=checkbox]`.
- **2026-12-10 overhaul part 1 pins (tokens + shell — do not revert):**
  dark = neutral graphite (canvas `#0e0f10`, base-100 `#17181a`, primary
  `#4b97f7` with DARK ink `#06121f`); light canvas `#f4f4f5`; flat canvas
  (no drift); panel radius 16px; body 14px. Header: wordmark block =
  `--rail-width` (264px) at lg+, ONE search pill at every breakpoint
  (placeholder "Search mail", operator help trailing INSIDE the field at
  md+, palette badge inside when idle, save-search inside with a query,
  phone body-search overflow inside the pill), NO header Compose/"New"
  (rail solid primary + phone FAB in App.vue), NO global unread pill,
  connection pill (`data-testid="status-chip"`, desktop only; permanent
  since 2026-12-14 — see the connection-status invariant), phone header row = menu + pill + gear. Rail: solid
  primary Compose, Mail/Contacts/Agenda as ONE row of icon buttons (aria-label + sr-only text; review follow-up 2026-12-14), unread-only
  counts (Drafts = total), footer = degraded feed line + mock note only.
  Shared spacing tokens for parts 2/3: `--inset` (1rem, every pane
  header), `--shell-gap` (1rem), `--rail-width` (264px) — see DESIGN.md
  "Type & space". Harnesses updated in the same change: tier2 r2f6
  (`noGlobalUnreadPill`, `unreadOnlyCounts`), w1-mock F5 reads the rail
  tally, phase4 `mockRailFeedQuiet`, `tests/folio.spec.ts` now pins the
  rail All-mail tally, `tests/ops-status.spec.ts` pins the hidden healthy
  cadence line. Single search input id `#letterfold-search` at ALL widths
  (the `-phone` twin is gone).
- **2026-12-10 overhaul part 2 pins (message list — do not revert):**
  register head = row 1 (selection toggle `[data-testid="select-mode-toggle"]`
  — an icon button that enters select mode with NOTHING checked; only
  inside select mode does the select-all checkbox
  `[data-testid="select-all-visible"]` appear beside it, toggling the
  loaded rows — changed 2026-12-14 per owner request, the old head
  checkbox entered checking every row; scope title + tally; ONE View menu
  `[data-testid="view-menu"]`, aria-label "View and filters") + row 2
  labelled chips: Unread (`chip-unread`, aria-label "Only unread
  messages"), Flagged (`chip-flagged`), Attachments (`chip-attachments`,
  the loaded-page clip; entries mode only). The View menu holds filter-
  this-page (`quick-filter` input now lives INSIDE it), date range
  (`date-range-value`), list mode, density, attachment type, tags, sync,
  run-filters, empty, match-all — the old Filter disclosure, mode/range
  menus, head kebab and inline quick-filter input are GONE (update
  harnesses to open the menu; never weaken the behavioral assertion).
  Rows: unread = semibold + ONE `.unread-dot` in the left gutter (the
  avatar carries no dot; w1 F5 still locates unread rows via
  `.unread-dot`), "Draft" a small warning-colored word (no badge),
  copies a badge (`copies-badge`, title "Also in: …"), hover actions on
  a solid `bg-base-100` pill replacing the date. Rail: the scope row is
  the ONE primary selection (primary tint + semibold, no `.active-rule`
  — its inset shadow curved on rounded rows); the view switcher speaks
  in a quiet neutral tint; account rows are NEVER selection-styled (the
  scope-owning account gets a neutral context tint only, and none while
  on All mail). Batch-bar Move summary carries visible "Move" text.
  Harnesses updated in the same change: tier2 2.4 (menu-open fill +
  chip-attachments), r2f1 (view-menu dismissal/range), r2f2
  (`headChipsRow`, `triggerNamed` — the old one-line-head pin is
  superseded), 2.7 + w1 batch flows (enter via `select-mode-toggle` with
  nothing checked — since 2026-12-14), stage2 range labels read
  `date-range-value`, w1 `batchButtonsInsidePane` now reads the real
  register-head controls (its old `.min-h-10` bar matched nothing).
- **2026-12-10 overhaul part 3 pins (reader/composer/settings — do not
  revert):** reader toolbar (`[data-testid="reader-toolbar"]`, sticky,
  `--inset`) is grouped archive/delete/move | read/flag/tags | more with
  the position counter + prev/next at the right; Reply/Reply all/Forward
  are LABELLED outline buttons under the body (`reader-reply-actions`,
  same `canCompose && !isDraftRecord` gate and `… as a draft` aria-labels
  as the old toolbar glyphs) after attachments and before the thread.
  Sender block = avatar + name/address left, date right on ONE line
  (short stamp below md; sender address hidden below md and shown as the
  panel's From line); "to …, cc …" muted on the next line with a Details
  disclosure (button, `aria-expanded`) holding the authentication result
  + "Headers as received" — a FAILED auth check stays visible outside
  Details (`authFailedLine`). Empty reader = one calm line ("Select a
  message to read", no icon/hint). Phone reader: ONE TopBar app bar
  (back `aria-label="Back to the list"`, prev/next, position, archive
  `phone-archive-button`, delete, more-menu with read/flag/move/tags/
  export/print — Message source stays on the desktop kebab), subject
  printed ONCE in the sheet, and a labelled bottom bar
  (`reader-phone-actions`: Reply/Reply all/Forward) below the scroller;
  `PhoneNav` renders NOTHING while reading (no Back/Prev/Next pager) and
  the reader toolbar is `hidden md:flex`. Composer: clean header (no
  avatar), hairline field stack (no boxed table; labels 12.5px, w-12),
  quiet format bar, primary Send/Save-draft bottom-LEFT with the honest
  note on its own line above it. Settings: System/Letterfold Day/Night
  cards stay; the 30+ palettes collapse behind "More themes"
  (`more-themes-toggle`, auto-open only when the active theme is a
  palette); Appearance itself stays EXPANDED. `.active-rule` is retired
  EVERYWHERE (no usages; selection = tint + heavier ink). View menu:
  compact segmented pills (date/list-mode/density/attachment-type), no
  per-option hint prose (hints moved to `title`s), capped
  `max-h-[min(74dvh,calc(100dvh-6rem))]` + `view-menu-panel` testid —
  it must fit a 900px viewport. Harnesses updated in the same change:
  stage2 PDF row via `aria-label`, stage3 Headers via Details-first,
  phase4/screenshot phone Back via "Back to the list", w1 toolbar via
  `reader-toolbar`, tier2 `r2f6.tintSelectionNoRule` (was
  `quietRuleClass`), settings-check opens "More themes" before Cupcake.

## Repo conventions

- MPL-2.0; clean-room rule above; `real-*` screenshots and real mailbox
  data never leave the machine (gitignored).
- `origin` is the **public** repository. Anything committed here is
  published: no real hostnames, account addresses, tokens, or mailbox
  content. Private ops notes belong in `docs/local/` (gitignored).
- `docs/screenshots/` holds only the curated README trio (whitelisted in
  `.gitignore`); harness output goes to `docs/local/screenshots/`.
- If you also keep a private infrastructure/compose repo, cross-repo facts
  are duplicated intentionally — update both sides when they change.
