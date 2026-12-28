'use strict';
/**
 * Background work, runnable from anywhere.
 *
 * The old scheduler was a setInterval inside the web process: correct on a VM,
 * silently absent on a serverless host. Jobs are now named, claimed, recorded
 * and invoked over HTTP by whichever scheduler the deployment has (platform
 * cron, systemd timer, cron + curl), so "the digest never fires" cannot happen
 * without leaving a failed row behind.
 *
 * Guarantees:
 *  - a job cannot run twice at once (the claim is a row, not a variable);
 *  - every run is recorded with trigger, actor, duration, status and detail;
 *  - a throw becomes status='failed' with the message, never a silent gap;
 *  - claims older than 30 minutes are treated as abandoned and closed out.
 */
const { getDb, nowIso } = require('./db');
const { buildConfig } = require('./config');

const STALE_CLAIM_MS = 30 * 60 * 1000;

const JOBS = {
  scheduler: {
    description: 'Run every scheduled digest that is due (alerts are evaluated live on request).',
    run: async () => {
      const { tick } = require('./scheduler');
      const results = await tick();
      return {
        status: results.length ? 'ok' : 'skipped',
        detail: { due: results.length, ran: results.map(r => ({ outboxId: r.outboxId, subject: r.subject })) },
      };
    },
  },

  retention: {
    description: 'Delete operational records past their window (sessions, tokens, sent mail, stale drafts). Business data is never deleted by this job.',
    run: async ({ options }) => {
      const { purge } = require('./retention');
      const cfg = buildConfig();
      const days = options.days || cfg.jobs.operationalRetentionDays;
      const result = purge({ days, dryRun: !!options.dryRun, trigger: options.trigger || 'job', actor: options.actor || null });
      return {
        status: result.deleted === 0 ? 'skipped' : 'ok',
        detail: { days, deleted: result.deleted, dryRun: !!options.dryRun, tables: result.results || result.wouldDelete },
      };
    },
  },

  backup: {
    description: 'Write an encrypted, hash-verified backup (off unless BACKUP_JOB_ENABLED=true and BACKUP_DIR is durable).',
    run: async ({ options }) => {
      const cfg = buildConfig();
      if (!cfg.jobs.backupEnabled) {
        return { status: 'skipped', detail: { reason: 'BACKUP_JOB_ENABLED is false' } };
      }
      const { createBackup } = require('./backups');
      const b = createBackup({ companyId: options.companyId || 1, userId: options.actor ? options.actor.id : null, label: 'job' });
      return { status: 'ok', detail: { filename: b.filename, sizeBytes: b.sizeBytes, encrypted: b.encrypted, sha256: b.sha256 } };
    },
  },

  'mail-retry': {
    description: 'Re-attempt messages a transport refused, up to MAIL_MAX_ATTEMPTS.',
    run: async () => {
      const mailer = require('./mailer');
      const rows = mailer.pendingRetries(20);
      const results = [];
      for (const r of rows) {
        // eslint-disable-next-line no-await-in-loop
        const out = await mailer.retry(r.id);
        results.push({ id: r.id, ok: out.ok, status: out.status });
      }
      const sent = results.filter(r => r.ok).length;
      return {
        status: rows.length === 0 ? 'skipped' : 'ok',
        detail: { attempted: rows.length, sent, failed: rows.length - sent, results },
      };
    },
  },

  webhooks: {
    description: 'Deliver queued webhook events, retrying with backoff; give up after 5 attempts and audit it.',
    run: async () => {
      const webhooks = require('./webhooks');
      const db = getDb();
      const out = await webhooks.flush(50);
      const stuck = db.prepare(`SELECT count(*) c FROM webhook_deliveries WHERE status IN ('pending','failed')`).get().c;
      return {
        status: out.attempted === 0 && !stuck ? 'skipped' : 'ok',
        detail: { ...out, stillQueued: stuck, endpoints: db.prepare('SELECT count(*) c FROM webhook_endpoints WHERE enabled = 1').get().c },
      };
    },
  },

  connectors: {
    description: 'Pull every connector whose cadence is due (CSV over HTTPS into a reviewable dataset), one at a time.',
    run: async () => {
      const db = getDb();
      const { runPull } = require('./connectors');
      const now = nowIso();
      const due = db.prepare(`
        SELECT * FROM connectors
        WHERE enabled = 1 AND COALESCE(sync_minutes, 0) > 0
          AND (next_sync_at IS NULL OR next_sync_at <= ?)
        ORDER BY next_sync_at LIMIT 5
      `).all(now);
      const results = [];
      for (const c of due) {
        // eslint-disable-next-line no-await-in-loop
        const out = await runPull(c, null, 'job');
        db.prepare('UPDATE connectors SET next_sync_at = ? WHERE id = ?')
          .run(new Date(Date.now() + c.sync_minutes * 60000).toISOString(), c.id);
        results.push({ id: c.id, name: c.name, ok: !!out.ok, rows: out.rows || 0, error: out.error || null });
      }
      return {
        status: due.length === 0 ? 'skipped' : (results.some(r => !r.ok) ? 'failed' : 'ok'),
        detail: { due: due.length, results },
      };
    },
  },

  'offsite-upload': {
    description: 'Create today\'s encrypted backup and upload it to the company\'s S3-compatible destination (skips without one).',
    run: async ({ options }) => {
      const db = getDb();
      const rows = db.prepare('SELECT company_id FROM offsite_config WHERE enabled = 1').all();
      if (!rows.length) return { status: 'skipped', detail: { reason: 'no offsite destination configured' } };
      const { createBackup } = require('./backups');
      const offsite = require('./offsite');
      const results = [];
      for (const r of rows) {
        // eslint-disable-next-line no-await-in-loop
        const b = createBackup({ companyId: r.company_id, userId: options.actor ? options.actor.id : null, label: 'offsite' });
        // eslint-disable-next-line no-await-in-loop
        const up = await offsite.uploadBackup(r.company_id, options.actor || null, { file: b.path || b.file, manifestFile: (b.path || b.file) + '.json' });
        results.push({ companyId: r.company_id, backup: b.filename, uploaded: !!up.ok, location: up.location || null, error: up.error || null });
      }
      return { status: results.every(r => r.uploaded) ? 'ok' : 'failed', detail: { uploaded: results.filter(r => r.uploaded).length, results } };
    },
  },

  'audit-forward': {
    description: 'Push new audit rows (NDJSON, signed) to each configured SIEM collector, resuming from a cursor.',
    run: async () => {
      const auditforward = require('./auditforward');
      const out = await auditforward.run();
      return {
        status: out.targets === 0 ? 'skipped' : (out.results.some(r => r.status === 'failed') ? 'failed' : 'ok'),
        detail: out,
      };
    },
  },

  housekeeping: {
    description: 'Close abandoned job claims and drop job history older than 30 days.',
    run: async () => {
      const db = getDb();
      const stale = db.prepare(`UPDATE job_runs SET status='failed', finished_at = ?, error = COALESCE(error,'abandoned: no finish recorded')
        WHERE status='running' AND started_at < ?`).run(nowIso(), new Date(Date.now() - STALE_CLAIM_MS).toISOString()).changes;
      const old = db.prepare(`DELETE FROM job_runs WHERE started_at < ? AND id NOT IN (SELECT MAX(id) FROM job_runs GROUP BY job)`)
        .run(new Date(Date.now() - 30 * 864e5).toISOString()).changes;
      return { status: stale || old ? 'ok' : 'skipped', detail: { abandonedClaimsClosed: stale, rowsPruned: old } };
    },
  },
};

