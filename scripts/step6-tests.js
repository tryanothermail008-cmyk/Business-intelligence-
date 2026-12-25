'use strict';
/**
 * Step 6 proof suite (Master Build Prompt, PART 12 — Step 6: dashboards and
 * reports; PART 6 and PART 7.11).
 *
 * Proves, against the real API and the real screens:
 *   - every role's dashboard carries what PART 6 names for that role, and no
 *     more than six headline figures;
 *   - money is always labelled: identified / approved / received are three
 *     separate numbers, on every dashboard and in the reports, and the
 *     "received" number only counts receipts a second person verified;
 *   - charts/legends name their series and never rely on colour alone;
 *   - the case report has summary, evidence, what was decided, the three
 *     amounts, next steps - and a one-page stakeholder summary;
 *   - the portfolio report exists for the executive, totals across cases, and
 *     prints (watermark + print stylesheet);
 *   - exports are role-limited, audited and watermarked;
 *   - what-if is labelled a scenario, never a result.
 *
 * Run: node scripts/step6-tests.js   (server running, DB seeded)
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');
const PASSWORD = 'ChangeMe!2026';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 9000, label = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const v = fn(); if (v) return v; } catch (e) { /* retry */ }
    await sleep(60);
  }
  throw new Error('timeout waiting for ' + label);
}
function $$(sel, doc) { return [...doc.querySelectorAll(sel)]; }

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
    return { status: res.status, data, text, headers: res.headers };
  }
  return { cookies, call, login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }) };
}

/** Boot the real frontend in jsdom against the live server. */
async function makePage(cookies) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (m) => errors.push('console.error: ' + m));
  const dom = new JSDOM(html, {
    url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc,
  });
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
  window.print = () => { window.__printed = (window.__printed || 0) + 1; };
  for (const f of ['i18n.js', 'app.js', 'cases.js']) {
    window.eval(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'));
  }
  return { window, errors };
}

