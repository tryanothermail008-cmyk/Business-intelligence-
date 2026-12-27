'use strict';
/**
 * Retention, executed.
 *
 * The setting said "365 days" and nothing ever deleted anything, which is a
 * promise the software was not keeping. This module does two separate things,
 * and keeps them separate on purpose:
 *
 * 1. OPERATIONAL housekeeping (this file's `purge`): sessions, login attempts,
 *    expired tokens, delivered mail, stale drafts, finished job rows. These are
 *    records the system generated about itself. Safe to delete, and everybody
 *    expects them to expire.
 *
 * 2. BUSINESS data (an imported dataset, its findings, a case). That is the
 *    customer's data, it is never deleted by a timer, and removing it is the
 *    explicit erasure workflow in `erasePerson` / the dataset delete endpoint.
 *    A retention timer that silently deleted a company's ledger entries would
 *    be a catastrophe, not a feature.
 *
 * Every purge writes an audit entry with the counts, and can be dry-run first.
 */
const { getDb, nowIso } = require('./db');
const { audit } = require('./audit');

function daysAgo(days) {
  return new Date(Date.now() - days * 864e5).toISOString();
}

/** What the purge would remove, table by table. Pure read. */
function plan({ days = 90 } = {}) {
  const db = getDb();
  const cut = daysAgo(days);
  const items = [
    {
      table: 'sessions',
      why: 'sessions that were revoked or have expired',
      count: () => db.prepare(`SELECT COUNT(*) AS n FROM sessions
        WHERE revoked = 1 OR expires_at < ?`).get(cut).n,
      del: () => db.prepare(`DELETE FROM sessions WHERE revoked = 1 OR expires_at < ?`).run(cut).changes,
    },
    {
      table: 'login_attempts',
      why: 'sign-in attempts older than the window (they are kept to detect lockout abuse)',
      count: () => db.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ts < ?').get(cut).n,
      del: () => db.prepare('DELETE FROM login_attempts WHERE ts < ?').run(cut).changes,
    },
    {
      table: 'password_reset_tokens',
      why: 'reset links that were used or have expired',
      count: () => db.prepare(`SELECT COUNT(*) AS n FROM password_reset_tokens
        WHERE used_at IS NOT NULL OR expires_at < ?`).get(cut).n,
      del: () => db.prepare(`DELETE FROM password_reset_tokens
        WHERE used_at IS NOT NULL OR expires_at < ?`).run(cut).changes,
    },
    {
      table: 'invite_tokens',
      why: 'invitations that were used, revoked or have expired',
      count: () => db.prepare(`SELECT COUNT(*) AS n FROM invite_tokens
        WHERE used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < ?`).get(cut).n,
      del: () => db.prepare(`DELETE FROM invite_tokens
        WHERE used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < ?`).run(cut).changes,
    },
    {
      table: 'email_outbox',
      why: 'messages already sent (or abandoned) beyond the window',
      count: () => db.prepare(`SELECT COUNT(*) AS n FROM email_outbox
        WHERE status IN ('sent','logged') AND created_at < ?`).get(cut).n,
      del: () => db.prepare(`DELETE FROM email_outbox
        WHERE status IN ('sent','logged') AND created_at < ?`).run(cut).changes,
    },
    {
      table: 'user_drafts',
      why: 'unsaved drafts nobody came back to',
      count: () => db.prepare('SELECT COUNT(*) AS n FROM user_drafts WHERE updated_at < ?').get(cut).n,
      del: () => db.prepare('DELETE FROM user_drafts WHERE updated_at < ?').run(cut).changes,
    },
    {
      table: 'job_runs',
      why: 'job history beyond the window (the newest run of each job is kept)',
      count: () => db.prepare('SELECT COUNT(*) AS n FROM job_runs WHERE started_at < ?').get(cut).n,
      del: () => db.prepare(`DELETE FROM job_runs WHERE started_at < ? AND id NOT IN (
        SELECT MAX(id) FROM job_runs GROUP BY job
      )`).run(cut).changes,
    },
    {
      table: 'mfa_recovery_codes',
      why: 'recovery codes that were used',
      count: () => db.prepare('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE used_at IS NOT NULL AND used_at < ?').get(cut).n,
      del: () => db.prepare('DELETE FROM mfa_recovery_codes WHERE used_at IS NOT NULL AND used_at < ?').run(cut).changes,
    },
  ];
  return items.map(i => ({ table: i.table, why: i.why, count: i.count() }));
}