function jobNames() {
  return Object.keys(JOBS);
}

function claim(job, { trigger = 'manual', actor = null } = {}) {
  const db = getDb();
  const now = new Date();
  db.prepare(`UPDATE job_runs SET status='failed', finished_at = ?, error = COALESCE(error,'abandoned: no finish recorded')
    WHERE job = ? AND status='running' AND started_at < ?`)
    .run(now.toISOString(), job, new Date(now.getTime() - STALE_CLAIM_MS).toISOString());
  const running = db.prepare(`SELECT id, started_at FROM job_runs WHERE job = ? AND status='running' ORDER BY id DESC LIMIT 1`).get(job);
  if (running) return { claimed: false, running };
  const info = db.prepare(`
    INSERT INTO job_runs (job, started_at, status, trigger, actor) VALUES (?,?, 'running', ?, ?)
  `).run(job, now.toISOString(), trigger, actor ? String(actor) : null);
  return { claimed: true, id: Number(info.lastInsertRowid) };
}

/**
 * Run one job by name. Never throws: the failure is the return value, and it is
 * also a row in job_runs.
 */
async function runJob(name, { trigger = 'manual', actor = null, options = {} } = {}) {
  const db = getDb();
  const def = JOBS[name];
  if (!def) return { ok: false, error: `Unknown job "${name}". Known jobs: ${jobNames().join(', ')}`, status: 404 };

  const c = claim(name, { trigger, actor });
  if (!c.claimed) {
    return {
      ok: true, skipped: true, job: name, status: 'skipped',
      message: `Already running since ${c.running.started_at}; this call did nothing rather than duplicate the work.`,
    };
  }

  const started = Date.now();
  try {
    const out = (await def.run({ options, actor })) || { status: 'ok' };
    const durationMs = Date.now() - started;
    db.prepare(`UPDATE job_runs SET status = ?, finished_at = ?, duration_ms = ?, detail = ? WHERE id = ?`)
      .run(out.status || 'ok', nowIso(), durationMs, JSON.stringify(out.detail || {}).slice(0, 4000), c.id);
    return { ok: true, job: name, runId: c.id, status: out.status || 'ok', durationMs, detail: out.detail || {} };
  } catch (e) {
    const durationMs = Date.now() - started;
    db.prepare(`UPDATE job_runs SET status='failed', finished_at = ?, duration_ms = ?, error = ? WHERE id = ?`)
      .run(nowIso(), durationMs, String(e.message || e).slice(0, 1000), c.id);
    console.error(`[jobs] ${name} failed:`, e.message);
    return { ok: false, job: name, runId: c.id, status: 'failed', durationMs, error: String(e.message || e) };
  }
}

