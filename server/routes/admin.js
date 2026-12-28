'use strict';
/**
 * Admin area: users & roles, metric definitions (one per name),
 * security settings, tamper-check audit log, backups, retention, FX rates.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { getDb, nowIso, DB_PATH } = require('../db');
const { audit, verifyChain, listAudit } = require('../audit');
const { requireAuth, requireRole, ROLES, ROLE_LABELS, roleMatrix } = require('../rbac');
const cryptoMod = require('../crypto');
const { checkPasswordPolicy, revokeAllSessions, verifyStepUp, issueTemporaryPassword } = require('../auth');
const { deviceLabel, ipLabel, secondsBetween } = require('../device');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

/* ---------------- role & access matrix (single source of truth) ---------------- */
router.get('/roles', (req, res) => {
  res.json(roleMatrix());
});

/* ---------------- users ---------------- */

router.get('/users', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, email, name, role, business_unit, status, mfa_enabled,
           must_change_password, last_login_at, created_at
    FROM users WHERE company_id = ? ORDER BY id
  `).all(req.user.companyId);
  res.json({
    users: rows.map(r => ({
      id: r.id, email: r.email, name: r.name, role: r.role,
      roleLabel: ROLE_LABELS[r.role], businessUnit: r.business_unit,
      status: r.status, mfaEnabled: !!r.mfa_enabled,
      mustChangePassword: !!r.must_change_password,
      lastLoginAt: r.last_login_at, createdAt: r.created_at,
    })),
    roles: ROLES.map(r => ({ id: r, label: ROLE_LABELS[r] })),
  });
});

router.post('/users', (req, res) => {
  const db = getDb();
  const { email, name, role, businessUnit, password } = req.body || {};
  if (!email || !name || !role) return res.status(400).json({ error: 'Email, name and role are required.' });
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role.' });
  if (role === 'department' && !businessUnit) {
    return res.status(400).json({ error: 'Department users need an assigned business unit.' });
  }
  const emailNorm = String(email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailNorm)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  const exists = db.prepare('SELECT id FROM users WHERE company_id = ? AND email = ?')
    .get(req.user.companyId, emailNorm);
  if (exists) return res.status(409).json({ error: 'A user with that email already exists.' });

  const pw = password || (require('crypto').randomBytes(9).toString('base64url') + 'Aa1!');
  const problems = checkPasswordPolicy(pw);
  if (password && problems.length) {
    return res.status(400).json({ error: 'Password needs ' + problems.join(', ') + '.' });
  }
  const ts = nowIso();
  const info = db.prepare(`
    INSERT INTO users (company_id, email, name, role, business_unit, password_hash,
      must_change_password, created_at)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(req.user.companyId, emailNorm, String(name).trim(), role,
    role === 'department' ? String(businessUnit).trim() : null,
    cryptoMod.hashPassword(pw), password ? 0 : 1, ts);
  const userId = Number(info.lastInsertRowid);

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.user.created',
    entityType: 'user', entityId: userId, ip: null,
    detail: { email: emailNorm, role, businessUnit: businessUnit || null },
  });
  res.status(201).json({
    ok: true, id: userId,
    // Returned once, only to the admin, so they can pass it on securely.
    temporaryPassword: password ? null : pw,
    message: password
      ? 'User created.'
      : 'User created. Share this one-time password securely; the user must change it at first sign-in.',
  });
});

router.put('/users/:id', (req, res) => {
  const db = getDb();
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!u) return res.status(404).json({ error: 'User not found.' });
  const { name, role, businessUnit, status, password } = req.body || {};

  if (u.id === req.user.id && status === 'disabled') {
    return res.status(400).json({ error: 'You cannot disable your own account.' });
  }
  // A company must always keep one working Admin. Losing the last one is not
  // recoverable from inside the app, so the change is refused rather than
  // performed and apologised for.
  const losesAdmin = u.role === 'admin' && ((role && role !== 'admin') || status === 'disabled');
  if (losesAdmin) {
    const others = db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE company_id = ? AND role = 'admin' AND status = 'active' AND id <> ?"
    ).get(req.user.companyId, u.id).n;
    if (others === 0) {
      return res.status(400).json({
        error: 'This is the only active Admin. Make somebody else an Admin first - otherwise nobody could administer this company.',
      });
    }
  }
  if (role && !ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role.' });
  const newRole = role || u.role;
  if (newRole === 'department' && !(businessUnit || u.business_unit)) {
    return res.status(400).json({ error: 'Department users need an assigned business unit.' });
  }
  if (status && !['active', 'disabled'].includes(status)) {
    return res.status(400).json({ error: 'Unknown status.' });
  }

  db.prepare(`
    UPDATE users SET name = ?, role = ?, business_unit = ?, status = ? WHERE id = ?
  `).run(
    name ? String(name).trim() : u.name,
    newRole,
    newRole === 'department' ? String(businessUnit || u.business_unit).trim() : null,
    status || u.status,
    u.id
  );
  if (status === 'disabled') revokeAllSessions(u.id);

  let tempPassword = null;
  if (password) {
    const problems = checkPasswordPolicy(password);
    if (problems.length) return res.status(400).json({ error: 'Password needs ' + problems.join(', ') + '.' });
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
      .run(cryptoMod.hashPassword(password), u.id);
    revokeAllSessions(u.id);
    tempPassword = password;
  }

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.user.updated',
    entityType: 'user', entityId: u.id, ip: null,
    detail: { name, role: newRole, businessUnit, status, passwordReset: !!password },
  });
  res.json({
    ok: true, temporaryPassword: tempPassword,
    message: password ? 'Password reset. All their sessions were signed out.' : 'User updated.',
  });
});

