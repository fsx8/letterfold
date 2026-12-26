# Contributing to Letterfold

Thanks for your interest! Letterfold is a young single-maintainer project, but
PRs and issues are welcome.

## License & clean-room rule

- Everything is [MPL-2.0](LICENSE). By contributing you agree your work is
  released under the same license.
- **No AGPL code.** Code, decompilations, or close translations from AGPL
  webmail projects (Bulwark, plMail, MailFlow, …) cannot be accepted.
  Studying their behavior, patterns and screenshots is fine — copying their
  code is not.

## Ground rules

- **Read `AGENTS.md` first** — it documents the security posture, the known
  addon gotchas, and the verification discipline.
- **Never weaken the security posture.** `sendMail` and the deletion tools
  are double-gated: the addon's server gate comes first, Letterfold's
  live `tools/list` probe is the second, and both were flipped open
  deliberately (owner decision, 2026-11-25, after a rollback rehearsal).
  PRs that weaken or bypass either gate — or that render send/delete
  affordances where the probe doesn't list the tool — will be rejected.
  Permanence (empty Trash/Junk) stays behind an explicit confirm dialog.
- **No real data, ever.** Screenshots of real mailboxes, real account
  addresses, tokens, or hostnames must not enter the repo (`real-*`
  screenshots and harness output are gitignored — keep them that way).
  Demo data lives in `spa/src/api/mock-backend.ts` and must stay fictional.

## Development loop & test data

**All feature work happens against the mock backend — never against a real
mailbox.** `spa/src/api/mock-backend.ts` is the in-memory demo register
(3 fictional accounts, ~70 messages with threads, attachments metadata,
contacts, calendars, tasks, drafts) behind the exact same `MailBackend`
seam the real sidecar implements. `VITE_BACKEND=mock` is the dev default:

```sh
cd spa
pnpm install --frozen-lockfile
pnpm exec vp dev --port 5173   # mock dev server; hot reload on save
```

Extending test data is just editing the seed corpus in
`mock-backend.ts` (accounts → folders → messages with `ago:` offsets) —
new fixtures belong there, never in component code. New UI behaviors ship
with their harness assertions in `spa/scripts/`:

- every feature gets a `*-mock-check.mjs` (or extends an existing one) so
  CI verification (`pnpm test` plus the mock harnesses) stays
  offline-deterministic;
- real-mode harnesses (`*-check.mjs` against a live sidecar) exist for
  deployment-level proof — read their headers first, several write to a
  real mailbox;
- `docs/local/` is the place for anything private (ops notes, internal
  screenshots); it is gitignored and never published.

The mock corpus is fictional by design: `.example`-style addresses, no
real names. Keep it that way.

## Verification discipline (every change)

**CI on every push/PR runs everything**: `vue-tsc`, the vitest unit suite
(`spa/tests/`), the production build, sidecar checks, and the full
Playwright regression harnesses (inside the official Playwright image —
browsers baked in, no install step). If CI is green, the change is
verified.

For iterating locally, the same harnesses run offline against the mock
backend:

```sh
cd spa
pnpm install --frozen-lockfile
pnpm exec vp dev --port 5173 &     # mock dev server (VITE_BACKEND=mock)
node scripts/stage2-mock-check.mjs   # needs a second server on :5174
node scripts/w1-mock-check.mjs
node scripts/stage3-mock-check.mjs
MODE=mock node scripts/phase4-check.mjs
node scripts/tier2-mock-check.mjs
```

CI runs the same list plus `scripts/offline-body-check.mjs` (production
service worker + a :5176 preview; currently `continue-on-error` — see
AGENTS.md) and `scripts/sw-navigation-check.mjs` (the stale-PWA navigation
contract on its own origin).

The real-mode harnesses need a live sidecar; `stage3-check.mjs` writes test
drafts to a real mailbox — read its header before running it.

## UI changes

`DESIGN.md` is the design contract ("The Registrar, second edition").
Keep new UI inside its rules — semantic daisyUI tokens (no raw hex in
components; the logo's brand hues are the exception, via theme
variables), elevated panels on the canvas ground, honest states, natural
eased motion. If you add or change a token, update `DESIGN.md` and
`spa/src/style.css` together.

## Commits

Small, focused commits with imperative subjects ("Move the folio into the
rail", not "moved stuff"). If a commit changes behavior, the commit body
should say how it was verified.
