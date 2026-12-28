'use strict';
/**
 * Outbound webhooks — how the rest of a company's stack hears about things.
 *
 * A subscription is an endpoint plus a list of events ("case.created",
 * "action.approved", "audit.*", or "*"). Every event becomes a **delivery row**
 * before it is sent, so a customer's outage is a queue, not a data loss: the
 * `webhooks` job (or the next emit) retries with backoff and gives up loudly
 * after five attempts.
 *
 * Every request is signed:
 *   X-DL-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 * The receiver recomputes it and also rejects an old timestamp, which is what
 * stops a captured request from being replayed. `verifySignature()` is exported
 * so the documentation and the tests run the same code a customer would.
 *
 * Nothing here trusts a customer URL with a redirect: `redirect: 'manual'` and
 * a 3xx counts as a failure (a 302 into an internal address would otherwise
 * turn a webhook into SSRF).
 */
const crypto = require('crypto');
const { getDb, nowIso } = require('./db');
const { encryptField, decryptField } = require('./crypto');
const { audit } = require('./audit');

const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 5000;

function sign(secret, body, timestamp) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function signatureHeader(secret, body, timestamp = Math.floor(Date.now() / 1000)) {
  return `t=${timestamp},v1=${sign(secret, body, timestamp)}`;
}

/** What a receiver does. Exported so docs and tests exercise this exact code. */
function verifySignature({ secret, body, header, toleranceSeconds = 300, now = Date.now() }) {
  const parts = String(header || '').split(',').reduce((acc, p) => {
    const i = p.indexOf('=');
    if (i > 0) acc[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    return acc;
  }, {});
  if (!parts.t || !parts.v1) return { ok: false, reason: 'malformed signature header' };
  const age = Math.abs(Math.floor(now / 1000) - Number(parts.t));
  if (!Number.isFinite(age) || age > toleranceSeconds) return { ok: false, reason: 'timestamp outside the tolerance window' };
  const expected = sign(secret, body, parts.t);
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'signature mismatch' };
  return { ok: true };
}

function eventMatches(events, event) {
  const list = String(events || '*').split(',').map(s => s.trim()).filter(Boolean);
  if (list.includes('*')) return true;
  return list.some((pattern) => {
    if (pattern === event) return true;
    if (pattern.endsWith('.*')) return event.startsWith(pattern.slice(0, -1));
    return false;
  });
}

/**
 * Record an event for every subscribed endpoint and try to deliver it now.
 * Never throws: a webhook is a courtesy to another system, not part of the
 * transaction that produced it.
 */
function emit(event, companyId, data = {}, { endpoints = null } = {}) {
  try {
    const db = getDb();
    const subs = (endpoints || db.prepare('SELECT * FROM webhook_endpoints WHERE company_id = ? AND enabled = 1').all(companyId))
      .filter((e) => eventMatches(e.events, event));
    if (!subs.length) return { queued: 0 };
    const ts = nowIso();
    const payloadBase = { event, companyId, at: ts, data };
    let queued = 0;
    for (const ep of subs) {
      const payload = JSON.stringify({ id: null, ...payloadBase });
      const info = db.prepare(`
        INSERT INTO webhook_deliveries (endpoint_id, company_id, event, payload, status, attempts, created_at, next_attempt_at)
        VALUES (?,?,?,?, 'pending', 0, ?, ?)
      `).run(ep.id, companyId, event, payload, ts, ts);
      // Put the real delivery id inside the payload, so a receiver can dedupe.
      db.prepare('UPDATE webhook_deliveries SET payload = ? WHERE id = ?')
        .run(JSON.stringify({ id: Number(info.lastInsertRowid), ...payloadBase }), Number(info.lastInsertRowid));
      queued++;
    }
    // Fire the first attempt off the request path; the job is the safety net.
    setImmediate(() => { flush(3).catch(() => {}); });
    return { queued };
  } catch (e) {
    console.error('[webhooks] emit failed:', e.message);
    return { queued: 0, error: e.message };
  }
}

function backoffMinutes(attempts) {
  return Math.min(60, Math.pow(2, Math.max(1, attempts)));
}

