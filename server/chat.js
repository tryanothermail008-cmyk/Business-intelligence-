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
const { aggregate, parseFilters, fmtMoney, dataHealth, round2, moneyTrio, memberCaseIds } = require('./metrics');
const { audit } = require('./audit');
const { SCREEN_CATALOG } = require('./screen');

const SCREEN_CODES = SCREEN_CATALOG.map(c => c.code);
const SCREEN_SQL = SCREEN_CODES.length ? ` AND rule_code NOT IN (${SCREEN_CODES.map(() => '?').join(',')})` : '';

/**
 * The same three numbers the dashboards show, for this person.
 * Identified / approved / received come from moneyTrio so the answer can never
 * disagree with the dashboard it links to. Company-screening findings are not
 * leakage and are excluded there too.
 */
function trioFor(user) {
  // A department user is scoped to their unit; with no unit they are scoped to
  // the cases they are on (the sentinel matches no unit on purpose).
  const unit = user.role === 'department' ? (user.businessUnit || '__no_unit__') : null;
  const t = moneyTrio(user.companyId, user, unit ? { unit } : {});
  return t;
}

function scopeOf(user) {
  if (user.role === 'department') {
    return user.businessUnit ? `your unit (${user.businessUnit})` : 'the cases you are on';
  }
  return 'the whole company';
}

/** Reported-by-the-completer recovery, which is NOT the same as verified cash. */
function reportedRecovered(companyId, unit) {
  const db = getDb();
  const sql = `SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(recovered_base, recovered_amount)), 0) AS v
    FROM actions WHERE company_id = ? AND status = 'completed'` + (unit ? ' AND unit = ?' : '');
  return db.prepare(sql).get(companyId, ...(unit ? [unit] : []));
}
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
  // Company-screening findings are a different kind of number (public filings,
  // not this company's own money) and stay on the Screening page, exactly as
  // the dashboards do it. Otherwise the "biggest leakage" would be a screening
  // entry worth more than the whole company.
  const rows = db.prepare(`
    SELECT id, rule_code, title, severity, value_base, currency
    FROM findings WHERE company_id = ? AND status = 'new'${SCREEN_SQL}${scope.sql}
    ORDER BY value_base DESC LIMIT 5
  `).all(user.companyId, ...SCREEN_CODES, ...scope.params);
  const t = trioFor(user);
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
    message: `${t.identified.count} open finding(s) identify ${fmtMoney(t.identified.value, BASE)} - that is rule-based identification, not cash. Your biggest single finding is "${top.title}" (${top.severity}, ${fmtMoney(top.value_base, BASE)}). Company-screening figures are separate and live on the Screening page; they are never counted here.`,
    figures: [
      { label: 'Identified (rule-based)', value: fmtMoney(t.identified.value, BASE), note: 'not recovered cash' },
      { label: 'Open findings', value: String(t.identified.count) },
      { label: 'Top finding', value: fmtMoney(top.value_base, BASE), note: top.rule_code },
    ],
    citations: rows.map(r => ({ type: 'finding', id: r.id, label: `${r.rule_code}: ${r.title}`, href: `#/findings/${r.id}` })),
  };
}

