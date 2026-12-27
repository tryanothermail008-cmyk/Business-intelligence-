# TODO — from "tests pass" to "a company can run on it"

Owner: engineering. Tracker for the production-readiness programme.
Started from the assessment in [`docs/PRODUCTION-READINESS.md`](docs/PRODUCTION-READINESS.md).
Rule for every line: **no item is ticked without an executed check that proves it.**

Status key: `[ ]` not started · `[~]` in progress · `[x]` done & proved · `[!]` blocked on something outside this repo · `[-]` accepted risk (documented, not fixed)

**How to check this file rather than trust it:**

```bash
npm run test:prod       # 110 checks: every [x] in Phases 0-6
npm run test:a11y       # 16 checks: Phase 8.2
npm run load-test       # Phase 8.1 numbers
npm run build           # syntax gate
```

What one phase actually changed for a customer is written up in
[`docs/PRODUCT.md` §21](docs/PRODUCT.md); what it changed for an operator, in
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md); what a buyer may ask, in
[`docs/ENTERPRISE.md`](docs/ENTERPRISE.md).

---

## Phase 0 — Critical security fix found while reading (do first)

| # | Item | Status | Proof |
|---|---|---|---|
| 0.1 | **Password-reset token was returned in the API response** (`simulatedEmail.token`) — anyone who knew an email address could take over the account. Remove it; deliver through a real transport only. | [x] | `scripts/prod-tests.js` group R: response contains no token, outbox contains it, old token invalidated |
| 0.2 | Reset tokens: single-use, hash-only storage, expiry, all sessions revoked on use, previous tokens invalidated on re-issue | [x] | group R |
| 0.3 | No account enumeration on forgot-password (same reply and timing shape for unknown users) | [x] | group R |
| 0.4 | Admin-initiated reset for the "no email configured" case (temporary password, forced change at next sign-in, audited) | [x] | group R |

## Phase 1 — Configuration that fails closed

| # | Item | Status | Proof |
|---|---|---|---|
| 1.1 | `server/config.js`: one validated config surface; in `NODE_ENV=production` the process **refuses to boot** on a weak/absent `APP_ENCRYPTION_KEY`, default seed password, `COOKIE_SECURE` off, ephemeral `DATA_DIR`, missing `CRON_SECRET`, or `MAIL_TRANSPORT=outbox` (which would silently drop password resets) | [x] | group C: each violation returns exit-worthy error text |
| 1.2 | Ephemeral storage is a **hard error** in production unless `ALLOW_EPHEMERAL_STORAGE=true` (explicit, audible) | [x] | group C |
| 1.3 | Effective config exposed read-only to admins (`GET /api/admin/ops/config`), secrets redacted | [x] | group C |

## Phase 2 — Background work that actually runs in production

| # | Item | Status | Proof |
|---|---|---|---|
| 2.1 | `job_runs` table + `server/jobs.js`: named, idempotent, **claimed** jobs (no overlapping runs), each run recorded with status, duration, detail | [x] | group J |
| 2.2 | `POST/GET /api/jobs/:name/run` authenticated by `CRON_SECRET` bearer **or** admin session; refuses without either | [x] | group J (401/403 cases) |
| 2.3 | Host wiring for the jobs: `ops/crontab.example` (systemd/cron) and `ops/vercel-crons.example.json` | [~] | Both files shipped and the endpoints proved (`group J`). **Deliberately not in `vercel.json`**: this project is on the Hobby plan (crons run at most daily) and the demo database lives in `/tmp`, so a nightly job there would be theatre. On a real host use the crontab example. |
| 2.4 | Jobs registered: `scheduler` (digests/alerts), `retention`, `backup`, `mail-retry`, `housekeeping` | [x] | group J |
| 2.5 | Failures are recorded, never swallowed: a job that throws leaves `status='failed'` with the message | [x] | group J |

## Phase 3 — Email that delivers