/* ---------------- metric definitions (one per metric) ---------------- */

router.get('/metrics', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT m.*, u.name AS created_by_name FROM metric_definitions m
    LEFT JOIN users u ON u.id = m.created_by
    WHERE m.company_id = ? ORDER BY m.name
  `).all(req.user.companyId);
  res.json({
    metrics: rows.map(r => ({
      id: r.id, name: r.name, description: r.description,
      formulaNote: r.formula_note, owner: r.owner,
      createdBy: r.created_by_name, createdAt: r.created_at, updatedAt: r.updated_at,
    })),
  });
});

router.post('/metrics', (req, res) => {
  const db = getDb();
  const { name, description, formulaNote, owner } = req.body || {};
  if (!name || !description || !formulaNote) {
    return res.status(400).json({ error: 'Name, description and formula are all required - one clear definition per metric.' });
  }
  const cleanName = String(name).trim();
  if (cleanName.length < 3) return res.status(400).json({ error: 'Metric name is too short.' });
  const dup = db.prepare('SELECT id FROM metric_definitions WHERE company_id = ? AND LOWER(name) = LOWER(?)')
    .get(req.user.companyId, cleanName);
  if (dup) {
    return res.status(409).json({
      error: `"${cleanName}" already has a definition. Edit the existing one instead - one definition per metric.`,
      existingId: dup.id,
    });
  }
  const ts = nowIso();
  const info = db.prepare(`
    INSERT INTO metric_definitions (company_id, name, description, formula_note, owner, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(req.user.companyId, cleanName, String(description).trim(),
    String(formulaNote).trim(), owner ? String(owner).trim() : null,
    req.user.id, ts, ts);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.metric.created',
    entityType: 'metric', entityId: Number(info.lastInsertRowid), ip: null,
    detail: { name: cleanName },
  });
  res.status(201).json({ ok: true, id: Number(info.lastInsertRowid) });
});

router.put('/metrics/:id', (req, res) => {
  const db = getDb();
  const m = db.prepare('SELECT * FROM metric_definitions WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!m) return res.status(404).json({ error: 'Metric not found.' });
  const { name, description, formulaNote, owner } = req.body || {};
  const cleanName = (name || m.name).trim();
  const dup = db.prepare('SELECT id FROM metric_definitions WHERE company_id = ? AND LOWER(name) = LOWER(?) AND id != ?')
    .get(req.user.companyId, cleanName, m.id);
  if (dup) return res.status(409).json({ error: 'Another metric already uses that name - one definition per metric.' });
  db.prepare(`
    UPDATE metric_definitions SET name = ?, description = ?, formula_note = ?, owner = ?, updated_at = ?
    WHERE id = ?
  `).run(cleanName, String(description || m.description).trim(),
    String(formulaNote || m.formula_note).trim(),
    owner !== undefined ? (owner || null) : m.owner, nowIso(), m.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.metric.updated',
    entityType: 'metric', entityId: m.id, ip: null, detail: { name: cleanName },
  });
  res.json({ ok: true });
});

router.delete('/metrics/:id', (req, res) => {
  const db = getDb();
  const m = db.prepare('SELECT * FROM metric_definitions WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!m) return res.status(404).json({ error: 'Metric not found.' });
  db.prepare('DELETE FROM metric_definitions WHERE id = ?').run(m.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.metric.deleted',
    entityType: 'metric', entityId: m.id, ip: null, detail: { name: m.name },
  });
  res.json({ ok: true, message: `Definition for "${m.name}" removed.` });
});

/* ---------------- audit log ---------------- */

router.get('/audit', (req, res) => {
  const { limit, offset, action } = req.query;
  const result = listAudit(req.user.companyId, {
    limit: Math.min(500, parseInt(limit || '100', 10)),
    offset: parseInt(offset || '0', 10),
    action: action || null,
  });
  res.json(result);
});

router.post('/audit/verify', (req, res) => {
  const result = verifyChain(req.user.companyId);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.audit.verified',
    entityType: 'audit', entityId: null, ip: null, detail: result,
  });
  res.json({
    ...result,
    message: result.ok
      ? `Verified ${result.checked.toLocaleString()} entries. The chain is intact - no entry has been altered or removed.`
      : `Tamper detected at entry #${result.brokenAt}: ${result.reason}.`,
  });
});

