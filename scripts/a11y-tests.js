'use strict';
/**
 * Accessibility audit (Phase 8.2 of TODO.md).
 *
 * axe-core (MPL-2.0) runs inside the real frontend in jsdom, against the real
 * API, on the screens people actually use. The bar is deliberately simple and
 * strict: **no serious or critical violations** on any screen. Minor/moderate
 * findings are printed so they can be worked through, but do not fail the run.
 *
 * What jsdom cannot judge is stated plainly rather than skipped silently:
 * colour contrast and anything that needs layout or a real paint engine is
 * disabled in the axe config below, and docs/TESTING.md says so. Those rules
 * need a browser (Playwright), which cannot be installed in this environment.
 *
 * Run: npm run test:a11y   (the app must be running on port 4100)
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const BASE = `http://localhost:${process.env.PORT || 4100}`;
const PASSWORD = 'ChangeMe!2026';

let checks = 0;
let failures = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient(base = BASE) {
  const cookies = {};
  async function call(method, url, body) {
    const headers = {};
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + url, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual',
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      const name = kv.slice(0, i);
      const val = kv.slice(i + 1);
      if (!val) delete cookies[name]; else cookies[name] = val;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data };
  }
  return { cookies, call, login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }) };
}

async function makePage(cookies, hash = '') {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const vc = new VirtualConsole();
  const errors = [];
  vc.on('jsdomError', (e) => errors.push(e.message));
  const dom = new JSDOM(html, { url: `${BASE}/${hash}`, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const { window } = dom;
  if (hash) { try { window.location.hash = hash; } catch (e) { /* ignore */ } }
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const absolute = url.startsWith('http') ? url : BASE + url;
    const headers = { ...(init.headers || {}) };
    headers.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    return fetch(absolute, { ...init, headers });
  };
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {}; window.print = () => {}; window.confirm = () => true;
  for (const f of ['i18n.js', 'app.js', 'cases.js']) {
    window.eval(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'));
  }
  // axe-core, evaluated inside the page so it sees the same DOM.
  window.eval(fs.readFileSync(require.resolve('axe-core'), 'utf8'));
  return { window, doc: window.document, errors };
}

const SCREENS = [
  ['#/login (signed out)', null],
  ['#/home', '#/home'],
  ['#/cases', '#/cases'],
  ['#/findings', '#/findings'],
  ['#/data', '#/data'],
  ['#/profile', '#/profile'],
  ['#/admin/users', '#/admin/users'],
  ['#/admin/ops (Operations)', '#/admin/ops'],
  ['#/admin/connections (Connections)', '#/admin/connections'],
  ['#/admin/security', '#/admin/security'],
  ['#/settings', '#/settings'],
];

async function axeOn(page) {
  const config = {
    // jsdom has no layout or paint: contrast and hit-target rules cannot be
    // judged here and are checked in a browser instead (documented, not hidden).
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] },
    rules: {
      'color-contrast': { enabled: false },
      'landmark-one-main': { enabled: true },
      'region': { enabled: true },
    },
  };
  return page.window.axe.run(page.doc, config);
}

async function main() {
  // Signed-out screen first.
  const anon = makeClient();
  const loginPage = await makePage(anon.cookies, '#/login');
  await sleep(1500);
  const loginRes = await axeOn(loginPage);
  const loginBad = loginRes.violations.filter((v) => ['serious', 'critical'].includes(v.impact));
  check('the sign-in screen has no serious accessibility violations', loginBad.length === 0,
    loginBad.map((v) => `${v.id}(${v.nodes.length})`).join(', '));

  const admin = makeClient();
  const auth = await admin.login('admin@aurora-demo.com');
  check('an Admin can sign in for the audit', auth.status === 200);

  let seriousTotal = 0;
  for (const [label, hash] of SCREENS) {
    if (!hash) continue;
    const page = await makePage(admin.cookies, hash);
    await sleep(hash === '#/admin/ops' ? 2600 : 1800);
    const res = await axeOn(page);
    const serious = res.violations.filter((v) => ['serious', 'critical'].includes(v.impact));
    const moderate = res.violations.filter((v) => ['minor', 'moderate'].includes(v.impact));
    seriousTotal += serious.length;
    check(`${label}: no serious or critical violations`, serious.length === 0,
      serious.map((v) => `${v.id} (${v.impact}): ${(v.nodes[0] && v.nodes[0].target) || ''}`).join(' | '));
    if (moderate.length) {
      console.log(`      ${moderate.length} minor/moderate: ` + moderate.map((v) => v.id).slice(0, 8).join(', '));
    }
    page.window.close();
  }

  // A few structural guarantees axe expresses as rules; state them explicitly.
  const home = await makePage(admin.cookies, '#/home');
  await sleep(1800);
  const doc = home.doc;
  check('the page declares its language', !!doc.documentElement.getAttribute('lang'));
  check('there is exactly one <h1> on the landing screen', doc.querySelectorAll('h1').length === 1,
    String(doc.querySelectorAll('h1').length));
  check('every image carries alt text', Array.from(doc.querySelectorAll('img')).every((i) => i.hasAttribute('alt')));
  check('interactive controls are reachable by keyboard (no tabindex=-1 on buttons)',
    Array.from(doc.querySelectorAll('button')).every((b) => b.getAttribute('tabindex') !== '-1'));
  check('the skip link exists for keyboard users', !!doc.querySelector('a.skip-link, .skip-link'));
  home.window.close();

  console.log(`\n${checks - failures}/${checks} checks passed  (${seriousTotal} serious violations across ${SCREENS.length - 1} screens)`);
  if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
}

main().catch((e) => { console.error('A11Y SUITE CRASHED:', e); process.exit(2); });
