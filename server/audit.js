'use strict';
/**
 * Tamper-evident audit log.
 * Each entry is hash-chained: hash = sha256(prev_hash + payload).
 * Any edit/deletion of a past row breaks verification.
 * Records: logins, views of sensitive data, exports, approvals, changes.
 */
const { getDb, nowIso } = require('./db');
const { sha256 } = require('./crypto');

const GENESIS = 'GENESIS';

function lastHash(companyId) {
  const db = getDb();
  const row = db.prepare(
    'SELECT hash FROM audit_log WHERE company_id = ? ORDER BY id DESC LIMIT 1'
  ).get(companyId);
  return row ? row.hash : GENESIS;
}

function canonicalPayload(e) {
  return JSON.stringify([
    e.companyId, e.userId ?? null, e.action, e.entityType ?? null,
    e.entityId ?? null, e.detail ?? null, e.ip ?? null, e.ts,
  ]);
}

/**
 * Append an audit entry. Never throws into the request path for logging
 * failures of the caller - but DOES throw inside transactions it owns.
 */
function audit(e) {
  const db = getDb();
  const ts = e.ts || nowIso();
  const prev = lastHash(e.companyId);
  // Hash over EXACTLY the values stored, so verification recomputes byte-for-byte.
  const detailStr = e.detail ? JSON.stringify(e.detail) : null;
  const entityIdStr = e.entityId != null ? String(e.entityId) : null;
  const payload = {
    companyId: e.companyId, userId: e.userId ?? null, action: e.action,
    entityType: e.entityType ?? null, entityId: entityIdStr,
    detail: detailStr, ip: e.ip ?? null, ts,
  };
  const hash = sha256(prev + canonicalPayload(payload));
  db.prepare(`
    INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, detail, ip, ts, prev_hash, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    e.companyId, e.userId ?? null, e.action, e.entityType ?? null,
    entityIdStr, detailStr, e.ip ?? null, ts, prev, hash
  );
  return hash;
}

/** Recompute the whole chain for a company. Returns {ok, checked, brokenAt}. */
function verifyChain(companyId) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM audit_log WHERE company_id = ? ORDER BY id ASC'
  ).all(companyId);
  let prev = GENESIS;
  for (const r of rows) {
    if (r.prev_hash !== prev) {
      return { ok: false, checked: rows.length, brokenAt: r.id, reason: 'previous hash mismatch' };
    }
    const expected = sha256(prev + canonicalPayload({
      companyId: r.company_id, userId: r.user_id, action: r.action,
      entityType: r.entity_type, entityId: r.entity_id, detail: r.detail,
      ip: r.ip, ts: r.ts,
    }));
    if (expected !== r.hash) {
      return { ok: false, checked: rows.length, brokenAt: r.id, reason: 'entry hash mismatch (content altered)' };
    }
    prev = r.hash;
  }
  return { ok: true, checked: rows.length, brokenAt: null };
}

function listAudit(companyId, { limit = 100, offset = 0, action = null, userId = null } = {}) {
  const db = getDb();
  let sql = `SELECT a.*, u.name AS user_name, u.email AS user_email
             FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
             WHERE a.company_id = ?`;
  const params = [companyId];
  if (action) { sql += ' AND a.action = ?'; params.push(action); }
  if (userId) { sql += ' AND a.user_id = ?'; params.push(userId); }
  sql += ' ORDER BY a.id DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);
  const rows = db.prepare(sql).all(...params);
  const total = db.prepare(
    'SELECT COUNT(*) AS c FROM audit_log WHERE company_id = ?' +
    (action ? ' AND action = ?' : '')
  ).get(companyId, ...(action ? [action] : [])).c;
  return { rows: rows.map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })), total };
}

module.exports = { audit, verifyChain, listAudit };
