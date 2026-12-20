'use strict';
/** Phase 4 - Forecast API: cash-flow projection + what-if scenarios + CSV. */
const express = require('express');
const { requireAuth } = require('../rbac');
const { buildForecast, toCsv } = require('../forecast');

const router = express.Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  res.json(buildForecast(req.user, {
    weeks: req.query.weeks,
    growthPct: req.query.growthPct,
    recoveryPct: req.query.recoveryPct,
    scenarioName: req.query.scenarioName,
  }));
});

router.get('/csv', (req, res) => {
  const fc = buildForecast(req.user, {
    weeks: req.query.weeks,
    growthPct: req.query.growthPct,
    recoveryPct: req.query.recoveryPct,
    scenarioName: req.query.scenarioName,
  });
  const name = `forecast-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(toCsv(fc));
});

module.exports = router;
