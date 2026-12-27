'use strict';
/** Auth endpoints: login, MFA, session info, password change/reset. */
const express = require('express');
const rateLimit = require('express-rate-limit');
const qrcode = require('qrcode');
const {
  login, verifyMfa, createSession, setSessionCookie, revokeSession, revokeAllSessions,
  clientIp, checkPasswordPolicy, startMfaEnrol, confirmMfa, disableMfa,
  changePassword, requestPasswordReset, resetPassword, publicUser,
  listSessions, revokeUserSession, generateRecoveryCodes, recoveryCodesRemaining,
  SESSION_COOKIE, IDLE_TIMEOUT_S,
} = require('../auth');
const { audit } = require('../audit');
const { requireAuth, accessFor } = require('../rbac');
const { getDb, tx, nowIso } = require('../db');
const { sha256, hashPassword } = require('../crypto');
const cryptoMod = require('crypto');

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a few minutes and try again.' },
});

router.post('/login', authLimiter, (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Enter your email and password.' });
  }
  const result = login(req, { email, password });
  if (result.error) {
    return res.status(result.status || 400).json({ error: result.error });
  }
  setSessionCookie(res, result.token, IDLE_TIMEOUT_S);
  if (result.mfaRequired) {
    return res.json({ ok: true, mfaRequired: true });
  }
  res.json({ ok: true, user: result.user });
});

router.post('/mfa/verify', authLimiter, (req, res) => {
  const result = verifyMfa(req, (req.body || {}).code);
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  // extend cookie max-age now that MFA cleared
  setSessionCookie(res, req.cookies[SESSION_COOKIE], IDLE_TIMEOUT_S);
  res.json({ ok: true, user: result.user });
});

router.post('/logout', (req, res) => {
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  if (token) {
    const db = getDb();
    const row = db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?')
      .get(require('../auth').sessionHashOf(token));
    if (row) {
      const u = db.prepare('SELECT company_id FROM users WHERE id = ?').get(row.user_id);
      audit({
        companyId: u.company_id, userId: row.user_id, action: 'auth.logout',
        entityType: 'session', entityId: null, ip: clientIp(req), detail: {},
      });
    }
    revokeSession(token);
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

router.get('/me', (req, res) => {
  if (!req.user) {
    // Tell the browser *why* it is signed out (idle, absolute limit, revoked,
    // disabled) so the person gets a real sentence instead of a generic one.
    return res.status(401).json({ error: 'Not signed in.', ended: (res.locals && res.locals.sessionEnd) || null });
  }
  const db = getDb();
  const sessions = db.prepare(
    'SELECT id, created_at, last_seen, ip, user_agent FROM sessions WHERE user_id = ? AND revoked = 0 ORDER BY id DESC LIMIT 10'
  ).all(req.user.id);
  let viewingAs = null;
  if (req.user.switchedFrom) {
    const orig = db.prepare('SELECT name, role FROM users WHERE id = ?').get(req.user.switchedFrom);
    if (orig) viewingAs = { name: req.user.name, role: req.user.role, originalName: orig.name };
  }
  res.json({
    user: req.user,
    viewingAs,
    access: accessFor(req.user),
    session: req.session ? {
      mfaPending: req.session.mfaPending,
      expiresAt: req.session.expiresAt,
      idleTimeoutSeconds: IDLE_TIMEOUT_S,
    } : null,
    sessions: sessions.map(s => ({
      id: s.id, createdAt: s.created_at, lastSeen: s.last_seen, ip: s.ip,
      current: !!(req.session && s.id === req.session.id),
      agent: (s.user_agent || '').slice(0, 120),
    })),
  });
});

router.post('/password/change', requireAuth, (req, res) => {
  const r = changePassword({
    ...req.user, sessionId: req.session.id,
  }, req.body || {});
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true, message: 'Password updated. Other sessions were signed out.' });
});

router.post('/password/forgot', authLimiter, async (req, res) => {
  try {
    const r = await requestPasswordReset(req, (req.body || {}).email);
    res.json(r);
  } catch (e) {
    // Never reveal internal detail on an unauthenticated endpoint.
    console.error('[auth] password reset request failed:', e.message);
    res.status(500).json({ error: 'Could not process that right now. Try again shortly.' });
  }
});

router.post('/password/reset', authLimiter, (req, res) => {
  const r = resetPassword(req.body || {});
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true, message: 'Password reset. You can sign in now.' });
});

