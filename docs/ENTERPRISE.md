# Enterprise readiness — what a buyer asks, and what is true

This is the page for procurement, security review and the "can it run our
company?" conversation. Every row says what exists, what does not, and what it
would take. Nothing here is aspirational without being labelled as such.

Last reviewed at commit for TODO.md Phases 0–6.

---

## 1. What is built and proved

| Requirement | State | Where it is proved |
|---|---|---|
| Server-side authorisation, per role and per business unit | Built | `verify-security.js` (80), step1–step9 suites |
| Tenant isolation (two companies cannot see each other) | Built | `verify-security.js` C-group, `scenario-tests.js` |
| Hash-chained audit log + append-only Decision Ledger | Built | `audit.js`, `ledger.js`, `restore-test.js` |
| Audit export for a SIEM (NDJSON, hash chain included) | Built | `prod-tests.js` S-group |
| **Audit forwarding to a SIEM** (signed NDJSON, resumable cursor) | Built | `ext-tests.js` A-group |
| **SSO over OpenID Connect** (PKCE, server-side state, JWKS-verified ID token, tenant by configured domain) | Built | `ext-tests.js` I-group — against a real RSA-signed provider |
| **Offsite backups to any S3-compatible store** (SigV4, encrypted file + manifest) | Built | `ext-tests.js` S-group + AWS's published signature |
| **Outbound webhooks** (HMAC-signed, queued, retried, abandoned loudly) | Built | `ext-tests.js` W-group |
| **Scheduled connector pulls** (cadence per connector, lands as a dataset for review) | Built | `ext-tests.js` C-group |
| MFA (TOTP), **enforced by policy** for chosen roles | Built | `prod-tests.js` S-group: policy wall, enrol, TOTP, recovery codes |
| Recovery codes (10, single-use, hashed) | Built | `prod-tests.js` S-group |
| Session inventory + per-device sign-out | Built | `prod-tests.js` S-group |
| Step-up authentication for export / purge / erasure / temp passwords | Built | `prod-tests.js` P, B, S groups |
| Password policy incl. reuse of last 2 and breach subset | Built | `prod-tests.js` S-group |
| Encrypted backups with SHA-256 manifest and verified restore | Built | `prod-tests.js` B-group |
| Retention that actually deletes (operational records) | Built | `prod-tests.js` P-group |
| Erasure of one person, audit trail kept | Built | `prod-tests.js` P-group |
| Scheduled jobs authenticated by `CRON_SECRET`, recorded, non-overlapping | Built | `prod-tests.js` J-group |
| Password reset by email, token never in a response | Built | `prod-tests.js` R-group |
| Health, readiness, Prometheus metrics, request ids, error webhook | Built | `prod-tests.js` O-group |
| Configuration that fails closed in production | Built | `prod-tests.js` C-group (incl. a real refused boot) |
| Accessibility audit (axe-core, 9 screens) | Built | `a11y-tests.js` — 0 serious/critical |
| Load evidence | Built (single node) | `load-test.js` — numbers in `docs/TESTING.md` |

## 2. What is deliberately not built

| Ask | Reality | What it would take |
|---|---|---|
| **SAML 2.0** | Not built. OIDC **is** built and proved; every mainstream provider (Entra, Okta, Google, Auth0, Keycloak, OneLogin, JumpCloud, Zitadel) speaks OIDC. | A SAML library (`@node-saml/node-saml`, MIT), an IdP sandbox, and a serious look at XML signature wrapping. Only worth it for a buyer whose provider is SAML-only. |
| **SCIM provisioning / de-provisioning** | Not built. Accounts are created on first SSO sign-in with a role the Admin chose; offboarding is an Admin disabling the person. | SCIM 2.0 endpoints plus per-provider quirks; depends on a directory to test against. Admin → People is the manual equivalent today. |
| **Postgres / horizontal scale** | Not built. SQLite, one writer, one node. | See §3. |
| **Multi-region / residency choice** | Not offered, and stated as such in Admin → Security. | One deployment per region. The app is honest about running in one place. |
| **SOC 2 / ISO 27001** | Nothing of the sort. Controls exist; an audit does not. | A real audit over 6–12 months. |
| **Pen test** | Outstanding. | Independent test; `docs/SECURITY.md` §8 lists the scope we would hand over. |
| **Real-browser test matrix** | **Chromium: built** — 942 checks, 31 screens × six widths, screenshots in `docs/screens/` (`npm run test:responsive`). Firefox and WebKit not yet. | `playwright install firefox webkit` in CI; the suite is engine-agnostic, only the launcher needs changing. |
| **Native Xero/QuickBooks/SAP API clients** | Not built, never claimed. Connectors pull a CSV those systems export (on a schedule) or accept a push into the same import pipeline; there is no OAuth consent flow and nothing is written back. | Vendor APIs, OAuth app registration per vendor, sandboxes, and a per-vendor support burden. |
| **Per-company encryption keys** | One `APP_ENCRYPTION_KEY` per deployment. | Key-per-tenant envelope encryption, plus a KMS. |

