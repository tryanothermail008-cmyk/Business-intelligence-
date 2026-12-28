# Decision Layer — Architecture

How the system is put together, top to bottom. Companion docs:
[PRODUCT.md](PRODUCT.md) (what it does), [SECURITY.md](SECURITY.md) (controls),
[TESTING.md](TESTING.md) (proof).

---

## 1. Runtime overview

```
Browser (vanilla JS, hash router)
   │  fetch + cookie session (dl_session)
   ▼
Express app  (server/index.js)
   ├─ helmet, cookie-parser, express-rate-limit, JSON bodies
   ├─ auth middleware  → loads session → req.user {id, role, companyId, …}
   ├─ route modules    → server/routes/*.js  (one file per area)
   ├─ request id + JSON access log (server/observability.js)
   ├─ domain modules   → cases, rbac, ledger, audit, screen, detect, …
   ├─ config guard     → server/config.js (refuses an unsafe production boot)
   ├─ jobs             → server/jobs.js behind /api/jobs/* (cron or Admin)
   ├─ mail             → server/mailer.js (outbox | smtp | http)
   └─ error handler    → safe message + request id, logs JSON, posts to ERROR_WEBHOOK_URL
   ▼
node:sqlite (DatabaseSync)  →  data/decisionlayer.db   (file, WAL-ish default)
```

- **One process, no external services.** SQLite via Node’s built-in
  `node:sqlite` (requires `--experimental-sqlite`; set in npm scripts and
  Vercel project env `NODE_OPTIONS`).
- **Migrations** run inside `db.js → migrate()` on every boot: `CREATE TABLE
  IF NOT EXISTS`, guarded `ALTER TABLE … ADD COLUMN`, indexes. Idempotent.
- **Seeding** is a separate process: `npm run seed` (`server/seed.js`)
  rebuilds the demo world deterministically (companies, users, sample CSVs,
  findings, ledger, screening rows, SAMPLE cases).

## 2. Process entry points

| Entry | Purpose |
|---|---|
| `server/index.js` | Local/dev/prod server: `npm start` → http://localhost:4100 |
| `api/index.js` | Vercel serverless entry — requires `server/index.js`, reuses the same app |
| `server/seed.js` | `npm run seed` |
| `scripts/*.js` | Test suites (see TESTING.md) |