| # | Item | Status | Proof |
|---|---|---|---|
| 3.1 | `server/mailer.js` transport abstraction: `outbox` (dev), `smtp` (nodemailer, OSS), `http` (any JSON API: Postmark/SES-via-gateway/Resend) | [x] | group M: each transport selected, `http` proved against a local sink server |
| 3.2 | Every message recorded in `email_outbox` with status `queued/sent/failed`, attempts, error — **never** claiming "sent" unless a transport accepted it | [x] | group M |
| 3.3 | Outbox refuses to be the production transport (Phase 1.1) and says so on the Admin screen | [x] | group C/M |
| 3.4 | Retry job for failed sends (`mail-retry`), capped attempts | [x] | group M/J |
| 3.5 | Invitations, digests and password resets all go through the same transport | [x] | group M |

## Phase 4 — Backups you can restore, and retention that executes

| # | Item | Status | Proof |
|---|---|---|---|
| 4.1 | Backups encrypted at rest (AES-256-GCM, key derived from a dedicated `BACKUP_KEY` via HKDF; SHA-256 manifest) | [x] | group B: ciphertext ≠ plaintext, wrong key fails, tamper detected |
| 4.2 | Verified restore: decrypt → open → row counts → audit chain still verifies | [x] | group B: real restore into a scratch file |
| 4.3 | Nightly backup job (off by default until a durable `BACKUP_DIR` is configured) | [x] | group J/B |
| 4.4 | Retention **executes**: purge job with dry-run first, per-table counts, audited, with an immutable audit trail | [x] | group P |
| 4.5 | Erasure workflow for one person (GDPR-style): anonymise identity, remove sessions/drafts/notifications, keep the audit trail | [x] | group P |
| 4.6 | Retention screen tells the truth about what is and is not deleted | [x] | UI copy + group P |

## Phase 5 — Observability

| # | Item | Status | Proof |
|---|---|---|---|
| 5.1 | Request id on every request (`X-Request-Id` echoed), structured JSON access log | [x] | group O |
| 5.2 | `GET /api/health` (liveness) and `GET /api/ready` (DB, migrations, config, storage durability, mail transport) | [x] | group O |
| 5.3 | `GET /api/metrics` in Prometheus text format, token-protected; counters for requests, 5xx, logins, job runs | [x] | group O |
| 5.4 | Error sink: `ERROR_WEBHOOK_URL` receives unhandled errors with request id (no PII beyond ids) | [x] | group O against a local sink |
| 5.5 | Admin → Operations screen: job history, readiness, transport, last backup | [x] | jsdom check |

## Phase 6 — Identity hardening (enterprise expectation)

| # | Item | Status | Proof |
|---|---|---|---|
| 6.1 | MFA **enforced** by policy for chosen roles (`MFA_REQUIRED_ROLES`), not merely available | [x] | group S: a policy-required user cannot reach `/api/cases` before enrolling |
| 6.2 | Recovery codes: 10 single-use, hashed, shown once | [x] | group S |
| 6.3 | Session inventory for the person (device, IP, last seen) with per-session revoke | [x] | group S |
| 6.4 | Password policy: length, breach-list subset, reuse of last 2, no email/name | [x] | group S |
| 6.5 | Step-up authentication for destructive admin actions (export, purge, erasure) — re-enter password | [x] | group S |
| 6.6 | Audit export to SIEM: JSONL download + webhook forwarder | [x] | group S |
| 6.7 | SSO (OIDC/SAML) | [!] needs an identity provider to test against; plan in `docs/ENTERPRISE.md` |
| 6.8 | SCIM provisioning | [!] same as 6.7 |

## Phase 7 — Storage durability

| # | Item | Status | Proof |
|---|---|---|---|
| 7.1 | Storage adapter interface + `DATABASE_URL` contract, dialect-aware migrations | [~] | design only — see 7.4 |
| 7.2 | Fail-closed boot on ephemeral storage in production | [x] | group C |
| 7.3 | Documented, tested single-node deployment (persistent volume) | [x] | `docs/DEPLOYMENT.md` |
| 7.4 | Postgres: **blocked** — no server reachable from this environment, and SQLite→Postgres SQL translation cannot be claimed as tested without one. Plan and query inventory in `docs/ENTERPRISE.md`. | [!] | — |

## Phase 8 — Scale & accessibility evidence

