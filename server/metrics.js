'use strict';
/**
 * Dashboard metrics - every figure is computed here from SQL/JS arithmetic.
 * Nothing in this file may be produced by a language model.
 *
 * Rules honoured:
 *  - max 6 headline figures per dashboard
 *  - multi-currency totals converted at labelled sample FX rates
 *  - "what changed and why" compares the selected period with the previous
 *    equal-length period and names the largest data-backed contributor
 *  - insufficient data says so explicitly instead of guessing
 */
const { getDb } = require('./db');
const { KINDS } = require('./mapping');

const BASE = process.env.BASE_CURRENCY || 'NGN';

/* ---------------- helpers ---------------- */

function fxMap() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM fx_rates').all();
  const m = { [BASE]: 1 };
  for (const r of rows) m[r.currency] = r.rate_to_base;
  return m;
}
function fxInfo() {
  const db = getDb();
  return db.prepare('SELECT * FROM fx_rates ORDER BY currency').all();
}

function toBase(amount, currency, rates) {
  const r = rates[currency || BASE];
  if (r === undefined) return null; // unknown rate -> caller must not invent one
  return amount * r;
}

function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }

function fmtMoney(n, currency) {
  if (n === null || n === undefined || Number.isNaN(n)) return null;
  try {
    return new Intl.NumberFormat('en-NG', { style: 'currency', currency: currency || BASE, maximumFractionDigits: 2 }).format(n);
  } catch (e) {
    return `${(currency || BASE)} ${round2(n).toLocaleString()}`;
  }
}

/** Normalise query filters from the request. */
function parseFilters(q, user) {
  const f = {
    dateFrom: q.dateFrom || null,
    dateTo: q.dateTo || null,
    unit: q.unit || null,
    region: q.region || null,
    currency: q.currency || null,
  };
  // Department users are hard-scoped to their unit regardless of filters.
  if (user && user.role === 'department' && user.businessUnit) f.unit = user.businessUnit;
  return f;
}

/** Dynamic WHERE builder for a table given filters + a date column. */
function whereFor(table, f, dateCol) {
  const clauses = ['company_id = ?'];
  const params = [];
  if (dateCol && f.dateFrom) { clauses.push(`${dateCol} >= ?`); params.push(f.dateFrom); }
  if (dateCol && f.dateTo) { clauses.push(`${dateCol} <= ?`); params.push(f.dateTo); }
  if (f.unit) { clauses.push('unit = ?'); params.push(f.unit); }
  if (f.region) { clauses.push('region = ?'); params.push(f.region); }
  if (f.currency) { clauses.push('currency = ?'); params.push(f.currency); }
  return { sql: clauses.join(' AND '), params };
}

/** Shift a date range back by its own length (for "what changed"). */
function previousRange(f) {
  if (!f.dateFrom || !f.dateTo) return null;
  const a = new Date(f.dateFrom + 'T00:00:00Z');
  const b = new Date(f.dateTo + 'T00:00:00Z');
  const days = Math.round((b - a) / 86400000) + 1;
  const prevTo = new Date(a.getTime() - 86400000);
  const prevFrom = new Date(prevTo.getTime() - (days - 1) * 86400000);
  return {
    dateFrom: prevFrom.toISOString().slice(0, 10),
    dateTo: prevTo.toISOString().slice(0, 10),
    days,
  };
}

/* ---------------- core aggregates ---------------- */