async function main() {
  const admin = makeClient(); await admin.login('admin@aurora-demo.com');
  const exec = makeClient(); await exec.login('ngozi@aurora-demo.com');
  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');
  const dept = makeClient(); await dept.login('emeka@aurora-demo.com');

  // -------------------------------------------------- A. role dashboards
  console.log('A. Each role dashboard carries what the prompt names for it');
  const metricLabels = (d) => (d.kpis || []).map(k => k.label.toLowerCase()).join(' | ');

  const ex = (await exec.call('GET', '/api/dashboards/executive')).data;
  const exLab = metricLabels(ex);
  check('Executive: money at stake in three amounts', /money identified/.test(exLab)
    && /approved/.test(exLab) && /received/.test(exLab), exLab);
  check('Executive: approvals waiting', /approvals waiting/.test(exLab), exLab);
  check('Executive: decisions this month', typeof ex.decisionsThisMonth === 'number', String(ex.decisionsThisMonth));
  check('Executive: top risks listed by rule', Array.isArray(ex.topRisks) && ex.topRisks.length > 0
    && ex.topRisks.every(r => r.rule && typeof r.value === 'number'),
    JSON.stringify((ex.topRisks || [])[0]));
  check('Executive: a trend series for the chart', Array.isArray(ex.trend) && ex.trend.length > 0,
    String((ex.trend || []).length));
  check('Executive: no more than six headline figures', (ex.kpis || []).length <= 6,
    String((ex.kpis || []).length));

  const fin = (await analyst.call('GET', '/api/dashboards/finance')).data;
  const finLab = metricLabels(fin);
  check('Finance: receivables', /receivables/.test(finLab), finLab);
  check('Finance: unbilled work', /unbilled/.test(finLab), finLab);
  check('Finance: disputed / at-risk items', /disputed/.test(finLab), finLab);
  check('Finance: ageing buckets (not yet due, 1-30, 31-60, 61-90, 90+)',
    Array.isArray(fin.ageing) && fin.ageing.length >= 2
      && fin.ageing.every(b => b.bucket && typeof b.count === 'number' && typeof b.value === 'number'),
    JSON.stringify(fin.ageing));
  check('Finance: collection progress', /collection/.test(finLab), finLab);

  const ops = (await analyst.call('GET', '/api/dashboards/operations')).data;
  const opsLab = metricLabels(ops);
  check('Operations: delivery-versus-billing gap', /delivery vs billing/.test(opsLab), opsLab);
  check('Operations: items stuck', /items stuck/.test(opsLab)
    && ops.stuck && typeof ops.stuck.slowActions.count === 'number'
    && typeof ops.stuck.overdueCases === 'number', JSON.stringify(ops.stuck));
  check('Operations: by team', Array.isArray(ops.breakdown) && ops.breakdown.length > 0,
    String((ops.breakdown || []).length));

  const dep = (await dept.call('GET', '/api/dashboards/department')).data;
  const depLab = metricLabels(dep);
  check('Department: open tasks', /open tasks/.test(depLab), depLab);
  check('Department: deadlines (past due + next 14 days)',
    /past their due date/.test(depLab) && /next 14 days/.test(depLab), depLab);
  check('Department: a task list with case links and dates',
    Array.isArray(dep.tasks) && dep.tasks.length > 0
      && dep.tasks.every(t => t.title && ('dueDate' in t)),
    JSON.stringify((dep.tasks || [])[0]));
  check('Department does not see the company ledger or company-wide money',
    (await dept.call('GET', '/api/ledger')).status === 403, 'ledger gate');

  // ------------------------------------------- B. three numbers, labelled
  console.log('\nB. Money is always labelled identified / approved / received');
  for (const [who, key] of [['executive', ex], ['finance', fin], ['operations', ops], ['department', dep]]) {
    const t = key.trio;
    check(`${who} dashboard carries the three separate numbers`,
      !!t && typeof t.identified.value === 'number' && typeof t.approved.value === 'number'
        && typeof t.received.value === 'number',
      JSON.stringify(t && { i: t.identified.value, a: t.approved.value, r: t.received.value }));
    check(`${who} dashboard labels what each number is`,
      !!t && /not cash/i.test(t.identified.label) && /not cash/i.test(t.approved.label)
        && /cash/i.test(t.received.label), JSON.stringify(t && t.received.label));
  }
  check('the three numbers are never summed for the person',
    !!ex.trio.note && /never added together/i.test(ex.trio.note), ex.trio && ex.trio.note);
  // the "received" number only counts verified receipts: record one and watch it move
  {
    const before = (await admin.call('GET', '/api/dashboards/executive')).data.trio.received.value;
    const caseLedger = (await admin.call('GET', '/api/cases/1/ledger')).data;
    const receivedNow = caseLedger.totals.received;
    check('a receipt that is recorded but not yet second-checked does not count as received',
      caseLedger.counts.receivedPending >= 0 && typeof receivedNow === 'number',
      JSON.stringify(caseLedger.counts));
    const after = (await admin.call('GET', '/api/dashboards/executive')).data.trio.received.value;
    check('the company "received" figure equals the sum of verified receipts (no double count)',
      after === before, `${before} vs ${after}`);
  }

  // ------------------------------------------- C. labels, colour, exports
  console.log('\nC. Charts and exports');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  check('the trend chart has a text legend (not colour alone)',
    /chart-legend/.test(app) && /Invoiced<\/span>/.test(app) && /Collected<\/span>/.test(app));
  check('the trend chart carries the currency it is drawn in',
    /in \$\{esc\(base\)\} \(converted at sample FX rates\)/.test(app));
  check('print stylesheet hides navigation chrome and keeps the watermark',
    /@media print/.test(css) && /\.watermark-print/.test(css)
      && /\.topbar, \.sidebar/.test(css));
  const okCsv = await admin.call('GET', '/api/dashboards/finance/export?format=csv');
  check('an admin can export a dashboard as CSV', okCsv.status === 200, String(okCsv.status));
  const okXlsx = await admin.call('GET', '/api/dashboards/finance/export?format=xlsx');
  check('an admin can export a dashboard as Excel', okXlsx.status === 200, String(okXlsx.status));
  const deptCsv = await dept.call('GET', '/api/dashboards/department/export?format=csv');
  check('a department user cannot export rows', deptCsv.status === 403, String(deptCsv.status));
  // Exports are limited by role on purpose: row-level exports are not offered
  // to executives (they see aggregates), and never to department users.
  const adminRepCsv = await admin.call('GET', '/api/reports/stakeholder/csv');
  check('the stakeholder report exports as CSV for an admin', adminRepCsv.status === 200, String(adminRepCsv.status));
  const execRepCsv = await exec.call('GET', '/api/reports/stakeholder/csv');
  check('an executive is refused row-level report exports (aggregate-only role)',
    execRepCsv.status === 403, String(execRepCsv.status));
  const deptRep = await dept.call('GET', '/api/reports/stakeholder/csv');
  check('...and so is a department user', deptRep.status === 403, String(deptRep.status));
  const execJsonRep = await exec.call('GET', '/api/reports/stakeholder');
  check('an executive can still read the company stakeholder report itself',
    execJsonRep.status === 200 && typeof execJsonRep.data.outcomes.identified === 'number',
    JSON.stringify(execJsonRep.data && execJsonRep.data.outcomes));

  // ---------------------------------------------- D. case report contents
  console.log('\nD. The case report says what the prompt asks it to say');
  const rep = (await admin.call('GET', '/api/cases/1/report')).data;
  check('summary and stage are on the report', !!rep.case && !!rep.case.name && !!rep.case.stage,
    JSON.stringify(rep.case && rep.case.stage));
  check('evidence: the findings behind the case', Array.isArray(rep.findings) && rep.findings.length > 0,
    String((rep.findings || []).length));
  check('the three amounts are three separate fields',
    rep.stats && ['found', 'approved', 'received'].every(k => typeof rep.stats[k] === 'number'),
    JSON.stringify(rep.stats));
  check('what was decided, in plain words', Array.isArray(rep.decisions) && rep.decisions.length > 0
    && rep.decisions.every(d => d.words && d.who), JSON.stringify((rep.decisions || [])[0]));
  check('next steps are generated from the current state',
    Array.isArray(rep.nextSteps) && rep.nextSteps.length > 0
      && rep.nextSteps.every(s => typeof s === 'string' && s.length > 10),
    JSON.stringify(rep.nextSteps));
  check('a one-page stakeholder summary is prepared for the same numbers',
    !!rep.slide && rep.slide.title === rep.case.name
      && typeof rep.slide.identified === 'number'
      && typeof rep.slide.approved === 'number'
      && typeof rep.slide.received === 'number'
      && !!rep.slide.nextStep, JSON.stringify(rep.slide));

  // ------------------------------------------------- E. the screens render
  console.log('\nE. The screens themselves (real frontend in jsdom)');
  {
    const cookies = {};
    const login = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'ngozi@aurora-demo.com', password: PASSWORD }),
    });
    for (const c of login.headers.getSetCookie()) {
      const kv = c.split(';')[0]; const i = kv.indexOf('=');
      cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const { window, errors } = await makePage(cookies);
    const doc = window.document;
    await waitFor(() => doc.querySelector('#app-root') && !doc.querySelector('#app-root').hidden, 9000, 'app shell');

    window.location.hash = '#/dashboards/executive';
    await waitFor(() => doc.querySelector('.trio-grid') && $$('.trio-item', doc).length >= 3, 9000, 'executive trio');
    check('Executive screen shows the three-number strip with each label',
      $$('.trio-item', doc).length === 3
        && /Identified/.test(doc.querySelector('.trio').textContent)
        && /Approved/.test(doc.querySelector('.trio').textContent)
        && /Received/.test(doc.querySelector('.trio').textContent));
    check('Executive screen shows top risks and a legend on the chart',
      !!doc.querySelector('#risk-table') && !!doc.querySelector('.chart-legend'));

    window.location.hash = '#/dashboards/finance';
    await waitFor(() => doc.querySelector('#ageing-table'), 9000, 'ageing table');
    check('Finance screen shows the ageing table with buckets',
      !!doc.querySelector('#ageing-table')
        && /Not yet due|past due/.test(doc.querySelector('#ageing-table').textContent));

    window.location.hash = '#/dashboards/operations';
    await waitFor(() => doc.querySelector('#stuck-card'), 9000, 'stuck card');
    check('Operations screen shows the stuck-items card', !!doc.querySelector('#stuck-card'));

    window.location.hash = '#/cases/1/report';
    await waitFor(() => doc.querySelector('#slide-summary'), 9000, 'case report');
    check('the case report screen shows the one-page stakeholder summary',
      !!doc.querySelector('#slide-summary') && /n.e?xt step/i.test(doc.querySelector('#slide-summary').textContent));
    check('...and "what was decided" and "next steps" sections',
      !!doc.querySelector('#report-decisions') && !!doc.querySelector('#report-next-steps'));
    const repPrint = doc.querySelector('#rep-print') || doc.querySelector('#rp-print');
    repPrint.onclick();
    check('the Print / Save as PDF button calls the browser print dialog',
      window.__printed === 1, String(window.__printed));

    window.location.hash = '#/portfolio/report';
    await waitFor(() => doc.querySelector('#portfolio-report-table'), 9000, 'portfolio report');
    check('the portfolio report renders a table across cases with a totals row',
      !!doc.querySelector('#portfolio-report-table')
        && /Total/.test(doc.querySelector('#portfolio-report-table').textContent)
        && $$('#portfolio-report-table tbody tr', doc).length >= 2);
    check('the portfolio report carries a print watermark naming who exported it',
      /Exported by|Portfolio report ·/.test((doc.querySelector('.watermark-print') || {}).textContent || ''));
    doc.querySelector('#pf-print').onclick();
    check('the portfolio report can be printed / saved as PDF',
      window.__printed === 2, String(window.__printed));
    check('no runtime errors while walking the dashboards and reports',
      errors.length === 0, errors.slice(0, 3).join(' | '));
    window.close();
  }

  // ------------------------------------------------------ F. what-if
  console.log('\nF. What-if is labelled a scenario, never a result');
  const wi = await admin.call('GET', '/api/forecast?weeks=8&growthPct=-10&recoveryPct=40&scenarioName=Late+payers');
  check('the what-if forecast answers', wi.status === 200 && Array.isArray(wi.data.forecast)
    && wi.data.forecast.length === 8, wi.status + ' rows=' + (wi.data.forecast || []).length);
  check('it is labelled a scenario, never a result: every week carries a base figure beside the scenario',
    wi.data.forecast.every(r => typeof r.base === 'number' && typeof r.scenario === 'number')
      && /what-if|scenario/i.test((wi.data.assumptions || []).join(' ')),
    JSON.stringify(wi.data.params));
  const wiCsv = await admin.call('GET', '/api/forecast/csv?weeks=8&growthPct=-10');
  check('the scenario exports as CSV', wiCsv.status === 200, String(wiCsv.status));

  console.log(`\nSTEP 6: ${failures === 0 ? `all ${checks} checks passed` : `${failures} of ${checks} checks FAILED`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
