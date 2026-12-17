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
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  window.eval(appJs);

  console.log('1. Login screen');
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

  console.log('7. Admin pages');
  window.location.hash = '#/admin/users';
  await waitFor(() => text('#view').includes('Users'), 9000, 'admin users');
  check('users table', text('#view').includes('admin@aurora-demo.com'));
  window.location.hash = '#/admin/metrics';
  await waitFor(() => text('#view').includes('Metric definitions'), 9000, 'metrics');
  check('one-definition metrics listed', text('#view').includes('Outstanding'));
  window.location.hash = '#/admin/audit';
  await waitFor(() => text('#view').includes('Audit log'), 9000, 'audit');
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

  console.log('9. Search');
  window.location.hash = '#/home';
  await waitFor(() => text('#view').includes('Attention'), 8000, 'home again');
  check('home attention present (Phase 2)', $$('.attention', window.document).length > 0);
  $('#search-trigger').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => !$('#search-overlay').hidden, 5000, 'search open');
  $('#search-input').value = 'dash';
  $('#search-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => $$('.search-item', window.document).length > 0, 6000, 'search results');
  check('global search returns results', $$('.search-item', window.document).length > 0);
  $('#search-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  console.log('10. Logout');
  $('#menu-logout').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await waitFor(() => $('#login-form'), 8000, 'login after logout');
  check('logout returns to login', !!$('#login-form'));

  console.log('11. Runtime errors');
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
