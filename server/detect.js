'use strict';
/**
 * Phase 2 - revenue leakage detection.
 *
 * RULES ARE CODE, NOT AI. Every rule below states, in plain language:
 *   what it checks, how the value is computed, and its severity basis.
 * Every number in an explanation is pulled from the data - nothing is guessed.
 *
 * Rule catalogue covers the four named leakage problems:
 *   - underbilling        (CONTRACT_NOT_BILLED, UNAPPROVED_DISCOUNT, BELOW_CONTRACT_PRICE)
 *   - unapproved discounts (UNAPPROVED_DISCOUNT)
 *   - unpaid invoices      (OVERDUE_INVOICE, OVERPAYMENT, PAYMENT_WITHOUT_INVOICE)
 *   - contract terms       (TERMS_NOT_ENFORCED, NO_ACTIVE_CONTRACT)
 *
 * Identified value is NEVER presented as recovered: findings with status
 * 'new' are "identified"; approvals and recovery arrive in Phase 3.
 */
const { getDb, nowIso, tx } = require('./db');
const { fxMap, round2 } = require('./metrics');
const { audit } = require('./audit');

/* ============================================================
   Rule catalogue (the single source of truth shown in the UI)
   ============================================================ */
const CATALOG = [
  {
    code: 'OVERDUE_INVOICE',
    name: 'Unpaid invoice past due',
    problem: 'unpaid invoices',
    description: 'An invoice whose due date has passed while money is still open on it.',
    checks: 'For every open invoice: due_date < today and remaining amount > 0.',
    valueMethod: 'The remaining open amount on the invoice (invoiced minus matched payments).',
    severityBasis: 'Days overdue: >90 = critical, >30 = high, otherwise medium.',
    defaults: { critical_days: 90, high_days: 30 },
    thresholds: [
      { key: 'critical_days', label: 'Critical after (days overdue)', min: 1, max: 3650 },
      { key: 'high_days', label: 'High after (days overdue)', min: 1, max: 3650 },
    ],
  },
  {
    code: 'UNAPPROVED_DISCOUNT',
    name: 'Invoice far below customer norm',
    problem: 'underbilling / unapproved discounts',
    description: 'An invoice materially below what the same customer usually pays - possible unapproved discount or billing error.',
    checks: 'For customers with at least N other invoices in the last M months: this invoice is more than X% below their median invoice value.',
    valueMethod: 'The gap between the customer median and the invoice amount (what the rule says may be missing).',
    severityBasis: 'Gap size: ≥40% below median = high, ≥ threshold% = medium.',
    defaults: { percent: 20, high_percent: 40, min_samples: 4, months: 12 },
    thresholds: [
      { key: 'percent', label: 'Flag when below median by (%)', min: 1, max: 95 },
      { key: 'high_percent', label: 'High severity at (%)', min: 1, max: 95 },
      { key: 'min_samples', label: 'Minimum other invoices per customer', min: 2, max: 100 },
      { key: 'months', label: 'Look-back window (months)', min: 1, max: 60 },
    ],
  },
  {
    code: 'TERMS_NOT_ENFORCED',
    name: 'Contract terms not enforced',
    problem: 'contract terms not enforced',
    description: 'An invoice issued with payment terms that differ from the customer\'s active contract.',
    checks: 'Invoice customer has a contract covering the issue date; normalised billing terms differ from the invoice payment terms.',
    valueMethod: 'No direct money value - this is a compliance finding (value shown as —).',
    severityBasis: 'Medium by default; high when the invoice is also open and overdue.',
    defaults: {},
    thresholds: [],
  },
  {
    code: 'NO_ACTIVE_CONTRACT',
    name: 'Invoiced without an active contract',
    problem: 'contract terms not enforced',
    description: 'Revenue invoiced for a customer on a date no contract covers - at risk of dispute or non-payment.',
    checks: 'No contract for that customer whose start ≤ invoice date ≤ end (open-ended contracts count as covering).',
    valueMethod: 'The full invoice amount (revenue without contract cover).',
    severityBasis: 'At or above the configured value threshold (base currency) = high, otherwise medium.',
    defaults: { high_value: 2000000 },
    thresholds: [
      { key: 'high_value', label: 'High severity at or above (base currency)', min: 1, max: 1e12 },
    ],
  },
  {
    code: 'CONTRACT_NOT_BILLED',
    name: 'Active contract behind billing schedule',
    problem: 'underbilling',
    description: 'A contract whose invoicing lags a straight-line billing schedule - billing may have stopped or never started.',
    checks: 'Contract active for at least N days (not ended). Expected billing to date = contract value × elapsed/term (straight-line). Flagged when invoiced-since-start trails expected by more than the tolerance %.',
    valueMethod: 'Expected-to-date minus invoiced-to-date (floored at zero). The straight-line assumption is stated in every explanation.',
    severityBasis: 'Shortfall ≥50% of expected-to-date = high, otherwise medium.',
    defaults: { grace_days: 45, high_percent: 50, tolerance_percent: 15 },
    thresholds: [
      { key: 'grace_days', label: 'Grace period after start (days)', min: 1, max: 3650 },
      { key: 'tolerance_percent', label: 'Ignore shortfalls below (% of expected)', min: 0, max: 95 },
      { key: 'high_percent', label: 'High severity at shortfall (%)', min: 1, max: 100 },
    ],
  },
  {
    code: 'BELOW_CONTRACT_PRICE',
    name: 'Invoice priced below the contract rate',
    problem: 'underbilling / price below contract',
    description: 'An invoice issued well under the monthly rate the customer\'s contract implies - work billed below the agreed price.',
    checks: 'For contracts with a value and a start/end date: implied monthly rate = contract value ÷ term in months. Invoices for that customer, in the contract currency, dated inside the contract period and more than X% below that implied rate are flagged. A 20% billing-tolerance band is left for part-months and pro-rating.',
    valueMethod: 'The implied monthly rate minus the invoice amount (what the contract says that invoice should have been worth).',
    severityBasis: 'Shortfall ≥ high threshold (60% below the implied rate) = high, otherwise medium.',
    defaults: { percent: 40, high_percent: 60, tolerance_percent: 20 },
    thresholds: [
      { key: 'percent', label: 'Flag when below the implied monthly rate by (%)', min: 5, max: 95 },
      { key: 'high_percent', label: 'High severity at (%)', min: 5, max: 95 },
      { key: 'tolerance_percent', label: 'Ignore gaps below (% of expected)', min: 0, max: 60 },
    ],
  },
  {
    code: 'OVERPAYMENT',
    name: 'Payments exceed the invoice',
    problem: 'unpaid invoices / duplicates',
    description: 'Matched payments total more than the invoice was issued for - often a duplicate payment.',
    checks: 'Sum of payments referencing the invoice number exceeds the invoice amount beyond tolerance.',
    valueMethod: 'The excess paid (payments minus invoice amount).',
    severityBasis: 'Critical - money has already left the business.',
    defaults: { tolerance: 0.5 },
    thresholds: [
      { key: 'tolerance', label: 'Tolerance (native currency units)', min: 0, max: 1e9 },
    ],
  },
  {
    code: 'PAYMENT_WITHOUT_INVOICE',
    name: 'Payment not matched to an invoice',
    problem: 'unpaid invoices',
    description: 'A recorded payment whose reference matches no invoice (or has no reference) - unapplied cash.',
    checks: 'payment.invoice_no is blank, or no invoice in the company carries that number.',
    valueMethod: 'The payment amount (cash that is not credited against anything).',
    severityBasis: 'High - unapplied cash hides real outstanding balances.',
    defaults: {},
    thresholds: [],
  },
];

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

