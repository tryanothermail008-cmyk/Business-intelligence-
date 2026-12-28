'use strict';
/**
 * Phase 9 - the connections screen, server side.
 *
 * Everything that lets a company's existing systems talk to this one:
 *   - SSO          `/api/auth/sso/*` (public start/callback) + Admin config
 *   - Offsite      S3-compatible backup destination
 *   - Webhooks     outbound subscriptions + deliveries + retry
 *   - Connectors   a cadence, so a pull happens on a schedule
 *   - Audit out    forwarding the audit chain to a SIEM (existing feature)
 *
 * Admin-only writes that change where data goes are gated by step-up (password
 * re-entry), because "add a webhook" is a data-exfiltration action in disguise.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const { getDb, nowIso } = require('../db');
const { requireAuth, requireRole } = require('../rbac');
const { audit } = require('../audit');
const { verifyStepUp } = require('../auth');
const { sha256 } = require('../crypto');
const oidc = require('../oidc');
const webhooks = require('../webhooks');
const offsite = require('../offsite');
const auditforward = require('../auditforward');

const router = express.Router();
const ssoPublic = express.Router();

/**
 * SSO start/callback are unauthenticated by necessity (they are the way in), so
 * they get the same budget as a password login: enough for a real person on a
 * bad day, not enough to enumerate tenants or hammer an IdP through us.
 */
ssoPublic.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Please wait a few minutes and try again.' },
}));

function stepUp(req, res) {
  const r = verifyStepUp(req.user, (req.body || {}).confirmPassword);
  if (!r.ok) {
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'security.step_up.failed',
      entityType: 'user', entityId: req.user.id, ip: req.ip, detail: { route: req.path },
    });
    res.status(401).json({
      error: 'step_up_required',
      message: 'Confirm your password to change where company data goes. A session on its own is not enough.',
    });
    return false;
  }
  return true;
}

/* ============================ public SSO ============================ */

/** Which companies show an "Sign in with SSO" option, and for what domain. */
ssoPublic.get('/providers', (req, res) => {
  res.json({ ok: true, providers: oidc.publicProviders() });
});

/**
 * Start a sign-in. `?email=` picks the company by domain (only a domain that an
 * Admin configured resolves); `?company=` picks it by slug for a bookmark.
 */
ssoPublic.get('/start', async (req, res) => {
  const db = getDb();
  let companyId = null;
  let redirectAfter = '#/cases';
  if (typeof req.query.next === 'string' && /^#\/[\w\-/?=&.]*$/.test(req.query.next)) redirectAfter = req.query.next;

  if (req.query.email) {
    const row = oidc.companyForEmail(req.query.email);
    if (!row) {
      return res.status(404).json({
        error: 'no_sso',
        message: `No company here has single sign-on configured for that email domain. Sign in with your password instead.`,
      });
    }
    companyId = row.company_id;
  } else if (req.query.company) {
    const c = db.prepare('SELECT id FROM companies WHERE slug = ?').get(String(req.query.company));
    if (!c) return res.status(404).json({ error: 'no_sso', message: 'No such company.' });
    companyId = c.id;
  } else {
    return res.status(400).json({ error: 'missing', message: 'Pass ?email=your@company.com or ?company=slug.' });
  }

  const base = publicBaseUrl(req);
  const out = await oidc.startLogin({ companyId, baseUrl: base, redirectAfter });
  if (out.error) {
    audit({ companyId, userId: null, action: 'auth.sso.start_failed', entityType: 'company', entityId: companyId, ip: req.ip, detail: { error: out.error } });
    return res.status(out.status || 502).json({ error: 'sso_failed', message: out.error });
  }
  audit({ companyId, userId: null, action: 'auth.sso.started', entityType: 'company', entityId: companyId, ip: req.ip, detail: { redirectUri: out.redirectUri } });
  res.json({ ok: true, url: out.url });
});

/**
 * The IdP sends the browser here. On success we mint a normal session cookie
 * (same table, same idle/absolute limits, same "sign out everywhere") and
 * redirect to the app; on failure we redirect to the sign-in screen with a
 * short code, never with the raw error (which can contain IdP internals).
 */
ssoPublic.get('/callback', async (req, res) => {
  // Express 4 does not catch a rejected async handler; without this the browser
  // (or the IdP) would wait forever on a bug instead of seeing a clean retry.
  try {
    return await ssoCallback(req, res);
  } catch (e) {
    console.error('[sso] callback failed:', e && e.stack || e);
    if (!res.headersSent) res.redirect(302, '/?#/login?sso_error=failed');
    return undefined;
  }
});

async function ssoCallback(req, res) {
  const fail = (code) => {
    const q = new URLSearchParams({ sso_error: code });
    res.redirect(302, `/?#/login?${q.toString()}`);
  };
  if (req.query.error) {
    audit({ companyId: null, userId: null, action: 'auth.sso.denied', entityType: 'sso', entityId: null, ip: req.ip, detail: { error: String(req.query.error).slice(0, 80) } });
    return fail('denied');
  }
  const base = publicBaseUrl(req);
  const out = await oidc.finishLogin({ code: req.query.code, state: req.query.state, baseUrl: base });
  if (out.error) {
    audit({ companyId: null, userId: null, action: 'auth.sso.failed', entityType: 'sso', entityId: null, ip: req.ip, detail: { error: out.error.slice(0, 200) } });
    return fail('failed');
  }
  const auth = require('../auth');
  const user = getDb().prepare('SELECT * FROM users WHERE id = ?').get(out.userId);
  const token = auth.createSession(req, user, false);
  auth.setSessionCookie(res, token, auth.ABS_TIMEOUT_S);
  getDb().prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), user.id);
  audit({
    companyId: out.companyId, userId: user.id, action: 'auth.sso.login',
    entityType: 'user', entityId: user.id, ip: req.ip, detail: { email: out.email, amr: 'oidc' },
  });
  res.redirect(302, `/${out.redirectAfter || '#/cases'}`);
}

