'use strict';
/**
 * Drafts - work in progress, kept on the account (Step 9 follow-up:
 * "nothing is lost, even after a refresh or logging out").
 *
 * A draft is a small JSON blob per person per key ("case-wizard", later
 * others). It is scoped to the user AND the company: another person on the
 * same device cannot read it, and another tenant never sees it. Contents are
 * deliberately NOT audited - a half-written case description is not evidence,
 * and copying it into the tamper-evident log would spread it further.
 */
const express = require('express');
const { getDb, nowIso } = require('../db');
const { requireAuth } = require('../rbac');

const router = express.Router();
router.use(requireAuth);

const KEY_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MAX_BYTES = 32 * 1024;

function readDraft(userId, key) {
  const db = getDb();
  const row = db.prepare('SELECT payload, updated_at FROM user_drafts WHERE user_id = ? AND key = ?')
    .get(userId, key);
  if (!row) return null;
  let payload = null;
  try { payload = JSON.parse(row.payload); } catch (e) { payload = null; }
  return { payload, updatedAt: row.updated_at };
}

router.get('/', (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT key, updated_at, length(payload) AS bytes FROM user_drafts WHERE user_id = ? ORDER BY updated_at DESC')
    .all(req.user.id);
  res.json({ drafts: rows.map((r) => ({ key: r.key, updatedAt: r.updated_at, bytes: r.bytes })) });
});

router.get('/:key', (req, res) => {
  if (!KEY_RE.test(req.params.key)) return res.status(400).json({ error: 'That is not a draft name.' });
  const found = readDraft(req.user.id, req.params.key);
  res.json({ key: req.params.key, payload: found ? found.payload : null, updatedAt: found ? found.updatedAt : null });
});

router.put('/:key', (req, res) => {
  const key = req.params.key;
  if (!KEY_RE.test(key)) return res.status(400).json({ error: 'That is not a draft name.' });
  const payload = req.body && req.body.payload !== undefined ? req.body.payload : req.body;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ error: 'A draft is a set of fields, not a bare value.' });
  }
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > MAX_BYTES) {
    return res.status(413).json({ error: 'That draft is too big to keep (32 KB limit).' });
  }
  const ts = nowIso();
  const db = getDb();
  db.prepare(`
    INSERT INTO user_drafts (company_id, user_id, key, payload, updated_at)
    VALUES (?,?,?,?,?)
    ON CONFLICT(user_id, key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
  `).run(req.user.companyId, req.user.id, key, json, ts);
  res.json({ ok: true, key, updatedAt: ts, bytes: Buffer.byteLength(json) });
});

router.delete('/:key', (req, res) => {
  if (!KEY_RE.test(req.params.key)) return res.status(400).json({ error: 'That is not a draft name.' });
  const db = getDb();
  const info = db.prepare('DELETE FROM user_drafts WHERE user_id = ? AND key = ?').run(req.user.id, req.params.key);
  res.json({ ok: true, removed: Number(info.changes) });
});

module.exports = { router, readDraft, KEY_RE, MAX_BYTES };