/* ---------------- security settings (read + limited write) ---------------- */

router.get('/security', (req, res) => {
  const db = getDb();
  const settings = {};
  for (const r of db.prepare('SELECT key, value FROM settings WHERE company_id = ?').all(req.user.companyId)) {
    settings[r.key] = r.value;
  }
  const cid = req.user.companyId;
  const sessions = activeSessions(cid, req.session && req.session.id);

  /* --- the check-up: one row per control, each with a plain verdict --- */
  const nowTs = nowIso();
  const admins = db.prepare("SELECT id, name, mfa_enabled FROM users WHERE company_id = ? AND role = 'admin' AND status = 'active'").all(cid);
  const adminsNoMfa = admins.filter(a => !a.mfa_enabled);
  const locked = db.prepare('SELECT COUNT(*) AS n FROM users WHERE company_id = ? AND locked_until IS NOT NULL AND locked_until > ?').get(cid, nowTs).n;
  const failed24 = db.prepare(`
    SELECT COUNT(*) AS n FROM audit_log
    WHERE company_id = ? AND action = 'auth.login.failed' AND ts >= ?
  `).get(cid, new Date(Date.now() - 86400000).toISOString()).n;
  let chain = { ok: true, checked: 0 };
  try { chain = verifyChain(cid); } catch (e) { chain = { ok: false, checked: 0, reason: e.message }; }
  const lastBackup = (() => {
    try {
      const dir = require('../paths').BACKUP_DIR;
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.db'))
        .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      return files.length ? { file: files[0].f, ageDays: Math.floor((Date.now() - files[0].t) / 86400000) } : null;
    } catch (e) { return null; }
  })();
  const disabledRules = db.prepare('SELECT COUNT(*) AS n FROM alert_rules WHERE company_id = ? AND enabled = 0').get(cid).n;
  const retention = parseInt(settings.retention_days || '365', 10);

  const checkup = [
    {
      key: 'sessions',
      label: 'Sign-in sessions',
      status: sessions.length ? 'ok' : 'info',
      value: `${sessions.length} active on ${new Set(sessions.map(x => x.userId)).size} account(s)`,
      detail: sessions.length
        ? `Every session can be ended from this page. They expire on their own after ${Math.round(IDLE_S() / 60)} idle minutes.`
        : 'Nobody is signed in right now.',
      href: '#/admin/security',
    },
    {
      key: 'mfa',
      label: 'Second check on admin accounts',
      status: adminsNoMfa.length ? 'warn' : 'ok',
      value: adminsNoMfa.length
        ? `${adminsNoMfa.length} of ${admins.length} admin(s) without it`
        : `all ${admins.length} admin(s) have it on`,
      detail: adminsNoMfa.length
        ? `Ask ${adminsNoMfa.map(a => a.name).join(', ')} to turn on the extra sign-in check under Profile & security.`
        : 'Every admin has to enter a 6-digit code as well as a password.',
      href: '#/admin/users',
    },
    {
      key: 'lockout',
      label: 'Locked accounts',
      status: locked ? 'warn' : 'ok',
      value: locked ? `${locked} locked right now` : 'none locked',
      detail: locked
        ? 'They unlock themselves; an admin can also reset the sign-in count.'
        : `Accounts lock after ${parseInt(process.env.MAX_LOGIN_ATTEMPTS || '5', 10)} wrong passwords.`,
      href: '#/admin/users',
    },
    {
      key: 'failed',
      label: 'Failed sign-ins (24h)',
      status: failed24 > 10 ? 'warn' : 'ok',
      value: `${failed24} in the last 24 hours`,
      detail: failed24 > 10
        ? 'That is a lot. Look at the audit log for the addresses involved.'
        : 'Normal level of mistyped passwords.',
      href: '#/admin/audit',
    },
    {
      key: 'audit',
      label: 'Audit chain',
      status: chain.ok ? 'ok' : 'fail',
      value: chain.ok ? `${chain.checked} entries, chain intact` : `broken at entry ${chain.brokenAt}`,
      detail: chain.ok
        ? 'Each entry carries the hash of the one before it, so edits are detectable.'
        : `Reason: ${chain.reason || 'hash mismatch'}. Export the log before changing anything.`,
      href: '#/admin/audit',
    },
    {
      key: 'backup',
      label: 'Backups',
      status: !lastBackup ? 'warn' : lastBackup.ageDays > 7 ? 'warn' : 'ok',
      value: lastBackup ? `newest is ${lastBackup.ageDays} day(s) old` : 'none yet',
      detail: lastBackup
        ? 'Restores are proved by npm run restore-test against a real backup.'
        : 'Create one from this page before importing or deleting data.',
      href: '#/admin/security',
    },
    {
      key: 'retention',
      label: 'Data retention',
      status: retention >= 30 ? 'ok' : 'warn',
      value: `${retention} days`,
      detail: 'Documents how long imported rows are kept. Deleted means deleted.',
      href: '#/admin/security',
    },
    {
      key: 'alerts',
      label: 'Alert rules switched off',
      status: disabledRules ? 'info' : 'ok',
      value: disabledRules ? `${disabledRules} switched off` : 'all on',
      detail: disabledRules
        ? 'A switched-off rule never fires. That is a choice, not a fault - but know that you made it.'
        : 'Every rule is watching.',
      href: '#/alerts',
    },
  ];

  res.json({
    checkup,
    sessionsSummary: {
      active: sessions.length,
      people: new Set(sessions.map(x => x.userId)).size,
      withoutMfa: sessions.filter(x => !x.mfaEnabled).length,
    },
    sessionIdleTimeoutSeconds: parseInt(process.env.SESSION_IDLE_TIMEOUT || '1800', 10),
    sessionAbsoluteTimeoutSeconds: parseInt(process.env.SESSION_ABSOLUTE_TIMEOUT || '43200', 10),
    maxLoginAttempts: parseInt(process.env.MAX_LOGIN_ATTEMPTS || '5', 10),
    loginLockoutSeconds: parseInt(process.env.LOGIN_LOCKOUT_SECONDS || '900', 10),
    maxUploadMb: parseInt(process.env.MAX_UPLOAD_MB || '25', 10),
    passwordPolicy: 'At least 10 characters with upper, lower, number and symbol.',
    mfa: 'Available for every user (TOTP). SSO is planned for a later phase.',
    encryption: 'TLS in transit; AES-256-GCM at rest for sensitive fields (MFA secrets, tokens).',
    training: 'Customer data is never used for model training. Uploaded file text is treated as data, never as instructions.',
    retentionDays: settings.retention_days || '365',
    settings,
  });
});