function aggregate(companyId, f) {
  const db = getDb();
  const rates = fxMap();
  const out = { missingRates: [] };

  // Invoices
  const invW = whereFor('invoices', f, 'issue_date');
  const invRows = db.prepare(`SELECT * FROM invoices WHERE ${invW.sql}`).all(companyId, ...invW.params);
  // Payments
  const payW = whereFor('payments', f, 'paid_date');
  const payRows = db.prepare(`SELECT * FROM payments WHERE ${payW.sql}`).all(companyId, ...payW.params);
  // Contracts
  const conW = whereFor('contracts', f, 'start_date');
  const conRows = db.prepare(`SELECT * FROM contracts WHERE ${conW.sql}`).all(companyId, ...conW.params);

  const sumNative = (rows, key) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0);
  const sumBase = (rows, key) => {
    let s = 0;
    for (const r of rows) {
      const v = toBase(Number(r[key]) || 0, r.currency, rates);
      if (v === null) { if (!out.missingRates.includes(r.currency)) out.missingRates.push(r.currency); continue; }
      s += v;
    }
    return s;
  };

  out.invoicedBase = round2(sumBase(invRows, 'amount'));
  out.invoicedNative = sumNative(invRows, 'amount');
  out.collectedBase = round2(sumBase(payRows, 'amount'));
  out.collectedNative = sumNative(payRows, 'amount');
  out.contractValueBase = round2(sumBase(conRows, 'value'));
  out.invoiceCount = invRows.length;
  out.paymentCount = payRows.length;
  out.contractCount = conRows.length;

  // Outstanding: match payments to invoices by invoice_no (same company, all time
  // for matching, but counted within the filtered invoice set).
  const payByInv = new Map();
  const unmatchedPayments = [];
  {
    const allPay = db.prepare('SELECT * FROM payments WHERE company_id = ?').all(companyId);
    for (const p of allPay) {
      const k = (p.invoice_no || '').trim().toUpperCase();
      if (!k) { unmatchedPayments.push(p); continue; }
      const cur = payByInv.get(k) || { native: 0, rows: [] };
      cur.native += Number(p.amount) || 0;
      cur.rows.push(p);
      payByInv.set(k, cur);
    }
  }
  let outstandingBase = 0;
  let overdueBase = 0;
  let overdueCount = 0;
  let fullyPaid = 0;
  const today = new Date().toISOString().slice(0, 10);
  const outstandingRows = [];
  for (const inv of invRows) {
    const paid = payByInv.get(String(inv.invoice_no).trim().toUpperCase());
    const paidNative = paid ? paid.native : 0;
    const openNative = (Number(inv.amount) || 0) - paidNative;
    if (openNative <= 0.009) { fullyPaid++; continue; }
    const openBase = toBase(openNative, inv.currency, rates);
    if (openBase === null) continue;
    outstandingBase += openBase;
    const isOverdue = inv.due_date && inv.due_date < today;
    if (isOverdue) { overdueBase += openBase; overdueCount++; }
    if (outstandingRows.length < 5000) {
      outstandingRows.push({ ...inv, openAmount: round2(openNative), openBase: round2(openBase), isOverdue: !!isOverdue });
    }
  }
  out.outstandingBase = round2(outstandingBase);
  out.overdueBase = round2(overdueBase);
  out.overdueCount = overdueCount;
  out.fullyPaidCount = fullyPaid;
  out.outstandingRows = outstandingRows;
  out.invRows = invRows;
  out.payRows = payRows;
  out.conRows = conRows;
  out.rates = rates;

  // Avg days to pay (invoice issue -> matching payment date), paid invoices only
  const payDates = new Map();
  {
    const allPay = db.prepare('SELECT * FROM payments WHERE company_id = ?').all(companyId);
    for (const p of allPay) {
      const k = (p.invoice_no || '').trim().toUpperCase();
      if (!k || !p.paid_date) continue;
      const cur = payDates.get(k);
      if (!cur || p.paid_date > cur) payDates.set(k, p.paid_date);
    }
  }
  let daysSum = 0, daysN = 0;
  for (const inv of invRows) {
    const pd = payDates.get(String(inv.invoice_no).trim().toUpperCase());
    if (pd && inv.issue_date) {
      const d = Math.round((new Date(pd) - new Date(inv.issue_date)) / 86400000);
      if (d >= 0 && d < 400) { daysSum += d; daysN++; }
    }
  }
  out.avgDaysToPay = daysN ? round2(daysSum / daysN) : null;
  out.avgDaysToPayN = daysN;

  // Collection rate
  out.collectionRate = out.invoicedBase > 0 ? round2((out.collectedBase / out.invoicedBase) * 100) : null;

  // By-currency native breakdown (always shown alongside converted totals)
  const byCurrency = {};
  for (const r of invRows) {
    const c = r.currency || BASE;
    byCurrency[c] = byCurrency[c] || { invoiced: 0, collected: 0, outstanding: 0 };
    byCurrency[c].invoiced += Number(r.amount) || 0;
  }
  for (const r of payRows) {
    const c = r.currency || BASE;
    byCurrency[c] = byCurrency[c] || { invoiced: 0, collected: 0, outstanding: 0 };
    byCurrency[c].collected += Number(r.amount) || 0;
  }
  for (const r of outstandingRows) {
    const c = r.currency || BASE;
    byCurrency[c] = byCurrency[c] || { invoiced: 0, collected: 0, outstanding: 0 };
    byCurrency[c].outstanding += r.openAmount;
  }
  for (const v of Object.values(byCurrency)) {
    v.invoiced = round2(v.invoiced); v.collected = round2(v.collected); v.outstanding = round2(v.outstanding);
  }
  out.byCurrency = byCurrency;

  // Active contracts within filter (start<=today<=end or open-ended)
  out.activeContracts = conRows.filter(c => {
    if (c.start_date && c.start_date > today) return false;
    if (c.end_date && c.end_date < today) return false;
    return true;
  }).length;

  return out;
}

