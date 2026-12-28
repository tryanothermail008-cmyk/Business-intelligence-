# Production readiness — an honest checklist

**Verdict at the time of writing: not production-ready for real customer data.**
It was a strong, well-tested MVP; the gap was everything around the application
logic — storage, background work, email, backups, monitoring and the paperwork.

> **Update:** most of this list has since been built and proved, and the tracker
> is **[TODO.md](../TODO.md)**. P0-2 (background work), P0-3 (email +
> password reset), P0-4 (encrypted, verifiable backups), P0-5 (retention
> executes + erasure), P0-6 (observability) and P1-1/P1-5/P1-6 (enforced MFA,
> load numbers, accessibility audit) are **done** — `npm run test:prod` (110, plus 68 integration
> checks) is the evidence. Still open, and unfixable from inside this repo:
> **P0-1 Postgres**, **SAML/SCIM** (OIDC SSO is built — see `docs/INTEGRATIONS.md`),
> a **pen test** and a **real-browser matrix**.
> The assessment below is kept as written, because deleting the list that
> started the work is how teams forget why it mattered.

This file is deliberately a list of what is **missing**, with the evidence for
what exists. Last reviewed at commit `39a0acf`.

---

## 1. What is already production-grade (and proved)

| Area | State | Evidence |
|---|---|---|
| Authorisation | Role checks on every route; tenant scoping in every query; 403/404 verified across roles **and** tenants | step1–step9 suites; `verify-security.js` 80/80 |
| Sessions | httpOnly cookie, `SameSite=lax`, `Secure` when behind HTTPS, idle + absolute timeouts, revocation, signed tokens, resume audited | `server/auth.js`; security battery G-groups |
| Passwords & secrets | bcrypt cost 12; AES-256-GCM for connector credentials; SHA-256 only for session/token hashes | `server/crypto.js`, `server/auth.js` |
| Transport headers | helmet with a strict CSP (no inline script, `frame-ancestors 'none'`), no `x-powered-by` | `server/index.js` |
| CSRF | Same-origin check on every state-changing `/api/*` request, plus SameSite cookies | `server/index.js` |
| Abuse limits | Login lockout (5 failures / 15 min), connector push limit (60/token, 300/IP per 10 min), upload caps (25 MB / 200 k rows), connector fetch caps (5 MB / 8 s), SSRF guard **including on redirects** | `server/auth.js`, `server/connectors.js` |
| Auditability | Hash-chained `audit_log` and Decision Ledger, verification endpoints, chain survives backup restore | `audit.js`, `ledger.js`, `npm run restore-test` |
| Correctness of numbers | No client-side arithmetic; every figure computed server-side; empty states instead of invented values; three money figures never summed | step4/step6/step8 suites |
| Automated coverage | **1 137 checks**: 772 (steps 1–9 + persistence) + 185 UI smoke + 100 scenario + 80 security, plus 49 build-audit probes and a restore test | `npm test:*`, `npm run audit` |
| Honesty by construction | No fake integrations, no invented metrics, `SAMPLE` labels, "not durable" warnings, "no SMTP" stated on screen | UI copy, `docs/SECURITY.md` §11 |

---

## 2. Blocking issues, in the order they would hurt

### P0-1. Storage is not durable on the deployed target
SQLite in `/tmp` per serverless instance, re-seeded on cold start
(`server/paths.js`, `api/index.js`). Two visitors can be served by two
instances holding **different copies** of the database; when an instance
recycles, its copy is gone. The app warns about it (`GET /api/admin/region`
returns `durable: false`, and Admin → Security shows a warning card), which is
honest but does not fix it.

**Fix:** managed Postgres + a versioned migration runner + connection pooling.
This is a real rewrite of `db.js` (it is built around a synchronous SQLite
driver) — the largest single item on this list. Interim: run the same build on
a host with a persistent disk (`DATA_DIR` on a volume).

### P0-2. Background work never runs in production
`startScheduler()` ticks once a minute **inside the server process**
(`server/scheduler.js`; `server/index.js:123`). A serverless function has no
long-lived process, and `vercel.json` declares **no crons**. So scheduled
digests, scheduled alerts and any future retention purge do not fire on the
deployed target. The Alerts screen looks correct because rules are evaluated
live on request — nothing is scheduled behind it.

