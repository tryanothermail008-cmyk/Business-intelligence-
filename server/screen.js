'use strict';
/**
 * Company screening from uploaded financial metrics (the three real-company
 * tests: CWG Plc, SCOA Nigeria, Transcorp / Transcorp Power).
 *
 * RULES ARE CODE, NOT AI. Every figure comes from rows in financial_metrics
 * (uploaded filings data). Where two sources disagree the engine flags the
 * disagreement - it never silently picks a "true" number. Primary-value
 * preference is documented and deterministic: audited rows first, then
 * source name A-Z.
 *
 * Identified value is NEVER presented as recovered: screening findings are
 * status 'new' (identified). Recovery lives in the Decision Ledger.
 */
const { getDb, nowIso, tx } = require('./db');
const { fxMap, round2 } = require('./metrics');
const { audit } = require('./audit');

/* ============================================================
   Rule catalogue (shown on the Screening page)
   ============================================================ */
const SCREEN_CATALOG = [
  {
    code: 'REVENUE_CASH_DIVERGENCE',
    name: 'Revenue up but operating cash down',
    description: 'Reported revenue grew year on year while cash generated from operations fell (or turned negative) - profit is not converting to cash.',
    checks: 'Annual periods: revenue(y) > revenue(y-1) AND operating_cash_flow(y) < operating_cash_flow(y-1).',
    valueMethod: 'The year-on-year swing in operating cash flow (how much cash generation moved).',
    severityBasis: 'High when operating cash flow is negative; medium otherwise.',
  },
  {
    code: 'UNBILLED_CONTRACT_ASSETS',
    name: 'Large unbilled revenue (contract assets)',
    description: 'Revenue recognised but not yet billed is large relative to revenue, or grew sharply - a billing-lag risk.',
    checks: 'Contract assets >= 10% of annual revenue, OR contract assets grew >= 100% year on year.',
    valueMethod: 'The contract-asset balance (revenue booked but not billed).',
    severityBasis: 'High when >= 10% of revenue, otherwise medium.',
  },
  {
    code: 'THIN_CREDIT_PROVISION',
    name: 'Credit-loss provisions thin vs receivables',
    description: 'Provisions for doubtful debts / expected credit losses cover less than 10% of the receivable book.',
    checks: 'provisions / receivables < 10% on the same period (receivables = trade+other, else trade, else contract assets).',
    valueMethod: 'Receivables minus provisions (the uncovered portion).',
    severityBasis: 'High when coverage < 5%, otherwise medium.',
  },
  {
    code: 'RECEIVABLES_SPIKE',
    name: 'Receivables growing much faster than sales',
    description: 'The receivable book grew far faster than revenue year on year - collection risk.',
    checks: 'Annual receivables growth >= 50%.',
    valueMethod: 'The year-on-year increase in receivables.',
    severityBasis: '>=500% critical, >=100% high, >=50% medium.',
  },
  {
    code: 'LEVERAGE_SPIKE',
    name: 'Liabilities far exceed equity',
    description: 'Total liabilities are more than 5x shareholder equity.',
    checks: 'total_liabilities / total_equity > 5 on the same annual period.',
    valueMethod: 'Total liabilities (the amount financed by creditors).',
    severityBasis: 'High when > 10x equity, otherwise medium.',
  },
  {
    code: 'FINANCE_COST_ANOMALY',
    name: 'Large debt with no finance costs reported',
    description: 'Substantial borrowings but zero finance costs in the period - possibly capitalised interest or a missing disclosure; query it.',
    checks: 'borrowings >= 1bn AND finance_costs = 0 for the same period.',
    valueMethod: 'The borrowings balance carrying no reported finance cost.',
    severityBasis: 'Medium - a data-completeness query, not a money loss by itself.',
  },
  {
    code: 'COUNTERPARTY_CONCENTRATION',
    name: 'Receivables concentrated on one counterparty',
    description: 'Half or more of the receivable book sits with a single counterparty (named in the source note).',
    checks: 'receivables_from_top_counterparty / total_receivables_and_related >= 50% on the same period.',
    valueMethod: 'The amount owed by the top counterparty.',
    severityBasis: 'Critical at >= 75%, high at >= 50%.',
  },
  {
    code: 'OPERATING_CASH_FLOW_NEGATIVE',
    name: 'Operating cash flow negative',
    description: 'The latest reported period consumed cash in operations.',
    checks: 'Latest period with an operating_cash_flow metric: value < 0.',
    valueMethod: 'The operating cash outflow for the period.',
    severityBasis: 'High - operations are funding themselves from financing or balance-sheet cash.',
  },
  {
    code: 'SOURCE_AUDIT_CONFLICT',
    name: 'Sources disagree on audited status',
    description: 'The same figure is reported as audited by one source and unaudited by another. Confirm against the exchange filing itself.',
    checks: 'Same entity + period + metric has at least one row with audited=yes and one with audited=no.',
    valueMethod: 'No direct money value - compliance finding (value shown as —).',
    severityBasis: 'Medium.',
  },
  {
    code: 'SOURCE_VALUE_CONFLICT',
    name: 'Sources disagree on the same figure',
    description: 'Two sources report materially different values for the same entity, period and metric. The system shows both; confirm against the exchange filing.',
    checks: 'Same entity + period + metric: any non-primary value differs from the primary by > 1%.',
    valueMethod: 'The absolute gap between the primary and the most distant source.',
    severityBasis: 'High when the gap > 20%, otherwise medium.',
  },
  {
    code: 'RECEIVABLES_MIX_UNCLEAR',
    name: 'Trade / non-trade receivable split unknown',
    description: '"Trade and other receivables" is reported without a trade-only breakdown - request the split instead of assuming it is all trade.',
    checks: 'trade_and_other_receivables exists for a period with no trade_receivables row for the same period.',
    valueMethod: 'No direct money value - data request (value shown as —).',
    severityBasis: 'Medium.',
  },
];
const SCREEN_CODES = new Set(SCREEN_CATALOG.map(c => c.code));

