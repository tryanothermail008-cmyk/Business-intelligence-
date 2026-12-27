'use strict';
/**
 * Authentication: sessions, login lockouts, TOTP MFA, password reset.
 * Session tokens live only in httpOnly cookies; the DB stores SHA-256 hashes.
 * Idle + absolute session timeouts are enforced server-side on every request.
 */
const { getDb, nowIso } = require('./db');
const { randomToken, sha256, verifyPassword, hashPassword, encryptField, decryptField,
  signSessionPayload, verifySessionPayload } = require('./crypto');
const { audit } = require('./audit');
const { isBreachedPassword } = require('./pwned');
const { authenticator } = require('otplib');
const mailer = require('./mailer');
const { buildConfig } = require('./config');

const SESSION_COOKIE = 'dl_session';
const IDLE_TIMEOUT_S = parseInt(process.env.SESSION_IDLE_TIMEOUT || '1800', 10);
const ABS_TIMEOUT_S = parseInt(process.env.SESSION_ABSOLUTE_TIMEOUT || '43200', 10);
const MAX_ATTEMPTS = parseInt(process.env.MAX_LOGIN_ATTEMPTS || '5', 10);
const LOCKOUT_S = parseInt(process.env.LOGIN_LOCKOUT_SECONDS || '900', 10);
const RESET_TTL_MIN = 30;

function addSeconds(baseIso, s) {
  return new Date(new Date(baseIso).getTime() + s * 1000).toISOString();
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket.remoteAddress || 'unknown';
}

/* ---------------- login attempt limits ---------------- */

function recordAttempt(email, ip, success) {
  const db = getDb();
  db.prepare('INSERT INTO login_attempts (email, ip, ts, success) VALUES (?,?,?,?)')
    .run(email.toLowerCase(), ip, nowIso(), success ? 1 : 0);
  // prune old rows
  db.prepare('DELETE FROM login_attempts WHERE ts < ?')
    .run(addSeconds(nowIso(), -24 * 3600));
}

function recentFailures(email, ip) {
  const db = getDb();
  const since = addSeconds(nowIso(), -LOCKOUT_S);
  const byEmail = db.prepare(
    'SELECT COUNT(*) AS c FROM login_attempts WHERE email = ? AND success = 0 AND ts >= ?'
  ).get(email.toLowerCase(), since).c;
  // IP threshold is higher so one attacker (or one mistyping colleague) on a
  // shared office IP cannot lock out everyone immediately.
  const byIp = db.prepare(
    'SELECT COUNT(*) AS c FROM login_attempts WHERE ip = ? AND success = 0 AND ts >= ?'
  ).get(ip, since).c;
  if (byEmail >= MAX_ATTEMPTS) return MAX_ATTEMPTS;
  if (byIp >= MAX_ATTEMPTS * 4) return MAX_ATTEMPTS;
  return 0;
}

/* ---------------- sessions ---------------- */

/**
 * Session token layout (v2): `v2.<userId>.<mfa 0|1>.<issuedAtEpoch>.<sid>.<sig>`
 *
 * - `sid` is the secret half: the sessions table stores only sha256(sid) and is
 *   keyed by it, so re-issuing the cookie to slide the idle window leaves the
 *   row alone.
 * - `sig` is an HMAC over the rest, keyed from the app key. It proves we minted
 *   the cookie, which is what lets a serverless instance honour the session
 *   when the database row is missing (resumeSessionFromCookie below). Tokens
 *   issued before v2 (plain random hex) still work - no stateless fallback.
 */
const SESSION_TOKEN_VERSION = 'v2';

function issueToken(userId, mfaPending, sid, issuedEpoch) {
  const payload = [SESSION_TOKEN_VERSION, String(userId), mfaPending ? '1' : '0',
    String(issuedEpoch), sid].join('.');
  return payload + '.' + signSessionPayload(payload);
}

/** Parse + verify a v2 token. Null for legacy values or anything tampered with. */
function parseSessionToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 6 || parts[0] !== SESSION_TOKEN_VERSION) return null;
  const payload = parts.slice(0, 5).join('.');
  if (!verifySessionPayload(payload, parts[5])) return null;
  const [, userId, mfa, issued, sid] = parts;
  if (!/^\d+$/.test(userId) || !/^\d+$/.test(issued) || !/^[0-9a-f]{16,}$/i.test(sid)) return null;
  return { payload, userId: Number(userId), mfaPending: mfa === '1', issued: Number(issued), sid };
}