/* ---- MFA enrolment ---- */

router.post('/mfa/start', requireAuth, async (req, res) => {
  const { secret, otpauth } = startMfaEnrol(req.user);
  let qrDataUrl = null;
  try { qrDataUrl = await qrcode.toDataURL(otpauth); } catch (e) { /* qr optional */ }
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'security.mfa.enrol_started',
    entityType: 'user', entityId: req.user.id, ip: null, detail: {},
  });
  res.json({ ok: true, qrDataUrl, otpauth, note: 'Scan the QR with your authenticator app, then confirm with a code.' });
});

router.post('/mfa/confirm', requireAuth, (req, res) => {
  const r = confirmMfa(req.user, (req.body || {}).code);
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true, message: 'Two-factor authentication is now on.' });
});

router.post('/mfa/disable', requireAuth, (req, res) => {
  const r = disableMfa(req.user);
  res.json({ ...r, message: 'Two-factor authentication turned off.' });
});

/**
 * Step 9: language preference. Stored on the account so it follows the person
 * to another device. Only the two languages that actually exist are accepted -
 * a third would silently fall back to English, which would be a lie.
 */
const LANGUAGES = ['en', 'fr'];
router.patch('/preferences', requireAuth, (req, res) => {
  const db = getDb();
  const lang = String((req.body || {}).language || '').toLowerCase();
  if (!LANGUAGES.includes(lang)) {
    return res.status(400).json({ error: `Choose one of: ${LANGUAGES.join(', ')}.` });
  }
  db.prepare('UPDATE users SET language = ? WHERE id = ?').run(lang, req.user.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'user.language_changed',
    entityType: 'user', entityId: req.user.id, ip: req.ip, detail: { language: lang },
  });
  res.json({ ok: true, language: lang, message: lang === 'fr' ? 'Langue enregistrée.' : 'Language saved.' });
});

router.post('/sessions/revoke-others', requireAuth, (req, res) => {
  const db = getDb();
  db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND id != ?')
    .run(req.user.id, req.session.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'security.sessions.revoked_others',
    entityType: 'user', entityId: req.user.id, ip: null, detail: {},
  });
  res.json({ ok: true, message: 'All other sessions were signed out.' });
});

/* ---------------- session inventory (your own devices) ---------------- */

router.get('/sessions', requireAuth, (req, res) => {
  res.json({
    sessions: listSessions(req.user.id).map(s => ({ ...s, current: s.id === req.session.id })),
    note: 'Signing out a device takes effect immediately: the session token stops working on the next request.',
  });
});

router.post('/sessions/:id/revoke', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad session id.' });
  const r = revokeUserSession(req.user.id, id);
  if (!r.revoked) return res.status(404).json({ error: 'That session is not yours, or it is already gone.' });
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'security.sessions.revoked_one',
    entityType: 'session', entityId: id, ip: null, detail: {},
  });
  res.json({ ok: true, message: id === req.session.id ? 'You signed this device out.' : 'That device was signed out.' });
});

/* ---------------- MFA recovery codes ---------------- */

router.post('/mfa/recovery-codes', requireAuth, (req, res) => {
  if (!req.user.mfaEnabled) {
    return res.status(400).json({ error: 'Turn two-factor authentication on first; recovery codes only make sense with it.' });
  }
  const r = generateRecoveryCodes(req.user);
  res.json({ ok: true, ...r, remaining: recoveryCodesRemaining(req.user.id) });
});