/* ---------------- trend series (monthly) ---------------- */

function trendSeries(companyId, f) {
  const db = getDb();
  const rates = fxMap();
  const w = whereFor('invoices', f, 'issue_date');
  const inv = db.prepare(`SELECT issue_date, amount, currency FROM invoices WHERE ${w.sql} AND issue_date IS NOT NULL`)
    .all(companyId, ...w.params);
  const wp = whereFor('payments', f, 'paid_date');
  const pay = db.prepare(`SELECT paid_date, amount, currency FROM payments WHERE ${wp.sql} AND paid_date IS NOT NULL`)
    .all(companyId, ...wp.params);

  const buckets = new Map();
  const bump = (month, key, amount, currency) => {
    const b = buckets.get(month) || { month, invoiced: 0, collected: 0 };
    const v = toBase(amount, currency, rates);
    if (v === null) return;
    b[key] += v;
    buckets.set(month, b);
  };
  for (const r of inv) bump(r.issue_date.slice(0, 7), 'invoiced', Number(r.amount) || 0, r.currency);
  for (const r of pay) bump(r.paid_date.slice(0, 7), 'collected', Number(r.amount) || 0, r.currency);
  const out = [...buckets.values()].sort((a, b) => a.month.localeCompare(b.month))
    .map(b => ({ ...b, invoiced: round2(b.invoiced), collected: round2(b.collected) }));
  return out;
}

/* ---------------- what changed & why ---------------- */

function whatChanged(companyId, f, user) {
  const prev = previousRange(f);
  if (!prev) {
    return {
      available: false,
      message: 'Set a date range to compare the selected period with the previous one.',
    };
  }
  const cur = aggregate(companyId, f);
  const prevAgg = aggregate(companyId, { ...f, dateFrom: prev.dateFrom, dateTo: prev.dateTo });

  const deltas = [
    { label: 'Outstanding', cur: cur.outstandingBase, prev: prevAgg.outstandingBase },
    { label: 'Invoiced', cur: cur.invoicedBase, prev: prevAgg.invoicedBase },
    { label: 'Collected', cur: cur.collectedBase, prev: prevAgg.collectedBase },
    { label: 'Overdue', cur: cur.overdueBase, prev: prevAgg.overdueBase },
  ].map(d => ({ ...d, delta: round2(d.cur - d.prev) }));

  // Explain the outstanding delta with per-unit contributions (data-backed)
  const unitContrib = contributionByUnit(companyId, f, prev);
  const top = unitContrib.filter(c => Math.abs(c.delta) > 0.005)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];

  const parts = [];
  for (const d of deltas) {
    if (Math.abs(d.delta) < 0.01) continue;
    const dir = d.delta > 0 ? 'rose' : 'fell';
    parts.push(`${d.label} ${dir} by ${fmtMoney(Math.abs(d.delta), BASE)} (${d.prev === 0 ? 'from zero' : round2(Math.abs(d.delta / d.prev) * 100) + '%'})`);
  }
  let why = '';
  if (top) {
    const dir = top.delta > 0 ? 'increase' : 'decrease';
    why = `Largest single driver: ${top.unit || 'unassigned units'} contributed a ${dir} of ${fmtMoney(Math.abs(top.delta), BASE)} in outstanding value between the two periods (from ${top.prevInv > 0 ? fmtMoney(top.prevOut, BASE) : fmtMoney(top.prevOut, BASE)} to ${fmtMoney(top.curOut, BASE)}).`;
  } else if (parts.length === 0) {
    return {
      available: true, period: prev, current: summaryOnly(cur), previous: summaryOnly(prevAgg),
      deltas, headline: 'No material change between the two periods.',
      why: 'Figures for the selected period are within 1 cent of the previous period.',
      unitContributions: unitContrib,
    };
  }

  const insufficient = cur.invoiceCount === 0 && cur.paymentCount === 0;
  if (insufficient) {
    return {
      available: true, period: prev,
      headline: 'Insufficient data for this period.',
      why: 'No invoice or payment rows match the current filters. Widen the date range or clear filters.',
      deltas: [], unitContributions: [],
    };
  }

  return {
    available: true,
    period: prev,
    current: summaryOnly(cur),
    previous: summaryOnly(prevAgg),
    deltas,
    headline: parts.length ? parts.slice(0, 3).join('; ') + '.' : 'No material change between the two periods.',
    why: why || 'Contributions across business units offset each other.',
    unitContributions: unitContrib,
  };
}