/* ============================================================
   Metric canonicalisation + period ordering
   ============================================================ */
const METRIC_ALIASES = {
  total_revenue: 'revenue', revenue_from_contracts: 'revenue',
  revenue_from_contracts_with_customers: 'revenue', turnover: 'revenue',
  net_cash_generated_from_operating_activities: 'operating_cash_flow',
  net_operating_cash_flow: 'operating_cash_flow', cash_from_operations: 'operating_cash_flow',
  total_borrowings: 'borrowings', interest_bearing_borrowings: 'borrowings',
  loans_and_borrowings: 'borrowings', short_term_borrowings: 'borrowings',
  finance_cost: 'finance_costs', interest_expense: 'finance_costs',
  total_interest_expense: 'finance_costs',
  shareholders_equity: 'total_equity', equity_attributable_to_shareholders: 'total_equity',
  equity: 'total_equity',
  cash: 'cash_and_equivalents', cash_and_cash_equivalents: 'cash_and_cash_equivalents',
  provisions_for_doubtful_debts: 'provisions_doubtful_debts',
  total_provisions_for_doubtful_debts: 'provisions_doubtful_debts',
  allowance_for_credit_losses: 'provisions_doubtful_debts',
  expected_credit_loss_on_contract_assets: 'contract_asset_credit_loss_provision',
  ecl_contract_assets: 'contract_asset_credit_loss_provision',
  expected_credit_loss_on_trade_receivables: 'trade_receivable_credit_loss_provision',
  ecl_trade_receivables: 'trade_receivable_credit_loss_provision',
  net_trade_receivables: 'trade_receivables',
  receivables_and_related_balances: 'total_receivables_and_related',
  total_receivables_and_related_balances: 'total_receivables_and_related',
  unrecognised_interest_income: 'unrecognised_interest_income',
  unrecognized_interest_income: 'unrecognised_interest_income',
  accrued_but_unbooked_interest: 'unrecognised_interest_income',
  profit_after_tax: 'profit_after_tax', pat: 'profit_after_tax',
  profit_before_tax: 'profit_before_tax', pbt: 'profit_before_tax',
  cash_flow_from_operations: 'operating_cash_flow',
  trade_receivables_net_of_provisions: 'trade_receivables',
};

function canonMetric(name) {
  const k = String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return METRIC_ALIASES[k] || k;
}

/** FY2025 -> {sort: 2025.99, type:'FY', year:2025}; HY2026 -> 2026.49; 9M2025 -> 2025.74 */
function parsePeriod(p) {
  const s = String(p || '').trim().toUpperCase();
  const m = s.match(/^(FY|HY|H[12]|Q[1-4]|9M|6M)?\s*(\d{4})$/);
  if (!m) {
    const y = s.match(/(\d{4})/);
    return y ? { sort: Number(y[1]) + 0.99, type: 'FY', year: Number(y[1]) } : null;
  }
  const type = m[1] || 'FY';
  const year = Number(m[2]);
  const weight = { FY: 0.99, HY: 0.74, H1: 0.49, H2: 0.74, Q1: 0.24, Q2: 0.49, Q3: 0.74, Q4: 0.9, '9M': 0.74, '6M': 0.49 }[type] ?? 0.99;
  return { sort: year + weight, type: type === 'H1' || type === 'H2' || type === 'HY' ? 'HY' : type, year };
}

/* round2 that keeps null as null (round2(null) is 0 - wrong for "no data") */
const r2 = v => (v == null ? null : round2(v));

/* ============================================================
   Data loading + primary-value selection
   ============================================================ */
function loadMetrics(companyId) {
  const db = getDb();
  return db.prepare(`
    SELECT m.*, d.name AS dataset_name, d.is_sample AS dataset_is_sample
    FROM financial_metrics m
    JOIN datasets d ON d.id = m.dataset_id
    WHERE m.company_id = ?
    ORDER BY m.id ASC
  `).all(companyId).map(r => ({
    ...r,
    canon: canonMetric(r.metric),
    periodInfo: parsePeriod(r.period),
  }));
}

/**
 * Primary value for entity|period|metric: audited rows first, then source A-Z.
 * Returns { row, others } where others are the non-primary rows.
 */
function pickPrimary(rows) {
  if (!rows.length) return { row: null, others: [] };
  const sorted = [...rows].sort((a, b) => {
    const aa = a.audited === 'yes' ? 0 : 1;
    const bb = b.audited === 'yes' ? 0 : 1;
    if (aa !== bb) return aa - bb;
    return String(a.source).localeCompare(String(b.source));
  });
  return { row: sorted[0], others: sorted.slice(1) };
}

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

/* ============================================================
   Per-entity analysis
   ============================================================ */
