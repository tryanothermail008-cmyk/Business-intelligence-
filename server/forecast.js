'use strict';
/**
 * Phase 4: cash-flow forecast + what-if scenarios.
 *
 * Every number here is computed from stored payment rows - no invented figures.
 * Method (documented in the response so users can challenge it):
 *   1. Bucket imported payments into ISO weeks (base currency via FX rates).
 *   2. Require >= MIN_WEEKS of history, else available:false (UI shows "—").
 *   3. Least-squares trend over the window; anchor to the last-4-week mean;
 *      clamp each base point to [40%, 250%] of the anchor to avoid absurdity.
 *   4. What-if params adjust the base path: growthPct (flat multiplier) and
 *      recoveryPct (share of the current overdue balance recovered in week 1).
 *   5. Band = scenario x [0.7, 1.3] - a simple range, NOT a statistical CI.
 */
const { getDb, nowIso } = require('./db');
const { fxMap, toBase, round2, fmtMoney, parseFilters, aggregate } = require('./metrics');

const MIN_WEEKS = 6;
const WINDOW_WEEKS = 13;
const DEFAULT_WEEKS = 8;

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function isoWeekLabel(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function weekStart(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() - (day - 1));
  return t;
}

/** Build weekly history of collections (base currency) for the window. */
function weeklyHistory(companyId) {
  const db = getDb();
  const rates = fxMap();
  const thisWeek = weekStart(new Date());
  const firstWeek = new Date(thisWeek.getTime() - (WINDOW_WEEKS - 1) * 7 * 86400000);
  const from = firstWeek.toISOString().slice(0, 10);
  const rows = db.prepare(`
    SELECT paid_date, amount, currency FROM payments
    WHERE company_id = ? AND paid_date IS NOT NULL AND paid_date >= ?
  `).all(companyId, from);

  const buckets = new Map();
  for (let i = 0; i < WINDOW_WEEKS; i++) {
    const d = new Date(firstWeek.getTime() + i * 7 * 86400000);
    buckets.set(isoWeekLabel(d), { label: isoWeekLabel(d), start: d.toISOString().slice(0, 10), value: 0, n: 0 });
  }
  let converted = 0, skipped = 0;
  for (const r of rows) {
    const d = new Date(r.paid_date + 'T00:00:00Z');
    if (isNaN(d)) continue;
    const key = isoWeekLabel(weekStart(d));
    const b = buckets.get(key);
    if (!b) continue;
    const v = toBase(Number(r.amount) || 0, r.currency, rates);
    if (v === null) { skipped++; continue; }
    b.value += v;
    b.n++;
    converted++;
  }
  const history = [...buckets.values()].map(b => ({ ...b, value: round2(b.value) }));
  return { history, paymentsUsed: converted, missingRates: skipped, firstWeek: from };
}

function leastSquares(ys) {
  const n = ys.length;
  const xs = ys.map((_, i) => i);
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - meanX) * (ys[i] - meanY); den += (xs[i] - meanX) ** 2; }
  const slope = den === 0 ? 0 : num / den;
  return { slope, intercept: meanY - slope * meanX };
}

/**
 * @param {object} user  authenticated user (for scope-aware overdue lookup)
 * @param {object} opts  { weeks, growthPct, recoveryPct, scenarioName }
 */