function summaryOnly(a) {
  return {
    invoiced: a.invoicedBase, collected: a.collectedBase,
    outstanding: a.outstandingBase, overdue: a.overdueBase,
    invoices: a.invoiceCount, payments: a.paymentCount,
  };
}

function contributionByUnit(companyId, f, prev) {
  const db = getDb();
  const rates = fxMap();
  const units = new Set();
  const cur = new Map();
  const pre = new Map();

  const collect = (range, target) => {
    const ff = { ...f, dateFrom: range ? range.dateFrom : f.dateFrom, dateTo: range ? range.dateTo : f.dateTo };
    const w = whereFor('invoices', ff, 'issue_date');
    const rows = db.prepare(`SELECT unit, invoice_no, amount, currency, issue_date FROM invoices WHERE ${w.sql}`)
      .all(companyId, ...w.params);
    const pw = whereFor('payments', ff, 'paid_date');
    const pays = db.prepare(`SELECT unit, invoice_no, amount, currency FROM payments WHERE ${pw.sql}`)
      .all(companyId, ...pw.params);
    const payByInv = new Map();
    const allPay = db.prepare('SELECT * FROM payments WHERE company_id = ?').all(companyId);
    for (const p of allPay) {
      const k = (p.invoice_no || '').trim().toUpperCase();
      if (!k) continue;
      payByInv.set(k, (payByInv.get(k) || 0) + (Number(p.amount) || 0));
    }
    const perUnit = new Map();
    for (const inv of rows) {
      const u = inv.unit || 'Unassigned';
      units.add(u);
      const paid = payByInv.get(String(inv.invoice_no).trim().toUpperCase()) || 0;
      const open = (Number(inv.amount) || 0) - paid;
      const openBase = toBase(Math.max(open, 0), inv.currency, rates) || 0;
      const invBase = toBase(Number(inv.amount) || 0, inv.currency, rates) || 0;
      const e = perUnit.get(u) || { out: 0, inv: 0, n: 0 };
      e.out += openBase; e.inv += invBase; e.n++;
      perUnit.set(u, e);
    }
    // include payments on units without invoices (collected changes)
    for (const p of pays) {
      const u = p.unit || 'Unassigned';
      units.add(u);
      const e = perUnit.get(u) || { out: 0, inv: 0, n: 0 };
      perUnit.set(u, e);
    }
    target.push(perUnit);
  };

  const curMaps = []; const prevMaps = [];
  collect(null, curMaps); // current = given range
  collect(prev, prevMaps);
  const curMap = curMaps[0] || new Map();
  const prevMap = prevMaps[0] || new Map();

  const out = [];
  for (const u of units) {
    const c = curMap.get(u) || { out: 0, inv: 0, n: 0 };
    const p = prevMap.get(u) || { out: 0, inv: 0, n: 0 };
    out.push({
      unit: u === 'Unassigned' ? null : u,
      curOut: round2(c.out), prevOut: round2(p.out),
      delta: round2(c.out - p.out),
      curInv: round2(c.inv), prevInv: round2(p.inv),
      invoices: c.n,
    });
  }
  return out.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}

