# Decision Layer

**Case-first decision intelligence for large companies.** Decision Layer sits *on top of*
existing data and BI tools — it does not replace them. It finds money that may be
leaking, explains everything in plain language, and proves what every decision
delivered through a tamper-evident Decision Ledger.

> **This repository is the full build through Phase 9:** secure login, roles and
> company data isolation; upload → cleaning → dashboards → leakage **rules and
> findings**; two-person **actions/approvals** and the hash-chained **Decision
> Ledger**; **Ask** (plain-English answers with row citations), **cash-flow
> forecast** with what-ifs, **alerts** and **outbox digests**; **company
> screening** from public filing figures (Phase 5); and — new in Phase 6 — a
> **case-first workspace**: every dashboard opens on a case list, each case is
> one scenario with its own team, per-case roles, a server-enforced access
> matrix, a test-user switcher, and four role-built views of the same source
> of truth — the list shows sector, owner, people involved, last activity and
> the three amounts, and filters by stage, sector, owner and “waiting on me”
> on the server; and — new in Phase 7 — a public **welcome page** (first screen for
> visitors), **self-serve sign-up** (one safe step creates the company, the
> Admin profile and the audit entries; teammates join by 7-day single-use
> invite links), an embedded
> **leaked-password check**, and a home **money summary** that keeps
> identified / approved / received separate; and — new in Phase 8 — a
> **premium charcoal/gold landing** (spec in `design.md`), **public
> sample-case detail pages**, and **stakeholder-grade reports** (KPI band,
> charts, print/PDF + CSV) for SAMPLE cases and signed-in cases alike; and
> — new in Phase 9 — a full **enterprise redesign**: three separated
> surfaces (public site / auth / app), a **grouped collapsible sidebar**
> with the complete navigation IA, an **executive Overview homepage**
> (linked KPI band, decision intelligence, period-scoped analytics,
> priority-action queue, quick actions, ledger activity timeline) and a
> documented **design system** (`design-system.md`).

---

## Quick start

```bash
npm install
npm run seed      # two demo companies, sample data, 3 SAMPLE cases, demo users
npm start         # http://localhost:4100
```

Open **http://localhost:4100** and sign in (password for all accounts:
`ChangeMe!2026` — shown on the login screen).

**Core accounts**

| Account | Role | What it proves |
|---|---|---|
| `admin@aurora-demo.com` | Admin | Users, data, definitions, security, audit, access table |
| `analyst@aurora-demo.com` | Analyst | Investigates data; can clean/import/export |
| `exec@aurora-demo.com` | Executive | Sees impact; no row-level export |
| `ops@aurora-demo.com` | Department | Sees only its own business-unit rows |
| `admin@zenith-demo.com` | Admin, 2nd company | **Data isolation** — sees nothing of Aurora |

**Case-persona accounts** (Phase 6 — each is on specific case teams):

`tunde@` (Analyst), `ngozi@` (Executive), `emeka@`, `bisi@` (Executive),
`yusuf@`, `chika@`, `dayo@`, `femi@` — all `@aurora-demo.com`.
Tunde owns sample cases 1 and 3, Bisi owns case 2, Ngozi is the Executive on
cases 1 and 3, Femi is Revenue Collections on case 3.

The app boots on the **case list** (Phase 6): three clearly labelled
`SAMPLE` cases built from public annual reports — see
[docs/SAMPLE-DATA.md](docs/SAMPLE-DATA.md) for every figure and its source.

### Requirements

- Node.js 22+ (uses built-in `node:sqlite`, hence the `--experimental-sqlite`
  flag already in the npm scripts — no native compilation)
- No external services: SQLite file, local uploads, in-process app, outbox email

### Deploying to Vercel

**Live demo:** https://decision-layer-green.vercel.app

`vercel.json` + `api/index.js` run the same code as a serverless function:
static assets (`public/`) are served by the CDN, `/api/*` is rewritten to
Express, `NODE_OPTIONS=--experimental-sqlite` is set on the project. Pushing
the working branch creates a preview deployment automatically; production is
promoted explicitly from a READY deployment.

---

## Documentation

