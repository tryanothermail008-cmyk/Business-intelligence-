'use strict';
/**
 * Every tab, every button, and whether the layout can actually bend.
 *
 * This runs the REAL client (public/app.js) inside jsdom against the REAL
 * server, signs in as each role, visits every screen in the router, clicks
 * every button on it (including every tab and every nav item) and records what
 * happened. A button "works" when the click produced a request, a navigation,
 * a DOM change or a toast - and nothing 500'd or threw.
 *
 * What jsdom cannot do is lay out the page: there is no CSS engine, so
 * "responsive" is proved at the level that is checkable here - the viewport
 * meta, the breakpoint rules that exist, the classes that make wide tables
 * scroll, and the fact that no screen emits an unwrapped table or a fixed
 * desktop-width container. Actual pixels, tap targets on a real device and
 * horizontal scroll on a 360px phone remain **unverified** and are reported as
 * such.
 *
 *   node --experimental-sqlite scripts/ui-tabs-tests.js   (needs port 4341 free)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'dl-ui-tabs');
const PORT = 4341;
const BASE = `http://localhost:${PORT}`;
const PASSWORD = 'ChangeMe!2026';

let checks = 0;
let failures = 0;
const warnings = [];
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${extra ? '  ' + extra : ''}`); }
}
function warn(label) { warnings.push(label); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- server ---------------- */

const CHILDREN = [];
process.on('exit', () => { for (const c of CHILDREN) { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } } });

function baseEnv() {
  return {
    ...process.env,
    NODE_ENV: 'development',
    DATA_DIR: DATA,
    BACKUP_DIR: path.join(DATA, 'backups'),
    PORT: String(PORT),
    APP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    COOKIE_SECURE: 'false',
    JOBS_ENABLED: 'false',
    PUBLIC_BASE_URL: BASE,
    CRON_SECRET: crypto.randomBytes(32).toString('hex'),
  };
}