/* ---------------- drill-down tables ---------------- */

function topOutstanding(companyId, f, limit = 25) {
  const a = aggregate(companyId, f);
  return a.outstandingRows
    .sort((x, y) => y.openBase - x.openBase)
    .slice(0, limit)
    .map(r => ({
      id: r.id, invoice_no: r.invoice_no, customer: r.customer,
      amount: r.amount, currency: r.currency, issue_date: r.issue_date,
      due_date: r.due_date, unit: r.unit, region: r.region,
      openAmount: r.openAmount, openBase: r.openBase, isOverdue: r.isOverdue,
      dataset_id: r.dataset_id, raw_row_id: r.raw_row_id,
    }));
}

function recentRows(companyId, f, limit = 25) {
  const db = getDb();
  const w = whereFor('invoices', f, 'issue_date');
  return db.prepare(
    `SELECT id, invoice_no, customer, amount, currency, issue_date, due_date, unit, region, dataset_id, raw_row_id
     FROM invoices WHERE ${w.sql} ORDER BY issue_date DESC, id DESC LIMIT ?`
  ).all(companyId, ...w.params, limit);
}

/* ---------------- data health ---------------- */

function dataHealth(companyId) {
  const db = getDb();
  const datasets = db.prepare(`
    SELECT d.*, u.name AS uploaded_by_name FROM datasets d
    LEFT JOIN users u ON u.id = d.uploaded_by
    WHERE d.company_id = ? ORDER BY d.created_at DESC
  `).all(companyId);

  let totalRows = 0, flagged = 0, excluded = 0, missingCells = 0, totalCells = 0;
  const perDataset = [];
  for (const d of datasets) {
    const stats = db.prepare(`
      SELECT COUNT(*) AS n,
             SUM(CASE WHEN excluded = 1 THEN 1 ELSE 0 END) AS excl,
             SUM(CASE WHEN flags_json IS NOT NULL THEN 1 ELSE 0 END) AS flagged
      FROM raw_rows WHERE dataset_id = ?
    `).get(d.id);
    const cleaning = d.cleaning_json ? JSON.parse(d.cleaning_json) : null;
    // missing required values from cleaning report
    const missingRequired = cleaning && cleaning.byIssue ? (cleaning.byIssue.missing_required || 0) : 0;
    const dupes = cleaning && cleaning.byIssue ? (cleaning.byIssue.duplicate || 0) : 0;
    const invalidDate = cleaning && cleaning.byIssue ? (cleaning.byIssue.invalid_date || 0) : 0;
    const invalidAmount = cleaning && cleaning.byIssue ? (cleaning.byIssue.invalid_amount || 0) : 0;
    const invalid = invalidDate + invalidAmount +
      (cleaning && cleaning.byIssue ? (cleaning.byIssue.blank_key || 0) : 0);
    const mixedCurrency = cleaning && cleaning.byIssue ? (cleaning.byIssue.mixed_currency || 0) : 0;
    totalRows += stats.n || 0;
    flagged += stats.flagged || 0;
    excluded += stats.excl || 0;
    perDataset.push({
      id: d.id, name: d.name, kind: d.kind, status: d.status, filename: d.filename,
      isSample: !!d.is_sample, rowCount: stats.n || 0,
      importedRows: d.imported_rows, excluded: stats.excl || 0,
      flagged: stats.flagged || 0, missingRequired, duplicates: dupes, invalid,
      invalidDate, invalidAmount, mixedCurrency: mixedCurrency,
      // completeness = share of rows with every required value present
      completeness: (stats.n || 0) ? round2(((stats.n - missingRequired) / stats.n) * 100) : 0,
      currencies: cleaning && cleaning.currencies ? cleaning.currencies : [],
      primaryCurrency: cleaning && cleaning.primaryCurrency ? cleaning.primaryCurrency : null,
      createdAt: d.created_at, updatedAt: d.updated_at, uploadedBy: d.uploaded_by_name || null,
      error: d.error,
    });
  }

  // Health score (code): 100 minus penalties, clamped 0-100
  const active = perDataset.filter(d => d.status === 'active');
  let score = 0;
  if (perDataset.length === 0) {
    score = 0;
  } else {
    const issues = perDataset.reduce((s, d) => s + d.missingRequired + d.duplicates + d.invalid, 0);
    const rows = Math.max(totalRows, 1);
    const issueRate = issues / rows;
    const coverage = active.length / Math.max(perDataset.length, 1);
    score = Math.round(Math.max(0, Math.min(100,
      100 - issueRate * 100 * 3 - (1 - coverage) * 30)));
    if (active.length === 0) score = Math.min(score, 40);
  }

  return {
    score,
    totalRows, flagged, excluded,
    datasetCount: perDataset.length,
    activeCount: active.length,
    datasets: perDataset,
    lastImport: perDataset.length ? perDataset.map(d => d.updatedAt).sort().slice(-1)[0] : null,
    insufficient: perDataset.length === 0,
    note: perDataset.length === 0
      ? 'No data yet. Upload a CSV/Excel file or load the sample data from the guided setup.'
      : null,
  };
}

