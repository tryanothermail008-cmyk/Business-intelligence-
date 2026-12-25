'use strict';
/**
 * Column mapping + data cleaning.
 *  - Mapping: source headers -> canonical fields (one definition per dataset kind).
 *  - Cleaning: flags duplicates (by business key), missing required values,
 *    invalid dates/amounts/currencies. Users choose what to exclude;
 *    excluded rows are reversible until import.
 */
const { getDb, nowIso, tx } = require('./db');

/* ---------------- canonical field catalogues ---------------- */

const KINDS = {
  invoices: {
    label: 'Invoices',
    key: 'invoice_no',
    fields: [
      { name: 'invoice_no', label: 'Invoice number', required: true, type: 'text', hints: ['invoice', 'invoice no', 'invoice number', 'inv', 'bill no'] },
      { name: 'customer', label: 'Customer', required: false, type: 'text', hints: ['customer', 'client', 'account name', 'buyer'] },
      { name: 'amount', label: 'Amount', required: true, type: 'number', hints: ['amount', 'total', 'value', 'invoice total', 'amt'] },
      { name: 'currency', label: 'Currency', required: false, type: 'currency', default: 'NGN', hints: ['currency', 'ccy', 'curr'] },
      { name: 'issue_date', label: 'Issue date', required: true, type: 'date', hints: ['issue', 'invoice date', 'date issued', 'bill date', 'issued'] },
      { name: 'due_date', label: 'Due date', required: false, type: 'date', hints: ['due', 'payment due', 'expiry'] },
      { name: 'unit', label: 'Business unit', required: false, type: 'text', hints: ['unit', 'department', 'branch', 'division', 'entity'] },
      { name: 'region', label: 'Region', required: false, type: 'text', hints: ['region', 'zone', 'area', 'geo'] },
      { name: 'payment_terms', label: 'Payment terms', required: false, type: 'text', hints: ['terms', 'payment terms', 'net'] },
      { name: 'contact_email', label: 'Contact email (masked by role)', required: false, type: 'text', sensitive: true, hints: ['email', 'contact', 'mail'] },
      { name: 'notes', label: 'Notes', required: false, type: 'text', hints: ['note', 'comment', 'remark', 'description'] },
    ],
  },
  payments: {
    label: 'Payments',
    key: 'payment_no',
    fields: [
      { name: 'payment_no', label: 'Payment number', required: true, type: 'text', hints: ['payment', 'payment no', 'receipt', 'pay no', 'transaction'] },
      { name: 'invoice_no', label: 'Invoice number (matched)', required: false, type: 'text', hints: ['invoice', 'inv no', 'bill', 'reference'] },
      { name: 'amount', label: 'Amount', required: true, type: 'number', hints: ['amount', 'paid', 'value', 'amt', 'total'] },
      { name: 'currency', label: 'Currency', required: false, type: 'currency', default: 'NGN', hints: ['currency', 'ccy', 'curr'] },
      { name: 'paid_date', label: 'Paid date', required: true, type: 'date', hints: ['paid', 'payment date', 'date paid', 'received'] },
      { name: 'method', label: 'Method', required: false, type: 'text', hints: ['method', 'mode', 'channel', 'type'] },
      { name: 'unit', label: 'Business unit', required: false, type: 'text', hints: ['unit', 'department', 'branch', 'division'] },
      { name: 'region', label: 'Region', required: false, type: 'text', hints: ['region', 'zone', 'area'] },
    ],
  },
  contracts: {
    label: 'Contracts',
    key: 'contract_no',
    fields: [
      { name: 'contract_no', label: 'Contract number', required: true, type: 'text', hints: ['contract', 'contract no', 'agreement', 'ref'] },
      { name: 'customer', label: 'Customer', required: false, type: 'text', hints: ['customer', 'client', 'counterparty', 'account'] },
      { name: 'start_date', label: 'Start date', required: true, type: 'date', hints: ['start', 'begin', 'effective', 'commence'] },
      { name: 'end_date', label: 'End date', required: false, type: 'date', hints: ['end', 'expiry', 'terminate', 'finish'] },
      { name: 'value', label: 'Contract value', required: true, type: 'number', hints: ['value', 'amount', 'total', 'contract value', 'acv'] },
      { name: 'currency', label: 'Currency', required: false, type: 'currency', default: 'NGN', hints: ['currency', 'ccy', 'curr'] },
      { name: 'billing_terms', label: 'Billing terms', required: false, type: 'text', hints: ['terms', 'billing', 'payment terms'] },
      { name: 'unit', label: 'Business unit', required: false, type: 'text', hints: ['unit', 'department', 'branch', 'division'] },
      { name: 'region', label: 'Region', required: false, type: 'text', hints: ['region', 'zone', 'area'] },
      { name: 'auto_renew', label: 'Auto-renew', required: false, type: 'text', hints: ['renew', 'auto', 'rollover'] },
    ],
  },
  financials: {
    label: 'Financial metrics (screening)',
    key: ['entity', 'period', 'metric', 'source'],
    fields: [
      { name: 'entity', label: 'Entity', required: true, type: 'text', hints: ['entity', 'company', 'issuer', 'organisation', 'organization'] },
      { name: 'period', label: 'Period', required: true, type: 'text', hints: ['period', 'year', 'fy', 'half year', 'reporting period'] },
      { name: 'metric', label: 'Metric', required: true, type: 'text', hints: ['metric', 'line item', 'item', 'caption', 'measure'] },
      { name: 'value', label: 'Value', required: true, type: 'number', hints: ['value', 'amount', 'naira', 'ngn'] },
      { name: 'currency', label: 'Currency', required: false, type: 'currency', default: 'NGN', hints: ['currency', 'ccy', 'curr'] },
      { name: 'source', label: 'Source', required: true, type: 'text', hints: ['source', 'reference', 'filing', 'publication', 'url'] },
      { name: 'audited', label: 'Audited (yes/no/unknown)', required: false, type: 'text', hints: ['audited', 'audit status', 'assurance'] },
      { name: 'note', label: 'Note', required: false, type: 'text', hints: ['note', 'comment', 'remark', 'description'] },
    ],
  },
};

