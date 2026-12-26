# DESIGN.md — the Letterfold design contract

The design language is **"The Registrar, second edition"** (2026-11-30, the
Mailflare uplift): the register **discipline** keeps governing behavior —
honesty, pending vocabulary, probe-gated writes, one solid primary per
surface — while the **skin and voice** move to a modern elevation world.
The mailbox is still a record you consult, never amend; it just no longer
dresses like one. Every surface answers "what does the record say?" with
product-grade craft: an elevated panel on a canvas ground, room to breathe,
natural motion, plain copy.

**2026-12-10 overhaul (part 1 — tokens + shell; part 2 — the message
list):** the surfaces went **neutral**. Color means something now: the
blue primary/accent is the one working color (primary action, selection,
unread, links, focus) and nothing else is tinted — canvas, panels and
rules carry no hue. Letterfold Night is flat graphite, not blue; the radial
"paper drift" is retired; elevation flattened to hairlines + a
barely-there shadow at a 16px panel radius. The chrome went quiet
(a quiet connection pill — permanent since 2026-12-14, see below — no
global unread pill, one search pill at
every breakpoint, a solid Compose). Part 2 rebuilt the register head
(selection toggle, one View menu, labelled filter chips) and the rows
(one gutter unread dot, solid hover-action pill, badge copies, word
Draft), and gave the rail a single primary selection. Part 3 rebuilt the
reader (grouped sticky toolbar, one-line sender block with a Details
disclosure for auth + raw headers, labelled Reply/Reply all/Forward under
the body, ONE phone app bar + labelled bottom action bar), the composer
(hairline field stack, primary action bottom-left), and Settings (the 30+
palettes behind "More themes"; Appearance itself stays expanded); it also
compacted the View menu to segmented controls capped to the viewport.
This file and `style.css` carry the new contract.

Tokens and rules live in `spa/src/style.css`; this file is the contract they
implement. When touching UI, work *with* these rules, and update both
together.

## Posture

- **Record, not inbox.** The list is the record of what arrived; the reader
  is the record of one message. Messages are messages; the reading pane is
  the reader. The metaphor stays in *code and docs*, never in UI copy.
- **Write actions confirm quietly.** Organize results confirm as small
  toasts (undo slips) — never dialogs unless irreversible-ish (discard
  draft, close unsaved composer). A batch of *reversible* moves (the filter
  run, mark-all) is also a slip: one explicit click on a control that names
  scope and count. Reads are optimistic (the opened row paints read
  instantly, rolls back if the open is abandoned) and can be turned off
  globally or per account (Settings → mark-as-read-on-open).
  Rapid actions queue instead of dropping: every write applies its
  optimistic change immediately and its backend round-trip runs on a FIFO
  write queue (`mail.pendingWrites` counts the in-flight tail; 2026-12
  polish, bug A1). After the open message moves away the selection
  ADVANCES to the configured neighbour (Settings → Reading & mail →
  "After moving or deleting", default next; bug A2). Flag/read writes
  carry Undo slips too, and `z` replays the most recent one while it
  lives. **Optimistic, but honest (2026-12-14):** a change shows at once
  and survives refreshes while it is queued or in flight; once the add-on
  accepts it, the server has 90 s to agree — then its state wins and ONE
  toast says "Thunderbird hasn't applied … yet — showing its current
  state." with Retry. Unconfirmed changes are never silent: the row
  carries a quiet pulsing sync glyph beside the date, and the register
  head says "N syncing" (moved/deleted rows have left the list — that is
  where they stay visible). Batch selection is an explicit mode: the
  head's selection toggle (icon button) shows the row checkboxes — they
  LEAD the row, left of the avatar — with nothing checked; only then does
  select-all appear beside it. Shift-click checks a range, Cmd/Ctrl-click
  and Shift-click on desktop start a selection from the open message,
  Escape leaves. Delete in Trash/Junk names the honest remedy ("empty the folder")
  instead of failing silently.