router.get('/mfa/recovery-codes', requireAuth, (req, res) => {
  res.json({
    remaining: recoveryCodesRemaining(req.user.id),
    note: 'Codes are stored hashed: nobody, including an Admin, can read them back. Issue a new set if you run out.',
  });
});

/* ---------------- sign-up: create the company, its first Admin, one safe step ---------------- */

// Currencies the app can convert between (see server/fx rates table).
const SIGNUP_CURRENCIES = ['NGN', 'USD', 'EUR', 'GBP', 'KES', 'GHS', 'ZAR'];

// Tighter than the login limiter: creating companies is expensive and rare.
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-up attempts from this connection. Please wait an hour and try again.' },
});

function slugifyCompany(name) {
  const base = String(name).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'workspace';
}

router.post('/signup', signupLimiter, (req, res) => {
  const db = getDb();
  const body = req.body || {};
  const companyName = String(body.companyName || '').trim();
  const name = String(body.name || '').trim();
  const emailNorm = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const currency = String(body.currency || 'NGN').toUpperCase();

  // Plain-language validation, one problem at a time, in the order a person fills the form.
  if (companyName.length < 2 || companyName.length > 80) {
    return res.status(400).json({ error: 'Enter your company name (2 to 80 characters).' });
  }
  if (name.length < 2 || name.length > 80) {
    return res.status(400).json({ error: 'Enter your full name.' });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailNorm)) {
    return res.status(400).json({ error: 'Enter a valid work email address.' });
  }
  if (!SIGNUP_CURRENCIES.includes(currency)) {
    return res.status(400).json({ error: 'Choose the currency your company reports in.' });
  }
  const problems = checkPasswordPolicy(password);
  if (problems.length) {
    return res.status(400).json({ error: 'Password needs ' + problems.join(', ') + '.' });
  }

  // Sign-in looks accounts up by email across companies (see auth.login), so one
  // email can only own one account. Say so plainly instead of failing at sign-in.
  const clash = db.prepare('SELECT id FROM users WHERE email = ?').get(emailNorm);
  if (clash) {
    return res.status(409).json({
      error: 'An account with that email already exists. Sign in instead, or use a different email address.',
    });
  }

  let created;
  try {
    created = tx((d) => {
      const ts = nowIso();

      // Unique, readable slug; the random suffix keeps two same-named companies apart.
      let slug = slugifyCompany(companyName);
      for (let i = 0; i < 5; i++) {
        const taken = d.prepare('SELECT id FROM companies WHERE slug = ?').get(slug);
        if (!taken) break;
        slug = slugifyCompany(companyName) + '-' + cryptoMod.randomBytes(3).toString('hex');
      }

      const companyId = Number(d.prepare(`
        INSERT INTO companies (name, slug, base_currency, is_sample, created_at)
        VALUES (?,?,?,?,?)
      `).run(companyName, slug, currency, 0, ts).lastInsertRowid);

      const userId = Number(d.prepare(`
        INSERT INTO users (company_id, email, name, role, business_unit, password_hash,
          must_change_password, created_at)
        VALUES (?,?,?,?,?,?,0,?)
      `).run(companyId, emailNorm, name, 'admin', null, hashPassword(password), ts).lastInsertRowid);

      // Audit entries are written inside the same transaction, so a half-made
      // company (company without Admin, or Admin without a record) cannot exist.
      audit({
        companyId, userId, action: 'company.created',
        entityType: 'company', entityId: companyId, ip: clientIp(req), ts,
        detail: { name: companyName, slug, baseCurrency: currency, firstAdmin: emailNorm },
      });
      audit({
        companyId, userId, action: 'auth.signup.company_created',
        entityType: 'user', entityId: userId, ip: clientIp(req), ts,
        detail: { email: emailNorm, role: 'admin', companyName },
      });
      return { companyId, userId };
    });
  } catch (e) {
    if (/UNIQUE/.test(String(e && e.message))) {
      return res.status(409).json({ error: 'That company or email already exists. Try signing in instead.' });
    }
    throw e;
  }

  const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(created.userId);
  const company = db.prepare('SELECT * FROM companies WHERE id = ?').get(created.companyId);
  const token = createSession(req, userRow, false);
  setSessionCookie(res, token, IDLE_TIMEOUT_S);
  audit({
    companyId: created.companyId, userId: created.userId, action: 'auth.login.success',
    entityType: 'user', entityId: created.userId, ip: clientIp(req),
    detail: { email: emailNorm, firstSignIn: true },
  });

  res.status(201).json({
    ok: true,
    message: 'Workspace created. You are the Admin for ' + companyName + '.',
    user: publicUser(userRow, company),
  });
});

