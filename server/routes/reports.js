'use strict';
/**
 * Stakeholder Report API (Phase 3): one code-computed payload covering
 * outcomes (identified vs approved vs recovered - never merged), workflow
 * timings, rule performance and data health. Every number is calculated
 * here from stored rows; nothing is estimated.
 */
const express = require('express');
const { getDb } = require('../db');
const { requireAuth, requireExportRows } = require('../rbac');
const { audit } = require('../audit');
const { getFindingsSummary } = require('../detect');
const { dataHealth } = require('../metrics');
const { verifyChain } = require('../ledger');

const router = express.Router();
router.use(requireAuth);

function avgHours(sql, params) {
  const r = getDb().prepare(sql).get(...params);
  if (!r || !r.n) return null;
  return { avgHours: Math.round(r.h * 10) / 10, n: r.n };
}

function buildReport(user) {
  const db = getDb();
  const dept = user.role === 'department' ? user.businessUnit : null;
  const scope = dept ? ' AND unit = ?' : '';
  const scopeA = dept ? ' AND a.unit = ?' : ''; // alias-safe for JOIN queries
  const scopeP = dept ? [dept] : [];
  const base = process.env.BASE_CURRENCY || 'NGN';

  const fsum = getFindingsSummary(user.companyId, user);
  const health = dataHealth(user.companyId);

  /* ---- actions: status counts + values ---- */
  const byStatus = db.prepare(`
    SELECT status, COUNT(*) AS n,
      COALESCE(SUM(CASE WHEN status IN ('approved','in_progress','completed')
        THEN COALESCE(expected_base,0) ELSE 0 END), 0) AS expected_base,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN COALESCE(recovered_base,0) ELSE 0 END), 0) AS recovered_base
    FROM actions WHERE company_id = ?${scope}
    GROUP BY status
  `).all(user.companyId, ...scopeP);

  /* ---- losses prevented: completed actions with no cash recovered ---- */
  const prevented = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(expected_base,0)),0) AS v
    FROM actions WHERE company_id = ? AND status = 'completed'
      AND COALESCE(recovered_base, 0) = 0${scope}
  `).get(user.companyId, ...scopeP);

  /* ---- workflow timings (only from real timestamps) ---- */
  const tDetect = avgHours(`
    SELECT AVG((julianday(a.proposed_at) - julianday(f.first_detected_at)) * 24) AS h, COUNT(*) AS n
    FROM actions a JOIN findings f ON f.id = a.finding_id
    WHERE a.company_id = ? AND a.finding_id IS NOT NULL${scopeA}
  `, [user.companyId, ...scopeP]);
  const tApprove = avgHours(`
    SELECT AVG((julianday(a.approved_at) - julianday(a.proposed_at)) * 24) AS h, COUNT(*) AS n
    FROM actions a WHERE a.company_id = ? AND a.approved_at IS NOT NULL${scope}
  `, [user.companyId, ...scopeP]);
  const tComplete = avgHours(`
    SELECT AVG((julianday(a.completed_at) - julianday(a.approved_at)) * 24) AS h, COUNT(*) AS n
    FROM actions a WHERE a.company_id = ? AND a.completed_at IS NOT NULL${scope}
  `, [user.companyId, ...scopeP]);

  /* ---- rule performance ---- */
  const ruleRows = db.prepare(`
    SELECT rule_code,
      SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) AS open_n,
      SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed_n,
      SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved_n,
      COALESCE(SUM(CASE WHEN status = 'new' THEN COALESCE(value_base,0) ELSE 0 END), 0) AS open_base
    FROM findings WHERE company_id = ?${scope}
    GROUP BY rule_code ORDER BY open_n DESC
  `).all(user.companyId, ...scopeP);

  const auditCount = db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE company_id = ?')
    .get(user.companyId).n;
  const ledgerCount = user.role === 'department' ? null
    : db.prepare('SELECT COUNT(*) AS n FROM ledger WHERE company_id = ?').get(user.companyId).n;
  const chain = user.role === 'department' ? null : verifyChain(user.companyId);

  return {
    meta: {
      company: user.companyName, generatedAt: new Date().toISOString(),
      baseCurrency: base, isSample: !!user.companyIsSample,
      scopeNote: dept ? `Business unit scope: ${dept}` : 'Whole company',
    },
    outcomes: {
      identified: fsum.identified, identifiedCount: fsum.identifiedCount,
      baseline: fsum.baseline, change: fsum.baseline ? fsum.baseline.change : null,
      approved: fsum.approved, approvedCount: fsum.approvedCount,
      recovered: fsum.recovered, recoveredCount: fsum.recoveredCount,
      prevented: { count: prevented.n, value: Math.round(prevented.v * 100) / 100 },
      awaitingApproval: fsum.awaitingApproval,
    },
    timings: {
      detectionToProposal: tDetect,
      proposalToApproval: tApprove,
      approvalToCompletion: tComplete,
    },
    actionsByStatus: byStatus,
    rules: ruleRows.map(r => ({
      rule: r.rule_code, open: r.open_n, dismissed: r.dismissed_n,
      resolved: r.resolved_n, openValue: Math.round(r.open_base * 100) / 100,
    })),
    health: { score: health.score, flagged: health.flagged, excluded: health.excluded, insufficient: health.insufficient },
    governance: { auditCount, ledgerCount, ledgerChain: chain },
    notes: [
      'Every figure on this report is computed by code from stored rows - none is estimated.',
      'Identified, approved and recovered are three separate numbers and are never added together.',
      'Losses prevented counts completed actions that recovered no cash; their value is the rule-computed leakage those actions addressed, not a cash figure.',
      'Timings are averages over the actions that have real timestamps; "—" means no data yet, not zero.',
      fsum.baseline ? `Baseline captured ${new Date(fsum.baseline.capturedAt).toISOString().slice(0, 10)} at ${Math.round(fsum.baseline.identified).toLocaleString('en-US')} ${base} identified.` : 'Baseline will be captured on the first detection run.',
      ...(user.companyIsSample ? ['This company uses clearly-labelled SAMPLE data.'] : []),
    ],
  };
}

router.get('/stakeholder', (req, res) => {
  res.json(buildReport(req.user));
});

/* CSV export of the same report (role-gated + audited) */
router.get('/stakeholder/csv', requireExportRows, (req, res) => {
  const r = buildReport(req.user);
  const base = r.meta.baseCurrency;
  const rows = [];
  const push = (section, metric, value, note) => rows.push({ section, metric, value, note });
  push('Meta', 'Company', r.meta.company, r.meta.scopeNote);
  push('Meta', 'Generated at', r.meta.generatedAt, r.meta.isSample ? 'SAMPLE DATA' : '');
  push('Meta', 'Base currency', base, '');
  push('Outcomes', 'Identified leakage', r.outcomes.identified, `${r.outcomes.identifiedCount} open findings - rule-based, not cash`);
  push('Outcomes', 'Approved for recovery', r.outcomes.approved, `${r.outcomes.approvedCount} approved actions - authorisation, not cash`);
  push('Outcomes', 'Recovered (actual cash)', r.outcomes.recovered, `${r.outcomes.recoveredCount} completed actions with recovery`);
  push('Outcomes', 'Baseline', r.outcomes.baseline ? r.outcomes.baseline.identified : '', r.outcomes.baseline ? `captured ${r.outcomes.baseline.capturedAt}` : 'not yet captured');
  push('Outcomes', 'Change vs baseline', r.outcomes.change ?? '', 'new leakage minus resolved');
  push('Outcomes', 'Losses prevented', r.outcomes.prevented.value, `${r.outcomes.prevented.count} completed actions with no cash recovered`);
  push('Outcomes', 'Awaiting approval', r.outcomes.awaitingApproval, 'proposals pending');
  for (const [k, label] of [['detectionToProposal', 'Detection to proposal (hours)'],
    ['proposalToApproval', 'Proposal to approval (hours)'],
    ['approvalToCompletion', 'Approval to completion (hours)']]) {
    const t = r.timings[k];
    push('Timings', label, t ? t.avgHours : 'n/a', t ? `n=${t.n}` : 'no data yet - shown as n/a, not zero');
  }
  for (const s of r.actionsByStatus) push('Actions by status', s.status, s.n, `approved value ${s.expected_base || 0} ${base}; recovered ${s.recovered_base || 0} ${base}`);
  for (const rule of r.rules) push('Findings by rule', rule.rule, rule.open, `open value ${rule.openValue} ${base}; dismissed ${rule.dismissed}; resolved ${rule.resolved}`);
  push('Governance', 'Audit entries', r.governance.auditCount, 'hash-chained, tamper-evident');
  if (r.governance.ledgerCount !== null) {
    push('Governance', 'Decision Ledger entries', r.governance.ledgerCount,
      r.governance.ledgerChain && r.governance.ledgerChain.ok ? 'chain verified' : 'chain check failed');
  }
  r.notes.forEach((n, i) => push('Notes', `note ${i + 1}`, '', n));

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'export.report',
    entityType: 'export', entityId: 'stakeholder-report', ip: null,
    detail: { format: 'csv', rows: rows.length },
  });
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const headers = ['section', 'metric', 'value', 'note'];
  const csv = '﻿' + [
    headers.join(','),
    ...rows.map(row => headers.map(h => esc(row[h])).join(',')),
  ].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="stakeholder-report.csv"');
  res.send(csv);
});

module.exports = router;