/* ============================================================
   Helpers
   ============================================================ */
function today() { return new Date().toISOString().slice(0, 10); }
function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}
function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function normName(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); }
function normTerms(s) { return String(s || '').trim().toLowerCase().replace(/[\s._-]+/g, ''); }
function money(n, ccy) {
  try {
    return new Intl.NumberFormat('en-NG', { style: 'currency', currency: ccy || 'NGN', maximumFractionDigits: 2 }).format(n);
  } catch (e) {
    return `${ccy || 'NGN'} ${round2(n).toLocaleString()}`;
  }
}

/** Create missing rule-config rows for a company (defaults from CATALOG). */
function ensureRuleRows(companyId, userId) {
  const db = getDb();
  const ts = nowIso();
  const ins = db.prepare(`
    INSERT OR IGNORE INTO rules (company_id, code, enabled, thresholds_json, updated_by, updated_at)
    VALUES (?,?,1,NULL,?,?)
  `);
  for (const r of CATALOG) ins.run(companyId, r.code, userId || null, ts);
}

/**
 * Merged rule config: catalogue definition (thresholds = field defs) plus
 * the company's effective values (values) and enabled flag.
 */
function getRuleConfigs(companyId) {
  const db = getDb();
  ensureRuleRows(companyId, null);
  const rows = db.prepare('SELECT * FROM rules WHERE company_id = ?').all(companyId);
  const byCode = Object.fromEntries(rows.map(r => [r.code, r]));
  return CATALOG.map(c => {
    const row = byCode[c.code];
    let values = { ...c.defaults };
    if (row && row.thresholds_json) {
      try { values = { ...values, ...JSON.parse(row.thresholds_json) }; } catch (e) { /* keep defaults */ }
    }
    return { ...c, enabled: row ? !!row.enabled : true, values, updatedAt: row ? row.updated_at : null };
  });
}

function activeRuleMap(companyId) {
  const map = {};
  for (const r of getRuleConfigs(companyId)) if (r.enabled) map[r.code] = r;
  return map;
}

/* ============================================================
   Data loading
   ============================================================ */
function loadCompanyData(companyId) {
  const db = getDb();
  const rates = fxMap();
  const invoices = db.prepare('SELECT * FROM invoices WHERE company_id = ?').all(companyId);
  const payments = db.prepare('SELECT * FROM payments WHERE company_id = ?').all(companyId);
  const contracts = db.prepare('SELECT * FROM contracts WHERE company_id = ?').all(companyId);

  // all-time payments per invoice key (uppercase invoice_no)
  const payByInv = new Map();
  for (const p of payments) {
    const k = String(p.invoice_no || '').trim().toUpperCase();
    if (!k) continue;
    const e = payByInv.get(k) || { total: 0, rows: [] };
    e.total += Number(p.amount) || 0;
    e.rows.push(p);
    payByInv.set(k, e);
  }
  const invByKey = new Map(invoices.map(i => [String(i.invoice_no).trim().toUpperCase(), i]));

  const enriched = invoices.map(inv => {
    const key = String(inv.invoice_no || '').trim().toUpperCase();
    const paid = payByInv.get(key) || { total: 0, rows: [] };
    const open = round2((Number(inv.amount) || 0) - paid.total);
    return { ...inv, _key: key, _paid: round2(paid.total), _payRows: paid.rows, _open: open };
  });

  return { invoices: enriched, payments, contracts, payByInv, invByKey, rates };
}

