'use strict';
/**
 * Screening API: rank entities from uploaded financial metrics, entity detail
 * with source lines, what-if scenarios, and re-run (admin/analyst only).
 * Every number is computed by screen.js from financial_metrics rows.
 */
const express = require('express');
const { requireAuth, requireRole } = require('../rbac');
const {
  SCREEN_CATALOG, runScreening, buildScreeningList, buildScreeningEntity, buildScenarios,
} = require('../screen');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'analyst'));

router.get('/', (req, res) => {
  res.json(buildScreeningList(req.user.companyId));
});

router.get('/catalog', (req, res) => {
  res.json({ catalog: SCREEN_CATALOG, note: 'Screening rules are executable code, not AI.' });
});

router.post('/run', (req, res) => {
  const result = runScreening(req.user.companyId, req.user);
  res.json({ ok: true, ...result, message: `Screening complete: ${result.findings} open flags across ${result.entities} entities.` });
});

/* Entity detail (must come after /run and /catalog) */
router.get('/:entity', (req, res) => {
  const entity = decodeURIComponent(req.params.entity);
  const data = buildScreeningEntity(req.user.companyId, entity, req.query);
  if (!data) return res.status(404).json({ error: 'Entity not found in uploaded screening data.' });
  res.json(data);
});

/* What-if scenarios with adjustable inputs */
router.get('/:entity/scenarios', (req, res) => {
  const entity = decodeURIComponent(req.params.entity);
  const data = buildScreeningEntity(req.user.companyId, entity, req.query);
  if (!data) return res.status(404).json({ error: 'Entity not found in uploaded screening data.' });
  res.json({ entity: data.entity, derived: data.derived, scenarios: data.scenarios });
});

module.exports = router;