/* ---------------- dashboards ---------------- */

function headline(kpis) { return kpis.slice(0, 6); }

function buildDashboard(name, companyId, f, user) {
  const a = aggregate(companyId, f);
  const rates = fxMap();
  const ratesInfo = fxInfo();
  const changed = whatChanged(companyId, f, user);
  const base = BASE;
  const convNote = `Converted to ${base} at sample FX rates (${ratesInfo.map(r => `${r.currency}=${r.rate_to_base} as of ${r.as_of}`).join(', ') || 'no rates configured'}). Rates are sample reference data, not market quotes.`;

  const insufficient = a.invoiceCount === 0 && a.paymentCount === 0 && a.contractCount === 0;

  const kpi = (id, label, value, hint, tone) => ({ id, label, value, hint: hint || null, tone: tone || null });

  const common = { filters: f, baseCurrency: base, conversionNote: convNote, fx: ratesInfo, changed };

  if (insufficient) {
    return {
      ...common, name, insufficient: true,
      message: 'No rows match these filters. Widen the date range, clear filters, or import data first.',
      kpis: [], trend: [], table: [],
    };
  }

  if (name === 'executive') {
    const kpis = headline([
      kpi('invoiced', 'Invoiced (period)', fmtMoney(a.invoicedBase, base), `${a.invoiceCount.toLocaleString()} invoices`),
      kpi('collected', 'Collected (period)', fmtMoney(a.collectedBase, base), `${a.paymentCount.toLocaleString()} payments`),
      kpi('outstanding', 'Outstanding now', fmtMoney(a.outstandingBase, base), `${a.outstandingRows.length.toLocaleString()} open invoices`, a.outstandingBase > 0 ? 'warn' : 'good'),
      kpi('overdue', 'Overdue', fmtMoney(a.overdueBase, base), `${a.overdueCount.toLocaleString()} invoices past due`, a.overdueCount > 0 ? 'bad' : 'good'),
      kpi('collection', 'Collection rate', a.collectionRate === null ? 'n/a' : a.collectionRate + '%', 'Collected / invoiced in period'),
      kpi('contracts', 'Active contracts', a.activeContracts.toLocaleString(), `${a.contractCount.toLocaleString()} in period`),
    ]);
    return {
      ...common, name, kpis,
      trend: trendSeries(companyId, f),
      table: topOutstanding(companyId, f),
      tableTitle: 'Largest open invoices',
      breakdown: byUnitTable(companyId, f),
    };
  }

  if (name === 'finance') {
    const kpis = headline([
      kpi('invoiced', 'Invoiced', fmtMoney(a.invoicedBase, base)),
      kpi('collected', 'Collected', fmtMoney(a.collectedBase, base)),
      kpi('outstanding', 'Outstanding', fmtMoney(a.outstandingBase, base), null, a.outstandingBase > 0 ? 'warn' : 'good'),
      kpi('overdue', 'Overdue value', fmtMoney(a.overdueBase, base), `${a.overdueCount} invoices`, a.overdueCount ? 'bad' : 'good'),
      kpi('avgdays', 'Avg days to pay', a.avgDaysToPay === null ? 'n/a' : String(a.avgDaysToPay), a.avgDaysToPay === null ? 'No matched payments yet' : `based on ${a.avgDaysToPayN} matched invoices`),
      kpi('paid', 'Invoices fully paid', `${a.fullyPaidCount} / ${a.invoiceCount}`),
    ]);
    return {
      ...common, name, kpis,
      trend: trendSeries(companyId, f),
      table: topOutstanding(companyId, f),
      tableTitle: 'Open invoices by value',
      breakdown: byCurrencyTable(a),
    };
  }

  if (name === 'operations') {
    const unitsWithOverdue = new Set(a.outstandingRows.filter(r => r.isOverdue).map(r => r.unit || 'Unassigned')).size;
    const kpis = headline([
      kpi('invoices', 'Invoices processed', a.invoiceCount.toLocaleString()),
      kpi('payments', 'Payments recorded', a.paymentCount.toLocaleString()),
      kpi('contracts', 'Contracts in period', a.contractCount.toLocaleString()),
      kpi('onTime', 'Paid on/before due', onTimeRate(a) + '%', 'Of matched, due-dated invoices'),
      kpi('unitsOverdue', 'Units with overdue', String(unitsWithOverdue), 'Business units carrying overdue value', unitsWithOverdue ? 'warn' : 'good'),
      kpi('avgdays', 'Avg days to pay', a.avgDaysToPay === null ? 'n/a' : String(a.avgDaysToPay)),
    ]);
    return {
      ...common, name, kpis,
      trend: trendSeries(companyId, f),
      table: recentRows(companyId, f),
      tableTitle: 'Most recent invoices',
      breakdown: byUnitTable(companyId, f),
    };
  }

  if (name === 'department') {
    const scopeLabel = f.unit || 'All units you can access';
    const kpis = headline([
      kpi('invoiced', 'Invoiced', fmtMoney(a.invoicedBase, base), scopeLabel),
      kpi('collected', 'Collected', fmtMoney(a.collectedBase, base)),
      kpi('outstanding', 'Outstanding', fmtMoney(a.outstandingBase, base), null, a.outstandingBase > 0 ? 'warn' : 'good'),
      kpi('overdue', 'Overdue', fmtMoney(a.overdueBase, base), `${a.overdueCount} invoices`, a.overdueCount ? 'bad' : 'good'),
      kpi('invoices', 'Open invoices', String(a.outstandingRows.length)),
      kpi('collection', 'Collection rate', a.collectionRate === null ? 'n/a' : a.collectionRate + '%'),
    ]);
    return {
      ...common, name, kpis,
      trend: trendSeries(companyId, f),
      table: topOutstanding(companyId, f, 15),
      tableTitle: 'Your open invoices',
      breakdown: byUnitTable(companyId, f),
    };
  }

  if (name === 'data-health') {
    const h = dataHealth(companyId);
    const kpis = headline([
      kpi('score', 'Health score', h.insufficient ? 'n/a' : h.score + ' / 100', null,
        h.score >= 80 ? 'good' : h.score >= 50 ? 'warn' : 'bad'),
      kpi('datasets', 'Datasets', String(h.datasetCount), `${h.activeCount} active`),
      kpi('rows', 'Rows imported', h.totalRows.toLocaleString()),
      kpi('flagged', 'Rows flagged in cleaning', h.flagged.toLocaleString(), null, h.flagged ? 'warn' : 'good'),
      kpi('excluded', 'Rows excluded', h.excluded.toLocaleString(), 'Kept out of dashboards on purpose'),
      kpi('last', 'Last import', h.lastImport ? new Date(h.lastImport).toLocaleDateString('en-GB') : 'never'),
    ]);
    return {
      ...common, name, kpis, insufficient: h.insufficient,
      message: h.note || undefined,
      trend: [], table: h.datasets, tableTitle: 'Datasets',
      health: h, breakdown: [],
    };
  }

  throw new Error('Unknown dashboard: ' + name);
}