function toBase(amount, currency, rates) {
  const r = rates[currency || 'NGN'];
  if (r === undefined) return null;
  return amount * r;
}

/* ============================================================
   The rules - each returns finding objects (no side effects)
   ============================================================ */

function ruleOverdue(data, cfg, now) {
  const t = cfg.values;
  const out = [];
  for (const inv of data.invoices) {
    if (inv._open <= 0 || !inv.due_date || inv.due_date >= now) continue;
    const days = daysBetween(inv.due_date, now);
    const severity = days > (t.critical_days || 90) ? 'critical'
      : days > (t.high_days || 30) ? 'high' : 'medium';
    out.push({
      rule_code: 'OVERDUE_INVOICE',
      title: `${inv.invoice_no} unpaid ${days} days`,
      severity,
      value: inv._open,
      currency: inv.currency || 'NGN',
      subject_type: 'invoice',
      subject_key: `inv:${inv._key}`,
      subject_label: inv.invoice_no,
      unit: inv.unit, region: inv.region,
      explanation:
        `Invoice ${inv.invoice_no} for ${inv.customer || 'unnamed customer'} was due ${inv.due_date} — ${days} days ago. ` +
        `${money(inv._open, inv.currency)} of ${money(Number(inv.amount), inv.currency)} is still open ` +
        `(payments matched: ${money(inv._paid, inv.currency)}). ` +
        `Rule: any invoice open past its due date. Severity: ${severity} (${days} days overdue, thresholds ${t.high_days}/${t.critical_days}).`,
      evidence: [
        { kind: 'invoices', id: inv.id, label: `Invoice ${inv.invoice_no}` },
        ...inv._payRows.map(p => ({ kind: 'payments', id: p.id, label: `Payment ${p.payment_no}` })),
      ],
      value_base: toBase(inv._open, inv.currency, data.rates),
    });
  }
  return out;
}

function ruleUnapprovedDiscount(data, cfg, now) {
  const t = cfg.values;
  const monthsBack = new Date(new Date(now + 'T00:00:00Z').setMonth(new Date(now + 'T00:00:00Z').getMonth() - (t.months || 12)))
    .toISOString().slice(0, 10);

  // group positive invoices by customer AND currency within window -
  // comparing NGN invoices to USD ones would be meaningless
  const byCustomer = new Map();
  for (const inv of data.invoices) {
    if (!(Number(inv.amount) > 0)) continue;
    if (inv.issue_date && inv.issue_date < monthsBack) continue;
    const cust = normName(inv.customer);
    if (!cust) continue;
    const k = cust + '|' + (inv.currency || 'NGN');
    if (!byCustomer.has(k)) byCustomer.set(k, []);
    byCustomer.get(k).push(inv);
  }

  const out = [];
  for (const [cust, list] of byCustomer) {
    for (const inv of list) {
      const others = list.filter(x => x.id !== inv.id && Number(x.amount) > 0);
      if (others.length < (t.min_samples || 4)) continue;
      const med = median(others.map(x => Number(x.amount)));
      if (!(med > 0)) continue;
      const amount = Number(inv.amount);
      const gapPct = ((med - amount) / med) * 100;
      if (gapPct < (t.percent || 20)) continue;
      const gap = round2(med - amount);
      const severity = gapPct >= (t.high_percent || 40) ? 'high' : 'medium';
      out.push({
        rule_code: 'UNAPPROVED_DISCOUNT',
        title: `${inv.invoice_no} ${Math.round(gapPct)}% below ${inv.customer || 'customer'} norm`,
        severity,
        value: gap,
        currency: inv.currency || 'NGN',
        subject_type: 'invoice',
        subject_key: `disc:${inv._key}`,
        subject_label: inv.invoice_no,
        unit: inv.unit, region: inv.region,
        explanation:
          `Invoice ${inv.invoice_no} for ${inv.customer || 'unnamed customer'} was issued for ${money(amount, inv.currency)}, ` +
          `which is ${Math.round(gapPct)}% below the median of ${money(med, inv.currency)} across their other ` +
          `${others.length} invoice(s) in the last ${t.months || 12} months. ` +
          `The rule flags gaps of ${t.percent}% or more; the difference of ${money(gap, inv.currency)} is identified for review. ` +
          `This is a rule-based flag, not proof of an unapproved discount - confirm whether a discount was authorised.`,
        evidence: [
          { kind: 'invoices', id: inv.id, label: `Invoice ${inv.invoice_no}` },
          ...others.slice(0, 8).map(x => ({ kind: 'invoices', id: x.id, label: `Comparable ${x.invoice_no}` })),
        ],
        value_base: toBase(gap, inv.currency, data.rates),
      });
    }
  }
  return out;
}