| Document | What it covers |
|---|---|
| [docs/PRODUCT.md](docs/PRODUCT.md) | The product as built: case-first model, sample cases, roles, access matrix, stages, workspace, wizard, collaboration, glossary, design |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Runtime, file layout, all 45 database tables, API surface, auth/session model, frontend structure, deployment |
| [docs/STATUS.md](docs/STATUS.md) | Everything done, partially done, and not done — with commit history and test evidence |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Future improvements, grouped by product / engineering / security / operations |
| [docs/SECURITY.md](docs/SECURITY.md) | Security model: MFA, RBAC, company isolation, SoD, audit chain, outbound-request (SSRF) policy, incident response |
| [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) | Connecting to the outside world: per-vendor provider adapters (Xero, QuickBooks, Google Sheets, Salesforce, any REST/JSON API, a folder drop), SSO (OIDC), offsite S3 backups, signed webhooks, SIEM forwarding, scheduled pulls — and what is deliberately not supported |
| [docs/TESTING.md](docs/TESTING.md) | The eight test suites, how to run them, what each proves, current scores |
| [docs/BUILD-VERIFICATION.md](docs/BUILD-VERIFICATION.md) | MVP and full-build verification: what is built, what is proven, what is missing |
| [docs/SAMPLE-DATA.md](docs/SAMPLE-DATA.md) | The three SAMPLE cases, every figure with its published source, seed contents |
| [INCIDENT-PLAN.md](INCIDENT-PLAN.md) | Written incident plan (contain → record → assess → fix → recover → tell → review) |
| [BOOK-PRINCIPLES-VERIFICATION.md](BOOK-PRINCIPLES-VERIFICATION.md) | Verification notes for the original book principles |

---

## Quality gates (last full run)

| Suite | Result |
|---|---|
| `node scripts/ui-smoke.js` — 14 groups, full UI walkthrough in jsdom | **191 / 191** |
| `node scripts/scenario-tests.js` — groups A–E (scenarios, personas, case layer) | **100 / 100** |
| `node scripts/verify-security.js` — security battery | **80 / 80** |
| `node scripts/step1-tests.js` — Master Build Prompt Step 1 proof | **72 / 72** |
| `node scripts/step2-tests.js` — Master Build Prompt Step 2 proof | **81 / 81** |
| `node scripts/step3-tests.js` — Master Build Prompt Step 3 proof | **96 / 96** |
| `node scripts/step4-tests.js` — Master Build Prompt Step 4 proof | **100 / 100** |
| `node scripts/step5-tests.js` — Master Build Prompt Step 5 proof (upload, cleaning, data health, findings) | **63 / 63** |
| `node scripts/step6-tests.js` — Master Build Prompt Step 6 proof (role dashboards, three money numbers, reports, print) | **59 / 59** |
| `node scripts/step7-tests.js` — Master Build Prompt Step 7 proof (security check-up, sessions/devices, alerts, comments, hand-offs, digests) | **78 / 78** |
| `node scripts/step8-tests.js` — Master Build Prompt Step 8 proof (Ask: server figures, citations, role scope, no guessing) | **53 / 53** |
| `node scripts/step9-tests.js` — Master Build Prompt Step 9 proof (connectors that really deliver rows, runs and failure reasons, redirect/SSRF and push-limit guards, language on the account, honest regional hosting) | **120 / 120** |
| `node scripts/persistence-tests.js` — nothing is lost after a refresh, a sign-out, a mapping session or a server restart | **51 / 51** |
| `npm run audit` — per-feature MVP probe across steps 1–10 + operations | **56 built · 0 missing · 0 errors** |
| `npm run test:prod` — configuration guard (refused *and* correct boots), reset-by-email, mail states, jobs, retention, erasure, encrypted backups, MFA policy, metrics | **110 / 110** |
| `npm run test:integration` — SSO against a real RSA-signed OIDC provider, offsite backups against an S3-shaped bucket that validates our SigV4 signature, webhooks against a receiver that recomputes our HMAC, audit forwarding to a SIEM collector, scheduled CSV pulls | **68 / 68** |
| `npm run test:attack` — the red-team pass: session forgery and replay, cross-tenant reads, SQLi, `__proto__`, stored XSS, malformed/oversized bodies, path traversal, CSRF, SSRF, segregation of duties, secret scanning and `npm audit` | **96 / 96, 0 bypasses** |
| `npm run test:providers` — the vendor adapters: Xero, QuickBooks, Google Sheets, Salesforce (two pages), any REST/JSON API, a folder drop and an inbound JSON/Excel push, against a peer that checks our Basic client credential and rotates the refresh token | **52 / 52** |
| `npm run test:a11y` — axe-core over 10 screens (incl. Admin → Connections) | **17 / 17, 0 serious** |
| `npm run test:ui-tabs` — every route walked, **119 buttons clicked, 0 inert**, 4 tabbed screens, sidebar / phone bar / More sheet / search / sign-out, 4 roles, then the responsive rules (breakpoints, single-column grids, 44 px tap targets, no `100vw`, no sub-11 px text, images and tables that cannot push the page sideways) | **200 / 200** |
| `npm run test:responsive` — **a real headless Chromium**: 31 screens × 320 / 360 / 414 / 768 / 1024 / 1440 px, measuring the rendered boxes (page width, tap targets, computed font sizes, the fixed phone bar, wide tables, landscape). Report in [docs/RESPONSIVE.md](docs/RESPONSIVE.md), screenshots in `docs/screens/` | **942 / 942** |
| `npm run load-test` — 20 concurrent sessions | **331 req/s, p95 114 ms, 0 errors** |
| `node scripts/restore-test.js` — backup restore + chain verification | **PASSED** |
| `npm run build` — syntax gate on server + client | **clean** |