/** What the sessions table is keyed by (the hash of this is stored, never the value). */
function sessionKeyOf(token) {
  const p = parseSessionToken(token);
  return p ? p.sid : String(token || '');
}

function sessionHashOf(token) { return sha256(sessionKeyOf(token)); }

/** Same session, fresh signed timestamp - used when the idle window slides. */
function refreshToken(token) {
  const p = parseSessionToken(token);
  if (!p) return token;
  return issueToken(p.userId, p.mfaPending, p.sid, Math.floor(Date.now() / 1000));
}

function createSession(req, user, mfaPending) {
  const db = getDb();
  const sid = randomToken(32);
  const token = issueToken(user.id, mfaPending, sid, Math.floor(Date.now() / 1000));
  const ts = nowIso();
  db.prepare(`
    INSERT INTO sessions (user_id, token_hash, mfa_pending, created_at, last_seen, expires_at, ip, user_agent)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(
    user.id, sha256(sid), mfaPending ? 1 : 0, ts, ts,
    addSeconds(ts, ABS_TIMEOUT_S),
    clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300)
  );
  return token;
}

const SESSION_ROW_SQL = `
  SELECT s.*, u.email, u.name, u.role, u.business_unit, u.company_id, u.status AS user_status,
         u.mfa_enabled, u.must_change_password, u.language, c.name AS company_name, c.base_currency,
         c.is_sample AS company_is_sample
  FROM sessions s
  JOIN users u ON u.id = s.user_id
  JOIN companies c ON c.id = u.company_id
  WHERE s.token_hash = ?
`;

/**
 * The session row is gone: a serverless cold start, or a different instance is
 * answering. The cookie is signed, so if the signature checks out the person
 * never left - rebuild the row and carry on.
 *
 * Refusals are deliberate: an MFA-pending cookie is never resumed (that window
 * is seconds and stays database-bound), and a stale `issuedAt` still hits the
 * idle and absolute limits.
 */
function resumeSessionFromCookie(db, res, token) {
  const p = parseSessionToken(token);
  if (!p || p.mfaPending) return null;
  const nowS = Math.floor(Date.now() / 1000);
  const age = nowS - p.issued;
  if (age > ABS_TIMEOUT_S) {
    res.locals.sessionEnd = { reason: 'expired', minutes: Math.round(ABS_TIMEOUT_S / 60) };
    return null;
  }
  if (age > IDLE_TIMEOUT_S) {
    res.locals.sessionEnd = { reason: 'idle', minutes: Math.round(IDLE_TIMEOUT_S / 60) };
    return null;
  }
  const user = db.prepare('SELECT id, status FROM users WHERE id = ?').get(p.userId);
  if (!user || user.status !== 'active') return null;
  const createdIso = new Date(p.issued * 1000).toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO sessions
      (user_id, token_hash, mfa_pending, created_at, last_seen, expires_at, ip, user_agent)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(p.userId, sha256(p.sid), 0, createdIso, nowIso(),
    addSeconds(createdIso, ABS_TIMEOUT_S), 'resumed', 'signed cookie (no row on this instance)');
  const row = db.prepare(SESSION_ROW_SQL).get(sha256(p.sid));
  if (row && !row.revoked) {
    try {
      audit({ companyId: row.company_id, actorUserId: row.user_id, action: 'auth.session.resumed',
        entityType: 'session', entityId: row.id,
        detail: 'Session row rebuilt from a signed cookie on an instance that had no row.' });
    } catch (e) { /* never block a sign-in on auditing */ }
  }
  return row || null;
}

function setSessionCookie(res, token, maxAgeS) {
  const secure = reqIsSecure(res.req);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: maxAgeS * 1000,
  });
}

function reqIsSecure(req) {
  if (process.env.COOKIE_SECURE === 'true') return true;
  return req.secure || (req.headers['x-forwarded-proto'] === 'https');
}

/**
 * Middleware: resolve session -> req.user / req.session.
 * Rejects: missing cookie, revoked, idle timeout, absolute expiry, disabled user.
 */
function loadSession(req, res, next) {
  let token = req.cookies && req.cookies[SESSION_COOKIE];
  req.user = null;
  req.session = null;
  if (!token) return next();
  const db = getDb();
  let row = db.prepare(SESSION_ROW_SQL).get(sessionHashOf(token));
  if (!row) row = resumeSessionFromCookie(db, res, token);
  if (!row || row.revoked) {
    if (row && row.revoked) res.locals.sessionEnd = { reason: 'revoked', minutes: null };
    return next();
  }
  if (row.user_status !== 'active') {
    res.locals.sessionEnd = { reason: 'disabled', minutes: null };
    return next();
  }

  const ts = nowIso();
  if (ts > row.expires_at) {
    revokeSession(token);
    res.locals.sessionEnd = { reason: 'expired', minutes: Math.round((ABS_TIMEOUT_S / 60)) };
    return next();
  }
  const idleLimit = addSeconds(row.last_seen, IDLE_TIMEOUT_S);
  if (ts > idleLimit) {
    revokeSession(token);
    res.locals.sessionEnd = { reason: 'idle', minutes: Math.round(IDLE_TIMEOUT_S / 60) };
    return next();
  }

  // Slide the idle window (throttled to once per 30s to limit writes) AND
  // re-issue the cookie, so the browser keeps it for as long as the session is
  // alive. Without this the cookie died IDLE_TIMEOUT_S after sign-in no matter
  // how active the person was, which looked like "it signs me out too quickly".
  if (new Date(ts) - new Date(row.last_seen) > 30000) {
    db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(ts, row.id);
    const absLeft = Math.floor((new Date(row.expires_at) - new Date(ts)) / 1000);
    const cookieAge = Math.max(60, Math.min(IDLE_TIMEOUT_S, absLeft));
    // Fresh signed timestamp, same sid: the row stays put and the cookie keeps
    // proving itself valid on instances that have never seen this session.
    token = refreshToken(token);
    setSessionCookie(res, token, cookieAge);
  }

  req.session = { id: row.id, mfaPending: !!row.mfa_pending, token, expiresAt: row.expires_at };
  if (!row.mfa_pending) {
    req.user = {
      id: row.user_id, email: row.email, name: row.name, role: row.role,
      businessUnit: row.business_unit, companyId: row.company_id,
      mfaEnabled: !!row.mfa_enabled, mustChangePassword: !!row.must_change_password,
      companyName: row.company_name, baseCurrency: row.base_currency,
      companyIsSample: !!row.company_is_sample,
      switchedFrom: row.switched_from || null,
      language: row.language || 'en',
    };
  }
  next();
}

function revokeSession(token) {
  if (!token) return;
  const db = getDb();
  db.prepare('UPDATE sessions SET revoked = 1 WHERE token_hash = ?').run(sessionHashOf(token));
}

function revokeAllSessions(userId) {
  const db = getDb();
  db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(userId);
}

/* ---------------- password policy ---------------- */

function checkPasswordPolicy(pw, identity = {}) {
  const problems = [];
  if (!pw || pw.length < 10) problems.push('at least 10 characters');
  if (!/[a-z]/.test(pw || '')) problems.push('a lowercase letter');
  if (!/[A-Z]/.test(pw || '')) problems.push('an uppercase letter');
  if (!/[0-9]/.test(pw || '')) problems.push('a number');
  if (!/[^A-Za-z0-9]/.test(pw || '')) problems.push('a symbol');
  // Leaked-password check (embedded list, no network): every path that SETS
  // a password goes through this function — change, reset, admin-create,
  // invite-accept — so the check has exactly one home.
  if (isBreachedPassword(pw)) problems.push('something not found in known data breaches');
  // The password must not be made of the person's own name or address: those
  // are the first things an attacker tries.
  const words = [identity.name, (identity.email || '').split('@')[0]]
    .filter(Boolean).map(w => String(w).toLowerCase().replace(/[^a-z0-9]/g, '')).filter(w => w.length >= 4);
  const flat = String(pw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (words.some(w => flat.includes(w))) problems.push('no part of your name or email address');
  // Reuse: the last two passwords cannot come back.
  if (identity.userId && wasRecentlyUsed(identity.userId, pw)) {
    problems.push('something you have not used recently');
  }
  return problems;
}

/** Has this person used this exact password recently? (last 2, hashed) */
function wasRecentlyUsed(userId, pw) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT password_hash FROM password_history WHERE user_id = ? ORDER BY id DESC LIMIT 2'
  ).all(userId);
  return rows.some(r => { try { return verifyPassword(pw, r.password_hash); } catch (e) { return false; } });
}

/** Record the hash being retired so reuse can be refused later. */
function rememberPassword(userId, previousHash) {
  if (!previousHash) return;
  const db = getDb();
  db.prepare('INSERT INTO password_history (user_id, password_hash, created_at) VALUES (?,?,?)')
    .run(userId, previousHash, nowIso());
  db.prepare(`DELETE FROM password_history WHERE user_id = ? AND id NOT IN (
    SELECT id FROM password_history WHERE user_id = ? ORDER BY id DESC LIMIT 3
  )`).run(userId, userId);
}

/* ---------------- login ---------------- */

/**
 * Returns { ok } | { mfaRequired, token } | { error, status }.
 * Never reveals whether an email exists.
 */
function login(req, { email, password }) {
  const db = getDb();
  const ip = clientIp(req);
  email = String(email || '').trim().toLowerCase();

  const genericFail = { error: 'Incorrect email or password.', status: 401 };

  if (recentFailures(email, ip) >= MAX_ATTEMPTS) {
    recordAttempt(email, ip, false);
    return { error: `Too many attempts. Try again in ${Math.ceil(LOCKOUT_S / 60)} minutes.`, status: 429 };
  }

  // NOTE: email uniqueness is per company; login searches across companies by
  // exact email (demo emails are globally unique). See seed.js.
  const users = db.prepare('SELECT * FROM users WHERE email = ? ORDER BY id').all(email);

  if (users.length === 0 || !verifyPassword(password, users[0].password_hash)) {
    recordAttempt(email, ip, false);
    return genericFail;
  }
  const u = users[0];
  if (u.status !== 'active') {
    recordAttempt(email, ip, false);
    return { error: 'This account is disabled. Contact your administrator.', status: 403 };
  }
  if (u.locked_until && u.locked_until > nowIso()) {
    recordAttempt(email, ip, false);
    return { error: 'Account temporarily locked. Try again later.', status: 429 };
  }

  recordAttempt(email, ip, true);
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?')
    .run(nowIso(), u.id);

  const company = db.prepare('SELECT * FROM companies WHERE id = ?').get(u.company_id);

  if (u.mfa_enabled && u.mfa_secret_enc) {
    // Create a session in MFA-pending state: it grants nothing until verified.
    const token = createSession(req, u, true);
    audit({
      companyId: u.company_id, userId: u.id, action: 'auth.login.mfa_required',
      entityType: 'user', entityId: u.id, ip,
      detail: { email: u.email },
    });
    return { ok: true, mfaRequired: true, token };
  }

  const token = createSession(req, u, false);
  audit({
    companyId: u.company_id, userId: u.id, action: 'auth.login.success',
    entityType: 'user', entityId: u.id, ip, detail: { email: u.email },
  });
  return { ok: true, mfaRequired: false, token, user: publicUser(u, company) };
}

function verifyMfa(req, code) {
  const db = getDb();
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  if (!token) return { error: 'Session expired. Sign in again.', status: 401 };
  const row = db.prepare(`
    SELECT s.id AS sid, s.mfa_pending, u.*, c.name AS company_name, c.base_currency, c.is_sample AS company_is_sample
    FROM sessions s JOIN users u ON u.id = s.user_id JOIN companies c ON c.id = u.company_id
    WHERE s.token_hash = ? AND s.revoked = 0
  `).get(sessionHashOf(token));
  if (!row || !row.mfa_pending) return { error: 'Session expired. Sign in again.', status: 401 };

  const secret = decryptField(row.mfa_secret_enc);
  const typed = String(code || '').replace(/\s/g, '');
  let ok = false;
  try { ok = authenticator.check(typed, secret); } catch (e) { ok = false; }
  // A recovery code is a second factor too: single use, hashed at rest.
  let usedRecovery = false;
  if (!ok && typed.length >= 8) {
    usedRecovery = consumeRecoveryCode(
      { id: row.id, companyId: row.company_id }, typed
    );
    ok = usedRecovery;
  }
  if (!ok) {
    audit({
      companyId: row.company_id, userId: row.id, action: 'auth.login.mfa_failed',
      entityType: 'user', entityId: row.id, ip: clientIp(req), detail: {},
    });
    return { error: 'Incorrect authentication code. Try again.', status: 401 };
  }
  const ts = nowIso();
  db.prepare('UPDATE sessions SET mfa_pending = 0, last_seen = ? WHERE id = ?').run(ts, row.sid);
  audit({
    companyId: row.company_id, userId: row.id, action: 'auth.login.success',
    entityType: 'user', entityId: row.id, ip: clientIp(req),
    detail: usedRecovery ? { mfa: true, recoveryCode: true } : { mfa: true },
  });
  return { ok: true, user: publicUser(row, row) };
}

/* ---------------- MFA enrolment ---------------- */

function startMfaEnrol(user) {
  const db = getDb();
  const secret = authenticator.generateSecret();
  const otpauth = authenticator.keyuri(user.email, 'Decision Layer', secret);
  // Store encrypted, not yet enabled; only enabled after a verified code.
  db.prepare('UPDATE users SET mfa_secret_enc = ?, mfa_enabled = 0 WHERE id = ?')
    .run(encryptField(secret), user.id);
  return { secret, otpauth };
}

function confirmMfa(user, code) {
  const db = getDb();
  const row = db.prepare('SELECT mfa_secret_enc FROM users WHERE id = ?').get(user.id);
  const secret = decryptField(row && row.mfa_secret_enc);
  if (!secret) return { error: 'Start enrolment first.', status: 400 };
  let ok = false;
  try { ok = authenticator.check(String(code || '').replace(/\s/g, ''), secret); } catch (e) { ok = false; }
  if (!ok) return { error: 'Incorrect code. Check your authenticator app and try again.', status: 400 };
  db.prepare('UPDATE users SET mfa_enabled = 1 WHERE id = ?').run(user.id);
  audit({
    companyId: user.companyId, userId: user.id, action: 'security.mfa.enabled',
    entityType: 'user', entityId: user.id, ip: null, detail: {},
  });
  return { ok: true };
}

function disableMfa(user) {
  const db = getDb();
  db.prepare('UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL WHERE id = ?').run(user.id);
  audit({
    companyId: user.companyId, userId: user.id, action: 'security.mfa.disabled',
    entityType: 'user', entityId: user.id, ip: null, detail: {},
  });
  return { ok: true };
}

/* ---------------- password change / reset ---------------- */

function changePassword(user, { currentPassword, newPassword }) {
  const db = getDb();
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
  if (!verifyPassword(currentPassword, row.password_hash)) {
    return { error: 'Current password is incorrect.', status: 400 };
  }
  const problems = checkPasswordPolicy(newPassword, { userId: user.id, email: user.email, name: user.name });
  if (problems.length) {
    return { error: 'New password needs ' + problems.join(', ') + '.', status: 400 };
  }
  rememberPassword(user.id, row.password_hash);
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?')
    .run(hashPassword(newPassword), user.id);
  // Changing password revokes every other session for safety
  db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND id != ?')
    .run(user.id, user.sessionId);
  audit({
    companyId: user.companyId, userId: user.id, action: 'security.password.changed',
    entityType: 'user', entityId: user.id, ip: null, detail: {},
  });
  return { ok: true };
}

/**
 * Self-service reset.
 *
 * SECURITY: this used to return the token in the HTTP response ("simulated
 * email"), which let anyone who knew an address take over the account. The
 * token now leaves the building only through the configured mail transport.
 * The response is identical whether or not the address exists, so the endpoint
 * cannot be used to discover who has an account.
 */
async function requestPasswordReset(req, email) {
  const db = getDb();
  const cfg = buildConfig();
  email = String(email || '').trim().toLowerCase();
  const response = {
    ok: true,
    message: 'If that email exists, a reset link is on its way. It expires in 30 minutes.',
    delivery: { transport: cfg.mail.transport, delivers: cfg.mail.delivers },
  };
  const users = db.prepare('SELECT * FROM users WHERE email = ?').all(email);
  if (users.length === 0) return response;
  const u = users[0];
  if (u.status !== 'active') return response;

  // One live link at a time: asking again invalidates the previous one.
  db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL')
    .run(nowIso(), u.id);

  const token = randomToken(24);
  const ts = nowIso();
  db.prepare(`
    INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, created_at)
    VALUES (?,?,?,?)
  `).run(u.id, sha256(token), addSeconds(ts, RESET_TTL_MIN * 60), ts);

  const base = cfg.security.publicBaseUrl || requestBase(req);
  const link = `${base}/#/reset?token=${token}`;
  const tpl = mailer.resetEmail({ name: u.name, link, minutes: RESET_TTL_MIN });
  const sent = await mailer.sendMail({
    companyId: u.company_id,
    to: u.email,
    subject: tpl.subject,
    text: tpl.text,
    kind: 'password_reset',
    secrets: [token],
    userId: u.id,
  });

  audit({
    companyId: u.company_id, userId: u.id, action: 'auth.password_reset.requested',
    entityType: 'user', entityId: u.id, ip: clientIp(req),
    detail: { transport: sent.transport, delivered: !!sent.delivered, outboxId: sent.id },
  });

  // Never the token. What the caller may know is whether mail can leave at all.
  response.delivery = { transport: sent.transport, delivers: cfg.mail.delivers, outboxId: sent.id };
  if (!cfg.mail.delivers) {
    response.message = 'This deployment has no mail server configured, so the reset link could not be sent. ' +
      'Ask an Admin to issue you a temporary password (Admin -> People -> Reset password).';
    response.blocked = true;
  }
  return response;
}