function ruleTermsNotEnforced(data, cfg, now) {
  const out = [];
  const contractsByCustomer = new Map();
  for (const c of data.contracts) {
    const k = normName(c.customer);
    if (!k) continue;
    if (!contractsByCustomer.has(k)) contractsByCustomer.set(k, []);
    contractsByCustomer.get(k).push(c);
  }
  for (const inv of data.invoices) {
    const k = normName(inv.customer);
    if (!k || !inv.issue_date) continue;
    const covering = (contractsByCustomer.get(k) || []).filter(c => {
      if (!c.start_date || c.start_date > inv.issue_date) return false;
      if (c.end_date && c.end_date < inv.issue_date) return false;
      return true;
    });
    if (!covering.length) continue;
    const invTerms = normTerms(inv.payment_terms);
    if (!invTerms) continue;
    const match = covering.find(c => normTerms(c.billing_terms) === invTerms);
    if (match) continue; // terms match (or contract has no terms - nothing to enforce)
    const contract = covering[0];
    if (!normTerms(contract.billing_terms)) continue;
    const open = inv._open;
    const overdue = open > 0 && inv.due_date && inv.due_date < now;
    const severity = overdue ? 'high' : 'medium';
    out.push({
      rule_code: 'TERMS_NOT_ENFORCED',
      title: `${inv.invoice_no} terms differ from ${contract.contract_no}`,
      severity,
      value: 0,
      currency: inv.currency || 'NGN',
      subject_type: 'invoice',
      subject_key: `terms:${inv._key}`,
      subject_label: inv.invoice_no,
      unit: inv.unit, region: inv.region,
      explanation:
        `Contract ${contract.contract_no} for ${contract.customer} sets billing terms "${contract.billing_terms}", ` +
        `but invoice ${inv.invoice_no} was issued with payment terms "${inv.payment_terms}". ` +
        `The contract terms were not enforced on this invoice` +
        (overdue ? ` - and ${money(open, inv.currency)} is now open past due, which makes this high severity.` : `.`) +
        ` Rule: terms on the invoice must equal terms on the contract covering the issue date.`,
      evidence: [
        { kind: 'invoices', id: inv.id, label: `Invoice ${inv.invoice_no}` },
        { kind: 'contracts', id: contract.id, label: `Contract ${contract.contract_no}` },
      ],
      value_base: 0,
    });
  }
  return out;
}

function ruleNoActiveContract(data, cfg, now) {
  const t = cfg.values;
  const contractsByCustomer = new Map();
  for (const c of data.contracts) {
    const k = normName(c.customer);
    if (!k) continue;
    if (!contractsByCustomer.has(k)) contractsByCustomer.set(k, []);
    contractsByCustomer.get(k).push(c);
  }
  const out = [];
  for (const inv of data.invoices) {
    const k = normName(inv.customer);
    if (!k || !inv.issue_date) continue;
    const covering = (contractsByCustomer.get(k) || []).some(c => {
      if (!c.start_date || c.start_date > inv.issue_date) return false;
      if (c.end_date && c.end_date < inv.issue_date) return false;
      return true;
    });
    if (covering) continue;
    const amount = Number(inv.amount) || 0;
    if (amount <= 0) continue;
    const all = contractsByCustomer.get(k) || [];
    const base = toBase(amount, inv.currency, data.rates);
    const severity = base !== null && base >= (t.high_value || 2000000) ? 'high' : 'medium';
    const contractNote = all.length
      ? `the customer has ${all.length} contract(s), latest ending ${all.map(c => c.end_date).filter(Boolean).sort().slice(-1)[0] || 'n/a'}`
      : 'the customer has no contracts on file';
    out.push({
      rule_code: 'NO_ACTIVE_CONTRACT',
      title: `${inv.invoice_no} issued with no active contract`,
      severity,
      value: amount,
      currency: inv.currency || 'NGN',
      subject_type: 'invoice',
      subject_key: `nocontract:${inv._key}`,
      subject_label: inv.invoice_no,
      unit: inv.unit, region: inv.region,
      explanation:
        `Invoice ${inv.invoice_no} for ${inv.customer || 'unnamed customer'} was issued ${inv.issue_date} for ${money(amount, inv.currency)}, ` +
        `but no contract covers that date (${contractNote}). ` +
        `The full invoice amount is identified as revenue without contract cover, at risk of dispute or non-payment. ` +
        `Rule: every invoice date must fall inside a contract period for that customer.`,
      evidence: [
        { kind: 'invoices', id: inv.id, label: `Invoice ${inv.invoice_no}` },
        ...all.slice(0, 4).map(c => ({ kind: 'contracts', id: c.id, label: `Contract ${c.contract_no}` })),
      ],
      value_base: base,
    });
  }
  return out;
}

