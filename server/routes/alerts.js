'use strict';
/** Phase 4 - Alerts API: live evaluations + admin rule configuration. */
const express = require('express');
const { getDb } = require('../db');
const { requireAuth, requireRole } = require('../rbac');
const { evaluateAll, updateRule, catalog } = require('../alerts');
const { audit } = require('../audit');

const router = express.Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  res.json(evaluateAll(req.user.companyId, req.user));
});

router.get('/catalog', (req, res) => {
  res.json({ catalog: catalog() });
});

router.put('/:code', requireRole('admin'), (req, res) => {
  const { code } = req.params;
  const patch = {
    enabled: req.body && req.body.enabled,
    params: (req.body && req.body.params) || {},
  };
  const updated = updateRule(req.user.companyId, code, patch, req.user.id);
  if (!updated) return res.status(404).json({ error: 'Unknown alert rule.' });
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'alert.updated',
    entityType: 'alert_rule', entityId: code, detail: updated,
    ip: req.ip,
  });
  res.json({ ok: true, rule: updated, live: evaluateAll(req.user.companyId, req.user) });
});

module.exports = router;
