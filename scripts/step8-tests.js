'use strict';
/**
 * Step 8 proof suite (Master Build Prompt — Step 8: Ask; plain-English answers
 * with citations and server-computed figures).
 *
 * Proves, against the real API and the real screens:
 *   - every answer is computed from stored rows: figures come from the server,
 *     the answer echoes the question, and every answer states that no model
 *     wrote a number;
 *   - the three money amounts (identified / approved / received) are answered
 *     as three separate figures and are never added together - and they MATCH
 *     the dashboard to the naira, including the exclusion of company-screening
 *     findings;
 *   - every citation is a real row: finding and action ids resolve, ledger
 *     citations carry an entry id that the ledger screen can highlight;
 *   - the role walls hold: a department user's answers are scoped to their own
 *     unit/cases and never show company-wide totals, and the company ledger is
 *     not handed to them through Ask when its own page refuses them;
 *   - it refuses to guess: an unmatched question says so instead of inventing;
 *   - questions are audited by intent and size, and the question text itself is
 *     not stored;
 *   - the Ask screen renders figures, citations and scope, and the cited ledger
 *     entry really is highlighted.
 *
 * Run: node scripts/step8-tests.js   (server running, DB seeded)
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const Database = require('node:sqlite').DatabaseSync;

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');
const DB_PATH = path.join(ROOT, 'data', 'decisionlayer.db');
const PASSWORD = 'ChangeMe!2026';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** The same formatting the server uses, so numbers can be compared exactly. */
function naira(n) {
  return new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 2 }).format(n);
}

function makeClient() {
  const cookies = {};
  async function call(method, url, body) {
    const headers = {};
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(BASE + url, {
      method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data };
  }
  return { cookies, call, login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }) };
}

const ask = (c, message) => c.call('POST', '/api/chat', { message });