function buildForecast(user, opts = {}) {
  const companyId = user.companyId;
  const weeks = clamp(Math.round(Number(opts.weeks) || DEFAULT_WEEKS), 1, 26);
  const growthPct = clamp(Number(opts.growthPct) || 0, -50, 100);
  const recoveryPct = clamp(Number(opts.recoveryPct) || 0, 0, 100);
  const scenarioName = String(opts.scenarioName || 'Base scenario').slice(0, 60);
  const base = process.env.BASE_CURRENCY || 'NGN';

  const { history, paymentsUsed, missingRates } = weeklyHistory(companyId);
  const nonEmpty = history.filter(h => h.n > 0);
  const computedAt = nowIso();

  if (nonEmpty.length < MIN_WEEKS) {
    return {
      available: false,
      reason: `Only ${nonEmpty.length} week(s) of payment history found; at least ${MIN_WEEKS} are required for an honest trend.`,
      sufficiency: { historyWeeks: nonEmpty.length, minWeeks: MIN_WEEKS, paymentsUsed },
      params: { weeks, growthPct, recoveryPct, scenarioName },
      assumptions: ['Not enough history - no forecast is shown rather than a guessed one.'],
      computedAt,
    };
  }

  // Trend over the full window (zero weeks included - they are real zeros).
  const ys = history.map(h => h.value);
  const { slope, intercept } = leastSquares(ys);
  const last4 = ys.slice(-4);
  const anchor = last4.reduce((a, b) => a + b, 0) / last4.length;
  const lo = anchor * 0.4, hi = Math.max(anchor * 2.5, 1);

  const growthMul = 1 + growthPct / 100;
  const overdueBase = (() => {
    try { return round2(aggregate(companyId, parseFilters({}, user)).overdueBase || 0); }
    catch (e) { return 0; }
  })();
  const recoveryAdd = round2((overdueBase * recoveryPct) / 100);

  const forecast = [];
  const n = history.length;
  for (let i = 0; i < weeks; i++) {
    const raw = intercept + slope * (n - 1 + i);
    let basePt = clamp(raw, lo, hi);
    if (anchor === 0 && raw <= 0) basePt = 0;
    basePt = round2(basePt); // pure trend - no what-if applied
    let scenario = round2(basePt * growthMul);
    if (i === 0 && recoveryAdd > 0) scenario = round2(scenario + recoveryAdd);
    const d = new Date(weekStart(new Date()).getTime() + (i + 1) * 7 * 86400000);
    forecast.push({
      label: isoWeekLabel(d),
      start: d.toISOString().slice(0, 10),
      base: basePt,
      scenario,
      low: round2(scenario * 0.7),
      high: round2(scenario * 1.3),
      includesRecovery: i === 0 && recoveryAdd > 0,
    });
  }

  const histRecent4 = round2(last4.reduce((a, b) => a + b, 0) / last4.length);
  const fcFirst4 = round2(forecast.slice(0, 4).reduce((s, p) => s + p.scenario, 0) / Math.min(4, forecast.length));
  const vsPct = histRecent4 > 0 ? round2(((fcFirst4 - histRecent4) / histRecent4) * 100) : null;

  const assumptions = [
    `Method: least-squares trend over ${WINDOW_WEEKS} weeks of imported payments, anchored to the mean of the last 4 weeks and clamped to 40%-250% of that anchor.`,
    `History window: ${history[0].label} to ${history[history.length - 1].label}; ${paymentsUsed} payment row(s) converted to ${base} at sample FX rates${missingRates ? ` (${missingRates} row(s) skipped for missing rates)` : ''}.`,
    `What-if: growth ${growthPct >= 0 ? '+' : ''}${growthPct}% applied flat to every projected week.`,
    recoveryPct > 0
      ? `What-if: ${recoveryPct}% of the current overdue balance (${fmtMoney(overdueBase, base)}) is assumed recovered and added to week 1 only.`
      : 'What-if: no overdue recovery assumed (set a recovery % to model one).',
    `Band shown is scenario x [0.7, 1.3] - a simple planning range, not a statistical confidence interval.`,
    'Figures are computed by code from stored rows; forecasts are estimates and should not be booked as receivables.',
  ];

  return {
    available: true,
    method: 'Weekly collections, least-squares trend + 4-week anchor',
    unit: 'week',
    currency: base,
    history,
    forecast,
    params: { weeks, growthPct, recoveryPct, scenarioName },
    headline: {
      next4Weeks: round2(forecast.slice(0, 4).reduce((s, p) => s + p.scenario, 0)),
      next4WeeksBase: round2(forecast.slice(0, 4).reduce((s, p) => s + p.base, 0)),
      vsRecent4WeeksPct: vsPct,
      recent4WeeksAvg: histRecent4,
      overdueBase,
      recoveryIncluded: recoveryAdd,
    },
    sufficiency: { historyWeeks: nonEmpty.length, minWeeks: MIN_WEEKS, paymentsUsed },
    assumptions,
    computedAt,
  };
}

function toCsv(fc) {
  const rows = [['kind', 'period', 'week_start', 'base', 'scenario', 'low', 'high', 'note']];
  for (const h of fc.history) rows.push(['history', h.label, h.start, h.value, '', '', '', `${h.n} payments`]);
  for (const p of fc.forecast) rows.push(['forecast', p.label, p.start, p.base, p.scenario, p.low, p.high,
    p.includesRecovery ? 'includes one-off overdue recovery' : '']);
  return rows.map(r => r.map(c => {
    const s = String(c ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\n');
}

module.exports = { buildForecast, toCsv, MIN_WEEKS, WINDOW_WEEKS };