/* ---------------- security check-up: sessions & devices (Step 7) ---------------- */

const IDLE_S = () => parseInt(process.env.SESSION_IDLE_TIMEOUT || '1800', 10);
const ABS_S = () => parseInt(process.env.SESSION_ABSOLUTE_TIMEOUT || '43200', 10);

/** Active, non-revoked sessions for this company only, ready for the screen. */
function activeSessions(companyId, currentSessionId) {
  const db = getDb();
  const now = nowIso();
  const idleCutoff = new Date(Date.now() - IDLE_S() * 1000).toISOString();
  const rows = db.prepare(`
    SELECT s.id, s.user_id, s.created_at, s.last_seen, s.expires_at, s.mfa_pending,
           s.ip, s.user_agent, s.revoked,
           u.name, u.email, u.role, u.mfa_enabled, u.status AS user_status
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE u.company_id = ?
    ORDER BY s.last_seen DESC, s.id DESC
    LIMIT 200
  `).all(companyId);

  const active = rows.filter(r => !r.revoked && r.expires_at > now && r.last_seen > idleCutoff);
  return active.map(r => ({
    id: r.id,
    userId: r.user_id,
    name: r.name,
    email: r.email,
    role: r.role,
    device: deviceLabel(r.user_agent),
    userAgent: String(r.user_agent || '').slice(0, 160),
    ip: ipLabel(r.ip),
    signedInAt: r.created_at,
    lastSeenAt: r.last_seen,
    idleMinutes: Math.round((secondsBetween(r.last_seen, now) || 0) / 60),
    mfaPending: !!r.mfa_pending,
    mfaEnabled: !!r.mfa_enabled,
    current: Number(r.id) === Number(currentSessionId),
  }));
}

router.get('/security/sessions', (req, res) => {
  const db = getDb();
  const sessions = activeSessions(req.user.companyId, req.session && req.session.id);
  const locked = db.prepare(`
    SELECT COUNT(*) AS n FROM users
    WHERE company_id = ? AND locked_until IS NOT NULL AND locked_until > ?
  `).get(req.user.companyId, nowIso()).n;

  res.json({
    sessions,
    summary: {
      active: sessions.length,
      people: new Set(sessions.map(s => s.userId)).size,
      devices: new Set(sessions.map(s => s.device)).size,
      withoutMfa: sessions.filter(s => !s.mfaEnabled).length,
      lockedAccounts: locked,
    },
    idleTimeoutSeconds: IDLE_S(),
    absoluteTimeoutSeconds: ABS_S(),
    notes: [
      'The device name is the browser\'s own self-reported name, not proof of identity - it can be spoofed, so treat it as a hint.',
      'An address on this machine or a private network is labelled as such rather than shown as a number.',
      `Sessions end themselves after ${Math.round(IDLE_S() / 60)} minutes without use, and in any case after ${Math.round(ABS_S() / 3600)} hours.`,
      'Revoking ends that person\'s session immediately on their next request; it is written to the audit log.',
    ],
  });
});

