'use strict';
/**
 * UI smoke test: runs the REAL frontend (public/app.js) inside jsdom
 * against the REAL server on PORT (default 4100).
 *
 * Run: node --experimental-sqlite scripts/ui-smoke.js
 * Exits non-zero on any failure.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000, label = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const v = fn(); if (v) return v; } catch (e) { /* retry */ }
    await sleep(60);
  }
  throw new Error('timeout waiting for ' + label);
}

async function main() {
  // ---- cookie-aware fetch against the live server ----
  const cookies = {};
  async function shimFetch(url, opts = {}) {
    const u = String(url).startsWith('http') ? String(url) : BASE + url;
    const headers = {};
    for (const [k, v] of Object.entries(opts.headers || {})) headers[k] = v;
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    const res = await fetch(u, { ...opts, headers, redirect: 'manual' });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  // ---- build jsdom ----
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));

  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  });
  const { window } = dom;
  window.fetch = shimFetch;
  window.Response = Response;
  window.Headers = Headers;
  window.Blob = Blob;
  window.File = File;
  window.addEventListener('error', (e) => errors.push('window.onerror: ' + (e.message || e.error)));
  window.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + (e.reason && e.reason.message)));

  const $ = (s) => window.document.querySelector(s);
  const text = (s) => { const el = $(s); return el ? el.textContent : ''; };

  // ---- boot ----
  // index.html loads i18n.js before app.js; the public welcome page needs it.
  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8'));
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  window.eval(appJs);

  console.log('1. Public welcome page (a first visit opens here, not on login)');
  await waitFor(() => $('.welcome-hero h1'), 9000, 'welcome hero');
  check('welcome renders with the promise headline',
    text('.welcome-hero h1').length > 30, text('.welcome-hero h1').slice(0, 90));
  check('sign in + sample CTAs offered',
    text('.welcome-cta').includes('Sign in') && text('.welcome-cta').includes('sample'),
    text('.welcome-cta').slice(0, 120));
  check('how-it-works has 3 steps', $$('.welcome-step', window.document).length === 3,
    `got ${$$('.welcome-step', window.document).length}`);
  check('language + theme switches in the header', !!$('#w-lang') && !!$('#w-theme'));
  await waitFor(() => $$('.w-case', window.document).length >= 3, 9000, 'sample preview cards');
  check('3 sample cases previewed from the public endpoint',
    $$('.w-case', window.document).length >= 3,
    `got ${$$('.w-case', window.document).length}`);
  check('previewed cases carry the SAMPLE label', text('.welcome-main').includes('SAMPLE'));

  // language switch: FR re-renders the welcome, then back to EN
  $('#w-lang').value = 'fr';
  $('#w-lang').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => text('.welcome-hero h1').includes('Trouvez'), 6000, 'french welcome');
  check('language switch re-renders the welcome in French',
    text('.welcome-hero h1').includes('Trouvez'), text('.welcome-hero h1').slice(0, 60));
  $('#w-lang').value = 'en';
  $('#w-lang').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => text('.welcome-hero h1').includes('Find the money'), 6000, 'english welcome');
  check('switching back restores the English promise headline',
    text('.welcome-hero h1').includes('Find the money'));

  // theme switch: applies to <html>, then back to light for the rest of the run
  $('#w-theme').value = 'dark';
  $('#w-theme').dispatchEvent(new window.Event('change', { bubbles: true }));
  check('theme switch applies dark theme to the document',
    window.document.documentElement.getAttribute('data-theme') === 'dark',
    String(window.document.documentElement.getAttribute('data-theme')));
  $('#w-theme').value = 'light';
  $('#w-theme').dispatchEvent(new window.Event('change', { bubbles: true }));
  check('theme switch restores the light theme',
    window.document.documentElement.getAttribute('data-theme') === 'light');
  check('public header offers Product / Solutions / About',
    $$('.welcome-nav a', window.document).length === 3
      && text('.welcome-nav').includes('Product') && text('.welcome-nav').includes('About'),
    text('.welcome-nav').slice(0, 80));
  check('capabilities section explains the platform',
    !!$('#capabilities') && $$('#capabilities .cap-card', window.document).length >= 3);
  check('closing CTA offers Get Started + Log in',
    !!$('.welcome-close') && text('.welcome-close').includes('Get Started')
      && text('.welcome-close').includes('Log in'),
    text('.welcome-close').slice(0, 120));
  check('welcome shows no workspace chrome (tabs/menu only after login)',
    $('#app-root').hidden && !$('.tab-strip') && !$('#case-tabs') && !$('.case-tabs'),
    `appRootHidden=${String($('#app-root').hidden)} tabStrip=${String(!!$('.tab-strip'))}`);
  check('welcome shows no phone tab bar (Overview/Cases/Actions/Reports/More)',
    !!$('#bottom-nav') && $('#bottom-nav').hidden,
    `hidden=${$('#bottom-nav') ? $('#bottom-nav').hidden : 'no nav'}`);

  // guest sample page — reachable with no account at all
  window.location.hash = '#/sample';
  await waitFor(() => text('.welcome-h1').includes('sample case'), 9000, 'guest sample page');
  check('guest #/sample page renders without a session',
    text('.welcome-main').includes('SAMPLE'), text('.welcome-main').slice(0, 140));
  await waitFor(() => $$('.w-case', window.document).length >= 3, 9000, 'sample cards on #/sample');
  check('sample page lists the 3 sample cases',
    $$('.w-case', window.document).length >= 3,
    `got ${$$('.w-case', window.document).length}`);
  check('sample page keeps the not-verified-findings warning',
    text('.welcome-main').includes('not verified findings'));

  // sample case detail — richer story without an account
  window.location.hash = '#/sample/1';
  await waitFor(() => text('#sd-main').includes('What the rules found'), 9000, 'sample detail');
  check('sample detail shows money + findings without an account',
    text('#sd-main').includes('Identified') && text('#sd-main').includes('What the rules found'),
    text('#sd-main').slice(0, 160));
  check('sample detail shows the 8-stage track',
    $$('#sd-main .rstage', window.document).length === 8,
    `got ${$$('#sd-main .rstage', window.document).length}`);
  check('sample detail offers the stakeholder report',
    text('#sd-main').includes('Open the full report'));
  check('sample detail lists findings with sources',
    $$('#sd-main .w-case', window.document).length >= 1,
    `got ${$$('#sd-main .w-case', window.document).length}`);

  // stakeholder-grade report, public
  window.location.hash = '#/sample/1/report';
  await waitFor(() => $('#report'), 9000, 'sample report');
  check('sample report renders 6 KPIs + bar charts',
    $$('#report .kpi', window.document).length === 6 && $$('#report .rbar', window.document).length >= 4,
    `kpis=${$$('#report .kpi', window.document).length} bars=${$$('#report .rbar', window.document).length}`);
  check('report offers Print/PDF + CSV exports',
    !!$('#rep-print') && !!$('#rep-csv'));
  check('report carries the SAMPLE watermark',
    text('#report').includes('SAMPLE — NOT VERIFIED FINDINGS'));
  check('report has findings table + stage track',
    !!$('#report .rstage-track') && $$('#report table.data tbody tr', window.document).length >= 1,
    `rows=${$$('#report table.data tbody tr', window.document).length}`);

  console.log('1b. Login screen (reachable from the welcome page)');
  window.location.hash = '#/login';
  await waitFor(() => $('#login-form'), 8000, 'login form');
  check('login form renders', !!$('#login-form'));
  check('demo accounts listed', text('.demo-box').includes('admin@aurora-demo.com'));
  check('brand shown', text('.auth-card').includes('Decision Layer'));

  console.log('2. Sign in as admin');
  $('#login-email').value = 'admin@aurora-demo.com';
  $('#login-password').value = 'ChangeMe!2026';
  $('#login-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  try {
    await waitFor(() => !$('#app-root').hidden, 8000, 'app root');
  } catch (e) {
    const alert = text('.alert') || text('.auth-card').slice(0, 300);
    throw new Error(`login did not complete: screen showed -> ${alert}`);
  }
  // Wait for REAL loaded content: the skeleton also contains the page title,
  // so require rendered attention items (or quick figures) instead.
  await waitFor(() => $$('.attention', window.document).length > 0, 8000, 'home view loaded');
  check('home renders attention feed', $$('.attention', window.document).length > 0);
  check('company shown', text('#company-name').includes('Aurora'));
  check('sample badge shown', !$('#company-sample-badge').hidden);
  check('admin nav visible', !$('#nav-admin').hidden);
  check('signed in, the app owns the phone tab bar (it is no longer hidden)',
    !!$('#bottom-nav') && $('#bottom-nav').hidden === false,
    `hidden=${$('#bottom-nav') ? $('#bottom-nav').hidden : 'no nav'}`);

  console.log('2a. Grouped sidebar, notifications, Overview command centre');
  check('sidebar shows grouped navigation (5 groups)',
    $$('.nav-group', window.document).length >= 5,
    `groups=${$$('.nav-group', window.document).length}`);
  check('Overview is the labelled landing link',
    !!$('.nav-list a[data-nav="home"]') && text('.nav-list a[data-nav="home"]').includes('Overview'));
  const needHrefs = ['#/home', '#/cases', '#/findings', '#/actions', '#/reports',
    '#/ask', '#/forecast', '#/alerts', '#/portfolio', '#/settings'];
  check('key IA routes present in the sidebar',
    needHrefs.every((h) => !!$('.nav-list a[href="' + h + '"]', window.document)
      || !!$$('.nav-list a', window.document).some((a) => a.getAttribute('href') === h)),
    needHrefs.filter((h) => !$$('.nav-list a', window.document).some((a) => a.getAttribute('href') === h)).join(','));
  check('account controls pinned at the sidebar bottom',
    !!$('#sidebar .account-block') && !!$('#user-btn') && !!$('#menu-logout'));
  check('notifications bell present in the header', !!$('#notif-btn') && !!$('#notif-count'));
  await waitFor(() => $('#home-period'), 7000, 'overview header');
  check('overview header: greeting, live date, period selector',
    text('.home-head').includes('Good') && !!$('#home-period')
      && $$('#home-period option', window.document).length === 3,
    text('.home-head').slice(0, 120));
  check('executive KPI band: 6 cards, each a real link',
    $$('.home-kpis .kpi', window.document).length === 6
      && $$('a.kpi[href^="#/"]', window.document).length >= 6,
    `kpis=${$$('.home-kpis .kpi', window.document).length} links=${$$('a.kpi[href^="#/"]', window.document).length}`);
  check('homepage sections: intelligence, analytics, actions, quick, activity',
    text('#view').includes('Decision intelligence')
      && text('#view').includes('Performance & analytics')
      && text('#view').includes('Priority actions')
      && text('#view').includes('Quick actions')
      && text('#view').includes('Recent activity'),
    text('#view').slice(0, 160));
  await waitFor(() => $('#home-sev-bars .hbar-row') || $('#home-sev-bars .chart-empty'),
    9000, 'severity chart');
  check('findings-by-severity chart rendered from real data',
    $$('#home-sev-bars .hbar-row', window.document).length >= 1,
    `bars=${$$('#home-sev-bars .hbar-row', window.document).length}`);
  check('case-stage distribution rendered', $$('#home-stage-bars .hbar-row', window.document).length >= 1,
    `bars=${$$('#home-stage-bars .hbar-row', window.document).length}`);
  await waitFor(() => $('#home-priority .attention'), 9000, 'priority actions');
  check('priority actions queue rendered', $$('#home-priority .attention', window.document).length >= 1,
    `rows=${$$('#home-priority .attention', window.document).length}`);
  await waitFor(() => $('#home-activity .activity-item') || $('#home-activity .attention-info'),
    9000, 'activity timeline');
  check('recent activity timeline rendered (ledger or honest fallback)',
    !!$('#home-activity .activity-item') || text('#home-activity').length > 20,
    text('#home-activity').slice(0, 100));
  $('#home-period').value = '7';
  $('#home-period').dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => text('#home-period-note').includes('Rolling 7 days'), 7000, 'period note');
  check('reporting-period selector re-scopes the analytics',
    text('#home-period-note').includes('Rolling 7 days'), text('#home-period-note'));

  console.log('2b. Case-first layer (list, workspace, portfolio, access table)');
  // cases.js loads after the home check above (boot routes #/cases to home
  // when CasesUI is absent, which is the state section 2 asserts on).
  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8'));
  window.location.hash = '#/cases?tab=all';
  await waitFor(() => $$('.case-card', window.document).length >= 3, 9000, 'case cards');
  check('case list renders .case-card rows', $$('.case-card', window.document).length >= 3,
    `got ${$$('.case-card', window.document).length}`);
  check('case list carries the SAMPLE label', text('#view').includes('SAMPLE'));
  check('case card shows my role / stage / money',
    text('.case-card').includes('Found') && text('.case-card').includes('Stage:')
      && text('.case-card').includes('Approved') && text('.case-card').includes('Received'),
    text('.case-card').slice(0, 200));
  check('waiting tab + all tab offered',
    text('#case-tabs').includes('Waiting on me') && text('#case-tabs').includes('All I can see'));

  window.location.hash = '#/cases/1';
  await waitFor(() => $$('.tab-strip button', window.document).length >= 5, 9000, 'workspace tabs');
  check('workspace tab strip (role-hidden tabs)', $$('.tab-strip button', window.document).length >= 5,
    `got ${$$('.tab-strip button', window.document).length}`);
  check('stage progress bar has 8 steps', $$('.stage-pill', window.document).length === 8,
    `got ${$$('.stage-pill', window.document).length}`);
  check('money found/approved/received trio', $$('.case-money', window.document).length >= 1);
  check('role banner explains the view', text('#view').includes('You are viewing as Admin'),
    text('#view').slice(0, 200));
  check('overview explains figures in plain words', text('#view').includes('Money we may be losing'),
    text('#view').slice(0, 200));

  window.location.hash = '#/cases/1/findings';
  await waitFor(() => text('#tab-body').includes('Findings') && $$('table.data tbody tr', window.document).length > 0,
    9000, 'case findings');
  check('case findings tab has rows with sources',
    $$('table.data tbody tr', window.document).length >= 3,
    `got ${$$('table.data tbody tr', window.document).length}`);
  check('found is labelled not recovered', text('#tab-body').includes('found, not recovered'));

  window.location.hash = '#/portfolio';
  await waitFor(() => $$('.kpi', window.document).length >= 6, 9000, 'portfolio');
  check('portfolio shows 6 KPIs max', $$('.kpi', window.document).length === 6,
    `got ${$$('.kpi', window.document).length}`);
  check('portfolio lists cases in a table',
    $$('table.data tbody tr', window.document).length >= 3,
    `got ${$$('table.data tbody tr', window.document).length}`);
  check('portfolio attention section present', text('#view').includes('What needs my attention today') ||
    text('#view').includes('Waiting on me') || text('#view').includes('No cases to show yet'));

  window.location.hash = '#/admin/matrix';
  await waitFor(() => $$('select[data-tab]', window.document).length === 36, 9000, 'access table');
  check('access table editor: 9 tabs x 4 roles',
    $$('select[data-tab]', window.document).length === 36,
    `got ${$$('select[data-tab]', window.document).length}`);
  check('access table explains server enforcement',
    text('#view').includes('server refuses it either way') ||
    text('#view').includes('enforced on the server'),
    text('#view').slice(0, 200));

  console.log('3. Dashboards (6 KPIs max, charts, tables)');
  window.addEventListener('hashchange', () => {
    console.log(`    [probe] hashchange -> ${window.location.hash}`);
  });
  for (const name of ['executive', 'finance', 'operations', 'department', 'data-health']) {
    window.location.hash = '#/dashboards/' + name;
    try {
      await waitFor(() => text('#view').includes(DASH_WORD[name]), 9000, name + ' title');
    } catch (e) {
      console.error('    view was:', JSON.stringify(text('#view').slice(0, 200)));
      console.error('    hash:', window.location.hash, 'errors:', errors.slice(-3));
      throw e;
    }
    await waitFor(() => $$('.kpi', window.document).length > 0 || text('#view').includes('Nothing to show'), 9000, name + ' kpis');
    const kpis = $$('.kpi', window.document).length;
    check(`${name}: has 1-6 KPIs`, kpis >= 1 && kpis <= 6, `(got ${kpis})`);
    if (name !== 'data-health') {
      check(`${name}: trend chart or empty-state`, !!$('svg.trend') || text('#view').includes('No rows'));
    }
    check(`${name}: what-changed or filter hint`, text('#view').includes('What changed') || text('#view').includes('date range'));
  }

  console.log('4. Drill-down evidence');
  window.location.hash = '#/dashboards/finance';
  await waitFor(() => $$('tr[data-evidence]', window.document).length > 0, 9000, 'evidence rows');
  const firstRow = $$('tr[data-evidence]', window.document)[0];
  firstRow.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => !$('#modal-backdrop').hidden && text('#modal').includes('Evidence'), 8000, 'evidence modal');
  check('evidence modal shows source row', text('#modal').includes('Uploaded row'));
  $('#modal').querySelector('.btn-primary').click();

  console.log('5. Data page + dataset detail');
  window.location.hash = '#/data';
  await waitFor(() => text('#view').includes('Datasets'), 9000, 'data page');
  check('upload dropzone present', !!$('#dropzone'));
  check('datasets listed', $$('tr[data-go]', window.document).length >= 3);
  window.location.hash = '#/data/1';
  await waitFor(() => text('#view').includes('Map columns'), 9000, 'dataset detail');
  check('dataset tabs render', $$('.tab', window.document).length === 4);
  // switch to clean tab
  const cleanTab = $$('.tab', window.document).find(t => t.dataset.tab === 'clean');
  cleanTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#ds-tab-panel').includes('Quality checks') || text('#ds-tab-panel').includes('checks'), 9000, 'clean tab');
  check('quality checks tab renders', text('#ds-tab-panel').includes('Rows scanned') || text('#ds-tab-panel').includes('quality'));

  console.log('6. Profile & security');
  window.location.hash = '#/profile';
  await waitFor(() => text('#view').includes('Two-factor'), 9000, 'profile');
  check('password form present', !!$('#pw-form'));
  check('sessions listed', text('#view').includes('Sessions'));
  check('your-access card lists capabilities',
    text('#view').includes('Your access') && text('#view').includes('enforced by the route'));

  console.log('7. Admin pages');
  window.location.hash = '#/admin/users';
  await waitFor(() => text('#view').includes('Users'), 9000, 'admin users');
  check('users table', text('#view').includes('admin@aurora-demo.com'));
  window.location.hash = '#/admin/metrics';
  await waitFor(() => text('#view').includes('Metric definitions'), 9000, 'metrics');
  check('one-definition metrics listed', text('#view').includes('Outstanding'));
  window.location.hash = '#/admin/audit';
  await waitFor(() => text('#view').includes('History of who did what'), 9000, 'audit');
  check('verify button', !!$('#verify-chain'));
  $('#verify-chain').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#verify-result').includes('CHAIN INTACT') || text('#verify-result').includes('TAMPER'), 9000, 'verify result');
  check('audit chain verifies in UI', text('#verify-result').includes('CHAIN INTACT'), text('#verify-result').slice(0, 80));
  window.location.hash = '#/admin/security';
  await waitFor(() => text('#view').includes('Security'), 9000, 'security');
  check('FX rates shown as sample', text('#view').includes('SAMPLE'));

  console.log('8. Findings (Phase 2)');
  window.location.hash = '#/findings';
  await waitFor(() => text('#view').includes('Leakage identified'), 10000, 'findings list');
  check('identified KPI labelled honestly', text('#view').includes('identified, not recovered'));
  check('findings table has rows', $$('tr[data-fid]', window.document).length > 0);
  check('run detection button (admin)', !!$('#run-detection'));
  check('last run shown', text('#view').includes('Last run'));

  // --- detail: explanation, rule, evidence ---
  $$('tr[data-fid]', window.document)[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#view').includes('Why this was found'), 10000, 'finding detail');
  check('plain-language explanation', text('#view').includes('was found') || text('#view').includes('due'));
  check('rule logic shown (code not AI)', text('#view').includes('How the rule works') && text('#view').includes('code, not AI'));
  check('value marked not recovered', text('#view').includes('not approved, not recovered'));
  check('evidence section present', text('#view').includes('Evidence'));
  check('evidence rows rendered', $$('table.data', window.document).length >= 2);

  // --- dismiss flow with reason validation ---
  check('dismiss button (admin)', !!$('#dismiss-btn'));
  $('#dismiss-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => !$('#modal-backdrop').hidden, 5000, 'dismiss modal open');
  check('dismiss modal asks for reason', text('#modal').includes('Reason'));
  $('#dm-ok').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#dm-msg').includes('reason'), 3000, 'reason required');
  check('empty reason rejected', text('#dm-msg').includes('reason'));
  $('#dm-reason').value = 'Smoke test dismissal - restoring right away';
  $('#dm-ok').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#view').includes('Dismissed'), 10000, 'dismissed state');
  check('finding dismissed', text('#view').includes('Dismissed') && !!$('#undismiss-btn'));
  $('#undismiss-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => !!$('#dismiss-btn'), 10000, 'restored');
  check('dismissal reversible (restore works)', !!$('#dismiss-btn'));

  // --- rules catalogue ---
  window.location.hash = '#/findings/rules';
  await waitFor(() => text('#view').includes('Rules & thresholds') && text('#view').includes('executable code'), 10000, 'rules catalogue');
  check('all rules listed', $$('input[data-rule]', window.document).length >= 7);
  check('rule catalogue honest note', text('#view').includes('no model writes'));

  // --- re-run detection (idempotent) ---
  window.location.hash = '#/findings';
  await waitFor(() => !!$('#run-detection'), 10000, 'findings back for rerun');
  $('#run-detection').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#toasts').includes('Detection complete'), 12000, 'run toast');
  check('re-run completes idempotently', text('#toasts').includes('Detection complete'));

  console.log('9. Actions & approvals (Phase 3)');
  window.location.hash = '#/actions';
  await waitFor(() => $('#af-status'), 10000, 'actions shell');
  await waitFor(() => $('#new-action-btn') && $$('a[href^="#/actions/"]', window.document).length > 0,
    12000, 'actions list loaded');
  check('actions headline figures render', $$('.kpi', window.document).length >= 5, `got ${$$('.kpi', window.document).length}`);
  check('actions list has rows', $$('a[href^="#/actions/"]', window.document).length > 0);
  check('propose button for admin', !!$('#new-action-btn'));
  check('workflow explained honestly', text('#view').includes('Nothing is ever executed without approval'));

  // --- seeded awaiting-approval action: admin (not the proposer) may approve ---
  window.location.hash = '#/actions/3';
  await waitFor(() => text('#view').includes('Waiting for approval'), 10000, 'action detail');
  check('waiting-for-approval banner', text('#view').includes('never the person who proposed it'));
  check('approve offered to a different approver', !!$('[data-tr="approve"]'));
  check('timeline rendered', text('#view').includes('Timeline'));
  check('action ledger entries shown', text('#view').includes('Decision Ledger entries'));

  // --- admin creates own action, then cannot self-approve (two-person rule) ---
  window.location.hash = '#/actions';
  await waitFor(() => !!$('#new-action-btn'), 10000, 'actions back');
  $('#new-action-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => !$('#modal-backdrop').hidden && !!$('#ca-title'), 5000, 'create modal');
  check('create modal requires approval flow', text('#modal').includes('needs approval'));
  $('#ca-title').value = 'SMOKE test action (cancelled at the end)';
  $('#ca-ok').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => /#\/actions\/\d+/.test(window.location.hash) && text('#view').includes('Awaiting approval'), 10000, 'new action detail');
  check('new action lands on detail', /#\/actions\/\d+/.test(window.location.hash));
  check('two-person rule blocks self-approval', text('#view').includes('Two-person rule'), text('#view').slice(0, 120));
  check('no approve button for own proposal', !$('[data-tr="approve"]'));
  // cancel it so the demo list stays tidy (reason required)
  check('proposer can cancel own proposal', !!$('[data-tr="cancel"]'));
  $('[data-tr="cancel"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => !!$('#tr-reason'), 5000, 'cancel modal');
  $('#tr-reason').value = 'Smoke test cleanup';
  $('#tr-ok').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#view').includes('Cancelled'), 10000, 'cancelled state');
  check('cancel records reason and state', text('#view').includes('Cancelled'));

  // --- Stakeholder report ---
  window.location.hash = '#/reports';
  await waitFor(() => text('#view').includes('stakeholder report'), 10000, 'report');
  check('three outcomes kept separate', text('#view').includes('Identified leakage') && text('#view').includes('Approved for recovery') && text('#view').includes('Recovered (actual cash)'));
  check('never-merged explanation shown', text('#view').includes('never added together'));
  check('workflow timings rendered', text('#view').includes('Detection → proposal'));
  check('losses prevented tile', text('#view').includes('Losses prevented'));
  check('sources and assumptions listed', text('#view').includes('computed by code from stored rows'));
  check('sample data labelled', text('#view').includes('SAMPLE DATA'));
  check('print/PDF button present', !!$('#rep-print'));

  // --- Decision Ledger tab ---
  $('[data-rtab="ledger"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => $('#reverify') && text('#view').includes('chain verified'), 10000, 'ledger tab');
  check('ledger chain verified badge', text('#view').includes('chain verified'));
  check('ledger rows listed', $$('table.data tbody tr', window.document).length > 0);
  check('verify-now button present', !!$('#reverify'));
  $('#reverify').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#toasts').includes('verified'), 8000, 'verify toast');
  check('re-verify confirms intact chain', text('#toasts').includes('no entry was altered'));

  // --- Phase 4: Ask (chat), Forecast (what-if), Alerts + scheduled emails ---
  console.log('10. Ask, Forecast & Alerts (Phase 4)');
  window.location.hash = '#/ask';
  await waitFor(() => $('#ask-input'), 10000, 'ask page');
  check('ask explains citation model', text('#view').includes('citations') || text('#view').includes('cite'));
  await waitFor(() => $$('#ask-sugs button', window.document).length > 0, 8000, 'ask suggestions');
  check('suggested questions offered', $$('#ask-sugs button', window.document).length >= 3);
  $('#ask-input').value = 'How much is overdue?';
  $('#ask-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => text('#ask-log').includes('Rows used'), 12000, 'chat answer with citations');
  check('answer cites exact rows', $$('#ask-log a.badge', window.document).length > 0);
  check('answer shows server-computed figures', $$('#ask-log .kpi', window.document).length > 0);
  check('answer provenance honest', text('#ask-log').includes('Computed by server code'));

  window.location.hash = '#/forecast';
  await waitFor(() => text('#fc-result').includes('Assumptions'), 15000, 'forecast loaded');
  check('forecast assumptions spelled out', text('#fc-result').includes('least-squares'));
  check('forecast chart rendered', !!$('#fc-result svg.trend'));
  check('forecast labelled as estimate', text('#fc-result').includes('not a receivable'));
  check('forecast week rows present', $$('#fc-result table.data tbody tr', window.document).length >= 4);
  $('#fc-growth').value = '10';
  $('#fc-apply').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#fc-result').includes('growth +10%'), 15000, 'what-if rerun');
  check('what-if scenario applied', text('#fc-result').includes('growth +10%'));

  window.location.hash = '#/alerts';
  await waitFor(() => $$('#alerts-body table.data tbody tr', window.document).length >= 5, 15000, 'alert rules');
  check('five alert rules listed', $$('#alerts-body table.data tbody tr', window.document).length >= 5);
  check('rule status shown (firing or ok)', text('#alerts-body').includes('firing') || text('#alerts-body').includes('ok'));
  check('outbox delivery honest', text('#alerts-body').includes('outbox') && text('#alerts-body').includes('never claimed'));
  check('admin can configure thresholds', $$('[data-save]', window.document).length >= 5);

  // scheduled email: create, run now, verify outbox status "logged", clean up
  $('#sch-name').value = 'SMOKE weekly digest';
  $('#sch-to').value = 'smoke@aurora-demo.com';
  $('#sch-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => text('#alerts-body').includes('SMOKE weekly digest'), 12000, 'schedule created');
  check('schedule created', text('#alerts-body').includes('SMOKE weekly digest'));
  const runBtn = await waitFor(() => $$('[data-run]', window.document)[0] || false, 8000, 'run-now button')
    .catch(() => null);
  check('run-now offered', !!runBtn);
  if (!runBtn) throw new Error('run-now button missing after schedule creation');
  runBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#alerts-body').includes('logged'), 12000, 'digest in outbox');
  check('digest written to outbox as logged (never claimed sent)', text('#alerts-body').includes('logged'));
  window.confirm = () => true; // jsdom has no native confirm dialog
  const delBtn = await waitFor(() => $$('[data-del]', window.document)[0] || false, 8000, 'delete button')
    .catch(() => null);
  if (delBtn) {
    delBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    // schedule row disappears (the outbox entry intentionally survives it)
    await waitFor(() => $$('[data-run]', window.document).length === 0, 8000, 'schedule cleaned up');
    check('smoke schedule cleaned up', $$('[data-run]', window.document).length === 0);
    check('outbox entry survives schedule deletion', text('#alerts-body').includes('SMOKE weekly digest'));
  } else {
    check('smoke schedule cleaned up', false, 'delete button missing');
  }

  console.log('11. Search');
  window.location.hash = '#/home';
  await waitFor(() => text('#view').includes('Decision intelligence'), 8000, 'home again');
  check('home attention present (Phase 2)', $$('.attention', window.document).length > 0);
  check('await-approval attention item (Phase 3)',
    $$('.attention', window.document).some(el => el.textContent.includes('approval')),
    $$('.attention', window.document).map(el => el.textContent.trim().slice(0, 60)).join(' | ').slice(0, 200));
  $('#search-trigger').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => !$('#search-overlay').hidden, 5000, 'search open');
  $('#search-input').value = 'dash';
  $('#search-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => $$('.search-item', window.document).length > 0, 6000, 'search results');
  check('global search returns results', $$('.search-item', window.document).length > 0);
  $('#search-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  console.log('12. Company screening (Phase 5)');
  window.location.hash = '#/screening';
  await waitFor(() => text('#view').includes('Collection-risk ranking'), 9000, 'screening list');
  check('ranking table lists entities', $$('tr[data-entity]', window.document).length >= 3,
    `got ${$$('tr[data-entity]', window.document).length}`);
  check('SCOA ranks first (highest collection risk)',
    ($$('tr[data-entity]', window.document)[0] || {}).textContent?.includes('SCOA Nigeria'),
    ($$('tr[data-entity]', window.document)[0] || {}).textContent);
  check('run screening button offered', !!$('#scr-run'));
  check('money-at-risk headline shown', text('#view').includes('Money at risk'));

  $$('tr[data-entity]', window.document)[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#view').includes('Source lines'), 9000, 'screening detail');
  check('entity detail shows source lines', text('#view').includes('Source lines'));
  check('flags section with source citations', text('#view').includes('Flags on this entity')
    && text('#view').includes('Nairametrics'));
  check('detail keeps to six headline figures', $$('.kpi', window.document).length === 6,
    `got ${$$('.kpi', window.document).length}`);
  check('scenario inputs present', !!$('#sc-slip') && !!$('#sc-loss'));
  check('no finance costs → honest carry-cost fallback',
    text('#view').includes('borrowings or finance costs not in the uploaded data'));
  $('#sc-loss').value = '25';
  $('#sc-loss-run').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => text('#view').includes('x 25%'), 9000, 'loss scenario recompute');
  check('loss scenario recomputes with 25%', text('#view').includes('x 25%'));

  console.log('12b. Home money summary + My cases (Phase 7)');
  window.location.hash = '#/home';
  await waitFor(() => text('#view').includes('Case money'), 9000, 'home money section');
  check('home shows the case-money trio, kept separate',
    text('#view').includes('Identified') && text('#view').includes('Approved')
      && text('#view').includes('Received'),
    text('#view').slice(0, 220));
  check('money section explains identified is not cash',
    text('#view').includes('not yet recovered') && text('#view').includes('kept separate on purpose'));
  check('home headline figures capped at 6',
    $$('.kpi', window.document).length <= 6,
    `got ${$$('.kpi', window.document).length}`);
  check('My cases section with waiting state',
    text('#view').includes('My cases')
      && (text('#view').includes('need your action') || text('#view').includes('No cases waiting on you')));
  check('recent cases listed with links',
    $$('.attention-list a[href^="#/cases/"]', window.document).length >= 1,
    `got ${$$('.attention-list a[href^="#/cases/"]', window.document).length}`);
  check('+ New case offered to admin', text('#view').includes('+ New case'));

  console.log('12b. Admin -> Operations (readiness, jobs, backups, retention)');
  window.location.hash = '#/admin/ops';
  await waitFor(() => $('#ops-readiness'), 12000, 'operations screen');
  check('operations screen shows the readiness table', !!$('#ops-readiness'));
  check('...the job table with a Run now button', $$('#ops-jobs-table [data-job]', window.document).length >= 5);
  check('...the backup panel with a create button', !!$('#ops-backup-now'));
  check('...the retention plan', $$('#ops-retention-table tbody tr', window.document).length >= 8);
  check('...and the erasure form', !!$('#ops-erase'));
  check('the screen never shows a secret value',
    !/APP_ENCRYPTION_KEY=|CRON_SECRET=[a-f0-9]{8}|Bearer\s+[A-Za-z0-9]{20}/.test(text('#view')));

  console.log('12c. Admin invite flow (UI: token shown once, then revocable)');
  window.location.hash = '#/admin/users';
  await waitFor(() => $('#inv-create'), 9000, 'invite form');
  check('invite form present with the honest hand-over note',
    text('#view').includes('deliver it yourself') && text('#view').includes('7 days')
      && text('#view').includes('stored only as a hash'));
  $('#inv-email').value = `smoke-invite-${Date.now()}@aurora-demo.com`;
  $('#inv-role').value = 'analyst';
  $('#inv-create').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => $('#inv-link') && !$('#inv-link').hidden, 9000, 'invite link box');
  const inviteLink = $('#inv-link-input').value;
  check('invite link shown once with a 64-hex #/invite/ token',
    inviteLink.includes('/#/invite/') && inviteLink.split('/#/invite/')[1].length === 64,
    inviteLink.slice(0, 90));
  await waitFor(() => text('#inv-list').includes('pending'), 9000, 'pending invite row');
  check('invite listed as pending', text('#inv-list').includes('pending'));
  const revokeBtn = $('#inv-list [data-revoke]');
  check('revoke offered while pending', !!revokeBtn);
  if (revokeBtn) {
    revokeBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await waitFor(() => text('#inv-list').includes('revoked'), 9000, 'revoked status');
    check('revoked status shown after revoking', text('#inv-list').includes('revoked'));
  }

  console.log('12d. Leaked-password check at the set-time choke point');
  window.location.hash = '#/profile';
  await waitFor(() => $('#pw-form'), 9000, 'profile password form');
  $('#pw-cur').value = 'ChangeMe!2026';
  $('#pw-new').value = 'Password123!';
  $('#pw-new2').value = 'Password123!';
  $('#pw-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => text('#pw-msg').length > 0, 9000, 'password policy message');
  check('change-password rejects a known-breached password',
    text('#pw-msg').includes('data breaches'), text('#pw-msg').slice(0, 220));

  console.log('12e. Styles: 360px safety + the three themes');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  check('welcome 360px media rule exists',
    /@media \(max-width: 420px\)/.test(css) && css.includes('.welcome-cta .btn { width: 100%'));
  check('three themes defined (light, dark, contrast)',
    css.includes('[data-theme="dark"]') && css.includes('[data-theme="contrast"]'));

  console.log('12f. Stakeholder case report (signed in)');
  window.location.hash = '#/cases/1/report';
  await waitFor(() => $('#report'), 9000, 'case report');
  check('case report renders from role-scoped APIs',
    $$('#report .kpi', window.document).length === 6 && text('#report').includes('Case Report'),
    text('#report').slice(0, 140));
  check('case report has findings table + stage track',
    !!$('#report .rstage-track') && $$('#report table.data tbody tr', window.document).length >= 1,
    `rows=${$$('#report table.data tbody tr', window.document).length}`);
  check('case report back-link returns to the workspace',
    text('.report-toolbar').includes('Back to workspace'));

  console.log('13. Logout returns to the public homepage');
  $('#menu-logout').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => $('.welcome-hero h1'), 9000, 'welcome after logout');
  check('logout returns to the public homepage (no app chrome, no login form)',
    !!$('.welcome-hero h1') && $('#app-root').hidden && !$('#login-form'),
    `hero=${!!$('.welcome-hero h1')} appHidden=${String($('#app-root').hidden)}`);
  check('logout takes the phone tab bar away with the session',
    $('#bottom-nav').hidden === true, `hidden=${$('#bottom-nav').hidden}`);

  console.log('13b. Session-timeout message (401 path)');
  // sign back in (from #/login), drop the cookie client-side (session
  // "expired"), then navigate: the route's own fetch hits 401 and must show
  // the message.
  window.location.hash = '#/login';
  await waitFor(() => $('#login-form'), 8000, 'login form for re-login');
  $('#login-email').value = 'admin@aurora-demo.com';
  $('#login-password').value = 'ChangeMe!2026';
  $('#login-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => !$('#app-root').hidden, 9000, 're-login for timeout test');
  delete cookies['dl_session'];
  window.location.hash = '#/findings';
  await waitFor(() => $('#login-form'), 9000, 'login after 401');
  check('401 shows the session-ended message',
    text('.auth-card').includes('Your session ended. Sign in again to continue.'),
    text('.auth-card').slice(0, 220));

  console.log('14. Runtime errors');
  const realErrors = errors.filter(e => !e.includes('Could not parse CSS') && !e.includes('css'));
  check('no JS runtime errors', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 5)));

  console.log(failures ? `\nFAILED: ${failures} check(s)` : '\nALL UI SMOKE CHECKS PASSED');
  process.exit(failures ? 1 : 0);
}

const DASH_WORD = {
  executive: 'Executive', finance: 'Finance', operations: 'Operations',
  department: 'Department', 'data-health': 'Data Health',
};

function $$(sel, doc) { return [...doc.querySelectorAll(sel)]; }

main().catch(e => {
  console.error('SMOKE TEST ERROR:', e.message);
  process.exit(1);
});