**Fix:** platform cron hitting an authenticated endpoint, or a worker.
`vercel.json` currently has `"crons": []` (absent).

### P0-3. No email delivery at all
There is no SMTP client. Invitations, digests and notifications are written to
`email_outbox` with status `logged` and never sent (`docs/SECURITY.md` §11).
Consequence: **a user who cannot sign in has no working password reset**, and
no alert can reach a person who is not looking at the app.

**Fix:** a transactional provider (Postmark/SES/SendGrid), verified sender
domain, bounce handling, and an end-to-end reset test.

### P0-4. Backups are local, unencrypted and unscheduled
`POST /api/admin/backups` writes a file next to the database; nothing runs it
on a schedule, nothing encrypts it, nothing copies it off the host. `GET
/api/admin/export` can be pressed by hand. A disk loss is a total loss.

**Fix:** encrypted, offsite, scheduled snapshots + a rehearsed restore.
(`npm run restore-test` proves the restore path works; it does not prove
anybody takes the backup.)

### P0-5. Retention is a setting, not an action
`retention_days` is stored and displayed; **no job deletes anything**. A
customer reading "365 days" would reasonably assume old rows are removed. They
are not, and there is no erasure workflow beyond deleting sample rows by hand.

**Fix:** a purge job (same cron as P0-2), and a documented erasure procedure.

### P0-6. No observability
Errors go to `console.error` in the function log; no error tracking, no
metrics, no uptime check, no alert if the app is down. On serverless those logs
expire quickly.

**Fix:** Sentry (or equivalent) + an uptime monitor + one alert route to a
human.

---

## 3. Significant, not blocking a pilot

| # | Issue | Why it matters |
|---|---|---|
| P1-1 | **MFA not enforced by server policy** for Admin/Exec/Analyst (soft) | The one account that can export the whole database is protected by a password |
| P1-2 | No SSO / WebAuthn | Enterprise buyers will ask; it is also the cheapest way to raise assurance |
| P1-3 | **Single region, no failover** | Stated plainly in the product; still an availability risk |
| P1-4 | Rate-limit counters are **per process** (login, connector push) | On N instances the real limit is ~N× the stated one |
| P1-5 | SQLite is a single writer | Concurrency beyond a small team is unproven; **there is no load test in the repo** |
| P1-6 | No real-browser test matrix | 185 UI checks run in jsdom: layout, print, mobile breakpoints and accessibility are unverified; no WCAG audit |
| P1-7 | Independent pen test outstanding | `docs/SECURITY.md` §8 |
| P1-8 | Leaked-password check is an offline subset | Deliberate trade-off (no password leaves the server), but weaker than full HIBP |
| P1-9 | Secrets are plain env vars; `APP_ENCRYPTION_KEY` rotation breaks stored connector credentials | Documented; needs a rotation plan before it bites |
| P1-10 | Demo passwords (`ChangeMe!2026`) unless changed | Fine for the sample, unacceptable anywhere real |
| P1-11 | No per-customer export/delete API | Erasure and portability requests are manual |

---

## 4. Minimum gate to call it production

1. **Postgres + migrations + pooling** (P0-1).
2. **A scheduler that actually runs** — digests, alerts, retention, backups (P0-2, P0-5).
3. **Real email** with a verified domain and a tested reset flow (P0-3).
4. **Encrypted offsite backups**, scheduled, with a restore rehearsal (P0-4).
5. **Error tracking + uptime + alerting** (P0-6).
6. **Admin MFA enforced server-side**, seed passwords rotated (P1-1, P1-10).
7. **Pen test + a real-browser/accessibility pass** (P1-6, P1-7).

Items 1 and 2 are engineering the repository cannot do for you: they need a
database server and a scheduler, i.e. credentials and a platform decision.

---

## 5. What this app should NOT claim in a sales conversation

- "Native Xero / SAP / QuickBooks integration" — false. Connectors transfer a
  CSV from a URL or accept a push; there is no vendor API and no OAuth.
- "Multi-region" or "data residency options" — false. One deployment, one
  region, no failover; the app says so in Admin → Security.
- "Emails are sent" — false. They are queued in an outbox.
- "Backups run nightly" — false. A human presses the button.
- "SOC 2 / ISO 27001" — nothing of the sort exists here.