/** Deliver due rows. Returns counts, never throws on a customer's failure. */
async function flush(limit = 25) {
  const db = getDb();
  const now = nowIso();
  const rows = db.prepare(`
    SELECT d.*, e.url, e.secret_enc
    FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
    WHERE d.status IN ('pending','failed') AND e.enabled = 1 AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
    ORDER BY d.id LIMIT ?
  `).all(now, limit);

  const result = { attempted: rows.length, delivered: 0, failed: 0 };
  for (const row of rows) {
    const secret = decryptField(row.secret_enc);
    const timestamp = Math.floor(Date.now() / 1000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let ok = false;
    let code = null;
    let error = null;
    try {
      const res = await fetch(row.url, {
        method: 'POST',
        redirect: 'manual', // a redirect would be an SSRF vector
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'decision-layer-webhooks/1',
          'X-DL-Event': row.event,
          'X-DL-Delivery': String(row.id),
          'X-DL-Signature': signatureHeader(secret, row.payload, timestamp),
        },
        body: row.payload,
        signal: controller.signal,
      });
      code = res.status;
      ok = res.status >= 200 && res.status < 300;
      if (!ok) error = `endpoint answered ${res.status}`;
      // Drain so the socket is reusable.
      await res.arrayBuffer().catch(() => {});
    } catch (e) {
      error = e.name === 'AbortError' ? `no answer within ${TIMEOUT_MS / 1000}s` : String(e.message || e);
    } finally {
      clearTimeout(timer);
    }

    const attempts = row.attempts + 1;
    if (ok) {
      db.prepare(`UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, response_code = ?, delivered_at = ?, error = NULL WHERE id = ?`)
        .run(attempts, code, nowIso(), row.id);
      db.prepare('UPDATE webhook_endpoints SET last_status = ?, last_at = ? WHERE id = ?').run('delivered', nowIso(), row.endpoint_id);
      result.delivered++;
    } else {
      const abandon = attempts >= MAX_ATTEMPTS;
      db.prepare(`UPDATE webhook_deliveries SET status = ?, attempts = ?, response_code = ?, error = ?, next_attempt_at = ? WHERE id = ?`)
        .run(abandon ? 'abandoned' : 'failed', attempts, code, String(error).slice(0, 400),
          new Date(Date.now() + backoffMinutes(attempts) * 60000).toISOString(), row.id);
      db.prepare('UPDATE webhook_endpoints SET last_status = ?, last_at = ? WHERE id = ?')
        .run(abandon ? 'abandoned' : 'failed', nowIso(), row.endpoint_id);
      result.failed++;
      if (abandon) {
        audit({
          companyId: row.company_id, userId: null, action: 'integration.webhook.abandoned',
          entityType: 'webhook_delivery', entityId: row.id, ip: null,
          detail: { event: row.event, attempts, lastError: String(error).slice(0, 200) },
        });
      }
    }
  }
  return result;
}

/** Rows still waiting - what the job reports and the Admin screen shows. */
function pending(companyId = null, limit = 20) {
  const db = getDb();
  const sql = `SELECT d.*, e.url FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
    WHERE d.status IN ('pending','failed') ${companyId ? 'AND d.company_id = ?' : ''}
    ORDER BY d.id LIMIT ?`;
  const rows = companyId ? db.prepare(sql).all(companyId, limit) : db.prepare(sql).all(limit);
  return rows.map(r => ({
    id: r.id, endpointId: r.endpoint_id, event: r.event, status: r.status,
    attempts: r.attempts, responseCode: r.response_code, error: r.error,
    createdAt: r.created_at, nextAttemptAt: r.next_attempt_at, url: r.url,
  }));
}

/* ---------------- subscriptions ---------------- */

const EVENTS = [
  'case.created', 'case.stage_changed', 'case.comment',
  'action.approved', 'action.completed',
  'finding.created', 'dataset.imported', 'report.exported',
  'connector.run', 'audit.*',
];