/* ---------------- column auto-mapping ---------------- */

function scoreHeader(header, hints) {
  const h = String(header || '').toLowerCase().replace(/[_\-.]+/g, ' ').trim();
  let best = 0;
  for (const hint of hints) {
    if (h === hint) best = Math.max(best, 100);
    else if (h.includes(hint)) best = Math.max(best, 70 + hint.length);
    else if (hint.includes(h) && h.length > 2) best = Math.max(best, 55);
    else {
      // token overlap
      const ht = new Set(h.split(/\s+/));
      const tokens = hint.split(/\s+/);
      const overlap = tokens.filter(t => ht.has(t)).length;
      if (overlap) best = Math.max(best, 40 + overlap * 10);
    }
  }
  return best;
}

/** Suggest { canonicalField: sourceHeader } from header names. */
function autoMap(headers, kind) {
  const spec = KINDS[kind];
  const mapping = {};
  if (!spec) return mapping;
  const used = new Set();
  // best-first assignment
  const candidates = [];
  for (const f of spec.fields) {
    for (const h of headers) {
      const s = scoreHeader(h, f.hints);
      if (s > 0) candidates.push({ field: f.name, header: h, score: s });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const takenFields = new Set();
  for (const c of candidates) {
    if (takenFields.has(c.field) || used.has(c.header)) continue;
    mapping[c.field] = c.header;
    takenFields.add(c.field);
    used.add(c.header);
  }
  return mapping;
}

function suggestKind(headers) {
  const scores = {};
  for (const [kind, spec] of Object.entries(KINDS)) {
    scores[kind] = autoMap(headers, kind)[spec.key] ? 1 : 0;
    // bonus: key field mapped + another required field mapped
    const m = autoMap(headers, kind);
    const requiredMapped = spec.fields.filter(f => f.required && m[f.name]).length;
    scores[kind] = requiredMapped;
  }
  return Object.entries(scores).sort((a, b) => b[1] - a[1])[0][0];
}

/* ---------------- value parsing ---------------- */

/**
 * A real calendar date, or null. `31/02/2026` and `2026-02-31` are impossible
 * dates: JavaScript happily rolls them forward to 3 March, which used to make
 * a nonsense date look clean. Both spellings are now checked against the
 * calendar before they are accepted.
 */
function realDate(y, m, d) {
  const yy = Number(y), mm = Number(m), dd = Number(d);
  if (!(yy >= 1900 && yy <= 2200) || !(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) return null;
  const dt = new Date(Date.UTC(yy, mm - 1, dd));
  if (dt.getUTCFullYear() !== yy || dt.getUTCMonth() !== mm - 1 || dt.getUTCDate() !== dd) return null;
  return `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function parseDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  // ISO yyyy-mm-dd
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return realDate(m[1], m[2], m[3]);
  // dd/mm/yyyy or dd-mm-yyyy
  m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/.exec(s);
  if (m) return realDate(m[3], m[2], m[1]);
  // Excel serial date (number)
  const n = Number(s);
  if (Number.isFinite(n) && n > 20000 && n < 60000) {
    const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null; // unparseable -> caller flags it
}

function parseNumber(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim().replace(/[,\s]/g, '');
  if (!s) return null;
  // handle parentheses negatives: (1,200) -> -1200
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/^[NGNUSD€£]+\s*/i, '').replace(/\s*[NGNUSD€£]+$/i, '');
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

function normalizeCurrency(v, fallback) {
  if (!v || !String(v).trim()) return fallback || 'NGN';
  const s = String(v).trim().toUpperCase().replace(/[^A-Z]/g, '');
  const map = { NAIRA: 'NGN', NAIRAS: 'NGN', DOLLAR: 'USD', DOLLARS: 'USD', NAIRAU: 'NGN' };
  if (map[s]) return map[s];
  if (/^[A-Z]{3}$/.test(s)) return s;
  if (s.startsWith('NGN')) return 'NGN';
  if (s.startsWith('USD')) return 'USD';
  return fallback || 'NGN';
}

/** Normalise an audited flag column to yes / no / unknown. */
function normalizeAudited(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (['yes', 'y', 'true', 'audited'].includes(s)) return 'yes';
  if (['no', 'n', 'false', 'unaudited'].includes(s)) return 'no';
  return 'unknown';
}

/* ---------------- cleaning ---------------- */

/**
 * Scan raw rows for a dataset and write flags.
 * Returns a cleaning report: counts by issue, sample rows, key duplicates.
 */
function runCleaning(datasetId) {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ?').get(datasetId);
  if (!ds) throw new Error('Dataset not found');
  const spec = KINDS[ds.kind];
  const mapping = JSON.parse(ds.mapping_json || '{}');

  const rows = db.prepare('SELECT * FROM raw_rows WHERE dataset_id = ? ORDER BY row_no').all(datasetId);

  const report = {
    total: rows.length,
    byIssue: { duplicate: 0, missing_required: 0, invalid_date: 0, invalid_amount: 0,
      blank_key: 0, mixed_currency: 0 },
    flaggedRows: 0,
    cleanRows: 0,
    samples: [],
    keyField: spec.key,
    mapping,
  };

  // Which currency codes actually appear in this file? The Master Build Prompt
  // asks cleaning to detect "mixed currencies", and the engine silently
  // normalised them before, so a USD row in a naira file looked clean.
  const currencyField = spec.fields.find(f => f.type === 'currency');
  const currencyCounts = new Map();
  if (currencyField && mapping[currencyField.name] !== undefined && mapping[currencyField.name] !== null) {
    for (const r of rows) {
      const data = JSON.parse(r.data_json);
      const raw = data[mapping[currencyField.name]];
      const code = normalizeCurrency(raw, currencyField.default);
      currencyCounts.set(code, (currencyCounts.get(code) || 0) + 1);
    }
  }
  const currencyValues = [...currencyCounts.entries()]
    .map(([code, n]) => ({ code, rows: n }))
    .sort((a, b) => b.rows - a.rows || a.code.localeCompare(b.code));
  const dominantCurrency = currencyValues.length ? currencyValues[0].code : null;
  report.currencies = currencyValues;
  report.primaryCurrency = dominantCurrency;
  report.mixedCurrencies = currencyValues.length > 1;

  const seenKeys = new Map(); // key -> first raw_row id

  tx(() => {
    for (const r of rows) {
      const data = JSON.parse(r.data_json);
      const issues = [];

      const get = (field) => {
        const src = mapping[field];
        return src !== undefined && src !== null ? data[src] : undefined;
      };

      // blank / missing key (spec.key may be one field or a composite list)
      const keyFields = Array.isArray(spec.key) ? spec.key : [spec.key];
      const keyParts = keyFields.map(f => String(get(f) ?? '').trim());
      const keyVal = keyParts.join('|');
      if (keyParts.some(p => !p)) issues.push('blank_key');

      // duplicates by business key (only for non-blank keys)
      let dupOf = null;
      if (keyVal) {
        if (seenKeys.has(keyVal)) {
          dupOf = seenKeys.get(keyVal);
          issues.push('duplicate');
        } else {
          seenKeys.set(keyVal, r.id);
        }
      }

      // required values
      for (const f of spec.fields) {
        if (!f.required) continue;
        const v = get(f.name);
        if (v === undefined || v === null || String(v).trim() === '') {
          issues.push('missing_required');
          break;
        }
      }

      // types
      for (const f of spec.fields) {
        const v = get(f.name);
        if (v === undefined || v === null || String(v).trim() === '') continue;
        if (f.type === 'date' && !parseDate(v)) issues.push('invalid_date');
        if (f.type === 'number' && parseNumber(v) === null) issues.push('invalid_amount');
      }

      // mixed currency: this row is denominated in a code other than the
      // file's main one. Informational - it does not hold the row back.
      if (currencyField && dominantCurrency) {
        const rawCode = data[mapping[currencyField.name]];
        const code = normalizeCurrency(rawCode, currencyField.default);
        if (code !== dominantCurrency) issues.push('mixed_currency');
      }

      const unique = [...new Set(issues)];
      report.flaggedRows += unique.length ? 1 : 0;
      if (!unique.length) report.cleanRows++;
      for (const i of unique) report.byIssue[i] = (report.byIssue[i] || 0) + 1;

      const flags = unique.length ? { issues: unique, duplicateOf: dupOf } : null;
      db.prepare('UPDATE raw_rows SET flags_json = ? WHERE id = ?')
        .run(flags ? JSON.stringify(flags) : null, r.id);

      if (unique.length && report.samples.length < 12) {
        report.samples.push({ rowNo: r.row_no, issues: unique, data });
      }
    }
    db.prepare(`
      UPDATE datasets SET status = 'cleaned', cleaning_json = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify(report), nowIso(), datasetId);
  });

  return report;
}