function ruleContractNotBilled(data, cfg, now) {
  const t = cfg.values;
  const out = [];
  const invByCustomer = new Map();
  for (const inv of data.invoices) {
    const k = normName(inv.customer);
    if (!k) continue;
    if (!invByCustomer.has(k)) invByCustomer.set(k, []);
    invByCustomer.get(k).push(inv);
  }
  for (const c of data.contracts) {
    if (!c.start_date || !c.value || Number(c.value) <= 0) continue;
    if (c.end_date && c.end_date < now) continue; // ended - not "active"
    const age = daysBetween(c.start_date, now);
    if (age < (t.grace_days || 45)) continue; // still within grace period
    if (!c.end_date || c.end_date <= c.start_date) continue;
    const k = normName(c.customer);
    const invoicedList = (invByCustomer.get(k) || []).filter(inv => !inv.issue_date || inv.issue_date >= c.start_date);
    const invoicedBase = invoicedList.reduce((s, i) => {
      const b = toBase(Number(i.amount) || 0, i.currency, data.rates);
      return s + (b === null ? 0 : b);
    }, 0);
    const valueBase = toBase(Number(c.value), c.currency, data.rates);
    if (valueBase === null) continue; // no rate -> say nothing rather than guess
    const totalDays = daysBetween(c.start_date, c.end_date);
    const elapsed = Math.min(age, totalDays);
    // Straight-line billing assumption (stated in the explanation):
    const expectedBase = valueBase * (elapsed / totalDays);
    if (expectedBase <= 0) continue;
    const shortfall = round2(expectedBase - invoicedBase);
    const pct = (shortfall / expectedBase) * 100;
    if (pct < (t.tolerance_percent ?? 15)) continue; // within schedule noise
    const severity = pct >= (t.high_percent || 50) ? 'high' : 'medium';
    const rate = valueBase / Number(c.value);
    const shortfallNative = round2(shortfall / rate);
    const expectedNative = round2(expectedBase / rate);
    out.push({
      rule_code: 'CONTRACT_NOT_BILLED',
      title: `${c.contract_no} billed ${Math.max(0, Math.round(100 - pct))}% of schedule`,
      severity,
      value: shortfallNative,
      currency: c.currency || 'NGN',
      subject_type: 'contract',
      subject_key: `contractbilled:${c.contract_no}`,
      subject_label: c.contract_no,
      unit: c.unit, region: c.region,
      explanation:
        `Contract ${c.contract_no} for ${c.customer || 'unnamed customer'} started ${c.start_date} (${age} days into a ${totalDays}-day term) with a value of ${money(Number(c.value), c.currency)}. ` +
        `Assuming straight-line billing, ${money(expectedNative, c.currency)} should have been invoiced by now; ` +
        `only ${money(invoicedList.length ? invoicedBase / rate : 0, c.currency)} actually has been across ${invoicedList.length} invoice(s). ` +
        `The difference of ${money(shortfallNative, c.currency)} is identified for review ` +
        `(rule ignores gaps below ${t.tolerance_percent ?? 15}% of expected; grace period ${t.grace_days || 45} days after start; severity high at ${t.high_percent || 50}%).`,
      evidence: [
        { kind: 'contracts', id: c.id, label: `Contract ${c.contract_no}` },
        ...invoicedList.slice(0, 8).map(i => ({ kind: 'invoices', id: i.id, label: `Invoice ${i.invoice_no}` })),
      ],
      value_base: shortfall,
    });
  }
  return out;
}

function ruleOverpayment(data, cfg, now) {
  const t = cfg.values;
  const tol = Number(t.tolerance ?? 0.5);
  const out = [];
  for (const inv of data.invoices) {
    const excess = round2(inv._paid - (Number(inv.amount) || 0));
    if (excess <= tol) continue;
    out.push({
      rule_code: 'OVERPAYMENT',
      title: `${inv.invoice_no} overpaid by ${money(excess, inv.currency)}`,
      severity: 'critical',
      value: excess,
      currency: inv.currency || 'NGN',
      subject_type: 'invoice',
      subject_key: `overpay:${inv._key}`,
      subject_label: inv.invoice_no,
      unit: inv.unit, region: inv.region,
      explanation:
        `Invoice ${inv.invoice_no} for ${inv.customer || 'unnamed customer'} was issued for ${money(Number(inv.amount), inv.currency)}, ` +
        `but matched payments total ${money(inv._paid, inv.currency)} across ${inv._payRows.length} payment(s) ` +
        `(${inv._payRows.map(p => p.payment_no).join(', ')}). ` +
        `The excess of ${money(excess, inv.currency)} is identified - often a duplicate payment. Rule: payments may not exceed the invoice beyond a tolerance of ${tol}.`,
      evidence: [
        { kind: 'invoices', id: inv.id, label: `Invoice ${inv.invoice_no}` },
        ...inv._payRows.map(p => ({ kind: 'payments', id: p.id, label: `Payment ${p.payment_no}` })),
      ],
      value_base: toBase(excess, inv.currency, data.rates),
    });
  }
  return out;
}

function rulePaymentWithoutInvoice(data, cfg, now) {
  const out = [];
  for (const p of data.payments) {
    const ref = String(p.invoice_no || '').trim();
    if (ref && data.invByKey.has(ref.toUpperCase())) continue;
    const amount = Number(p.amount) || 0;
    if (amount <= 0) continue;
    out.push({
      rule_code: 'PAYMENT_WITHOUT_INVOICE',
      title: `${p.payment_no} unapplied${ref ? ` (${ref} not found)` : ' (no reference)'}`,
      severity: 'high',
      value: amount,
      currency: p.currency || 'NGN',
      subject_type: 'payment',
      subject_key: `paynoinv:${p.payment_no}`,
      subject_label: p.payment_no,
      unit: p.unit, region: p.region,
      explanation: ref
        ? `Payment ${p.payment_no} of ${money(amount, p.currency)} received ${p.paid_date || 'on an unknown date'} references invoice "${ref}", ` +
          `but no invoice with that number exists for this company. The cash is unapplied - ${money(amount, p.currency)} is identified until it is credited to the right invoice.`
        : `Payment ${p.payment_no} of ${money(amount, p.currency)} received ${p.paid_date || 'on an unknown date'} has no invoice reference at all. ` +
          `The cash is unapplied - ${money(amount, p.currency)} is identified until it is matched.`,
      evidence: [{ kind: 'payments', id: p.id, label: `Payment ${p.payment_no}` }],
      value_base: toBase(amount, p.currency, data.rates),
    });
  }
  return out;
}