Operational endpoints:

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/health` | none | liveness: is the process answering (uptime checks) |
| `GET /api/ready` | none | readiness: database, schema, storage durability, mail transport, config errors; also `prodReady` |
| `GET /api/metrics` | `METRICS_TOKEN` or Admin | Prometheus text format (requests, errors, latency histogram, outbox/job/session gauges) |
| `GET/POST /api/jobs/<name>/run` | `CRON_SECRET` bearer or Admin | run a scheduled job (scheduler, retention, backup, mail-retry, housekeeping) |

## 3. Repository layout

```
api/index.js          Vercel entry (wraps the Express app)
vercel.json           rewrites /api/* → function, static = public/
server/
  index.js            app wiring, middleware, mounts, health, banner
  db.js               schema + migrate()
  seed.js             demo world builder
  auth.js             sessions, login, MFA, reset, rate limits, requireRole
  rbac.js             global capabilities + case access matrix (single source)
  cases.js            case domain: roles, tabs/levels, stats, waiting, stages
  routes/
    auth.js           /api/auth (login/logout/me/mfa/password/sessions/switch)
    datasets.js       /api/datasets (upload, mapping, quality, clean, rows)
    dashboards.js     /api/dashboards/*
    findings.js       /api/findings (+ dismiss/undismiss/evidence)
    actions.js        /api/actions (workflow + two-person checks)
    ledger.js         /api/ledger (totals + append with chain)
    reports.js        /api/reports (+ stakeholder CSV)
    admin.js          /api/admin (users, rules, metrics, fx, audit, backups, security)
    chat.js           /api/chat (Ask with citations)
    forecast.js       /api/forecast (base + what-if scenarios)
    alerts.js         /api/alerts (rules CRUD + evaluate)
    schedules.js      /api/schedules (digest schedules + outbox)
    screening.js      /api/screening (entities, detail, scenarios, run)
    cases.js          /api/cases (the whole Phase-6 case layer)
    misc.js           /api/search, /api/glossary, /api/home, /api/fx,
                      /api/samples, /api/phase-status, …
  ledger.js           hash-chained append-only ledger primitives
  audit.js            hash-chained audit log primitives
  detect.js           detection rule catalogue + runDetection
  screen.js           screening scoring (risk, DSO, scenarios, conflicts)
  actionflow.js       action state machine (proposer≠approver enforced)
  forecast.js         forecast math (documented formulas)
  chat.js             answer synthesis with row citations
  alerts.js           alert evaluation against stored rows
  scheduler.js        digest build → email_outbox (status logged)
  metrics.js/mapping.js/ingest.js   metric definitions, column mapping, import
  crypto.js           hashing helpers (chain), token hashing
  paths.js            data/backup directory resolution
public/
  index.html          shell: theme boot script, topbar, side nav, bottom nav,
                      banners, modal roots; loads /app.js then /cases.js
  app.js              IIFE: state, api(), routes table, all non-case views,
                      settings hub, admin pages, search, toasts, modals
  cases.js            IIFE: case list, wizard, switcher, workspace (9 tabs),
                      portfolio; exports window.CasesUI; uses window.__DL
  styles.css          design tokens, themes (light/dark/contrast), components,
                      responsive breakpoints, print/watermark
scripts/              ui-smoke, scenario-tests, verify-security, restore-test
data/                 decisionlayer.db + samples/ (git-ignored)
backups/              restore-test + manual backups (git-ignored)
docs/                 documentation set
```

## 4. Frontend structure

- **No framework, no bundler.** Two IIFEs loaded in order:
  1. `app.js` — defines everything common and `window.__DL` bridge
     `{api, esc, num, money, state, setActiveNav, roleLabel, fmtDate,
     fmtDateTime, toast, openModal, closeModal, confirmDialog, nextSeq,
     getSeq, armTips, greeting}`;
  2. `cases.js` — defines `window.CasesUI {list, wizard, switchUser,
     workspace, portfolio, …}` and consumes the bridge.
- **Hash routing**: a `routes` table of `[regex, fn]` in `app.js`; `route()`
  walks it on `hashchange`. Case routes:
  `#/cases` (query tolerated: `?tab=&sort=&q=`), `#/cases/new`,
  `#/cases/:id[/:tab]`, `#/portfolio`, `#/admin/matrix`.
  Unknown hashes fall back to Home. `pushRecent()` records recently opened.
- **Boot**: `boot()` → `GET /api/auth/me` → `enterApp(user, me)` (reveals
  app shell, role-gated nav, viewing-as banner) or `showLogin()`.
- **Rendering**: template strings + `innerHTML`; a `viewSeq` guard
  (`nextSeq()/getSeq()`) aborts stale async renders; skeletons while loading;
  `armTips()` wires “What does this mean?” tooltips.
- **Styling**: class-based components (`.card`, `.kpi`, `.badge-*`, `.alert-*`,
  `.stage-bar/.stage-pill`, `.case-list/.case-card/.waiting-badge`,
  `.tab-strip`, `.attention`, `.empty-state`, `.skeleton`,
  table→cards at ≤760px, bottom nav ≤760px).

## 5. Database (45 tables)

| Area | Tables |
|---|---|
| Tenancy & identity | `companies`, `users`, `sessions` (token_hash, mfa_pending, switched_from), `login_attempts`, `password_reset_tokens` |
| Data ingestion | `datasets`, `raw_rows`, `contracts`, `invoices`, `payments`, `baselines` |
| Definitions | `rules`, `metric_definitions`, `financial_metrics`, `fx_rates` |
| Detection & decisions | `findings`, `actions`, `ledger` (hash chain), `detection_runs` |
| Case layer (Phase 6) | `cases`, `case_members`, `case_events`, `case_comments`, `case_handoffs` |
| Operations | `audit_log` (hash chain), `email_outbox`, `schedules`, `alert_rules`, `settings`, `backup_log` |
| Connectors (Step 9) | `connectors` (kind pull/inbound, `token_hash` + `token_hint`, encrypted `auth_header`), `connector_runs` (status, rows, dataset, reason) |
| Work in progress | `user_drafts` (UNIQUE(user_id, key), 32 KB payload cap) — the case wizard's draft and the column-mapping picks live here so a refresh, sign-out or another device finds them |
| Operations (production) | `job_runs` (name, status, trigger, actor, duration, error — one row per attempt, the claim that stops double work), `audit_forwards` (SIEM forwarding state) |
| Identity (production) | `mfa_recovery_codes` (hashed, single use), `password_history` (last 2 hashes, for reuse refusal) |
| Connections (Phase 9) | `sso_config` (issuer, client id, encrypted secret, claimed email domain, JIT role), `oidc_states` (hashed state + encrypted PKCE verifier + nonce, single use, 10 min), `webhook_endpoints` (url, encrypted signing secret, event patterns), `webhook_deliveries` (one row per attempt-target: pending/delivered/failed/abandoned, attempts, backoff, response code), `offsite_config` (S3 endpoint/bucket/region/prefix + encrypted key pair) |

Key invariants:

- **Every business row carries `company_id`** (or joins through a company-
  scoped parent); every query filters by `req.user.companyId`.
- **`cases.kind`** ∈ (`sample`,`real`) + `sample_label` for SAMPLE banner.
- **`case_members` UNIQUE(case_id, user_id)**; `case_role` CHECK ∈
  (admin, analyst, executive, department).
- **`ledger` and `audit_log`** are append-only with `prev_hash`/`hash`
  chains; verification endpoints/UI detect any tampering.
- **`settings`** key/value per company: `case_matrix` (access overrides),
  sample_mode, security knobs.
- **`email_outbox.status`** CHECK ∈ (queued, logged, sent, failed) with
  `transport`, `kind`, `attempts`, `error`, `sent_at`. `sent` is written only
  when a transport accepted the message; `logged` means "stored, not delivered"
  (development outbox); the stored `body` is redacted of tokens.
- **`job_runs`** is the job claim and the audit trail for background work: the
  insert is the lock, the row is the record.
- **`webhook_deliveries`** is the outbound queue: an event is a row before it is
  a request, so a customer outage is a backlog and the `webhooks` job (not the
  request that caused it) is the thing that finally delivers or abandons it.
- **An SSO state row is consumed on first use** (`used_at`), so a callback URL
  cannot be replayed; the tenant is `sso_config.company_id` for the Admin-claimed
  domain, never anything the browser sent.
- **`connectors.token_hash`** is the only copy of a push token (`sha256`); the
  clear token is shown once at creation/rotation and never stored.
  `connector_runs.connector_id` cascades on delete.

### Storage paths and migrations

- `DATA_DIR` decides where the SQLite file, the app key and the sample CSVs
  live; `BACKUP_DIR` **follows it** unless set explicitly, so a backup always
  sits with the data it came from (an application directory is often read-only).
- `migrate()` runs on every `getDb()`: `CREATE TABLE IF NOT EXISTS`, then
  additive `ALTER TABLE … ADD COLUMN` calls that ignore "duplicate column". It
  is idempotent and safe to run against an existing database — proved by
  building a Step 8 database, running the current `db.js` against it, and
  finding `users.language` + `connectors` added with all rows and both hash
  chains intact (13 users, 217 findings, 18 ledger entries, 40 audit entries).
- On Vercel the file lives in `/tmp/decisionlayer` and each cold instance
  re-seeds itself (`api/index.js`). **That is not durable storage** — see §10
  of `docs/SECURITY.md` and the region panel in Admin → Security.

## 6. Auth & session model

- Login: email + password (bcryptjs) → session row (`token_hash` =
  SHA-256 of the cookie token; cookie `dl_session`, HttpOnly, SameSite=Lax).
- MFA: TOTP (`otplib`) + backup codes; `/api/auth/mfa/*`; login returns
  `mfaRequired` → confirm step.
- Password reset: single-use hashed tokens (`password_reset_tokens`),
  expiry-enforced.
- Rate limits: `express-rate-limit` on auth endpoints + `login_attempts`
  lockout/slow-down; failures audited.
- **`/api/auth/me`** returns user, company, capabilities
  (`access.capabilities[id]={granted,label,enforcedBy}`), and
  `viewingAs {name, role, originalName}` when switched.
- **Switch-user** (`POST /api/cases/switch-user`): Admin + sample-mode only;
  rewrites the session’s user with `switched_from` recorded; `switch-back`
  restores and revokes nothing else. Audited both ways.

## 7. Authorization model

Two layers, both server-side:

1. **Global RBAC** (`rbac.js`): capability catalogue (~28) per global role;
   `requireRole(...)` guards routers; `/api/admin/roles` exposes the matrix;
   `/me` mirrors it for the UI (D-group tests assert they match).
2. **Per-case matrix** (`rbac.js` + `cases.js`):
   - `CASE_TABS` (9) × 4 case roles, defaults in `CASE_ACCESS_DEFAULT`,
     company overrides in `settings.case_matrix` (`mergedMatrix`).
   - Levels ∈ none, view, view_own, view_all, edit, edit_own, propose,
     approve, expected, sign, confirm_own, export, owner (`LEVEL_OPS` maps
     level → operations).
   - Route guard pattern in `routes/cases.js`:
     `loadTab(req,res,tab,neededOp)` → (a) case exists + member? else **404**
     (no existence leak); (b) level for tab ≥ needed op? else **403** with a
     plain-language error.
   - `deptFilter` strips other units’ rows for `view_own` levels.

**Separation of duties** (actionflow + cases routes): proposer ≠ approver;
received requires evidence; verifier ≠ confirmer; stage-back requires reason;
close requires sign-off note; all writes audited with reason.

## 8. API surface (summary)

Mounted in `server/index.js`:

| Prefix | Module | Highlights |
|---|---|---|
| `/api/auth` | auth | login, logout, me, mfa start/confirm/verify/disable, password forgot/reset/change, sessions list/revoke-others, switch-user/switch-back (mounted via cases for switch) |
| `/api/datasets` | datasets | list, upload, mapping GET/PUT, rows, clean, import, exclude |
| `/api/dashboards` | dashboards | executive, finance, operations, department, data-health |
| `/api/findings` | findings | list, detail, evidence, dismiss/undismiss |
| `/api/actions` | actions | CRUD + start/approve/reject/complete/cancel (two-person) |
| `/api/ledger` | ledger | totals + append (chain) |
| `/api/reports` | reports | report data, stakeholder CSV |
| `/api/admin` | admin | users CRUD, roles, capabilities, rules, metrics, fx, audit (+verify), backups, security settings, retention |
| `/api/chat` | chat | Ask: answer + citations |
| `/api/forecast` | forecast | base + scenarios (slip, growth, …) |
| `/api/alerts` | alerts | rule CRUD + evaluate |
| `/api/schedules` | schedules | digest schedules, run now, outbox list |
| `/api/screening` | screening | entity list, detail, scenarios, run |
| `/api/cases` | cases | **Phase 6**: list (tabs/search/sort/waiting), create (wizard), header, data, findings, analysis(+run), actions (propose/approve/reject/start/complete), ledger (expected/received/verified/sign), team (+members CRUD), stage, activity, report, export (CSV+watermark+audit), comments (+mentions, 409 keep-both), handoffs (+close), matrix GET/PUT, switchable/switch-user/switch-back, team-options |
| `/api/*` (misc) | misc | search (visibility-filtered), glossary, home summary, fx, samples, phase-status |

Conventions: JSON errors `{error: "plain sentence"}`; validation via small
`str()/num()/z()` helpers; mutations write `audit_log` (+ `case_events` for
case domain); exports are level-gated, watermarked, audited.

## 9. Cross-cutting flows

**Finding → action → ledger**

```
detect.js runDetection → findings rows (evidence = raw_rows refs)
actions: proposed ──approve──▶ in_progress ──complete──▶ completed
             │ (proposer ≠ approver)
ledger: appendEntry(decision ∈ expected | case_action_approved |
        received | received_verified | case_signed_off, …, caseId)
        → totals computed per case: found (open findings sum),
          approved (approved actions), received (received_verified only)
```

**Case lifecycle**

```
wizard POST /api/cases → Draft (+ creator membership + case_created event)
stage POST /:id/stage  → forward (confirm) | backward (reason required)
computeWaiting(user,case) → handoff → exec approval → dept task → stage step
list endpoint attaches waiting per viewer + attention top-3
```

**Comments & notifications**

```
POST /:id/comments → parse @mentions among case members only
  → case_comments row (mentions JSON) → outbox email per mentioned user
  → 409 {keptBoth, mine, theirs} on concurrent edit (same comment edited twice)
POST /:id/handoffs  → required note (min length) → case_handoffs open
  → outbox email to target → target waiting list + attention
```

**Screening (Phase 5)**

```
screen.js: pull filing rows per entity → metrics → risk score (0–100),
  DSO, leverage, provision coverage, YoY changes, source conflicts
  (AUDIT_CONFLICT / SOURCE_VALUE_CONFLICT) → ranking; missing components
  → honest null (UI shows “—”), never a fabricated number.
```

## 9b. Background jobs, mail and backups

```
cron / systemd timer ──POST /api/jobs/<name>/run──▶ jobs.runJob()
                                                     │ claim() ─▶ job_runs (running)
                                                     │ run  ───▶ scheduler | retention | backup | mail-retry | housekeeping
                                                     └ finish ─▶ job_runs (ok/skipped/failed + duration + detail)
Admin → Operations ──same endpoint, session auth──▶ (identical path; trigger recorded as 'manual')
```

- **Authentication:** `Authorization: Bearer <CRON_SECRET>` (constant-time) or
  a signed-in Admin. Nothing else reaches a job.
- **Idempotence:** the claim is a database row, so a second scheduler gets
  `already running` rather than doing the work twice; claims older than 30
  minutes are closed as abandoned by `housekeeping`.
- **Mail:** `server/mailer.js` records every attempt in `email_outbox` and
  reports `logged`/`sent`/`failed` honestly; `mail-retry` re-attempts failures.
- **Backups:** `VACUUM INTO` → AES-256-GCM (`DLBAK1` container) → SHA-256
  manifest → `backup_log`. Verification and restore are separate, explicit
  commands (`scripts/restore-backup.js`).
- **Retention:** `server/retention.js` purges operational records only; business
  data is removed by explicit action or erasure, never by a timer.

Deployment shapes (single node vs serverless vs Postgres) are in
[DEPLOYMENT.md](DEPLOYMENT.md); the enterprise picture is in
[ENTERPRISE.md](ENTERPRISE.md).

## 10. Deployment (Vercel)

- `vercel.json`: `/api/*` → function; static from `public/`.
- Project settings: build `npm run build`, install `npm install`, output
  `public/`, Node 22.x, env `NODE_OPTIONS=--experimental-sqlite`.
- Lambda includes `{server,public}/**` (server code + assets ship together;
  `data/` does **not** — see “ephemeral filesystem” note below).
- Branch `arena/70080740-business-intelligence` → automatic **preview**
  deployment per push; **production** = explicit deployment with
  `target: production` from a READY build (promote flow used in this project:
  `create_deployment` → READY + PROMOTED, alias
  `decision-layer-green.vercel.app`).
- **Ephemeral filesystem**: on Vercel the SQLite file lives in the function
  instance’s `/tmp` (recreated per cold start unless persisted elsewhere);
  the live demo therefore reseeds/resets across deploys — local `data/` is
  the durable copy in this repo’s workflow (standing rule: reseed before
  preview/deploy). Treat the hosted demo as sample-mode only.

## 11. Configuration

| Where | What |
|---|---|
| `.env` / `/etc/decision-layer.env` | every knob, documented in `.env.example` and validated by `server/config.js` (secrets, storage, sessions, mail, jobs, observability, security policy) |
| `settings` table (per company) | `case_matrix`, `sample_mode`, security/retention values |
| `data/` | DB + `samples/` CSVs (git-ignored) |
| `backups/` | manual + test backups (git-ignored) |
| Vercel project env | `NODE_OPTIONS=--experimental-sqlite`, `APP_ENCRYPTION_KEY`; the demo runs without the production set and reports `prodReady: false` |

No secrets ship to the client; the browser only ever sees plain JSON.
