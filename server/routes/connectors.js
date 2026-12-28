'use strict';
/**
 * Step 9 - Connectors API (billing / ERP).
 *
 * Admin configures, admin/analyst can see what happened, admin runs a sync.
 * The inbound push endpoint is deliberately outside the session wall: the
 * per-connector token IS the credential, it is hashed at rest, and it can only
 * ever create a dataset for review - never an import, never a decision.
 */
const express = require('express');
const { getDb, nowIso } = require('../db');
const { requireAuth, requireRole } = require('../rbac');
const { audit } = require('../audit');
const { encryptField, sha256 } = require('../crypto');
const {
  catalog, checkUrl, hostOf, tokenFor, listFor, runPull, runInbound, findByToken,
  checkPushLimit, MAX_FETCH_BYTES, PUSH_LIMIT, PUSH_IP_LIMIT,
} = require('../connectors');

const router = express.Router();

/* ---------------- the inbound (push) endpoint: token only ---------------- */

const inbound = express.Router();
const rawBody = express.raw({ type: '*/*', limit: (MAX_FETCH_BYTES / (1024 * 1024)) + 'mb' });

/**
 * express.raw throws on an oversized body; without catching it here the sender
 * sees a generic 500 and never learns why the push failed.
 */
function readPushedCsv(req, res, next) {
  rawBody(req, res, (err) => {
    if (!err) return next();
    if (err.type === 'entity.too.large') {
      const connector = findByToken(req.params.token);
      if (connector) {
        audit({
          companyId: connector.company_id, userId: connector.created_by || null,
          action: 'connector.push_rejected', entityType: 'connector', entityId: connector.id, ip: req.ip,
          detail: { reason: 'too_large' },
        });
      }
      return res.status(413).json({
        error: `That push is larger than ${MAX_FETCH_BYTES / (1024 * 1024)} MB. Nothing was stored - split it, or use a pull connector on the source's own export.`,
      });
    }
    return next(err);
  });
}

inbound.post('/:token', readPushedCsv, (req, res) => {
  const connector = findByToken(req.params.token);
  if (!connector) {
    // No company to attribute this to - an unknown token must not be able to
    // write anything, including an audit row against somebody else's tenant.
    return res.status(401).json({ error: 'Unknown or switched-off connector token.' });
  }
  const limited = checkPushLimit(connector.token_hash, req.ip);
  if (!limited.ok) {
    audit({
      companyId: connector.company_id, userId: connector.created_by || null,
      action: 'connector.push_rejected', entityType: 'connector', entityId: connector.id, ip: req.ip,
      detail: { reason: 'rate_limited', retryAfter: limited.retryAfter },
    });
    res.set('Retry-After', String(limited.retryAfter));
    return res.status(429).json({
      error: `Too many pushes: the limit is ${PUSH_LIMIT} per 10 minutes for a token (and ${PUSH_IP_LIMIT} per address). Nothing was stored. Try again in ${limited.retryAfter} seconds.`,
    });
  }
  // A JSON push may already have been parsed by the app-wide JSON parser, in
  // which case req.body is the record array itself. Treat it the same way.
  if (req.body && !Buffer.isBuffer(req.body) && typeof req.body === 'object' && Object.keys(req.body).length) {
    req.body = Buffer.from(JSON.stringify(Array.isArray(req.body) ? req.body : req.body));
  }
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    audit({
      companyId: connector.company_id, userId: connector.created_by || null,
      action: 'connector.push_rejected', entityType: 'connector', entityId: connector.id, ip: req.ip,
      detail: { reason: 'empty_body' },
    });
    return res.status(400).json({ error: 'Send the file in the request body: CSV, Excel (.xlsx/.xls) or JSON.' });
  }
  const out = runInbound(connector, req.body);
  audit({
    companyId: connector.company_id, userId: connector.created_by || null,
    action: out.ok ? 'connector.pushed' : 'connector.push_rejected',
    entityType: 'connector', entityId: connector.id, ip: req.ip,
    detail: { rows: out.rows || 0, datasetId: out.datasetId || null, error: out.error || null },
  });
  if (!out.ok) return res.status(400).json({ error: out.error });
  res.status(201).json({
    ok: true, datasetId: out.datasetId, rows: out.rows,
    message: `${out.rows} row(s) received. Open Data to clean, map and import them - nothing is used in dashboards until you do.`,
  });
  });

/* ---------------- the authenticated API ---------------- */

// Same wall as Data & uploads: connectors exist to produce datasets, so the
// people who can act on datasets are the only ones who see them.
router.use(requireAuth, requireRole('admin', 'analyst'));

router.get('/catalog', (req, res) => {
  res.json(catalog());
});

router.get('/', (req, res) => {
  const { connectors, runs } = listFor(req.user.companyId);
  res.json({
    connectors, runs,
    canConfigure: req.user.role === 'admin',
    canSync: req.user.role === 'admin',
    ...catalog(),
  });
});