/**
 * Price below contract: the contract implies a monthly rate (value ÷ term in
 * months); an invoice dated inside the term for the same customer, in the same
 * currency, that lands more than X% under that rate is billed below the agreed
 * price. Pro-rating noise is handled by the tolerance band. The straight-line
 * assumption is stated in every explanation, because that is what it is.
 */
function ruleBelowContractPrice(data, cfg, now) {
  const t = cfg.values;
  const out = [];
  const invByCustomer = new Map();
  for (const inv of data.invoices) {
    const k = normName(inv.customer);
    if (!k || !(Number(inv.amount) > 0)) continue;
    if (!invByCustomer.has(k)) invByCustomer.set(k, []);
    invByCustomer.get(k).push(inv);
  }
  for (const c of data.contracts) {
    if (!c.start_date || !c.value || Number(c.value) <= 0) continue;
    if (!c.end_date || c.end_date <= c.start_date) continue;
    const months = Math.max(1, Math.round(daysBetween(c.start_date, c.end_date) / 30.44));
    const monthlyRate = Number(c.value) / months;
    if (!(monthlyRate > 0)) continue;
    const k = normName(c.customer);
    const inTerm = (invByCustomer.get(k) || []).filter(inv =>
      inv.issue_date && inv.issue_date >= c.start_date && inv.issue_date <= c.end_date &&
      (inv.currency || 'NGN') === (c.currency || 'NGN'));
    for (const inv of inTerm) {
      const amount = Number(inv.amount);
      const gapPct = ((monthlyRate - amount) / monthlyRate) * 100;
      if (gapPct < (t.percent ?? 40)) continue;
      if (gapPct < (t.tolerance_percent ?? 20)) continue;   // pro-rating band
      const gap = round2(monthlyRate - amount);
      const severity = gapPct >= (t.high_percent ?? 60) ? 'high' : 'medium';
      out.push({
        rule_code: 'BELOW_CONTRACT_PRICE',
        title: `${inv.invoice_no} billed ${Math.round(gapPct)}% below ${c.contract_no} rate`,
        severity,
        value: gap,
        currency: inv.currency || 'NGN',
        subject_type: 'invoice',
        subject_key: `belowcontract:${inv._key}`,
        subject_label: inv.invoice_no,
        unit: inv.unit || c.unit, region: inv.region || c.region,
        explanation:
          `Contract ${c.contract_no} for ${c.customer || 'unnamed customer'} runs ${c.start_date} to ${c.end_date} ` +
          `(${months} month(s)) with a value of ${money(Number(c.value), c.currency)}, which implies ${money(round2(monthlyRate), c.currency)} a month. ` +
          `Invoice ${inv.invoice_no} charged ${money(amount, inv.currency)} on ${inv.issue_date} — ${Math.round(gapPct)}% below that rate. ` +
          `The ${money(gap, inv.currency)} difference is identified for review against the agreed price ` +
          `(rule ignores gaps under ${t.tolerance_percent ?? 20}% for pro-rating; high severity from ${t.high_percent ?? 60}%).`,
        evidence: [
          { kind: 'invoices', id: inv.id, label: `Invoice ${inv.invoice_no}` },
          { kind: 'contracts', id: c.id, label: `Contract ${c.contract_no}` },
        ],
        value_base: toBase(gap, inv.currency, data.rates),
      });
    }
  }
  return out;
}

const RULE_FNS = {
  OVERDUE_INVOICE: ruleOverdue,
  UNAPPROVED_DISCOUNT: ruleUnapprovedDiscount,
  TERMS_NOT_ENFORCED: ruleTermsNotEnforced,
  NO_ACTIVE_CONTRACT: ruleNoActiveContract,
  CONTRACT_NOT_BILLED: ruleContractNotBilled,
  BELOW_CONTRACT_PRICE: ruleBelowContractPrice,
  OVERPAYMENT: ruleOverpayment,
  PAYMENT_WITHOUT_INVOICE: rulePaymentWithoutInvoice,
};

/* ============================================================
   Detection run (idempotent upsert by rule+subject)
   ============================================================ */