## 3. The Postgres plan (when a customer needs more than one node)

Not a rewrite of business logic — the SQL is mostly portable. What it needs:

1. **Dialect layer.** The code uses `?` placeholders, `datetime('now')`,
   `INSERT OR REPLACE`, `VACUUM INTO` and `PRAGMA`. Each has a translation
   (`$n`, `now()`, `ON CONFLICT`, `pg_dump`/logical replication, catalog queries).
2. **Async everywhere or a synchronous driver.** `node:sqlite` is synchronous;
   `pg` is not. Either every repository function becomes `async` (mechanically
   large, 34 tables, ~2 000 call sites) or use a synchronous facade such as
   `postgres` + a worker thread — the first is the honest option.
3. **Migrations.** A versioned runner (`node-pg-migrate`) that can also run the
   SQLite schema for local development, so the two do not drift.
4. **A real server to test against.** The full battery (steps 1–9, persistence,
   prod, security, scenario) must run green on Postgres before anyone claims it
   works. That is the gate; nothing short of it is evidence.
5. **Backups change shape.** `VACUUM INTO` becomes `pg_dump` or a managed
   snapshot; the encryption + manifest layer in `server/backups.js` stays.

Until all five exist, this repository says "SQLite, one node, put a persistent
volume under it" — and the boot guard enforces the volume part.

## 4. Operating questions a buyer will ask

**"Where does our data live?"**
One region, one database file, one host — whichever you deploy. Admin → Security
shows the deployment's region and explicitly lists multi-region as *not offered*
rather than implying it.

**"Who can see our data?"**
Nobody outside your tenant: every query is scoped by `company_id` server-side,
proven by cross-tenant tests. Within your tenant, roles decide, down to business
unit. Admins can export the database — that action now requires their password
again and is audited.

**"What happens when an employee leaves?"**
Disable the account (instant, sessions revoked), or erase the person: identity,
second factor, drafts and invitations removed; audit rows and ledger entries kept
and re-attributed to `Erased person #id`, because a payment approval must remain
attributable.

**"How fast can we recover from a bad deploy?"**
`git checkout <previous tag>`, restart, migrations are idempotent and additive.
Data recovery from an encrypted backup: `scripts/restore-backup.js`, verified
before you need it.

**"How do we know nobody changed the numbers?"**
The audit log and the Decision Ledger are hash-chained and append-only at the
database level (triggers reject UPDATE/DELETE on the ledger). `GET /api/admin/audit/verify`
recomputes the chain; the restore test proves the chain survives a backup.

**"Can we get the data out?"**
Yes: NDJSON audit export, XLSX/CSV dashboard exports, and the whole database as a
SQLite file (password-confirmed, audited).

**"What is the uptime story?"**
None is claimed. One node, health probes, metrics and a warning card if storage
is not durable. No SLA can be signed against a single VM without an HA design.

## 5. Honest one-paragraph summary for a security questionnaire

Decision Layer is a case-first decision-intelligence application. It runs as a
single Node.js service with a SQLite database on a persistent volume, behind TLS,
with server-side role and tenant enforcement, hash-chained audit and ledger,
TOTP MFA (enforceable by policy), step-up authentication for destructive
operations, encrypted verified backups, executed retention and an erasure
workflow. It ships 1 300+ automated checks including cross-tenant, cross-role and
documented-security tests, and an accessibility audit. It does **not** yet offer
SAML, SCIM, native vendor APIs, Postgres or multi-region deployment, and it has not been independently
penetration-tested; where those are required, the roadmap in this file is the
answer, not a marketing claim.
