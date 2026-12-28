# Deploying Decision Layer

Two shapes are supported. They are not equal, and this page says which one you
are allowed to put a company on.

| Shape | Fit | Storage | Background work | Verdict |
|---|---|---|---|---|
| **A. Single node** (VM / bare metal / container with a volume) | 10–200 users | SQLite file on a persistent volume | systemd timer or cron calling `/api/jobs/*` | **Recommended today.** This is what "production for a customer" looks like right now. |
| **B. Serverless** (Vercel) | Demos, evaluations | SQLite in `/tmp`, per instance | Platform cron (daily on Hobby) | **Demo only.** The app says so itself (`/api/ready` → `prodReady: false`, amber card on Admin → Security). |
| **C. Postgres + horizontal** | Beyond one node | Managed Postgres | Queue or cron | **Not built yet.** Plan and query inventory in [ENTERPRISE.md](ENTERPRISE.md). |

---

## A. Single node (the one to use)

### 1. Before the first start — the boot guard

In `NODE_ENV=production` the process **refuses to start** unless all of these
are true. Each one has been a real incident somewhere:

| Setting | Why it is mandatory |
|---|---|
| `APP_ENCRYPTION_KEY` (32 bytes base64) | Without it, connector credentials and MFA secrets are unreadable, and a dev fallback key would be used |
| `DATA_DIR` on a **persistent** volume | A database in `/tmp` is deleted by the next restart |
| `BACKUP_DIR` on a persistent volume | A backup beside an ephemeral database is not a backup |
| `COOKIE_SECURE=true` | Session cookies must never travel over plain HTTP |
| `CRON_SECRET` (≥32 chars) | The job endpoints are public URLs; this is their only credential |
| `MAIL_TRANSPORT=smtp` or `http` (+ its settings) | With no transport, password resets cannot reach anybody |
| `SEED_PASSWORD` ≠ the published demo default | Otherwise demo accounts ship with a known password |

Run `node --experimental-sqlite server/index.js` once and it prints every
missing item with the exact variable name, or starts. `/api/ready` returns the
same list for monitoring.

### 2. Minimal working set

```bash
# /etc/decision-layer.env   (chmod 600, owned by the service user)
NODE_ENV=production
PORT=4100
DATA_DIR=/var/lib/decisionlayer
BACKUP_DIR=/var/backups/decisionlayer
APP_ENCRYPTION_KEY=<32 bytes base64>
BACKUP_KEY=<32 bytes base64>          # optional: keeps backups on their own key
COOKIE_SECURE=true
PUBLIC_BASE_URL=https://decisions.example.com

SESSION_IDLE_TIMEOUT=1800
SESSION_ABSOLUTE_TIMEOUT=43200

CRON_SECRET=<32+ bytes hex>
MFA_REQUIRED_ROLES=admin,executive
STEP_UP_ACTIONS=export,purge,erasure

MAIL_TRANSPORT=smtp
MAIL_SMTP_HOST=smtp.eu.postmarkapp.com
MAIL_SMTP_PORT=587
MAIL_SMTP_USER=<server token id>
MAIL_SMTP_PASS=<server token>
MAIL_FROM=Decision Layer <no-reply@example.com>

METRICS_TOKEN=<random>
ERROR_WEBHOOK_URL=https://<your-sentry-or-glitchtip>/store/
LOG_LEVEL=info
```