function onTimeRate(a) {
  const db = getDb();
  const rates = a.rates;
  let due = 0, onTime = 0;
  const payDates = new Map();
  for (const p of a.payRows) {
    const k = (p.invoice_no || '').trim().toUpperCase();
    if (!k || !p.paid_date) continue;
    const cur = payDates.get(k);
    if (!cur || p.paid_date > cur) payDates.set(k, p.paid_date);
  }
  for (const inv of a.invRows) {
    if (!inv.due_date) continue;
    const pd = payDates.get(String(inv.invoice_no).trim().toUpperCase());
    if (!pd) continue;
    due++;
    if (pd <= inv.due_date) onTime++;
  }
  if (!due) return 'n/a';
  return round2((onTime / due) * 100);
}

function byUnitTable(companyId, f) {
  const db = getDb();
  const rates = fxMap();
  const w = whereFor('invoices', f, 'issue_date');
  const rows = db.prepare(`SELECT unit, amount, currency, invoice_no FROM invoices WHERE ${w.sql}`)
    .all(companyId, ...w.params);
  const map = new Map();
  const payByInv = new Map();
  for (const p of db.prepare('SELECT invoice_no, amount FROM payments WHERE company_id = ?').all(companyId)) {
    const k = (p.invoice_no || '').trim().toUpperCase();
    if (k) payByInv.set(k, (payByInv.get(k) || 0) + (Number(p.amount) || 0));
  }
  for (const r of rows) {
    const u = r.unit || 'Unassigned';
    const e = map.get(u) || { unit: u, invoiced: 0, outstanding: 0, count: 0 };
    const invBase = toBase(Number(r.amount) || 0, r.currency, rates) || 0;
    const paid = payByInv.get(String(r.invoice_no).trim().toUpperCase()) || 0;
    const openBase = toBase(Math.max((Number(r.amount) || 0) - paid, 0), r.currency, rates) || 0;
    e.invoiced += invBase; e.outstanding += openBase; e.count++;
    map.set(u, e);
  }
  return [...map.values()]
    .map(e => ({ ...e, invoiced: round2(e.invoiced), outstanding: round2(e.outstanding) }))
    .sort((a, b) => b.invoiced - a.invoiced);
}