function analyseEntity(entity, rows) {
  const byMetricPeriod = groupBy(rows, r => `${r.canon}|${r.period}`);
  const byMetric = groupBy(rows, r => r.canon);

  const primary = (metric, period) => {
    const rs = byMetricPeriod.get(`${metric}|${period}`) || [];
    return pickPrimary(rs).row;
  };
  const latestPeriodOf = (metric, preferType) => {
    const rs = byMetric.get(metric) || [];
    const periods = [...new Set(rs.map(r => r.period))];
    const withInfo = periods.map(p => ({ p, info: parsePeriod(p) })).filter(x => x.info);
    if (!withInfo.length) return null;
    if (preferType) {
      const same = withInfo.filter(x => x.info.type === preferType);
      if (same.length) return same.sort((a, b) => b.info.sort - a.info.sort)[0].p;
    }
    return withInfo.sort((a, b) => b.info.sort - a.info.sort)[0].p;
  };
  const val = (metric, period) => {
    const r = primary(metric, period);
    return r ? r.value : null;
  };

  // Annual (FY) current/prior periods for ratios
  const fyPeriods = [...new Set(rows.filter(r => r.periodInfo && r.periodInfo.type === 'FY')
    .map(r => r.periodInfo.sort))];
  const latestFY = fyPeriods.length ? Math.max(...fyPeriods) : null;
  const curFY = latestFY != null
    ? rows.find(r => r.periodInfo && r.periodInfo.sort === latestFY).period : null;
  const curFYInfo = curFY ? parsePeriod(curFY) : null;
  const priorFY = curFYInfo
    ? (rows.find(r => r.periodInfo && r.periodInfo.type === 'FY'
        && r.periodInfo.year === curFYInfo.year - 1) || {}).period || null
    : null;

  const receivableMetric = (period) => {
    if (val('trade_and_other_receivables', period) != null) return 'trade_and_other_receivables';
    if (val('trade_receivables', period) != null) return 'trade_receivables';
    if (val('contract_assets', period) != null) return 'contract_assets';
    return null;
  };

  const revenue = curFY ? val('revenue', curFY) : null;
  const revenuePrior = priorFY ? val('revenue', priorFY) : null;
  const recvM = curFY ? receivableMetric(curFY) : null;
  const receivables = recvM ? val(recvM, curFY) : null;
  const receivablesPrior = priorFY ? val(recvM || 'trade_and_other_receivables', priorFY)
    ?? val('trade_receivables', priorFY) : null;
  const contractAssets = curFY ? val('contract_assets', curFY) : null;
  const contractAssetsPrior = priorFY ? val('contract_assets', priorFY) : null;
  const liabilities = curFY ? val('total_liabilities', curFY) : null;
  const equity = curFY ? val('total_equity', curFY) : null;
  const provisions = curFY
    ? (val('provisions_doubtful_debts', curFY) != null
      ? val('provisions_doubtful_debts', curFY)
      : ((val('trade_receivable_credit_loss_provision', curFY) || 0)
        + (val('contract_asset_credit_loss_provision', curFY) || 0)) || null)
    : null;
  const borrowings = curFY ? val('borrowings', curFY) : null;
  const financeCosts = curFY ? val('finance_costs', curFY) : null;

  const ocfPeriod = latestPeriodOf('operating_cash_flow');
  const ocf = ocfPeriod ? val('operating_cash_flow', ocfPeriod) : null;
  const ocfPrior = ocfPeriod && curFYInfo && parsePeriod(ocfPeriod).type === 'FY' && priorFY
    ? val('operating_cash_flow', priorFY) : null;

  const cash = curFY ? val('cash_and_equivalents', curFY) : null;
  const cashPrior = priorFY ? val('cash_and_equivalents', priorFY) : null;

  const dsoDays = (revenue && receivables != null && revenue > 0)
    ? (receivables / revenue) * 365 : null;
  const receivablesYoyPct = (receivables != null && receivablesPrior)
    ? ((receivables / receivablesPrior) - 1) * 100 : null;
  const revenueYoyPct = (revenue != null && revenuePrior)
    ? ((revenue / revenuePrior) - 1) * 100 : null;
  const leverage = (liabilities != null && equity) ? liabilities / equity : null;
  const coveragePct = (provisions != null && receivables) ? (provisions / receivables) * 100 : null;
  const moneyAtRisk = (receivables != null || contractAssets != null)
    ? (receivables || 0) + (contractAssets || 0) : null;
  const growthTiedUpPct = (revenue != null && revenuePrior && receivables != null && receivablesPrior
      && contractAssets != null && contractAssetsPrior && (revenue - revenuePrior) > 0)
    ? (((receivables - receivablesPrior) + (contractAssets - contractAssetsPrior))
      / (revenue - revenuePrior)) * 100
    : null;
  const monthsRevenueInArrears = (moneyAtRisk != null && revenue)
    ? moneyAtRisk / (revenue / 12) : null;

  // ---- collection risk score (transparent, documented formula) ----
  const weights = {
    receivablesGrowth: 0.30, dso: 0.30, leverage: 0.20, cashDecline: 0.10, revenueDecline: 0.10,
  };
  const components = {};
  if (receivablesYoyPct != null) components.receivablesGrowth = Math.min(100, Math.max(0, receivablesYoyPct));
  if (dsoDays != null) components.dso = Math.min(100, (dsoDays / 600) * 100);
  if (leverage != null) components.leverage = Math.min(100, (leverage / 15) * 100);
  let cashYoyPct = null;
  if (cash != null && cashPrior) cashYoyPct = ((cash / cashPrior) - 1) * 100;
  if (cashYoyPct != null) components.cashDecline = Math.min(100, Math.max(0, -cashYoyPct));
  if (revenueYoyPct != null) components.revenueDecline = Math.min(100, Math.max(0, -revenueYoyPct));
  let score = null;
  const wSum = Object.keys(components).reduce((s, k) => s + weights[k], 0);
  // At least two components are needed for a meaningful rank; otherwise the
  // entity shows "—" (honest: not enough data to score).
  if (wSum > 0 && Object.keys(components).length >= 2) {
    score = Object.keys(components).reduce((s, k) => s + components[k] * weights[k], 0) / wSum;
  }

  return {
    entity,
    curFY, priorFY,
    latestPeriod: [...new Set(rows.map(r => r.period))].map(p => ({ p, i: parsePeriod(p) }))
      .filter(x => x.i).sort((a, b) => b.i.sort - a.i.sort)[0]?.p || null,
    metrics: {
      revenue, revenuePrior, receivables, receivablesPrior, receivableMetric: recvM,
      contractAssets, contractAssetsPrior, liabilities, equity, provisions,
      borrowings, financeCosts, ocf, ocfPeriod, ocfPrior, cash, cashPrior,
    },
    derived: {
      dsoDays: r2(dsoDays),
      receivablesYoyPct: r2(receivablesYoyPct),
      revenueYoyPct: r2(revenueYoyPct),
      leverage: r2(leverage),
      provisionCoveragePct: r2(coveragePct),
      moneyAtRisk: r2(moneyAtRisk),
      growthTiedUpPct: r2(growthTiedUpPct),
      monthsRevenueInArrears: r2(monthsRevenueInArrears),
      cashYoyPct: r2(cashYoyPct),
      riskScore: r2(score),
      scoreComponents: Object.fromEntries(Object.entries(components).map(([k, v]) => [k, round2(v)])),
      scoreWeights: weights,
      scoreNote: 'Score = weighted average of available components (0-100 each): receivables growth x0.30, DSO days/600 x0.30, leverage/15 x0.20, cash decline x0.10, revenue decline x0.10. Components with missing data are excluded and weights renormalised.',
    },
    _val: val, _primary: primary, _byMetricPeriod: byMetricPeriod, _latestPeriodOf: latestPeriodOf,
    _receivableMetric: receivableMetric,
  };
}

