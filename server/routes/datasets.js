'use strict';
/**
 * Datasets: upload -> map -> clean -> import, preview, manage.
 * Uploaded text is stored and displayed as DATA only; it is never used as
 * instructions anywhere in the system.
 */
const express = require('express');
const { getDb, nowIso } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requireRole, maskRows, auditView, canExportRows } = require('../rbac');
const { parseUpload, safeCell } = require('../ingest');
const {
  KINDS, autoMap, suggestKind, runCleaning, setRowExcluded, bulkExclude, importDataset,
} = require('../mapping');

const router = express.Router();
// Datasets are an Admin/Analyst area end to end - list, preview, mapping,
// cleaning, import, export and delete. Other roles get 403 from the server,
// not just a hidden menu item.
router.use(requireAuth, requireRole('admin', 'analyst'));

/* ---------- list ---------- */
router.get('/', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT d.*, u.name AS uploaded_by_name,
      (SELECT COUNT(*) FROM raw_rows r WHERE r.dataset_id = d.id) AS raw_count,
      (SELECT COUNT(*) FROM raw_rows r WHERE r.dataset_id = d.id AND r.excluded = 1) AS excluded_count,
      (SELECT COUNT(*) FROM raw_rows r WHERE r.dataset_id = d.id AND r.flags_json IS NOT NULL) AS flagged_count
    FROM datasets d LEFT JOIN users u ON u.id = d.uploaded_by
    WHERE d.company_id = ? ORDER BY d.created_at DESC
  `).all(req.user.companyId);
  res.json({
    datasets: rows.map(r => ({
      id: r.id, name: r.name, kind: r.kind, kindLabel: KINDS[r.kind].label,
      filename: r.filename, status: r.status, rowCount: r.raw_count,
      importedRows: r.imported_rows, excluded: r.excluded_count, flagged: r.flagged_count,
      isSample: !!r.is_sample, error: r.error,
      createdAt: r.created_at, updatedAt: r.updated_at, uploadedBy: r.uploaded_by_name,
      sizeBytes: r.size_bytes,
    })),
    kinds: Object.entries(KINDS).map(([k, v]) => ({ id: k, label: v.label })),
  });
});

/* ---------- upload (raw body; filename in query) ---------- */
router.post('/upload', express.raw({ type: '*/*', limit: (parseInt(process.env.MAX_UPLOAD_MB || '25', 10) + 1) + 'mb' }), (req, res) => {
  const filename = String(req.query.filename || '').slice(0, 200);
  if (!filename) return res.status(400).json({ error: 'Missing filename.' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'No file content received.' });
  }
  const parsed = parseUpload(filename, req.body);
  if (parsed.error) {
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'dataset.upload.rejected',
      entityType: 'dataset', entityId: null, ip: null,
      detail: { filename, reason: parsed.error },
    });
    return res.status(400).json({ error: parsed.error });
  }

  const kind = suggestKind(parsed.headers);
  const db = getDb();
  const ts = nowIso();
  const name = filename.replace(/\.[^.]+$/, '').slice(0, 80);
  const info = db.prepare(`
    INSERT INTO datasets (company_id, name, kind, filename, size_bytes, status, row_count,
      uploaded_by, created_at, updated_at)
    VALUES (?,?,?,?,?,'uploaded',?,?,?,?)
  `).run(req.user.companyId, name, kind, filename, req.body.length,
    parsed.rows.length, req.user.id, ts, ts);
  const datasetId = Number(info.lastInsertRowid);

  const insert = db.prepare(`
    INSERT INTO raw_rows (dataset_id, company_id, row_no, data_json) VALUES (?,?,?,?)
  `);
  db.exec('BEGIN');
  try {
    parsed.rows.forEach((r, i) => insert.run(datasetId, req.user.companyId, i + 1, JSON.stringify(r)));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'dataset.uploaded',
    entityType: 'dataset', entityId: datasetId, ip: null,
    detail: { filename, rows: parsed.rows.length, kind, headers: parsed.headers.length },
  });

  res.status(201).json({
    ok: true, datasetId, headers: parsed.headers, rows: parsed.rows.length,
    suggestedKind: kind,
    preview: parsed.rows.slice(0, 8),
    autoMapping: autoMap(parsed.headers, kind),
    message: `Uploaded ${parsed.rows.length.toLocaleString()} rows. Next: confirm the column mapping.`,
  });
});

/* ---------- single dataset ---------- */
router.get('/:id', (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });

  const spec = KINDS[ds.kind];
  const mapping = ds.mapping_json ? JSON.parse(ds.mapping_json) : null;
  const cleaning = ds.cleaning_json ? JSON.parse(ds.cleaning_json) : null;

  const rows = db.prepare(
    'SELECT * FROM raw_rows WHERE dataset_id = ? ORDER BY row_no LIMIT 50'
  ).all(ds.id);

  const preview = rows.map(r => {
    const data = JSON.parse(r.data_json);
    const flags = r.flags_json ? JSON.parse(r.flags_json) : null;
    return {
      rowNo: r.row_no, id: r.id, data: maskRows(req.user, [data])[0],
      flags, excluded: !!r.excluded, excludedReason: r.excluded_reason,
    };
  });

  res.json({
    dataset: {
      id: ds.id, name: ds.name, kind: ds.kind, kindLabel: spec.label,
      filename: ds.filename, status: ds.status, rowCount: ds.row_count,
      importedRows: ds.imported_rows, isSample: !!ds.is_sample,
      createdAt: ds.created_at, updatedAt: ds.updated_at, error: ds.error,
    },
    fields: spec.fields, keyField: spec.key,
    mapping, cleaning, preview,
    totalRaw: db.prepare('SELECT COUNT(*) AS c FROM raw_rows WHERE dataset_id = ?').get(ds.id).c,
  });
});

/* ---------- mapping ---------- */
router.get('/:id/mapping', (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
  if (ds.status === 'active') return res.status(400).json({ error: 'Dataset already imported.' });
  const sample = db.prepare('SELECT data_json FROM raw_rows WHERE dataset_id = ? ORDER BY row_no LIMIT 1')
    .get(ds.id);
  const headers = sample ? Object.keys(JSON.parse(sample.data_json)) : [];
  res.json({
    kind: ds.kind, headers,
    fields: KINDS[ds.kind].fields,
    mapping: ds.mapping_json ? JSON.parse(ds.mapping_json) : autoMap(headers, ds.kind),
    autoSuggestion: autoMap(headers, ds.kind),
  });
});

router.put('/:id/mapping', requireRole('admin', 'analyst'), (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
  if (ds.status === 'active') return res.status(400).json({ error: 'Dataset already imported. Deactivate it first.' });

  const { kind, mapping } = req.body || {};
  if (!KINDS[kind]) return res.status(400).json({ error: 'Choose a valid dataset type.' });
  if (!mapping || typeof mapping !== 'object') return res.status(400).json({ error: 'Mapping is required.' });

  const spec = KINDS[kind];
  const missing = spec.fields.filter(f => f.required && !mapping[f.name]);
  if (missing.length) {
    return res.status(400).json({
      error: `Map these required columns: ${missing.map(f => f.label).join(', ')}.`,
      missing: missing.map(f => f.name),
    });
  }
  // reject mapping two fields to the same source column
  const used = Object.values(mapping).filter(Boolean);
  if (new Set(used).size !== used.length) {
    return res.status(400).json({ error: 'Two fields are mapped to the same source column. Each column can only be used once.' });
  }

  db.prepare('UPDATE datasets SET kind = ?, mapping_json = ?, status = ?, updated_at = ? WHERE id = ?')
    .run(kind, JSON.stringify(mapping), 'mapped', nowIso(), ds.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'dataset.mapping.saved',
    entityType: 'dataset', entityId: ds.id, ip: null,
    detail: { kind, mapping },
  });
  res.json({ ok: true, message: 'Column mapping saved. Next: review data quality checks.' });
});

/* ---------- cleaning ---------- */
router.post('/:id/clean', requireRole('admin', 'analyst'), (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
  if (ds.status === 'active') return res.status(400).json({ error: 'Dataset already imported.' });
  if (!ds.mapping_json) return res.status(400).json({ error: 'Save the column mapping first.' });

  const report = runCleaning(ds.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'dataset.cleaned',
    entityType: 'dataset', entityId: ds.id, ip: null,
    detail: { total: report.total, flagged: report.flaggedRows, byIssue: report.byIssue },
  });
  res.json({
    ok: true, report,
    message: report.flaggedRows === 0
      ? `All ${report.total.toLocaleString()} rows passed the checks.`
      : `${report.flaggedRows.toLocaleString()} of ${report.total.toLocaleString()} rows have issues. Choose what to exclude, then import.`,
  });
});

router.get('/:id/rows', (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const pageSize = Math.min(100, parseInt(req.query.pageSize || '50', 10));
  const offset = (page - 1) * pageSize;
  const total = db.prepare('SELECT COUNT(*) AS c FROM raw_rows WHERE dataset_id = ?').get(ds.id).c;
  const rows = db.prepare(`
    SELECT * FROM raw_rows WHERE dataset_id = ? ORDER BY row_no LIMIT ? OFFSET ?
  `).all(ds.id, pageSize, offset);
  auditView(req, 'dataset', ds.id, { page });
  res.json({
    rows: rows.map(r => ({
      id: r.id, rowNo: r.row_no,
      data: maskRows(req.user, [JSON.parse(r.data_json)])[0],
      flags: r.flags_json ? JSON.parse(r.flags_json) : null,
      excluded: !!r.excluded, excludedReason: r.excluded_reason,
    })),
    total, page, pageSize,
  });
});

router.post('/:id/rows/:rowId/exclude', requireRole('admin', 'analyst'), (req, res) => {
  try {
    const excluded = !!(req.body || {}).excluded;
    setRowExcluded(Number(req.params.id), Number(req.params.rowId), excluded,
      (req.body || {}).reason || 'manual', req.user);
    audit({
      companyId: req.user.companyId, userId: req.user.id,
      action: excluded ? 'dataset.row.excluded' : 'dataset.row.included',
      entityType: 'raw_row', entityId: req.params.rowId, ip: null,
      detail: { datasetId: req.params.id, reason: (req.body || {}).reason || 'manual' },
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/:id/bulk-exclude', requireRole('admin', 'analyst'), (req, res) => {
  try {
    const { issues, excluded } = req.body || {};
    const r = bulkExclude(Number(req.params.id), Array.isArray(issues) ? issues : [],
      excluded !== false);
    audit({
      companyId: req.user.companyId, userId: req.user.id,
      action: excluded === false ? 'dataset.rows.included' : 'dataset.rows.excluded',
      entityType: 'dataset', entityId: req.params.id, ip: null,
      detail: { issues: issues || 'all_flagged', changed: r.changed },
    });
    res.json({ ...r, ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/* ---------- import ---------- */
router.post('/:id/import', requireRole('admin', 'analyst'), (req, res) => {
  try {
    const db = getDb();
    const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
      .get(req.params.id, req.user.companyId);
    if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
    if (!ds.mapping_json) return res.status(400).json({ error: 'Save the column mapping first.' });
    if (ds.status !== 'cleaned' && ds.status !== 'mapped') {
      if (ds.status === 'active') return res.status(400).json({ error: 'Dataset is already imported.' });
    }
    const result = importDataset(ds.id, req.user);
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'dataset.imported',
      entityType: 'dataset', entityId: ds.id, ip: null,
      detail: { ...result, kind: ds.kind },
    });
    res.json({
      ok: true, ...result,
      message: `Imported ${result.imported.toLocaleString()} rows into ${KINDS[ds.kind].label}.` +
        (result.skipped ? ` ${result.skipped.toLocaleString()} rows were held back (excluded or conflicting).` : ''),
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/* ---------- activate / deactivate / delete (reversible where safe) ---------- */
router.post('/:id/status', requireRole('admin'), (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
  const target = (req.body || {}).status;
  if (!['active', 'mapped'].includes(target)) {
    return res.status(400).json({ error: 'Status must be active or mapped (deactivated).' });
  }
  if (target === 'active' && ds.status !== 'active' && ds.imported_rows === 0) {
    return res.status(400).json({ error: 'Import the dataset before activating it.' });
  }
  db.prepare('UPDATE datasets SET status = ?, updated_at = ? WHERE id = ?')
    .run(target === 'active' ? 'active' : (ds.imported_rows > 0 ? 'cleaned' : 'mapped'), nowIso(), ds.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id,
    action: target === 'active' ? 'dataset.activated' : 'dataset.deactivated',
    entityType: 'dataset', entityId: ds.id, ip: null, detail: { name: ds.name },
  });
  res.json({
    ok: true,
    message: target === 'active'
      ? 'Dataset active again - it now counts in dashboards. (Undo available: deactivate.)'
      : 'Dataset deactivated - removed from dashboards. Data is kept. (Undo available: activate.)',
  });
});

router.delete('/:id', requireRole('admin'), (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
  // confirmation token prevents accidental deletes
  if ((req.body || {}).confirm !== ds.name) {
    return res.status(400).json({
      error: `Type the dataset name "${ds.name}" to confirm deletion. This cannot be undone.`,
      requiresConfirm: true,
    });
  }
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'dataset.deleted',
    entityType: 'dataset', entityId: ds.id, ip: null,
    detail: { name: ds.name, filename: ds.filename, rows: ds.row_count },
  });
  db.prepare('DELETE FROM datasets WHERE id = ? AND company_id = ?').run(ds.id, req.user.companyId);
  res.json({ ok: true, message: 'Dataset deleted.' });
});

/* ---------- export rows (CSV/XLSX, role-gated, injection-safe) ---------- */
router.get('/:id/export', requireRole('admin', 'analyst'), (req, res) => {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ? AND company_id = ?')
    .get(req.params.id, req.user.companyId);
  if (!ds) return res.status(404).json({ error: 'Dataset not found.' });
  if (!canExportRows(req.user)) return res.status(403).json({ error: 'Not allowed.' });

  const rows = db.prepare('SELECT * FROM raw_rows WHERE dataset_id = ? ORDER BY row_no').all(ds.id);
  const data = rows.map(r => {
    const d = JSON.parse(r.data_json);
    const out = { row_no: r.row_no, excluded: r.excluded ? 'yes' : 'no' };
    for (const [k, v] of Object.entries(d)) out[k] = v;
    return out;
  });
  const headers = ['row_no', 'excluded', ...Object.keys(data[0] || {}).slice(0, 50)];

  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'export.rows',
    entityType: 'dataset', entityId: ds.id, ip: null,
    detail: { format: req.query.format || 'csv', rows: data.length },
  });

  if (req.query.format === 'xlsx') {
    const XLSX = require('xlsx');
    const ws = XLSX.utils.json_to_sheet(data.map(row => {
      const o = {};
      for (const h of headers) o[h] = safeCell(row[h]);
      return o;
    }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Data');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${sanitizeFilename(ds.name)}.xlsx"`);
    return res.send(buf);
  }
  const csv = toCsv(headers, data);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${sanitizeFilename(ds.name)}.csv"`);
  res.send(csv);
});

function sanitizeFilename(n) {
  return String(n || 'export').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
}

function toCsv(headers, rows) {
  const esc = (v) => {
    const s = safeCell(v === null || v === undefined ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.map(esc).join(',')];
  for (const r of rows) lines.push(headers.map(h => esc(r[h])).join(','));
  return '﻿' + lines.join('\r\n'); // BOM for Excel
}

module.exports = router;