| # | Item | Status | Proof |
|---|---|---|---|
| 8.1 | Load test (`scripts/load-test.js`): N concurrent sessions, p50/p95/p99, error rate, honest thresholds | [x] | numbers recorded in `docs/TESTING.md` |
| 8.2 | Accessibility audit with axe-core (OSS) over every screen in jsdom | [x] | `scripts/a11y-tests.js`, 0 serious/critical |
| 8.3 | Real-browser matrix (Chromium/Firefox/WebKit) | [!] browsers cannot be downloaded here; noted as untested |

---

## Open-source components this needs (and what each replaces)

| Need | Chosen OSS | Licence | Notes / alternative |
|---|---|---|---|
| Database (production) | **PostgreSQL** | PostgreSQL Licence | Replaces SQLite's single file + single writer. `pg` driver (MIT) or `postgres` (MIT). |
| DB access layer | current `node:sqlite` (MIT) / **`pg` + `node-pg-migrate`** | MIT | Migrations must be dialect-aware; runner to be written with 7.1 |
| SMTP | **Nodemailer** (MIT) — installed | MIT | Falls back to the `http` transport for Postmark/SES/Resend |
| Transactional email provider | any of **Postmark, Amazon SES, Resend, Mailgun** | commercial | Not OSS; the `http` transport keeps it swappable |
| Backups offsite | **rclone** or **restic** (BSD-2) / MinIO (AGPL) | BSD-2 / AGPL | App writes encrypted files; `rclone`/`restic` ships them |
| Error tracking | **GlitchTip** (MIT) or Sentry self-hosted (BSL) | MIT | App posts to a webhook; no SDK lock-in |
| Metrics | **Prometheus** + **Grafana** | Apache-2.0 / AGPL-3.0 | `/api/metrics` already emits the text format |
| Uptime checks | **Uptime Kuma** (MIT) | MIT | Polls `/api/ready` |
| Scheduler (if not platform cron) | **systemd timers** / **cron** / **BullMQ** | — / MIT | Jobs are already idempotent and secret-authenticated |
| Reverse proxy / TLS | **Caddy** (Apache-2.0) or **nginx** (BSD-2) | — | HSTS, HTTP/2, automatic certificates |
| Password hashing | **bcryptjs** (MIT) — in use | MIT | Cost 12; Argon2id (`argon2`, MIT) is the stronger upgrade |
| TOTP | **otplib** (MIT) — in use | MIT | RFC 6238, ±1 step |
| Field encryption | Node `crypto` (AES-256-GCM) | — | Already in use |
| CSV/XLSX parsing | **xlsx** (Apache-2.0) — in use | Apache-2.0 | SheetJS community build |
| Accessibility testing | **axe-core** (MPL-2.0) — installed | MPL-2.0 | Runs in jsdom in CI |
| Browser testing | **Playwright** (Apache-2.0) | Apache-2.0 | Blocked here (no browser download); run in CI |
| SSO | **openid-client** (MIT) / **SAML via `@node-saml/node-saml`** (MIT) | MIT | Needs an IdP to prove |
| SIEM forwarding | plain HTTPS webhook (no dependency) | — | Splunk/Elastic/Wazuh all accept JSON |

**Principle:** every dependency above is replaceable by an environment variable. Nothing in the app hard-codes a vendor.


---

## What this pass did not change (and why)

| Thing | Why it is still open |
|---|---|
| **Postgres** | No Postgres server is reachable from this environment. A dialect layer written without one would be unprovable, and this file does not tick unproved work. Plan: `docs/ENTERPRISE.md` §3. |
| **SSO / SCIM** | Needs an identity provider to test against. A login flow that has never been exercised against an IdP is a liability, not a feature. |
| **Multi-region / residency choice** | One deployment, one region, stated as such in the product. |
| **Independent pen test** | External service; scope prepared in `docs/SECURITY.md` §8. |
| **Real-browser matrix** | Playwright cannot download browsers here. `test:a11y` covers what jsdom can judge; contrast and layout remain unverified. |
| **Connector pulls as scheduled jobs** | Connector sync is still person-triggered; the job runner now exists, so this is a small next step rather than a gap in the foundation. |
| **Per-company encryption keys / KMS** | One deployment key today; envelope encryption is a design change, not a toggle. |
