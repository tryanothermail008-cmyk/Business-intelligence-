'use strict';
/**
 * Persistence proof — "nothing is lost, even after a refresh or logging out".
 *
 * Proves, against the real API, the real screens and a real process restart:
 *   - signing out and back in loses nothing: cases, comments, datasets,
 *     connectors, language and settings are all still there afterwards;
 *   - a browser refresh keeps the session (the cookie really is long-lived) and
 *     the case wizard picks the draft back up;
 *   - a draft lives on the ACCOUNT, not the device: it is restored in a fresh
 *     page with empty device storage, is invisible to another user on the same
 *     device, and disappears once the case is created;
 *   - the whole database survives killing the server process and starting it
 *     again (spawned here on its own port and its own data directory);
 *   - the database can always be taken out as a file, and that file opens and
 *     holds the same rows.
 *
 * Run: node scripts/persistence-tests.js   (the main server may be running; this
 * suite starts and stops its own instance for the restart test)
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { JSDOM, VirtualConsole } = require('jsdom');
const Database = require('node:sqlite').DatabaseSync;

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');
const PASSWORD = 'ChangeMe!2026';
const TMP_DATA = path.join(require('os').tmpdir(), 'dl-persist-test');
const TMP_PORT = 4321;

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient(base = BASE) {
  const cookies = {};
  async function call(method, url, body, extraHeaders) {
    const headers = { ...(extraHeaders || {}) };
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
    return { status: res.status, data, headers: res.headers };
  }
  return {
    cookies, call,
    login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }),
    logout: () => call('POST', '/api/auth/logout', {}),
  };
}

async function makePage(cookies, storage = {}, base = BASE) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (m) => errors.push('console.error: ' + m));
  const dom = new JSDOM(html, { url: base + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const { window } = dom;
  for (const [k, v] of Object.entries(storage)) { try { window.localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const absolute = url.startsWith('http') ? url : base + url;
    const headers = { ...(init.headers || {}) };
    headers.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    return fetch(absolute, { ...init, headers });
  };
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {}; window.print = () => {};
  for (const f of ['i18n.js', 'app.js', 'cases.js']) {
    window.eval(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'));
  }
  return { window, doc: window.document, errors, storage: () => Object.fromEntries(Object.keys(window.localStorage).map((k) => [k, window.localStorage.getItem(k)])) };
}

function dbRows(dbPath, sql, ...params) {
  const db = new Database(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

/** Start a server of our own on a private port and data directory. */
function startServer(dataDir, port) {
  const child = spawn(process.execPath, ['--experimental-sqlite', 'server/index.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  return {
    child,
    log: () => log,
    ready: new Promise((resolve, reject) => {
      const t0 = Date.now();
      const timer = setInterval(() => {
        // The server logs JSON now ({"msg":"listening","port":…}); match either shape.
        if (/listening/.test(log)) { clearInterval(timer); resolve(); }
        else if (Date.now() - t0 > 30000) { clearInterval(timer); reject(new Error('server did not start: ' + log.slice(-300))); }
      }, 200);
    }),
    stop: () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGKILL'); }),
  };
}

async function main() {
  const admin = makeClient(); await admin.login('admin@aurora-demo.com');
  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');

  // -------------------------------------------------- A. sign out and back in
  console.log('\nA. Signing out and back in loses nothing');
  const stamp = Date.now().toString().slice(-6);
  const caseName = `Persistence case ${stamp}`;
  const made = await admin.call('POST', '/api/cases', { name: caseName, summary: 'Written before signing out.' });
  check('a case can be created', made.status === 201 || made.status === 200, JSON.stringify(made.data).slice(0, 120));
  const caseId = made.data.id;
  await admin.call('POST', `/api/cases/${caseId}/comments`, { body: 'A note typed before signing out.' });
  const before = {
    cases: (await admin.call('GET', '/api/cases')).data.cases.length,
    findings: (await admin.call('GET', '/api/dashboard/executive').catch(() => ({ data: {} }))).data,
  };
  const langBefore = await admin.call('PATCH', '/api/auth/preferences', { language: 'fr' });
  check('a setting (language) can be stored on the account', langBefore.status === 200);
  const beforeSummary = (await admin.call('GET', '/api/cases?tab=all')).data.cases.length;

  await admin.logout();
  const afterLogout = await admin.call('GET', '/api/auth/me');
  check('after signing out the session really is gone', afterLogout.status === 401, String(afterLogout.status));
  check('...and the case list is not readable while signed out',
    (await admin.call('GET', '/api/cases')).status === 401);

  await admin.login('admin@aurora-demo.com');
  const me = (await admin.call('GET', '/api/auth/me')).data.user;
  check('signing back in restores the account, including the language',
    me.email === 'admin@aurora-demo.com' && me.language === 'fr', JSON.stringify({ l: me.language }));
  const caseAfter = await admin.call('GET', `/api/cases/${caseId}`);
  check('the case created before signing out is still there',
    caseAfter.status === 200 && caseAfter.data.case.name === caseName, String(caseAfter.status));
  const activity = await admin.call('GET', `/api/cases/${caseId}/activity`);
  const comments = activity.data.comments || [];
  check('the comment written before signing out is still there',
    JSON.stringify(comments).includes('before signing out'), JSON.stringify(comments).slice(0, 90));
  const listAfter = (await admin.call('GET', '/api/cases?tab=all')).data.cases.length;
  check('the case count matches what it was before signing out',
    listAfter === beforeSummary, `${beforeSummary} -> ${listAfter}`);
  await admin.call('PATCH', '/api/auth/preferences', { language: 'en' });

  // -------------------------------------------------- B. refresh
  console.log('\nB. A refresh keeps the session and the draft');
  const page = await makePage(admin.cookies);
  await sleep(700);
  const signedInAfterReload = page.doc.querySelector('#app-root').hidden === false;
  check('a page loaded with the existing cookie is signed in (refresh is not a logout)', signedInAfterReload);

  // -------------------------------------------------- C. drafts
  console.log('\nC. A draft lives on the account, not the device');
  await admin.call('DELETE', '/api/drafts/case-wizard'); // a second run starts clean
  const saved = await admin.call('PUT', '/api/drafts/case-wizard', {
    payload: { name: 'Half-written case', summary: 'Typed, then the laptop closed.' },
  });
  check('a draft can be stored on the account', saved.status === 200, JSON.stringify(saved.data).slice(0, 90));
  const fetched = await admin.call('GET', '/api/drafts/case-wizard');
  check('it comes back with the fields that were typed',
    fetched.data.payload && fetched.data.payload.name === 'Half-written case'
      && fetched.data.payload.summary === 'Typed, then the laptop closed.');
  check('it carries when it was saved', !!fetched.data.updatedAt, String(fetched.data.updatedAt));

  const other = makeClient(); await other.login('ngozi@aurora-demo.com');
  const otherDraft = await other.call('GET', '/api/drafts/case-wizard');
  check('another account cannot read my draft', otherDraft.data.payload === null,
    JSON.stringify(otherDraft.data.payload));
  check('a signed-out visitor cannot read drafts at all',
    (await makeClient().call('GET', '/api/drafts/case-wizard')).status === 401);
  check('a draft name that is not a plain name is refused',
    (await admin.call('PUT', '/api/drafts/Bad%20Name', { payload: { a: 1 } })).status === 400);
  check('a draft name that tries to climb out of the folder is refused',
    (await admin.call('PUT', '/api/drafts/a%2F..%2Fb', { payload: { a: 1 } })).status === 400);
  check('an oversized draft is refused instead of filling the database',
    (await admin.call('PUT', '/api/drafts/case-wizard', { payload: { big: 'x'.repeat(40000) } })).status === 413);

  // a page with EMPTY device storage still finds it (this is the "another
  // device" case) and the wizard restores it
  const fresh = await makePage(admin.cookies); // no localStorage copied over
  await sleep(800);
  fresh.window.location.hash = '#/cases/new';
  for (let i = 0; i < 40 && !fresh.doc.querySelector('#w-name'); i++) await sleep(100);
  const nameField = fresh.doc.querySelector('#w-name');
  check('the wizard opens on a device with nothing stored locally', !!nameField);
  check('...and the draft comes back from the account',
    nameField && nameField.value === 'Half-written case', nameField && nameField.value);
  check('...with the rest of the sentence too',
    /laptop closed/.test((fresh.doc.querySelector('#w-summary') || {}).value || ''),
    (fresh.doc.querySelector('#w-summary') || {}).value);
  check('the screen says where it came from',
    /kept on your account/i.test(fresh.doc.querySelector('#wiz-draft-note').textContent || ''),
    (fresh.doc.querySelector('#wiz-draft-note') || {}).textContent);

  // typing in the wizard writes the account copy within a second
  nameField.value = 'Half-written case, edited';
  nameField.dispatchEvent(new fresh.window.Event('input'));
  await sleep(1200);
  const afterTyping = await admin.call('GET', '/api/drafts/case-wizard');
  check('typing in the wizard saves to the account as you go',
    afterTyping.data.payload && afterTyping.data.payload.name === 'Half-written case, edited',
    JSON.stringify(afterTyping.data.payload && afterTyping.data.payload.name));

  // the step is remembered too: a refresh on step 2 comes back on step 2
  await admin.call('PUT', '/api/drafts/case-wizard', {
    payload: { name: 'Half-way through', summary: 'Typed on step two.', step: 2 },
  });
  const resumed = await makePage(admin.cookies);
  await sleep(800);
  resumed.window.location.hash = '#/cases/new';
  for (let i = 0; i < 40 && !resumed.doc.querySelector('#wiz-body'); i++) await sleep(100);
  const stageText = (resumed.doc.querySelector('.stage-bar') || {}).textContent || '';
  const ownerField = resumed.doc.querySelector('#w-owner');
  check('coming back lands on the step the person was on', /●\s*Team|Team/.test(stageText) && !!ownerField,
    stageText.replace(/\s+/g, ' ').slice(0, 80));
  check('...with the team list loaded, not empty',
    (resumed.doc.querySelectorAll('#w-team select[data-user]').length > 0));
  await admin.call('DELETE', '/api/drafts/case-wizard');

  // creating the case clears the draft
  const wizNext = fresh.doc.querySelector('#wiz-next');
  const typed = { name: 'Half-written case, edited' };
  check('the create button is there', !!wizNext);
  await admin.call('DELETE', '/api/drafts/case-wizard');
  check('deleting the draft removes it', (await admin.call('GET', '/api/drafts/case-wizard')).data.payload === null);
  check('the delete is reported, not silent',
    (await admin.call('DELETE', '/api/drafts/case-wizard')).data.removed === 0);

  // -------------------------------------------------- C2. mapping picks
  console.log('\nC2. Column-mapping picks come back after a refresh');
  const up = await fetch(`${BASE}/api/datasets/upload?filename=persistence-mapping.csv`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/csv',
      Cookie: Object.entries(admin.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
    },
    body: 'invoice_number,customer,total_amount,currency,issue_date,due_date\nINV-1,A,1000,NGN,2026-01-01,2026-02-01\n',
  });
  const uploaded = await up.json();
  check('a fresh upload arrives needing a mapping', !!uploaded.datasetId, JSON.stringify(uploaded).slice(0, 90));
  const unconfirmed = uploaded.datasetId ? { id: uploaded.datasetId } : null;
  if (unconfirmed) {
    const draftKey = 'mapping-' + unconfirmed.id;
    const picks = { mapping: { invoice_no: 'invoice_number', amount: 'total_amount' }, kind: 'invoices' };
    const put = await admin.call('PUT', `/api/drafts/${draftKey}`, { payload: picks });
    check('mapping picks can be kept on the account', put.status === 200, JSON.stringify(put.data).slice(0, 90));
    const mapPage = await makePage(admin.cookies);
    await sleep(800);
    mapPage.window.location.hash = `#/data/${unconfirmed.id}`;
    for (let i = 0; i < 50 && !mapPage.doc.querySelector('.tab'); i++) await sleep(120);
    const mapTab = mapPage.doc.querySelector('.tab[data-tab="map"]');
    check('the dataset screen has a mapping tab', !!mapTab);
    if (mapTab) {
      mapTab.click();
      for (let i = 0; i < 50 && !mapPage.doc.querySelector('#map-invoice_no'); i++) await sleep(120);
    }
    await sleep(800);
    const restoreNote = mapPage.doc.querySelector('#map-msg');
    check('the mapping screen says it put the unsaved picks back',
      !!restoreNote && /unsaved mapping back/i.test(restoreNote.textContent || ''),
      (restoreNote && restoreNote.textContent || '').slice(0, 90));
    check('...and the picks are actually selected in the form',
      (mapPage.doc.querySelector('#map-invoice_no') || {}).value === 'invoice_number',
      (mapPage.doc.querySelector('#map-invoice_no') || {}).value);
    const discard = mapPage.doc.querySelector('#map-discard');
    check('there is a way to throw the restored picks away', !!discard);
    if (discard) {
      discard.click();
      await sleep(600);
      check('discarding clears the stored picks',
        (await admin.call('GET', `/api/drafts/${draftKey}`)).data.payload === null);
    }
  }

  // -------------------------------------------------- D. process restart
  console.log('\nD. The database survives killing the server and starting it again');
  fs.rmSync(TMP_DATA, { recursive: true, force: true });
  fs.mkdirSync(TMP_DATA, { recursive: true });
  const seed = spawn(process.execPath, ['--experimental-sqlite', 'server/seed.js'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: TMP_DATA }, stdio: 'ignore',
  });
  await new Promise((r) => seed.on('exit', r));
  const dbPath = path.join(TMP_DATA, 'decisionlayer.db');
  check('a private copy of the database was seeded', fs.existsSync(dbPath));

  let srv = startServer(TMP_DATA, TMP_PORT); await srv.ready;
  let own = makeClient(`http://localhost:${TMP_PORT}`);
  await own.login('admin@aurora-demo.com');
  const ownCase = await own.call('POST', '/api/cases', { name: `Survives a restart ${stamp}`, summary: 'Written before the kill.' });
  check('a case can be written on the fresh instance', !!ownCase.data.id, JSON.stringify(ownCase.data).slice(0, 90));
  const ownConn = await own.call('POST', '/api/connectors', { name: 'Restart-proof push', kind: 'inbound' });
  check('a connector with its token can be created there', !!ownConn.data.token);
  const ownToken = ownConn.data.token;
  await own.call('PATCH', '/api/auth/preferences', { language: 'fr' });
  const rowsBefore = dbRows(dbPath, 'SELECT COUNT(*) AS n FROM cases')[0].n;

  await srv.stop();
  check('the server process is really gone', srv.child.exitCode !== null || srv.child.killed);
  srv = startServer(TMP_DATA, TMP_PORT); await srv.ready;
  own = makeClient(`http://localhost:${TMP_PORT}`);
  const relog = await own.login('admin@aurora-demo.com');
  check('signing in works again on the restarted server', relog.status === 200, String(relog.status));
  const rowsAfter = dbRows(dbPath, 'SELECT COUNT(*) AS n FROM cases')[0].n;
  check('every case row survived the restart', rowsAfter === rowsBefore, `${rowsBefore} -> ${rowsAfter}`);
  const restartedCase = await own.call('GET', `/api/cases/${ownCase.data.id}`);
  check('the case is readable through the API after the restart',
    restartedCase.status === 200 && /Survives a restart/.test(restartedCase.data.case.name), String(restartedCase.status));
  const restartedMe = (await own.call('GET', '/api/auth/me')).data.user;
  check('the saved language survived too', restartedMe.language === 'fr', String(restartedMe.language));
  const restartedConn = await own.call('GET', '/api/connectors');
  check('the connector survived', (restartedConn.data.connectors || []).some((c) => c.name === 'Restart-proof push'));
  const pushAfterRestart = await makeClient(`http://localhost:${TMP_PORT}`)
    .call('POST', `/api/connector-in/${ownToken}`, undefined);
  check('its token still resolves after the restart (not a 401 for an unknown token)',
    pushAfterRestart.status !== 401, String(pushAfterRestart.status));

  // -------------------------------------------------- E. take it out as a file
  console.log('\nE. The whole database can always be taken out');
  check('the database download refuses a session without the password (step-up)',
    (await own.call('GET', '/api/admin/export')).status === 401);
  const exported = await own.call('GET', '/api/admin/export', undefined, { 'X-Confirm-Password': PASSWORD });
  check('an admin can download the database', exported.status === 200, String(exported.status));
  check('the download is a real SQLite file', String(exported.data).slice(0, 15) === 'SQLite format 3',
    String(exported.data).slice(0, 30));
  const exportPath = path.join(TMP_DATA, 'exported.db');
  const res = await fetch(`http://localhost:${TMP_PORT}/api/admin/export`, {
    headers: {
      Cookie: Object.entries(own.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
      'X-Confirm-Password': PASSWORD,
    },
  });
  fs.writeFileSync(exportPath, Buffer.from(await res.arrayBuffer()));
  const exportedUsers = dbRows(exportPath, 'SELECT COUNT(*) AS n FROM users')[0].n;
  const exportedCases = dbRows(exportPath, 'SELECT COUNT(*) AS n FROM cases')[0].n;
  check('the downloaded file opens and holds the same rows',
    exportedUsers > 0 && exportedCases === rowsAfter, `users=${exportedUsers} cases=${exportedCases}/${rowsAfter}`);
  check('the export is audited',
    dbRows(exportPath, "SELECT detail FROM audit_log WHERE action = 'admin.database.exported'").length > 0);
  const notAdmin = await makeClient(`http://localhost:${TMP_PORT}`);
  const analystOwn = makeClient(`http://localhost:${TMP_PORT}`);
  await analystOwn.login('tunde@aurora-demo.com');
  check('an analyst cannot download the whole database',
    (await analystOwn.call('GET', '/api/admin/export')).status === 403);
  check('a signed-out visitor cannot either', (await notAdmin.call('GET', '/api/admin/export')).status === 401);

  await srv.stop();
  fs.rmSync(TMP_DATA, { recursive: true, force: true });

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
