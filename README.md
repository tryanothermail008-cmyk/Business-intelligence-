# Decision Layer

**Decision intelligence for very large companies.** Decision Layer sits *on top of*
existing data and BI tools — it does not replace them. It finds revenue leakage,
explains it in plain language, and proves what every decision delivered.

> **This repository is all 4 phases of the build plan**: secure login, roles,
> data isolation, tamper-evident audit log, upload, cleaning, dashboards,
> leakage **rules and findings**, the decision layer (**two-person
> actions/approvals**, hash-chained **Decision Ledger**, **Stakeholder
> Report** with real approved/recovered figures), and — new in Phase 4 —
> **Ask** (plain-English answers with citations to the exact rows used),
> **cash-flow forecast** with what-if scenarios and explicit assumptions,
> **alerts** evaluated live against stored rows, and **scheduled digest
> emails** (written to an outbox — never claimed as sent without SMTP).
> Every figure is computed by server code from stored rows; there are no
> invented numbers anywhere.

---

## Quick start

```bash
npm install
npm run seed      # creates two demo companies + clearly-labelled sample data
npm start         # http://localhost:4100
```

Open **http://localhost:4100** and sign in with a demo account
(password for all: `ChangeMe!2026` — shown on the login screen):

| Account | Role | What it proves |
|---|---|---|
| `admin@aurora-demo.com` | Admin | Users, data, definitions, security, audit |
| `analyst@aurora-demo.com` | Analyst | Investigates data, can clean/import/export |
| `exec@aurora-demo.com` | Executive | Sees impact; no row-level export |
| `ops@aurora-demo.com` | Department | **Only** sees `Lagos Operations` rows |
| `admin@zenith-demo.com` | Admin, 2nd company | **Data isolation** — sees nothing of Aurora |

Try the guided setup on Home → *Load sample data* to watch the full
upload → map → check → dashboard flow. Sample files live in `data/samples/`
and are labelled `SAMPLE_*` everywhere in the UI.

### Requirements

- Node.js 22+ (uses the built-in `node:sqlite`, hence the
  `--experimental-sqlite` flag already set in the npm scripts — no native
  compilation needed)
- No external services: SQLite file, local uploads, in-process app

### Deploying to Vercel

**Live demo:** https://decision-layer-green.vercel.app (sample data, password
`ChangeMe!2026` — see the login screen for accounts).

The app ships with `vercel.json` + `api/index.js` so the same code runs as a
serverless function:

- Static assets (`public/`) are served by Vercel's CDN; `/api/*` is rewritten
  to the Express app.
- The serverless filesystem is read-only, so the SQLite DB, encryption key and
  sample CSVs live in `/tmp` (`server/paths.js`). Each function instance
  auto-seeds the labelled sample data on first wake-up — **data is per-instance
  and resets if the instance is recycled** (fine for testing; use the local
  `npm start` setup for a persistent database).
- `NODE_OPTIONS=--experimental-sqlite` is set as a project env var for the
  `node:sqlite` built-in.

---

## What Phase 1 delivers (mapped to the spec)

### Core flow (steps 1–2 of 8)
1. **Connect** — CSV/Excel upload (contracts, invoices, payments) with type,
   size and row-count validation. Database/API connectors are deliberately
   deferred to a later phase.
2. **Clean** — column mapping (auto-suggested from headers), duplicate
   detection on the business key, missing/invalid value flags, reversible
   exclusions, one definition per metric (enforced by a DB unique constraint).

### Dashboards (code-computed, max 6 headline figures each)
Executive · Finance · Operations · Department · Data Health — each with
- filters (date range, business unit, region, currency), drill-down to the
  exact **source row (evidence)** behind any figure,
- **“What changed & why”** comparing the selected period with the previous
  equal-length period, naming the largest data-backed contributor,
- CSV / Excel export (role-gated, spreadsheet-injection-safe) and print-to-PDF,
- multi-currency totals converted at **labelled sample FX rates** (NGN base;
  USD/GBP/EUR/AED supported, rates editable by admin with their date shown).

