'use strict';
/**
 * Phase 4: "Ask" - plain-English questions answered ONLY from stored rows.
 *
 * Deterministic intent matching (no LLM, no invented numbers): each intent
 * runs a server-side query scoped to the caller's role/unit and returns a
 * message, server-formatted figures, and citations that deep-link to the
 * exact findings/actions/rows used to build the answer.
 */
const { getDb, nowIso } = require('./db');
const { aggregate, parseFilters, fmtMoney, dataHealth, round2 } = require('./metrics');
const { getFindingsSummary } = require('./detect');
const { evaluateAll } = require('./alerts');
const { buildForecast } = require('./forecast');

const BASE = process.env.BASE_CURRENCY || 'NGN';

function unitScopeSql(user) {
  if (user.role === 'department' && user.businessUnit) {
    return { sql: ' AND unit = ?', params: [user.businessUnit] };
  }
  return { sql: '', params: [] };
}

/* ---------------- intent handlers ---------------- */
/* Each returns { intent, message, figures[], citations[] } or null. */

function intentHelp() {
  return {
    intent: 'help',
    message: 'I answer from your stored rows only - every figure below is computed by server code, and every answer links to the rows behind it. Try one of the suggested questions, or ask about: overdue/outstanding money, leakage findings, actions awaiting approval, recovered cash, the cash-flow forecast, data health, or recent decisions.',
    figures: [],
    citations: [
      { type: 'page', label: 'Dashboards', href: '#/dashboards/executive' },
      { type: 'page', label: 'Findings', href: '#/findings' },
      { type: 'page', label: 'Forecast', href: '#/forecast' },
    ],
  };
}

function intentApprovals(user) {
  const db = getDb();
  const scope = unitScopeSql(user);
  const rows = db.prepare(`
    SELECT id, title, expected_base, currency, proposed_at, unit
    FROM actions WHERE company_id = ? AND status = 'proposed'${scope.sql}
    ORDER BY proposed_at LIMIT 5
  `).all(user.companyId, ...scope.params);
  const total = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(expected_base), 0) AS v
    FROM actions WHERE company_id = ? AND status = 'proposed'${scope.sql}
  `).get(user.companyId, ...scope.params);
  if (total.n === 0) {
    return {
      intent: 'approvals',
      message: 'No action proposals are waiting for approval right now. Every proposal needs a second person - the proposer can never approve their own - before any work starts.',
      figures: [{ label: 'Awaiting approval', value: '0' }],
      citations: [{ type: 'page', label: 'Actions', href: '#/actions' }],
    };
  }
  return {
    intent: 'approvals',
    message: `${total.n} action proposal${total.n === 1 ? ' is' : 's are'} awaiting approval, with an expected value of ${fmtMoney(total.v, BASE)}. Nothing executes without approval; open one to approve or reject with a note.`,
    figures: [
      { label: 'Awaiting approval', value: String(total.n) },
      { label: 'Expected value', value: fmtMoney(total.v, BASE), note: 'authorized only if approved' },
    ],
    citations: rows.map(r => ({ type: 'action', id: r.id, label: `#${r.id} ${r.title}`, href: `#/actions/${r.id}` })),
  };
}

function intentLeakage(user) {
  const db = getDb();
  const scope = unitScopeSql(user);
  const rows = db.prepare(`
    SELECT id, rule_code, title, severity, value_base, currency
    FROM findings WHERE company_id = ? AND status = 'new'${scope.sql}
    ORDER BY value_base DESC LIMIT 5
  `).all(user.companyId, ...scope.params);
  const sum = getFindingsSummary(user.companyId, user);
  if (!rows.length) {
    return {
      intent: 'leakage',
      message: 'No open leakage findings right now. Run detection after each import so rules (overdue invoices, unapproved discounts, contract gaps, overpayments...) scan the latest rows.',
      figures: [{ label: 'Open findings', value: '0' }],
      citations: [{ type: 'page', label: 'Findings', href: '#/findings' }],
    };
  }
  const top = rows[0];
  return {
    intent: 'leakage',
    message: `${sum.identifiedCount} open finding(s) identify ${fmtMoney(sum.identified, BASE)} - that is rule-based identification, not cash. Your biggest single finding is "${top.title}" (${top.severity}, ${fmtMoney(top.value_base, BASE)}).`,
    figures: [
      { label: 'Identified (all open)', value: fmtMoney(sum.identified, BASE), note: 'not recovered cash' },
      { label: 'Open findings', value: String(sum.identifiedCount) },
      { label: 'Top finding', value: fmtMoney(top.value_base, BASE), note: top.rule_code },
    ],
    citations: rows.map(r => ({ type: 'finding', id: r.id, label: `${r.rule_code}: ${r.title}`, href: `#/findings/${r.id}` })),
  };
}

