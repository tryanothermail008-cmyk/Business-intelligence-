# Decision Layer — Security

What protects the data, how access is proven, and what to do when something
goes wrong. The written incident runbook lives in
[../INCIDENT-PLAN.md](../INCIDENT-PLAN.md).

---

## 1. Model in one paragraph

Sample-mode, multi-company SaaS-style app: every request carries a hashed
session cookie; the server resolves the user’s **company** and **roles**,
applies **global capability checks** and — for case routes — the
**per-case access matrix**, then answers with data scoped to that company
(and unit, for own-unit views). All mutations are appended to a
**hash-chained audit log**; money decisions are additionally appended to a
**hash-chained Decision Ledger**. The browser hides what the server already
refuses; nothing is trusted from the client.

## 2. Authentication

| Control | Implementation |
|---|---|
| Passwords | bcryptjs hashing; strength checks at set/reset; demo password is deliberately weak-labelled for sample mode |
| Sessions | Random token in `dl_session` cookie (HttpOnly, SameSite=Lax); DB stores **SHA-256 hash only** (`sessions.token_hash`) |
| Session lifetime | Expiry column + periodic sweep; Profile → Sessions lists devices/sign-ins; “sign out everywhere” revokes all; “sign out other devices” keeps current |
| Extra sign-in check (MFA) | TOTP via `otplib` + **backup codes**; required by policy for Admin/Executive/Analyst before real data; flows: `/api/auth/mfa/start|confirm|verify|disable` |
| Password reset | Single-use hashed tokens (`password_reset_tokens`), expiry, consumed on use; reset links are short-lived |
| Brute force | `express-rate-limit` on auth routes + `login_attempts` table → lock/slow-down + audited failures |
| Invite model | Real sign-up = admin-issued invite link: 32-byte CSPRNG token, **SHA-256 stored** (never the raw token), **7-day expiry**, **single-use** (consumed in the same transaction as user creation), revocable, audited; raw link shown once — no SMTP, the admin delivers it |
| Leaked-password check | Embedded common-password list (`server/pwned.js`) applied at **every** password-set path through `checkPasswordPolicy` (change / reset / admin-create / invite-accept). No network call: the candidate password never leaves the box |

## 3. Authorization

### Global RBAC
- Four roles: Admin, Analyst, Executive, Department (per company).
- Capability catalogue (~28) in `server/rbac.js`; routers use
  `requireRole(...)`; `/api/admin/roles` serves the matrix; `/me` returns
  `access.capabilities` with `{granted, label, enforcedBy}` so the UI and the
  server share one source (scenario D-group asserts they match).
- Business-unit scoping: department users only receive their unit’s rows
  (`business_unit`), in dashboards, findings, exports, search.

### Per-case matrix (Phase 6)
- 9 tabs × 4 case roles, default table in `CASE_ACCESS_DEFAULT`, company
  overrides in `settings.case_matrix`, merged by `mergedMatrix()`.
- Levels: none, view, view_own, view_all, edit, edit_own, propose, approve,
  expected, sign, confirm_own, export, owner → mapped to operations in
  `LEVEL_OPS`.
- Guard: `loadTab()` → membership check (**404**, no existence leak) →
  level check (**403**, plain-language reason). Applied to *every* case
  sub-route: data, findings, analysis, actions, ledger, team, activity,
  report, export, comments, handoffs, stage.
- Editable only by Admin via `PUT /api/cases/matrix` (non-admin → 403);
  UI at Settings → Who can see and do what.

### Separation of duties (money paths)
- Proposer **cannot** approve/reject their own action (403).
- Executive cannot approve when the action is their own proposal.
- Money **received** requires: Department confirmation **with proof text**
  (empty evidence → 400) **and** a second check by a *different* person
  (self-verify → 403).
- Stage **backward** requires a reason (400 without); **close** requires a
  sign-off note; Admin **cannot** approve money actions unless also on the
  case team as Executive.
- Every override lands in `case_events` + `audit_log` with who/when/why.

### Exports
- Report/CSV export is level-gated (Department: none → 403; non-member → 404),
  **watermarked** (“Exported by X at T — sample data”), and **audited**
  (`case.export` / report export entries).

## 4. Company isolation (the core guarantee)

- Single tenant boundary = `companies.id`. Every table carries `company_id`
  directly or through a company-scoped parent; every repository query takes
  `req.user.companyId` as a parameter.
