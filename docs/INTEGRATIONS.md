# Connecting to the systems a company already runs

Everything below is **built and executed** by `npm run test:integration`
(68 checks, `scripts/ext-tests.js`), which starts a real S3-shaped server, a real
OIDC provider with a real RSA key, a webhook receiver and a SIEM collector in
this process and makes the app talk to them. Nothing here is a diagram of an
intention.

If a line says **not supported**, it is not supported - and the reason is given.

---

## 1. What connects, how, and with what

A connector reads from one of: a URL returning CSV, a JSON API (vendor-specific
adapter or the generic one), a folder on the server, or a file pushed to us with
a per-connector token. §2b is the per-provider reference.

| Direction | System | How it works | Tested against | Notes |
|---|---|---|---|---|
| **In** | Microsoft Entra ID, Okta, Google Workspace, Auth0, Keycloak, OneLogin, JumpCloud, Zitadel, any OIDC provider | Authorization-code flow **with PKCE (S256)**, server-side state and nonce, ID token verified against the issuer's JWKS | A mock IdP with a real RSA-2048 key (`/idp` in the test peer) | Admin → Connections → Single sign-on |
| **In** | A company's own CSV export served over HTTPS (billing, ERP, a Sheets "publish as CSV" URL) | Connector pull: CSV fetched, size-capped at 5 MB, redirects followed by hand and re-validated | The `connectors` job + a CSV server | Lands as a **dataset for review**; never auto-imports |
| **In** | Anything that can POST a file (nightly job, Make/Zapier, ERP webhook) | Per-connector token URL, token stored only as a SHA-256 hash, rate-limited per token and per address | `runInbound` (Step 9 suite) | Token shown once |
| **Out** | ERP / data warehouse / ticketing / Slack relay | **Outbound webhooks**: HMAC-SHA256 signed, queued as rows, retried with backoff, abandoned after 5 attempts | A receiver that recomputes the signature with the secret the app handed out | `case.created`, `case.stage_changed`, `action.approved`, `action.completed`, `webhook.test` |
| **Out** | AWS S3, MinIO, Cloudflare R2, Wasabi, Backblaze B2, any S3-compatible store | Encrypted backup files (`DLBAK1`, AES-256-GCM) PUT with **SigV4** signed requests; manifest uploaded alongside | A MinIO-shaped server that validates the `Authorization` header **and** the body hash, plus AWS's published example signature | Admin → Connections → Offsite backups |
| **Out** | Splunk HEC, Elastic, Datadog, Wazuh, any HTTPS NDJSON collector | Audit rows forwarded as NDJSON with the hash chain included, signed, cursor-resumable | A collector that parses and verifies each batch | Admin → Connections → Audit trail to a SIEM |

---

## 2. Single sign-on (OIDC)

### Set-up, end to end

1. In your identity provider, create an application (a "web app", not SPA).
2. Redirect URI: `https://<your-host>/api/auth/sso/callback`.
3. Copy the client ID and client secret.
4. In Decision Layer: **Admin → Connections → Single sign-on**, paste the issuer
   (e.g. `https://login.microsoftonline.com/<tenant-id>/v2.0`), client ID,
   client secret and the company's email domain, choose the role a new person
   gets, then tick **Offer "Continue with single sign-on"** and Save.
5. Press **Check the provider answers** - it reads
   `/.well-known/openid-configuration` and reports the endpoints, whether PKCE
   is advertised, and the JWKS URI.
6. Sign out and sign in from the sign-in screen. The button only appears for the
   domains an Admin configured.

### What the code refuses (each is a test)

| Attack / mistake | What happens |
|---|---|
| Replaying a callback URL | The state row is consumed on first use → `sso_error` |
| Replaying a state after 10 minutes | Expired → refused |
| A token signed with someone else's key | Signature verification against the JWKS fails → no session |
| A token for another application (`aud`) or another issuer (`iss`) | Refused |
| A stale or future-dated token (`exp`/`nbf`, 120 s skew) | Refused |
| A code intercepted in the browser | Useless: the PKCE verifier never leaves the server |
| A verified address in a domain the company did not claim | Refused - the tenant comes from the Admin's configuration, never from the login form |
| An address the IdP has not verified | Refused |
| A disabled account | Refused, and the attempt is audited |