- **Honesty over polish.** Loading, empty, error and truncation states say
  what is true ("Draft saved" = the addon accepted it, not IMAP-durable;
  the composer says so). A state that can't be verified is labeled as not
  verified. The copy is plain product voice: "Loading…", "No results",
  "Select a message to read". Stale reads NAME themselves: a bridge-down
  window answers from the sidecar's last-good cache under a quiet
  "Showing saved data from HH:MM" strip (below the session and degraded
  banners). A failed page-append keeps `hasMore` and offers an inline
  "Couldn't load more · Retry" footer row instead of ending the list. A
  scope/query change scrolls the register to the top and never diffs
  arrivals across different queries (same-key refreshes keep the banner).
- **Pending states are earned, rhythmic, and quiet (loading vocabulary,
  2026-11-27).** One small vocabulary serves every fetch surface: skeleton
  blocks (`.skeleton`) cut to mirror the surface's REAL row rhythm —
  register rows as meta lines, the rail tree with its indent, the contact
  card as its meta grid — and inline pending lines (`.pending-line`,
  role="status"). Never spinners, never progress guesses. The one decision
  lives in `composables/pending.ts`: **nothing appears before ~300 ms** — a
  fast answer never flickers a skeleton, a slow sidecar or IMAP walk earns
  one, and the flag drops the moment the fetch settles. During a re-file
  the stale page stays visible (the pending line carries the news); a
  waiting inline part (`data-cid-loading`) reads as arriving, never as the
  final "could not be recovered" look. `prefers-reduced-motion` collapses
  every pulse to a static block. Connection state lives in a permanent
  header pill on desktop (one shared probe, `composables/connectionHealth.ts`,
  re-run silently every 60 s while visible): healthy reads as a green dot
  + "Connected · 2m ago", unhealthy states name themselves in red (changed
  2026-12-14 from the chip-only-when-wrong rule); an expired access-gate
  session is named honestly — the
  "Session expired" banner offers the open-a-new-tab remedy
  (`stores/connection.ts`).
- **Send & delete are probe-gated affordances (Tier 1, owner decision
  2026-11-24; gates flipped live 2026-11-25, Tier 3 WP 3.6/3.7).** The seam
  carries the methods, but every affordance renders only where the
  `tools/list` probe lists the tool — a rolled-back gate means no Send
  button again, while delete keeps riding the always-enabled
  `updateMessage { trash }` (its rollback switch is the SPA-side flag).
  Send is honest ("Sending… / Sent · HH:MM / failed — reason"), deletes
  are Trash-semantics with an Undo slip, and permanence (empty Trash/Junk)
  stays behind the app's one dialog. Assertions live in
  `backend-seam.spec.ts` + the harnesses.
- **Composer sanitizer policy (WP 5.2).** Draft bodies may carry
  `data:image/*` sources — inline images are message content and do not
  phone home. Remote `http(s)` image sources stay forbidden in the
  composer, and the draft-reopen sanitizer keeps `data:image/*` instead
  of stripping all images. Anchors keep the reader's
  `/^(?:https?|mailto):/i` discipline — no `javascript:`, no `data:`
  hrefs. WP 5.3: a plain-text draft stores escaped text verbatim; the
  format locks at first save.
- **Mail bodies render as the sender built them — inside the gate
  (owner feedback item 8, 2026-11-26).** The reader's sanitizer keeps
  inline `style` attributes, but sanitizes their CONTENT: dangerous
  declarations (`expression()`, `javascript:`/non-http(s) `url()`
  targets, `-moz-binding`, `behavior`, `position: fixed/absolute`
  overlays) are stripped declaration-wise; safe design CSS survives.
  `<style>` tags, scripts, event handlers, forms and `srcset` stay
  dead, exactly as before. Classic email-table attributes
  (`bgcolor`, `width`, `height`, `align`, `valign`, `border`,
  `cellpadding`, `cellspacing`) pass. A body built from tables — the
  classic newsletter/notification design — escapes the 68ch prose
  measure (`.register-prose.prose-wide`); text mails keep the reading
  width. Remote images stay consent-gated with the per-sender-domain
  whitelist (see the Privacy posture below).

- **Privacy is consent-first (owner decision, feedback item 7,
  2026-11-26).** Remote images are stripped by default. Per record, the
  reader offers "Load images" (this message, this session) and "Always
  allow from <sender's domain>" — the whitelist remembers a sender
  (lowercased, exact domain match only: a parent never covers its
  subdomains, no wildcards). Tracked pixels from whitelisted senders
  WILL load; the copy says so, and Settings → Privacy lists the entries
  for removal. Tracking-pixel-sized images stay stripped regardless.
