# TODO — from "tests pass" to "a company can run on it"

Owner: engineering. Tracker for the production-readiness programme.
Started from the assessment in [`docs/PRODUCTION-READINESS.md`](docs/PRODUCTION-READINESS.md).
Rule for every line: **no item is ticked without an executed check that proves it.**

Status key: `[ ]` not started · `[~]` in progress · `[x]` done & proved · `[!]` blocked on something outside this repo · `[-]` accepted risk (documented, not fixed)

**How to check this file rather than trust it:**

```bash
npm run test:prod       # 110 checks: every [x] in Phases 0-6
npm run test:integration # 68 checks: every [x] in Phase 9 (SSO, S3, webhooks, SIEM, pulls)
npm run test:providers   # 52 checks: every [x] in Phase 10 (vendor APIs, tokens, folder, push)
npm run test:attack      # 96 checks: every [x] in Phase 11 (the red-team pass)
npm run test:a11y       # 17 checks: Phase 8.2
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
| 8.3 | Real-browser matrix (Chromium/Firefox/WebKit) | [~] | **Chromium is done** (11.17: `npm run test:responsive`, 942 checks at six widths). Firefox and WebKit still need `playwright install`, which downloads from a CDN this sandbox cannot reach; the suite is engine-agnostic, so switching is a launcher change |

## Phase 9 — Connecting to the systems a company already runs

Detail: [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md). Proof: `npm run test:integration` (68 checks).
Every peer in that suite is a real HTTP server in the test process - an S3-shaped bucket that
validates our signature, an OIDC provider with a real RSA key, a receiver that recomputes our HMAC,
and a collector that parses our NDJSON.

| # | Item | Status | Proof |
|---|---|---|---|
| 9.1 | **OIDC single sign-on**: authorization-code + PKCE, server-side state/nonce, ID token verified against the issuer's JWKS (`iss`, `aud`, `exp`, `nbf`, `nonce`, `email_verified`), tenant by Admin-configured domain, first-sign-in provisioning, normal session table | [x] | `I.` group: 16 checks incl. replayed state, forged signature, wrong tenant, refused address |
| 9.2 | SSO config screen + `PUT /api/integrations/sso` behind step-up; discovery check button; client secret never returned | [x] | `I.` group (secret absent from every response) |
| 9.3 | **Offsite backups to any S3-compatible store**: SigV4 signing written against AWS's published example, encrypted file + manifest uploaded, probe, job `offsite-upload` | [x] | `S.` group: 11 checks; the bucket validates header **and** body hash |
| 9.4 | **Outbound webhooks**: HMAC-SHA256 (`t=…,v1=…`), delivery rows, retry with backoff, abandon after 5, signed test event, metadata/loopback refusal, no redirect following | [x] | `W.` group: 13 checks (signature verified by the receiver itself) |
| 9.5 | Webhook events emitted from the real flows: case created, stage changed, action approved/completed | [x] | `W.` group: a real `POST /api/cases` reaches the receiver |
| 9.6 | **Audit forwarding to a SIEM**: NDJSON with the hash chain, signed, cursor that only moves on success, job `audit-forward` | [x] | `A.` group: 7 checks incl. signature and resume |
| 9.7 | **Scheduled pulls**: `connectors` job, per-connector cadence (5 min … 7 days), rows land as a dataset for review, `triggered_by='job'` recorded | [x] | `C.` group: 8 checks |
| 9.8 | One Admin screen for all of it (`#/admin/connections`) + `GET /api/integrations`, admin/analyst only; every write behind step-up | [x] | `O.` group: 3 checks (401 for anonymous, 403 for an executive) |
| 9.9 | Cron wiring for the four new jobs in `ops/crontab.example` and `ops/vercel-crons.example.json` | [x] | files shipped; jobs proved individually in 9.3–9.7 |
| 9.10 | Native vendor APIs (Xero, QuickBooks, Google Sheets, Salesforce) | [x] | **Superseded by Phase 10** — real vendor endpoints, one read-only call each, proved in `npm run test:providers`. SAP/NetSuite remain [!] (Phase 10.14). |
| 9.11 | SAML 2.0 | [!] | OIDC covers Entra, Okta, Google, Auth0, Keycloak, OneLogin, JumpCloud, Zitadel. SAML's XML canonicalisation is the CVE-family risk; not attempted without an IdP to test against. |
| 9.12 | SCIM provisioning / de-provisioning | [!] | Accounts are created on first sign-in and disabled by an Admin. Directory-driven offboarding stays open. |
| 9.13 | Webhook events for `finding.created`, `dataset.imported`, `report.exported` | [~] | In the catalogue and accepted by the API; not yet emitted by those flows. |