router.post('/security/sessions/:id/revoke', (req, res) => {
  const db = getDb();
  // Company scope is enforced by the join: another tenant's session is a 404.
  const row = db.prepare(`
    SELECT s.id, s.user_id, u.name, u.email, u.company_id
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND u.company_id = ?
  `).get(Number(req.params.id), req.user.companyId);
  if (!row) return res.status(404).json({ error: 'Session not found.' });
  const mine = req.session && Number(req.session.id) === Number(row.id);
  db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').run(row.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'security.session.revoked',
    entityType: 'session', entityId: row.id, ip: req.ip,
    detail: { forUser: row.email, own: mine },
  });
  res.json({
    ok: true,
    message: mine
      ? 'Your own session was revoked. You will be signed out on the next request.'
      : `${row.name}'s session was ended. They will be signed out on their next request.`,
    ...{ sessions: activeSessions(req.user.companyId, req.session && req.session.id) },
  });
});

/** Sign every device of one person out (admin, company-scoped). */
router.post('/security/sessions/revoke-user/:userId', (req, res) => {
  const db = getDb();
  const u = db.prepare('SELECT id, name, email FROM users WHERE id = ? AND company_id = ?')
    .get(Number(req.params.userId), req.user.companyId);
  if (!u) return res.status(404).json({ error: 'Person not found.' });
  const info = db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0').run(u.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'security.sessions.revoked_all',
    entityType: 'user', entityId: u.id, ip: req.ip, detail: { email: u.email, count: info.changes },
  });
  res.json({
    ok: true,
    ended: info.changes,
    message: info.changes
      ? `Signed ${u.name} out of ${info.changes} device(s).`
      : `${u.name} had no active sessions.`,
    sessions: activeSessions(req.user.companyId, req.session && req.session.id),
  });
});

router.put('/security', (req, res) => {
  const db = getDb();
  const { retentionDays } = req.body || {};
  if (retentionDays !== undefined) {
    const n = parseInt(retentionDays, 10);
    if (!Number.isFinite(n) || n < 30 || n < 1) {
      return res.status(400).json({ error: 'Retention must be at least 30 days.' });
    }
    db.prepare(`
      INSERT INTO settings (company_id, key, value) VALUES (?,?,?)
      ON CONFLICT(company_id, key) DO UPDATE SET value = excluded.value
    `).run(req.user.companyId, 'retention_days', String(n));
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'admin.settings.retention_changed',
      entityType: 'setting', entityId: 'retention_days', ip: null, detail: { days: n },
    });
  }
  res.json({ ok: true, message: 'Settings saved.' });
});

/* ---------------- where this deployment actually runs (Step 9) ---------------- */

router.get('/region', (req, res) => {
  const { IS_VERCEL, DATA_DIR } = require('../paths');
  const region = process.env.VERCEL_REGION || process.env.REGION || 'local';
  res.json({
    hosting: {
      platform: IS_VERCEL ? 'Vercel (serverless function)' : 'a single server (node)',
      region,
      regionLabel: REGION_LABELS[region] || region,
      databasePath: IS_VERCEL ? "inside the function's /tmp (ephemeral)" : DATA_DIR,
      durable: false,
      note: IS_VERCEL
        ? 'This demo runs as one serverless function with an SQLite file in /tmp: data survives while the instance is warm, and the instance is recycled. That is fine for a demo and NOT how a customer deployment should run.'
        : 'One node process with an SQLite file on disk. That is a real deployment, not a cluster.',
    },
    options: [
      {
        key: 'same-region',
        title: 'Keep the region you are in',
        effect: `Everything stays in ${REGION_LABELS[region] || region}. Nothing to do.`,
        tradeOff: 'Latency for users far from this region; no second copy if the region has an outage.',
      },
      {
        key: 'move-region',
        title: 'Redeploy into another region',
        effect: 'Set the project\'s function region (e.g. eu-west-1 for Europe, af-south-1 for Southern Africa) and redeploy. The code does not change.',
        tradeOff: 'A redeploy, and a fresh database if the file lives in /tmp - the data has to be exported and re-imported.',
      },
      {
        key: 'managed-db',
        title: 'Move the database to a managed service in a chosen region',
        effect: 'Replace the SQLite file with a hosted database in the region you need; the app talks to it over the network.',
        tradeOff: 'Not built here. db.js is written around a synchronous SQLite driver, so this is a real piece of work, not a setting.',
      },
    ],
    notOffered: [
      'Per-company region choice: one deployment serves one region.',
      'A data-residency guarantee: this demo persistence is ephemeral.',
      'Automatic failover between regions.',
    ],
    honesty: 'These are the options as they are, including the ones that are not built. None of them is a switch you can flip on this screen.',
  });
});