- **The rail is a classic folder tree (owner feedback items 1–4,
  2026-11-26).** Selecting an account lands the register on its INBOX
  (the URL carries the scope; a reload restores it). Folders sort by
  the classic priority — inbox, drafts, sent, outbox, archive — then
  custom folders alphabetically, then junk and trash LAST as ordinary,
  muted rows: the separate "Discarded" section is gone (the WP 1.7
  behavioral protections stay — no batch select / no match-all / no
  single-message delete in those scopes). Layout: fixed header areas,
  the folder area scrolls on its own (`flex-1 min-h-0`), searches,
  agenda and footer stay pinned below — a long folder list never pushes
  them into the page scroll. The rail's right edge carries ONE number
  everywhere (2026-12-10): the unread count in primary — on All-mail,
  account and folder rows alike; Drafts rows show their total instead.
  No "total · unread" pairs. The rail footer is quiet while healthy: the
  feed line renders only when the poll is degraded, plus the mock-mode
  note in demo data (the cadence lives in Settings → Diagnostics).
- **Per-account preferences are local on this device (Settings →
  Accounts).** A display-name override, a hue pin, a provider-glyph
  choice and a per-account mark-as-read-on-open ride in the settings
  snapshot's `accounts` map — client-side only, absent account = full
  defaults; the copy says "stored on this device" because the sidecar
  keeps no per-account settings.

## Elevation & radius (second edition)

- **The canvas ground.** The app sits on `--color-canvas` — a FLAT
  neutral ground: `#f4f4f5` in Letterfold Day, graphite `#0e0f10` in Letterfold
  Night, just deep enough that the panels read as plates. The radial
  "quiet drift" tints are retired (2026-12-10) — the ground never tints.