async function makePage(cookies) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (m) => errors.push('console.error: ' + m));
  const dom = new JSDOM(html, { url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const { window } = dom;
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const absolute = url.startsWith('http') ? url : BASE + url;
    const headers = { ...(init.headers || {}) };
    headers.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    return fetch(absolute, { ...init, headers });
  };
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {};
  window.print = () => {};
  for (const f of ['i18n.js', 'app.js', 'cases.js']) {
    window.eval(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'));
  }
  return { window, errors, doc: window.document };
}

function auditRowsFor(action) {
  const db = new Database(DB_PATH, { readOnly: true });
  try {
    return db.prepare('SELECT detail FROM audit_log WHERE action = ?').all(action);
  } finally { db.close(); }
}

const ROUTE_OK = /^#\/(findings|actions|cases|reports|dashboards|data|forecast|home|ask|alerts|portfolio)(\/|\?|$)/;

async function main() {
  const admin = makeClient(); await admin.login('admin@aurora-demo.com');
  const exec = makeClient(); await exec.login('ngozi@aurora-demo.com');
  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');
  const dept = makeClient(); await dept.login('emeka@aurora-demo.com');
  const anon = makeClient();

  // -------------------------------------------------- A. answers from rows
  console.log('\nA. Answers are computed from stored rows');
  const trio = (await ask(admin, 'How much money have we identified, approved and received?')).data;
  check('the three amounts question is understood as its own question', trio.intent === 'money', trio.intent);
  check('the answer echoes what was asked', /identified/.test(trio.echo || ''), trio.echo);
  check('the answer is stamped with when the server computed it', !!trio.computedAt, String(trio.computedAt));
  check('every answer says no model wrote a number',
    /no language model wrote or changed a number/i.test(trio.note || ''), String(trio.note).slice(0, 90));
  check('every answer states whose rows it used', /^(the whole company|your unit|the cases you are on)/.test(trio.scope || ''),
    trio.scope);
  check('the answer carries figures computed by the server',
    Array.isArray(trio.figures) && trio.figures.length >= 3
      && trio.figures.every(f => f.label && typeof f.value === 'string'),
    JSON.stringify(trio.figures && trio.figures.slice(0, 2)));

  const overdue = (await admin.call('POST', '/api/chat', { message: 'How much is overdue?' })).data;
  check('"How much is overdue?" is answered with the overdue figure', overdue.intent === 'overdue',
    overdue.intent);
  const fin = (await admin.call('GET', '/api/dashboards/finance')).data;
  const exDash = (await admin.call('GET', '/api/dashboards/executive')).data;
  const overdueKpi = (exDash.kpis || []).find(k => /^overdue$/i.test(k.label || ''));
  check('...and that figure matches the executive dashboard, not a second calculation',
    !!overdueKpi && String(overdue.message).includes(String(overdueKpi.value)),
    `${overdueKpi && overdueKpi.label}=${overdueKpi && overdueKpi.value} vs ${overdue.message.slice(0, 90)}`);
  check('the finance dashboard keeps its own, different ageing measure (over 90 days) rather than a second "overdue"',
    !(fin.kpis || []).some(k => /^overdue$/i.test(k.label || '')),
    JSON.stringify((fin.kpis || []).map(k => k.label)));

  const leak = (await admin.call('POST', '/api/chat', { message: 'What is my biggest leakage?' })).data;
  check('leakage answers name the biggest finding and say it is not cash',
    leak.intent === 'leakage' && /not cash/i.test(leak.message), leak.message.slice(0, 100));

  const appr = (await admin.call('POST', '/api/chat', { message: 'Show proposals awaiting approval' })).data;
  check('approvals answers cite the proposals themselves',
    appr.intent === 'approvals'
      && (appr.citations || []).every(c => c.type === 'action' || c.type === 'page'),
    JSON.stringify(appr.citations && appr.citations[0]));

  const health = (await admin.call('POST', '/api/chat', { message: 'How healthy is my data?' })).data;
  check('data-health answers quote the scored health figure', health.intent === 'health' && /health|score/i.test(health.message),
    health.message.slice(0, 90));

  const fc = (await admin.call('POST', '/api/chat', { message: 'Forecast the next 8 weeks' })).data;
  check('forecast answers are labelled a scenario, never a receivable',
    fc.intent === 'forecast' && /estimate, not a receivable/i.test(JSON.stringify(fc.figures)),
    JSON.stringify(fc.figures));

  // ------------------------------------------- B. three numbers never summed
  console.log('\nB. Three amounts, kept apart, and equal to the dashboard');
  const ex = (await admin.call('GET', '/api/dashboards/executive')).data;
  const dt = ex.trio || ex;
  check('the dashboard trio is available to compare against (setup)',
    !!(dt.identified && dt.approved && dt.received), JSON.stringify(Object.keys(dt)));
  check('identified in Ask equals identified on the dashboard, to the naira',
    trio.figures.some(f => f.label === 'Identified' && f.value === naira(dt.identified.value)),
    `${JSON.stringify(trio.figures.map(f => [f.label, f.value]))} vs ${naira(dt.identified.value)}`);
  check('approved in Ask equals approved on the dashboard',
    trio.figures.some(f => f.label === 'Approved' && f.value === naira(dt.approved.value)),
    naira(dt.approved.value));
  check('received in Ask equals the verified receipts on the dashboard',
    trio.figures.some(f => /^Received/.test(f.label) && f.value === naira(dt.received.value)),
    naira(dt.received.value));
  const sum = dt.identified.value + dt.approved.value + dt.received.value;
  check('no figure in the answer is the sum of the three (they are never added)',
    !trio.figures.some(f => f.value === naira(sum)), naira(sum));
  check('company screening findings are not counted as leakage',
    dt.identified.value < 1e12 && !/1,138,872,844,160/.test(trio.message), String(dt.identified.value));
  check('a reported-but-unverified recovery is labelled as the completer\'s own figure',
    !trio.figures.some(f => /reported as recovered/i.test(f.label))
      || trio.figures.some(f => /reported as recovered/i.test(f.label) && /not yet verified|completer/i.test(f.note || '')),
    JSON.stringify(trio.figures.find(f => /reported as recovered/i.test(f.label))));

  const outcomes = (await admin.call('POST', '/api/chat', { message: 'How much have we recovered?' })).data;
  check('"recovered" separates verified cash from what a completer reported',
    /Received \(verified cash\)/.test(JSON.stringify(outcomes.figures))
      && /Reported as recovered/.test(JSON.stringify(outcomes.figures)),
    JSON.stringify(outcomes.figures && outcomes.figures.map(f => f.label)));
  check('with nothing second-checked, it says the cash figure is zero rather than dressing up a claim',
    dt.received.value > 0 || /only cash figure here is zero/i.test(outcomes.note || ''),
    String(outcomes.note).slice(0, 120));

  // ------------------------------------------------------ C. real citations
  console.log('\nC. Every citation points at a row that exists');
  const asked = [trio, overdue, leak, appr, outcomes,
    (await admin.call('POST', '/api/chat', { message: 'What is in the Decision Ledger?' })).data,
    health, fc];
  const allCites = asked.flatMap(a => a.citations || []);
  check('answers come with citations at all', allCites.length >= 5, String(allCites.length));
  check('every citation is a link inside the app',
    allCites.every(c => typeof c.href === 'string' && ROUTE_OK.test(c.href)),
    JSON.stringify(allCites.filter(c => !ROUTE_OK.test(c.href)).slice(0, 2)));
  const findingCites = allCites.filter(c => c.type === 'finding' && c.id);
  check('finding citations resolve to real findings',
    findingCites.length > 0
      && (await Promise.all(findingCites.slice(0, 4).map(c => admin.call('GET', `/api/findings/${c.id}`))))
        .every(r => r.status === 200),
    String(findingCites.length));
  const actionCites = allCites.filter(c => c.type === 'action' && c.id);
  check('action citations resolve to real actions',
    actionCites.length > 0
      && (await Promise.all(actionCites.slice(0, 3).map(c => admin.call('GET', `/api/actions/${c.id}`))))
        .every(r => r.status === 200),
    String(actionCites.length));
  const ledger = (await admin.call('POST', '/api/chat', { message: 'What is in the Decision Ledger?' })).data;
  const ledgerCites = (ledger.citations || []).filter(c => c.type === 'ledger');
  check('ledger citations carry the entry id, so the entry can be highlighted',
    ledgerCites.length > 0 && ledgerCites.every(c => c.id && /^#\/reports\?entry=\d+$/.test(c.href)),
    JSON.stringify(ledgerCites[0]));
  const realLedger = (await admin.call('GET', '/api/ledger?pageSize=100')).data;
  check('...and those entry ids exist in the ledger',
    ledgerCites.every(c => (realLedger.items || []).some(i => i.id === c.id)),
    JSON.stringify(ledgerCites.map(c => c.id)));

  // ------------------------------------------------------ D. role walls
  console.log('\nD. Role walls: a department user never sees company-wide totals');
  check('signed out, Ask refuses (401)', (await anon.call('POST', '/api/chat', { message: 'How much is overdue?' })).status === 401,
    String((await anon.call('POST', '/api/chat', { message: 'hi' })).status));
  const deptTrio = (await dept.call('POST', '/api/chat', { message: 'How much money have we identified, approved and received?' })).data;
  const deptDash = (await dept.call('GET', '/api/dashboards/department')).data;
  const dd = deptDash.trio || {};
  check('a department user\'s identified equals THEIR dashboard, not the company\'s',
    deptTrio.figures.some(f => f.label === 'Identified' && f.value === naira(dd.identified.value))
      && dd.identified.value !== dt.identified.value,
    `${JSON.stringify(deptTrio.figures[0])} vs dept ${naira(dd.identified.value)} / company ${naira(dt.identified.value)}`);
  check('their scope is named in the answer', /^(your unit|the cases you are on)/.test(deptTrio.scope || ''), deptTrio.scope);
  check('the company-wide approved figure does not appear in their answer',
    !deptTrio.message.includes(naira(dt.approved.value)), deptTrio.message.slice(0, 120));
  check('the company ledger page is closed to them (setup)', (await dept.call('GET', '/api/ledger')).status === 403,
    String((await dept.call('GET', '/api/ledger')).status));
  const deptLedger = (await dept.call('POST', '/api/chat', { message: 'What is in the Decision Ledger?' })).data;
  check('Ask does not hand them the company-wide ledger either',
    /company-wide ledger is for/i.test(deptLedger.message)
      && !/hash-chained/.test(deptLedger.message), deptLedger.message.slice(0, 140));
  check('what they do get is scoped to their cases, and says so',
    /cases you are on/i.test(deptLedger.message), deptLedger.message.slice(0, 140));
  check('their ledger citations point at their case, not the company ledger',
    (deptLedger.citations || []).every(c => c.type !== 'ledger' || /^#\/cases\/\d+\/ledger$/.test(c.href)),
    JSON.stringify(deptLedger.citations && deptLedger.citations[0]));
  const deptLedgerCite = (deptLedger.citations || []).find(c => c.type === 'ledger');
  if (deptLedgerCite) {
    const caseId = Number(/\/cases\/(\d+)\//.exec(deptLedgerCite.href)[1]);
    const opened = await dept.call('GET', `/api/cases/${caseId}/ledger`);
    check('...and that citation really opens for them (the case ledger tab they are allowed to see)',
      opened.status === 200, `${deptLedgerCite.href} -> ${opened.status}`);
  }

  // ------------------------------------------- E. honest when it cannot answer
  console.log('\nE. It refuses to guess');
  const nonsense = (await admin.call('POST', '/api/chat', { message: 'What will the share price be in June?' })).data;
  check('an unmatched question falls back to help, not an invented answer',
    nonsense.intent === 'help' && nonsense.matched === false, `${nonsense.intent}/${nonsense.matched}`);
  check('...and says in plain words that it will not guess',
    /will not guess|could not match/i.test(nonsense.note || ''), String(nonsense.note).slice(0, 120));
  check('the fallback has no figures at all', (nonsense.figures || []).length === 0,
    JSON.stringify(nonsense.figures));
  check('an empty question is refused (400)', (await admin.call('POST', '/api/chat', { message: '   ' })).status === 400,
    String((await admin.call('POST', '/api/chat', { message: '  ' })).status));
  const long = await admin.call('POST', '/api/chat', { message: 'x'.repeat(301) });
  check('a question over 300 characters is refused (400)', long.status === 400, String(long.status));
  const sugs = (await admin.call('GET', '/api/chat/suggestions')).data.suggestions;
  check('the suggested questions include the three-amounts question',
    sugs.some(s => /identified, approved and received/i.test(s)), JSON.stringify(sugs.slice(0, 3)));
  const sugsAnswered = [];
  for (const s of sugs) sugsAnswered.push((await admin.call('POST', '/api/chat', { message: s })).data);
  check('every suggested question really answers something (none dead-ends in help)',
    sugsAnswered.every(a => a.intent !== 'help'), JSON.stringify(sugsAnswered.map(a => a.intent)));

  // ------------------------------------------------------------- F. audit
  console.log('\nF. Questions are audited without storing the question');
  const rows = auditRowsFor('chat.asked');
  check('asking a question is recorded', rows.length >= 5, String(rows.length));
  const details = rows.map(r => String(r.detail || ''));
  check('the record keeps the intent and the size, not the words',
    details.some(d => /"intent":/.test(d) && /"chars":/.test(d)) && !details.some(d => /share price|identified, approved/.test(d)),
    details[0] && details[0].slice(0, 120));

  // ----------------------------------------------------------- G. screens
  console.log('\nG. The Ask screen (real frontend in jsdom)');
  const page = await makePage(admin.cookies);
  await sleep(1200);
  page.window.location.hash = '#/ask';
  await sleep(1600);
  page.doc.querySelector('#ask-input').value = 'How much money have we identified, approved and received?';
  page.doc.querySelector('#ask-form').dispatchEvent(new page.window.Event('submit'));
  await sleep(1500);
  const log = page.doc.querySelector('#ask-log');
  const logText = (log.textContent || '').replace(/\s+/g, ' ');
  check('the answer appears on the screen', /Three separate numbers/.test(logText), logText.slice(0, 80));
  check('the figures are shown as separate cells with their labels',
    page.doc.querySelectorAll('#ask-log .kpi').length >= 3, String(page.doc.querySelectorAll('#ask-log .kpi').length));
  check('the citations are clickable links', page.doc.querySelectorAll('#ask-log a.badge').length >= 1,
    String(page.doc.querySelectorAll('#ask-log a.badge').length));
  check('the scope of the answer is shown', /Scope: (the whole company|your unit|the cases you are on)/.test(logText), logText.slice(-160));
  check('the screen says the figures were computed by server code', /Computed by server code at/.test(logText),
    logText.slice(-120));
  check('no rendering errors on the Ask screen', page.errors.length === 0, JSON.stringify(page.errors.slice(0, 2)));

  const focusId = (realLedger.items || [])[5] ? realLedger.items[5].id : (realLedger.items || [])[0].id;
  page.window.location.hash = `#/reports?entry=${focusId}`;
  await sleep(2000);
  check('a cited ledger entry opens on the ledger screen, highlighted',
    !!page.doc.querySelector(`#ledger-${focusId}`)
      && /the one the answer cited/i.test(page.doc.querySelector('#view').textContent || ''),
    String(focusId));

  console.log(`\nSTEP 8: ${failures ? `${failures} of ${checks} checks FAILED` : `all ${checks} checks passed`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