/* ============================================================
   Rules -> finding matches
   ============================================================ */
function evidenceFor(rows) {
  return rows.filter(Boolean).map(r => ({
    kind: 'financial_metrics',
    id: r.id,
    label: `${r.entity} · ${r.period} · ${r.canon} = ${r.value} (${r.source}${r.audited === 'yes' ? ', audited' : r.audited === 'no' ? ', unaudited' : ''})`,
  }));
}

function screenRules(entity, A, allRows) {
  const out = [];
  const { metrics: m, derived: d } = A;
  const val = A._val;
  const latestPeriodOf = A._latestPeriodOf;
  const rowsFor = (...keys) => {
    const rs = [];
    for (const k of keys) {
      const [metric, period] = k.split('|');
      rs.push(...(A._byMetricPeriod.get(`${metric}|${period}`) || []));
    }
    return rs;
  };
  const push = (code, opts) => out.push({
    rule_code: code,
    subject_type: 'screening',
    subject_key: opts.subjectKey || `${entity}|${code}`,
    subject_label: entity,
    unit: null, region: null,
    currency: 'NGN',
    ...opts,
  });

  // 1. Revenue up, cash from operations down / negative (CWG test)
  if (m.revenue != null && m.revenuePrior != null && m.revenue > m.revenuePrior
      && m.ocf != null && m.ocfPrior != null && m.ocf < m.ocfPrior) {
    const swing = m.ocfPrior - m.ocf;
    push('REVENUE_CASH_DIVERGENCE', {
      title: `${entity}: revenue up ${round2(((m.revenue / m.revenuePrior) - 1) * 100)}% but operating cash flow fell by ${swing}`,
      severity: m.ocf < 0 ? 'high' : 'medium',
      value: round2(swing), value_base: round2(swing),
      explanation: `Revenue grew from ${m.revenuePrior} to ${m.revenue} while operating cash flow moved from ${m.ocfPrior} to ${m.ocf} - a swing of ${round2(swing)}. Profit and cash are moving in opposite directions.`,
      evidence: evidenceFor(rowsFor(`revenue|${A.curFY}`, `revenue|${A.priorFY}`,
        `operating_cash_flow|${m.ocfPeriod}`, `operating_cash_flow|${A.priorFY}`)),
    });
  }

  // 2. Unbilled contract assets / billing lag (CWG test)
  if (m.contractAssets != null) {
    const pctOfRevenue = m.revenue ? (m.contractAssets / m.revenue) * 100 : null;
    const growth = m.contractAssetsPrior ? ((m.contractAssets / m.contractAssetsPrior) - 1) * 100 : null;
    if ((pctOfRevenue != null && pctOfRevenue >= 10) || (growth != null && growth >= 100)) {
      push('UNBILLED_CONTRACT_ASSETS', {
        title: `${entity}: ${m.contractAssets} of revenue recognised but not yet billed`,
        severity: pctOfRevenue != null && pctOfRevenue >= 10 ? 'high' : 'medium',
        value: round2(m.contractAssets), value_base: round2(m.contractAssets),
        explanation: `Contract assets stand at ${m.contractAssets}${pctOfRevenue != null ? ` (${round2(pctOfRevenue)}% of annual revenue)` : ''}${growth != null ? `, up ${round2(growth)}% from ${m.contractAssetsPrior}` : ''}. This is billing lag: earned, not billed, not collected.`,
        evidence: evidenceFor(rowsFor(`contract_assets|${A.curFY}`, `contract_assets|${A.priorFY}`, `revenue|${A.curFY}`)),
      });
    }
  }

  // 3. Thin credit provisions (CWG + Transcorp Power tests)
  if (m.provisions != null && m.receivables) {
    const cov = (m.provisions / m.receivables) * 100;
    if (cov < 10) {
      push('THIN_CREDIT_PROVISION', {
        title: `${entity}: credit-loss provisions cover only ${round2(cov)}% of receivables`,
        severity: cov < 5 ? 'high' : 'medium',
        value: round2(m.receivables - m.provisions), value_base: round2(m.receivables - m.provisions),
        explanation: `Provisions of ${m.provisions} against ${A.metrics.receivableMetric} of ${m.receivables} leave ${round2(m.receivables - m.provisions)} uncovered (coverage ${round2(cov)}%, thin-provision threshold 10%).`,
        evidence: evidenceFor(rowsFor(`${A.metrics.receivableMetric}|${A.curFY}`,
          `${m.provisions === val('provisions_doubtful_debts', A.curFY) ? 'provisions_doubtful_debts' : 'trade_receivable_credit_loss_provision'}|${A.curFY}`,
          `contract_asset_credit_loss_provision|${A.curFY}`)),
      });
    }
  }

  // 4. Receivables spike (SCOA + Transcorp Power tests)
  if (d.receivablesYoyPct != null && d.receivablesYoyPct >= 50 && m.receivablesPrior != null) {
    const delta = m.receivables - m.receivablesPrior;
    push('RECEIVABLES_SPIKE', {
      title: `${entity}: receivables up ${round2(d.receivablesYoyPct)}% (${m.receivablesPrior} -> ${m.receivables})`,
      severity: d.receivablesYoyPct >= 500 ? 'critical' : d.receivablesYoyPct >= 100 ? 'high' : 'medium',
      value: round2(delta), value_base: round2(delta),
      explanation: `${A.metrics.receivableMetric} grew from ${m.receivablesPrior} to ${m.receivables} in one year (+${round2(d.receivablesYoyPct)}%) while revenue ${d.revenueYoyPct != null ? (d.revenueYoyPct >= 0 ? `grew ${round2(d.revenueYoyPct)}%` : `fell ${round2(-d.revenueYoyPct)}%`) : 'trend unknown'}. Collection risk on ${round2(delta)} of new receivables.`,
      evidence: evidenceFor(rowsFor(`${A.metrics.receivableMetric}|${A.curFY}`,
        `${A.metrics.receivableMetric}|${A.priorFY}`, `revenue|${A.curFY}`, `revenue|${A.priorFY}`)),
    });
  }

  // 5. Leverage (SCOA test)
  if (d.leverage != null && d.leverage > 5) {
    push('LEVERAGE_SPIKE', {
      title: `${entity}: liabilities are ${round2(d.leverage)}x shareholder equity`,
      severity: d.leverage > 10 ? 'high' : 'medium',
      value: round2(m.liabilities), value_base: round2(m.liabilities),
      explanation: `Total liabilities ${m.liabilities} against equity ${m.equity} = ${round2(d.leverage)}x (screen threshold: 5x).`,
      evidence: evidenceFor(rowsFor(`total_liabilities|${A.curFY}`, `total_equity|${A.curFY}`)),
    });
  }

  // 6. Finance-cost anomaly (SCOA test)
  if (m.borrowings != null && m.borrowings >= 1e9 && m.financeCosts === 0) {
    push('FINANCE_COST_ANOMALY', {
      title: `${entity}: ${m.borrowings} of borrowings with zero finance costs reported`,
      severity: 'medium',
      value: round2(m.borrowings), value_base: round2(m.borrowings),
      explanation: `Borrowings of ${m.borrowings} carry a reported finance cost of 0 for ${A.curFY}. Query: capitalised interest, concessional terms, or a missing disclosure?`,
      evidence: evidenceFor(rowsFor(`borrowings|${A.curFY}`, `finance_costs|${A.curFY}`)),
    });
  }

  // 7. Counterparty concentration (Transcorp Power test)
  {
    const p = latestPeriodOf('receivables_from_top_counterparty');
    if (p) {
      const top = val('receivables_from_top_counterparty', p);
      const total = val('total_receivables_and_related', p);
      if (top != null && total) {
        const share = (top / total) * 100;
        if (share >= 50) {
          const topRow = A._primary('receivables_from_top_counterparty', p).row;
          const note = topRow && topRow.note ? ` Source note: ${topRow.note}` : '';
          push('COUNTERPARTY_CONCENTRATION', {
            subjectKey: `${entity}|COUNTERPARTY_CONCENTRATION|${p}`,
            title: `${entity}: ${share >= 75 ? round2(share) + '% of receivables' : round2(share) + '% of receivables'} with one counterparty`,
            severity: share >= 75 ? 'critical' : 'high',
            value: round2(top), value_base: round2(top),
            explanation: `${top} of ${total} (${round2(share)}%) sits with a single counterparty in ${p}.${note}`,
            evidence: evidenceFor(rowsFor(`receivables_from_top_counterparty|${p}`, `total_receivables_and_related|${p}`)),
          });
        }
      }
    }
  }

  // 8. Negative operating cash flow (Transcorp Power H1-2026 + SCOA + CWG)
  if (m.ocf != null && m.ocf < 0) {
    push('OPERATING_CASH_FLOW_NEGATIVE', {
      subjectKey: `${entity}|OPERATING_CASH_FLOW_NEGATIVE|${m.ocfPeriod}`,
      title: `${entity}: operating cash flow negative in ${m.ocfPeriod} (${m.ocf})`,
      severity: 'high',
      value: round2(Math.abs(m.ocf)), value_base: round2(Math.abs(m.ocf)),
      explanation: `Operations consumed ${Math.abs(m.ocf)} of cash in ${m.ocfPeriod}${m.revenue != null && m.revenuePrior != null && m.revenue <= m.revenuePrior ? ' while revenue declined' : ''}. Delayed collections are a likely driver when receivables are rising.`,
      evidence: evidenceFor(rowsFor(`operating_cash_flow|${m.ocfPeriod}`)),
    });
  }

  // 9. Audit-status conflict (SCOA test)
  {
    const groups = groupBy(allRows.filter(r => r.entity === entity),
      r => `${r.period}|${r.canon}`);
    for (const [key, rs] of groups) {
      const hasYes = rs.some(r => r.audited === 'yes');
      const hasNo = rs.some(r => r.audited === 'no');
      if (hasYes && hasNo) {
        const [period, metric] = key.split('|');
        push('SOURCE_AUDIT_CONFLICT', {
          subjectKey: `${entity}|SOURCE_AUDIT_CONFLICT|${period}|${metric}`,
          title: `${entity}: sources disagree on whether ${metric} (${period}) is audited`,
          severity: 'medium',
          value: 0, value_base: null,
          explanation: `One source reports this figure as audited, another as unaudited. Confirm against the exchange filing itself before relying on it.`,
          evidence: evidenceFor(rs),
        });
      }
    }
  }

  // 10. Value conflict between sources (SCOA + Transcorp Power tests)
  {
    const groups = groupBy(allRows.filter(r => r.entity === entity),
      r => `${r.period}|${r.canon}`);
    for (const [key, rs] of groups) {
      if (rs.length < 2) continue;
      const { row: primary, others } = pickPrimary(rs);
      let worst = null;
      for (const o of others) {
        const denom = Math.max(Math.abs(primary.value), Math.abs(o.value), 1);
        const diffPct = (Math.abs(primary.value - o.value) / denom) * 100;
        if (diffPct > 1 && (!worst || diffPct > worst.diffPct)) worst = { row: o, diffPct };
      }
      if (worst) {
        const [period, metric] = key.split('|');
        const gap = Math.abs(primary.value - worst.row.value);
        push('SOURCE_VALUE_CONFLICT', {
          subjectKey: `${entity}|SOURCE_VALUE_CONFLICT|${period}|${metric}`,
          title: `${entity}: sources disagree on ${metric} (${period}) by ${round2(worst.diffPct)}%`,
          severity: worst.diffPct > 20 ? 'high' : 'medium',
          value: round2(gap), value_base: round2(gap),
          explanation: `Primary (audited preferred): ${primary.value} from ${primary.source}. Other source: ${worst.row.value} from ${worst.row.source}. Gap ${round2(gap)} (${round2(worst.diffPct)}%). Confirm against the exchange filing.`,
          evidence: evidenceFor([primary, worst.row]),
        });
      }
    }
  }

  // 11. Receivables mix unclear (SCOA test)
  if (A.curFY && val('trade_and_other_receivables', A.curFY) != null
      && val('trade_receivables', A.curFY) == null) {
    const recv = val('trade_and_other_receivables', A.curFY);
    push('RECEIVABLES_MIX_UNCLEAR', {
      subjectKey: `${entity}|RECEIVABLES_MIX_UNCLEAR|${A.curFY}`,
      title: `${entity}: ${recv} of "trade and other" receivables with no trade-only split`,
      severity: 'medium',
      value: 0, value_base: null,
      explanation: 'The balance may include non-trade items. Request a breakdown instead of assuming it is all trade receivable.',
      evidence: evidenceFor(rowsFor(`trade_and_other_receivables|${A.curFY}`)),
    });
  }

  return out;
}