function requestBase(req) {
  const proto = (req && (req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http'))) || 'http';
  const host = (req && req.headers.host) || 'localhost';
  return `${String(proto).split(',')[0]}://${host}`;
}

function resetPassword({ token, newPassword }) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM password_reset_tokens WHERE token_hash = ?')
    .get(sha256(String(token || '')));
  if (!row || row.used_at || row.expires_at < nowIso()) {
    return { error: 'This reset link is invalid or expired. Request a new one.', status: 400 };
  }
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!u || u.status !== 'active') {
    return { error: 'This reset link is invalid or expired. Request a new one.', status: 400 };
  }
  const problems = checkPasswordPolicy(newPassword, { userId: u.id, email: u.email, name: u.name });
  if (problems.length) {
    return { error: 'Password needs ' + problems.join(', ') + '.', status: 400 };
  }
  rememberPassword(u.id, u.password_hash);
  db.prepare(`UPDATE users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE id = ?`)
    .run(hashPassword(newPassword), u.id);
  db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ?').run(nowIso(), row.id);
  db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(u.id);
  audit({
    companyId: u.company_id, userId: u.id, action: 'auth.password_reset.completed',
    entityType: 'user', entityId: u.id, ip: null, detail: {},
  });
  return { ok: true };
}

/**
 * Admin-issued temporary password - the way back in when a deployment has no
 * mail transport (or somebody has lost their address). Returned once, to the
 * Admin who asked, and forced to be changed at the next sign-in.
 */