---
---

## Phase 10 — Reading a source directly (provider adapters)

Detail: [`docs/INTEGRATIONS.md` §2b](docs/INTEGRATIONS.md). Proof: `npm run test:providers` (52 checks,
ports 4336 + 4397). The peer in that suite is a real HTTP server that checks the Basic client
credential on its token endpoint, rotates the refresh token, refuses a revoked one, answers with a
token that is already dead, and shapes its bodies like Xero, Intuit, Google and Salesforce document.
**No live vendor tenant was touched** — see 10.15.

| # | Item | Status | Proof |
|---|---|---|---|
| 10.1 | A connector has a `provider`, plus `config_json` (non-secret), `oauth_enc` (encrypted secrets), `oauth_expires_at`, `last_token_refresh_at` | [x] | `P.`/`S.` groups: stored blob is not plaintext; no secret in any API response |
| 10.2 | **Xero**: `GET /api.xro/2.0/Invoices` with a Bearer token and `xero-tenant-id`, refreshed from a pasted refresh token | [x] | `P.` group: 2 invoices land as named columns |
| 10.3 | **QuickBooks Online**: `GET /v3/company/{realm}/query?query=select * from Invoice` | [x] | `P.` group: entity rows land; nested `CustomerRef.name` flattened |
| 10.4 | **Google Sheets**: `GET /v4/spreadsheets/{id}/values/{range}`, API key or OAuth | [x] | `P.` group: first sheet row becomes the header |
| 10.5 | **Salesforce**: `GET /services/data/v60.0/query?q=<SOQL>` and follow `nextRecordsUrl` | [x] | `P.` group: both pages fetched, 2 records |
| 10.6 | **Any REST/JSON API**: dotted `records_path`, optional page parameter, bearer and/or API-key header | [x] | `P.` group: 3 rows across 2 pages, stops when a page is empty |
| 10.7 | **Folder drop**: newest matching file under `CONNECTOR_FOLDER_ROOT`, `..` refused, an unchanged file not imported twice | [x] | `F.` group: 6 checks incl. path traversal and a newer file |
| 10.8 | Credential lifecycle: refresh when <60 s to expiry, rotated refresh token written back, `expires_in: 0` treated as dead, **Test credential** (refresh only, imports nothing), **Replace credential** (merge, cache cleared) | [x] | `T.` group: one refresh then reuse; already-expired refreshes again; a revoked token fails the run and is recorded |
| 10.9 | Fences: base URLs pinned per vendor, https only (http only for loopback **and** `ALLOW_PROVIDER_BASE_OVERRIDE=true`), no redirects, 5 MB / 20 s / 20 pages / 200 000 rows, non-JSON refused, wrong records path says so | [x] | `R.` group: 5 checks incl. the override gate proved with the flag off |
| 10.10 | Inbound push accepts CSV, **Excel** and **JSON**, sniffed by content, not by extension | [x] | `J.` group: all three land as datasets; a JSON push with no records is refused |
| 10.11 | Admin screen: source picker built from the provider catalogue, per-provider fields, credential state per row, replace/test buttons | [x] | `npm run test:a11y` 17/17 (0 serious, includes this screen); `scripts/ui-smoke.js` no runtime errors |
| 10.12 | **Three-legged OAuth consent** (browser redirect to the vendor) | [!] | Needs a registered vendor app and a human to consent. An Admin pastes a refresh token instead — the honest gap that stops self-serve Xero. |
| 10.13 | Write-back / two-way sync | [ ] | Deliberately not built: this app never writes to a customer's ledger. |
| 10.14 | SAP, NetSuite, Oracle Fusion, Dynamics, Stripe adapters | [!] | Reachable through `rest` (if they expose JSON) or a file push. A native adapter is one function each, but it cannot be proved without a tenant. |
| 10.15 | Rehearsal against a **live** vendor sandbox | [!] | No vendor account in this environment. The peers are shaped from documented responses; first contact with a real tenant is a set-up task, and "Test credential" is the button to press. |