/* The three numbers, kept apart - the question everyone asks first. */
function intentMoney(user) {
  const t = trioFor(user);
  const rec = reportedRecovered(user.companyId, user.role === 'department' ? (user.businessUnit || '__no_unit__') : null);
  const db = getDb();
  const scope = unitScopeSql(user);
  const findings = db.prepare(`
    SELECT id, rule_code, title, value_base FROM findings
    WHERE company_id = ? AND status = 'new'${SCREEN_SQL}${scope.sql}
    ORDER BY value_base DESC LIMIT 3
  `).all(user.companyId, ...SCREEN_CODES, ...scope.params);
  const figures = [
    { label: 'Identified', value: fmtMoney(t.identified.value, BASE), note: 'a rule found it - not cash' },
    { label: 'Approved', value: fmtMoney(t.approved.value, BASE), note: 'a second person authorised work - still not cash' },
    { label: 'Received (verified)', value: fmtMoney(t.received.value, BASE), tone: 'good', note: 'cash, checked by a second person' },
  ];
  if (rec.n > 0) {
    figures.push({ label: 'Reported as recovered', value: fmtMoney(rec.v, BASE), note: `${rec.n} completion(s) - the completer's claim, not yet verified` });
  }
  const message = `Three separate numbers, never added together. Identified: ${fmtMoney(t.identified.value, BASE)} (${t.identified.count} open finding(s), rule-based). `
    + `Approved: ${fmtMoney(t.approved.value, BASE)} (${t.approved.count} action(s) a second person authorised). `
    + `Received and verified: ${fmtMoney(t.received.value, BASE)} (${t.received.count} receipt(s)). `
    + (rec.n > 0
      ? `Separately, ${rec.n} completed action(s) report ${fmtMoney(rec.v, BASE)} as recovered; that is the completer's own figure until a second person confirms the receipt. `
      : '')
    + `Scope: ${t.scope || scopeOf(user)}.`;
  return {
    intent: 'money',
    message,
    figures,
    citations: [
      ...findings.map(r => ({ type: 'finding', id: r.id, label: `${r.rule_code}: ${r.title}`, href: `#/findings/${r.id}` })),
      user.role === 'department'
        ? { type: 'page', label: 'Your cases', href: '#/cases' }
        : { type: 'page', label: 'Stakeholder report', href: '#/reports' },
    ],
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
  const unit = user.role === 'department' ? (user.businessUnit || '__no_unit__') : null;
  const unitSql = unit ? ' AND unit = ?' : '';
  const unitParams = unit ? [unit] : [];
  const done = reportedRecovered(user.companyId, unit);
  const t = trioFor(user);
  // Only receipts a second person verified are cash. Anything else is a claim.
  const verified = db.prepare(`SELECT COALESCE(SUM(COALESCE(amount_base, amount)), 0) AS v, COUNT(*) AS n
    FROM ledger WHERE company_id = ? AND decision = 'received_verified'`).get(user.companyId);
  const approvals = db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE company_id = ?
    AND status IN ('approved','in_progress','completed')${unitSql}`).get(user.companyId, ...unitParams);
  const claimedOnly = round2(Math.max(0, (done.v || 0) - 0));
  const message = `Verified cash received so far: ${fmtMoney(t.received.value, BASE)} from ${t.received.count} receipt(s) a second person confirmed. `
    + `Separately, ${done.n} completed action(s) report ${fmtMoney(done.v, BASE)} as recovered - that figure is entered by whoever finished the work and is not cash until the receipt is checked. `
    + `Approved work: ${t.approved.count} action(s) for ${fmtMoney(t.approved.value, BASE)} (authorisation, not cash). `
    + `Scope: ${t.scope || scopeOf(user)}.`;
  return {
    intent: 'outcomes',
    message,
    figures: [
      { label: 'Received (verified cash)', value: fmtMoney(t.received.value, BASE), tone: 'good' },
      { label: 'Reported as recovered', value: fmtMoney(done.v, BASE), note: `${done.n} completion(s) - not yet second-checked` },
      { label: 'Approved (authorised)', value: fmtMoney(t.approved.value, BASE), note: 'not cash' },
    ],
    citations: user.role === 'department'
      ? [{ type: 'page', label: 'Your cases', href: '#/cases' }]
      : [
        { type: 'page', label: 'Stakeholder report', href: '#/reports' },
        { type: 'page', label: 'Decision Ledger', href: '#/reports?entry=latest' },
      ],
    note: claimedOnly > 0 && (verified.n || 0) === 0
      ? 'Nothing has been verified against a receipt yet, so the only cash figure here is zero. That is not a mistake - it is the control working.'
      : null,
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
    message: `Data health is ${h.score}/100 across ${h.datasetCount} file(s) (${h.activeCount} active): ${h.flagged} row(s) carry quality flags and ${h.excluded} are excluded from dashboards. ${h.lastImport ? `Newest import: ${String(h.lastImport).slice(0, 10)}. ` : ''}Fix flagged rows so your numbers stay trustworthy.`,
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
  // The company-wide ledger spans units and is closed to department users on its
  // own page, so Ask must not hand it to them either. They get the decisions on
  // the cases they are on, which they can already see in the case's ledger tab.
  const department = user.role === 'department';
  const ids = department ? memberCaseIds(db, user.companyId, user.id) : null;
  if (department && !ids.length) {
    return {
      intent: 'ledger',
      message: 'The company-wide Decision Ledger is available to Admins, Analysts and Executives. You are not on any case, so there are no case decisions to show you yet.',
      figures: [{ label: 'Ledger entries you can see', value: '0' }],
      citations: [{ type: 'page', label: 'Your cases', href: '#/cases' }],
    };
  }
  const marks = department ? ` AND case_id IN (${ids.map(() => '?').join(',')})` : '';
  const params = department ? [user.companyId, ...ids] : [user.companyId];
  const rows = db.prepare(`SELECT id, decision, summary, ts, case_id FROM ledger
    WHERE company_id = ?${marks} ORDER BY id DESC LIMIT 5`).all(...params);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE company_id = ?${marks}`).get(...params).n;
  return {
    intent: 'ledger',
    message: department
      ? `${total === 1 ? 'There is 1 Decision Ledger entry' : `There are ${total} Decision Ledger entries`} on the cases you are on; the most recent are linked below. The company-wide ledger is for Admins, Analysts and Executives.`
      : `The Decision Ledger holds ${total} hash-chained entr${total === 1 ? 'y' : 'ies'}; the five most recent decisions are listed with links below. The chain is verifiable - tampering breaks it.`,
    figures: [{ label: department ? 'Entries on your cases' : 'Ledger entries', value: String(total) }],
    citations: rows.map(r => ({
      type: 'ledger', id: r.id,
      label: `${r.decision} - ${String(r.summary || '').slice(0, 60)}`,
      href: department && r.case_id ? `#/cases/${r.case_id}/ledger` : `#/reports?entry=${r.id}`,
    })),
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
  // "how much money have we identified, approved and received?" must win over
  // the approvals rule, which would otherwise catch the word "approv".
  { intent: 'money', re: /\b(identified|three numbers|never sum|how much (money|value)|money (have we|did we) (found|approved|received)|found.*approved|approved.*received)/i, fn: intentMoney },
  { intent: 'approvals', re: /\b(approv|pending proposal|await|sign.?off|review.*action)/i, fn: intentApprovals },
  { intent: 'forecast', re: /\b(forecast|cash.?flow|next\s+\d+\s+week|predict|project.*collect|what.?if)/i, fn: intentForecast },
  { intent: 'overdue', re: /\b(overdue|outstand|aged|unpaid|late invoice|owe)/i, fn: intentOverdue },
  { intent: 'leakage', re: /\b(leak|finding|biggest|largest|worst|risk|discount|overpay|fraud)/i, fn: intentLeakage },
  { intent: 'outcomes', re: /\b(recover|how much.*(made|saved|got back)|approved value|outcome|baseline|how (are|have) we (doing|done))/i, fn: intentOutcomes },
  { intent: 'health', re: /\b(data health|health|healthy|quality|clean|dirty|score)/i, fn: intentDataHealth },
  { intent: 'ledger', re: /\b(ledger|decision|audit|who approved|recent decision)/i, fn: intentLedger },
  { intent: 'greeting', re: /^(hi|hello|hey|yo|good (morning|afternoon|evening))\b/i, fn: intentGreeting },
];

const STANDARD_NOTE = 'Every figure above was computed by server code from rows you are allowed to see; no language model wrote or changed a number.';

function answer(message, user) {
  const msg = String(message || '').trim().slice(0, 300);
  if (!msg) return { intent: 'empty', message: 'Type a question to get started.', figures: [], citations: [] };
  const finish = (r, matched) => {
    const out = {
      ...r,
      echo: msg,
      computedAt: nowIso(),
      scope: r.scope || scopeOf(user),
      note: [r.note, STANDARD_NOTE].filter(Boolean).join(' '),
      matched,
    };
    // The question itself is not written to the audit log (it can contain names
    // and amounts); the intent and the size of the answer are enough to prove
    // what was asked and what was returned.
    audit({
      companyId: user.companyId, userId: user.id, action: 'chat.asked',
      entityType: 'chat', entityId: r.intent, ip: null,
      detail: { intent: r.intent, chars: msg.length, figures: (r.figures || []).length,
        citations: (r.citations || []).length, scope: out.scope, answered: r.intent !== 'help' },
    });
    return out;
  };
  for (const it of INTENTS) {
    if (it.re.test(msg)) {
      try {
        const r = it.fn(user);
        if (r) return finish(r, true);
      } catch (e) {
        console.error('[chat]', it.intent, e.message);
      }
    }
  }
  const help = intentHelp();
  return finish({ ...help, note: 'I could not match that question to anything I can compute, so I will not guess. Here is what I can answer.' }, false);
}

function suggestions() {
  return [
    'How much money have we identified, approved and received?',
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