> **Where this stands:** the application hardening work is done and proved —
> configuration that refuses an unsafe production boot, real email with a
> password reset that never returns the token, scheduled jobs that cannot
> silently disappear, retention that executes, erasure that keeps the audit
> trail, encrypted verifiable backups, enforced MFA, step-up authentication,
> metrics/health/error reporting, an accessibility audit and a load test
> (**1 400+ automated checks**). Two things still stand between this and a
> signed contract, and neither can be done in this repository alone: **storage
> (Postgres, for more than one node)**, **SAML and SCIM** (OIDC single sign-on is
> built and proved — see [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)) and a
> **real S3 bucket / identity provider** to run the last mile against. These are scoped in
> **[docs/ENTERPRISE.md](docs/ENTERPRISE.md)**; the deployment shapes are in
> **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**; the programme tracker is
> **[TODO.md](TODO.md)**.

All figures shown anywhere in the app are computed by server code from stored
rows. Nothing is invented; where data is insufficient the UI shows an honest
“—”. Sample-mode data is labelled `SAMPLE` everywhere.

---

## Repository layout

```
api/index.js          Vercel serverless entry → server/index.js
server/               Express app
  index.js            app wiring, middleware, mounts, health
  db.js               schema + migrations (node:sqlite)
  seed.js             demo companies, users, sample data, SAMPLE cases
  auth.js             sessions, MFA, password reset, rate limits
  rbac.js             role capabilities + per-case access matrix
  cases.js            case core: roles, tabs, stats, waiting, stages
  ledger.js           hash-chained append-only Decision Ledger
  audit.js            tamper-evident audit log (hash chain)
  screen.js           company screening from filing figures
  detect.js           leakage detection rules → findings
  actionflow.js       propose → approve → start → complete (two-person)
  forecast.js         cash-flow forecast + what-if scenarios
  chat.js             Ask (answers with row citations)
  alerts.js           alert rules evaluated against stored rows
  scheduler.js        digest generation → email_outbox
  routes/             one file per API area (auth, cases, admin, …)
public/               frontend (no framework)
  index.html          shell, themes, nav
  app.js              hash router + all non-case views (~4k lines)
  cases.js            case list, wizard, workspace, portfolio (~1.3k lines)
  styles.css          design system, light/dark/high-contrast, responsive
scripts/              ui-smoke, scenario-tests, verify-security, step1/2/3/4-tests, restore-test
data/                 SQLite DB + SAMPLE CSVs (git-ignored)
docs/                 this documentation set
```

---

## Principles the code enforces

1. **Case-first** — first-timers land on the welcome page; everyone signed in
   lands on a case list; a case is one question.
2. **Server-enforced access** — the browser only hides what the server already
   refuses (404 for non-members, 403 for wrong tab level).
3. **Separation of duties** — proposer ≠ approver; receiver ≠ verifier;
   every override carries a reason into the history.
4. **One source of truth** — four role-built views, same numbers, same rows.
5. **Honest figures** — computed, cited, never fabricated; “found ≠ received”.
6. **Plain language** — glossary labels everywhere; no jargon, no error codes.
7. **Sample mode is never real data** — labelled, removable, outbox-only email.