### Deliberate limits

- **SAML is not implemented.** Every major provider above speaks OIDC, and XML
  canonicalisation is the class of bug behind the SAML signature-wrapping CVEs.
  If a buyer's provider is SAML-only, that is an honest gap, not a setting.
- **SCIM is not implemented.** Accounts are created on first sign-in with a
  default role; there is no directory-driven de-provisioning. Offboarding today
  means disabling the person in this app (or letting the IdP's own session
  lifetime expire) - see `docs/ENTERPRISE.md`.
- **No `login_hint` is sent**: the address typed on our form is used only to pick
  the tenant by domain.
- The IdP's discovery document and JWKS are cached for an hour per process, and
  re-fetched when a key id does not match.

---

## 2b. Reading a vendor's API (provider adapters)

A connector's `provider` decides *what* we read. `csv` (the default) fetches a
file; the adapters below call **one documented endpoint per vendor** and turn the
JSON into a dataset through the same pipeline as an upload. There is still no
write-back and no browser consent flow (see "What is not built" below).

| Provider | Endpoint we call | Credential | Scopes |
|---|---|---|---|
| `csv` | the URL you give us | optional `Authorization` header | — |
| `folder` | newest file in `CONNECTOR_FOLDER_ROOT/<folder>` | none (filesystem) | — |
| `googlesheets` | `GET /v4/spreadsheets/{id}/values/{range}` | API key, or OAuth access token | `spreadsheets.readonly` |
| `xero` | `GET /api.xro/2.0/Invoices` (header `xero-tenant-id`) | refresh token + client id/secret | `accounting.transactions offline_access` |
| `quickbooks` | `GET /v3/company/{realm}/query?query=select * from Invoice` | refresh token + client id/secret | `com.intuit.quickbooks.accounting` |
| `salesforce` | `GET /services/data/v60.0/query?q=<SOQL>`, then `nextRecordsUrl` | refresh token + instance URL | `api refresh_token` |
| `rest` | any `GET` returning JSON, with a dotted `records_path` | bearer token and/or API-key header | — |

**How a credential is stored.** `validate()` splits what an Admin types into
non-secret config (`config_json`: tenant id, realm, sheet id, range, SOQL,
records path…) and secrets, which are encrypted with the app key into
`oauth_enc`. An API response can say *that* a credential exists
(`hasProviderCredential`) and when its token expires (`credential.expiresAt`);
it can never return the value. The providers suite asserts this on the raw JSON.

**How a token is refreshed.** On each pull, `ensureCreds()` uses the cached
access token when it has more than 60 s left, and otherwise exchanges the
refresh token at the vendor's token endpoint. The rotated refresh token the
vendor returns is written back immediately; a vendor that does not rotate keeps
the old one. A token that comes back with `expires_in: 0` is treated as dead
(that is not "lifetime unknown"), so the next pull refreshes again. The client id
is not a secret, so it lives in the config; the secret is encrypted.

**The fences** (each has a test in `scripts/provider-tests.js`):

- **Base URLs are pinned per vendor.** `https` only; `http` only for a loopback
  address *and* `ALLOW_PROVIDER_BASE_OVERRIDE=true` (a vendor sandbox or the
  test peer). Without the flag a submitted `base_url` is not even stored.
- **No redirects.** A provider answering `302` is a failure, not a hop.
- **5 MB and 20 s per request**, 20 pages maximum, 200 000 rows.
- **The answer must be JSON** with records where the adapter expects them; a
  `401` is reported with the vendor's own message and imports nothing.
- **Folder connectors cannot escape** `CONNECTOR_FOLDER_ROOT` (`..` is refused),
  and a file whose size+mtime has not changed since the last successful import
  is skipped rather than imported twice.