const REGION_LABELS = {
  local: 'this machine',
  iad1: 'Washington, D.C., USA (iad1)',
  sfo1: 'San Francisco, USA (sfo1)',
  cle1: 'Cleveland, USA (cle1)',
  pdx1: 'Portland, USA (pdx1)',
  lhr1: 'London, UK (lhr1)',
  cdg1: 'Paris, France (cdg1)',
  fra1: 'Frankfurt, Germany (fra1)',
  arn1: 'Stockholm, Sweden (arn1)',
  dub1: 'Dubai, UAE (dub1)',
  bom1: 'Mumbai, India (bom1)',
  sin1: 'Singapore (sin1)',
  hnd1: 'Tokyo, Japan (hnd1)',
  syd1: 'Sydney, Australia (syd1)',
  gru1: 'São Paulo, Brazil (gru1)',
  af1: 'Southern Africa (af1)',
  jnb1: 'Johannesburg, South Africa (jnb1)',
};

/* ---------------- backups ---------------- */

router.post('/backups', (req, res) => {
  try {
    const db = getDb();
    const backupDir = require('../paths').BACKUP_DIR;
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `decision-layer-backup-${ts}.db`;
    const dest = path.join(backupDir, filename);
    // Safe online backup: SQLite backup API via VACUUM INTO
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    const size = fs.statSync(dest).size;
    db.prepare(`
      INSERT INTO backup_log (company_id, filename, size_bytes, created_by, created_at)
      VALUES (?,?,?,?,?)
    `).run(req.user.companyId, filename, size, req.user.id, nowIso());
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'admin.backup.created',
      entityType: 'backup', entityId: filename, ip: null, detail: { sizeBytes: size },
    });
    res.json({
      ok: true, filename, sizeBytes: size, directory: backupDir,
      message: `Backup written to ${backupDir}/${filename}. Restore is tested with: npm run restore-test`,
    });
  } catch (e) {
    res.status(500).json({ error: 'Backup failed: ' + e.message });
  }
});

/**
 * Download the whole database as a file. On a host whose storage is ephemeral
 * (the Vercel demo keeps SQLite in /tmp) this is the difference between "my
 * work is gone" and "my work is in a file on my laptop". Admin only, audited,
 * and the copy is made with VACUUM INTO so it is consistent while in use.
 */
router.get('/export', (req, res) => {
  // Step-up: a whole-database download is the single most damaging thing an
  // Admin can do with a stolen session, so it costs the password again.
  // Sent as a header, never in the URL (URLs end up in logs).
  const pw = String(req.headers['x-confirm-password'] || '');
  if (!verifyStepUp(req.user, pw).ok) {
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'security.step_up.failed',
      entityType: 'user', entityId: req.user.id, ip: req.ip, detail: { route: 'admin.export' },
    });
    return res.status(401).json({
      error: 'step_up_required',
      message: 'Send your password in the X-Confirm-Password header to download the database.',
    });
  }
  const fsx = require('fs');
  const pathx = require('path');
  const os = require('os');
  let tmp = null;
  try {
    const db = getDb();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `decision-layer-export-${stamp}.db`;
    tmp = pathx.join(os.tmpdir(), `dl-export-${process.pid}-${Date.now()}.db`);
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const size = fsx.statSync(tmp).size;
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'admin.database.exported',
      entityType: 'database', entityId: filename, ip: req.ip, detail: { sizeBytes: size },
    });
    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(size));
    const stream = fsx.createReadStream(tmp);
    stream.on('close', () => { try { fsx.unlinkSync(tmp); } catch (e) { /* best effort */ } });
    stream.on('error', () => { try { fsx.unlinkSync(tmp); } catch (e) { /* best effort */ } });
    stream.pipe(res);
  } catch (e) {
    if (tmp) { try { fsx.unlinkSync(tmp); } catch (e2) { /* best effort */ } }
    res.status(500).json({ error: 'Export failed: ' + e.message });
  }
});

router.get('/backups', (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM backup_log WHERE company_id = ? ORDER BY id DESC LIMIT 20')
    .all(req.user.companyId);
  res.json({ backups: rows.map(r => ({ id: r.id, filename: r.filename, sizeBytes: r.size_bytes, createdAt: r.created_at })) });
});

/* ---------------- FX rates (sample reference data) ---------------- */

router.get('/fx', (req, res) => {
  const { fxInfo } = require('../metrics');
  res.json({ rates: fxInfo(), base: process.env.BASE_CURRENCY || 'NGN' });
});

router.put('/fx/:currency', (req, res) => {
  const db = getDb();
  const ccy = String(req.params.currency).toUpperCase();
  if (!/^[A-Z]{3}$/.test(ccy)) return res.status(400).json({ error: 'Currency must be a 3-letter code.' });
  const rate = Number((req.body || {}).rate);
  if (!Number.isFinite(rate) || rate <= 0) return res.status(400).json({ error: 'Rate must be a positive number.' });
  const asOf = (req.body || {}).asOf || nowIso().slice(0, 10);
  db.prepare(`
    INSERT INTO fx_rates (currency, rate_to_base, as_of, is_sample) VALUES (?,?,?,1)
    ON CONFLICT(currency) DO UPDATE SET rate_to_base = excluded.rate_to_base, as_of = excluded.as_of
  `).run(ccy, rate, asOf);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.fx.updated',
    entityType: 'fx_rate', entityId: ccy, ip: null, detail: { rate, asOf, sample: true },
  });
  res.json({ ok: true, message: 'Sample FX rate updated. All conversions recompute immediately.' });
});

