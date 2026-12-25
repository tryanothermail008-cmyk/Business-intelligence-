'use strict';
/**
 * Step 2 proof suite (Master Build Prompt, PART 12 — Step 2: Case list).
 *
 * Proves, against the real server and the real frontend in jsdom:
 *   - every case row carries what the spec asks for: name, sector, stage,
 *     owner, people involved, last activity, the three amounts (identified /
 *     approved / received kept separate) and a "waiting on you" state;
 *   - search and the stage / sector / owner / "waiting on me" filters run on
 *     the server and cannot reach a case you may not see;
 *   - the three sample cases are labelled SAMPLE and each has a team and a
 *     per-case access table (9 tabs × 4 roles);
 *   - "Switch test user" works in sample mode and is refused outside it;
 *   - "+ New case" creates a real case with sector and owner, and it appears
 *     in the list; roles that may not create are refused.
 *
 * Run: node scripts/step2-tests.js   (server must be running, DB seeded)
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

// A tiny cookie-aware client the API checks can share.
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
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data };
  }
  return {
    cookies, call,
    login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }),
  };
}

async function main() {
  const stamp = Date.now().toString(36).slice(-5);

  // ---------------------------------------------------------------- 0. API: row shape
  console.log('0. Every case row carries what the screen must show');
  const admin = makeClient();
  const login = await admin.login('admin@aurora-demo.com');
  check('admin signs in', login.status === 200, String(login.status));

  const list = await admin.call('GET', '/api/cases?tab=all');
  check('case list answers 200', list.status === 200, String(list.status));
  const rows = (list.data && list.data.cases) || [];
  check('the three sample cases are listed', rows.length >= 3, String(rows.length));
  const sampleRows = rows.filter(r => r.sample);
  check('each sample case is labelled SAMPLE', sampleRows.length >= 3
    && sampleRows.every(r => /^SAMPLE:/.test(String(r.sampleLabel))),
    JSON.stringify(sampleRows.map(r => r.sampleLabel)));
  // The three seeded cases are the ones the spec names; other cases may exist
  // because earlier suites create their own.
  const seededNames = ['Work done but not yet billed', 'Customers owe more than a year of sales',
    'One large customer pays slowly'];
  const seeded = sampleRows.filter(r => seededNames.includes(r.name));
  check('the three seeded sample cases are present', seeded.length === 3,
    JSON.stringify(sampleRows.map(r => r.name)));
  const needed = ['name', 'sector', 'stage', 'owner', 'people', 'lastActivity',
    'moneyAtRisk', 'moneyApproved', 'moneyReceived', 'waiting'];
  const missing = needed.filter(k => !(k in (rows[0] || {})));
  check('row has name, sector, stage, owner, people, last activity, three amounts, waiting',
    missing.length === 0, 'missing: ' + missing.join(','));
  check('owner is a real person with a name',
    rows.every(r => r.owner && r.owner.name), JSON.stringify(rows.map(r => r.owner)));
  check('people involved are listed with their case role',
    rows.every(r => Array.isArray(r.people) && r.people.length >= 1
      && r.people.every(p => p.name && p.caseRolePlain)),
    JSON.stringify(rows[0] && rows[0].people));
  check('last activity has a plain-language label and a time',
    rows.every(r => r.lastActivity && r.lastActivity.at && r.lastActivity.label
      && !/_/.test(r.lastActivity.label)),
    JSON.stringify(rows[0] && rows[0].lastActivity));
  check('sector is shown on the three seeded sample cases',
    seeded.every(r => !!r.sector), JSON.stringify(seeded.map(r => ({ n: r.name, s: r.sector }))));
  check('identified / approved / received are separate fields',
    rows.every(r => ['moneyAtRisk', 'moneyApproved', 'moneyReceived']
      .every(k => typeof r[k] === 'number')));
  check('nothing is presented as received on the seeded sample cases',
    seeded.every(r => r.moneyReceived === 0),
    JSON.stringify(seeded.map(r => r.moneyReceived)));

  // ---------------------------------------------------------------- 1. filters
  console.log('1. Search and filters run on the server');
  const f = list.data.filters || {};
  check('filter options come from the server', Array.isArray(f.stages) && Array.isArray(f.sectors)
    && Array.isArray(f.owners), JSON.stringify(f).slice(0, 120));
  check('filter options include the sample sectors',
    (f.sectors || []).includes('Power generation') && (f.sectors || []).includes('Technology services'),
    JSON.stringify(f.sectors));

  const byStage = await admin.call('GET', '/api/cases?tab=all&stage=' + encodeURIComponent('Findings'));
  check('filter by stage narrows the list',
    byStage.status === 200 && byStage.data.cases.length >= 1
      && byStage.data.cases.every(c => c.stage === 'Findings'),
    JSON.stringify(byStage.data.cases.map(c => c.stage)));

  const bySector = await admin.call('GET', '/api/cases?tab=all&sector=' + encodeURIComponent('Power generation'));
  check('filter by sector narrows the list',
    bySector.data.cases.length >= 1 && bySector.data.cases.every(c => c.sector === 'Power generation'),
    JSON.stringify(bySector.data.cases.map(c => c.sector)));

  const ownerId = rows[0].owner.id;
  const byOwner = await admin.call('GET', '/api/cases?tab=all&owner=' + ownerId);
  check('filter by owner narrows the list',
    byOwner.data.cases.length >= 1 && byOwner.data.cases.every(c => c.owner.id === ownerId),
    JSON.stringify(byOwner.data.cases.map(c => c.owner && c.owner.name)));

  const adminMe = await admin.call('GET', '/api/auth/me');
  const byMe = await admin.call('GET', '/api/cases?tab=all&owner=me');
  check('"owner = me" only returns cases you own',
    byMe.status === 200 && byMe.data.cases.every(c => c.owner.id === adminMe.data.user.id),
    JSON.stringify(byMe.data.cases.map(c => c.owner && c.owner.name)));

  const byQ = await admin.call('GET', '/api/cases?tab=all&q=billed');
  check('search matches the case name', byQ.data.cases.length === 1
    && /billed/i.test(byQ.data.cases[0].name), JSON.stringify(byQ.data.cases.map(c => c.name)));

  const waiting = await admin.call('GET', '/api/cases?tab=all&waiting=1');
  check('"waiting on me" filter only returns cases waiting on you',
    waiting.status === 200 && waiting.data.cases.every(c => c.waiting.waiting),
    JSON.stringify(waiting.data.cases.map(c => c.waiting)));

  const countsFollow = await admin.call('GET', '/api/cases?tab=all&sector=Nonsense');
  check('a filter that matches nothing answers 200 with an empty list',
    countsFollow.status === 200 && countsFollow.data.cases.length === 0
      && countsFollow.data.counts.all === 0);
  check('unknown filter values are ignored, not fatal',
    (await admin.call('GET', '/api/cases?tab=all&stage=%7B%27x%27%7D&owner=abc')).status === 200);

  // ---------------------------------------------------------------- 2. isolation of filters
  console.log('2. Filters never reach another company\'s cases');
  const zenith = makeClient();
  await zenith.login('admin@zenith-demo.com');
  const zList = await zenith.call('GET', '/api/cases?tab=all');
  const zIds = (zList.data.cases || []).map(c => c.id);
  check('the second company sees none of the first company\'s cases',
    !zIds.some(id => rows.some(r => r.id === id)) && zList.status === 200,
    JSON.stringify(zIds));
  const zSector = await zenith.call('GET', '/api/cases?tab=all&sector=' + encodeURIComponent('Power generation'));
  check('filtering by a sector used by the other company leaks nothing',
    zSector.data.cases.every(c => c.sector === 'Power generation' && !rows.some(r => r.id === c.id)));
  const zForeign = await zenith.call('GET', '/api/cases/' + rows[0].id);
  check('another company cannot open the case by id', zForeign.status === 404, String(zForeign.status));

  // ---------------------------------------------------------------- 3. teams + access table
  console.log('3. Teams and the per-case access table');
  for (const r of seeded) {
    const detail = await admin.call('GET', '/api/cases/' + r.id);
    check(`“${r.name.slice(0, 34)}” has a team of 3+ people`,
      detail.status === 200 && detail.data.members.length >= 3,
      JSON.stringify((detail.data.members || []).length));
    check(`“${r.name.slice(0, 34)}” carries the 9-tab access table for my role`,
      detail.data.levels && ['overview', 'data', 'findings', 'analysis', 'actions',
        'ledger', 'team', 'activity', 'report'].every(t => t in detail.data.levels),
      JSON.stringify(Object.keys(detail.data.levels || {})));
    check(`“${r.name.slice(0, 34)}” shows the three amounts separately`,
      detail.data.stats && 'found' in detail.data.stats
        && 'approved' in detail.data.stats && 'received' in detail.data.stats);
  }
  const matrix = await admin.call('GET', '/api/cases/matrix');
  check('access table is server-defined: 9 tabs × 4 roles',
    matrix.status === 200 && matrix.data.tabs.length === 9
      && Object.keys(matrix.data.default).length === 9
      && Object.values(matrix.data.default).every(row => Object.keys(row).length === 4),
    JSON.stringify(matrix.data && matrix.data.tabs));

  // ---------------------------------------------------------------- 4. test-user switch
  console.log('4. "Switch test user" in sample mode');
  const switchable = await admin.call('GET', '/api/cases/switchable');
  check('sample mode lists test users to switch into',
    switchable.status === 200 && switchable.data.users.length >= 2,
    JSON.stringify(switchable.data && switchable.data.users.length));
  // The demo tenants are sample companies too, so stand up a genuinely real one
  // through the sign-up flow and check the switch is refused there.
  const real = makeClient();
  const su = await real.call('POST', '/api/auth/signup', {
    companyName: `Step 2 Real Co ${stamp}`,
    name: 'Test Owner',
    email: `owner.${stamp}@step2.example`,
    password: 'Str0ng!Pass2026',
    currency: 'NGN',
  });
  check('a real (non-sample) company can be stood up for the check', su.status === 201,
    `got ${su.status} ${JSON.stringify(su.data)}`);
  const rSwitch = await real.call('GET', '/api/cases/switchable');
  check('a real (non-sample) company is refused the test-user switch',
    rSwitch.status === 403, `got ${rSwitch.status} ${JSON.stringify(rSwitch.data)}`);
  check('a brand-new real company starts with an empty case list',
    (await real.call('GET', '/api/cases?tab=all')).data.cases.length === 0);
  const analyst = makeClient();
  await analyst.login('analyst@aurora-demo.com');
  const aSwitch = await analyst.call('GET', '/api/cases/switchable');
  check('a non-admin is refused the test-user switch', aSwitch.status === 403,
    `got ${aSwitch.status}`);

  const target = switchable.data.users.find(u => u.email === 'ops@aurora-demo.com')
    || switchable.data.users[0];
  const switched = await admin.call('POST', '/api/cases/switch-user', { userId: target.id });
  check('switching really changes the session', switched.status === 200);
  const meAsTarget = await admin.call('GET', '/api/auth/me');
  check('you now act as the chosen person',
    meAsTarget.data.user.email === target.email,
    JSON.stringify(meAsTarget.data.user && meAsTarget.data.user.email));
  check('the API reports the switch so the UI can offer "switch back"',
    !!(meAsTarget.data.viewingAs), JSON.stringify(meAsTarget.data.viewingAs));
  const back = await admin.call('POST', '/api/cases/switch-back', {});
  check('"switch back" restores you', back.status === 200
    && (await admin.call('GET', '/api/auth/me')).data.user.email === 'admin@aurora-demo.com');

  // ---------------------------------------------------------------- 5. create a case
  console.log('5. "+ New case" creates a real case (sector + owner)');
  check('an analyst may create a case', (await analyst.call('GET', '/api/cases?tab=all')).data.canCreate === true);
  const exec = makeClient();
  await exec.login('exec@aurora-demo.com');
  const execList = await exec.call('GET', '/api/cases?tab=all');
  check('an executive is told they may not create', execList.data.canCreate === false);
  check('an executive is refused by the server if they try anyway',
    (await exec.call('POST', '/api/cases', { name: 'Should not exist', sector: 'Telecoms' })).status === 403);

  const created = await analyst.call('POST', '/api/cases', {
    name: `Collections review ${stamp}`,
    summary: 'Created by the Step 2 suite to prove the new-case flow.',
    sector: 'Logistics',
    ownerUserId: 6,
    dueDate: '2027-03-01',
  });
  check('the case is created (201)', created.status === 201, JSON.stringify(created.data));
  const newId = created.data && created.data.id;

  const after = await analyst.call('GET', '/api/cases?tab=all&sector=Logistics');
  const mine = (after.data.cases || []).find(c => c.id === newId);
  check('the new case appears in the list under its sector', !!mine, JSON.stringify(after.data.cases.map(c => c.name)));
  check('the new case stores the chosen owner (not the creator)', mine.owner && mine.owner.id === 6,
    JSON.stringify(mine && mine.owner));
  check('the new case starts at Draft with no invented money',
    mine.stage === 'Draft' && mine.moneyAtRisk === 0 && mine.moneyApproved === 0 && mine.moneyReceived === 0,
    JSON.stringify({ stage: mine.stage, f: mine.moneyAtRisk, a: mine.moneyApproved, r: mine.moneyReceived }));
  check('a case created in a sample-mode company is still labelled SAMPLE',
    mine.sample === true && /^SAMPLE:/.test(String(mine.sampleLabel)),
    JSON.stringify(mine.sampleLabel));
  check('an analyst may not read the audit log (403)',
    (await analyst.call('GET', '/api/admin/audit')).status === 403);
  const adminAudit = await admin.call('GET', '/api/admin/audit?limit=50');
  check('the new case has an audit entry',
    (adminAudit.data.rows || []).some(r => r.action === 'case.created' && String(r.entity_id) === String(newId)),
    JSON.stringify((adminAudit.data.rows || []).slice(0, 3).map(r => r.action)));
  const badOwner = await analyst.call('POST', '/api/cases',
    { name: 'Owner from another company', ownerUserId: 999999 });
  check('an owner outside your company is refused', badOwner.status === 400, String(badOwner.status));

  // ---------------------------------------------------------------- 6. the screen itself
  console.log('6. The case list screen (real frontend in jsdom)');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8'), {
    url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc,
  });
  const { window } = dom;
  const ui = makeClient();
  await ui.login('admin@aurora-demo.com');
  window.fetch = async (url, opts = {}) => {
    const u = String(url).startsWith('http') ? String(url) : BASE + String(url);
    const headers = { ...(opts.headers || {}) };
    const ck = Object.entries(ui.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    const res = await fetch(u, { ...opts, headers, redirect: 'manual' });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      ui.cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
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
  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8'));

  await waitFor(() => !$('#app-root').hidden, 9000, 'signed-in shell');
  window.location.hash = '#/cases?tab=all';
  await waitFor(() => $$('.case-card', window.document).length >= 3, 9000, 'case cards');

  check('case cards render', $$('.case-card', window.document).length >= 3);
  const firstCard = $('.case-card');
  const cardText = firstCard ? firstCard.textContent : '';
  check('card shows the case name', !!firstCard && firstCard.querySelector('h3').textContent.length > 3);
  check('card shows the stage', /Stage:/.test(cardText), cardText.slice(0, 120));
  check('card shows the owner', /Owner:/.test(cardText), cardText.slice(0, 160));
  check('card shows who is involved', /\d+ (person|people)/.test(cardText), cardText.slice(0, 200));
  check('card shows the last activity', /Last activity:/.test(cardText), cardText.slice(0, 220));
  check('cards show the sector',
    $$('.case-card', window.document).some(c =>
      /Power generation|Technology services|Vehicles and equipment/.test(c.textContent)),
    $$('.case-card', window.document).map(c => c.textContent.slice(0, 60)).join(' | '));
  check('card keeps the three amounts separate',
    /Found/.test(cardText) && /Approved/.test(cardText) && /Received/.test(cardText));
  check('sample cards carry the SAMPLE tag', /SAMPLE/.test(text('#case-list')));

  check('filter bar offers stage, sector, owner and waiting-on-me',
    !!$('#case-stage') && !!$('#case-sector') && !!$('#case-owner') && !!$('#case-waiting'));
  check('stage dropdown is filled from the server',
    $$('#case-stage option', window.document).length >= 3,
    String($$('#case-stage option', window.document).length));
  check('sector dropdown is filled from the server',
    $$('#case-sector option', window.document).length >= 3,
    String($$('#case-sector option', window.document).length));
  check('owner dropdown lists real people',
    $$('#case-owner option', window.document).length >= 3,
    String($$('#case-owner option', window.document).length));

  // apply a sector filter through the real control
  const sectorSel = $('#case-sector');
  sectorSel.value = 'Power generation';
  sectorSel.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => $$('.case-card', window.document).length === 1
    && /Power generation/.test(text('#case-list')), 9000, 'sector-filtered list');
  check('choosing a sector narrows the list to that sector',
    $$('.case-card', window.document).length === 1);
  check('the screen says which filters are on',
    /1 filter on/.test(text('#case-filter-note')), text('#case-filter-note'));

  $('#case-clear').click();
  await waitFor(() => $$('.case-card', window.document).length >= 3, 9000, 'cleared filters');
  check('"Clear filters" brings every case back', $$('.case-card', window.document).length >= 3);

  // waiting-on-me toggle through the real control
  $('#case-waiting').checked = true;
  $('#case-waiting').dispatchEvent(new window.Event('change', { bubbles: true }));
  await sleep(900);
  check('the waiting-on-me toggle filters through the server (no crash)',
    /Waiting on me|waiting on me/i.test(text('#view')));

  // the switcher is offered in sample mode
  window.location.hash = '#/cases?tab=all';
  await sleep(700);
  check('"Switch test user" is offered to an admin in sample mode',
    $('#menu-switch-user') && $('#menu-switch-user').hidden === false);

  // "+ New case" reaches the wizard with the new fields
  const newBtn = $('#new-case-btn');
  check('"+ New case" is offered to this admin', !!newBtn && newBtn.hidden === false);
  window.location.hash = '#/cases/new';
  await waitFor(() => !!$('#w-name'), 9000, 'wizard step 1');
  check('wizard asks for the sector as well as the name', !!$('#w-sector'));
  $('#w-name').value = `Step 2 UI case ${stamp}`;
  $('#w-name').dispatchEvent(new window.Event('input', { bubbles: true }));
  $('#w-sector').value = 'Telecoms';
  $('#w-sector').dispatchEvent(new window.Event('input', { bubbles: true }));
  $('#wiz-next').click();
  await waitFor(() => !!$('#w-team'), 9000, 'wizard step 2');
  check('wizard step 2 asks who owns the case', !!$('#w-owner'));
  $('#wiz-next').click();
  await waitFor(() => !!$('#w-checks'), 9000, 'wizard step 3');
  $('#wiz-next').click();
  await waitFor(() => /Review|Create case/.test(text('#view')), 9000, 'wizard step 4');
  check('the review step shows the sector and the owner',
    /Telecoms/.test(text('#view')) && /Owner:/.test(text('#view')), text('#view').slice(0, 200));
  $('#wiz-next').click();
  await waitFor(() => /#\/cases\/\d+/.test(window.location.hash), 12000, 'case created from the UI');
  const createdId = Number(window.location.hash.match(/#\/cases\/(\d+)/)[1]);
  check('the UI creates the case and opens it', createdId > 0);

  window.location.hash = '#/cases?tab=all&sector=Telecoms';
  await waitFor(() => $$('.case-card', window.document).length >= 1, 9000, 'UI-created case in list');
  check('the case created in the UI is findable by its sector',
    /Step 2 UI case/.test(text('#case-list')), text('#case-list').slice(0, 160));
  check('the UI-created case shows an owner and a last activity',
    /Owner:/.test(text('#case-list')) && /Last activity:/.test(text('#case-list')));

  console.log('7. Runtime errors');
  const realErrors = errors.filter(e => !/Could not parse CSS|css/i.test(e));
  check('no JS runtime errors during the whole walk', realErrors.length === 0,
    JSON.stringify(realErrors.slice(0, 4)));

  console.log(failures
    ? `\nSTEP 2: ${failures} of ${checks} checks FAILED`
    : `\nSTEP 2: all ${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error('STEP 2 TEST ERROR:', e.message);
  process.exit(1);
});