### Roles & data isolation
- Four roles: `admin`, `analyst`, `executive`, `department` — checked **server-side
  on every request**, never trusted from the browser.
- Department users are hard-scoped to their business unit in SQL.
- Every business table carries `company_id`; cross-tenant access returns 404.
- Field masking: contact/email/phone-style columns are masked for executive and
  department roles; visible to admin/analyst.
- Export rules: department → no export; executive → dashboards only;
  admin/analyst → row-level exports. Every export is audited.

### Security (applied throughout Phase 1)
- Passwords: bcrypt, policy 10+ chars with upper/lower/number/symbol.
- **MFA**: TOTP enrolment with QR code, enforced at login when enabled.
- Sessions: httpOnly + SameSite cookies, SHA-256-hashed at rest,
  30-minute idle timeout, 12-hour absolute timeout, “sign out other sessions”.
- Login attempt limits: per-email lockout (5/15 min) plus a higher IP threshold;
  rate-limited auth endpoints.
- Secure password reset: single-use, expiring tokens (demo mode shows the
  “emailed” link in-app, clearly labelled, since no SMTP is configured).
- Temporary passwords force a change before any data access.
- CSRF: SameSite cookies **plus** Origin/Referer validation on mutations.
- Security headers via Helmet (CSP, frame-ancestors none, etc.).
- Secrets (encryption key, tokens) never reach the browser; sensitive fields
  (MFA secrets, reset tokens) encrypted at rest with AES-256-GCM.
- Uploaded files validated (extension, magic sniff, size, row cap);
  **file text is stored and displayed as data only — never as AI instructions**;
  exports neutralise spreadsheet formula injection.
- Backups (`VACUUM INTO`) + tested restore: `npm run restore-test` verifies
  integrity, row counts and the audit chain on a copy.
- Retention setting and dataset deletion controls (admin, typed confirmation).
- “AI must not use customer data for training” is stated in-product and no
  model calls exist in Phase 1 at all — figures are computed by code only.

### Audit log (tamper-evident)
Hash-chained per company: `hash = sha256(prev_hash + payload)` over exactly the
stored values. Records logins (success/MFA/failure), data views, exports,
user/metric/settings changes, dataset lifecycle, backups. Admin screen has a
**“Verify chain integrity”** button that recomputes the whole chain.

### Ease of use
- Guided setup on Home: upload → map → check → view (works with one click on
  sample data), progress log, no training needed.
- Menu is exactly **Home · Findings · Actions · Reports · Ask** (+ Dashboards,
  Data, Admin). Later phases show honest “coming in Phase N” pages.
- Home = “What needs my attention today”, computed from real state.
- Plain language, tooltip glossary terms (`/api/glossary`), global search
  (`/` or Ctrl/Cmd-K), helpful empty states, clear server error messages,
  confirm dialogs for risky actions, reversible actions labelled as undo.
- Responsive (mobile nav collapse), keyboard accessible (skip link, focus
  rings, ARIA), print stylesheet for PDF export, no web fonts/CDN — works on
  slow connections.

---

## What Phase 2 adds (mapped to the spec)

### Leakage rules — executable code, not AI

`server/detect.js` holds a fixed catalogue of rules. Each rule states, in
plain language: **what it checks**, **how the value is computed**, and
**how severity is derived**. The catalogue maps to the four named problems:

| Problem | Rule | What it flags | Value |
|---|---|---|---|
| Unpaid invoices | `OVERDUE_INVOICE` | Open invoices past due (severity by days overdue) | Outstanding amount |
| | `OVERPAYMENT` | Payments exceeding the invoice total | Excess paid |
| | `PAYMENT_WITHOUT_INVOICE` | Payments with no matching invoice (unapplied cash) | Payment amount |
| Underbilling | `CONTRACT_NOT_BILLED` | Active contracts trailing a straight-line billing schedule (assumption stated in every explanation) | Expected-to-date minus invoiced |
| Unapproved discounts | `UNAPPROVED_DISCOUNT` | Invoices ≥20% below the customer's own median (same currency, ≥4 other invoices) | Gap to median |
| Contract terms | `TERMS_NOT_ENFORCED` | Invoice terms that differ from the covering contract's terms | 0 (compliance) |
| | `NO_ACTIVE_CONTRACT` | Invoice issued with no contract covering the date | Invoice amount |