function intentOverdue(user) {
  const a = aggregate(user.companyId, parseFilters({}, user));
  const db = getDb();
  const scope = unitScopeSql(user);
  const top = db.prepare(`
    SELECT id, title, value_base FROM findings
    WHERE company_id = ? AND status = 'new' AND rule_code = 'OVERDUE_INVOICE'${scope.sql}
    ORDER BY value_base DESC LIMIT 3
  `).all(user.companyId, ...scope.params);
  const msg = a.overdueBase > 0
    ? `You have ${fmtMoney(a.overdueBase, BASE)} overdue across ${a.overdueCount} invoice(s), out of ${fmtMoney(a.outstandingBase, BASE)} outstanding overall${a.collectionRate != null ? `; collection rate is ${a.collectionRate}%` : ''}.`
    : `Nothing is overdue in the current view. Outstanding (not yet due or paid) is ${fmtMoney(a.outstandingBase, BASE)}.`;
  return {
    intent: 'overdue',
    message: msg,
    figures: [
      { label: 'Overdue', value: fmtMoney(a.overdueBase, BASE), tone: a.overdueBase > 0 ? 'bad' : 'good' },
      { label: 'Outstanding', value: fmtMoney(a.outstandingBase, BASE) },
      { label: 'Collection rate', value: a.collectionRate == null ? '—' : a.collectionRate + '%' },
    ],
    citations: top.length
      ? top.map(r => ({ type: 'finding', id: r.id, label: r.title, href: `#/findings/${r.id}` }))
      : [{ type: 'page', label: 'Finance dashboard', href: '#/dashboards/finance' }],
  };
}

function intentOutcomes(user) {
  const db = getDb();
  const done = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(recovered_base), 0) AS v
    FROM actions WHERE company_id = ? AND status = 'completed'
  `).get(user.companyId);
  const appr = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(expected_base), 0) AS v
    FROM actions WHERE company_id = ? AND status IN ('approved','in_progress','completed')
  `).get(user.companyId);
  const sum = getFindingsSummary(user.companyId, user);
  return {
    intent: 'outcomes',
    message: `Across completed actions you have actually recovered ${fmtMoney(done.v, BASE)} from ${done.n} completion(s); ${appr.n} action(s) are or were approved for ${fmtMoney(appr.v, BASE)}. Identified, approved and recovered are kept separate - only recovered is cash.`,
    figures: [
      { label: 'Recovered (cash)', value: fmtMoney(done.v, BASE), tone: 'good' },
      { label: 'Approved value', value: fmtMoney(appr.v, BASE), note: 'authorization, not cash' },
      { label: 'Identified leakage', value: fmtMoney(sum.identified, BASE), note: 'rule-based, not cash' },
    ],
    citations: [{ type: 'page', label: 'Stakeholder report', href: '#/reports' }],
  };
}

function intentForecast(user) {
  const fc = buildForecast(user, {});
  if (!fc.available) {
    return {
      intent: 'forecast',
      message: `I cannot forecast yet: ${fc.reason}`,
      figures: [{ label: 'Forecast', value: '—', note: 'insufficient history' }],
      citations: [{ type: 'page', label: 'Forecast page', href: '#/forecast' }],
    };
  }
  const h = fc.headline;
  const dir = h.vsRecent4WeeksPct == null ? '' : h.vsRecent4WeeksPct >= 0 ? ' up ' : ' down ';
  const pctTxt = h.vsRecent4WeeksPct == null ? '' : `${dir}${Math.abs(h.vsRecent4WeeksPct)}% versus`;
  return {
    intent: 'forecast',
    message: `Projected collections over the next 4 weeks are ${fmtMoney(h.next4Weeks, BASE)}${pctTxt} the recent 4-week average of ${fmtMoney(h.recent4WeeksAvg, BASE)}. Method: ${fc.method}. Open the Forecast page to run what-if scenarios (growth %, overdue recovery %) with the assumptions spelled out.`,
    figures: [
      { label: 'Next 4 weeks (scenario)', value: fmtMoney(h.next4Weeks, BASE), note: 'estimate, not a receivable' },
      { label: 'Recent 4-week avg', value: fmtMoney(h.recent4WeeksAvg, BASE) },
      { label: 'History used', value: `${fc.sufficiency.historyWeeks} weeks` },
    ],
    citations: [{ type: 'page', label: 'Forecast & what-if', href: '#/forecast' }],
  };
}

