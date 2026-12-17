'use strict';
/**
 * Actions API (Phase 3): propose -> approve -> start -> complete, with
 * reject/cancel. Two-person approval enforced server-side; every transition
 * is audited and written to the Decision Ledger.
 */
const express = require('express');
const { getDb, nowIso } = require('../db');
const { requireAuth, requireExportRows } = require('../rbac');
const { audit } = require('../audit');
const {
  createAction, transition, getAction, permsFor, timelineFor,
  LIVE_STATUSES, PROPOSE_ROLES,
} = require('../actionflow');

const router = express.Router();
router.use(requireAuth);

const STATUS_ORDER = `CASE a.status
  WHEN 'proposed' THEN 0 WHEN 'approved' THEN 1 WHEN 'in_progress' THEN 2
  WHEN 'completed' THEN 3 WHEN 'rejected' THEN 4 ELSE 5 END`;

function sendError(res, e) {
  res.status(e.status || 500).json({ error: e.message || 'Something went wrong.' });
}

/* ---------------- list ---------------- */
router.get('/', (req, res) => {
  const db = getDb();
  const q = req.query || {};
  const dept = req.user.role === 'department' ? req.user.businessUnit : null;

  const where = ['a.company_id = ?'];
  const params = [req.user.companyId];
  if (dept) { where.push('a.unit = ?'); params.push(dept); }

  const status = String(q.status || 'live');
  if (status === 'live') {
    where.push(`a.status IN ('${LIVE_STATUSES.join("','")}')`);
  } else if (status === 'all') {
    // no status filter
  } else if (['proposed', 'approved', 'in_progress', 'completed', 'rejected', 'cancelled'].includes(status)) {
    where.push('a.status = ?');
    params.push(status);
  }
  if (q.q) {
    where.push('(a.title LIKE ? OR a.description LIKE ?)');
    params.push(`%${q.q}%`, `%${q.q}%`);
  }
  const whereSql = where.join(' AND ');

  const total = db.prepare(`SELECT COUNT(*) AS n FROM actions a WHERE ${whereSql}`)
    .get(...params).n;
  const pageSize = Math.min(Math.max(Number(q.pageSize) || 50, 1), 100);
  const page = Math.max(Number(q.page) || 1, 1);
  const items = db.prepare(`
    SELECT a.*, pu.name AS proposed_by_name, au.name AS approved_by_name,
      f.title AS finding_title, f.severity AS finding_severity, f.rule_code AS finding_rule
    FROM actions a
    LEFT JOIN users pu ON pu.id = a.proposed_by
    LEFT JOIN users au ON au.id = a.approved_by
    LEFT JOIN findings f ON f.id = a.finding_id
    WHERE ${whereSql}
    ORDER BY ${STATUS_ORDER}, a.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, (page - 1) * pageSize);

  const agg = db.prepare(`
    SELECT
      SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS awaiting,
      SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved_n,
      SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS inprog,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
      COALESCE(SUM(CASE WHEN status IN ('approved','in_progress','completed')
        THEN COALESCE(expected_base, 0) ELSE 0 END), 0) AS approved_value,
      COALESCE(SUM(CASE WHEN status = 'completed'
        THEN COALESCE(recovered_base, 0) ELSE 0 END), 0) AS recovered_value,
      SUM(CASE WHEN status = 'completed' AND recovered_amount > 0 THEN 1 ELSE 0 END) AS recovered_n
    FROM actions a WHERE ${whereSql}
  `).get(...params);
  const approvalAvg = db.prepare(`
    SELECT AVG((julianday(approved_at) - julianday(proposed_at)) * 24) AS h, COUNT(*) AS n
    FROM actions a WHERE ${whereSql} AND approved_at IS NOT NULL
  `).get(...params);

  // candidates for creating a new action (open findings without a live action)
  let candidates = [];
  const canPropose = PROPOSE_ROLES.includes(req.user.role);
  if (canPropose) {
    const cWhere = ["f.company_id = ?", "f.status = 'new'",
      `f.id NOT IN (SELECT finding_id FROM actions WHERE company_id = ? AND finding_id IS NOT NULL
        AND status IN ('proposed','approved','in_progress','completed'))`];
    const cParams = [req.user.companyId, req.user.companyId];
    if (dept) { cWhere.push('f.unit = ?'); cParams.push(dept); }
    candidates = db.prepare(`
      SELECT f.id, f.title, f.rule_code, f.subject_label, f.value, f.currency, f.severity, f.unit
      FROM findings f WHERE ${cWhere.join(' AND ')}
      ORDER BY COALESCE(f.value_base, 0) DESC, f.id ASC LIMIT 25
    `).all(...cParams);
  }

  res.json({
    items, total, page, pageSize,
    summary: {
      awaiting: agg.awaiting || 0, approvedCount: agg.approved_n || 0,
      inProgress: agg.inprog || 0, completed: agg.completed || 0,
      rejected: agg.rejected || 0, cancelled: agg.cancelled || 0,
      approvedValue: Math.round((agg.approved_value || 0) * 100) / 100,
      recoveredValue: Math.round((agg.recovered_value || 0) * 100) / 100,
      recoveredCount: agg.recovered_n || 0,
      approvalAvgHours: approvalAvg.n ? Math.round(approvalAvg.h * 10) / 10 : null,
      approvalAvgN: approvalAvg.n || 0,
    },
    canPropose,
    canExport: req.user.role === 'admin' || req.user.role === 'analyst',
    candidates,
    phaseNote: 'Nothing is ever executed without approval: proposals move forward only when a different approver (admin or executive) signs off. Every decision is recorded in the Decision Ledger.',
  });
});

/* ---------------- create ---------------- */
router.post('/', (req, res) => {
  try {
    const body = req.body || {};
    const action = createAction({
      companyId: req.user.companyId,
      actor: req.user,
      title: body.title,
      description: body.description,
      findingId: body.finding_id ? Number(body.finding_id) : null,
    });
    res.status(201).json({ ok: true, action, message: 'Action proposed. It needs approval before any work starts.' });
  } catch (e) { sendError(res, e); }
});

/* ---------------- detail ---------------- */
router.get('/:id', (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next(); // let /export etc. match their own routes
  const db = getDb();
  const a = getAction(req.user.companyId, Number(req.params.id));
  if (!a) return res.status(404).json({ error: 'Action not found.' });
  if (req.user.role === 'department' && a.unit !== req.user.businessUnit) {
    return res.status(404).json({ error: 'Action not found.' });
  }
  const ledger = db.prepare(`
    SELECT ts, actor_label, decision, summary, amount, currency, amount_base
    FROM ledger WHERE company_id = ? AND entity_type = 'action' AND entity_id = ?
    ORDER BY id ASC
  `).all(req.user.companyId, a.id);
  res.json({
    action: a,
    timeline: timelineFor(a),
    perms: permsFor(a, req.user),
    ledger,
    finding: a.finding_title ? {
      id: a.finding_id, title: a.finding_title, rule: a.finding_rule,
      severity: a.finding_severity, status: a.finding_status, subject: a.finding_subject,
    } : null,
    phaseNote: 'Approvals and completions are irreversible records - corrections happen by cancelling and proposing again, never by editing history.',
  });
});

/* ---------------- transitions ---------------- */
function transitionRoute(verb) {
  return (req, res) => {
    try {
      const body = req.body || {};
      const action = transition(req.user.companyId, Number(req.params.id), verb, req.user, {
        note: body.note, reason: body.reason, recoveredAmount: body.recovered_amount,
      });
      const messages = {
        approve: 'Approved. Work can now start - this is recorded in the Decision Ledger.',
        reject: 'Rejected with your reason - recorded in the Decision Ledger.',
        start: 'Work started (only after approval).',
        complete: 'Completed - the recovered amount is now tracked separately from identified leakage.',
        cancel: 'Cancelled with your reason - recorded in the Decision Ledger.',
      };
      res.json({ ok: true, action, message: messages[verb] });
    } catch (e) { sendError(res, e); }
  };
}
router.post('/:id/approve', transitionRoute('approve'));
router.post('/:id/reject', transitionRoute('reject'));
router.post('/:id/start', transitionRoute('start'));
router.post('/:id/complete', transitionRoute('complete'));
router.post('/:id/cancel', transitionRoute('cancel'));

/* ---------------- CSV / Excel export (role-gated + audited) ---------------- */
router.get('/export', requireExportRows, (req, res) => {
  const db = getDb();
  const dept = req.user.role === 'department' ? req.user.businessUnit : null;
  const where = ['a.company_id = ?'];
  const params = [req.user.companyId];
  if (dept) { where.push('a.unit = ?'); params.push(dept); }
  const rows = db.prepare(`
    SELECT a.*, pu.name AS proposed_by_name, au.name AS approved_by_name,
      f.rule_code AS finding_rule, f.subject_label AS finding_subject
    FROM actions a
    LEFT JOIN users pu ON pu.id = a.proposed_by
    LEFT JOIN users au ON au.id = a.approved_by
    LEFT JOIN findings f ON f.id = a.finding_id
    WHERE ${where.join(' AND ')}
    ORDER BY ${STATUS_ORDER}, a.id DESC
  `).all(...params);

  const table = rows.map(a => ({
    id: a.id, status: a.status, title: a.title,
    finding: a.finding_rule ? `${a.finding_rule} ${a.finding_subject || ''}`.trim() : '',
    expected_value: a.expected_value, currency: a.currency, expected_base: a.expected_base,
    recovered_amount: a.recovered_amount ?? '', recovered_base: a.recovered_base ?? '',
    proposed_by: a.proposed_by_name, proposed_at: a.proposed_at,
    approved_by: a.approved_by_name || '', approved_at: a.approved_at || '',
    completed_at: a.completed_at || '', unit: a.unit || '',
    completion_note: a.completion_note || '',
  }));

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'export.actions',
    entityType: 'export', entityId: 'actions', ip: null,
    detail: { format: req.query.format || 'csv', rows: table.length },
  });

  if (req.query.format === 'xlsx') {
    const XLSX = require('xlsx');
    const ws = XLSX.utils.json_to_sheet(table);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Actions');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="decision-layer-actions.xlsx"');
    return res.send(buf);
  }
  const headers = Object.keys(table[0] || { id: '', status: '' });
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const csv = '﻿' + [
    headers.join(','),
    ...table.map(r => headers.map(h => esc(r[h])).join(',')),
  ].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="decision-layer-actions.csv"');
  res.send(csv);
});

module.exports = router;
