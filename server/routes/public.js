'use strict';
/**
 * Public (no account) endpoints — sample mode only.
 * Deliberately narrow: returns ONLY rows flagged kind='sample', with the
 * server-computed money trio. Nothing real, nothing cross-company.
 */
const express = require('express');
const { getDb } = require('../db');
const { caseStats } = require('../cases');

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

module.exports = router;