function intentDataHealth(user) {
  const h = dataHealth(user.companyId);
  if (h.insufficient) {
    return {
      intent: 'health',
      message: 'There is not enough imported data to score data health yet. Upload contracts, invoices and payments (or load the sample data), then map and clean them.',
      figures: [{ label: 'Health score', value: '—' }],
      citations: [{ type: 'page', label: 'Data', href: '#/data' }],
    };
  }
  return {
    intent: 'health',
    message: `Data health is ${h.score}/100 across ${h.perDataset.length} dataset(s): ${h.flagged} row(s) carry quality flags and ${h.excluded} are excluded from dashboards. Fix flagged rows so your numbers stay trustworthy.`,
    figures: [
      { label: 'Health score', value: `${h.score}/100`, tone: h.score >= 80 ? 'good' : 'warn' },
      { label: 'Flagged rows', value: String(h.flagged) },
      { label: 'Excluded rows', value: String(h.excluded) },
    ],
    citations: [{ type: 'page', label: 'Data Health dashboard', href: '#/dashboards/data-health' }],
  };
}

function intentLedger(user) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, decision, summary, ts FROM ledger
    WHERE company_id = ? ORDER BY id DESC LIMIT 5
  `).all(user.companyId);
  const total = db.prepare('SELECT COUNT(*) AS n FROM ledger WHERE company_id = ?').get(user.companyId).n;
  return {
    intent: 'ledger',
    message: `The Decision Ledger holds ${total} hash-chained entr${total === 1 ? 'y' : 'ies'}; the five most recent decisions are listed with links below. The chain is verifiable - tampering breaks it.`,
    figures: [{ label: 'Ledger entries', value: String(total) }],
    citations: [
      ...rows.map(r => ({ type: 'ledger', id: r.id, label: `${r.decision} - ${r.summary.slice(0, 60)}`, href: '#/reports' })),
      { type: 'page', label: 'Verify the chain', href: '#/reports' },
    ],
  };
}

function intentGreeting() {
  return {
    intent: 'greeting',
    message: 'Hello! Ask me anything computed from your data - for example "How much is overdue?", "What is my biggest leakage?", "Show proposals awaiting approval", or "Forecast the next 8 weeks". Every figure is server-computed and every answer cites its rows.',
    figures: [],
    citations: [{ type: 'page', label: 'Home', href: '#/home' }],
  };
}

/* ---------------- routing ---------------- */

const INTENTS = [
  { intent: 'approvals', re: /\b(approv|pending proposal|await|sign.?off|review.*action)/i, fn: intentApprovals },
  { intent: 'forecast', re: /\b(forecast|cash.?flow|next\s+\d+\s+week|predict|project.*collect|what.?if)/i, fn: intentForecast },
  { intent: 'overdue', re: /\b(overdue|outstand|aged|unpaid|late invoice|owe)/i, fn: intentOverdue },
  { intent: 'leakage', re: /\b(leak|finding|biggest|largest|worst|risk|discount|overpay|fraud)/i, fn: intentLeakage },
  { intent: 'outcomes', re: /\b(recover|how much.*(made|saved|got back)|approved value|outcome|baseline)/i, fn: intentOutcomes },
  { intent: 'health', re: /\b(data health|quality|clean|dirty|score)/i, fn: intentDataHealth },
  { intent: 'ledger', re: /\b(ledger|decision|audit|who approved|recent decision)/i, fn: intentLedger },
  { intent: 'greeting', re: /^(hi|hello|hey|yo|good (morning|afternoon|evening))\b/i, fn: intentGreeting },
];

function answer(message, user) {
  const msg = String(message || '').trim().slice(0, 300);
  if (!msg) return { intent: 'empty', message: 'Type a question to get started.', figures: [], citations: [] };
  for (const it of INTENTS) {
    if (it.re.test(msg)) {
      try {
        const r = it.fn(user);
        if (r) return { ...r, computedAt: nowIso(), echo: msg };
      } catch (e) {
        console.error('[chat]', it.intent, e.message);
      }
    }
  }
  const help = intentHelp();
  return { ...help, echo: msg, note: 'No matching question type yet - here is what I can answer.', computedAt: nowIso() };
}

function suggestions() {
  return [
    'How much is overdue?',
    'What is my biggest leakage?',
    'Show proposals awaiting approval',
    'How much have we recovered?',
    'Forecast the next 8 weeks',
    'How healthy is my data?',
    'What is in the Decision Ledger?',
  ];
}

module.exports = { answer, suggestions };
