'use strict';
/**
 * Decision Ledger (Phase 3): append-only, hash-chained record of every
 * money-relevant decision. One chain per company. Tamper-evident exactly
 * like the audit log, but business-facing: who decided what, why, and what
 * it delivered (expected vs actual amounts kept apart).
 */
const crypto = require('crypto');
const { getDb, nowIso } = require('./db');

function canonical(r, prevHash) {
  // Stored values only, in fixed order - never reformat numbers.
  return prevHash + JSON.stringify([
    r.company_id, r.ts, r.actor_id, r.actor_label, r.decision,
    r.entity_type, r.entity_id, r.summary, r.amount, r.currency, r.amount_base,
  ]);
}

function hashOf(r, prevHash) {
  return crypto.createHash('sha256').update(canonical(r, prevHash)).digest('hex');
}

/**
 * Append a decision. Must be called inside the same logical operation it
 * describes (callers write audit + ledger together).
 */
function appendEntry({
  companyId, actorId = null, actorLabel, decision,
  entityType, entityId, summary,
  amount = null, currency = null, amountBase = null, caseId = null,
}) {
  const db = getDb();
  const last = db.prepare('SELECT hash FROM ledger WHERE company_id = ? ORDER BY id DESC LIMIT 1')
    .get(companyId);
  const prev = last ? last.hash : 'GENESIS';
  const ts = nowIso();
  const row = {
    company_id: companyId, ts, actor_id: actorId, actor_label: String(actorLabel),
    decision, entity_type: entityType, entity_id: entityId, summary: String(summary),
    amount: amount === undefined ? null : amount,
    currency: currency === undefined ? null : currency,
    amount_base: amountBase === undefined ? null : amountBase,
  };
  const hash = hashOf(row, prev);
  const info = db.prepare(`
    INSERT INTO ledger (company_id, ts, actor_id, actor_label, decision, entity_type,
      entity_id, summary, amount, currency, amount_base, case_id, prev_hash, hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(companyId, ts, row.actor_id, row.actor_label, decision, entityType, entityId,
    row.summary, row.amount, row.currency, row.amount_base, caseId ?? null, prev, hash);
  return { id: Number(info.lastInsertRowid), ...row, prev_hash: prev, hash };
}

/** Verify the whole per-company chain. Returns {ok, checked, brokenAt?}. */
function verifyChain(companyId) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM ledger WHERE company_id = ? ORDER BY id ASC')
    .all(companyId);
  let prev = 'GENESIS';
  let checked = 0;
  for (const r of rows) {
    if (r.prev_hash !== prev) {
      return { ok: false, checked, brokenAt: r.id, reason: 'previous-hash mismatch' };
    }
    if (hashOf(r, prev) !== r.hash) {
      return { ok: false, checked, brokenAt: r.id, reason: 'entry-hash mismatch' };
    }
    prev = r.hash;
    checked++;
  }
  return { ok: true, checked };
}

module.exports = { appendEntry, verifyChain };
