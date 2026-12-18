'use strict';
/**
 * Phase 2 - Findings API: list/detail with evidence, detection runs,
 * dismiss/undo (audited), rule catalogue + thresholds.
 * RBAC: department users are scoped to their business unit on the server;
 * dismiss/run require analyst or admin.
 */
const express = require('express');
const { getDb, nowIso } = require('./../db');
const { audit } = require('./../audit');
const { requireAuth, requireRole, maskRows, maskRow, auditView } = require('./../rbac');
const {
  CATALOG, getRuleConfigs, runDetection, getFindingsSummary, money,
} = require('./../detect');

const router = express.Router();
router.use(requireAuth);

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const STATUSES = ['new', 'dismissed', 'resolved'];

function unitScopeSql(user) {
  if (user.role === 'department' && user.businessUnit) {
    return { sql: ' AND unit = ?', params: [user.businessUnit] };
  }
  return { sql: '', params: [] };
}

/* ---------------- summary / outcomes ---------------- */
router.get('/summary', (req, res) => {
  res.json(getFindingsSummary(req.user.companyId, req.user));
});

/* ---------------- rule catalogue ---------------- */
router.get('/rules', (req, res) => {
  const configs = getRuleConfigs(req.user.companyId);
  const db = getDb();
  const counts = {};
  for (const r of db.prepare(`
    SELECT rule_code, COUNT(*) AS n FROM findings
    WHERE company_id=? AND status='new' GROUP BY rule_code
  `).all(req.user.companyId)) counts[r.rule_code] = r.n;
  const { SCREEN_CATALOG, SCREEN_CODES } = require('../screen');
  res.json({
    rules: configs.map(c => ({
      code: c.code, name: c.name, problem: c.problem, description: c.description,
      checks: c.checks, valueMethod: c.valueMethod, severityBasis: c.severityBasis,
      enabled: c.enabled, thresholdDefs: c.thresholds, thresholdValues: c.values,
      updatedAt: c.updatedAt, openFindings: counts[c.code] || 0,
    })),
    screening: SCREEN_CATALOG.map(c => ({
      code: c.code, name: c.name, problem: 'company screening',
      description: c.description, checks: c.checks,
      valueMethod: c.valueMethod, severityBasis: c.severityBasis,
      enabled: true, openFindings: counts[c.code] || 0,
      static: true,
    })),
    canEdit: req.user.role === 'admin',
    note: 'Rules are executable code, not AI. Each card states exactly what it checks and how value is computed.',
  });
});

/* Admin: enable/disable + thresholds */
router.put('/rules/:code', requireRole('admin'), (req, res) => {
  const db = getDb();
  const cat = CATALOG.find(c => c.code === req.params.code);
  if (!cat) return res.status(404).json({ error: 'Unknown rule.' });
  const body = req.body || {};

  let thresholds = { ...cat.defaults };
  const stored = db.prepare('SELECT * FROM rules WHERE company_id=? AND code=?')
    .get(req.user.companyId, cat.code);
  if (stored && stored.thresholds_json) {
    try { thresholds = { ...thresholds, ...JSON.parse(stored.thresholds_json) }; } catch (e) { /* keep */ }
  }
  if (body.thresholds && typeof body.thresholds === 'object') {
    for (const def of cat.thresholds) {
      const v = Number(body.thresholds[def.key]);
      if (Number.isFinite(v)) {
        if (v < def.min || v > def.max) {
          return res.status(400).json({ error: `${def.label} must be between ${def.min} and ${def.max}.` });
        }
        thresholds[def.key] = v;
      }
    }
  }
  const enabled = body.enabled === undefined ? (stored ? !!stored.enabled : true) : !!body.enabled;
  // sanity: critical threshold must not sit below high threshold
  if (cat.code === 'OVERDUE_INVOICE' && thresholds.critical_days <= thresholds.high_days) {
    return res.status(400).json({ error: 'Critical days must be greater than high days.' });
  }
  if (cat.code === 'UNAPPROVED_DISCOUNT' && thresholds.high_percent <= thresholds.percent) {
    return res.status(400).json({ error: 'High-severity percent must be greater than the flag percent.' });
  }

  db.prepare(`
    INSERT INTO rules (company_id, code, enabled, thresholds_json, updated_by, updated_at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(company_id, code) DO UPDATE SET
      enabled=excluded.enabled, thresholds_json=excluded.thresholds_json,
      updated_by=excluded.updated_by, updated_at=excluded.updated_at
  `).run(req.user.companyId, cat.code, enabled ? 1 : 0, JSON.stringify(thresholds), req.user.id, nowIso());

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'rules.updated',
    entityType: 'rule', entityId: cat.code, ip: null,
    detail: { enabled, thresholds },
  });
  res.json({ ok: true, message: enabled === false ? `${cat.name} disabled.` : 'Rule updated. Run detection to apply.' });
});