function runDetection(companyId, user) {
  const db = getDb();
  const started = Date.now();
  const startedAt = nowIso();
  const now = today();
  const configs = getRuleConfigs(companyId);
  const data = loadCompanyData(companyId);

  let matches = [];
  const perRule = {};
  for (const cfg of configs) {
    if (!cfg.enabled) { perRule[cfg.code] = { enabled: false, found: 0 }; continue; }
    const fn = RULE_FNS[cfg.code];
    if (!fn) { perRule[cfg.code] = { enabled: true, found: 0 }; continue; }
    let found = [];
    try {
      found = fn(data, cfg, now);
    } catch (e) {
      console.error(`[detect] rule ${cfg.code} failed:`, e.message);
      found = [];
    }
    perRule[cfg.code] = { enabled: true, found: found.length };
    matches = matches.concat(found);
  }

  const runIdHolder = { id: null };
  const stats = { new: 0, updated: 0, resolved: 0 };

  tx(() => {
    const ts = nowIso();
    const runInfo = db.prepare(`
      INSERT INTO detection_runs (company_id, started_at, finished_at, duration_ms, triggered_by,
        new_count, updated_count, resolved_count, open_count, identified_base)
      VALUES (?,?,?,?,?,0,0,0,0,0)
    `).run(companyId, startedAt, ts, Date.now() - started, user ? user.id : null);
    const runId = Number(runInfo.lastInsertRowid);
    runIdHolder.id = runId;

    const existing = db.prepare('SELECT * FROM findings WHERE company_id = ?').all(companyId);
    const byKey = new Map(existing.map(f => [`${f.rule_code}|${f.subject_key}`, f]));
    const seen = new Set();

    const upsert = db.prepare(`
      INSERT INTO findings (company_id, rule_code, title, severity, value, currency, value_base,
        status, explanation, evidence_json, subject_type, subject_key, subject_label, unit, region,
        first_detected_at, last_detected_at, run_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(company_id, rule_code, subject_key) DO UPDATE SET
        title=excluded.title, severity=excluded.severity, value=excluded.value,
        currency=excluded.currency, value_base=excluded.value_base,
        explanation=excluded.explanation, evidence_json=excluded.evidence_json,
        subject_label=excluded.subject_label, unit=excluded.unit, region=excluded.region,
        last_detected_at=excluded.last_detected_at, run_id=excluded.run_id,
        status = CASE WHEN findings.status = 'resolved' THEN 'new' ELSE findings.status END,
        resolved_at = CASE WHEN findings.status = 'resolved' THEN NULL ELSE findings.resolved_at END
    `);

    for (const m of matches) {
      const key = `${m.rule_code}|${m.subject_key}`;
      seen.add(key);
      const prev = byKey.get(key);
      upsert.run(
        companyId, m.rule_code, m.title, m.severity,
        round2(m.value || 0), m.currency || 'NGN',
        m.value_base === null || m.value_base === undefined ? null : round2(m.value_base),
        prev ? prev.status : 'new',
        m.explanation, JSON.stringify(m.evidence || []),
        m.subject_type || null, m.subject_key, m.subject_label || null,
        m.unit || null, m.region || null,
        prev ? prev.first_detected_at : ts, ts, runId, ts
      );
      if (!prev) stats.new++;
      else if (prev.status === 'resolved') stats.new++; // reopened counts as new
      else stats.updated++;
    }

    // findings that no longer match -> resolved.
    // Only catalogue rules are resolved here; screening findings
    // (screen.js codes) are managed by runScreening's own pass.
    const catalogCodes = new Set(CATALOG.map(c => c.code));
    const resolve = db.prepare(`
      UPDATE findings SET status='resolved', resolved_at=?, run_id=?
      WHERE company_id=? AND status='new' AND id=?
    `);
    for (const f of existing) {
      if (f.status !== 'new') continue;
      if (!catalogCodes.has(f.rule_code)) continue;
      const key = `${f.rule_code}|${f.subject_key}`;
      if (!seen.has(key)) { resolve.run(ts, runId, companyId, f.id); stats.resolved++; }
    }

    const open = db.prepare(`
      SELECT COUNT(*) AS n, COALESCE(SUM(value_base),0) AS v FROM findings
      WHERE company_id=? AND status='new' AND value_base IS NOT NULL
    `).get(companyId);
    db.prepare('UPDATE detection_runs SET new_count=?, updated_count=?, resolved_count=?, open_count=?, identified_base=? WHERE id=?')
      .run(stats.new, stats.updated, stats.resolved, open.n, round2(open.v), runId);

    // baseline on first run only
    const hasBaseline = db.prepare('SELECT 1 AS x FROM baselines WHERE company_id=?').get(companyId);
    if (!hasBaseline) {
      db.prepare('INSERT INTO baselines (company_id, captured_at, identified_base, findings_count, run_id) VALUES (?,?,?,?,?)')
        .run(companyId, ts, round2(open.v), open.n, runId);
      audit({
        companyId, userId: user ? user.id : null, action: 'detection.baseline_captured',
        entityType: 'baseline', entityId: companyId, ip: null,
        detail: { identified_base: round2(open.v), findings: open.n },
      });
      const { appendEntry } = require('./ledger');
      let actorName = 'system';
      if (user && user.id) {
        const u = db.prepare('SELECT name FROM users WHERE id=?').get(user.id);
        actorName = u ? u.name : `user#${user.id}`;
      }
      appendEntry({
        companyId, actorId: user ? user.id : null, actorLabel: actorName,
        decision: 'baseline.captured', entityType: 'baseline', entityId: companyId,
        summary: `Baseline captured: ${money(round2(open.v), process.env.BASE_CURRENCY || 'NGN')} identified across ${open.n} findings`,
        amount: round2(open.v), currency: process.env.BASE_CURRENCY || 'NGN', amountBase: round2(open.v),
      });
    }
  });

  audit({
    companyId, userId: user ? user.id : null, action: 'detection.run',
    entityType: 'detection_run', entityId: runIdHolder.id, ip: null,
    detail: { ...stats, perRule, durationMs: Date.now() - started },
  });

  return { runId: runIdHolder.id, ...stats, perRule, durationMs: Date.now() - started, ...getFindingsSummary(companyId, null) };
}

/* ============================================================
   Summary / outcomes (identified kept separate from approved/recovered)
   ============================================================ */