- **Panels are the working surfaces.** Rail, register, reader, composer,
  settings sections are `.letterfold-panel`s (or the `LetterfoldPanel`
  primitive): plates with a 1px hairline border, radius
  `--panel-radius` (1rem / 16px), and a barely-there shadow
  (`--panel-shadow`: one soft 1px lift — flatter since 2026-12-10).
  Panels never nest more than one level — inside a panel, separation is
  spacing first: **register rows separate by whitespace, never by rules**;
  hairline rules survive only where data genuinely stacks (field stacks,
  the composer's footer, attachment inventories).
- **The radius scale:** fields 0.5rem (`--radius-field`), menus and
  dropdowns 0.75rem (`--radius-box`), buttons 0.625rem
  (`--radius-button`), panels 1rem (`--panel-radius`), pills full.
  The 0.25rem-everywhere rule is retired.
- **Shadows lift, never decorate.** One barely-there shadow per panel and
  one stronger lift for floating surfaces (menus, composer); nothing else
  casts shadow.

## Surfaces

| Class | Role |
| --- | --- |
| `.letterfold-panel` | The elevated working surface (canvas world; see Elevation) — `LetterfoldPanel.vue` is its component voice |
| `.record-sheet` | The reader/composer surface inside its panel (base-100 + sheet shadow) |
| `.register-row` | One register row; rhythm via `--row-pad-y` (0.75rem comfortable / 0.25rem compact) |
| `.agate` | Small tabular meta line — **12px floor** (11.5px retired), tabular-nums, 66% ink |
| `.initial-avatar` | The hue-tinted identity disc (`InitialAvatar.vue`) — rows, thread cards, reader meta, contacts; consumes `--acct-*` |
| `LogoMark.vue` | The identity mark (owner artwork, 2026-12-06): the geometric wing over the blue ground-shadow, inline SVG with theme-variable fills (`--mark-navy/sky/…` — dark overrides are NEUTRAL since 2026-12-10: light wing on `#3a3d42`). Also favicon.svg + the rendered PWA/apple-touch set |
| `.unread-dot` | The accent-colored mark in the row's left gutter (2026-12-10 part 2 — the avatar stays clean identity) — always paired with heavier ink, never color alone |
| `.account-chip` | Per-account hue chip (6 stable hues mapped to semantic tokens) |
| `.account-letter` | The account's letter avatar — initial on the hue tint. Provider marks (`provider-*` in IconGlyph) are drawn SVG in the same 24×24/1.6-stroke discipline: bundled, monochrome `currentColor`, never fetched favicons (zero external requests) |
| `.register-prose` | Reading typography (Golos Text, 15.5px/1.65 default — scaleable S/M/L via the `--register-prose-size` setting; the register and meta never scale), measure `min(68ch, 34em)` — table-mail bodies escape the measure (`.prose-wide`) |
| `.marginalia` | Undo/toast slips (220ms rise+fade) |
| `.tag-chip` | A tag as a quiet SOLID chip — tint + ink (the badge rule) |
| `.pending-line` | Inline loading line — delayed ≥300 ms, never inside the fast-answer window |
| `.skeleton` | Pending shape — mirrors the surface's row rhythm, pulse collapses under reduced motion |
| `.route-loading-bar` | Indeterminate accent sweep for slow navigations (hidden under reduced motion) |
| `.flip-step` / `.arrive-step` | Motion: eased surface/page entries (220/260ms on `--ease-product`) — the steps() language is retired, class names survive |

## Color

daisyUI 5 semantic tokens on Tailwind v4. Components speak only semantic
classes (`base-100/200/300`, `base-content`, `primary`, `accent`, …) so the
37-theme system restyles everything with no component change. No raw hex in
components, no `dark:` variants — theming is a token remap.

- **Letterfold Day / Letterfold Night** are the identity themes, and both are
  NEUTRAL (2026-12-10): Day — canvas `#f4f4f5`, base-100 `#ffffff`,
  base-200 `#f6f6f7`, base-300 `#e4e4e7`, ink `#1b1c1f`, primary `#0a6ce0`
  (white ink 5.0:1), accent `#0a84ff`. Night — graphite: canvas `#0e0f10`,
  base-100 `#17181a`, base-200 `#1e1f22`, base-300 `#2e3034`, ink
  `#e8e8ea`, neutral `#2a2c30`, primary `#4b97f7` with DARK ink `#06121f`
  (6.4:1; white on it would be 3.0:1), accent `#5ea8ff`. No blue cast in
  any surface or border — the other built-in dark themes keep their own
  palettes (the user's choice), but the canvas under them stays theirs.
- **Color means something; blue is the accent.** Surfaces are neutral;
  the primary/accent blue appears only as primary action, selection,
  unread, links and focus. Rulings between data rows (inside panels) are
  `border-base-300` (neutral). Red survives only as `error` — reserved,
  never decorative.
- **Solid primary fills exactly ONE thing per surface (review
  2026-11-28).** In the app chrome that is the compose entry; inside a
  form or menu it is the one affirmative action (Send, Save draft, Keep,
  Create). Everything else that is merely *active* — filter toggles,
  active tag chips, chosen radio cards, selected rows and nav — speaks in
  tint (`bg-primary/10`) plus heavier ink. The quiet 2 px left rule
  (`.active-rule`) retired from the rail and the register in the
  2026-12-10 part-2 pass and everywhere else in part 3: on rounded rows
  its shadow curved oddly, and
  the rail now keeps exactly ONE primary selection — the scope row —
  while the view switcher and the owning account speak in neutral
  tints. Selection is never a gray fill: **selection answers "where am
  I?" in color.** A solid primary ring stays reserved for
  `:focus-visible` and the drop target.
- **Ink floors (review 2026-11-28; re-pinned for the second edition).**
  Meta TEXT sits at ≥ `text-base-content/65` — from the 12px floor up,
  anything below fails AA on the light grounds (measured: /55 ≈ 3.6:1,
  /60 ≈ 4.2:1, /65 ≈ 4.8:1; pinned by `tests/contrast-floor.spec.ts`
  against the theme tokens AND the canvas). Icons may stay at /55 — the
  floor is for text.
- The canvas is flat (2026-12-10): no drift, no gradient — one neutral
  ground the panels plate against. Browser chrome follows it
  (`theme-color` metas `#f4f4f5` / `#0e0f10`).

## Type & space

- **Archivo Variable** for UI, **Golos Text Variable** for reading.
- **Base 14px UI** (15px retired 2026-12-10), 15.5px reading, **meta
  floor 12px** (11.5px agate retired; nothing renders below 12px). The
  hierarchy leads: a register row's SENDER is 14px medium (semibold when
  unread), SUBJECT 14px (semibold when unread), preview 12.5px; screen
  titles ("All mail", "Contacts", "Agenda", "Settings") 20px semibold;
  section headings 12px semibold caps at the ink floor (visible, never
  whisper). The reader's subject is 22px (20px on phones, part 3); screen
  titles land at 18px (Settings/Contacts/Agenda heads, part 3).
- **The prose measure is `min(68ch, 34em)`** (composer: `min(72ch,
  36em)`). In Golos Text `ch` is the width of "0", so a bare `68ch`
  renders ~80-character lines — the em arm is the honest ~64–68
  characters.
- **The spacing scale (2026-12-10 — parts 2 and 3 build on this):** a
  4/8px rhythm everywhere. `--inset` (1rem / 16px) is THE shared
  horizontal inset — top bar, rail, list head and reader head all pad
  their headers with it, so headers line up across panes (use
  `px-[var(--inset)]`, never a one-off px). `--shell-gap` (1rem) is the
  canvas gutter between shell panels. `--rail-width` (264px) is the
  desktop rail column; the top bar's wordmark block occupies exactly
  that width at lg+ (`lg:w-[var(--rail-width)]`), so logo and rail share
  one vertical rule. Top bar height 64px at md+, 56px on phones (one row:
  menu + search pill; Settings lives in `PhoneNav`). Inside a panel, more space above a heading
  than below it; tight groups, generous separation. The register head
  (2026-12-10 part 2) follows the same inset: row 1 = selection toggle
  (select-all appears beside it only in select mode, 2026-12-14) + scope
  title/tally (+ "N syncing" while changes await confirmation) + one View
  menu; row 2 = labelled filter
  chips (Unread, Flagged, Attachments). Rows pad with `--inset` too, and
  the unread dot sits in the row's left gutter.
- **The reader/composer/settings surfaces (2026-12-10 part 3):** the
  reader toolbar is a sticky grouped row (archive, delete, move | read,
  flag, tags | more; position + prev/next at the right) padded with
  `--inset`; the sender block is avatar + name/address left and date
  right on one line, "to …, cc …" muted on the next with a Details
  disclosure (authentication + headers as received) and a **failed**
  auth check always visible outside it. Reply / Reply all / Forward are
  labelled outline buttons under the body (attachments first, then the
  thread). On phones there is ONE app bar (back, prev/next, position,
  archive, delete, more — no subject, printed once in the sheet) and a
  labelled bottom bar (Reply / Reply all / Forward) below the scroller;
  `PhoneNav` renders nothing while reading. The composer's fields are a
  hairline stack (no boxed table) with the primary action bottom-left and
  a quiet format bar. Settings keeps Appearance expanded; the 30+
  palettes collapse behind "More themes" (`more-themes-toggle`).
  The View menu is compact segmented controls with no per-option prose,
  capped at `min(74dvh, 100dvh − 6rem)` so it never leaves the viewport.

## Motion

One vocabulary of natural eases — `--ease-product`
(`cubic-bezier(0.2, 0.8, 0.2, 1)`), fast start, gentle landing:

- **160ms** (`--dur-hover`): hover states, color and tint changes.
- **220ms** (`--dur-surface`): sheets, menus, dialogs (fade + rise 6px +
  scale 0.97→1), undo slips.
- **260ms** (`--dur-page`): page/pane content entries (fade + 4px rise).
- The **route loading bar** (`.route-loading-bar`) covers navigations that
  outrun the answer-already-there window.
- The **arrival banner** floats sticky inside the register scroller — it
  takes no flow height (mount/unmount never shifts the reading position;
  the tier2 `2.11.scrollPreserved` anchor gate pins this) and clears
  itself when the user scrolls back to the top.
- The **skeleton pulse** (1.4s loop) stays the one deliberate ambient
  motion — part of the pending vocabulary, earned only past the 300ms
  window.
- `prefers-reduced-motion` collapses ALL of it to opacity (the route bar
  hides entirely).

The steps() page-turn language is retired.

## Components (the primitive layer)

`spa/src/components/ui/` holds the dumb, typed primitives every surface
consumes — no stores, no fetching: `LetterfoldPanel` (elevated surface),
`SectionHeading` (12px caps), `FieldRow` (label + control + hint),
`IconButton` (icon-only with the aria-label + title + touch-target floor
built in), `Toolbar` (action row), `ToolbarOverflow` (kebab on the shared
`v-dismiss` directive), `StatusBadge` (tint+ink chip), `EmptyState`
(designed empty state), `InitialAvatar` (hue-tinted identity disc). New
surfaces speak through these before reaching for one-off classes.

## Accessibility floor

- Unread is never color-only (dot + semibold ink).
- Focus-visible: 2px primary outline, 2px offset.
- Touch targets: quiet icon controls carry a `.touch-target` ring —
  visually unchanged, ≥44 px hit area (`style.css`); the register stays
  quiet, the thumb gets a real target.
- Every icon-only control carries an `aria-label` (+ `title` — both,
  always); the register list is a `listbox` (`role=option` rows), the view
  switcher a `tablist`.
- **Floating surfaces share one dismissal (review round 2, 2026-11-28).**
  Every dropdown and popover — theme picker, Filter disclosure, date-range,
  list-mode menu, move/tag pickers, search-operators help, save-search, the
  digest slip, the record actions menu, the toolbar kebab — closes on an
  outside pointerdown, on Escape (focus returns to the trigger; the panel
  yields to the overlays that own the keyboard first: composer, palette,
  shortcuts, rail drawer, phone reader), and on a view or scope change. One
  directive, `composables/dismiss.ts`, owns this — no component rolls its
  own close logic. The rail's inline create forms (virtual folder,
  subfolder) follow the same contract and additionally die on navigation.