What Phase 10 changes for a buyer: "we read your billing system's API" is now true for Xero,
QuickBooks, Google Sheets and Salesforce, one read-only endpoint each — and every limit above is
written down rather than implied.

---

## Phase 11 — Red team: attack it, then fix what breaks

Detail: [`docs/SECURITY.md` §12](docs/SECURITY.md). Proof: `npm run test:attack` (96 checks).
Every check sends a real request (or reads the real source) and asserts the answer; a tick here
means an attack was tried and did not work.

| # | Item | Status | Proof |
|---|---|---|---|
| 11.1 | Session forgery, replay after sign-out, fixation, step-up bypass, self-promotion | [x] | `A.` group: 13 checks |
| 11.2 | Cross-tenant reads by id (case, dataset, rows, export, users, connector run) and role walls | [x] | `B.` group: 13 checks |
| 11.3 | SQLi, NoSQL-shaped bodies, `__proto__`, stored XSS, path traversal, upload abuse | [x] | `C.` group: 13 checks |
| 11.4 | **Malformed JSON answered 500** - parser errors fell through to the generic handler | [x] | fixed in `server/index.js`; `D.` group |
| 11.5 | **Oversized body answered 500** instead of 413 | [x] | same middleware; `D.` group |
| 11.6 | **No `Cache-Control`** on API data (an intermediary could keep a tenant's data) | [x] | `no-store, private` on every `/api` response |
| 11.7 | **A connector could read loopback / RFC1918**, including this server's own admin API | [x] | refused unless `ALLOW_PRIVATE_CONNECTOR_TARGETS=true`; `G.` group |
| 11.8 | **The last Admin could demote or disable themselves**, leaving nobody to administer the company | [x] | refused with an explanation; `H.` group |
| 11.9 | **Analysts could read `/api/integrations`** (SSO issuer, bucket, webhook targets) | [x] | Admin-only; `B.` group |
| 11.10 | **`nodemailer` 6.x: 22 advisories** (SMTP command injection, parser DoS, TLS validation) | [x] | upgraded to 11.4.1; `npm audit` check passes |
| 11.11 | **`xlsx` 0.18.5: prototype-pollution advisory with no npm fix** | [!] | contained: `guardPrototype()` snapshots and restores `Object.prototype` around every parse and refuses the upload; authenticated uploads only; 25 MB / 200 000-row caps. The cure is SheetJS 0.20.2 (outside npm) or `exceljs` - see 11.15 |
| 11.12 | Resend as a first-class mail transport, server-side only | [x] | `J.` group: Bearer key, documented body shape, key absent from every response, the bundle, the outbox row and the repo; a production boot refuses `resend` with no key |
| 11.13 | Independent penetration test | [!] | External service. Scope prepared in `docs/SECURITY.md` §8; this pass is our own red team, not a third-party attestation |
| 11.14 | Browser-engine checks (CSP actually enforced, clickjacking in a real frame) | [~] | **CSP execution is now proved**: the Chromium run found that `script-src-attr 'none'` had silently killed 11 buttons and the theme bootstrap (11.18), which means the browser really was enforcing it. Still open: clickjacking inside a real frame, and Firefox/WebKit (8.3) |
| 11.15 | Replace `xlsx` with `exceljs` (MIT) and drop legacy `.xls` | [ ] | The real cure for 11.11. Not done in this pass because exports write `.xlsx` in three places and the change cannot be regression-proved in the time available |
| 11.16 | Every tab, every button, the phone layout (`npm run test:ui-tabs`) | [x] | 200 checks: 28 screens / 29 routes walked, **119 buttons clicked, 0 inert**, 4 tabbed screens, sidebar + phone bar + More sheet + search + sign-out, 3 further roles, then the responsive rules. Fixed on the way through: 17 tables were outside a scroll wrapper, 7 label/value tables now stack at 560 px, images had no `max-width`, three pieces of text were 10-10.5 px, dashboard Export used `window.open` (dead with a pop-up blocker; now an authenticated fetch + download), the dataset mapping save read ids instead of the `data-field` it emits, and the `data-tip` handler was dead code |
| 11.17 | **Pixel layout**: every screen measured in a real browser, six viewport widths | [x] | `npm run test:responsive` — headless Chromium from npm, 942 checks, 31 screens × 320/360/414/768/1024/1440. Found and fixed: the top bar was 532 px wide on a 360 px phone; grid children with `min-width:auto` pushed Reports to 618 px; 36-38 px selects on touch; 9-10 px chart labels; unwrapped API URLs. Report: `docs/RESPONSIVE.md`, screenshots: `docs/screens/` |
| 11.18 | **The CSP silently disabled every inline handler**: 11 dialog buttons ("Cancel" / "Close" / "Got it" / "Back"), the clickable dataset rows, and the saved-theme `<script>` | [x] | Found by the browser run - jsdom does not enforce CSP, which is why the 191-check UI smoke test never noticed. Replaced with delegated `data-close-modal` / `data-href` / `data-reload` handlers; the theme bootstrap moved to `/boot.js`; a static guard now fails the suite if an inline handler or inline script comes back |
| 11.19 | **iOS Safari, Android Chrome, a real finger**: engine differences, `-webkit-fill-available`, 100 %/200 % zoom, OS font scaling, Retina at `deviceScaleFactor` 2-3 | [!] | Chromium at fixed widths with emulated touch is the closest this sandbox gets. Same class of gap as 11.14 |

---

## Open-source components this needs (and what each replaces)

| Need | Chosen OSS | Licence | Notes / alternative |
|---|---|---|---|
| Database (production) | **PostgreSQL** | PostgreSQL Licence | Replaces SQLite's single file + single writer. `pg` driver (MIT) or `postgres` (MIT). |
| DB access layer | current `node:sqlite` (MIT) / **`pg` + `node-pg-migrate`** | MIT | Migrations must be dialect-aware; runner to be written with 7.1 |
| SMTP | **Nodemailer** (MIT) — installed | MIT | Falls back to the `http` transport for Postmark/SES/Resend |
| Transactional email provider | any of **Postmark, Amazon SES, Resend, Mailgun** | commercial | Not OSS; the `http` transport keeps it swappable |
| Backups offsite | **built in**: SigV4 over `fetch`, no SDK. Servers: **MinIO** (AGPL-3.0), **SeaweedFS** (Apache-2.0), or any S3-compatible | AGPL-3.0 / Apache-2.0 | `rclone` (MIT) / `restic` (BSD-2) remain valid for a directory-sync approach |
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
| SSO (OIDC) | **built in** on Node `crypto` + `fetch` (`server/oidc.js`); **Keycloak** (Apache-2.0) or **Authentik** (MIT) as the self-hosted IdP | — / Apache-2.0 / MIT | `openid-client` (MIT) is the drop-in alternative if you prefer a library. SAML (`@node-saml/node-saml`, MIT) is **not** implemented |
| Webhooks / SIEM | plain HTTPS + HMAC (no dependency); receivers: **Splunk**, **Elastic**, **Wazuh** (GPL-2.0), **Vector** (MPL-2.0) | — | Nothing vendor-specific is embedded |
| SIEM forwarding | plain HTTPS webhook (no dependency) | — | Splunk/Elastic/Wazuh all accept JSON |

**Principle:** every dependency above is replaceable by an environment variable. Nothing in the app hard-codes a vendor.


---

## What this pass did not change (and why)

| Thing | Why it is still open |
|---|---|
| **Postgres** | No Postgres server is reachable from this environment. A dialect layer written without one would be unprovable, and this file does not tick unproved work. Plan: `docs/ENTERPRISE.md` §3. |
| **SAML and SCIM** | OIDC single sign-on is built and proved against a real provider (Phase 9). SAML (no IdP here to test the XML path) and SCIM (directory-driven provisioning) remain open. |
| **Multi-region / residency choice** | One deployment, one region, stated as such in the product. |
| **Independent pen test** | External service; scope prepared in `docs/SECURITY.md` §8. |
| **Real-browser matrix** | Playwright cannot download browsers here. `test:a11y` covers what jsdom can judge; contrast and layout remain unverified. |
| **Native vendor APIs** | Largely closed in Phase 10: Xero, QuickBooks, Google Sheets, Salesforce and any REST/JSON API are read directly, one documented endpoint each, proved against shaped peers. Still open: three-legged OAuth consent, write-back, SAP/NetSuite, and a rehearsal against a live tenant. |
| **Per-company encryption keys / KMS** | One deployment key today; envelope encryption is a design change, not a toggle. |