/** Toggle exclusion of one row (reversible until import). */
function setRowExcluded(datasetId, rowId, excluded, reason, user) {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ?').get(datasetId);
  if (!ds) throw new Error('Dataset not found');
  if (ds.status === 'active') throw new Error('Dataset already imported. Deactivate it first to change exclusions.');
  const row = db.prepare('SELECT * FROM raw_rows WHERE id = ? AND dataset_id = ?').get(rowId, datasetId);
  if (!row) throw new Error('Row not found');
  db.prepare('UPDATE raw_rows SET excluded = ?, excluded_reason = ? WHERE id = ?')
    .run(excluded ? 1 : 0, excluded ? (reason || 'manual') : null, rowId);
  return { ok: true };
}

/** Bulk exclude/unexclude rows matching given issues. */
function bulkExclude(datasetId, issues, excluded, user) {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ?').get(datasetId);
  if (!ds) throw new Error('Dataset not found');
  if (ds.status === 'active') throw new Error('Dataset already imported.');
  const rows = db.prepare('SELECT * FROM raw_rows WHERE dataset_id = ?').all(datasetId);
  let changed = 0;
  tx(() => {
    for (const r of rows) {
      const flags = r.flags_json ? JSON.parse(r.flags_json) : null;
      const rowIssues = flags && flags.issues ? flags.issues : [];
      const match = issues.length === 0 ? rowIssues.length > 0 : issues.some(i => rowIssues.includes(i));
      const want = excluded ? 1 : 0;
      if (match && r.excluded !== want) {
        db.prepare('UPDATE raw_rows SET excluded = ?, excluded_reason = ? WHERE id = ?')
          .run(want, excluded ? (issues.join(',') || 'all_flagged') : null, r.id);
        changed++;
      }
    }
    db.prepare('UPDATE datasets SET updated_at = ? WHERE id = ?').run(nowIso(), datasetId);
  });
  return { changed };
}