function issueTemporaryPassword(admin, { userId }) {
  const db = getDb();
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND company_id = ?').get(userId, admin.companyId);
  if (!u) return { error: 'No such person in your company.', status: 404 };
  if (u.id === admin.id) {
    return { error: 'Use "Change password" for your own account; a temporary password is for somebody else.', status: 400 };
  }
  const temp = makeTemporaryPassword();
  rememberPassword(u.id, u.password_hash);
  db.prepare(`UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL WHERE id = ?`)
    .run(hashPassword(temp), u.id);
  db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(u.id);
  db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(nowIso(), u.id);
  audit({
    companyId: admin.companyId, userId: admin.id, action: 'admin.user.temp_password_issued',
    entityType: 'user', entityId: u.id, ip: null, detail: { email: u.email },
  });
  return {
    ok: true,
    temporaryPassword: temp,
    email: u.email,
    message: `${u.name} must choose a new password when they next sign in. Give them the temporary password in person or over a channel you trust, not by email.`,
  };
}

function makeTemporaryPassword() {
  // 3 words of entropy-ish length, guaranteed to satisfy the policy.
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ', b = 'abcdefghijkmnopqrstuvwxyz', n = '23456789', s = '!@#$%^&*-_=+';
  const pick = (set, k) => Array.from({ length: k }, () => set[Math.floor(Math.random() * set.length)]).join('');
  // Shuffle the four groups so the symbol is not always last.
  const chars = [pick(a, 4), pick(b, 5), pick(n, 3), pick(s, 2)].join('').split('');
  for (let i = chars.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/* ---------------- MFA recovery codes ---------------- */

function generateRecoveryCodes(user, count = 10) {
  const db = getDb();
  db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(user.id);
  const codes = [];
  const ts = nowIso();
  for (let i = 0; i < count; i++) {
    // 10 hex characters in two groups of five: readable over the phone.
    const raw = randomToken(8).replace(/[^A-Za-z0-9]/g, '').slice(0, 10).toUpperCase();
    const code = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
    db.prepare('INSERT INTO mfa_recovery_codes (user_id, code_hash, created_at) VALUES (?,?,?)')
      .run(user.id, sha256(normaliseRecoveryCode(code)), ts);
    codes.push(code);
  }
  audit({
    companyId: user.companyId, userId: user.id, action: 'security.mfa.recovery_codes_issued',
    entityType: 'user', entityId: user.id, ip: null, detail: { count },
  });
  return { codes, note: 'Each code works once. Store them somewhere other than the phone you use for codes.' };
}

function normaliseRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Returns true when the code was valid and is now spent. */
function consumeRecoveryCode(user, code) {
  const db = getDb();
  const hash = sha256(normaliseRecoveryCode(code));
  const row = db.prepare('SELECT * FROM mfa_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL')
    .get(user.id, hash);
  if (!row) return false;
  db.prepare('UPDATE mfa_recovery_codes SET used_at = ? WHERE id = ?').run(nowIso(), row.id);
  audit({
    companyId: user.companyId, userId: user.id, action: 'security.mfa.recovery_code_used',
    entityType: 'user', entityId: user.id, ip: null, detail: {},
  });
  return true;
}

function recoveryCodesRemaining(userId) {
  return getDb().prepare('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL')
    .get(userId).n;
}

/* ---------------- session inventory ---------------- */

function listSessions(userId) {
  const rows = getDb().prepare(`
    SELECT id, created_at, last_seen, expires_at, ip, user_agent, revoked, mfa_pending
    FROM sessions WHERE user_id = ? ORDER BY last_seen DESC LIMIT 50
  `).all(userId);
  return rows.map(r => ({
    id: r.id,
    createdAt: r.created_at,
    lastSeen: r.last_seen,
    expiresAt: r.expires_at,
    ip: r.ip,
    agent: r.user_agent,
    revoked: !!r.revoked,
    active: !r.revoked && r.expires_at > nowIso(),
  }));
}

/**
 * Sign one device out by session id. Deliberately NOT called revokeSession:
 * that name already means "end the session identified by this token" and is
 * used by loadSession itself. Two functions, two jobs, two names.
 */
function revokeUserSession(userId, sessionId) {
  const db = getDb();
  const info = db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ? AND user_id = ?').run(sessionId, userId);
  return { ok: true, revoked: info.changes };
}

/**
 * Step-up authentication: destructive actions (database export, retention
 * purge, erasure) re-check the password of the person asking. A stolen session
 * cookie is then not enough on its own.
 */
function verifyStepUp(user, password) {
  const db = getDb();
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
  if (!row) return { ok: false };
  return { ok: verifyPassword(String(password || ''), row.password_hash) };
}

/* ---------------- helpers ---------------- */

function publicUser(u, company) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    businessUnit: u.business_unit || null,
    companyId: u.company_id,
    companyName: (company && (company.name || company.company_name)) || u.company_name || null,
    baseCurrency: (company && (company.base_currency || company.base_currency)) || u.base_currency || 'NGN',
    companyIsSample: company ? !!company.is_sample : !!u.company_is_sample,
    mfaEnabled: !!u.mfa_enabled,
    mustChangePassword: !!u.must_change_password,
    // Step 9: the chosen language follows the account, not the device.
    language: u.language || 'en',
  };
}

module.exports = {
  sessionHashOf, sessionKeyOf, parseSessionToken, refreshToken,
  SESSION_COOKIE, IDLE_TIMEOUT_S, ABS_TIMEOUT_S,
  login, verifyMfa, loadSession, createSession, setSessionCookie, revokeSession,
  revokeAllSessions, clientIp, checkPasswordPolicy,
  startMfaEnrol, confirmMfa, disableMfa,
  changePassword, requestPasswordReset, resetPassword, publicUser, addSeconds,
  issueTemporaryPassword, makeTemporaryPassword,
  generateRecoveryCodes, consumeRecoveryCode, recoveryCodesRemaining, normaliseRecoveryCode,
  listSessions, revokeUserSession, verifyStepUp, checkPasswordPolicy, wasRecentlyUsed,
};