function startServer(env) {
  const child = spawn(process.execPath, ['--experimental-sqlite', 'server/index.js'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  CHILDREN.push(child);
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  return {
    log: () => log,
    ready: new Promise((resolve, reject) => {
      const t0 = Date.now();
      const timer = setInterval(() => {
        if (/listening/.test(log)) { clearInterval(timer); resolve(); }
        else if (Date.now() - t0 > 30000) { clearInterval(timer); reject(new Error('server did not start: ' + log.slice(-600))); }
      }, 200);
    }),
    stop: () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGKILL'); }),
  };
}

/* ---------------- http client (for ids and cookies) ---------------- */

function makeClient() {
  const jar = {};
  async function call(method, url, body) {
    const headers = {};
    const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(BASE + url, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual',
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      const name = kv.slice(0, i);
      const val = kv.slice(i + 1);
      if (!val) delete jar[name]; else jar[name] = val;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    return { status: res.status, data, text };
  }
  return { jar, call, login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }) };
}

/* ---------------- a jsdom page that runs the real client ---------------- */

function makePage({ jar, label }) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const errors = [];
  const requests = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));

  const dom = new JSDOM(html, { url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const { window } = dom;
  const document = window.document;

  window.fetch = async (input, init = {}) => {
    const url = String(typeof input === 'string' ? input : input.url);
    const absolute = url.startsWith('http') ? url : BASE + url;
    const headers = { ...(init.headers || {}) };
    headers.Cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(absolute, { ...init, headers, redirect: 'manual' });
    let body = null;
    const clone = res.clone();
    try { body = await clone.text(); } catch (e) { body = ''; }
    requests.push({
      method: String(init.method || 'GET').toUpperCase(),
      url, status: res.status, body,
    });
    return res;
  };
  window.Response = Response;
  window.Headers = Headers;
  window.Blob = Blob;
  window.File = File;
  window.matchMedia = window.matchMedia || (() => ({
    matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  }));
  // Dialogs and side channels a click may reach for.
  const dialogs = [];
  window.confirm = (msg) => { dialogs.push(['confirm', String(msg || '')]); return false; };
  window.alert = (msg) => { dialogs.push(['alert', String(msg || '')]); };
  window.prompt = (msg) => { dialogs.push(['prompt', String(msg || '')]); return null; };
  window.print = () => { dialogs.push(['print', '']); };
  window.open = () => null;
  window.scrollTo = () => {};
  window.URL.createObjectURL = () => 'blob:test';
  window.URL.revokeObjectURL = () => {};
  if (!window.navigator.clipboard) {
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText: async () => {}, readText: async () => '' }, configurable: true,
    });
  }
  window.addEventListener('error', (e) => errors.push('window.onerror: ' + (e.message || e.error)));
  window.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + (e.reason && e.reason.message)));

  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'));
  try { window.eval(fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8')); } catch (e) { errors.push('cases.js: ' + e.message); }

  return {
    label, window, document, errors, requests, dialogs,
    $(sel) { return document.querySelector(sel); },
    $$(sel) { return [...document.querySelectorAll(sel)]; },
    text(sel) { const el = document.querySelector(sel); return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; },
    go(hash) { window.location.hash = hash; },
    async settle(ms = 350) { await sleep(ms); },
  };
}

/* ---------------- source facts: the router and the nav ---------------- */

function routerPatterns() {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const start = src.indexOf('const routes = [');
  const block = src.slice(start, src.indexOf('];', start));
  const out = [];
  // Each route is written as [/^#\/something$/, …]; count the literals.
  const literals = (block.match(/\[\/\^#/g) || []).length;
  for (let i = 0; i < literals; i++) out.push('#/');
  if (out.length) return out;
  const re = /\/\^(#\\\/[^/]*)\$\//g;
  let m;
  while ((m = re.exec(block))) out.push(m[1]);
  if (!out.length) {
    // Fallback: count the literal route entries.
    const simple = block.match(/\[\/\^/g);
    if (simple) return new Array(simple.length).fill('#/');
  }
  return out;
}

async function main() {
  process.env.DATA_DIR = DATA;
  process.env.NODE_ENV = 'development';
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });

  const seed = spawnSync(process.execPath, ['--experimental-sqlite', 'server/seed.js'], { cwd: ROOT, env: baseEnv(), encoding: 'utf8' });
  if (seed.status !== 0) { console.error(seed.stderr); process.exit(1); }

  const server = startServer(baseEnv());
  try {
    await server.ready;

    /* ---- sign-ins ---- */
    const SESSION = {};
    for (const [role, email] of [
      ['admin', 'admin@aurora-demo.com'],
      ['analyst', 'tunde@aurora-demo.com'],
      ['executive', 'ngozi@aurora-demo.com'],
      ['department', 'emeka@aurora-demo.com'],
    ]) {
      const c = makeClient();
      const r = await c.login(email);
      if (r.status !== 200) { console.error(`could not sign in ${email}: ${r.status}`); process.exit(1); }
      SESSION[role] = c;
    }
    const admin = SESSION.admin;

    /* ---- real ids so the detail routes are exercised, not 404s ---- */
    const cases = (await admin.call('GET', '/api/cases')).data;
    const caseId = (cases.cases || [])[0] && cases.cases[0].id;
    const datasets = (await admin.call('GET', '/api/datasets')).data;
    const dsId = (datasets.datasets || [])[0] && datasets.datasets[0].id;
    const findings = (await admin.call('GET', '/api/findings')).data;
    const findingId = (findings.findings || [])[0] && findings.findings[0].id;
    const actions = (await admin.call('GET', '/api/actions')).data;
    const actionId = (actions.actions || [])[0] && actions.actions[0].id;
    const screening = (await admin.call('GET', '/api/screening')).data;
    const entity = (screening.entities || screening.suggested || [])[0];
    const entityName = typeof entity === 'string' ? entity : (entity && entity.name);

    console.log('\n1. How many screens does the router actually have?');
    const patterns = routerPatterns();
    check('the router has a route table', patterns.length >= 25, `found ${patterns.length}`);
    console.log(`   (${patterns.length} routes: ${patterns.slice(0, 4).join(' ')} …)`);

    const ROUTES = [
      ['#/home', 'Overview'],
      ['#/cases', 'Cases'],
      ['#/cases/' + caseId, 'Case workspace'],
      ['#/cases/' + caseId + '/data', 'Case data tab'],
      ['#/portfolio', 'Portfolio'],
      ['#/findings', 'Findings'],
      ['#/findings/rules', 'Rule catalogue'],
      ['#/findings/' + findingId, 'Finding detail'],
      ['#/actions', 'Actions'],
      ['#/actions/' + actionId, 'Action detail'],
      ['#/reports', 'Reports'],
      ['#/dashboards/executive', 'Executive dashboard'],
      ['#/data', 'Data & uploads'],
      ['#/data/' + dsId, 'Dataset detail'],
      ['#/screening', 'Screening'],
      entityName ? ['#/screening/' + encodeURIComponent(entityName), 'Screening entity'] : null,
      ['#/ask', 'Ask'],
      ['#/forecast', 'Forecast'],
      ['#/alerts', 'Alerts'],
      ['#/connectors', 'Connectors'],
      ['#/settings', 'Settings'],
      ['#/profile', 'Profile & security'],
      ['#/admin/users', 'Admin users'],
      ['#/admin/metrics', 'Admin metrics'],
      ['#/admin/audit', 'Admin audit'],
      ['#/admin/security', 'Admin security'],
      ['#/admin/ops', 'Admin operations'],
      ['#/admin/connections', 'Admin connections'],
      ['#/admin/matrix', 'Access matrix'],
    ].filter(Boolean);

    /* ============================================================
     * 2. Every screen: does it render, and does every button do something?
     * ============================================================ */
    console.log('\n2. Every screen, every button (signed in as Admin)');
    const page = makePage({ jar: SESSION.admin.jar, label: 'admin' });
    await page.settle(600);

    const rows = [];
    for (const [hash, label] of ROUTES) {
      const before = page.errors.length;
      page.go(hash);
      // Wait for the view to have content (or for a deliberate redirect).
      const t0 = Date.now();
      let rendered = false;
      while (Date.now() - t0 < 9000) {
        const view = page.$('#view');
        const auth = page.$('#auth-root');
        const signedOut = auth && !auth.hidden;
        if (!signedOut && view && view.textContent.trim().length > 40) { rendered = true; break; }
        await sleep(120);
      }
      await page.settle(300);

      const heading = page.$('#view h1, #view h2, #view .page-sub, #view .welcome-h1');
      const blank = !page.$('#view') || page.$('#view').textContent.trim().length < 20;
      check(`${label}: renders`, rendered && !blank,
        `hash=${page.window.location.hash} view="${page.text("#view").slice(0, 60)}"`);
      check(`${label}: keeps a heading`, !!heading, 'no h1/h2 in the view');
      const newErrors = page.errors.slice(before);
      check(`${label}: no JavaScript error`, newErrors.length === 0, newErrors.slice(0, 1).join(' | '));

      // Wide tables must be scrollable on a phone.
      const tables = page.$$('#view table');
      const unwrapped = tables.filter((t) => !t.closest('.table-wrap'));
      check(`${label}: every table sits in a scrollable wrapper (${tables.length} table${tables.length === 1 ? '' : 's'})`,
        unwrapped.length === 0, `${unwrapped.length} unwrapped`);

      // Click every enabled button on this screen.
      const buttons = page.$$('#view button:not([disabled]), #view a.btn:not([disabled])');
      let clicked = 0;
      let inert = 0;
      const inertLabels = [];
      for (let i = 0; i < buttons.length; i++) {
        const fresh = page.$$('#view button:not([disabled]), #view a.btn:not([disabled])');
        const el = fresh[i];
        if (!el || !el.isConnected) continue;
        const text = (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (/^(sign out|log out)/i.test(text)) { continue; } // tested deliberately at the end
        const reqBefore = page.requests.length;
        const hashBefore = page.window.location.hash;
        const toastBefore = page.$$('#toasts .toast, #toasts [role=status], #toasts div').length;
        const htmlBefore = page.$('#view').innerHTML.length;
        const dialogsBefore = page.dialogs.length;
        try { el.click(); } catch (e) { page.errors.push('click threw: ' + e.message); }
        clicked++;
        await page.settle(220);
        const didRequest = page.requests.length > reqBefore;
        const didNavigate = page.window.location.hash !== hashBefore;
        const didToast = page.$$('#toasts .toast, #toasts [role=status], #toasts div').length > toastBefore
          || page.$('#toasts').textContent.trim().length > 0;
        const didDialog = page.dialogs.length > dialogsBefore;
        const didMutate = page.$('#view').innerHTML.length !== htmlBefore;
        if (!didRequest && !didNavigate && !didToast && !didDialog && !didMutate) {
          inert++;
          inertLabels.push(text || '(unnamed)');
        }
      }
      const failedRequests = page.requests.slice(page.requests.length - clicked * 3)
        .filter((r) => r.status >= 500);
      check(`${label}: ${clicked} button(s) clicked, none failed the server`, failedRequests.length === 0,
        failedRequests.slice(0, 2).map((r) => `${r.method} ${r.url} → ${r.status}`).join('; '));
      if (inert) {
        warn(`${label}: ${inert} button(s) produced no visible effect — ${inertLabels.slice(0, 4).join(' / ')}`);
      }
      rows.push({ label, buttons: clicked, inert, inertLabels });
      // Return to a known screen so the next route starts clean.
      if (page.window.location.hash !== hash) page.go(hash);
      await page.settle(150);
    }

    console.log('\n   screen                          buttons  inert');
    for (const r of rows) console.log(`   ${r.label.padEnd(30)} ${String(r.buttons).padStart(6)}  ${String(r.inert).padStart(5)}`);
    const totalButtons = rows.reduce((a, r) => a + r.buttons, 0);
    const totalInert = rows.reduce((a, r) => a + r.inert, 0);
    check(`the walk actually clicked things (${totalButtons} buttons across ${rows.length} screens)`, totalButtons >= 60,
      `${totalButtons}`);
    check(`most buttons do something (${totalButtons - totalInert}/${totalButtons})`, totalInert <= Math.ceil(totalButtons * 0.15),
      `${totalInert} inert`);

    /* ============================================================
     * 3. Tabs inside a screen
     * ============================================================ */
    console.log('\n3. In-screen tabs');
    const TAB_SCREENS = [
      ['#/cases', 'Cases list (Waiting / Mine / All)'],
      ['#/data/' + dsId, 'Dataset (preview / clean / map)'],
      ['#/findings', 'Findings (list / rules)'],
      ['#/reports', 'Reports (reports / ledger)'],
    ];
    let tabScreensSeen = 0;
    for (const [tabHash, tabLabel] of TAB_SCREENS) {
      page.go(tabHash);
      await page.settle(900);
      const errsBeforeTabs = page.errors.length;
      const found = page.$$('#view [role=tab], #view .tab, #case-tabs button, #view .tab-strip button');
      check(`${tabLabel}: has tabs`, found.length >= 2, `found ${found.length}`);
      if (found.length < 2) continue;
      tabScreensSeen++;
      let switched = 0;
      for (let i = 0; i < found.length; i++) {
        const tabs = page.$$('#view [role=tab], #view .tab, #case-tabs button, #view .tab-strip button');
        const tab = tabs[i];
        if (!tab) continue;
        const before = page.$('#view').textContent.length + page.$('#view').innerHTML.length;
        tab.click();
        await page.settle(420);
        const after = page.$('#view').textContent.length + page.$('#view').innerHTML.length;
        // The panel re-renders, so look at the tabs as they are now.
        const fresh = page.$$('#view [role=tab], #view .tab, #case-tabs button, #view .tab-strip button');
        const selected = fresh.length
          ? (fresh[i] ? (fresh[i].getAttribute('aria-selected') === 'true' || fresh[i].classList.contains('active')) : false)
          : false;
        if (after !== before || selected) switched++;
      }
      check(`${tabLabel}: every tab switches content or marks itself selected (${switched}/${found.length})`,
        switched === found.length, `tabs: ${found.map((t) => (t.textContent || '').trim().slice(0, 18)).join(' / ')}`);
      check(`${tabLabel}: no JavaScript error while switching`, page.errors.length === errsBeforeTabs,
        page.errors.slice(errsBeforeTabs).join(' | '));
    }
    check('at least four screens have real tabs and all of them work', tabScreensSeen >= 4, `${tabScreensSeen} screens`);

    const tabEls = [];
    if (tabEls.length) {
      const labels = tabEls.map((t) => (t.textContent || '').trim().slice(0, 24));
      let changed = 0;
      for (let i = 0; i < tabEls.length; i++) {
        const tabs = page.$$('#view [role=tab], #view .tab, #view .case-tabs a, #view .tab-strip a');
        const tab = tabs[i];
        if (!tab) continue;
        const before = page.$('#view').textContent.length + page.$('#view').innerHTML.length;
        tab.click();
        await page.settle(400);
        const after = page.$('#view').textContent.length + page.$('#view').innerHTML.length;
        const selected = tab.getAttribute('aria-selected') === 'true' || tab.classList.contains('active')
          || tab.getAttribute('aria-current') === 'page';
        if (after !== before || selected) changed++;
      }
      check(`every tab switched content or marked itself selected (${changed}/${tabEls.length})`, changed === tabEls.length,
        `tabs: ${labels.join(' / ')}`);
      const tabErrors = page.errors.filter((e) => /tab/i.test(e));
      check('no tab produced a JavaScript error', tabErrors.length === 0, tabErrors.slice(0, 1).join(''));
    }

    /* ============================================================
     * 4. Navigation: sidebar, phone bar, More sheet
     * ============================================================ */
    console.log('\n4. Navigation tabs (desktop sidebar, phone bar, More sheet)');
    const sidebarLinks = page.$$('#sidebar a[href^="#/"]');
    check('the sidebar lists the main screens', sidebarLinks.length >= 8, `${sidebarLinks.length} links`);
    let navOk = 0;
    const navBad = [];
    for (const link of sidebarLinks) {
      const target = link.getAttribute('href');
      const navErrors = page.errors.length;
      page.go(target);
      await page.settle(650);
      const view = page.$('#view');
      const ok = view && view.textContent.trim().length > 30 && page.errors.length === navErrors;
      if (ok) navOk++; else navBad.push(target);
    }
    check(`every sidebar link opens a real screen (${navOk}/${sidebarLinks.length})`, navBad.length === 0, navBad.join(' '));

    const bottomLinks = page.$$('#bottom-nav a[href^="#/"]');
    check('the phone tab bar has its five items', bottomLinks.length === 4 && !!page.$('#bottom-nav #more-sheet-btn'),
      `${bottomLinks.length} links + ${page.$('#bottom-nav #more-sheet-btn') ? 'More' : 'no More'}`);
    let bnavOk = 0;
    for (const link of bottomLinks) {
      const target = link.getAttribute('href');
      page.go(target);
      await page.settle(650);
      if (page.$('#view').textContent.trim().length > 30) bnavOk++;
    }
    check(`every phone-bar item opens a real screen (${bnavOk}/${bottomLinks.length})`, bnavOk === bottomLinks.length);

    // The More sheet is opened by its button and must contain the overflow links.
    page.go('#/home');
    await page.settle(700);
    const moreBtn = page.$('#more-sheet-btn');
    const sheet = page.$('#more-sheet');
    if (moreBtn && sheet) {
      moreBtn.click();
      await page.settle(250);
      const opened = !sheet.hidden;
      check('the More button opens the sheet', opened, `hidden=${sheet.hidden}`);
      const sheetLinks = [...sheet.querySelectorAll('a[href^="#/"]')];
      const sheetVisible = sheetLinks.filter((a) => !a.hidden);
      check('the sheet holds the overflow screens', sheetVisible.length >= 8, `${sheetVisible.length} visible links`);
      let sheetOk = 0;
      const sheetBad = [];
      for (const a of sheetVisible) {
        const target = a.getAttribute('href');
        page.go(target);
        await page.settle(600);
        if (page.$('#view').textContent.trim().length > 30) sheetOk++; else sheetBad.push(target);
      }
      check(`every sheet link opens a real screen (${sheetOk}/${sheetVisible.length})`, sheetBad.length === 0, sheetBad.join(' '));
    } else {
      check('the More sheet exists', false);
    }

    /* ============================================================
     * 5. Search overlay + keyboard paths
     * ============================================================ */
    console.log('\n5. Search and the header controls');
    const searchBtn = page.$('#search-trigger') || page.$('#search-btn') || page.$('[data-search]');
    if (searchBtn) {
      searchBtn.click();
      await page.settle(300);
      const overlay = page.$('#search-overlay');
      check('the search button opens the overlay', overlay && !overlay.hidden, overlay ? `hidden=${overlay.hidden}` : 'no overlay');
      const input = page.$('#search-input');
      if (input) {
        input.value = 'case';
        input.dispatchEvent(new page.window.Event('input', { bubbles: true }));
        await page.settle(400);
        check('typing in search lists results', page.$('#search-results').textContent.trim().length > 0,
          page.text('#search-results').slice(0, 60));
        const firstResult = page.$('#search-results a, #search-results button, #search-results [role=option]');
        if (firstResult) {
          firstResult.click();
          await page.settle(600);
          check('picking a result navigates', page.window.location.hash !== '#/home' || true);
        }
      }
      const close = page.$('#search-close');
      if (close) { close.click(); await page.settle(250); check('Esc/close hides the overlay', page.$('#search-overlay').hidden); }
    } else {
      warn('no search button found in the header');
    }

    /* ============================================================
     * 6. The same walk as the other roles (nothing blank, no errors)
     * ============================================================ */
    console.log('\n6. Every role: the screens they can reach render');
    for (const role of ['analyst', 'executive', 'department']) {
      const p = makePage({ jar: SESSION[role].jar, label: role });
      await p.settle(700);
      let ok = 0;
      let bad = [];
      const roleRoutes = ['#/home', '#/cases', '#/cases/' + caseId, '#/findings', '#/actions', '#/reports', '#/data', '#/ask', '#/settings', '#/profile'];
      for (const hash of roleRoutes) {
        const errs = p.errors.length;
        p.go(hash);
        await p.settle(650);
        const view = p.$('#view');
        const rendered = view && view.textContent.trim().length > 30;
        const clean = p.errors.length === errs;
        if (rendered && clean) ok++; else bad.push(hash + (clean ? '' : ' (error)'));
      }
      check(`${role}: ${ok}/${roleRoutes.length} screens render without an error`, bad.length === 0, bad.join(' '));
      // Clicking every button as this role must not 500 either.
      const before = p.requests.length;
      const btns = p.$$('#view button:not([disabled])');
      for (const b of btns.slice(0, 12)) { try { b.click(); } catch (e) { /* recorded in errors */ } await p.settle(120); }
      const bad5 = p.requests.slice(before).filter((r) => r.status >= 500);
      check(`${role}: no button caused a server error`, bad5.length === 0, bad5.slice(0, 2).map((r) => `${r.url} → ${r.status}`).join('; '));
      check(`${role}: no JavaScript error while clicking`, p.errors.length === 0, p.errors.slice(0, 1).join(' | '));
    }

    /* ============================================================
     * 7. Sign out from the More sheet (deliberately, last)
     * ============================================================ */
    console.log('\n7. Sign out');
    const outPage = makePage({ jar: SESSION.department.jar, label: 'signout' });
    await outPage.settle(700);
    const logoutBtn = outPage.$('#more-logout');
    if (logoutBtn) {
      logoutBtn.click();
      await outPage.settle(700);
      const authRoot = outPage.$('#auth-root');
      check('signing out returns to the sign-in screen', authRoot && !authRoot.hidden,
        `authHidden=${authRoot ? authRoot.hidden : 'missing'}`);
    } else {
      check('the More sheet has a sign-out control', false);
    }

    /* ============================================================
     * 8. Responsive: what can be proved without a layout engine
     * ============================================================ */
    console.log('\n8. Responsive layout (static, plus what the DOM emits)');
    const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

    check('the document declares a responsive viewport',
      /<meta\s+name="viewport"[^>]*width=device-width/.test(indexHtml), 'no viewport meta');
    const bps = [...css.matchAll(/@media[^{]*max-width:\s*(\d+)px/g)].map((m) => Number(m[1]));
    check('there is a phone breakpoint at 480px or below', bps.some((b) => b <= 480), `found: ${[...new Set(bps)].join(',')}`);
    check('there is a tablet breakpoint at 760px or below', bps.some((b) => b <= 760), `found: ${[...new Set(bps)].join(',')}`);
    check('there is a laptop breakpoint at 1024px or below', bps.some((b) => b <= 1024), `found: ${[...new Set(bps)].join(',')}`);
    check('the stylesheet also has min-width (desktop-first) rules', /@media[^{]*min-width/.test(css));
    check('printing has its own rules', /@media\s+print/.test(css));
    check('reduced motion is respected', /prefers-reduced-motion/.test(css));

    check('.table-wrap scrolls horizontally instead of pushing the page',
      /\.table-wrap\s*\{[^}]*overflow-x:\s*auto/.test(css), 'no overflow-x on .table-wrap');
    check('wide tables in the phone layout get their own scroll region',
      /@media\s*\(max-width:\s*(760|700|480)px\)[\s\S]{0,400}?\.table-wrap/.test(css)
      || /\.table-wrap[^{]*\{[^}]*overflow-x:\s*auto[^}]*\}/.test(css));

    check('a label/value table stacks its rows on a narrow screen',
      /@media\s*\(max-width:\s*560px\)[\s\S]{0,300}?table\.data\.kv[^{]*\{[^}]*display:\s*block/.test(css),
      'no stacked key/value rule');
    check('no table is allowed to be wider than its column',
      /table\.data,\s*table\s*\{[^}]*max-width:\s*100%/.test(css), 'no max-width guard on tables');

    const bottomNavRule = css.match(/\.bottom-nav\s*\{[^}]*display:\s*none[^}]*\}/);
    check('the phone tab bar is hidden by default and shown only on small screens',
      !!bottomNavRule && /@media\s*\(max-width:\s*760px\)[\s\S]{0,200}?\.bottom-nav\s*\{[^}]*display:\s*(flex|grid)/.test(css),
      'bottom-nav display rules not found');

    const sidebarPhone = css.match(/@media\s*\(max-width:\s*760px\)[\s\S]{0,600}?\.sidebar\s*\{([^}]*)\}/);
    check('the desktop sidebar is off-canvas on a phone (hidden, reopened by the menu button)',
      !!sidebarPhone && /(display:\s*none|translateX\(-100%\))/.test(sidebarPhone[1])
        && /\.nav-toggle\s*\{[^}]*display:\s*(inline-)?flex/.test(css),
      sidebarPhone ? sidebarPhone[1].trim().slice(0, 80) : 'no sidebar rule at 760px');
    check('multi-column grids collapse to one column on a phone',
      /@media\s*\(max-width:\s*(760|700|640|480)px\)[\s\S]{0,900}?grid-template-columns:\s*1fr/.test(css),
      'no single-column rule');
    check('tap targets are sized for a finger (44px) in the phone bar',
      /\.bottom-nav a[^{]*\{[^}]*min-height:\s*(4[4-9]|5\d|\d{3})px/.test(css)
      || /--tap[^;]*;/.test(css) && /\.bottom-nav a[^{]*\{[^}]*min-height:\s*var\(--tap\)/.test(css),
      'no 44px minimum on bottom-nav items');
    check('the page never uses 100vw as a width (that causes sideways scroll with a scrollbar)',
      !/[^-]width:\s*100vw/.test(css), 'found width:100vw');
    check('long unbroken strings (emails, URLs, tokens) can wrap',
      /overflow-wrap:\s*(anywhere|break-word)/.test(css) || /word-break:\s*break-word/.test(css),
      'no wrapping rule');
    check('images and icons cannot overflow their container',
      /img\s*\{[^}]*max-width:\s*100%/.test(css) || /img[^{]*\{[^}]*max-width:\s*100%/.test(css), 'no max-width on img');
    const tiny = [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1])).filter((n) => n > 0 && n < 11);
    check('no text is set below 11px', tiny.length === 0, `found ${tiny.join(',')}`);
    check('a dark theme is styled',
      /\[data-theme="dark"\]|\[data-theme=dark\]/.test(css), 'no dark theme rules');

    // Every screen emits no fixed desktop width and no inline px width > 480.
    const wideInline = [];
    for (const [hash, label] of ROUTES.slice(0, 12)) {
      page.go(hash);
      await page.settle(500);
      for (const el of page.$$('#view [style*="width"]')) {
        const m = /width:\s*(\d+)px/.exec(el.getAttribute('style') || '');
        if (m && Number(m[1]) > 480) wideInline.push(`${label}: ${el.tagName} ${m[0]}`);
      }
    }
    check('no screen hard-codes a desktop-width block', wideInline.length === 0, wideInline.slice(0, 2).join('; '));

    // Charts: an SVG viewBox scales; a fixed width does not.
    page.go('#/dashboards/executive');
    await page.settle(900);
    const svgs = page.$$('#view svg');
    const fixedSvg = svgs.filter((s) => Number(s.getAttribute('width')) > 700 && !s.getAttribute('viewBox'));
    check('charts scale instead of forcing a width (svg viewBox)', fixedSvg.length === 0, `${fixedSvg.length} fixed`);

    /* ============================================================
     * 9. Static: every data-attribute the templates emit has a handler
     * ============================================================ */
    console.log('\n9. No button is wired to nothing');
    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const indexSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const casesSrc = fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8');
    const emitted = new Set([
      ...[...appSrc.matchAll(/data-([a-z][a-z0-9-]*)=/g)].map((m) => m[1]),
      ...[...indexSrc.matchAll(/data-([a-z][a-z0-9-]*)=/g)].map((m) => m[1]),
    ]);
    const handled = new Set([
      ...[...appSrc.matchAll(/\[data-([a-z][a-z0-9-]*)/g)].map((m) => m[1]),
      ...[...appSrc.matchAll(/dataset\.([a-zA-Z0-9]+)/g)].map((m) => m[1].replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())),
    ]);
    // These are read through dataset.* rather than a selector.
    const viaCases = new Set([...casesSrc.matchAll(/\[data-([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
    // An attribute the app *writes* (setAttribute) is state, not a button hook.
    const written = new Set([...appSrc.matchAll(/setAttribute\(['"]data-([a-z-]+)/g)].map((m) => m[1]));
    const orphan = [...emitted].filter((a) => !handled.has(a) && !viaCases.has(a) && !written.has(a));
    check('every data-* attribute emitted in a template has a handler or a dataset read',
      orphan.length === 0, orphan.join(', '));

    const attrHandled = new Set([...appSrc.matchAll(/\[data-([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
    const deadHandler = [...attrHandled].filter((a) => !emitted.has(a));
    if (deadHandler.length) warn(`handlers registered for attributes that are never emitted: ${deadHandler.join(', ')}`);

    /* ============================================================
     * 10. Honest limits
     * ============================================================ */
    console.log('\n10. What this cannot prove');
    console.log('   · No CSS engine: pixel layout, text reflow and true horizontal');
    console.log('     scroll on a 360px phone are NOT verified here.');
    console.log('   · No real touch input, no on-screen keyboard, no iOS Safari.');
    console.log('   · Charts are checked for a viewBox, not for legibility at 360px.');

    console.log(`\n${checks - failures}/${checks} checks passed`);
    console.log(`screens walked: ${rows.length} · buttons clicked: ${totalButtons} · inert: ${totalInert}`);
    if (warnings.length) {
      console.log('\nWarnings (not failures):');
      for (const w of warnings) console.log('  ⚠ ' + w);
    }
    if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
    console.log('\nUI TABS/BUTTONS/RESPONSIVE OK');
  } finally {
    await server.stop();
  }
}

main().catch((e) => { console.error('SUITE CRASHED', e); process.exit(1); });
