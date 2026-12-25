'use strict';
/**
 * Public (no account) endpoints — sample mode only.
 * Deliberately narrow: returns ONLY rows flagged kind='sample', with the
 * server-computed money trio. Nothing real, nothing cross-company.
 */
const express = require('express');
const { getDb } = require('../db');
const { caseStats, STAGES, STAGE_RESPONSIBLE } = require('../cases');

const router = express.Router();

router.get('/sample-cases', (req, res) => {
  const db = getDb();
  const rows = db.prepare(
    "SELECT * FROM cases WHERE kind = 'sample' ORDER BY id"
  ).all();
  const currency = process.env.BASE_CURRENCY || 'NGN';
  res.json({
    note: 'Preview of the sample cases — public annual-report figures, not verified findings.',
    currency,
    cases: rows.map(c => {
      const s = caseStats(db, c);
      return {
        id: c.id,
        name: c.name,
        summary: c.summary,
        stage: c.stage,
        severity: c.severity,
        dueDate: c.due_date,
        found: s.found,
        approved: s.approved,
        received: s.received,
        openFindings: s.openFindings,
        sampleLabel: c.sample_label,
      };
    }),
  });
});

/* Options a visitor needs on the sign-up form (currencies the app can convert
 * between). No data, no secrets — just the list the form offers. */
router.get('/signup-options', (req, res) => {
  res.json({
    currencies: [
      { code: 'NGN', label: 'Nigerian naira (NGN)' },
      { code: 'USD', label: 'US dollar (USD)' },
      { code: 'EUR', label: 'Euro (EUR)' },
      { code: 'GBP', label: 'Pound sterling (GBP)' },
      { code: 'KES', label: 'Kenyan shilling (KES)' },
      { code: 'GHS', label: 'Ghanaian cedi (GHS)' },
      { code: 'ZAR', label: 'South African rand (ZAR)' },
    ],
    passwordRule: 'At least 10 characters, with upper case, lower case, a number and a symbol.',
  });
});

/* Full detail for one sample case: the story, the money, the findings and
 * the actions — everything a visitor needs to "get more details" without an
 * account. Sample rows only; figures stay server-computed. */
router.get('/sample-cases/:id', (req, res) => {
  const db = getDb();
  const c = db.prepare(
    "SELECT * FROM cases WHERE kind = 'sample' AND id = ?"
  ).get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Sample case not found.' });

  const s = caseStats(db, c);
  const findings = db.prepare(`
    SELECT rule_code, title, severity, value, currency, status, explanation,
           subject_label, unit, first_detected_at
    FROM findings WHERE case_id = ? AND status != 'dismissed'
    ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1
             WHEN 'medium' THEN 2 ELSE 3 END,
             COALESCE(value_base, value) DESC
    LIMIT 12
  `).all(c.id);
  const actions = db.prepare(`
    SELECT title, status, expected_value, currency
    FROM actions WHERE case_id = ?
    ORDER BY CASE status WHEN 'proposed' THEN 0 WHEN 'approved' THEN 1
             WHEN 'in_progress' THEN 2 ELSE 3 END, id
    LIMIT 8
  `).all(c.id);
  const stageIndex = Math.max(0, STAGES.indexOf(c.stage));

  res.json({
    note: 'Sample case detail — public annual-report figures, not verified findings.',
    currency: process.env.BASE_CURRENCY || 'NGN',
    case: {
      id: c.id, name: c.name, summary: c.summary,
      stage: c.stage, stageIndex, stages: STAGES,
      stageResponsible: STAGE_RESPONSIBLE[c.stage] || null,
      severity: c.severity, dueDate: c.due_date,
      found: s.found, approved: s.approved, received: s.received,
      openFindings: s.openFindings,
      sampleLabel: c.sample_label,
      entity: c.entity_code || null,
    },
    findings: findings.map(f => ({
      rule: f.rule_code, title: f.title, severity: f.severity,
      value: f.value, currency: f.currency, status: f.status,
      explanation: f.explanation, subject: f.subject_label, unit: f.unit,
      firstSeen: f.first_detected_at,
    })),
    actions: actions.map(a => ({
      title: a.title, status: a.status,
      expectedValue: a.expected_value, currency: a.currency,
    })),
  });
});

module.exports = router;
