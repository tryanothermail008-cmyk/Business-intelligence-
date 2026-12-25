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

/**
 * The three money numbers, from the one place they are recorded:
 *   identified - open findings (rule-computed leakage, never cash)
 *   approved   - actions that a second person authorised
 *   received   - ledger entries whose receipt a *different* person verified
 * They are never added together, and every screen that shows money shows which
 * of the three it is (Master Build Prompt PART 6).
 */
function moneyTrio(companyId, user, f) {
  const db = getDb();
  const unit = f && f.unit ? f.unit : null;
  const unitSql = unit ? ' AND unit = ?' : '';
  const unitParams = unit ? [unit] : [];

  // "Identified" means leakage the rules found in the company's own money data.
  // Company screening (public filings) produces findings too, but they are a
  // different kind of number and are kept on the Screening page, not mixed in.
  const { SCREEN_CATALOG } = require('./screen');
  const screenCodes = SCREEN_CATALOG.map(c => c.code);
  const screenSql = screenCodes.length
    ? ` AND rule_code NOT IN (${screenCodes.map(() => '?').join(',')})` : '';
  const found = db.prepare(`SELECT COALESCE(SUM(COALESCE(value_base, value)), 0) AS v,
      COUNT(*) AS n FROM findings WHERE company_id = ? AND status = 'new'${screenSql}${unitSql}`)
    .get(companyId, ...screenCodes, ...unitParams);

  const approved = db.prepare(`SELECT COALESCE(SUM(COALESCE(expected_base, expected_value)), 0) AS v,
      COUNT(*) AS n FROM actions WHERE company_id = ?
      AND status IN ('approved','in_progress','completed')${unitSql}`)
    .get(companyId, ...unitParams);

  // Receipts are tied to cases, not to units, so a department sees the ones on
  // cases that carry work in their unit.
  // A department user whose unit has no rows of its own still sees the work on
  // the cases they are on - same three numbers, narrower scope.
  if (unit && user && user.id && user.role === 'department' && !found.n && !approved.n) {
    const ids = memberCaseIds(db, companyId, user.id);
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      const f2 = db.prepare(`SELECT COALESCE(SUM(COALESCE(value_base, value)), 0) AS v, COUNT(*) AS n
        FROM findings WHERE company_id = ? AND status = 'new' AND case_id IN (${marks})`)
        .get(companyId, ...ids);
      const a2 = db.prepare(`SELECT COALESCE(SUM(COALESCE(expected_base, expected_value)), 0) AS v, COUNT(*) AS n
        FROM actions WHERE company_id = ? AND status IN ('approved','in_progress','completed')
        AND case_id IN (${marks})`).get(companyId, ...ids);
      const r2 = db.prepare(`SELECT COALESCE(SUM(COALESCE(amount_base, amount)), 0) AS v, COUNT(*) AS n
        FROM ledger WHERE company_id = ? AND decision = 'received_verified' AND case_id IN (${marks})`)
        .get(companyId, ...ids);
      const w2 = db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE company_id = ?
        AND status = 'proposed' AND case_id IN (${marks})`).get(companyId, ...ids).n;
      return {
        identified: { value: round2(f2.v), count: f2.n, label: 'Identified (rule-based, not cash)' },
        approved: { value: round2(a2.v), count: a2.n, label: 'Approved by a second person (authorised, not cash)' },
        received: { value: round2(r2.v), count: r2.n, label: 'Received and verified (actual cash)' },
        approvalsWaiting: w2,
        decisionsThisMonth: db.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE company_id = ? AND ts >= ?`)
          .get(companyId, new Date().toISOString().slice(0, 8) + '01').n,
        monthStart: new Date().toISOString().slice(0, 8) + '01',
        scope: 'cases you are on',
        note: 'Identified, approved and received are three separate numbers and are never added together.',
      };
    }
  }

  const verified = unit
    ? db.prepare(`SELECT COALESCE(SUM(COALESCE(amount_base, amount)), 0) AS v, COUNT(*) AS n
        FROM ledger WHERE company_id = ? AND decision = 'received_verified'
        AND case_id IN (SELECT DISTINCT case_id FROM actions WHERE company_id = ? AND unit = ? AND case_id IS NOT NULL)`)
      .get(companyId, companyId, unit)
    : db.prepare(`SELECT COALESCE(SUM(COALESCE(amount_base, amount)), 0) AS v,
        COUNT(*) AS n FROM ledger WHERE company_id = ?
        AND decision = 'received_verified'`).get(companyId);

  const waiting = db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE company_id = ?
      AND status = 'proposed'${unitSql}`).get(companyId, ...unitParams).n;

  const monthStart = new Date().toISOString().slice(0, 8) + '01';
  const decisions = db.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE company_id = ? AND ts >= ?`)
    .get(companyId, monthStart).n;

  return {
    identified: { value: round2(found.v), count: found.n,
      label: 'Identified (rule-based, not cash)' },
    approved: { value: round2(approved.v), count: approved.n,
      label: 'Approved by a second person (authorised, not cash)' },
    received: { value: round2(verified.v), count: verified.n,
      label: 'Received and verified (actual cash)' },
    approvalsWaiting: waiting,
    decisionsThisMonth: decisions,
    monthStart,
    note: 'Identified, approved and received are three separate numbers and are never added together.',
  };
}