/* ---------------- run detection ---------------- */
router.post('/run', requireRole('admin', 'analyst'), (req, res) => {
  try {
    const result = runDetection(req.user.companyId, req.user);
    res.json({
      ok: true, ...result,
      message: `Detection complete: ${result.new} new, ${result.updated} refreshed, ` +
        `${result.resolved} no longer matching. Identified total: ${money(result.identified, 'NGN')} (not recovered).`,
    });
  } catch (e) {
    console.error('[detect] run failed:', e);
    res.status(500).json({ error: 'Detection failed: ' + e.message });
  }
});

/* ---------------- list ---------------- */
router.get('/', (req, res) => {
  const db = getDb();
  const q = req.query;

  const clauses = ['f.company_id = ?'];
  const params = [req.user.companyId];

  if (q.severity && SEVERITIES.includes(q.severity)) { clauses.push('f.severity = ?'); params.push(q.severity); }
  if (q.status && STATUSES.includes(q.status)) { clauses.push('f.status = ?'); params.push(q.status); }
  else if (!q.status) { clauses.push("f.status != 'resolved'"); } // default: hide resolved
  if (q.rule) { clauses.push('f.rule_code = ?'); params.push(q.rule); }

  // Server-side business-unit scope: department users ALWAYS see only their unit,
  // regardless of (or in addition to) any filter they send.
  const deptUnit = req.user.role === 'department' && req.user.businessUnit
    ? req.user.businessUnit : null;
  if (deptUnit) { clauses.push('f.unit = ?'); params.push(deptUnit); }
  else if (q.unit) { clauses.push('f.unit = ?'); params.push(q.unit); }

  if (q.region) { clauses.push('f.region = ?'); params.push(q.region); }
  if (q.from) { clauses.push('f.first_detected_at >= ?'); params.push(q.from); }
  if (q.to) { clauses.push('f.first_detected_at <= ?'); params.push(q.to + 'T23:59:59.999Z'); }
  if (q.q) {
    clauses.push('(LOWER(f.title) LIKE ? OR LOWER(f.subject_label) LIKE ? OR LOWER(f.explanation) LIKE ?)');
    const like = `%${String(q.q).toLowerCase()}%`;
    params.push(like, like, like);
  }

  const where = clauses.join(' AND ');
  const page = Math.max(1, parseInt(q.page || '1', 10));
  const pageSize = Math.min(100, parseInt(q.pageSize || '25', 10));

  const total = db.prepare(`SELECT COUNT(*) AS n FROM findings f WHERE ${where}`).get(...params).n;
  const rows = db.prepare(`
    SELECT f.*, u.name AS dismissed_by_name
    FROM findings f LEFT JOIN users u ON u.id = f.dismissed_by
    WHERE ${where}
    ORDER BY CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
             f.value_base DESC, f.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, (page - 1) * pageSize);

  res.json({
    items: rows.map(f => ({
      id: f.id, ruleCode: f.rule_code, title: f.title, severity: f.severity,
      value: f.value, currency: f.currency, valueBase: f.value_base, status: f.status,
      subjectType: f.subject_type, subjectLabel: f.subject_label,
      unit: f.unit, region: f.region,
      firstDetectedAt: f.first_detected_at, lastDetectedAt: f.last_detected_at,
      dismissedAt: f.dismissed_at, dismissReason: f.dismiss_reason,
      dismissedBy: f.dismissed_by_name || null,
      explanation: f.explanation,
    })),
    total, page, pageSize,
    summary: getFindingsSummary(req.user.companyId, req.user),
    canRun: req.user.role === 'admin' || req.user.role === 'analyst',
    canDismiss: req.user.role === 'admin' || req.user.role === 'analyst',
  });
});

/* ---------------- detail + evidence ---------------- */
router.get('/:id', (req, res) => {
  const db = getDb();
  const scope = unitScopeSql(req.user);
  const f = db.prepare(`
    SELECT * FROM findings WHERE id = ? AND company_id = ?${scope.sql}
  `).get(Number(req.params.id), req.user.companyId, ...scope.params);
  if (!f) return res.status(404).json({ error: 'Finding not found (or outside your business unit).' });

  const cat = CATALOG.find(c => c.code === f.rule_code);
  const { SCREEN_CATALOG } = require('../screen');
  const screenCat = SCREEN_CATALOG.find(c => c.code === f.rule_code);
  const cfg = getRuleConfigs(req.user.companyId).find(c => c.code === f.rule_code);

  // fetch evidence rows (masked by role), grouped with dataset info
  let evidence = [];
  try {
    const items = JSON.parse(f.evidence_json || '[]');
    const seen = new Set();
    for (const ev of items) {
      if (!ev.kind || !ev.id || seen.has(ev.kind + ':' + ev.id)) continue;
      seen.add(ev.kind + ':' + ev.id);
      const row = db.prepare(`SELECT * FROM ${ev.kind} WHERE id = ? AND company_id = ?`)
        .get(ev.id, req.user.companyId);
      if (!row) continue;
      const ds = row.dataset_id
        ? db.prepare('SELECT id, name, filename, is_sample FROM datasets WHERE id=? AND company_id=?')
            .get(row.dataset_id, req.user.companyId)
        : null;
      evidence.push({
        kind: ev.kind, label: ev.label || ev.kind,
        row: maskRow(req.user, row),
        dataset: ds,
      });
    }
  } catch (e) { evidence = []; }

  // Phase 3: linked action (at most one live action per finding)
  const liveAction = db.prepare(`
    SELECT id, title, status, recovered_amount, recovered_currency
    FROM actions WHERE company_id = ? AND finding_id = ?
      AND status IN ('proposed','approved','in_progress','completed')
  `).get(req.user.companyId, f.id) || null;

  auditView(req, 'finding', f.id, { rule: f.rule_code });
  res.json({
    finding: {
      id: f.id, ruleCode: f.rule_code, title: f.title, severity: f.severity,
      value: f.value, currency: f.currency, valueBase: f.value_base, status: f.status,
      explanation: f.explanation,
      subjectType: f.subject_type, subjectLabel: f.subject_label,
      unit: f.unit, region: f.region,
      firstDetectedAt: f.first_detected_at, lastDetectedAt: f.last_detected_at,
      resolvedAt: f.resolved_at,
      dismissedAt: f.dismissed_at, dismissReason: f.dismiss_reason,
      runId: f.run_id,
    },
    rule: cat ? {
      code: cat.code, name: cat.name, problem: cat.problem, description: cat.description,
      checks: cat.checks, valueMethod: cat.valueMethod, severityBasis: cat.severityBasis,
      config: cfg ? cfg.values : cat.defaults, enabled: cfg ? cfg.enabled : true,
    } : screenCat ? {
      code: screenCat.code, name: screenCat.name, problem: 'company screening',
      description: screenCat.description, checks: screenCat.checks,
      valueMethod: screenCat.valueMethod, severityBasis: screenCat.severityBasis,
      config: {}, enabled: true,
    } : null,
    evidence,
    baseCurrency: process.env.BASE_CURRENCY || 'NGN',
    canDismiss: req.user.role === 'admin' || req.user.role === 'analyst',
    action: liveAction,
    canProposeAction: !liveAction && f.status === 'new'
      && ['admin', 'analyst', 'department'].includes(req.user.role),
    phaseNote: 'Actions move proposed -> approved -> in progress -> completed; nothing executes without a different approver signing off. Dismissing a finding is a review judgement, recorded in the audit log and Decision Ledger.',
  });
});

/* ---------------- dismiss / undo ---------------- */
router.post('/:id/dismiss', requireRole('admin', 'analyst'), (req, res) => {
  const db = getDb();
  const f = db.prepare('SELECT * FROM findings WHERE id=? AND company_id=?')
    .get(Number(req.params.id), req.user.companyId);
  if (!f) return res.status(404).json({ error: 'Finding not found.' });
  if (f.status === 'dismissed') return res.status(400).json({ error: 'Already dismissed.' });
  const reason = String((req.body || {}).reason || '').trim();
  if (reason.length < 3) return res.status(400).json({ error: 'A short reason is required (it is audited).' });

  db.prepare(`
    UPDATE findings SET status='dismissed', dismissed_at=?, dismissed_by=?, dismiss_reason=?
    WHERE id=? AND company_id=?
  `).run(nowIso(), req.user.id, reason.slice(0, 500), f.id, req.user.companyId);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'finding.dismissed',
    entityType: 'finding', entityId: f.id, ip: null,
    detail: { rule: f.rule_code, subject: f.subject_label, reason: reason.slice(0, 500), valueBase: f.value_base },
  });
  const { appendEntry } = require('../ledger');
  appendEntry({
    companyId: req.user.companyId, actorId: req.user.id, actorLabel: req.user.name || req.user.email,
    decision: 'finding.dismissed', entityType: 'finding', entityId: f.id,
    summary: `Dismissed ${f.rule_code} finding ${f.subject_label || f.id} - ${reason.slice(0, 500)}`,
    amount: f.value, currency: f.currency, amountBase: f.value_base,
  });
  res.json({ ok: true, message: 'Dismissed. It no longer counts toward identified leakage (reversible).' });
});

router.post('/:id/undismiss', requireRole('admin', 'analyst'), (req, res) => {
  const db = getDb();
  const f = db.prepare('SELECT * FROM findings WHERE id=? AND company_id=?')
    .get(Number(req.params.id), req.user.companyId);
  if (!f) return res.status(404).json({ error: 'Finding not found.' });
  if (f.status !== 'dismissed') return res.status(400).json({ error: 'This finding is not dismissed.' });
  db.prepare(`
    UPDATE findings SET status='new', dismissed_at=NULL, dismissed_by=NULL, dismiss_reason=NULL
    WHERE id=? AND company_id=?
  `).run(f.id, req.user.companyId);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'finding.undismissed',
    entityType: 'finding', entityId: f.id, ip: null,
    detail: { rule: f.rule_code, subject: f.subject_label },
  });
  const { appendEntry } = require('../ledger');
  appendEntry({
    companyId: req.user.companyId, actorId: req.user.id, actorLabel: req.user.name || req.user.email,
    decision: 'finding.restored', entityType: 'finding', entityId: f.id,
    summary: `Restored ${f.rule_code} finding ${f.subject_label || f.id} to open findings`,
    amount: f.value, currency: f.currency, amountBase: f.value_base,
  });
  res.json({ ok: true, message: 'Restored to open findings.' });
});

module.exports = router;