Detection (`POST /api/findings/run`) is **idempotent**: re-running refreshes
findings, resolves ones that no longer match, and re-opens resolved ones that
come back. The first run captures a **baseline**; later runs report the change
against it. Every run writes an audit event.

### Findings (value · severity · source rows · plain language)

- `GET /api/findings` — filter by severity/status/rule/unit/date/search;
  department users are forced server-side to their own business unit.
- `GET /api/findings/:id` — the finding, its explanation (generated from the
  rule's own calculations, with the numbers spelled out), the rule's logic and
  thresholds, and the **exact masked source rows** used as evidence.
- **Dismiss** (with a required reason, audited, reversible) / **undismiss**.
- `GET /api/findings/summary` — identified vs approved vs recovered kept
  **separate** (approved/recovered stay at 0 until Phase 3), baseline +
  change, counts by severity/status/rule, data-changed-since-run flag.
- `GET /api/findings/rules` — the full catalogue; admins can toggle a rule or
  edit its thresholds (`PUT`), each edit audited. Rules and thresholds are
  labelled in the UI as *code, not AI*.

### Outcomes tracking with baseline

Home and Findings show: leakage identified, baseline captured at first run,
change vs baseline, approved (Phase 3), recovered (Phase 3), time-to-action
and manual-work (once Actions/Ask exist) — each labelled with when it starts
being measured. Nothing is estimated; missing pieces show `—`.

### Home = "What needs my attention today"

Findings flow into Home as attention items (detection stale, new critical
findings, changed data) plus a **Leakage identified** quick card.

---

## What Phase 3 adds (mapped to the spec)

### Two-person actions & approvals — nothing is executed without approval

`server/actionflow.js` implements the full workflow as executable rules:

```
proposed → approved → in_progress → completed      (+ rejected / cancelled)
```

- **Propose** (admin/analyst/department): pick a finding, title, expected
  value, currency and business unit. One live action per finding (409 on
  duplicate). Expected value is never summed into recovery.
- **Approve / reject** (admin/executive): **never your own proposal** — the
  two-person rule is enforced server-side (403), not just hidden in the UI.
  Every transition requires a note and writes audit + Decision Ledger in the
  same transaction.
- **Start / complete** (worker roles): completion requires a note ≥3 chars
  and the actual `recoveredAmount` (≥0) — the report keeps expected vs actual
  apart.
- **Cancel** (worker/proposer): with a required reason; cancelled actions
  release their finding so a fresh proposal can be made.
- Full **timeline** (who decided what, when, with which note) on the detail
  page; actions list has export (CSV/Excel, role-gated) and print/PDF.
- Demo seed creates **one action in every state** with backdated timestamps so
  workflow timings are non-zero from first boot.

### Decision Ledger — append-only, hash-chained, verifiable

`server/ledger.js` records every money-relevant decision (action created,
approved, rejected, completed, cancelled, dismissal restored, baseline…):
`hash = sha256(prev_hash + JSON.stringify([...stored values...]))`, one chain
per company starting at `GENESIS`. The Reports → Decision Ledger tab lists
entries with **Verify now** (recomputes the whole chain) and states plainly
that entries can be appended but not edited — an altered entry breaks the
chain. `npm run restore-test` re-verifies both the audit chain **and** the
Decision Ledger chain on a restored copy.

### Stakeholder Report — one page, three outcomes kept separate

`server/routes/reports.js` (`GET /api/stakeholder`) computes, from stored rows
only:

- **Leakage identified · Approved · Recovered** — three separate figures,
  never added together, each with its own definition and source;
- **workflow timings** (detection→proposal→approval→completion, averages with
  sample sizes — `—` when no data);
- **losses prevented / compliance** findings kept separate from money;
- data sources + assumptions (straight-line billing, sample FX rates, masked
  fields) and an honest note about what each figure does **not** include;
- exports: **CSV** (`/api/stakeholder/csv`) + browser print/PDF; department
  users see only their own business unit's rows.

Findings and Home now show **real** approved/recovered figures (sum of
completed actions) alongside identified — computed by `getFindingsSummary`,
never invented in the UI, and Home gains an attention item when proposals
await the viewer's approval.

---

## What Phase 4 adds (mapped to the spec)

### Ask — plain-English answers with row citations

- `POST /api/chat` matches the question against a **deterministic intent
  catalogue** (approvals, overdue, leakage, outcomes, forecast, data health,
  ledger, greeting, help) — **no LLM**: an unmatched question says so instead
  of guessing. Every answer carries server-computed `figures` and
  `citations[]` that deep-link to the exact findings/actions rows used
  (`#/findings/22`, `#/actions/3`, …), plus the computation timestamp.
- Role-scoped: department users only ever see their own business unit's rows
  in both the figures and the citations.

### Cash-flow forecast + what-if scenarios

- `GET /api/forecast` buckets imported payments into ISO weeks (base
  currency via sample FX), fits a **least-squares trend** anchored to the
  last-4-week mean, clamps to 40–250% of the anchor, and projects 1–26
  weeks. **Sufficiency gate**: fewer than 6 history weeks → `available:false`
  and the UI shows an honest "—" with the reason — never a guessed line.
- What-if params: flat `growthPct` per week + `recoveryPct` of the current
  overdue balance added to week 1 only. The response includes **every
  assumption** (method, window, FX, band = scenario × [0.7, 1.3] — a simple
  range, explicitly *not* a confidence interval) and a `base` path that
  excludes the what-if so trend and scenario stay comparable. CSV export:
  `GET /api/forecast/csv`.

### Alerts — evaluated live, thresholds configurable

- Five built-in rules (`AWAITING_APPROVAL`, `NEW_FINDINGS`, `OVERDUE_SHARE`,
  `DATA_HEALTH`, `STALE_DATA`) computed from real state on every read;
  disabled rules never fire. Admins tune thresholds (`PUT /api/alerts/:code`,
  audited); Home shows at most two firing alerts as attention items.

### Scheduled emails — honest outbox mode

- Schedules (daily/weekly/monthly) compute a stakeholder digest from stored
  rows and write it to `email_outbox` with status **`logged`** — with no SMTP
  configured in this deployment nothing is ever claimed as "sent" (same
  honesty as the password-reset demo mode). "Run now" generates one
  on demand; a 60-second tick runs due schedules while the server process
  lives (serverless instances only tick while warm, so the UI also offers
  Run now).

---

## Testing

```bash
npm start                    # terminal 1
npm run seed                 # idempotent demo data (see below for a hard reset)
npm run restore-test         # backup → copy → integrity + audit chain check
node --experimental-sqlite scripts/ui-smoke.js   # full UI smoke test (jsdom)
```

- **`scripts/ui-smoke.js`** drives the real `public/app.js` in jsdom against the
  live server: login, all five dashboards (asserts 1–6 KPIs), evidence modal,
  dataset tabs, profile, all admin pages, audit-chain verification in the UI,
  **Findings (Phase 2): list, detail with explanation + evidence, dismiss with
  reason validation, restore, rules catalogue, idempotent detection re-run**,
  **Actions (Phase 3): list, detail, propose → approve flow, two-person rule
  blocks self-approval, cancel with reason, Stakeholder Report with
  print/PDF, Decision Ledger verify-now, home approval attention**,
  **Ask/Forecast/Alerts (Phase 4): question with row citations + provenance
  line, forecast assumptions + chart + what-if rerun, five alert rules with
  statuses, schedule create → run now → outbox `logged` → cleanup**,
  search, logout — failing on any JS runtime error.
- `npm run seed` is idempotent (skips if the demo company exists). To start
  fresh: stop the server, `rm -f data/decisionlayer.db*`, then `npm run seed`.

---

## Architecture

```
server/
  index.js        Express app: security headers, CSRF origin check, static SPA
  db.js           node:sqlite schema + migrations (company_id on every table)
  crypto.js       bcrypt passwords, AES-256-GCM field encryption, token hashing
  audit.js        hash-chained audit log + chain verification
  auth.js         login, lockouts, sessions, TOTP MFA, password reset
  rbac.js         role checks, business-unit SQL scope, masking, export rules
  ingest.js       CSV/Excel parsing + upload validation + injection safety
  mapping.js      auto column mapping, cleaning rules, dataset import
  metrics.js      ALL dashboard arithmetic (aggregates, FX, trend, what-changed)
  detect.js       Phase 2: leakage rule catalogue + detection engine (idempotent)
  actionflow.js   Phase 3: two-person workflow rules (transitions, permissions, timeline)
  ledger.js       Phase 3: hash-chained Decision Ledger (append + verify)
  forecast.js     Phase 4: weekly trend forecast + what-if scenarios + assumptions
  alerts.js       Phase 4: alert rule catalogue + live evaluation
  chat.js         Phase 4: deterministic intent engine with row citations
  scheduler.js    Phase 4: digest builder + outbox writer + due-schedule tick
  seed.js         two demo companies, sample CSVs, FX rates, metric definitions, demo actions
  routes/         auth · datasets · dashboards · admin · findings · actions · ledger · reports · chat · forecast · alerts · schedules · misc (home/search/samples)
public/
  index.html · styles.css · app.js     vanilla SPA, no build step
scripts/
  ui-smoke.js · restore-test.js
data/            (gitignored) SQLite DB, uploads, sample CSVs
backups/         (gitignored) restore-test snapshots
```

Design rules enforced in code:
- **Every figure is calculated by code** (`metrics.js`); no model output is ever
  presented as a number. When data doesn't match filters the UI says
  “insufficient data” instead of guessing.
- **Identified vs approved vs recovered** stay separate — Phase 1 reports only
  what rows support (invoiced/collected/outstanding/overdue); nothing is an
  “estimate” yet, and the UI states that estimates will be labelled separately.
- Sample data is labelled `SAMPLE DATA` in the header, `sample` badges on
  datasets, and a note on every FX conversion.

## Configuration

Copy `.env.example` → `.env` (a key is auto-generated on first run if unset):

| Var | Default | Purpose |
|---|---|---|
| `PORT` | 4100 | HTTP port |
| `APP_ENCRYPTION_KEY` | auto | 32-byte base64 key for AES-256-GCM at rest |
| `SESSION_IDLE_TIMEOUT` | 1800 s | idle logout |
| `SESSION_ABSOLUTE_TIMEOUT` | 43200 s | absolute session cap |
| `MAX_LOGIN_ATTEMPTS` / `LOGIN_LOCKOUT_SECONDS` | 5 / 900 | lockout policy |
| `MAX_UPLOAD_MB` / `MAX_ROWS_PER_FILE` | 25 / 200000 | upload limits |
| `BASE_CURRENCY` | NGN | aggregation currency |
| `SEED_PASSWORD` | ChangeMe!2026 | demo account password |

## Roadmap (from the build plan)

| Phase | Status | Contents |
|---|---|---|
| 1 | ✅ **live** | Login, roles, isolation, audit, upload, cleaning, dashboards |
| 2 | ✅ **live** | Leakage rules (underbilling, unapproved discounts, unpaid invoices, contract terms), findings with value/severity/source rows, plain-language explanations, baseline + outcomes tracking |
| 3 | ✅ **live** | Two-person actions/approvals (never act without approval), hash-chained Decision Ledger with verify, Stakeholder Report (CSV + print/PDF) with real approved/recovered figures, home attention items |
| 4 | ✅ **live** | Ask with row citations (deterministic intents, no LLM), cash-flow forecast (weekly least-squares trend, ≥6-week sufficiency gate, honest "—") + what-if scenarios with full assumptions list, alert rules evaluated live (configurable thresholds, admin), scheduled digest emails written to the outbox (status `logged`, SMTP optional — nothing is ever claimed as "sent") |