- Proven by: second demo company (`admin@zenith-demo.com` sees zero Aurora
  rows), scenario group D (persona access), group E (case IDOR 404s),
  verify-security battery (cross-tenant probes).
- Search (`/api/search`) filters by role **and** company **and** case
  membership — a non-member never sees a case title in results.

## 5. Input/output defence

- Helmet (CSP, frameguard, nosniff, etc.) + same-origin checks on mutating
  routes; JSON body limits.
- Validation helpers (`str/num/z`) on every write; length caps; enum checks
  (stage, decision, handoff kind, case role…).
- SQL: prepared statements everywhere (no string-concatenated user input).
- XSS: output escaped through `esc()` in templates; uploaded/asked text is
  rendered as data, never as HTML/JS.
- Uploads: extension + MIME + size checks; spreadsheet **formulas written as
  text** (no execution); row counts bounded; duplicates flagged by quality
  checks.
- Rate limits on auth and expensive endpoints; login lockout (above).
- Errors to users are plain sentences; details only in server logs.

## 6. Tamper evidence

| Store | Mechanism | Verification |
|---|---|---|
| `audit_log` | `prev_hash → hash` chain over canonical fields | `POST /api/admin/audit/verify`; UI button → **CHAIN INTACT**; scenario/ui-smoke assert |
| `ledger` | same pattern; canonical field list frozen across phases | chain verified in restore-test after backup restore |
| Backups | `backup_log` rows; files in `backups/` | `scripts/restore-test.js` restores a copy and re-verifies **both** chains |

Nothing ever deletes/updates audit or ledger rows in application code
(dismissals are state changes *on findings*, themselves audited).

## 7. Data handling

- **Sample mode first**: demo company flagged `is_sample`; SAMPLE cases
  labelled; outbox email says “logged, not sent”; no real customer data is
  loaded (standing rule).
- **Secrets** server-side only (env / server files); client bundle contains
  no keys.
- **Transit**: HTTPS via Vercel; local dev is http on localhost only.
- **At rest**: SQLite file on disk (host: platform volume /tmp on serverless);
  backups are plain copies in `backups/` — **encryption at rest for backups:
  not implemented** (roadmap).
- **Retention**: admin security page holds retention notes/settings; actual
  scheduled purge: not implemented (roadmap). Delete-on-request is a manual
  operator procedure today.
- **No training**: no model training anywhere in the codebase; Ask computes
  from stored rows deterministically.

## 8. Verification (what proves the above)

| Suite | Scope | Score |
|---|---|---|
| `scripts/verify-security.js` | Login lockout, MFA, reset single-use, role enforcement, cross-company probes, export gating, audit chain, upload defences, rate limits, headers, **session lifecycle (idle/absolute, sliding cookie)** | **75/75** |
| `scripts/scenario-tests.js` D-group | Persona capabilities ↔ `/me` ↔ matrix consistency; role page/API denials | part of **100/100** |
| `scripts/scenario-tests.js` E-group | Case IDOR (404), tab levels (403), SoD, switcher, matrix PUT, handoff notes, export gates | part of **100/100** |
| `scripts/ui-smoke.js` | Role banner, hidden tabs, access-table editor, chain-verify button | part of **126/126** |
| `scripts/restore-test.js` | Backup → restore → chains intact | **PASSED** |

Run instructions: [TESTING.md](TESTING.md).

**Not yet done (spec requirement before real data):** an *independent*
third-party security test. The internal battery is necessary but not
sufficient — real customer data must not be loaded until that happens.

## 9. Incident response

Follow [../INCIDENT-PLAN.md](../INCIDENT-PLAN.md):

1. **Contain** — sign out everywhere / suspend the user (instant, server-side).
2. **Record** — export the audit log immediately (it is append-only).
3. **Assess** — which company/data could have been seen.
4. **Fix** — rotate credentials, close the hole, re-run
   `node scripts/verify-security.js`.
5. **Recover** — restore backup if needed (`scripts/restore-test.js` proves
   the restore path first).
6. **Tell** — plain-language notice: what happened, what data, what we did.
7. **Review within 7 days** — write the outcome back into the plan.

Severity guide, contact order and standing rules (sample mode stays frozen
during incidents; exports off unless evidential; never delete audit rows)
are in the plan file.

## 10. Connectors, language and hosting (Step 9)

