'use strict';
/** Auth endpoints: login, MFA, session info, password change/reset. */
const express = require('express');
const rateLimit = require('express-rate-limit');
const qrcode = require('qrcode');
const {
  login, verifyMfa, setSessionCookie, revokeSession, revokeAllSessions,
  clientIp, checkPasswordPolicy, startMfaEnrol, confirmMfa, disableMfa,
  changePassword, requestPasswordReset, resetPassword, publicUser,
  SESSION_COOKIE, IDLE_TIMEOUT_S,
} = require('../auth');
const { audit } = require('../audit');
const { requireAuth, accessFor } = require('../rbac');
const { getDb } = require('../db');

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
      .get(require('../crypto').sha256(token));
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
  if (!req.user) return res.status(401).json({ error: 'Not signed in.' });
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
      current: s.last_seen === req.session?.expiresAt ? false : undefined,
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

router.post('/password/forgot', authLimiter, (req, res) => {
  const r = requestPasswordReset(req, (req.body || {}).email);
  res.json(r);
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

module.exports = router;
