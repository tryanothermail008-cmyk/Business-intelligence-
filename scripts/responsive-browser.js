'use strict';
/**
 * Responsive check in a REAL browser.
 *
 * jsdom (used by ui-smoke and ui-tabs-tests) has no CSS engine and no layout,
 * so it can only assert that the rules exist. This script drives a real
 * Chromium: it loads every screen at six viewport sizes and measures what the
 * browser actually laid out - the page width, the element that pokes out of it,
 * the size of every tap target, and the smallest computed font size.
 *
 * Chromium comes from npm, not from the network:
 *   npm i --no-save puppeteer-core @sparticuz/chromium
 * (@sparticuz/chromium ships the binary inside the package; its al2023 libs are
 * unpacked to a temp dir and put on LD_LIBRARY_PATH.)
 *
 * Run: node --experimental-sqlite scripts/responsive-browser.js
 *      SHOTS=1 node ...   also writes JPEG screenshots to docs/screens/
 * Exits non-zero on any failure.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 4351);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = process.env.DATA_DIR || '/tmp/dl-browser';
const SHOTS = process.env.SHOTS === '1';

const VIEWPORTS = [
  { name: 'phone-small 320x640', width: 320, height: 640, mobile: true },
  { name: 'phone 360x740', width: 360, height: 740, mobile: true },
  { name: 'phone-large 414x896', width: 414, height: 896, mobile: true },
  { name: 'tablet 768x1024', width: 768, height: 1024, mobile: true },
  { name: 'laptop 1024x768', width: 1024, height: 768, mobile: false },
  { name: 'desktop 1440x900', width: 1440, height: 900, mobile: false },
];

let failures = 0;
const notes = [];
function check(name, cond, extra = '') {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ server */
async function startServer() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const seed = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'server', 'seed.js')], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: DATA, SEED_QUIET: '1' }, stdio: 'ignore',
  });
  await new Promise((res, rej) => seed.on('exit', (c) => (c === 0 ? res() : rej(new Error('seed failed')))));
  const srv = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: DATA, PORT: String(PORT), NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => { log += d; });
  srv.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return srv; } catch (e) { /* wait */ }
    await sleep(120);
  }
  throw new Error('server did not boot:\n' + log.slice(-800));
}

/* ----------------------------------------------------------- chromium bits */
async function loadChromium() {
  let chromium, puppeteer;
  try {
    chromium = require('@sparticuz/chromium').default || require('@sparticuz/chromium');
    puppeteer = require('puppeteer-core');
  } catch (e) {
    console.error('\nMissing browser packages. Install them with:\n' +
      '  npm i --no-save puppeteer-core @sparticuz/chromium\n' +
      'and run again. (They are not in package.json on purpose: a 74 MB binary\n' +
      'should not be a dependency of the app itself.)\n');
    process.exit(2);
  }
  const libDir = '/tmp/al2023/lib';
  if (!fs.existsSync(path.join(libDir, 'libnss3.so'))) {
    const { inflate } = require('@sparticuz/chromium');
    await inflate(path.join(ROOT, 'node_modules/@sparticuz/chromium/bin/al2023.tar.br'), '/tmp/al2023');
  }
  const exe = await chromium.executablePath();
  const libs = fs.existsSync(libDir) ? `${libDir}:` : '';
  return { puppeteer, exe, libs, args: chromium.args };
}

