'use strict';
/**
 * Audit forwarding to a SIEM / log pipeline (Splunk HEC, Elastic, Datadog,
 * Sentinel, a Kafka bridge - anything that takes NDJSON over HTTPS).
 *
 * The audit table is already append-only and hash-chained per company; this is
 * the pipe that gets it *out* of the building before someone deletes the disk.
 * `last_id` is a cursor, so a receiver outage means a backlog, not a gap, and
 * re-sending the same id twice is harmless because the auditor's own id is in
 * the payload.
 *
 * Each batch is signed the same way as a webhook, so a collector can tell our
 * rows from anyone else's POST to the same URL.
 */
const crypto = require('crypto');
const { getDb, nowIso } = require('./db');
const { encryptField, decryptField } = require('./crypto');
const { audit } = require('./audit');
const { signatureHeader } = require('./webhooks');

const BATCH = 200;
const TIMEOUT_MS = 8000;

function list(companyId) {
  return getDb().prepare('SELECT id, url, enabled, last_id, last_at, last_status, created_at, secret_enc FROM audit_forwards WHERE company_id = ?')
    .all(companyId)
    .map(r => ({
      id: r.id, url: r.url, enabled: !!r.enabled, lastId: r.last_id,
      lastAt: r.last_at, lastStatus: r.last_status, createdAt: r.created_at,
      signing: !!r.secret_enc,
    }));
}

function configure(companyId, user, { url, secret = null, enabled = true, forwardId = null }) {
  const db = getDb();
  let parsed;
  try { parsed = new URL(String(url)); } catch (e) { return { error: 'That is not a URL.', status: 400 }; }
  if (!/^https?:$/.test(parsed.protocol)) return { error: 'The collector must be http or https.', status: 400 };
  const row = forwardId
    ? db.prepare('SELECT * FROM audit_forwards WHERE id = ? AND company_id = ?').get(forwardId, companyId)
    : null;
  if (forwardId && !row) return { error: 'No such forwarding target.', status: 404 };
  const ts = nowIso();
  if (row) {
    db.prepare('UPDATE audit_forwards SET url = ?, enabled = ?, secret_enc = ? WHERE id = ?')
      .run(parsed.toString(), enabled ? 1 : 0, secret ? encryptField(String(secret)) : row.secret_enc, row.id);
  } else {
    db.prepare('INSERT INTO audit_forwards (company_id, url, enabled, secret_enc, created_at) VALUES (?,?,?,?,?)')
      .run(companyId, parsed.toString(), enabled ? 1 : 0, secret ? encryptField(String(secret)) : null, ts);
  }
  audit({
    companyId, userId: user ? user.id : null, action: 'integration.audit_forward.configured',
    entityType: 'audit_forward', entityId: row ? row.id : null, ip: null,
    detail: { url: parsed.toString(), enabled: !!enabled, signed: !!secret },
  });
  return { ok: true, targets: list(companyId) };
}

/** Push everything since the cursor. Returns counts; learn from `failed`. */
async function run(companyId = null) {
  const db = getDb();
  const targets = companyId
    ? db.prepare('SELECT * FROM audit_forwards WHERE company_id = ? AND enabled = 1').all(companyId)
    : db.prepare('SELECT * FROM audit_forwards WHERE enabled = 1').all();
  const results = [];
  for (const t of targets) {
    const rows = db.prepare(`SELECT * FROM audit_log WHERE company_id = ? AND id > ? ORDER BY id LIMIT ?`)
      .all(t.company_id, t.last_id, BATCH);
    if (!rows.length) { results.push({ id: t.id, sent: 0, status: 'skipped' }); continue; }
    const body = rows.map(r => JSON.stringify({
      id: r.id, at: r.ts, companyId: r.company_id, actorUserId: r.user_id,
      action: r.action, entityType: r.entity_type, entityId: r.entity_id, ip: r.ip,
      detail: r.detail, prevHash: r.prev_hash, hash: r.hash,
    })).join('\n');
    const headers = { 'Content-Type': 'application/x-ndjson' };
    if (t.secret_enc) headers['X-DL-Signature'] = signatureHeader(decryptField(t.secret_enc), body);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let ok = false;
    let status = null;
    let error = null;
    try {
      const res = await fetch(t.url, { method: 'POST', headers, body, signal: ctrl.signal, redirect: 'manual' });
      status = res.status;
      ok = res.status >= 200 && res.status < 300;
      if (!ok) error = `collector answered ${res.status}`;
      await res.arrayBuffer().catch(() => {});
    } catch (e) {
      error = e.name === 'AbortError' ? `no answer within ${TIMEOUT_MS / 1000}s` : String(e.message || e);
    } finally { clearTimeout(timer); }

    if (ok) {
      db.prepare('UPDATE audit_forwards SET last_id = ?, last_at = ?, last_status = ? WHERE id = ?')
        .run(rows[rows.length - 1].id, nowIso(), 'ok', t.id);
      results.push({ id: t.id, sent: rows.length, status: 'ok', lastId: rows[rows.length - 1].id });
    } else {
      db.prepare('UPDATE audit_forwards SET last_at = ?, last_status = ? WHERE id = ?')
        .run(nowIso(), String(error).slice(0, 200), t.id);
      results.push({ id: t.id, sent: 0, status: 'failed', error });
    }
  }
  return { targets: targets.length, results, sent: results.reduce((s, r) => s + r.sent, 0) };
}

/** One synthetic line, so "is my collector reachable?" is answerable. */
async function selfTest(companyId, forwardId) {
  const db = getDb();
  const t = db.prepare('SELECT * FROM audit_forwards WHERE id = ? AND company_id = ?').get(forwardId, companyId);
  if (!t) return { error: 'No such forwarding target.', status: 404 };
  const line = JSON.stringify({
    id: 0, at: nowIso(), companyId, action: 'integration.audit_forward.test',
    detail: 'Synthetic line from Decision Layer; nothing was changed.', signatureDemo: true,
  });
  const headers = { 'Content-Type': 'application/x-ndjson' };
  if (t.secret_enc) headers['X-DL-Signature'] = signatureHeader(decryptField(t.secret_enc), line);
  try {
    const res = await fetch(t.url, { method: 'POST', headers, body: line, redirect: 'manual' });
    return { ok: res.ok, status: res.status, message: res.ok ? 'The collector accepted a test line.' : `The collector answered ${res.status}.` };
  } catch (e) {
    return { error: `Could not reach the collector: ${e.message}`, status: 502 };
  }
}

module.exports = { list, configure, run, selfTest, BATCH };
