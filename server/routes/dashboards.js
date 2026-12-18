'use strict';
/**
 * Dashboards: headline figures (max 6), trend, drill-down tables,
 * "what changed and why", filter options, CSV/Excel export (role-gated).
 * Every number comes from metrics.js (code), never from a model.
 */
const express = require('express');
const { buildDashboard, filterOptions, parseFilters, aggregate, fmtMoney } = require('../metrics');
const { requireAuth, requireExportDashboard, auditView, maskRow } = require('../rbac');
const { audit } = require('../audit');
const { safeCell } = require('../ingest');

const router = express.Router();
router.use(requireAuth);

const DASHBOARDS = ['executive', 'finance', 'operations', 'department', 'data-health'];

router.get('/options', (req, res) => {
  res.json(filterOptions(req.user.companyId, req.user));
});

router.get('/:name', (req, res) => {
  const name = req.params.name;
  if (!DASHBOARDS.includes(name)) return res.status(404).json({ error: 'Unknown dashboard.' });
  const f = parseFilters(req.query, req.user);
  let payload;
  try {
    payload = buildDashboard(name, req.user.companyId, f, req.user);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Could not compute this dashboard. Try again or widen the filters.' });
  }
  // Mask sensitive fields in drill-down rows per role
  if (Array.isArray(payload.table)) {
    payload.table = payload.table.map(r => maskRow(req.user, r));
  }
  // Role-based scope banner: every persona sees what the server enforces
  if (req.user.role === 'department' && req.user.businessUnit) {
    payload.scopeNote = `You are viewing ${req.user.businessUnit} only. Role-based scope is applied on the server.`;
  } else if (req.user.role === 'executive') {
    payload.scopeNote = 'Company-wide aggregates (executive role). Row-level data and row exports are not available to your role.';
  } else if (req.user.role === 'analyst') {
    payload.scopeNote = 'Company-wide view (analyst role). Row exports are allowed and every export is written to the audit log.';
  }
  payload.userRole = req.user.role;
  auditView(req, 'dashboard', name, { filters: f });
  res.json(payload);
});

/* ---- drill-down: raw evidence rows behind one invoice ---- */
router.get('/:name/evidence/:entityId', (req, res) => {
  const { getDb } = require('../db');
  const db = getDb();
  const entityId = Number(req.params.entityId);
  if (!Number.isInteger(entityId)) return res.status(400).json({ error: 'Bad id.' });

  let row = null, kind = null;
  for (const t of ['invoices', 'payments', 'contracts']) {
    const r = db.prepare(`SELECT * FROM ${t} WHERE id = ? AND company_id = ?`)
      .get(entityId, req.user.companyId);
    if (r) { row = r; kind = t; break; }
  }
  if (!row) return res.status(404).json({ error: 'Row not found.' });

  const raw = row.raw_row_id
    ? db.prepare('SELECT * FROM raw_rows WHERE id = ? AND company_id = ?').get(row.raw_row_id, req.user.companyId)
    : null;
  const ds = row.dataset_id
    ? db.prepare('SELECT id, name, filename, is_sample FROM datasets WHERE id = ? AND company_id = ?')
        .get(row.dataset_id, req.user.companyId)
    : null;

  auditView(req, kind, entityId, { dataset: ds && ds.name });
  res.json({
    kind, row,
    rawRow: raw ? {
      rowNo: raw.row_no,
      data: require('../rbac').maskRows(req.user, [JSON.parse(raw.data_json)])[0],
      flags: raw.flags_json ? JSON.parse(raw.flags_json) : null,
      excluded: !!raw.excluded,
    } : null,
    dataset: ds,
    note: 'Evidence = the exact uploaded row this figure was computed from.',
  });
});

/* ---- export dashboard (aggregates + table) ---- */
router.get('/:name/export', requireExportDashboard, (req, res) => {
  const name = req.params.name;
  if (!DASHBOARDS.includes(name)) return res.status(404).json({ error: 'Unknown dashboard.' });
  const f = parseFilters(req.query, req.user);
  const payload = buildDashboard(name, req.user.companyId, f, req.user);

  const rows = [];
  rows.push(['Decision Layer - ' + name + ' dashboard']);
  rows.push(['Company', req.user.companyName]);
  rows.push(['Generated', new Date().toISOString()]);
  rows.push(['Filters', JSON.stringify(f)]);
  if (payload.conversionNote) rows.push(['Conversion', payload.conversionNote]);
  if (payload.changed && payload.changed.headline) rows.push(['What changed', payload.changed.headline]);
  rows.push([]);
  rows.push(['Headline figures']);
  rows.push(['Figure', 'Value', 'Hint']);
  for (const k of payload.kpis || []) rows.push([k.label, k.value, k.hint || '']);
  if (payload.trend && payload.trend.length) {
    rows.push([]);
    rows.push(['Month', 'Invoiced (' + payload.baseCurrency + ')', 'Collected (' + payload.baseCurrency + ')']);
    for (const t of payload.trend) rows.push([t.month, t.invoiced, t.collected]);
  }
  if (payload.table && payload.table.length) {
    rows.push([]);
    rows.push([payload.tableTitle || 'Table']);
    const headers = Object.keys(payload.table[0]);
    rows.push(headers);
    for (const r of payload.table) rows.push(headers.map(h => r[h]));
  }

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'export.dashboard',
    entityType: 'dashboard', entityId: name, ip: null, detail: { format: req.query.format || 'csv', filters: f },
  });

  if (req.query.format === 'xlsx') {
    const XLSX = require('xlsx');
    const ws = XLSX.utils.aoa_to_sheet(rows.map(r => r.map(c => safeCell(c))));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 30));
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="decision-layer-${name}.xlsx"`);
    return res.send(buf);
  }
  const esc = (v) => {
    const s = safeCell(v === null || v === undefined ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const csv = '﻿' + rows.map(r => r.map(esc).join(',')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="decision-layer-${name}.csv"`);
  res.send(csv);
});

module.exports = router;