/** Open value of the findings that belong to the named rules. */
function openValueForRules(companyId, f, codes) {
  const db = getDb();
  const marks = codes.map(() => '?').join(',');
  const unitSql = f && f.unit ? ' AND unit = ?' : '';
  const params = [companyId, ...codes, ...(f && f.unit ? [f.unit] : [])];
  const r = db.prepare(`SELECT COALESCE(SUM(COALESCE(value_base, value)), 0) AS v, COUNT(*) AS n
    FROM findings WHERE company_id = ? AND status = 'new' AND rule_code IN (${marks})${unitSql}`)
    .get(...params);
  return { value: round2(r.v), count: r.n };
}

/** Receivables ageing, buckets by days past due (current = not yet due). */
function ageingBuckets(companyId, f) {
  const db = getDb();
  const w = whereFor('invoices', f);
  const rows = db.prepare(`SELECT invoice_no, amount, currency, due_date FROM invoices
    WHERE ${w.sql}`).all(companyId, ...w.params);
  const rates = fxMap();
  const paid = new Map();
  for (const p of db.prepare('SELECT invoice_no, amount FROM payments WHERE company_id = ?').all(companyId)) {
    const k = String(p.invoice_no || '').trim().toUpperCase();
    if (k) paid.set(k, (paid.get(k) || 0) + (Number(p.amount) || 0));
  }
  const today = new Date().toISOString().slice(0, 10);
  const buckets = [
    { key: 'current', label: 'Not yet due', min: -1e9, max: 0, count: 0, value: 0 },
    { key: 'd1_30', label: '1-30 days past due', min: 1, max: 30, count: 0, value: 0 },
    { key: 'd31_60', label: '31-60 days past due', min: 31, max: 60, count: 0, value: 0 },
    { key: 'd61_90', label: '61-90 days past due', min: 61, max: 90, count: 0, value: 0 },
    { key: 'd90plus', label: 'Over 90 days past due', min: 91, max: 1e9, count: 0, value: 0 },
  ];
  for (const r of rows) {
    const open = (Number(r.amount) || 0) - (paid.get(String(r.invoice_no || '').trim().toUpperCase()) || 0);
    if (open <= 0.005) continue;
    const overdue = r.due_date ? Math.round((new Date(today) - new Date(r.due_date)) / 86400000) : 0;
    const b = buckets.find(x => overdue >= x.min && overdue <= x.max) || buckets[4];
    b.count++;
    b.value += toBase(open, r.currency, rates) || 0;
  }
  return buckets.map(b => ({ bucket: b.label, key: b.key, count: b.count, value: round2(b.value) }))
    .filter(b => b.count > 0);
}