**What is not built** (say it this way to a buyer):

- No three-legged OAuth consent screen — an Admin pastes a refresh token that a
  vendor app already issued. This is the honest gap: a customer with no
  developer console cannot self-serve a Xero connection yet.
- No write-back, no two-way sync, no webhook *from* the vendor.
- No SAP, NetSuite, Oracle Fusion, Dynamics or Stripe adapter. Those arrive via
  `rest` (if they expose JSON) or a file push today.
- No real-vendor rehearsal: the suite talks to peers shaped like the documented
  responses, not to Xero's or Intuit's live sandbox. First contact with a real
  tenant is a set-up task, and the "Test credential" button is what to press.
- Read-only, one endpoint per vendor: a needed field that the endpoint does not
  return means choosing a different endpoint in the code, not a setting.

**Operating it.** Admin → Connections → choose the source → paste the credential
→ *Test credential* (refreshes the token and stops, importing nothing) → *Sync
now*. To rotate a secret later, *Replace credential* on the row: only the half
that changed needs re-entering, and a new refresh token clears the cached access
token so the next sync fetches a fresh one.

---

## 3. Offsite backups (S3-compatible)

Why it exists: "point rclone at the backup directory" is fine for a careful
operator and a silent failure for everyone else. The app ships the file itself.

- **Files**: unchanged by the trip - the same `DLBAK1` AES-256-GCM file and its
  `.json` manifest that `scripts/restore-backup.js --verify` already checks.
- **Requests**: path-style, SigV4-signed (`AWS4-HMAC-SHA256`), body hash in
  `x-amz-content-sha256`, `x-amz-server-side-encryption: AES256` requested.
- **Why no AWS SDK**: four HTTP verbs do not justify the dependency, and the
  hand-written signer can be checked against AWS's own published example on
  every test run. `awsTestVector()` in `server/offsite.js` is compared byte for
  byte with the signature AWS prints for `GET /test.txt` on
  `examplebucket.s3.amazonaws.com`.
- **Credentials** live in `offsite_config`, encrypted with `APP_ENCRYPTION_KEY`,
  and are never returned to a browser (`secretSet: true` is all the UI sees).
- **Test the destination** writes a tiny probe object, so "does it work?" is one
  button and one real request.
- **Job**: `offsite-upload` creates today's backup and uploads it. `ops/crontab.example`
  schedules it at 03:40.

MinIO (AGPL-3.0) is the recommended self-hosted option; it is a server, not a
library, so its licence does not reach this codebase.

---

## 4. Outbound webhooks

Request:

```
POST https://hooks.yourcompany.com/decision-layer
Content-Type: application/json
X-DL-Event: case.created
X-DL-Delivery: 41
X-DL-Signature: t=1800000000,v1=6f2c…            # HMAC-SHA256(secret, "<t>.<raw body>")
```

Payload:

```json
{ "id": 41, "event": "case.created", "companyId": 1,
  "at": "2026-12-25T10:00:00.000Z",
  "data": { "caseId": 7, "name": "Q4 revenue leakage", "sector": "energy" } }
```

A receiver in ~15 lines (Node):