/** Execute the purge. Returns what was actually deleted. */
function purge({ days = 90, dryRun = false, actor = null, trigger = 'job' } = {}) {
  const db = getDb();
  const cut = daysAgo(days);
  const before = plan({ days });
  if (dryRun) return { dryRun: true, days, wouldDelete: before, deleted: 0 };

  const results = [];
  let deleted = 0;
  const statements = [
    ['sessions', `DELETE FROM sessions WHERE revoked = 1 OR expires_at < ?`],
    ['login_attempts', `DELETE FROM login_attempts WHERE ts < ?`],
    ['password_reset_tokens', `DELETE FROM password_reset_tokens WHERE used_at IS NOT NULL OR expires_at < ?`],
    ['invite_tokens', `DELETE FROM invite_tokens WHERE used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < ?`],
    ['email_outbox', `DELETE FROM email_outbox WHERE status IN ('sent','logged') AND created_at < ?`],
    ['user_drafts', `DELETE FROM user_drafts WHERE updated_at < ?`],
    ['mfa_recovery_codes', `DELETE FROM mfa_recovery_codes WHERE used_at IS NOT NULL AND used_at < ?`],
  ];
  for (const [table, sql] of statements) {
    try {
      const n = db.prepare(sql).run(cut).changes;
      results.push({ table, deleted: n });
      deleted += n;
    } catch (e) {
      results.push({ table, deleted: 0, error: e.message });
    }
  }
  try {
    const n = db.prepare(`DELETE FROM job_runs WHERE started_at < ? AND id NOT IN (
      SELECT MAX(id) FROM job_runs GROUP BY job
    )`).run(cut).changes;
    results.push({ table: 'job_runs', deleted: n });
    deleted += n;
  } catch (e) { results.push({ table: 'job_runs', deleted: 0, error: e.message }); }

  // The audit trail is never purged: it is the record that this happened.
  const companyId = actor ? actor.companyId : (db.prepare('SELECT id FROM companies ORDER BY id LIMIT 1').get() || {}).id;
  if (companyId) {
    audit({
      companyId,
      userId: actor ? actor.id : null,
      action: 'admin.retention.purged',
      entityType: 'retention',
      entityId: null,
      ip: null,
      detail: { days, trigger, deleted, tables: results.filter(r => r.deleted).map(r => `${r.table}:${r.deleted}`) },
    });
  }
  return { dryRun: false, days, deleted, results, before, at: nowIso() };
}

/**
 * Erasure of one person (GDPR-style right to be forgotten), inside one tenant.
 *
 * What is removed: the identity (name, address, password, second factor,
 * recovery codes), their sessions, their drafts, their live invitations.
 * What is kept: the audit log and the Decision Ledger, with the row anonymised
 * to "Erased person #<id>" - a company must be able to show who approved a
 * payment long after somebody has left, and the ledger cannot be rewritten.
 */
function erasePerson(actor, userId, { confirmEmail } = {}) {
  const db = getDb();
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND company_id = ?').get(userId, actor.companyId);
  if (!u) return { error: 'No such person in your company.', status: 404 };
  if (u.id === actor.id) return { error: 'You cannot erase your own account. Ask another Admin.', status: 400 };
  if (!confirmEmail || String(confirmEmail).toLowerCase() !== String(u.email).toLowerCase()) {
    return { error: 'Type the person’s exact email address to confirm.', status: 400, confirmRequired: true };
  }
  const admins = db.prepare(`SELECT COUNT(*) AS n FROM users
    WHERE company_id = ? AND role = 'admin' AND status = 'active' AND id != ?`).get(actor.companyId, u.id).n;
  if (u.role === 'admin' && admins === 0) {
    return { error: 'That is the last Admin. Promote somebody else first, or the company would be locked out.', status: 400 };
  }
  const ts = nowIso();
  const counts = {};
  const run = (label, sql, ...args) => {
    try { counts[label] = db.prepare(sql).run(...args).changes; } catch (e) { counts[label] = 0; }
  };
  run('sessions', 'UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
  run('drafts', 'DELETE FROM user_drafts WHERE user_id = ?', u.id);
  run('recoveryCodes', 'DELETE FROM mfa_recovery_codes WHERE user_id = ?', u.id);
  run('passwordHistory', 'DELETE FROM password_history WHERE user_id = ?', u.id);
  run('inviteTokens', 'DELETE FROM invite_tokens WHERE email = ? AND company_id = ?', u.email, actor.companyId);
  db.prepare(`UPDATE users SET
      email = ?, name = ?, password_hash = ?, mfa_secret_enc = NULL, mfa_enabled = 0,
      status = 'disabled', must_change_password = 1, erased_at = ?, language = 'en'
    WHERE id = ?`).run(
    `erased-${u.id}@removed.invalid`,
    `Erased person #${u.id}`,
    // A hash nobody can satisfy: the account cannot be signed into again.
    'ERASED-' + require('crypto').randomBytes(24).toString('hex'),
    ts,
    u.id
  );
  audit({
    companyId: actor.companyId, userId: actor.id,
    action: 'privacy.person_erased', entityType: 'user', entityId: u.id, ip: null,
    detail: { counts, keptAudit: true, note: 'Audit rows kept and attributed to the erased id; ledger untouched.' },
  });
  return {
    ok: true,
    erasedUserId: u.id,
    what: {
      removed: ['name', 'email address', 'password', 'second factor', 'recovery codes', 'drafts', 'live invitations'],
      kept: ['audit log entries (attributed to the erased id)', 'the Decision Ledger', 'cases and comments they authored, now shown as Erased person #' + u.id],
    },
    counts,
    message: 'The person can no longer sign in and their identity is gone from the account. What they approved stays in the ledger, as it must.',
  };
}

module.exports = { plan, purge, erasePerson, daysAgo };