/**
 * Import cleaned rows into canonical tables.
 * Rows with blocking issues (missing/invalid key, missing required,
 * invalid amount/date) cannot be imported even if the user wants them:
 * they are always excluded. Duplicates can be kept or excluded by choice.
 */
function importDataset(datasetId, user) {
  const db = getDb();
  const ds = db.prepare('SELECT * FROM datasets WHERE id = ?').get(datasetId);
  if (!ds) throw new Error('Dataset not found');
  if (ds.status === 'active') throw new Error('Dataset is already imported.');
  if (!ds.mapping_json) throw new Error('Map the columns first.');

  const spec = KINDS[ds.kind];
  const mapping = JSON.parse(ds.mapping_json);
  const rows = db.prepare('SELECT * FROM raw_rows WHERE dataset_id = ? ORDER BY row_no').all(datasetId);

  const blocking = new Set(['blank_key', 'missing_required', 'invalid_date', 'invalid_amount']);
  const ts = nowIso();
  let imported = 0;
  let skipped = 0;

  const cols = {
    invoices: (d, rawId, m, g) => [ds.company_id, datasetId, rawId, g('invoice_no'), g('customer'),
      g('amount'), g('currency'), g('issue_date'), g('due_date'), g('unit'), g('region'),
      g('payment_terms'), g('contact_email'), g('notes'), ts],
    payments: (d, rawId, m, g) => [ds.company_id, datasetId, rawId, g('payment_no'), g('invoice_no'),
      g('amount'), g('currency'), g('paid_date'), g('method'), g('unit'), g('region'), ts],
    contracts: (d, rawId, m, g) => [ds.company_id, datasetId, rawId, g('contract_no'), g('customer'),
      g('start_date'), g('end_date'), g('value'), g('currency'), g('billing_terms'), g('unit'),
      g('region'), g('auto_renew'), ts],
    financials: (d, rawId, m, g) => [ds.company_id, datasetId, rawId, g('entity'), g('period'),
      g('metric'), g('value'), g('currency') || 'NGN', g('source'),
      normalizeAudited(g('audited')), g('note'), ts],
  };
  const sql = {
    invoices: `INSERT INTO invoices (company_id, dataset_id, raw_row_id, invoice_no, customer, amount, currency,
      issue_date, due_date, unit, region, payment_terms, contact_email, notes, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    payments: `INSERT INTO payments (company_id, dataset_id, raw_row_id, payment_no, invoice_no, amount, currency,
      paid_date, method, unit, region, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    contracts: `INSERT INTO contracts (company_id, dataset_id, raw_row_id, contract_no, customer, start_date, end_date,
      value, currency, billing_terms, unit, region, auto_renew, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    financials: `INSERT INTO financial_metrics (company_id, dataset_id, raw_row_id, entity, period, metric,
      value, currency, source, audited, note, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  };

  tx(() => {
    // remove any previous partial import of this dataset (idempotent re-import)
    for (const t of ['invoices', 'payments', 'contracts', 'financial_metrics']) {
      db.prepare(`DELETE FROM ${t} WHERE dataset_id = ?`).run(datasetId);
    }
    for (const r of rows) {
      const flags = r.flags_json ? JSON.parse(r.flags_json) : null;
      const issues = flags && flags.issues ? flags.issues : [];
      const blocked = issues.some(i => blocking.has(i)) || r.excluded;
      if (blocked) { skipped++; continue; }
      const data = JSON.parse(r.data_json);
      const g = (field) => {
        const src = mapping[field];
        if (src === undefined || src === null || src === '') return null;
        let v = data[src];
        if (v === undefined || v === null || String(v).trim() === '') {
          v = spec.fields.find(f => f.name === field)?.default ?? null;
        }
        const f = spec.fields.find(x => x.name === field);
        if (f && f.type === 'number') return parseNumber(v);
        if (f && f.type === 'date') return parseDate(v);
        if (f && f.type === 'currency') return normalizeCurrency(v, f.default);
        return v === null ? null : String(v).trim();
      };
      try {
        db.prepare(sql[ds.kind]).run(...cols[ds.kind](data, r.id, mapping, g));
        imported++;
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) {
          // business-key collision across datasets: keep first, skip later
          skipped++;
          db.prepare('UPDATE raw_rows SET excluded = 1, excluded_reason = ? WHERE id = ?')
            .run('unique_key_conflict', r.id);
        } else throw e;
      }
    }
    db.prepare(`
      UPDATE datasets SET status = 'active', imported_rows = ?, row_count = ?, updated_at = ? WHERE id = ?
    `).run(imported, rows.length, ts, datasetId);
  });

  return { imported, skipped, total: rows.length };
}

module.exports = {
  KINDS, autoMap, suggestKind, parseDate, parseNumber, normalizeCurrency,
  runCleaning, setRowExcluded, bulkExclude, importDataset,
};
