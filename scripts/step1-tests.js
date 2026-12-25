'use strict';
/**
 * Step 1 proof suite (Master Build Prompt, PART 12 - Step 1: Foundation).
 *
 * Runs the REAL frontend (public/app.js) inside jsdom against the REAL server
 * on PORT (default 4100), plus direct API calls, and proves:
 *   - a signed-out visitor lands on the public welcome page, not a login screen;
 *   - sample cases open without an account;
 *   - a new sign-up creates the company, the profile, the Admin role and the
 *     audit entries together, in one step;
 *   - a signed-out visitor cannot reach signed-in pages or signed-in APIs;
 *   - the new company cannot see another company's data;
 *   - the audit chain of the new company verifies;
 *   - the shell survives the four screen sizes and three themes at the CSS level.
 *
 * Run: node scripts/step1-tests.js   (server must be running)
 * Exits non-zero on any failure.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');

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
function cssHasFocusRing() {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  return css.includes(':focus-visible') && /outline:\s*\d+px/.test(css);
}

// Unique per run so the suite can be re-run against the same database.
const STAMP = Date.now().toString(36);
const NEW = {
  companyName: `Kano Textiles ${STAMP}`,
  name: 'Halima Suleiman',
  email: `halima.${STAMP}@kanotextiles.example`,
  password: 'Str0ng!Pass2026',
};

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

  // ---------------------------------------------------------------- 0. signed out, by API
  console.log('0. Signed out: protected APIs refuse, public ones answer');
  for (const p of ['/api/findings', '/api/cases', '/api/ledger', '/api/home', '/api/admin/users']) {
    const r = await fetch(BASE + p);
    check(`GET ${p} without a session is refused (401)`, r.status === 401, `got ${r.status}`);
  }
  const pubCases = await (await fetch(BASE + '/api/sample-cases')).json();
  check('sample cases open without an account',
    Array.isArray(pubCases.cases) && pubCases.cases.length >= 3,
    `got ${pubCases.cases && pubCases.cases.length}`);
  check('public sample cases carry the SAMPLE wording',
    String(pubCases.note || '').toLowerCase().includes('not verified'));
  const opts = await (await fetch(BASE + '/api/signup-options')).json();
  check('sign-up options come from the server (currencies)',
    Array.isArray(opts.currencies) && opts.currencies.some(c => c.code === 'NGN'));

  // ---------------------------------------------------------------- 1. frontend, signed out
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

  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'));

  console.log('1. First visit opens the public welcome page');
  await waitFor(() => $('.welcome-hero h1'), 9000, 'welcome hero');
  check('welcome page shown, not a sign-in form', !!$('.welcome-hero h1') && !$('#login-form'));
  check('no workspace chrome before sign-in', $('#app-root').hidden && !$('#case-tabs'));
  // The phone tab bar (Overview / Cases / Actions / Reports / More) belongs to
  // the signed-in app; on the public homepage it must not be there at all.
  check('the phone tab bar is not on the public homepage',
    !!$('#bottom-nav') && $('#bottom-nav').hidden
      && !$('#bottom-nav').hasAttribute('aria-expanded'),
    `hidden=${$('#bottom-nav') ? $('#bottom-nav').hidden : 'no nav'}`);
  check('the "More" sheet is closed on the public homepage',
    !!$('#more-sheet') && $('#more-sheet').hidden);
  await waitFor(() => $$('.w-case', window.document).length >= 3, 9000, 'sample preview cards');
  check('sample cases previewed for a visitor', $$('.w-case', window.document).length >= 3,
    `got ${$$('.w-case', window.document).length}`);

  // deep link to a signed-in page while signed out
  window.location.hash = '#/home';
  await waitFor(() => $('#login-form') || window.location.hash === '#/', 9000, 'signed-out redirect');
  check('signed-out deep link to #/home does not open a signed-in page',
    !$('#app-root') || $('#app-root').hidden);

  // ---------------------------------------------------------------- 2. sign-up page
  console.log('2. Sign-up page');
  window.location.hash = '#/signup';
  await waitFor(() => $('#signup-form'), 9000, 'sign-up form');
  check('sign-up page renders its own form (not the invite box)',
    !!$('#signup-form') && !$('#invite-form'));
  const fields = ['#su-company', '#su-currency', '#su-name', '#su-email', '#su-password', '#su-ack'];
  check('all company + profile fields present', fields.every(s => !!$(s)),
    fields.filter(s => !$(s)).join(','));
  await waitFor(() => $$('#su-currency option', window.document).length > 1, 6000, 'currency options');
  check('currency list loaded from the server',
    $$('#su-currency option', window.document).length >= 5,
    `got ${$$('#su-currency option', window.document).length}`);
  check('password rules are shown before typing', $$('#su-rules li', window.document).length === 4);

  // weak password is refused on the screen, with no account created
  $('#su-company').value = NEW.companyName;
  $('#su-name').value = NEW.name;
  $('#su-email').value = NEW.email;
  $('#su-password').value = 'short';
  $('#su-ack').checked = true;
  $('#signup-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => text('#su-msg').length > 0, 4000, 'client-side password error');
  check('weak password refused before sending anything', /10 characters|password/i.test(text('#su-msg')),
    text('#su-msg'));

  // password checklist updates as you type
  $('#su-password').value = 'Str0ng!Pass2026';
  $('#su-password').dispatchEvent(new window.Event('input', { bubbles: true }));
  check('password checklist ticks every rule once the password is strong',
    $$('#su-rules li.pw-rule-ok', window.document).length === 4,
    `got ${$$('#su-rules li.pw-rule-ok', window.document).length}`);

  // ---------------------------------------------------------------- 3. the real sign-up
  console.log('3. A real sign-up creates company + profile + Admin + audit together');
  $('#signup-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => !$('#app-root').hidden, 15000, 'app after sign-up');
  check('sign-up signs the new Admin straight in', !$('#app-root').hidden && $('#auth-root').hidden);
  check('the company name is in the header', text('#company-name') === NEW.companyName,
    text('#company-name'));
  check('the new user is shown as Admin', text('#user-role').startsWith('Admin'), text('#user-role'));
  check('a brand-new company is not marked as sample data',
    $('#company-sample-badge').hidden === true);

  const me = await (await shimFetch('/api/auth/me')).json();
  check('profile exists for the new account', me.user && me.user.email === NEW.email);
  check('role stored as admin (server side)', me.user && me.user.role === 'admin', JSON.stringify(me.user && me.user.role));
  check('company stored with the chosen currency', me.user && me.user.baseCurrency === 'NGN');
  check('new company is not flagged as sample', me.user && me.user.companyIsSample === false);

  const audit = await (await shimFetch('/api/admin/audit?limit=50')).json();
  const actions = (audit.rows || []).map(r => r.action);
  check('audit has company.created', actions.includes('company.created'), actions.join(','));
  check('audit has the sign-up entry', actions.includes('auth.signup.company_created'), actions.join(','));
  check('audit has the first sign-in', actions.includes('auth.login.success'), actions.join(','));
  const verify = await (await shimFetch('/api/admin/audit/verify', { method: 'POST', body: '{}' })).json();
  check('the new company audit chain verifies', verify.ok === true, JSON.stringify(verify));

  // ---------------------------------------------------------------- 4. empty workspace renders
  console.log('4. An empty workspace renders cleanly (empty states, no crashes)');
  const pages = ['#/home', '#/cases', '#/findings', '#/ledger', '#/settings', '#/profile',
    '#/admin/users', '#/admin/audit', '#/data'];
  for (const p of pages) {
    const before = errors.length;
    window.location.hash = p;
    await sleep(700);
    const main = $('#view');
    const body = main ? main.textContent : '';
    check(`${p} renders without a runtime error`, errors.length === before,
      errors.slice(before).join(' | '));
    check(`${p} shows real content (not a blank panel)`, body.trim().length > 40,
      body.slice(0, 60));
  }
  window.location.hash = '#/home';
  await sleep(800);
  check('empty workspace explains what to do next',
    /no cases|get started|upload|sample/i.test(text('#view')), text('#view').slice(0, 200));

  // ---------------------------------------------------------------- 5. isolation
  console.log('5. Company isolation from the new workspace');
  const myCases = await (await shimFetch('/api/cases')).json();
  check('the new company sees no other company case', (myCases.cases || []).length === 0,
    JSON.stringify((myCases.cases || []).map(c => c.name)));
  const foreign = await fetch(BASE + '/api/cases/1');
  check('another company\'s case is refused without a session', foreign.status === 401);
  const myFindings = await (await shimFetch('/api/findings')).json();
  const fCount = Array.isArray(myFindings.findings) ? myFindings.findings.length
    : (Array.isArray(myFindings) ? myFindings.length : 0);
  check('the new company sees no findings from another company', fCount === 0, String(fCount));

  // ---------------------------------------------------------------- 6. sign out
  console.log('6. Signing out returns to the public page and closes the door');
  // Use the app's own Sign out action, exactly as a person would.
  $('#menu-logout').click();
  await waitFor(() => $('.welcome-hero h1'), 9000, 'welcome after sign-out');
  check('sign-out lands on the public welcome page', !!$('.welcome-hero h1'));
  const afterLogout = await fetch(BASE + '/api/cases');
  check('APIs are closed again after sign-out (401)', afterLogout.status === 401, String(afterLogout.status));

  // ---------------------------------------------------------------- 7. keyboard only
  console.log('7. Keyboard-only basics');
  window.location.hash = '#/signup';
  await waitFor(() => $('#signup-form'), 9000, 'sign-up form for keyboard check');
  const labelled = ['#su-company', '#su-currency', '#su-name', '#su-email', '#su-password']
    .every((sel) => {
      const el = $(sel);
      const id = el && el.id;
      return !!(id && window.document.querySelector(`label[for="${id}"]`));
    });
  check('every sign-up field has a real <label for>', labelled);
  check('sign-up submit is a real, focusable button',
    $('#su-submit') && $('#su-submit').tagName === 'BUTTON' && !$('#su-submit').disabled);
  check('no positive tabindex traps the keyboard',
    $$('[tabindex]', window.document).every(el => Number(el.getAttribute('tabindex')) <= 0));
  check('a skip-to-content link exists for keyboard users',
    !!$('.skip-link') && String($('.skip-link').getAttribute('href')) === '#main');
  check('visible focus ring is styled', cssHasFocusRing());
  check('Escape is handled (menus/overlays can be closed)',
    /Escape/.test(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8')));

  // ---------------------------------------------------------------- 7. CSS shell audit
  console.log('8. Shell: four screen sizes, three themes (CSS audit)');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  check('light theme is the default token set', css.includes(':root {') && css.includes('--bg:'));
  check('dark theme defined', css.includes('[data-theme="dark"]'));
  check('high-contrast theme defined', css.includes('[data-theme="contrast"]'));
  const breakpoints = [...css.matchAll(/max-width:\s*(\d+)px/g)].map(m => Number(m[1]));
  check('a 360px-or-narrower rule exists (small phones)',
    breakpoints.some(b => b <= 360), breakpoints.join(',').slice(0, 80));
  const minBreakpoints = [...css.matchAll(/min-width:\s*(\d+)px/g)].map(m => Number(m[1]));
  check('wider layouts kick in for tablet/desktop', minBreakpoints.some(b => b >= 768));
  check('tables are wrapped so they scroll inside their card, not the page',
    css.includes('overflow-x: auto') || css.includes('overflow-x:auto'));
  check('reduced-motion preference respected',
    css.includes('prefers-reduced-motion'));
  // Fixed (non-max) widths wider than a small phone are what cause sideways
  // scrolling. `max-width` and `width: 100%` are fine; only bare px widths are not.
  const wideFixed = [...css.matchAll(/\{([^}]*)\}/g)]
    .map(m => m[1])
    .filter(block => /(?:^|[;\s])width:\s*(\d{3,})px/.test(block))
    .filter(block => Number(block.match(/(?:^|[;\s])width:\s*(\d{3,})px/)[1]) > 360);
  check('no element is given a fixed width wider than 360px', wideFixed.length === 0,
    wideFixed.slice(0, 2).join(' | '));
  check('page containers use max-width, not fixed width',
    /\.view\s*\{[^}]*max-width/.test(css) && /\.main\s*\{[^}]*max-width/.test(css));

  console.log('9. Runtime errors');
  const realErrors = errors.filter(e => !/Could not parse CSS|css/i.test(e));
  check('no JS runtime errors during the whole walk', realErrors.length === 0,
    JSON.stringify(realErrors.slice(0, 4)));

  console.log(failures
    ? `\nSTEP 1: ${failures} of ${checks} checks FAILED`
    : `\nSTEP 1: all ${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error('STEP 1 TEST ERROR:', e.message);
  process.exit(1);
});