/* ------------------------------------------------------------- measurement */
// Runs inside the page. Returns what the browser actually laid out.
function measureInPage() {
  const vw = document.documentElement.clientWidth;
  const scrollables = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll)/.test(s.overflowX) && p.scrollWidth > p.clientWidth + 1) return true;
    }
    return false;
  };
  const visible = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const describe = (el) => {
    const cls = (el.className || '').toString().trim().split(/\s+/).slice(0, 2).join('.');
    return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''}`;
  };

  // Overflow to the RIGHT is what makes a phone scroll sideways. An element
  // deliberately parked off the left edge (the skip link, the closed sidebar)
  // does not, so it is not counted.
  const offenders = [];
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const over = r.right - vw;
    if (over > 1.5 && !scrollables(el)) {
      offenders.push({ el: describe(el), over: Math.round(over), w: Math.round(r.width) });
    }
  }
  // keep the worst five distinct selectors
  const seen = new Set();
  const worst = [];
  for (const o of offenders.sort((a, b) => b.over - a.over)) {
    if (seen.has(o.el)) continue;
    seen.add(o.el); worst.push(o);
    if (worst.length === 5) break;
  }

  // smallest computed font size on a text-bearing element
  let tiny = null;
  for (const el of document.querySelectorAll('body *')) {
    const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
    if (!hasText || !visible(el)) continue;
    const fs = parseFloat(getComputedStyle(el).fontSize);
    if (!tiny || fs < tiny.size) tiny = { el: describe(el), size: Math.round(fs * 10) / 10 };
  }

  // Tap targets: the things a thumb is expected to hit. A link inside a
  // sentence is text, not a control (WCAG 2.5.8 exempts inline links), so only
  // controls and navigation links are measured.
  const targets = [];
  const CONTROL = 'button, a.btn, [role=tab], select, textarea, ' +
    'input:not([type=hidden]):not([type=checkbox]):not([type=radio]), ' +
    '.bottom-nav a, .bottom-nav button, .nav-list a, .more-sheet a, .tab, ' +
    '.topbar a, .topbar button, .icon-btn, .search-trigger, .pagination a, .pagination button';
  for (const el of document.querySelectorAll(CONTROL)) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 44 - 0.5 || r.height < 44 - 0.5) {
      targets.push({ el: describe(el), w: Math.round(r.width), h: Math.round(r.height) });
    }
  }
  const uniqTargets = [];
  const tseen = new Set();
  for (const t of targets) {
    if (tseen.has(t.el)) continue;
    tseen.add(t.el); uniqTargets.push(t);
  }

  const buttons = document.querySelectorAll('button:not([disabled]), a.btn').length;
  const tables = document.querySelectorAll('table').length;
  const unwrappedTables = Array.from(document.querySelectorAll('table'))
    .filter((t) => !t.closest('.table-wrap') && !scrollables(t) && !t.classList.contains('data')).length;

  return {
    vw,
    pageWidth: document.documentElement.scrollWidth,
    viewWidth: vw,
    overflow: document.documentElement.scrollWidth - vw,
    worst,
    tiny,
    targets: uniqTargets.slice(0, 6),
    targetCount: targets.length,
    buttons,
    tables,
    unwrappedTables,
    text: (document.querySelector('#view') ? document.querySelector('#view').innerText : '').slice(0, 90).replace(/\s+/g, ' '),
    hash: location.hash,
    h1: (document.querySelector('#view h1, #view h2') || {}).textContent || '',
  };
}

/* ------------------------------------------------------------------- main */
async function main() {
  const srv = await startServer();
  const { puppeteer, exe, libs, args } = await loadChromium();
  const browser = await puppeteer.launch({
    executablePath: exe,
    args: [...args, '--no-sandbox', '--disable-setuid-sandbox', '--font-render-hinting=none'],
    env: { ...process.env, LD_LIBRARY_PATH: libs + (process.env.LD_LIBRARY_PATH || '') },
    headless: true,
    defaultViewport: null,
  });
  const out = [];
  try {
    // --- sign in once with the API so every screen is reachable
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@aurora-demo.com', password: 'ChangeMe!2026' }),
    });
    if (!login.ok) throw new Error('login failed: ' + login.status);
    const setCookie = login.headers.getSetCookie ? login.headers.getSetCookie()[0] : login.headers.get('set-cookie');
    const cookiePair = String(setCookie).split(';')[0];
    const [cName, cVal] = cookiePair.split('=');

    // --- ids for the parameterised routes
    const api = async (p) => {
      const r = await fetch(BASE + p, { headers: { cookie: cookiePair } });
      return r.ok ? r.json() : {};
    };
    const cases = await api('/api/cases');
    const datasets = await api('/api/datasets');
    const findings = await api('/api/findings');
    const actions = await api('/api/actions');
    const screening = await api('/api/screening');
    const idOf = (arr, pick) => {
      const list = Array.isArray(arr) ? arr : (arr.items || arr.rows || arr.cases || arr.datasets || arr.findings || arr.actions || arr.entities || []);
      const first = list[0] || {};
      return pick(first);
    };
    const caseId = idOf(cases, (x) => x.id || x.caseId);
    const dsId = idOf(datasets, (x) => x.id || x.datasetId);
    const fndId = idOf(findings, (x) => x.id || x.findingId);
    const actId = idOf(actions, (x) => x.id || x.actionId);
    const entId = idOf(screening, (x) => x.id || x.entityId || x.key || x.name || x.entity);

    const ROUTES = [
      ['#/home', 'Home'], ['#/cases', 'Cases'], ['#/cases/' + caseId, 'Case workspace'],
      ['#/portfolio', 'Portfolio'], ['#/findings', 'Findings'], ['#/findings/rules', 'Rule catalogue'],
      ['#/findings/' + fndId, 'Finding detail'], ['#/actions', 'Actions'], ['#/actions/' + actId, 'Action detail'],
      ['#/reports', 'Reports'], ['#/dashboards/executive', 'Executive dashboard'],
      ['#/dashboards/finance', 'Finance dashboard'], ['#/dashboards/operations', 'Operations dashboard'],
      ['#/dashboards/department', 'Department dashboard'], ['#/dashboards/data-health', 'Data health'],
      ['#/data', 'Data sources'], ['#/data/' + dsId, 'Dataset detail'], ['#/screening', 'Screening'],
      ['#/screening/' + entId, 'Entity screen'], ['#/ask', 'Ask'], ['#/forecast', 'Forecast'],
      ['#/alerts', 'Alerts'], ['#/connectors', 'Connectors'], ['#/profile', 'Profile & security'],
      ['#/settings', 'Settings'], ['#/admin/users', 'Admin · users'], ['#/admin/metrics', 'Admin · metrics'],
      ['#/admin/audit', 'Admin · audit'], ['#/admin/security', 'Admin · security'],
      ['#/admin/ops', 'Admin · ops'], ['#/admin/connections', 'Admin · connections'],
      ['#/admin/matrix', 'Admin · permissions'],
    ].filter(([h]) => !h.includes('undefined') && !h.endsWith('/'));

    const page = await browser.newPage();
    const jsErrors = [];
    page.on('pageerror', (e) => jsErrors.push(String(e.message).slice(0, 160)));
    page.on('console', (m) => { if (m.type() === 'error') jsErrors.push('console: ' + m.text().slice(0, 160)); });
    await page.setCookie({ name: cName, value: cVal, domain: '127.0.0.1', path: '/' });

    if (SHOTS) fs.mkdirSync(path.join(ROOT, 'docs', 'screens'), { recursive: true });

    console.log('\n0. The browser will actually run the page (CSP-clean markup)');
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const casesSrc = fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8');
    const inlineScript = html.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i);
    check('the page has no inline <script> (the CSP blocks it)', !inlineScript,
      inlineScript ? inlineScript[0].slice(0, 80) : '');
    const inlineHandlers = [
      ...appSrc.matchAll(/\son(?:click|change|input|submit|load|error|keydown|keyup)\s*=/gi),
      ...casesSrc.matchAll(/\son(?:click|change|input|submit|load|error|keydown|keyup)\s*=/gi),
    ];
    check('no inline event handler attributes (script-src-attr is none)', inlineHandlers.length === 0,
      `${inlineHandlers.length} found`);

    console.log('\n1. Every screen at every viewport');
    for (const vp of VIEWPORTS) {
      await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 1, isMobile: vp.mobile, hasTouch: vp.mobile });
      const rows = [];
      for (const [hash, label] of ROUTES) {
        const errsBefore = jsErrors.length;
        await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
        // the router renders asynchronously; wait for the view to fill
        for (let i = 0; i < 60; i++) {
          const ok = await page.evaluate(() => {
            const v = document.querySelector('#view');
            return !!(v && v.innerText.trim().length > 30 && !document.querySelector('.skeleton'));
          });
          if (ok) break;
          await sleep(80);
        }
        await sleep(120);
        const m = await page.evaluate(measureInPage);
        rows.push({ label, hash, ...m });
        if (SHOTS && (vp.width === 360 || vp.width === 1440) && ['#/home', '#/cases', '#/findings', '#/reports', '#/data', '#/admin/security', '#/screening/' + entId, '#/dashboards/executive'].includes(hash)) {
          const f = `docs/screens/${vp.width}-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.jpg`;
          await page.screenshot({ path: path.join(ROOT, f), type: 'jpeg', quality: 62, fullPage: false });
        }
        // A screen that renders nothing at this width is a layout failure, not a pass.
        check(`${vp.name} · ${label}: renders`, m.text.length > 10, `hash=${m.hash} text="${m.text}"`);
        check(`${vp.name} · ${label}: no sideways scroll`, m.overflow <= 1,
          `page ${m.pageWidth}px vs viewport ${m.viewWidth}px — ${m.worst.map((w) => `${w.el} +${w.over}px`).join(', ')}`);
        check(`${vp.name} · ${label}: no JavaScript error`, jsErrors.length === errsBefore, jsErrors.slice(errsBefore, errsBefore + 1).join(' | '));
        if (vp.width <= 768) {
          check(`${vp.name} · ${label}: tap targets are 44px`, m.targetCount === 0,
            `${m.targetCount} under 44px: ${m.targets.map((t) => `${t.el} ${t.w}x${t.h}`).join(', ')}`);
        }
        if (vp.width <= 400) {
          // The wordmark and the badge do not both fit; the badge becomes a dot,
          // so it must still carry its words for a screen reader.
          const disclosed = await page.evaluate(() => {
            const b = document.querySelector('#company-sample-badge');
            if (!b || b.hidden) return true;
            return !!(b.getAttribute('aria-label') || b.getAttribute('title'));
          });
          check(`${vp.name} · ${label}: the sample-data badge keeps its words`, disclosed, 'no aria-label/title');
        }
        check(`${vp.name} · ${label}: no text below 11px`, !m.tiny || m.tiny.size >= 11,
          m.tiny ? `${m.tiny.el} at ${m.tiny.size}px` : '');
        out.push({ viewport: vp.name, width: vp.width, ...m, label });
      }
      const worst = rows.slice().sort((a, b) => b.overflow - a.overflow)[0];
      console.log(`  ${vp.name}: ${rows.length} screens, widest page ${worst.overflow}px over · buttons on screen ${rows.reduce((n, r) => n + r.buttons, 0)} · smallest text ${Math.min(...rows.filter((r) => r.tiny).map((r) => r.tiny.size))}px`);
    }

    console.log('\n2. The phone bar and the menu actually work at 360px');
    await page.setViewport({ width: 360, height: 740, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await sleep(900);
    const bar = await page.evaluate(() => {
      const nav = document.querySelector('#bottom-nav');
      const links = nav ? Array.from(nav.querySelectorAll('a, button')) : [];
      const s = nav ? getComputedStyle(nav) : null;
      return {
        display: s ? s.display : 'none',
        rect: nav ? nav.getBoundingClientRect().height : 0,
        items: links.map((l) => {
          const r = l.getBoundingClientRect();
          return { label: (l.innerText || l.getAttribute('aria-label') || '').trim().slice(0, 14), w: Math.round(r.width), h: Math.round(r.height) };
        }),
      };
    });
    check('the phone bar is visible at 360px', bar.display === 'flex' && bar.rect > 40, `display=${bar.display} h=${bar.rect}`);
    check('every phone-bar item is a 44px target', bar.items.length >= 4 && bar.items.every((i) => i.h >= 44 && i.w >= 44),
      JSON.stringify(bar.items));
    const collapsed = await page.evaluate(() => {
      const sb = document.querySelector('#sidebar');
      return sb ? sb.getBoundingClientRect().right : null;
    });
    check('the sidebar is off-screen at 360px (not squeezing the content)', collapsed !== null && collapsed <= 1, `sidebar right edge ${collapsed}px`);
    const menuOpen = await page.evaluate(async () => {
      const t = document.querySelector('#nav-toggle') || document.querySelector('.nav-toggle');
      if (!t) return { opened: false, why: 'no nav toggle' };
      t.click();
      await new Promise((r) => setTimeout(r, 350));
      const sb = document.querySelector('#sidebar');
      return { opened: sb ? sb.getBoundingClientRect().left >= -1 : false };
    });
    check('the menu button brings the sidebar back', menuOpen.opened, JSON.stringify(menuOpen));

    console.log('\n3. Real touch: nothing is hidden behind the phone bar');
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await sleep(900);
    // Scroll to the very end of the page: with the fixed bar in place, the last
    // control must still be reachable, i.e. the bottom padding must clear it.
    const covered = await page.evaluate(async () => {
      const nav = document.querySelector('#bottom-nav');
      if (!nav) return { hidden: 0, sample: [] };
      window.scrollTo(0, document.body.scrollHeight);
      await new Promise((r) => setTimeout(r, 400));
      const navRect = nav.getBoundingClientRect();
      const bad = [];
      for (const el of document.querySelectorAll('#view a, #view button, #view input, #view select')) {
        const r = el.getBoundingClientRect();
        if (r.height === 0) continue;
        const overlaps = r.bottom > navRect.top + 1 && r.top < navRect.bottom;
        if (overlaps && r.top < window.innerHeight) {
          bad.push({ el: (el.id || el.tagName).toLowerCase(), bottom: Math.round(r.bottom), navTop: Math.round(navRect.top) });
        }
      }
      return { hidden: bad.length, sample: bad.slice(0, 3), scrollY: Math.round(window.scrollY) };
    });
    check('page content is never trapped under the phone bar', covered.hidden === 0, JSON.stringify(covered.sample));

    console.log('\n4. A wide table scrolls inside its own box, not the page');
    await page.goto(BASE + '/#/findings/rules', { waitUntil: 'domcontentloaded' });
    await sleep(1000);
    const tables = await page.evaluate(() => {
      const out = [];
      for (const w of document.querySelectorAll('.table-wrap')) {
        const s = getComputedStyle(w);
        out.push({ scrollable: /(auto|scroll)/.test(s.overflowX), fits: w.scrollWidth <= w.clientWidth + 1 });
      }
      return { wrappers: out, wrapperCount: out.length, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    check('the rule catalogue keeps its width inside the page', tables.pageOverflow <= 1, `page over by ${tables.pageOverflow}px`);
    check('table wrappers exist and scroll rather than wrap',
      tables.wrapperCount > 0 && tables.wrappers.every((t) => t.scrollable), JSON.stringify(tables));

    console.log('\n5. Rotate the phone (740x360) — landscape must not break the layout');
    await page.setViewport({ width: 740, height: 360, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    for (const [hash, label] of [['#/home', 'Home'], ['#/reports', 'Reports'], ['#/admin/security', 'Admin · security']]) {
      await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
      await sleep(900);
      const m = await page.evaluate(measureInPage);
      check(`landscape 740x360 · ${label}: no sideways scroll`, m.overflow <= 1,
        `${m.worst.map((w) => `${w.el} +${w.over}px`).join(', ')}`);
    }
  } finally {
    await browser.close();
    srv.kill('SIGTERM');
  }

  /* ------------------------------------------------------------- the report */
  const byViewport = VIEWPORTS.map((v) => ({ name: v.name, width: v.width, rows: out.filter((r) => r.width === v.width) }));
  const lines = [];
  lines.push('# Responsive report — measured in a real browser', '');
  lines.push('Generated by `scripts/responsive-browser.js` (`npm run test:responsive`): a real');
  lines.push('headless Chromium loads every screen at six viewport sizes and measures the');
  lines.push('rendered boxes. Nothing here is inferred from the stylesheet.', '');
  lines.push(`Run at ${new Date().toISOString()}.`, '');
  lines.push('## The page never scrolls sideways', '');
  lines.push('| Viewport | Screens | Widest page | Smallest text | Tabs/buttons seen |');
  lines.push('|---|---|---|---|---|');
  for (const v of byViewport) {
    const widest = Math.max(...v.rows.map((r) => r.overflow));
    const small = Math.min(...v.rows.filter((r) => r.tiny).map((r) => r.tiny.size));
    const buttons = v.rows.reduce((n, r) => n + r.buttons, 0);
    lines.push(`| ${v.name} | ${v.rows.length} | ${widest <= 1 ? 'fits' : widest + 'px over'} | ${small}px | ${buttons} |`);
  }
  lines.push('');
  lines.push('## Per screen, on a 360px phone', '');
  lines.push('| Screen | Page width | Fits | Smallest text | Tap targets < 44px | Tables | Buttons |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const r of out.filter((x) => x.width === 360)) {
    lines.push(`| ${r.label} | ${r.pageWidth}px | ${r.overflow <= 1 ? 'yes' : '**no**'} | ${r.tiny ? r.tiny.size + 'px' : '–'} | ${r.targetCount} | ${r.tables} | ${r.buttons} |`);
  }
  lines.push('');
  lines.push('## What this does not cover', '');
  lines.push('- **iOS Safari and Android Chrome.** This is Chromium at the given widths with a');
  lines.push('  desktop user agent; `isMobile`/`hasTouch` are emulated, not a real device.');
  lines.push('- **Real fingers.** 44px is a geometric measurement of the box, not a usability test.');
  lines.push('- **Text zoom / 200% zoom and OS font scaling.**');
  lines.push('- **Pixels on a Retina screen** — `deviceScaleFactor` is 1 here.');
  fs.writeFileSync(path.join(ROOT, 'docs', 'RESPONSIVE.md'), lines.join('\n') + '\n');

  console.log(`\n${failures === 0 ? 'RESPONSIVE BROWSER CHECKS OK' : failures + ' FAILED'}`);
  console.log(`report written to docs/RESPONSIVE.md (${out.length} screen/viewport measurements)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('RESPONSIVE TEST ERROR:', e.message); process.exit(1); });