function byCurrencyTable(a) {
  return Object.entries(a.byCurrency).map(([currency, v]) => ({ currency, ...v }));
}

/* ---------------- filter option lists ---------------- */

function filterOptions(companyId, user) {
  const db = getDb();
  const u = unitScope(user);
  const units = db.prepare(
    `SELECT DISTINCT unit FROM (
       SELECT unit FROM invoices WHERE company_id = ? ${u.sql}
       UNION SELECT unit FROM payments WHERE company_id = ? ${u.sql}
       UNION SELECT unit FROM contracts WHERE company_id = ? ${u.sql}
     ) WHERE unit IS NOT NULL ORDER BY unit`
  ).all(companyId, ...u.params, companyId, ...u.params, companyId, ...u.params).map(r => r.unit);
  const regions = db.prepare(
    `SELECT DISTINCT region FROM (
       SELECT region FROM invoices WHERE company_id = ?
       UNION SELECT region FROM payments WHERE company_id = ?
       UNION SELECT region FROM contracts WHERE company_id = ?
     ) WHERE region IS NOT NULL ORDER BY region`
  ).all(companyId, companyId, companyId).map(r => r.region);
  const currencies = db.prepare(
    `SELECT DISTINCT currency FROM (
       SELECT currency FROM invoices WHERE company_id = ?
       UNION SELECT currency FROM payments WHERE company_id = ?
       UNION SELECT currency FROM contracts WHERE company_id = ?
     ) WHERE currency IS NOT NULL ORDER BY currency`
  ).all(companyId, companyId, companyId).map(r => r.currency);
  const dates = db.prepare(`
    SELECT MIN(issue_date) AS minD, MAX(issue_date) AS maxD FROM invoices WHERE company_id = ?
  `).get(companyId);
  return { units, regions, currencies, dateMin: dates.minD, dateMax: dates.maxD };
}

function unitScope(user) {
  if (user && user.role === 'department' && user.businessUnit) {
    return { sql: ' AND unit = ?', params: [user.businessUnit] };
  }
  return { sql: '', params: [] };
}

module.exports = {
  aggregate, trendSeries, whatChanged, topOutstanding, recentRows,
  dataHealth, buildDashboard, filterOptions, parseFilters, fmtMoney,
  round2, fxMap, fxInfo, previousRange, KINDS, toBase,
};