/** Actions that have been in progress too long, and cases past their due date. */
function stuckItems(companyId, f) {
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
  const unitSql = f && f.unit ? ' AND unit = ?' : '';
  const unitParams = f && f.unit ? [f.unit] : [];
  const slowActions = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(expected_base, expected_value)), 0) AS v
    FROM actions WHERE company_id = ? AND status = 'in_progress' AND started_at < ?${unitSql}`)
    .get(companyId, cutoff, ...unitParams);
  const overdueCases = db.prepare(`SELECT COUNT(*) AS n FROM cases
    WHERE company_id = ? AND due_date IS NOT NULL AND due_date < ? AND stage <> 'Closed'`)
    .get(companyId, today).n;
  return {
    slowActions: { count: slowActions.n, value: round2(slowActions.v), afterDays: 30 },
    overdueCases,
    label: 'Work in progress for more than 30 days, plus cases past their due date',
  };
}

/** Cases this person is a member of (the department fallback). */
function memberCaseIds(db, companyId, userId) {
  return db.prepare(`SELECT DISTINCT m.case_id FROM case_members m
    JOIN cases c ON c.id = m.case_id
    WHERE m.user_id = ? AND c.company_id = ?`).all(userId, companyId).map(r => r.case_id);
}

/** The prompts: this unit's open actions and the dates they are due. */
function myTasks(companyId, f, user) {
  const db = getDb();
  const unit = (user && user.role === 'department' && user.businessUnit) ? user.businessUnit
    : (f && f.unit) || null;
  const select = `SELECT a.id, a.title, a.status, a.expected_value, a.currency,
      a.expected_base, a.proposed_at, a.started_at, c.id AS case_id, c.name AS case_name, c.due_date
    FROM actions a
    LEFT JOIN cases c ON c.id = a.case_id
    WHERE a.company_id = ? AND a.status IN ('proposed','approved','in_progress')`;
  const order = ' ORDER BY (c.due_date IS NULL), c.due_date, a.id';
  let rows = db.prepare(select + (unit ? ' AND a.unit = ?' : '') + order)
    .all(companyId, ...(unit ? [unit] : []));
  // A unit can be named "Billing" while the data's units are delivery units; a
  // person in that position still has work, so fall back to the cases they are
  // actually on and say so, rather than showing them an empty page.
  if (!rows.length && user && user.id) {
    rows = db.prepare(select + ` AND a.case_id IN (SELECT m.case_id FROM case_members m
      WHERE m.user_id = ?)` + order).all(companyId, user.id);
  }
  const today = new Date().toISOString().slice(0, 10);
  return rows.slice(0, 25).map(r => ({
    id: r.id, title: r.title, status: r.status,
    caseId: r.case_id, caseName: r.case_name,
    dueDate: r.due_date || null,
    overdue: !!(r.due_date && r.due_date < today),
    value: round2(r.expected_base || r.expected_value || 0),
    currency: r.currency || null,
  }));
}

function buildDashboard(name, companyId, f, user) {
  const a = aggregate(companyId, f);
  const rates = fxMap();
  const ratesInfo = fxInfo();
  const changed = whatChanged(companyId, f, user);
  const base = BASE;
  const convNote = `Converted to ${base} at sample FX rates (${ratesInfo.map(r => `${r.currency}=${r.rate_to_base} as of ${r.as_of}`).join(', ') || 'no rates configured'}). Rates are sample reference data, not market quotes.`;

  let insufficient = a.invoiceCount === 0 && a.paymentCount === 0 && a.contractCount === 0;
  // The department dashboard is about this team's tasks and deadlines, so a
  // unit with open work but no invoice rows of its own still has something to
  // show - that is exactly the case the Master Build Prompt describes.
  if (insufficient && name === 'department' && myTasks(companyId, f, user).length) insufficient = false;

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
    // PART 6, Executive: money at stake in three amounts, approvals waiting,
    // top risks, trend, decisions this month. Six headline figures at most.
    const trioH = moneyTrio(companyId, user, f);
    const kpis = headline([
      kpi('identified', 'Money identified', fmtMoney(trioH.identified.value, base),
        `${trioH.identified.count.toLocaleString()} open findings — rule-based, not cash`, 'warn'),
      kpi('approved', 'Approved for recovery', fmtMoney(trioH.approved.value, base),
        `${trioH.approved.count.toLocaleString()} approved actions — authorised, not cash`),
      kpi('received', 'Received (verified)', fmtMoney(trioH.received.value, base),
        `${trioH.received.count.toLocaleString()} verified receipts — actual cash`, 'good'),
      kpi('approvals', 'Approvals waiting', String(trioH.approvalsWaiting), 'Proposals a second person must decide'),
      kpi('overdue', 'Overdue', fmtMoney(a.overdueBase, base), `${a.overdueCount.toLocaleString()} invoices past due`, a.overdueCount > 0 ? 'bad' : 'good'),
      kpi('collection', 'Collection rate', a.collectionRate === null ? 'n/a' : a.collectionRate + '%', 'Collected / invoiced in period'),
    ]);
    const db = getDb();
    const riskCodes = require('./screen').SCREEN_CATALOG.map(c => c.code);
    const risks = db.prepare(`SELECT rule_code, COUNT(*) AS n,
        COALESCE(SUM(COALESCE(value_base, value)), 0) AS v
      FROM findings WHERE company_id = ? AND status = 'new'
      ${riskCodes.length ? `AND rule_code NOT IN (${riskCodes.map(() => '?').join(',')})` : ''}
      ${f.unit ? 'AND unit = ?' : ''}
      GROUP BY rule_code ORDER BY v DESC LIMIT 5`)
      .all(companyId, ...riskCodes, ...(f.unit ? [f.unit] : []));
    return {
      ...common, name, kpis, trio: trioH,
      decisionsThisMonth: trioH.decisionsThisMonth,
      topRisks: risks.map(r => ({ rule: r.rule_code, count: r.n, value: round2(r.v) })),
      trend: trendSeries(companyId, f),
      table: topOutstanding(companyId, f),
      tableTitle: 'Largest open invoices',
      breakdown: byUnitTable(companyId, f),
    };
  }

  if (name === 'finance') {
    // PART 6, Finance: receivables, unbilled work, disputed items, ageing,
    // collection progress.
    const unbilled = openValueForRules(companyId, f, ['CONTRACT_NOT_BILLED', 'BELOW_CONTRACT_PRICE']);
    const disputed = openValueForRules(companyId, f, ['NO_ACTIVE_CONTRACT', 'TERMS_NOT_ENFORCED']);
    const ageing = ageingBuckets(companyId, f);
    const kpis = headline([
      kpi('outstanding', 'Receivables (open)', fmtMoney(a.outstandingBase, base), `${a.outstandingRows.length} open invoices`, a.outstandingBase > 0 ? 'warn' : 'good'),
      kpi('unbilled', 'Unbilled work', fmtMoney(unbilled.value, base), `${unbilled.count} findings — work done the contract says should be billed`, 'warn'),
      kpi('disputed', 'Disputed / at-risk items', fmtMoney(disputed.value, base), `${disputed.count} findings — invoiced outside the contract terms`, 'warn'),
      kpi('ageing90', 'Over 90 days past due', fmtMoney((ageing.find(b => b.key === 'd90plus') || {}).value || 0, base), `${(ageing.find(b => b.key === 'd90plus') || {}).count || 0} invoices`, 'bad'),
      kpi('avgdays', 'Avg days to pay', a.avgDaysToPay === null ? 'n/a' : String(a.avgDaysToPay), a.avgDaysToPay === null ? 'No matched payments yet' : `based on ${a.avgDaysToPayN} matched invoices`),
      kpi('collection', 'Collection progress', a.collectionRate === null ? 'n/a' : a.collectionRate + '%', 'Collected / invoiced in period'),
    ]);
    return {
      ...common, name, kpis, trio: moneyTrio(companyId, user, f),
      ageing,
      table: topOutstanding(companyId, f),
      tableTitle: 'Open invoices by value',
      trend: trendSeries(companyId, f),
      breakdown: byCurrencyTable(a),
    };
  }

  if (name === 'operations') {
    // PART 6, Operations: delivery-versus-billing gaps, items stuck, by team.
    const gap = openValueForRules(companyId, f, ['CONTRACT_NOT_BILLED', 'BELOW_CONTRACT_PRICE']);
    const stuck = stuckItems(companyId, f);
    const unitsWithOverdue = new Set(a.outstandingRows.filter(r => r.isOverdue).map(r => r.unit || 'Unassigned')).size;
    const kpis = headline([
      kpi('gap', 'Delivery vs billing gap', fmtMoney(gap.value, base), `${gap.count} findings — work delivered but not billed at the contract rate`, 'warn'),
      kpi('stuck', 'Items stuck', String(stuck.slowActions.count + stuck.overdueCases), `${stuck.slowActions.count} in progress over ${stuck.slowActions.afterDays} days, ${stuck.overdueCases} cases past due`, (stuck.slowActions.count + stuck.overdueCases) ? 'bad' : 'good'),
      kpi('unitsOverdue', 'Units with overdue', String(unitsWithOverdue), 'Business units carrying overdue value', unitsWithOverdue ? 'warn' : 'good'),
      kpi('onTime', 'Paid on/before due', onTimeRate(a) + '%', 'Of matched, due-dated invoices'),
      kpi('invoices', 'Invoices processed', a.invoiceCount.toLocaleString()),
      kpi('payments', 'Payments recorded', a.paymentCount.toLocaleString()),
    ]);
    return {
      ...common, name, kpis, trio: moneyTrio(companyId, user, f),
      stuck,
      trend: trendSeries(companyId, f),
      table: recentRows(companyId, f),
      tableTitle: 'Most recent invoices',
      breakdown: byUnitTable(companyId, f),
    };
  }

  if (name === 'department') {
    // PART 6, Department: this team's open tasks and deadlines - not the whole
    // company's money story.
    const scopeLabel = f.unit || 'All units you can access';
    const tasks = myTasks(companyId, f, user);
    const mine = tasks.filter(t => !t.overdue);
    const late = tasks.filter(t => t.overdue);
    const kpis = headline([
      kpi('tasks', 'Open tasks', String(tasks.length), scopeLabel),
      kpi('late', 'Past their due date', String(late.length), late.length ? 'Needs attention today' : 'Nothing late', late.length ? 'bad' : 'good'),
      kpi('next', 'Due in the next 14 days', String(tasks.filter(t => {
        if (!t.dueDate) return false;
        const d = (new Date(t.dueDate) - Date.now()) / 86400000;
        return d >= 0 && d <= 14;
      }).length), 'Deadlines you can still make'),
      kpi('outstanding', 'Outstanding in your unit', fmtMoney(a.outstandingBase, base), null, a.outstandingBase > 0 ? 'warn' : 'good'),
      kpi('overdue', 'Overdue invoices', `${a.overdueCount}`, fmtMoney(a.overdueBase, base), a.overdueCount ? 'bad' : 'good'),
      kpi('collection', 'Collection rate', a.collectionRate === null ? 'n/a' : a.collectionRate + '%'),
    ]);
    return {
      ...common, name, kpis, trio: moneyTrio(companyId, user, f),
      tasks: tasks.slice(0, 15), taskSummary: { open: tasks.length, overdue: late.length, soon: mine.length },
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
  memberCaseIds, moneyTrio,
};