function getFindingsSummary(companyId, user) {
  const db = getDb();
  const unitClause = user && user.role === 'department' && user.businessUnit ? ' AND unit = ?' : '';
  const unitParams = user && user.role === 'department' && user.businessUnit ? [user.businessUnit] : [];

  const bySeverity = db.prepare(`
    SELECT severity, COUNT(*) AS n, COALESCE(SUM(value_base),0) AS v
    FROM findings WHERE company_id=? AND status='new'${unitClause}
    GROUP BY severity
  `).all(companyId, ...unitParams);
  const byStatus = db.prepare(`
    SELECT status, COUNT(*) AS n FROM findings WHERE company_id=?${unitClause} GROUP BY status
  `).all(companyId, ...unitParams);
  const byRule = db.prepare(`
    SELECT rule_code, COUNT(*) AS n, COALESCE(SUM(value_base),0) AS v
    FROM findings WHERE company_id=? AND status='new'${unitClause}
    GROUP BY rule_code
  `).all(companyId, ...unitParams);
  const identified = db.prepare(`
    SELECT COALESCE(SUM(value_base),0) AS v, COUNT(*) AS n
    FROM findings WHERE company_id=? AND status='new' AND value_base IS NOT NULL${unitClause}
  `).get(companyId, ...unitParams);
  const missingRate = db.prepare(`
    SELECT COUNT(*) AS n FROM findings
    WHERE company_id=? AND status='new' AND value_base IS NULL${unitClause}
  `).get(companyId, ...unitParams);
  const newWeek = db.prepare(`
    SELECT COUNT(*) AS n FROM findings
    WHERE company_id=? AND status='new' AND last_detected_at >= ?${unitClause}
  `).get(companyId, new Date(Date.now() - 7 * 86400000).toISOString(), ...unitParams);
  const criticalHigh = bySeverity.filter(s => s.severity === 'critical' || s.severity === 'high')
    .reduce((a, s) => a + s.n, 0);

  const lastRun = db.prepare(`
    SELECT * FROM detection_runs WHERE company_id=? ORDER BY id DESC LIMIT 1
  `).get(companyId);
  const baseline = db.prepare('SELECT * FROM baselines WHERE company_id=?').get(companyId);

  // Phase 3: approved / recovered come from the action workflow (kept apart)
  const actAgg = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status IN ('approved','in_progress','completed')
        THEN COALESCE(expected_base, 0) ELSE 0 END), 0) AS approved_v,
      SUM(CASE WHEN status IN ('approved','in_progress','completed') THEN 1 ELSE 0 END) AS approved_n,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN COALESCE(recovered_base, 0) ELSE 0 END), 0) AS recovered_v,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_n,
      SUM(CASE WHEN status = 'completed' AND recovered_base > 0 THEN 1 ELSE 0 END) AS recovered_n,
      SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS awaiting_n,
      SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS inprog_n
    FROM actions WHERE company_id=?${unitClause}
  `).get(companyId, ...unitParams);
  const lastDataChange = db.prepare(`
    SELECT MAX(updated_at) AS t FROM datasets WHERE company_id=?
  `).get(companyId);

  const configs = getRuleConfigs(companyId);
  const rulesActive = configs.filter(c => c.enabled).length;

  const statusMap = Object.fromEntries(byStatus.map(s => [s.status, s.n]));
  const severityMap = Object.fromEntries(bySeverity.map(s => [s.severity, { n: s.n, v: round2(s.v) }]));

  return {
    identified: round2(identified.v),
    identifiedCount: identified.n,
    missingRateCount: missingRate.n,
    criticalHigh,
    newThisWeek: newWeek.n,
    bySeverity: severityMap,
    byStatus: { new: statusMap.new || 0, dismissed: statusMap.dismissed || 0, resolved: statusMap.resolved || 0 },
    byRule: Object.fromEntries(byRule.map(r => [r.rule_code, { n: r.n, v: round2(r.v) }])),
    rulesTotal: configs.length,
    rulesActive,
    lastRun: lastRun ? {
      id: lastRun.id, finishedAt: lastRun.finished_at, durationMs: lastRun.duration_ms,
      newCount: lastRun.new_count, resolvedCount: lastRun.resolved_count,
      triggeredBy: lastRun.triggered_by,
    } : null,
    baseline: baseline ? {
      capturedAt: baseline.captured_at, identified: baseline.identified_base,
      findingsCount: baseline.findings_count,
      change: round2(identified.v - baseline.identified_base),
    } : null,
    dataChangedSinceRun: !!(lastRun && lastDataChange.t && lastDataChange.t > lastRun.finished_at),
    // Phase 3: from the approval workflow - never merged with identified
    approved: round2(actAgg.approved_v),
    approvedCount: actAgg.approved_n || 0,
    recovered: round2(actAgg.recovered_v),
    recoveredCount: actAgg.recovered_n || 0,
    completedCount: actAgg.completed_n || 0,
    awaitingApproval: actAgg.awaiting_n || 0,
    inProgressCount: actAgg.inprog_n || 0,
    trackingNote: 'Identified = rule-based amounts still open. Approved = value of actions an approver authorised. Recovered = cash actually recorded on completed actions. The three are never added together.',
  };
}

module.exports = {
  CATALOG, SEVERITY_RANK, ensureRuleRows, getRuleConfigs,
  runDetection, getFindingsSummary, loadCompanyData, money,
};