```js
const crypto = require('crypto');
function verify(secret, header, rawBody, toleranceSeconds = 300) {
  const p = Object.fromEntries(header.split(',').map(kv => kv.split('=')));
  if (Math.abs(Date.now() / 1000 - Number(p.t)) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${p.t}.${rawBody}`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(p.v1));
}
```

The same code exists in `server/webhooks.js` (`verifySignature`) and is what the
test suite asserts against, so the documentation cannot drift from the product.

- **Queue, not fire-and-forget**: every event is a `webhook_deliveries` row.
  Failures retry after 2, 4, 8, 16 minutes (capped at an hour) and are
  **abandoned** after 5 attempts with an audit entry: `integration.webhook.abandoned`.
- **A customer outage never blocks a decision**: the emit runs after the commit
  and swallows its own errors.
- **Address policy**: loopback and RFC1918 addresses are refused unless
  `ALLOW_PRIVATE_WEBHOOKS=true` (on-prem receivers). Cloud metadata addresses
  (`169.254.169.254`, `metadata.google.internal`, `100.100.100.200`) are refused
  with no override. Redirects are never followed: a 3xx counts as a failure.
- **Events today**: `case.created`, `case.stage_changed`, `action.approved`,
  `action.completed`, `webhook.test`, plus `audit.*` and prefix patterns
  (`case.*`). `finding.created`, `dataset.imported` and `report.exported` are in
  the catalogue but not yet emitted - listed as open in `TODO.md`.

---

## 5. Audit forwarding to a SIEM

`POST <collector>` with `Content-Type: application/x-ndjson`, one audit row per
line:

```json
{"id":812,"at":"2026-12-25T10:00:00.000Z","companyId":1,"actorUserId":3,"action":"action.approved",
 "entityType":"action","entityId":42,"ip":"203.0.113.9","detail":{…},
 "prevHash":"9c1f…","hash":"4d2a…"}
```

- The cursor (`last_id`) only moves on a 2xx, so an outage is a backlog.
- Batches are ≤200 rows and signed with `X-DL-Signature` when a secret is set.
- The chain can be re-verified after ingest with the export endpoint
  (`GET /api/admin/audit/export`) - both carry `prevHash`/`hash`.

---

## 6. Scheduled pulls

`connectors` (the job) pulls every connector whose cadence is due, at most five
per run, one at a time:

```
Admin → Connections → Scheduled data pulls → "every 120 min"
crontab: */15 * * * * curl -X POST -H "Authorization: Bearer $CRON_SECRET" $BASE/api/jobs/connectors/run
```

Each pull writes a `connector_runs` row with `triggered_by='job'`, the row count
and any error, and the rows land as a **dataset awaiting review** - the same
pipeline as a manual upload. Nothing reaches a dashboard or a decision without a
person cleaning and mapping it.

`sync_minutes` accepts 5 … 10080 (7 days); blank means manual-only.

---

## 7. Honest limits of this layer

| Claim a buyer might hear | Reality |
|---|---|
| "Native Xero / QuickBooks / Google Sheets / Salesforce integration" | **Partly.** Each has one documented, read-only endpoint (§2b) — real API calls, proved against shaped peers, never against a live tenant. No consent flow, no write-back. |
| "SAP / NetSuite integration" | **No.** Reached through the generic `rest` adapter or a file push, if the system exposes JSON. |
| "Two-way sync" | **No.** Nothing is ever written back to a source system. |
| "Real-time" | **No.** A pull delivers a file; a webhook is near-real-time out, not in. |
| "SAML" | **No.** OIDC only. |
| "SCIM" | **No.** Provisioning happens on first sign-in. |
| "Retries forever" | **No.** Five attempts, then abandoned and audited. A receiver that is down for an hour needs a re-send, by design. |
| "The SIEM sees every row instantly" | **No.** It sees whatever the job has pushed so far; the cursor is visible on the screen. |

Multi-instance deployments note: the inbound push limiter and the webhook
first-attempt are in-process. The `webhooks` job is the authoritative delivery
path, and it is claim-locked per run, so running several instances only means the
first attempt may be duplicated - the delivery row (and `X-DL-Delivery`) makes it
idempotent for the receiver.

---

## 8. Verifying any of this yourself

```bash
npm run test:integration     # 68 checks, ports 4335 and 4398
npm run test:providers       # 52 checks, ports 4336 and 4397
```

The suites' peers live in `scripts/ext-tests.js` and `scripts/provider-tests.js`;
each is a small, readable HTTP server. Reading them is the fastest way to see
exactly what the app sends. The provider peer checks the Basic client credential
on the token endpoint, refuses a revoked refresh token, answers with a token
that has already expired, and shapes its bodies like Xero, Intuit, Google and
Salesforce documents.