function recentRuns(limit = 20, job = null) {
  const db = getDb();
  const rows = job
    ? db.prepare('SELECT * FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT ?').all(job, limit)
    : db.prepare('SELECT * FROM job_runs ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(r => ({
    id: r.id, job: r.job, status: r.status, trigger: r.trigger, actor: r.actor,
    startedAt: r.started_at, finishedAt: r.finished_at, durationMs: r.duration_ms,
    detail: safeJson(r.detail), error: r.error,
  }));
}

function lastRunOf(job) {
  const row = getDb().prepare('SELECT * FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT 1').get(job);
  if (!row) return null;
  return {
    id: row.id, status: row.status, startedAt: row.started_at, finishedAt: row.finished_at,
    durationMs: row.duration_ms, error: row.error, detail: safeJson(row.detail), trigger: row.trigger,
  };
}

function safeJson(s) {
  try { return s ? JSON.parse(s) : null; } catch (e) { return { raw: s }; }
}

/** Descriptions + last run, for the Admin screen and for /api/jobs. */
function catalogue() {
  return jobNames().map(name => ({
    name,
    description: JOBS[name].description,
    last: lastRunOf(name),
  }));
}

module.exports = { JOBS, jobNames, runJob, recentRuns, lastRunOf, catalogue, claim, STALE_CLAIM_MS };