/* ============================================================
   Scenarios (what-if on receivable exposure)
   ============================================================ */
function buildScenarios(A, opts = {}) {
  const slipMonths = Math.max(0, Math.min(60, Number(opts.slipMonths ?? 12) || 12));
  const lossPct = Math.max(0, Math.min(100, Number(opts.lossPct ?? 10) || 10));
  const m = A.metrics;
  const exposure = A.derived.moneyAtRisk;
  if (exposure == null) {
    return {
      slipMonths, lossPct, exposure: null,
      note: 'No receivable exposure found for this entity - upload receivable/contract-asset metrics first.',
    };
  }
  const impliedRate = (m.borrowings && m.financeCosts > 0) ? m.financeCosts / m.borrowings : null;
  const carryCost = impliedRate != null ? exposure * impliedRate * (slipMonths / 12) : null;
  const expectedLoss = exposure * (lossPct / 100);
  const provisions = m.provisions;
  const uncovered = provisions != null ? Math.max(0, expectedLoss - provisions) : expectedLoss;

  // Signed-off balances vs unrecognised interest, and settlement cash
  const latestSettle = A._latestPeriodOf('settlement_cash_received');
  const cashReceived = latestSettle ? A._val('settlement_cash_received', latestSettle) : null;
  const signedPeriod = A._latestPeriodOf('settlement_reconciled_signed');
  const signed = signedPeriod ? A._val('settlement_reconciled_signed', signedPeriod) : null;
  const intPeriod = A._latestPeriodOf('unrecognised_interest_income');
  const unrecognisedInterest = intPeriod ? A._val('unrecognised_interest_income', intPeriod) : null;

  return {
    slipMonths, lossPct,
    exposure: round2(exposure),
    exposureNote: 'Exposure = receivables + contract assets from the latest annual figures.',
    slip: {
      stillOutstanding: round2(exposure),
      monthsRevenueInArrears: A.derived.monthsRevenueInArrears,
      impliedRate: impliedRate != null ? round2(impliedRate * 100) : null,
      carryCost: carryCost != null ? round2(carryCost) : null,
      formula: carryCost != null
        ? `Carry cost = exposure x implied rate (finance_costs / borrowings = ${round2(impliedRate * 100)}%) x ${slipMonths}/12 months.`
        : 'Carry cost = — (borrowings or finance costs not in the uploaded data).',
    },
    loss: {
      expectedLoss: round2(expectedLoss),
      provisions: provisions != null ? round2(provisions) : null,
      uncovered: round2(uncovered),
      formula: `Expected loss = exposure x ${lossPct}%. Uncovered = max(0, expected loss - provisions).`,
    },
    settlement: {
      reconciledAndSigned: signed === 1,
      cashReceived: cashReceived != null ? round2(cashReceived) : null,
      status: cashReceived == null
        ? 'No settlement rows uploaded — cannot say whether cash arrived.'
        : cashReceived > 0
          ? `Settlement cash received: ${round2(cashReceived)} recorded in uploaded figures.`
          : 'Agreed/signed per source note, but no settlement cash recorded in uploaded figures yet.',
      unrecognisedInterest: unrecognisedInterest != null ? round2(unrecognisedInterest) : null,
      unrecognisedInterestPeriod: intPeriod,
      unrecognisedInterestNote: 'Disclosed but NOT recognised as income - kept separate from exposure and never added to recovered amounts.',
    },
  };
}

