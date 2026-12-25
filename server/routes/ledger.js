'use strict';
/**
 * Decision Ledger API (Phase 3): append-only, hash-chained record of every
 * money-relevant decision. Department users don't get the company-wide
 * ledger (it spans units); admin/analyst/executive do.
 */
const express = require('express');
const { getDb } = require('../db');
const { requireAuth, requireRole } = require('../rbac');
const { verifyChain } = require('../ledger');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'analyst', 'executive'));

router.get('/', (req, res) => {
  const db = getDb();
  const q = req.query || {};
  const total = db.prepare('SELECT COUNT(*) AS n FROM ledger WHERE company_id = ?')
    .get(req.user.companyId).n;
  const pageSize = Math.min(Math.max(Number(q.pageSize) || 50, 1), 100);
  const page = Math.max(Number(q.page) || 1, 1);
  const items = db.prepare(`
    SELECT id, ts, actor_label, decision, entity_type, entity_id, summary,
      amount, currency, amount_base, prev_hash, hash
    FROM ledger WHERE company_id = ?
    ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(req.user.companyId, pageSize, (page - 1) * pageSize);
  res.json({
    items, total, page, pageSize,
    chain: verifyChain(req.user.companyId),
    note: 'Append-only: entries are hash-chained like the audit log. Editing or deleting any entry breaks verification.',
  });
});

router.get('/verify', (req, res) => {
  res.json(verifyChain(req.user.companyId));
});

module.exports = router;