**Connector tokens.** A push connector's URL carries a `dlc_` token
(24 random bytes, hex). Only `sha256(token)` is stored plus the last 6
characters as a hint; the token is displayed exactly once, at creation or
rotation. Pausing a connector makes its token fail immediately (401) and
rotation invalidates the old one. An unknown token is refused with 401 and is
**not** audited — there is no company to attribute it to, and a stranger's
request must never write a row into a tenant's audit chain.

**Connector credentials.** A pull connector's `Authorization` header is
encrypted with `encryptField` (app key derived from `APP_ENCRYPTION_KEY`), is
never selected by `listFor()` and never appears in an API response — the UI is
only told `hasCredential: true`. It is decrypted only inside `runPull`, and a
key change produces a readable failure ("the stored credential could not be
read") instead of a silent 401 from the remote side.

**What a connector may reach.** http/https only; `169.254.169.254` and
`metadata.google.internal` are refused at creation. **Redirects are followed by
hand** (max 3 hops), and every hop is re-checked against the same rule — a
source cannot pass validation and then 302 us into the metadata service.
Responses are capped at 5 MB (both `Content-Length` and the actual body) and
8 seconds. A sync can only create an `uploaded` dataset — never an import,
never a decision, never an approval.

**Push limits.** An inbound push is capped at **60 per token and 300 per source
address per 10 minutes** (sliding window, in process). Over the limit the
response is `429` with `Retry-After`, nothing is stored, and the rejection is
audited as `connector.push_rejected` with `reason: rate_limited`. A body larger
than 5 MB gets `413` with a plain sentence and is audited `reason: too_large` —
previously that surfaced as a generic 500. The counter is per process, so on a
multi-instance deployment each instance keeps its own count; that is stated
here rather than implied to be exact.

**Who can do what.** Create/rotate/pause/delete: Admin only. List and Sync:
Admin and Analyst (the same wall as Data & uploads). Executive and Department
users get 403 on the whole area, and company scoping is enforced in every
query (`company_id = req.user.companyId`), so another tenant gets 404 rather
than somebody else's connector.

**Audit.** `connector.created`, `connector.ran`, `connector.run_failed`,
`connector.pushed`, `connector.push_rejected`, `connector.updated`,
`connector.deleted`, `connector.token_rotated` — detail holds host, row counts,
dataset ids and the failure reason, **never a token or a credential** (proved by
`step9-tests.js` group I).

**Language.** `PATCH /api/auth/preferences` accepts `en` or `fr` and nothing
else; the value lives on the user row, so it is scoped to the account and
survives a sign-out. The change is audited (`user.language_changed`) with the
code only — no translated text is copied into the audit log.

**Drafts.** `user_drafts` holds small JSON blobs keyed by (user, key). Reads
and writes are scoped to the signed-in user **and** their company, keys must
match `^[a-z0-9][a-z0-9._-]{0,39}$` (no path climbing), payloads are capped at
32 KB, and the contents are never written to the audit log — a half-written
case description is not evidence, and copying it into the tamper-evident chain
would spread it further. Deleting a draft is silent by design.

**Database export.** `GET /api/admin/export` is Admin-only (analyst 403,
signed-out 401), streams a `VACUUM INTO` copy of the entire database as an
attachment, deletes the temporary file once the download finishes, and audits
`admin.database.exported` with the file name and size. The file contains every
record, including password hashes — it is the database, and the UI says so.

**Regional hosting.** One deployment serves one region and states it; there is
no residency guarantee, no per-tenant region and no failover. On the Vercel
demo the SQLite file lives in `/tmp` and is **not durable** — that is a demo
caveat, stated on screen, not a promise.

## 10b. Production hardening (TODO.md Phases 0–6)

Everything in this section is proved by `npm run test:prod` (110 checks) and is
true of the deployed build, not a plan.

### 10b.1 Configuration that fails closed

`server/config.js` validates the whole environment. In `NODE_ENV=production` the
process **refuses to start** — printing each item — when any of these is wrong:
`APP_ENCRYPTION_KEY` missing/placeholder/not 32 bytes, `DATA_DIR` on a temporary
filesystem, `BACKUP_DIR` temporary, `COOKIE_SECURE` not true, `CRON_SECRET`
shorter than 32 characters, no mail transport (`MAIL_TRANSPORT=outbox`), the
published `SEED_PASSWORD`, `MAIL_SMTP_HOST`/`MAIL_HTTP_URL` missing for the
chosen transport, or an absolute session limit shorter than the idle one. In
development the same findings are warnings, so the demo still runs.

`GET /api/ready` reports the same list (and `prodReady: false`) without leaking
values; `GET /api/admin/ops/config` gives an Admin the full picture with every
secret replaced by "is it set".

### 10b.2 Password reset (a real vulnerability, fixed)

Until this phase, `POST /api/auth/password/forgot` returned the reset token in
its JSON response ("simulated email"), so **anyone who knew an address could
take over that account**. Now:

- the token is generated, hashed (SHA-256) and stored; it is sent **only**
  through the configured mail transport;
- the response never contains it, and is identical for unknown addresses
  (`If that email exists…`), with no mail sent for them;
- asking again invalidates the previous link;
- a link works once, expires in 30 minutes, and using it revokes every session;
- the copy stored in `email_outbox` is **redacted** (`[redacted]`) so tokens do
  not accumulate in the database;
- an Admin can issue a temporary password instead (step-up protected, shown
  once, forced change at next sign-in) — the way back in when a deployment has
  no mail transport.

### 10b.3 Mail transports and honest delivery states

`MAIL_TRANSPORT` = `smtp` (Nodemailer), `http` (JSON POST to any gateway:
Postmark/SES/Resend/Mailgun), or `outbox` (development only). Every message is
recorded in `email_outbox` with `queued`/`sent`/`failed`, the transport, the
attempt count and the error. A message is called **sent only when a transport
accepted it**; refusals keep their reason and are retried by the `mail-retry`
job up to `MAIL_MAX_ATTEMPTS`.

### 10b.4 MFA enforced by policy, recovery codes, step-up

- `MFA_REQUIRED_ROLES=admin,executive` makes the wall real: a session without a
  second factor gets `403 mfa_enrollment_required` on everything outside
  `/api/auth`, so the person cannot work but *can* reach the enrolment screen.
- Recovery codes: 10 per person, single-use, stored as SHA-256 hashes, shown
  once. A recovery code works as a second factor at sign-in and is audited.
- Step-up authentication: the database export, retention purge, erasure,
  backups and temporary passwords all require the caller's **password** again
  (header `X-Confirm-Password` for the GET export, `confirmPassword` in the
  body elsewhere). A stolen session cookie is not enough for any of them.
  Failures are audited as `security.step_up.failed`.
- Password policy now also refuses reuse of the last two passwords and any
  password built from the person's own name or address.

### 10b.5 Session control

`GET /api/auth/sessions` lists the person's own sessions (device, IP, last
seen, current one marked) and `POST /api/auth/sessions/:id/revoke` ends one by
id. Sessions are always tenant-scoped by `user_id`, so one person cannot revoke
another's.