function publicBaseUrl(req) {
  const configured = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (configured) return configured;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

/* ============================ admin: overview ============================ */

router.use(requireAuth);

router.get('/', requireRole('admin', 'analyst'), (req, res) => {
  const companyId = req.user.companyId;
  const db = getDb();
  const connectors = db.prepare('SELECT id, name, kind, url, last_status, last_run_at, sync_minutes, next_sync_at, enabled FROM connectors WHERE company_id = ? ORDER BY id').all(companyId);
  res.json({
    ok: true,
    sso: oidc.publicConfig(companyId),
    offsite: offsite.publicConfig(companyId),
    webhooks: webhooks.listEndpoints(companyId),
    webhookEvents: webhooks.EVENTS,
    webhookPending: webhooks.pending(companyId, 10),
    connectors: connectors.map(c => ({
      id: c.id, name: c.name, kind: c.kind, host: safeHost(c.url), enabled: !!c.enabled,
      lastStatus: c.last_status, lastRunAt: c.last_run_at,
      syncMinutes: c.sync_minutes, nextSyncAt: c.next_sync_at,
    })),
    auditForward: db.prepare('SELECT id, url, enabled, last_status, last_at FROM audit_forwards WHERE company_id = ?').all(companyId),
    sendable: !!process.env.MAIL_HTTP_URL || !!process.env.SMTP_HOST,
  });
});

function safeHost(value) {
  try { return new URL(value).host; } catch (e) { return null; }
}

/* ============================ admin: SSO ============================ */

router.get('/sso', requireRole('admin'), (req, res) => {
  res.json({ ok: true, config: oidc.publicConfig(req.user.companyId), redirectUri: '/api/auth/sso/callback' });
});

router.put('/sso', requireRole('admin'), (req, res) => {
  if (!stepUp(req, res)) return;
  const out = oidc.saveConfig(req.user.companyId, req.user, req.body || {});
  if (out.error) return res.status(out.status || 400).json({ error: 'invalid', message: out.error });
  res.json(out);
});

/** Read the IdP's discovery document and report what we found. */
router.post('/sso/verify', requireRole('admin'), async (req, res) => {
  const cfg = oidc.getConfig(req.user.companyId);
  if (!cfg) return res.status(400).json({ error: 'not_configured', message: 'Save an issuer and client ID first.' });
  try {
    const doc = await oidc.discover(cfg.issuer, { force: true });
    res.json({
      ok: true,
      issuer: doc.issuer,
      authorizationEndpoint: doc.authorization_endpoint,
      tokenEndpoint: doc.token_endpoint,
      jwksUri: doc.jwks_uri,
      pkce: (doc.code_challenge_methods_supported || []).includes('S256'),
      scopes: doc.scopes_supported || null,
    });
  } catch (e) {
    res.status(502).json({ error: 'unreachable', message: e.message });
  }
});

/* ============================ admin: webhooks ============================ */

router.get('/webhooks', requireRole('admin'), (req, res) => {
  res.json({ ok: true, endpoints: webhooks.listEndpoints(req.user.companyId), events: webhooks.EVENTS, pending: webhooks.pending(req.user.companyId, 20) });
});

router.post('/webhooks', requireRole('admin'), (req, res) => {
  if (!stepUp(req, res)) return;
  const out = webhooks.createEndpoint(req.user.companyId, req.user, req.body || {});
  if (out.error) return res.status(out.status || 400).json({ error: 'invalid', message: out.error });
  res.status(201).json(out);
});

router.delete('/webhooks/:id', requireRole('admin'), (req, res) => {
  if (!stepUp(req, res)) return;
  const out = webhooks.deleteEndpoint(req.user.companyId, Number(req.params.id), req.user);
  if (out.error) return res.status(out.status || 400).json({ error: 'not_found', message: out.error });
  res.json(out);
});

router.post('/webhooks/:id/test', requireRole('admin'), async (req, res) => {
  const out = await webhooks.testEndpoint(req.user.companyId, Number(req.params.id), req.user);
  if (out.error) return res.status(out.status || 400).json({ error: 'failed', message: out.error });
  res.json(out);
});

/** Drain the queue now instead of waiting for the job. */
router.post('/webhooks/flush', requireRole('admin'), async (req, res) => {
  const out = await webhooks.flush(50);
  res.json({ ok: true, ...out });
});

/* ============================ admin: offsite ============================ */

router.get('/offsite', requireRole('admin'), (req, res) => {
  res.json({ ok: true, config: offsite.publicConfig(req.user.companyId), signer: offsite.awsTestVector().matches });
});

router.put('/offsite', requireRole('admin'), (req, res) => {
  if (!stepUp(req, res)) return;
  const out = offsite.saveConfig(req.user.companyId, req.user, req.body || {});
  if (out.error) return res.status(out.status || 400).json({ error: 'invalid', message: out.error });
  res.json(out);
});

router.post('/offsite/check', requireRole('admin'), async (req, res) => {
  const out = await offsite.check(req.user.companyId);
  if (!out.ok) return res.status(502).json({ error: 'unreachable', message: out.error });
  res.json(out);
});

/** Push the most recent local backup object up, so "offsite" is provable now. */
router.post('/offsite/upload-latest', requireRole('admin'), async (req, res) => {
  if (!stepUp(req, res)) return;
  const dir = process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups');
  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter(f => /^decision-layer-.*\.(db\.enc|db)$/.test(f))
      .map(f => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
  } catch (e) { files = []; }
  if (!files.length) return res.status(400).json({ error: 'no_backup', message: 'There is no local backup to upload yet. Create one first.' });
  const latest = path.join(dir, files[0].f);
  const out = await offsite.uploadBackup(req.user.companyId, req.user, { file: latest, manifestFile: latest + '.json' });
  if (out.error) return res.status(out.status || 502).json({ error: 'upload_failed', message: out.error });
  res.json(out);
});

/* ============================ admin: audit forwarding ============================ */

router.get('/audit-forward', requireRole('admin'), (req, res) => {
  res.json({ ok: true, targets: auditforward.list(req.user.companyId) });
});

router.put('/audit-forward', requireRole('admin'), (req, res) => {
  if (!stepUp(req, res)) return;
  const out = auditforward.configure(req.user.companyId, req.user, req.body || {});
  if (out.error) return res.status(out.status || 400).json({ error: 'invalid', message: out.error });
  res.json(out);
});

router.post('/audit-forward/test', requireRole('admin'), async (req, res) => {
  const out = await auditforward.selfTest(req.user.companyId, Number((req.body || {}).id));
  if (out.error) return res.status(out.status || 400).json({ error: 'failed', message: out.error });
  res.json(out);
});

router.post('/audit-forward/flush', requireRole('admin'), async (req, res) => {
  const out = await auditforward.run(req.user.companyId);
  res.json({ ok: true, ...out });
});

/* ============================ admin: connector cadence ============================ */

router.patch('/connectors/:id/sync', requireRole('admin'), (req, res) => {
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?').get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'not_found', message: 'No such connector.' });
  const raw = (req.body || {}).syncMinutes;
  const minutes = raw === null || raw === '' || raw === 0 ? null : Number(raw);
  if (minutes !== null && (!Number.isFinite(minutes) || minutes < 5 || minutes > 10080)) {
    return res.status(400).json({ error: 'invalid', message: 'Sync interval must be between 5 minutes and 7 days, or blank for manual only.' });
  }
  db.prepare('UPDATE connectors SET sync_minutes = ?, next_sync_at = ? WHERE id = ?')
    .run(minutes, minutes ? new Date(Date.now() + minutes * 60000).toISOString() : null, c.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'connector.schedule_changed',
    entityType: 'connector', entityId: c.id, ip: req.ip, detail: { syncMinutes: minutes },
  });
  res.json({ ok: true, id: c.id, syncMinutes: minutes });
});

/** Run one connector now (the same path the job takes). */
router.post('/connectors/:id/run', requireRole('admin', 'analyst'), async (req, res) => {
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?').get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'not_found', message: 'No such connector.' });
  const { runPull } = require('../connectors');
  const out = await runPull(c, req.user, 'manual');
  if (c.sync_minutes) {
    db.prepare('UPDATE connectors SET next_sync_at = ? WHERE id = ?')
      .run(new Date(Date.now() + c.sync_minutes * 60000).toISOString(), c.id);
  }
  if (!out.ok) return res.status(502).json({ error: 'pull_failed', message: out.error, runId: out.runId });
  res.json(out);
});

module.exports = { router, ssoPublic, publicBaseUrl };