function createEndpoint(companyId, user, { url, events = '*', description = '' } = {}) {
  const db = getDb();
  let parsed;
  try { parsed = new URL(String(url)); } catch (e) { return { error: 'That is not a URL.', status: 400 }; }
  if (!/^https?:$/.test(parsed.protocol)) return { error: 'The endpoint must be http or https.', status: 400 };
  // Refuse the obvious SSRF shapes before they become an outbound request.
  const host = parsed.hostname.toLowerCase();
  // Cloud metadata endpoints are refused outright, with no escape hatch: there
  // is no legitimate business reason to send a company event to 169.254.169.254,
  // and that address is how an SSRF becomes stolen cloud credentials.
  const metadata = /^169\.254\./.test(host) || host === 'metadata.google.internal'
    || host === 'metadata' || /^100\.100\.100\.200$/.test(host) || /^fd00:ec2::254$/.test(host);
  if (metadata) {
    return { error: 'That address is the cloud metadata service. Webhooks may never point there.', status: 400 };
  }
  const privateHost = host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '[::1]'
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  // A company's own internal receiver is a real use case (an on-prem ERP), so
  // there is a documented escape hatch - but metadata is never behind it.
  if (privateHost && process.env.ALLOW_PRIVATE_WEBHOOKS !== 'true') {
    return { error: 'That address is on a private or loopback network. Set ALLOW_PRIVATE_WEBHOOKS=true only if you really mean it.', status: 400 };
  }
  const listed = String(events).trim() || '*';
  if (listed !== '*' && !listed.split(',').map(s => s.trim()).every((e) => EVENTS.includes(e) || e.endsWith('.*'))) {
    return { error: `Unknown event. Use " * ", or any of: ${EVENTS.join(', ')}`, status: 400 };
  }
  const secret = 'whsec_' + crypto.randomBytes(24).toString('hex');
  const info = db.prepare(`
    INSERT INTO webhook_endpoints (company_id, url, secret_enc, events, description, enabled, created_by, created_at)
    VALUES (?,?,?,?,?,1,?,?)
  `).run(companyId, parsed.toString(), encryptField(secret), listed, String(description).slice(0, 200), user ? user.id : null, nowIso());
  audit({
    companyId, userId: user ? user.id : null, action: 'integration.webhook.created',
    entityType: 'webhook_endpoint', entityId: Number(info.lastInsertRowid), ip: null,
    detail: { url: parsed.toString(), events: listed },
  });
  return {
    ok: true,
    id: Number(info.lastInsertRowid),
    secret,
    note: 'This signing secret is shown once and stored encrypted-adjacent (AES-256-GCM). Verify X-DL-Signature with it.',
  };
}

function listEndpoints(companyId) {
  const db = getDb();
  return db.prepare(`
    SELECT id, url, events, description, enabled, created_at, last_status, last_at
    FROM webhook_endpoints WHERE company_id = ? ORDER BY id
  `).all(companyId).map(e => ({
    id: e.id, url: e.url, events: e.events, description: e.description, enabled: !!e.enabled,
    createdAt: e.created_at, lastStatus: e.last_status, lastAt: e.last_at,
  }));
}

function deleteEndpoint(companyId, id, user) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM webhook_endpoints WHERE id = ? AND company_id = ?').get(id, companyId);
  if (!row) return { error: 'No such endpoint.', status: 404 };
  db.prepare('DELETE FROM webhook_endpoints WHERE id = ?').run(id);
  audit({
    companyId, userId: user ? user.id : null, action: 'integration.webhook.deleted',
    entityType: 'webhook_endpoint', entityId: id, ip: null, detail: { url: row.url },
  });
  return { ok: true };
}

/** Send a synthetic event to one endpoint, so "does my receiver work?" is one click. */
async function testEndpoint(companyId, id, user) {
  const db = getDb();
  const ep = db.prepare('SELECT * FROM webhook_endpoints WHERE id = ? AND company_id = ?').get(id, companyId);
  if (!ep) return { error: 'No such endpoint.', status: 404 };
  const out = emit('webhook.test', companyId, { message: 'Test from Decision Layer.', requestedBy: user ? user.email : null }, { endpoints: [ep] });
  const flushed = await flush(5);
  audit({
    companyId, userId: user ? user.id : null, action: 'integration.webhook.tested',
    entityType: 'webhook_endpoint', entityId: id, ip: null, detail: { queued: out.queued, ...flushed },
  });
  return { ok: true, queued: out.queued, ...flushed };
}

module.exports = {
  EVENTS, emit, flush, pending, createEndpoint, listEndpoints, deleteEndpoint, testEndpoint,
  sign, signatureHeader, verifySignature, eventMatches, MAX_ATTEMPTS,
};