### 10b.6 Retention that executes, and erasure

- The `retention` job (or Admin → Operations) deletes **operational** records
  past `OPERATIONAL_RETENTION_DAYS`: revoked/expired sessions, login attempts,
  used/expired reset and invite tokens, delivered mail, stale drafts, spent
  recovery codes and old job rows. Dry-run first; every run is audited with the
  counts.
- Business data is **never** deleted by a timer. Deleting a dataset is an
  explicit action, and removing a person is the erasure workflow.
- Erasure (`POST /api/admin/ops/erasure`) anonymises the identity (name, email,
  password, second factor, recovery codes), deletes drafts and live invitations,
  revokes sessions and blocks the account. The audit log and the append-only
  Decision Ledger keep their rows, re-attributed to `Erased person #id` — a
  company must still be able to show who approved what. The last Admin cannot be
  erased, so a company cannot lock itself out.

### 10b.7 Backups

`VACUUM INTO` → AES-256-GCM (key from `BACKUP_KEY`, or HKDF domain-separated
from `APP_ENCRYPTION_KEY`) → SHA-256 manifest beside the file → row in
`backup_log`. Verification decrypts, compares the hash, opens the copy as SQLite
and reads real rows; a wrong key or a single flipped byte fails. The CLI
(`scripts/restore-backup.js`) refuses to restore a damaged file. Shipping files
off the host is deliberately the operator's job (`rclone`/`restic`, see
`docs/DEPLOYMENT.md`) because that is the step that silently fails.

### 10b.8 Observability