router.post('/', requireRole('admin'), (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const kind = b.kind === 'inbound' ? 'inbound' : b.kind === 'pull' ? 'pull' : null;
  if (!name) return res.status(400).json({ error: 'Give the connector a name you will recognise later.' });
  if (!kind) return res.status(400).json({ error: 'Choose what kind of connector this is.' });

  const db = getDb();
  const ts = nowIso();
  let url = null;
  let authHeaderEnc = null;
  let token = null;
  let tokenHash = null;
  let hint = null;
  let provider = 'csv';
  let configJson = null;
  let oauthEnc = null;

  if (kind === 'pull') {
    const providers = require('../providers');
    provider = String(b.provider || 'csv');
    if (provider !== 'csv') {
      const v = providers.validate(provider, b);
      if (v.error) return res.status(400).json({ error: v.error });
      configJson = JSON.stringify(v.config);
      if (Object.keys(v.creds).length) {
        // Seed the credential blob. A vendor with OAuth needs a refresh token
        // now; an access token/API key is used as-is until it expires.
        const seed = { ...v.creds };
        if (seed.refresh_token && !seed.access_token) seed.access_token = null;
        oauthEnc = encryptField(JSON.stringify(seed));
      }
      // Display target: the folder, or the host the adapter will call.
      if (v.provider.id === 'folder') url = null;
      else {
        const shown = v.config.instance_url || v.config.base_url || v.config.url || null;
        if (shown) url = shown;
      }
    } else {
      const checked = checkUrl(b.url);
      if (checked.error) return res.status(400).json({ error: checked.error });
      url = checked.url;
      if (b.credential) authHeaderEnc = encryptField(String(b.credential).slice(0, 500));
    }
  } else {
    token = tokenFor();
    tokenHash = sha256(token);
    hint = token.slice(-6);
  }

  const info = db.prepare(`
    INSERT INTO connectors (company_id, name, kind, url, token_hash, token_hint, auth_header,
      provider, config_json, oauth_enc, enabled, created_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)
  `).run(req.user.companyId, name, kind, url, tokenHash, hint, authHeaderEnc,
    provider, configJson, oauthEnc, req.user.id, ts);
  const id = Number(info.lastInsertRowid);

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'connector.created',
    entityType: 'connector', entityId: id, ip: req.ip,
    detail: { name, kind, provider, host: url ? hostOf(url) : null, hasCredential: !!(authHeaderEnc || oauthEnc) },
  });

  res.status(201).json({
    ok: true,
    id,
    // The inbound token is shown exactly once; only its hash is stored.
    token: token || undefined,
    inboundUrl: token ? `/api/connector-in/${token}` : undefined,
    message: kind === 'pull'
      ? (provider === 'csv' ? 'Connector saved. Press Sync to fetch the file now.'
        : `Connector saved with the ${provider} adapter. Press Sync to pull now - the credential is stored encrypted and never shown again.`)
      : 'Connector saved. Copy the token now - it is not shown again.',
    ...listFor(req.user.companyId),
    ...catalog(),
  });
});

router.post('/:id/rotate', requireRole('admin'), (req, res) => {
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'Connector not found.' });
  if (c.kind !== 'inbound') return res.status(400).json({ error: 'Only a push connector has a token to rotate.' });
  const token = tokenFor();
  db.prepare('UPDATE connectors SET token_hash = ?, token_hint = ? WHERE id = ?')
    .run(sha256(token), token.slice(-6), c.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'connector.token_rotated',
    entityType: 'connector', entityId: c.id, ip: req.ip, detail: { name: c.name },
  });
  res.json({
    ok: true, token, inboundUrl: `/api/connector-in/${token}`,
    message: 'New token issued and the old one stopped working immediately.',
    ...listFor(req.user.companyId),
  });
});

/**
 * Replace a provider credential without recreating the connector - the common
 * case when a refresh token is rotated, a client secret is reissued, or a
 * vendor access token simply expires.
 *
 * The non-secret half of the config (tenant id, realm, spreadsheet id...)
 * already stored is kept, so an Admin only re-enters the half that changed.
 */