/* ---------------- invite links: the real sign-up path ----------------
 * An admin issues a random 32-byte token; the DB stores only its SHA-256.
 * The raw token is returned exactly once (shown in the admin UI) so the
 * admin can deliver it themselves — this deployment has no SMTP, and we
 * say that instead of pretending an email was sent. Links expire after
 * 7 days and work exactly once (consumed in the same transaction that
 * creates the user). */
const INVITE_TTL_DAYS = 7;

router.post('/invites', (req, res) => {
  const db = getDb();
  const { email, role, businessUnit } = req.body || {};
  if (!email || !role) return res.status(400).json({ error: 'Email and role are required.' });
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role.' });
  if (role === 'department' && !businessUnit) {
    return res.status(400).json({ error: 'Department users need an assigned business unit.' });
  }
  const emailNorm = String(email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailNorm)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  const exists = db.prepare('SELECT id FROM users WHERE company_id = ? AND email = ?')
    .get(req.user.companyId, emailNorm);
  if (exists) return res.status(409).json({ error: 'A user with that email already exists.' });

  const token = cryptoMod.randomToken(32); // 64 hex chars from the CSPRNG
  const ts = nowIso();
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 3600 * 1000).toISOString();
  const info = db.prepare(`
    INSERT INTO invite_tokens (company_id, email, role, business_unit, token_hash,
      created_by, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(req.user.companyId, emailNorm, role,
    role === 'department' ? String(businessUnit).trim() : null,
    cryptoMod.sha256(token), req.user.id, ts, expiresAt);

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.invite.created',
    entityType: 'invite', entityId: Number(info.lastInsertRowid), ip: null,
    detail: { email: emailNorm, role, expiresAt },
  });
  res.status(201).json({
    ok: true,
    id: Number(info.lastInsertRowid),
    token, // ONCE, to this admin only — the DB keeps only the SHA-256
    email: emailNorm, role, expiresAt,
    message: `Invite created. Copy the link now — it works once and expires in ${INVITE_TTL_DAYS} days.`,
  });
});

router.get('/invites', (req, res) => {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM invite_tokens WHERE company_id = ? ORDER BY id DESC LIMIT 50'
  ).all(req.user.companyId);
  const now = nowIso();
  res.json({
    invites: rows.map((i) => ({
      id: i.id, email: i.email, role: i.role,
      roleLabel: ROLE_LABELS[i.role] || i.role,
      businessUnit: i.business_unit,
      createdAt: i.created_at, expiresAt: i.expires_at,
      status: i.revoked_at ? 'revoked'
        : i.used_at ? 'used'
        : (i.expires_at < now ? 'expired' : 'pending'),
    })),
    note: 'Tokens are stored hashed and are never shown again after creation.',
  });
});

router.post('/invites/:id/revoke', (req, res) => {
  const db = getDb();
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM invite_tokens WHERE id = ? AND company_id = ?')
    .get(id, req.user.companyId);
  if (!row) return res.status(404).json({ error: 'Invite not found.' });
  if (row.used_at) {
    return res.status(409).json({ error: 'That invite was already used — disable the user instead.' });
  }
  if (row.revoked_at) return res.json({ ok: true, message: 'Already revoked.' });
  db.prepare('UPDATE invite_tokens SET revoked_at = ? WHERE id = ?').run(nowIso(), id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.invite.revoked',
    entityType: 'invite', entityId: id, ip: null, detail: { email: row.email },
  });
  res.json({ ok: true, message: 'Invite revoked. The link will not work.' });
});

/* =====================================================================
 * Operations (TODO.md Phases 1-6)
 *
 * Everything here is Admin-only (router-level guard above) and everything
 * destructive additionally demands the caller's own password: a stolen admin
 * session must not be enough to export or erase a database.
 * ===================================================================== */

const opsConfig = require('../config');
const jobs = require('../jobs');
const retention = require('../retention');
const backups = require('../backups');

/** Step-up gate. Body must carry { confirmPassword }. */
function stepUp(req, res) {
  const r = verifyStepUp(req.user, (req.body || {}).confirmPassword);
  if (!r.ok) {
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'security.step_up.failed',
      entityType: 'user', entityId: req.user.id, ip: req.ip, detail: { route: req.path },
    });
    res.status(401).json({
      error: 'step_up_required',
      message: 'Confirm your password to do this. A session on its own is not enough for an action this large.',
    });
    return false;
  }
  return true;
}

router.get('/ops/config', (req, res) => {
  res.json(opsConfig.publicView());
});

router.get('/ops/jobs', (req, res) => {
  res.json({
    jobs: jobs.catalogue(),
    recent: jobs.recentRuns(15),
    note: 'Jobs are idempotent and claimed: two schedulers calling at once do the work once.',
  });
});

router.post('/ops/jobs/:name/run', async (req, res) => {
  const name = req.params.name;
  if (!jobs.jobNames().includes(name)) {
    return res.status(404).json({ error: `Unknown job. Known jobs: ${jobs.jobNames().join(', ')}` });
  }
  const out = await jobs.runJob(name, {
    trigger: 'manual',
    actor: `user:${req.user.id}`,
    options: { actor: req.user, companyId: req.user.companyId, dryRun: !!(req.body || {}).dryRun },
  });
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.job.run',
    entityType: 'job', entityId: out.runId || null, ip: req.ip,
    detail: { job: name, status: out.status },
  });
  res.status(out.ok ? 200 : 500).json(out);
});

/* ---- retention ---- */

router.get('/ops/retention', (req, res) => {
  const cfg = opsConfig.buildConfig();
  const days = Number(req.query.days) || cfg.jobs.operationalRetentionDays;
  res.json({
    days,
    businessDataDays: cfg.jobs.retentionDays,
    plan: retention.plan({ days }),
    note: 'This job deletes operational records only (sessions, tokens, delivered mail, stale drafts). Imported business data is never deleted by a timer - that is the erasure workflow below, or deleting the dataset explicitly.',
  });
});

router.post('/ops/retention/purge', (req, res) => {
  const cfg = opsConfig.buildConfig();
  const days = Number((req.body || {}).days) || cfg.jobs.operationalRetentionDays;
  const dryRun = !!(req.body || {}).dryRun;
  if (!dryRun && !stepUp(req, res)) return;
  const result = retention.purge({ days, dryRun, actor: req.user, trigger: 'manual' });
  res.json({ ok: true, ...result });
});

/* ---- erasure of one person ---- */

router.post('/ops/erasure', (req, res) => {
  if (!stepUp(req, res)) return;
  const { userId, confirmEmail } = req.body || {};
  const result = retention.erasePerson(req.user, Number(userId), { confirmEmail });
  if (result.error) return res.status(result.status || 400).json(result);
  res.json(result);
});

/* ---- backups ---- */

router.get('/ops/backups', (req, res) => {
  const cfg = opsConfig.buildConfig();
  res.json({
    backups: backups.listBackups(req.user.companyId),
    directory: cfg.storage.backupDir,
    jobEnabled: cfg.jobs.backupEnabled,
    durable: !cfg.storage.backupsEphemeral,
    note: 'Files are AES-256-GCM encrypted with a SHA-256 manifest. Point rclone/restic at this directory to get them off the host.',
  });
});

router.post('/ops/backups', (req, res) => {
  if (!stepUp(req, res)) return;
  try {
    const b = backups.createBackup({ companyId: req.user.companyId, userId: req.user.id, encrypt: true, label: 'manual' });
    res.json({ ok: true, ...b, message: `Encrypted backup written (${b.sizeBytes} bytes). Verify it before you need it.` });
  } catch (e) {
    res.status(500).json({ error: 'Backup failed: ' + e.message });
  }
});

router.post('/ops/backups/:id/verify', (req, res) => {
  const db = getDb();
  const row = db.prepare('SELECT * FROM backup_log WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!row) return res.status(404).json({ error: 'No such backup for your company.' });
  const file = row.location || path.join(require('../paths').BACKUP_DIR, row.filename);
  const result = backups.verifyBackup(file);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.backup.verified',
    entityType: 'backup', entityId: row.id, ip: null, detail: { ok: result.ok, error: result.error || null },
  });
  res.status(result.ok ? 200 : 422).json(result);
});

/* ---- people: temporary password, step-up protected ---- */

router.post('/users/:id/temp-password', (req, res) => {
  if (!stepUp(req, res)) return;
  const r = issueTemporaryPassword(req.user, { userId: Number(req.params.id) });
  if (r.error) return res.status(r.status || 400).json(r);
  res.json(r);
});

/* ---- audit export for a SIEM ---- */

router.get('/audit/export', (req, res) => {
  const db = getDb();
  const from = String(req.query.from || '');
  const to = String(req.query.to || '');
  const rows = db.prepare(`
    SELECT * FROM audit_log WHERE company_id = ?
      AND (? = '' OR ts >= ?) AND (? = '' OR ts <= ?)
    ORDER BY id ASC LIMIT 50000
  `).all(req.user.companyId, from, from, to, to);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'admin.audit.exported',
    entityType: 'audit', entityId: null, ip: req.ip, detail: { rows: rows.length, from, to },
  });
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="audit-${new Date().toISOString().slice(0, 10)}.ndjson"`);
  res.send(rows.map(r => JSON.stringify({
    id: r.id, ts: r.ts, actorId: r.user_id, action: r.action,
    entityType: r.entity_type, entityId: r.entity_id, detail: safeParse(r.detail), hash: r.hash, prevHash: r.prev_hash,
  })).join('\n') + (rows.length ? '\n' : ''));
});

function safeParse(s) { try { return s ? JSON.parse(s) : null; } catch (e) { return s; } }

module.exports = router;