Request ids on every response (`X-Request-Id`, honoured if supplied), one JSON
log line per request, Prometheus metrics at `/api/metrics` (token or Admin),
`/api/health` for liveness, `/api/ready` for readiness, and `ERROR_WEBHOOK_URL`
for unhandled errors — body contains request id, route, error and user/company
ids only, never a request body or a password.

### 10b.9 Scheduled work cannot silently disappear

Jobs are named, claimed (a row, not a variable), recorded in `job_runs` and
authenticated by `CRON_SECRET` bearer or an Admin session. A failed job leaves
`status='failed'` with the message; a second caller while one is running is told
`already running` instead of duplicating work. `vercel.json` here declares **no
crons** on purpose (the Hobby plan only runs them daily and the demo storage is
temporary); `ops/crontab.example` and `ops/vercel-crons.example.json` are the
wiring for a real host.

## 10c. Outbound requests (SSRF policy)

Anything this app fetches on a user's behalf is an SSRF surface, so the rules are
uniform and testable:

| Where | Rule |
|---|---|
| Connector pulls (CSV URL) | http/https only; cloud metadata hosts refused; redirects followed **by hand**, each hop re-validated, at most 3; 5 MB cap; 15 s timeout |
| Connector provider adapters (Phase 10) | the host is **pinned per vendor** (`api.xero.com`, `quickbooks.api.quickbooks.com`, `sheets.googleapis.com`, the tenant's `*.my.salesforce.com`); a `base_url` / `token_url` override is stored only when `ALLOW_PROVIDER_BASE_OVERRIDE=true`, and then must still be https or loopback. Redirects are **never** followed (a 3xx fails the run); the answer must be JSON or it is refused; 5 MB, 20 s, 20 pages, 200 000 rows. A folder connector is confined to `CONNECTOR_FOLDER_ROOT` and `..` is refused. Secrets go in the encrypted `oauth_enc` field only, so no API response can echo one |
| Webhooks | http/https only; loopback and RFC1918 refused unless `ALLOW_PRIVATE_WEBHOOKS=true`; **metadata addresses refused with no override**; redirects never followed (a 3xx is a failure); 5 s timeout; signed with HMAC so a receiver can refuse a replayed request |
| SSO | the issuer is validated at save time (https, or localhost for testing) and the discovery document's `issuer` must match; the token endpoint and JWKS come from that document, never from the client |
| Audit forwarding | http/https only; a collector on a private network is a legitimate target, so no address filter — the URL is Admin-set behind step-up, and every change is audited |
| Error webhook / mail gateway | operator-set environment values only, never user input |

Proof: `ext-tests.js` S/W groups (metadata and loopback refusal, signature
verification) and `step9-tests.js` (redirect and SSRF guards on connectors).

## 11. Known security gaps (honest list)

- No SMTP → email notifications are outbox-only (no delivery, no phishing
  surface either — but no real alerting).
- Backups unencrypted, not offsite.
- No new-device/odd-hours anomaly alerting (data exists: sessions + audit).
- MFA enforcement is only as strong as `MFA_REQUIRED_ROLES`; if that is left
  empty the wall is soft (the app warns about it at boot and on Admin → Operations).
- No SAML, no SCIM, no WebAuthn, no per-company encryption keys, no WAF rules
  beyond platform defaults (all listed in `docs/ENTERPRISE.md`). OIDC single
  sign-on exists and is proved (`docs/INTEGRATIONS.md`), but a company that has
  not configured it still signs in with a password + optional TOTP.
- Independent pen test outstanding (see §8).
- Connector tokens have **no expiry** (rotation is manual); a leaked push token
  keeps working until someone pauses or rotates it. It is rate-limited
  (60/10 min) and every push is audited, but a low-and-slow leak is not
  detectable from the app alone.
- Connector syncs are still started by a person: the job runner schedules
  digests, retention, backups and mail retries, but a *connector* pull is not yet
  a job. "Nightly" still means "the billing system calls us".
- No per-company region choice and no multi-region failover (see §10).
- A downloaded export is unprotected at rest — once it leaves the server it is
  the operator's file to encrypt, store and delete. (Backups *written by the app*
  are encrypted; the on-demand download is a plain SQLite file by design, so it
  can be opened without this key.)
- Drafts are not versioned: two tabs on the same account both write the same
  key, and the last save wins.
- Leaked-password check is a curated **offline subset**, not the full HIBP
  corpus — deliberate trade-off: offline operation and zero password egress
  beat completeness (the app must not phone home with a typed password).

---

