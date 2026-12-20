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
const { checkPasswordPolicy, revokeAllSessions } = require('../auth');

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
  res.json({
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
      ok: true, filename, sizeBytes: size,
      message: `Backup written to backups/${filename}. Restore is tested with: npm run restore-test`,
    });
  } catch (e) {
    res.status(500).json({ error: 'Backup failed: ' + e.message });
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

module.exports = router;