Generate the secrets:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # APP_ENCRYPTION_KEY / BACKUP_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"      # CRON_SECRET / METRICS_TOKEN
```

### 3. Service + proxy

`ops/systemd/decision-layer.service` and `ops/Caddyfile` in this repository are
copy-paste starting points. The short version:

```bash
npm ci --omit=dev
node --experimental-sqlite server/index.js        # seeds nothing; migrations run on boot
```

Migrations run automatically at boot (`server/db.js`) and are idempotent — the
in-place upgrade path is exercised by `scripts/persistence-tests.js` and by the
database-readiness test recorded in `docs/TESTING.md`.

Caddy in front gives TLS, HTTP/2 and HSTS:

```
decisions.example.com {
  reverse_proxy 127.0.0.1:4100
  header Strict-Transport-Security "max-age=31536000; includeSubDomains"
}
```

### 4. Scheduled work

The app cannot schedule itself reliably (that was the serverless bug). Point a
timer at the job endpoints — `ops/crontab.example`:

```cron
*/5 * * * *  curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" https://decisions.example.com/api/jobs/scheduler/run
15 * * * *   curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" https://decisions.example.com/api/jobs/mail-retry/run
0 2 * * *    curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" https://decisions.example.com/api/jobs/retention/run
0 3 * * *    curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" https://decisions.example.com/api/jobs/backup/run
30 3 * * *   curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" https://decisions.example.com/api/jobs/housekeeping/run
```

Every run is recorded in `job_runs` and visible on **Admin → Operations** with
status, duration and error. Two schedulers firing at once do the work once.

### 5. Backups off the host

The backup job writes `AES-256-GCM` files plus a SHA-256 manifest into
`BACKUP_DIR`. Getting them *off the machine* is deliberately somebody else's
job, because that is the part that actually fails:

```bash
# any of these, on the same schedule, from BACKUP_DIR
rclone sync /var/backups/decisionlayer remote:decisionlayer-backups   # rclone, BSD-2
restic backup /var/backups/decisionlayer                              # restic, BSD-2
aws s3 sync /var/backups/decisionlayer s3://acme-backups --sse aws:kms # MinIO works too
```

Restore rehearsal (do this monthly, not in an incident):

```bash
node scripts/restore-backup.js /var/backups/decisionlayer/<file>.enc
```

`Admin → Operations → Verify` does the same check from the browser: decrypt,
compare the hash, open the copy as SQLite, count the rows.

### 6. Monitoring

- **Uptime**: poll `GET /api/ready` (200 = serving). Uptime Kuma (MIT) is enough.
- **Metrics**: scrape `GET /api/metrics` with `Authorization: Bearer $METRICS_TOKEN`
  (Prometheus text format). Alerts worth having on day one:
  `http_server_errors_total` increasing, `decision_layer_outbox_failed > 0`,
  `decision_layer_jobs_failed_24h > 0`, `decision_layer_storage_durable == 0`.
- **Errors**: `ERROR_WEBHOOK_URL` receives a JSON body with request id, route and
  stack — GlitchTip (MIT), self-hosted Sentry, or a Slack webhook.
- **Logs**: one JSON object per line on stdout. Ship with journald/Vector/Fluent Bit.

---

## B. Vercel (what the demo URL is)

`vercel.json` deploys `api/index.js` as one function; `server/paths.js` puts the
database in `/tmp`, seeds sample data on cold start and warns. That is fine for
showing the product and wrong for a customer, for three reasons the app does not
hide:

1. `/tmp` is per instance and per life — the database is recreated on cold start.
2. Two instances can serve two different databases at once.
3. Hobby-plan crons fire once a day, and `vercel.json` here deliberately
   declares **none** rather than pretend.

`/api/ready` on that deployment returns `prodReady: false` with the exact list.
See `docs/PRODUCTION-READINESS.md` for the full assessment.

---

## C. Postgres + horizontal scaling

Not built, and not claimed. `docs/ENTERPRISE.md` §1 describes what it takes: a
dialect-aware migration runner, a query inventory (the app uses `?` placeholders,
`VACUUM INTO`, `INSERT OR REPLACE`, SQLite date functions), and a test path that
can run the whole 1 300-check battery against a real server. This environment
cannot reach a Postgres instance, so the work would otherwise be unprovable —
and unprovable is exactly what this repository does not ship.

---

## First-day checklist

```
[ ] Boot guard passes: the process starts with NODE_ENV=production
[ ] /api/ready → ok: true, prodReady: true
[ ] Admin → Operations shows: storage durable, mail delivers, CRON_SECRET set
[ ] A password reset email arrives (use your own address)
[ ] The cron entries ran once each (Admin → Operations, all green)
[ ] A backup was taken AND verified (Operations → Verify)
[ ] rclone/restic is shipping that directory somewhere else
[ ] An uptime monitor watches /api/ready
[ ] ERROR_WEBHOOK_URL is wired to something a human reads
[ ] MFA_REQUIRED_ROLES includes admin, and your Admin has enrolled
[ ] Demo data is not present (the reseed script is for demos only)
```

## Connecting to external systems

All of these are configured per company under **Admin → Connections** (not in the
environment file), and each is described in full in
[`docs/INTEGRATIONS.md`](INTEGRATIONS.md):

| Connection | What to have ready | Job to schedule |
|---|---|---|
| Single sign-on (OIDC) | IdP application + the redirect URI `<PUBLIC_BASE_URL>/api/auth/sso/callback` | — |
| Offsite backups | An S3-compatible bucket and a key pair with write access | `offsite-upload` (daily) |
| Outbound webhooks | The receiver's URL (it stores the signing secret we show once) | `webhooks` (every 5 min) |
| Audit forwarding | The collector's HTTPS endpoint, optional shared secret | `audit-forward` (every 5 min) |
| Scheduled pulls | The CSV URL and an optional credential | `connectors` (every 15 min) |

`ops/crontab.example` already lists all four. Secrets for these live in the
database, encrypted with `APP_ENCRYPTION_KEY` — so **that key is now also part of
the disaster-recovery story**: without it a restored database cannot decrypt the
bucket credentials or the webhook secrets, and you must re-enter them.

Receivers on a private network need `ALLOW_PRIVATE_WEBHOOKS=true`; cloud metadata
addresses are refused regardless of that flag.