## 12. Red-team pass (`npm run test:attack`, 96 checks)

This section is the opposite of a claim: it is the list of attacks that were
tried, what happened, and what was changed as a result. Every item runs against
a real server in `scripts/attack-tests.js`; a "fixed" note names the check that
now proves it.

### What was attacked and held

| Attack | Result |
|---|---|
| No session / forged session / traversal-shaped cookie / cookie captured before sign-out | **401** every time |
| Session fixation (id reused across sign-ins) | new id issued |
| Step-up bypass on SSO config, backups, webhook targets | `401 step_up_required` |
| Password change without the current password | refused |
| Role/tenant escalation through the profile endpoint | ignored |
| Cross-tenant reads by id (case, dataset, rows, export, users, connector run) | **404/403** |
| Executive creating a case, listing users, running a job; Analyst inviting users or reading integration settings | **403** |
| SQL injection in sign-in, case search, row filters; NoSQL-shaped password object | 401 / normal list / 400 — no error, no data |
| `__proto__` in a JSON body | prototype untouched |
| Stored XSS payload | returned as JSON; CSP blocks inline script; case name of pure markup refused |
| Malformed JSON / 2 MB body / binary named `.csv` / `.exe` extension / null byte in a filename | 400, 413, 400, 400, harmless |
| Encoded path traversal (`%2e%2e%2f`) | no file read |
| CSRF from a foreign Origin | **403** |
| CORS probe from `https://evil.example` | no grant |
| Metadata IP, loopback, `file://`, repointed vendor base URL | refused at save time |
| Admin self-delete, last Admin demoting themselves, self-approval, over-limit approval | refused |
| Brute force (8 wrong passwords), reset-token in a response, account enumeration, 65 pushes on one token | throttled / identical replies / 429 |
| Secrets in `/api/*`, in `app.js`, in a source map, in `/api/ready` | none found; the Resend key appears nowhere |
| `npm audit` | no high/critical **with a fix available** |

### What was found, and fixed in this pass

| Finding | Severity | Fix | Proof |
|---|---|---|---|
| A malformed JSON body answered **500** (the parser error fell through to the generic handler) | Medium — noise, and a stack-trace risk if the handler changed | body-parser errors mapped to 400/413/415 in `server/index.js` | group D |
| An oversized body answered **500** instead of 413 | Low | same middleware | group D |
| Data responses carried **no `Cache-Control`**, so a shared cache or an intermediary could keep one tenant's data | Medium | every `/api` response is `no-store, private` | group D |
| A connector could be pointed at **loopback / RFC1918** and read this server's own admin API | **High** (SSRF) | private, link-local and loopback targets refused unless `ALLOW_PRIVATE_CONNECTOR_TARGETS=true` | group G |
| The last Admin could **demote or disable themselves**, leaving a company with nobody who can administer it | Medium (availability) | refused with an explanation; another Admin must exist first | group H |
| `/api/integrations` (SSO issuer, backup bucket, webhook targets) was readable by **Analysts** | Low (reconnaissance) | Admin-only | group B |
| `nodemailer` 6.x carried **22 advisories** (SMTP command injection, address-parser DoS, TLS validation) | High | upgraded to 11.4.1 | `npm audit` check |
| `xlsx` 0.18.5 carries a **prototype-pollution** advisory that npm has no fix for (SheetJS publishes patched builds outside npm) | High, **not fixable here** | contained: every parse runs inside `guardPrototype()`, which snapshots `Object.prototype`, restores it if the parse changed it, and refuses the upload; plus authenticated uploads only, 25 MB / 200 000-row caps, and exports are written, never parsed | group I + the guard's own test |

### Still open, stated plainly

- **`xlsx` is still 0.18.5.** The real fix is SheetJS 0.20.2 (not on npm) or
  moving to `exceljs` (MIT) and dropping legacy `.xls`. Contained, not cured.
- **No independent penetration test.** This is our own red team: it proves these
  attacks fail, not that no attack exists. Scope for an external test is in §8.
- **No browser-based checks** for clickjacking/CSP bypass in a real engine: the
  CSP is asserted as a header, not exercised in Chromium.
- **Timing side channels** on sign-in are measured only as "same reply shape",
  not as a statistical test.
- The Resend key lives in the deployment environment. Anyone who can read the
  Vercel project's settings can read it; rotating it is a two-minute job and
  should follow any staff departure or a paste into a chat window.