- **Icon-only is the default for unambiguous controls (owner feedback
  item 5, 2026-11-26).** When a drawn glyph names the control, it
  renders icon-only (with `aria-label` + `title` — both, always).
  Visible text is reserved for controls whose icon alone would be
  ambiguous or whose label carries required information: the rail's
  solid Compose button (the phone/tablet `< lg` FAB is icon-only with its aria-label),
  Send and Save draft, the match-all control's scope+count (WP 4.5's
  contract), search-operators help (a trailing button INSIDE the search
  pill at md+), active values (date-range label, tag chips), and phone
  bottom navigation (`PhoneNav`). In the desktop rail, Mail / Contacts /
  Agenda sit in a compact horizontal icon bar (with `aria-label` +
  `title` on every tab).
  2026-12 polish additions to the visible-text side: the body-search
  toggle is a labelled list-head chip while a query is active ("Search
  message bodies", `aria-pressed`), and the reader's empty state keeps
  a bare header row (no ghost toolbar buttons — a skeleton that lies
  about affordances is worse than empty space). Row hover actions pin
  to the TOP line's right side on a solid row-colored pill, swapping
  with the timestamp (160 ms fade on `--ease-product`) — never over
  the subject — and are **desktop-only** (`!ui.useTouchUx` and
  `@media (hover: none), (pointer: coarse)` excluded): on phones and
  touch-primary devices, rows never mount hover pills or sticky hover
  backgrounds; touch interactions belong to swipe gestures and a
  scroll-cancelling long-press bottom action sheet (`RowContextMenu`). The register head's filters are labelled chips with
  `aria-pressed` (2026-12-10 part 2); the one View-menu trigger is the
  head's only icon+text overflow, its badge counted in its aria-label. The header stays
  lean (2026-12-10): wordmark block = rail width, ONE search pill
  (placeholder "Search mail", operator help trailing inside the field),
  then the connection pill (desktop, permanent since 2026-12-14) + settings;
  there is no global unread pill (the rail counts), no
  header Compose/New (rail solid button + phone/tablet FAB), and ⌘K/Ctrl K per
  platform rides inside the field. On phones the header row is exactly
  menu + search pill (Settings lives in `PhoneNav`). The register metaphor stays in code and
  docs — never in UI copy (pinned by `tests/ui-copy.spec.ts`).
- Print isolates the reader: chrome drops away (`print:hidden`,
  dedicated print rules).