/* ---------------- invite acceptance (public — the token is the credential) ---------------- */
router.post('/invite-accept', authLimiter, (req, res) => {
  const db = getDb();
  const { token, name, password } = req.body || {};
  if (!token || !name || !password) {
    return res.status(400).json({ error: 'Enter your name and a password.' });
  }
  const cleanName = String(name).trim();
  if (cleanName.length < 2) {
    return res.status(400).json({ error: 'Enter your name.' });
  }
  const inv = db.prepare('SELECT * FROM invite_tokens WHERE token_hash = ?')
    .get(sha256(String(token)));
  if (!inv) {
    return res.status(400).json({ error: 'This invite link is not valid. Ask your Admin for a new one.' });
  }
  if (inv.used_at) {
    return res.status(400).json({ error: 'This invite link has already been used. Ask your Admin for a new one.' });
  }
  if (inv.revoked_at) {
    return res.status(400).json({ error: 'This invite was revoked. Ask your Admin for a new one.' });
  }
  if (inv.expires_at < nowIso()) {
    return res.status(400).json({ error: 'This invite link expired (invites last 7 days). Ask your Admin for a new one.' });
  }
  const emailNorm = String(inv.email).trim().toLowerCase();
  const exists = db.prepare('SELECT id FROM users WHERE company_id = ? AND email = ?')
    .get(inv.company_id, emailNorm);
  if (exists) {
    return res.status(409).json({ error: 'An account for that email already exists — sign in instead.' });
  }
  // Same password rules as change/reset/admin-create, leaked-password list included.
  const problems = checkPasswordPolicy(password);
  if (problems.length) {
    return res.status(400).json({ error: 'Password needs ' + problems.join(', ') + '.' });
  }

  let userId;
  try {
    userId = tx((d) => {
      const ts = nowIso();
      // Consume the invite in the SAME transaction as user creation, so a
      // single-use token can never survive a partial failure.
      const upd = d.prepare(
        'UPDATE invite_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL'
      ).run(ts, inv.id);
      if (upd.changes !== 1) throw new Error('INVITE_TAKEN');
      const info = d.prepare(`
        INSERT INTO users (company_id, email, name, role, business_unit, password_hash,
          must_change_password, created_at)
        VALUES (?,?,?,?,?,?,0,?)
      `).run(inv.company_id, emailNorm, cleanName, inv.role, inv.business_unit,
        hashPassword(password), ts);
      return Number(info.lastInsertRowid);
    });
  } catch (e) {
    if (e.message === 'INVITE_TAKEN') {
      return res.status(409).json({ error: 'This invite link was just used. Ask your Admin for a new one.' });
    }
    throw e;
  }

  const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  const company = db.prepare('SELECT * FROM companies WHERE id = ?').get(inv.company_id);
  const sToken = createSession(req, userRow, false);
  setSessionCookie(res, sToken, IDLE_TIMEOUT_S);
  audit({
    companyId: inv.company_id, userId, action: 'auth.invite.accepted',
    entityType: 'user', entityId: userId, ip: clientIp(req),
    detail: { role: inv.role, email: emailNorm },
  });
  res.status(201).json({
    ok: true,
    message: 'Account created — you are signed in.',
    user: publicUser(userRow, company),
  });
});

module.exports = router;