router.put('/:id/credential', requireRole('admin'), (req, res) => {
  const providers = require('../providers');
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'Connector not found.' });
  const provider = c.provider || 'csv';
  if (provider === 'csv' || provider === 'folder') {
    return res.status(400).json({ error: 'This connector does not use a provider credential.' });
  }
  let oldCfg = {};
  try { oldCfg = c.config_json ? JSON.parse(c.config_json) : {}; } catch (e) { oldCfg = {}; }
  let oldCreds = {};
  try { oldCreds = providers.readCreds(c); } catch (e) { oldCreds = {}; }

  const mergedBody = { ...oldCfg, ...(req.body || {}) };
  const v = providers.validate(provider, mergedBody);
  if (v.error) return res.status(400).json({ error: v.error });
  if (!Object.keys(v.creds).length && !req.body) {
    return res.status(400).json({ error: 'Send the new credential.' });
  }

  const nextCreds = { ...oldCreds, ...v.creds };
  // A new refresh token (or client secret) invalidates any cached access token.
  if (v.creds.refresh_token || v.creds.client_secret) {
    nextCreds.access_token = null;
    nextCreds.expires_at = null;
  }
  db.prepare('UPDATE connectors SET config_json = ?, oauth_enc = ?, oauth_expires_at = ? WHERE id = ?')
    .run(JSON.stringify(v.config), encryptField(JSON.stringify(nextCreds)), nextCreds.expires_at || null, c.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'connector.credential_replaced',
    entityType: 'connector', entityId: c.id, ip: req.ip,
    detail: { provider, keys: Object.keys(v.creds) },
  });
  res.json({
    ok: true,
    message: 'Credential replaced. The next sync will use it - press Test credential to try it now.',
    ...listFor(req.user.companyId),
  });
});

/**
 * Try the stored credential without importing anything: refresh the token and
 * stop. This is the check an Admin wants after pasting a refresh token, and it
 * never touches a dataset.
 */
router.post('/:id/test-credential', requireRole('admin'), async (req, res) => {
  const providers = require('../providers');
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'Connector not found.' });
  const provider = c.provider || 'csv';
  if (provider === 'csv' || provider === 'folder') {
    return res.status(400).json({ error: 'This connector does not use a provider credential.' });
  }
  let cfg = {};
  try { cfg = c.config_json ? JSON.parse(c.config_json) : {}; } catch (e) { cfg = {}; }
  try {
    await providers.ensureCreds(c, providers.PROVIDERS[provider], { force: true, cfg });
  } catch (e) {
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'connector.credential_rejected',
      entityType: 'connector', entityId: c.id, ip: req.ip, detail: { provider, error: e.message },
    });
    return res.status(502).json({ ok: false, error: e.message });
  }
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'connector.credential_tested',
    entityType: 'connector', entityId: c.id, ip: req.ip, detail: { provider },
  });
  res.json({ ok: true, message: 'The credential was accepted. A sync will use it.' });
});

router.put('/:id', requireRole('admin'), (req, res) => {
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'Connector not found.' });
  const enabled = req.body && req.body.enabled !== undefined ? (req.body.enabled ? 1 : 0) : c.enabled;
  db.prepare('UPDATE connectors SET enabled = ? WHERE id = ?').run(enabled, c.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'connector.updated',
    entityType: 'connector', entityId: c.id, ip: req.ip, detail: { enabled: !!enabled },
  });
  res.json({
    ok: true,
    message: enabled ? 'Connector switched on.' : 'Connector switched off. Its token stops working immediately.',
    ...listFor(req.user.companyId),
  });
});

router.delete('/:id', requireRole('admin'), (req, res) => {
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'Connector not found.' });
  db.prepare('DELETE FROM connector_runs WHERE connector_id = ?').run(c.id);
  db.prepare('DELETE FROM connectors WHERE id = ?').run(c.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'connector.deleted',
    entityType: 'connector', entityId: c.id, ip: req.ip, detail: { name: c.name },
  });
  res.json({ ok: true, message: 'Connector deleted. Datasets it already delivered are kept.', ...listFor(req.user.companyId) });
});

router.post('/:id/run', requireRole('admin', 'analyst'), async (req, res) => {
  const db = getDb();
  const c = db.prepare('SELECT * FROM connectors WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!c) return res.status(404).json({ error: 'Connector not found.' });
  if (!c.enabled) return res.status(400).json({ error: 'This connector is switched off.' });
  if (c.kind !== 'pull') {
    return res.status(400).json({ error: 'This connector waits for the other system to push to it - press nothing; send the file to its token URL.' });
  }
  const out = await runPull(c, req.user);
  audit({
    companyId: req.user.companyId, userId: req.user.id,
    action: out.ok ? 'connector.ran' : 'connector.run_failed',
    entityType: 'connector', entityId: c.id, ip: req.ip,
    detail: { provider: c.provider || 'csv', host: c.url ? hostOf(c.url) : null, rows: out.rows || 0, datasetId: out.datasetId || null, error: out.error || null },
  });
  const payload = {
    ok: out.ok,
    runId: out.runId,
    datasetId: out.datasetId || null,
    rows: out.rows || 0,
    error: out.error || null,
    message: out.ok
      ? `${out.rows} row(s) fetched. Open Data to clean, map and import them.`
      : `Sync failed: ${out.error} Nothing was imported and the reason is recorded against this connector.`,
    ...listFor(req.user.companyId),
  };
  res.status(out.ok ? 200 : 502).json(payload);
});

module.exports = { router, inbound };