/* ============================================================
   Upsert findings (own resolve pass for screening codes)
   ============================================================ */
function runScreening(companyId, user) {
  const db = getDb();
  const started = Date.now();
  const allRows = loadMetrics(companyId);
  const byEntity = groupBy(allRows, r => r.entity);
  const rates = fxMap();

  let matches = [];
  const analyses = [];
  for (const [entity, rows] of byEntity) {
    const A = analyseEntity(entity, rows);
    analyses.push(A);
    matches = matches.concat(screenRules(entity, A, allRows));
  }

  const stats = { new: 0, updated: 0, resolved: 0 };
  tx(() => {
    const ts = nowIso();
    const existing = db.prepare(`SELECT * FROM findings WHERE company_id = ? AND rule_code IN (${
      [...SCREEN_CODES].map(() => '?').join(',')
    })`).all(companyId, ...SCREEN_CODES);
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
        subject_label=excluded.subject_label,
        last_detected_at=excluded.last_detected_at,
        status = CASE WHEN findings.status = 'resolved' THEN 'new' ELSE findings.status END,
        resolved_at = CASE WHEN findings.status = 'resolved' THEN NULL ELSE findings.resolved_at END
    `);

    for (const m of matches) {
      const key = `${m.rule_code}|${m.subject_key}`;
      seen.add(key);
      const prev = byKey.get(key);
      const valueBase = m.value_base == null ? null
        : round2(m.currency === 'NGN' ? m.value_base : (rates[m.currency] ? m.value_base * rates[m.currency] : m.value_base));
      upsert.run(
        companyId, m.rule_code, m.title, m.severity,
        round2(m.value || 0), m.currency || 'NGN', valueBase,
        prev ? prev.status : 'new',
        m.explanation, JSON.stringify(m.evidence || []),
        m.subject_type || 'screening', m.subject_key, m.subject_label || entity,
        null, null, prev ? prev.first_detected_at : ts, ts, null, ts
      );
      if (!prev || prev.status === 'resolved') stats.new++;
      else stats.updated++;
    }

    const resolve = db.prepare(`
      UPDATE findings SET status='resolved', resolved_at=?, run_id=NULL
      WHERE company_id=? AND status='new' AND id=?
    `);
    for (const f of existing) {
      const key = `${f.rule_code}|${f.subject_key}`;
      if (!seen.has(key)) { resolve.run(ts, companyId, f.id); stats.resolved++; }
    }

    audit({
      companyId, userId: user ? user.id : null, action: 'screening.run',
      entityType: 'screening', entityId: null, ip: null,
      detail: { entities: byEntity.size, findings: matches.length, ...stats, duration_ms: Date.now() - started },
    });
  });

  return { entities: byEntity.size, findings: matches.length, ...stats, duration_ms: Date.now() - started };
}

/* ============================================================
   API payloads
   ============================================================ */
function screeningFormula() {
  return {
    weights: { receivablesGrowth: 0.30, dso: 0.30, leverage: 0.20, cashDecline: 0.10, revenueDecline: 0.10 },
    components: 'receivablesGrowth = min(100, YoY growth %); dso = min(100, DSO days / 600 x 100); leverage = min(100, liabilities/equity / 15 x 100); cashDecline = min(100, -cash YoY %); revenueDecline = min(100, -revenue YoY %).',
    combine: 'Score = weighted average over components that have data (weights renormalised). Ratios use annual (FY) periods; interim periods are used for latest-balance facts.',
    thresholds: { dsoScreenDays: 120, thinProvisionPct: 10, receivablesSpikePct: 50, leverageX: 5, concentrationPct: 50 },
    note: 'Scores rank collection risk from uploaded figures only. They screen for risk - they do not prove leakage or recovery.',
  };
}

function buildScreeningList(companyId) {
  const db = getDb();
  const allRows = loadMetrics(companyId);
  const byEntity = groupBy(allRows, r => r.entity);
  const findings = db.prepare(`
    SELECT rule_code, subject_label, COUNT(*) AS n
    FROM findings WHERE company_id = ? AND status = 'new' AND rule_code IN (${
      [...SCREEN_CODES].map(() => '?').join(',')
    }) GROUP BY rule_code, subject_label
  `).all(companyId, ...SCREEN_CODES);
  const perEntityFindings = {};
  for (const f of findings) {
    const e = f.subject_label || '';
    perEntityFindings[e] = (perEntityFindings[e] || 0) + f.n;
  }

  const entities = [];
  for (const [entity, rows] of byEntity) {
    const A = analyseEntity(entity, rows);
    entities.push({
      entity,
      periods: [...new Set(rows.map(r => r.period))],
      curFY: A.curFY,
      rowCount: rows.length,
      sources: [...new Set(rows.map(r => r.source))],
      derived: A.derived,
      openFindings: perEntityFindings[entity] || 0,
    });
  }
  entities.sort((a, b) => (b.derived.riskScore ?? -1) - (a.derived.riskScore ?? -1));
  entities.forEach((e, i) => { e.rank = e.derived.riskScore != null ? i + 1 : null; });

  return {
    entities,
    catalog: SCREEN_CATALOG,
    formula: screeningFormula(),
    note: 'Screening runs on uploaded financial-metric rows (public filing figures in the sample files). Identified amounts stay separate from recovered amounts in the Decision Ledger.',
  };
}

function buildScreeningEntity(companyId, entity, opts = {}) {
  const db = getDb();
  const allRows = loadMetrics(companyId);
  const rows = allRows.filter(r => r.entity === entity);
  if (!rows.length) return null;
  const A = analyseEntity(entity, rows);

  // primary metric table for the detail view
  const groups = groupBy(rows, r => `${r.period}|${r.canon}`);
  const metricTable = [];
  for (const [key, rs] of groups) {
    const [period, metric] = key.split('|');
    const { row: primary, others } = pickPrimary(rs);
    metricTable.push({
      period, metric,
      value: primary.value, currency: primary.currency,
      source: primary.source, audited: primary.audited,
      note: primary.note || null,
      conflicts: others.map(o => ({ value: o.value, source: o.source, audited: o.audited })),
      rowIds: rs.map(r => r.id),
    });
  }
  metricTable.sort((a, b) => {
    const pa = parsePeriod(a.period), pb = parsePeriod(b.period);
    return (pb ? pb.sort : 0) - (pa ? pa.sort : 0) || a.metric.localeCompare(b.metric);
  });

  const findings = db.prepare(`
    SELECT id, rule_code, title, severity, value, currency, value_base, status, explanation,
      subject_key, evidence_json, first_detected_at, last_detected_at
    FROM findings
    WHERE company_id = ? AND status IN ('new','dismissed') AND rule_code IN (${
      [...SCREEN_CODES].map(() => '?').join(',')
    }) AND (subject_label = ? OR subject_key LIKE ?)
    ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
      value_base DESC
  `).all(companyId, ...SCREEN_CODES, entity, `${entity}|%`)
    .map(f => {
      let evidence = [];
      try { evidence = JSON.parse(f.evidence_json || '[]'); } catch (e) { /* leave empty */ }
      delete f.evidence_json;
      return { ...f, evidence };
    });

  const sources = [...new Set(rows.map(r => JSON.stringify({
    source: r.source, audited: r.audited, dataset: r.dataset_name, isSample: !!r.dataset_is_sample,
  })))].map(s => JSON.parse(s));

  return {
    entity,
    curFY: A.curFY, priorFY: A.priorFY, latestPeriod: A.latestPeriod,
    derived: A.derived,
    metrics: A.metrics,
    metricTable,
    findings,
    scenarios: buildScenarios(A, opts),
    sources,
    identifiedVsRecovered: {
      identified: round2(findings.filter(f => f.status === 'new')
        .reduce((s, f) => s + (f.value_base || 0), 0)),
      recovered: 0,
      note: 'Screening findings count as IDENTIFIED only. Recovered amounts appear only when a recovery action completes and is written to the Decision Ledger.',
    },
    catalog: SCREEN_CATALOG,
    formula: screeningFormula(),
  };
}

module.exports = {
  SCREEN_CATALOG, SCREEN_CODES, runScreening,
  buildScreeningList, buildScreeningEntity, buildScenarios,
  canonMetric, parsePeriod, loadMetrics, analyseEntity,
};
