'use strict';
/**
 * Step 9 proof suite (Master Build Prompt — Step 9: connectors, language,
 * regional hosting).
 *
 * Proves, against the real API and the real screens:
 *   - connectors actually deliver data into the SAME pipeline as a manual
 *     upload: a CSV pulled from a URL and a CSV pushed to a token both become
 *     datasets with raw rows, and nothing reaches a dashboard until it is
 *     imported;
 *   - every run is recorded, and a failure carries a reason a human can act on
 *     (bad status, timeout, too big, bad CSV) instead of a silent no-op;
 *   - the walls hold: only admin configures, admin/analyst can sync, executives
 *     and department users cannot even list, an unknown token gets 401, and a
 *     switched-off connector's token stops working;
 *   - the token is shown once, only its hash is stored, and rotating it kills
 *     the old one;
 *   - the credential for a pull is encrypted at rest and never leaves the
 *     server;
 *   - SSRF guards refuse metadata endpoints and non-http schemes;
 *   - language: the account carries the choice, the dictionary has no gaps in
 *     either language, the chrome really switches, and nothing ever renders a
 *     raw key;
 *   - regional hosting is stated honestly: one region, no residency guarantee,
 *     no failover, and the "not built" options are labelled as not built.
 *
 * Run: node scripts/step9-tests.js   (server running, DB seeded)
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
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

function makeClient() {
  const cookies = {};
  async function call(method, url, body, rawType) {
    const headers = {};
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    let payload;
    if (rawType) { headers['Content-Type'] = rawType; payload = body; }
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(BASE + url, { method, headers, body: payload, redirect: 'manual' });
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

/** A throwaway HTTP server standing in for a billing system's CSV export. */
function fakeBillingSystem() {
  const csv = 'invoice_no,customer,amount,currency,issue_date,due_date\n'
    + 'INV-88001,Step Nine Foods,1400000,NGN,2026-11-02,2026-12-02\n'
    + 'INV-88002,Step Nine Ltd,960000,NGN,2026-11-06,2026-12-06\n'
    + 'INV-88003,Step Nine Services,250000,NGN,2026-11-09,2026-12-09\n';
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, auth: req.headers.authorization || null });
    if (req.url === '/needs-auth' && req.headers.authorization !== 'Bearer s3cret') {
      res.writeHead(401); return res.end('no');
    }
    if (req.url === '/missing') { res.writeHead(404); return res.end('not found'); }
    if (req.url === '/redirect-to-metadata') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      return res.end();
    }
    if (req.url === '/redirect-chain') {
      res.writeHead(302, { location: '/redirect-chain' });
      return res.end();
    }
    if (req.url === '/redirect-ok') {
      res.writeHead(302, { location: '/export.csv' });
      return res.end();
    }
    if (req.url === '/hang') { return; } // never answers -> the client must give up
    if (req.url === '/huge') {
      res.writeHead(200, { 'content-type': 'text/csv' });
      const line = 'INV-9001234,Bulk Buyer Holdings Ltd,1000,NGN,2026-01-01,2026-02-01\n'; // 66 bytes
      let chunk = '';
      for (let i = 0; i < 100000; i++) chunk += line; // 120k rows would be 7.9 MB; send 100k (~6.6 MB)
      return res.end(chunk);
    }
    if (req.url === '/garbage') { res.writeHead(200, { 'content-type': 'text/csv' }); return res.end(''); }
    res.writeHead(200, { 'content-type': 'text/csv' });
    res.end(csv);
  });
  return new Promise((resolve) => {
    server.listen(4631, '127.0.0.1', () => resolve({ server, hits, port: 4631, csv }));
  });
}

function dbRows(sql, ...params) {
  const db = new Database(DB_PATH, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}
function dbGet(sql, ...params) {
  const db = new Database(DB_PATH, { readOnly: true });
  try { return db.prepare(sql).get(...params); } finally { db.close(); }
}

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
  window.scrollTo = () => {}; window.print = () => {};
  for (const f of ['i18n.js', 'app.js', 'cases.js']) {
    window.eval(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'));
  }
  return { window, errors, doc: window.document };
}

async function main() {
  const admin = makeClient(); await admin.login('admin@aurora-demo.com');
  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');
  const exec = makeClient(); await exec.login('ngozi@aurora-demo.com');
  const dept = makeClient(); await dept.login('emeka@aurora-demo.com');
  const anon = makeClient();
  const billing = await fakeBillingSystem();
  const url = (p) => `http://127.0.0.1:${billing.port}${p}`;

  try {
    // -------------------------------------------------- A. the catalogue
    console.log('\nA. What a connector honestly is');
    const cat = (await admin.call('GET', '/api/connectors/catalog')).data;
    const entries = Array.isArray(cat.catalog) ? cat.catalog : Object.values(cat.catalog || {});
    const kindsOffered = entries.filter(e => e.kind !== 'manual').map(e => e.kind).sort().join(',');
    check('the catalogue offers exactly two connector kinds (pull, push)', kindsOffered === 'inbound,pull',
      kindsOffered);
    check('it shows the manual upload it replaces as the comparison point',
      entries.some(e => e.kind === 'manual' && /already built/i.test(e.name)),
      entries.map(e => e.name).join(' | '));
    check('every entry states its limits, including the token one',
      entries.every(e => (e.limits || '').length > 20), JSON.stringify(entries.map(e => !!e.limits)));
    check('the catalogue names what is NOT supported (no vendor apps, no OAuth)',
      (cat.notSupported || []).some(x => /Xero|SAP|OAuth/i.test(x)), JSON.stringify(cat.notSupported));
    check('the catalogue says nothing is written back to the billing system',
      (cat.notSupported || []).some(x => /two-way|written back/i.test(x)), String(cat.notSupported));
    check('the catalogue says a run does not reach dashboards by itself',
      /cleaned, mapped and imported/i.test(cat.note || ''), String(cat.note));

    // -------------------------------------------------- B. push (inbound)
    console.log('\nB. A push connector really delivers rows');
    const before = dbGet('SELECT COUNT(*) AS n FROM datasets');
    const made = await admin.call('POST', '/api/connectors', { name: 'Billing nightly push', kind: 'inbound' });
    check('an admin can create a push connector', made.status === 201, JSON.stringify(made.data).slice(0, 120));
    const token = made.data.token;
    check('the token is shown once, at creation', /^dlc_[0-9a-f]{48}$/.test(token || ''), String(token).slice(0, 12));
    const inboundUrl = made.data.inboundUrl;
    const stored = dbGet('SELECT token_hash, token_hint FROM connectors WHERE id = ?', made.data.id);
    check('only a hash of the token is stored', !!stored.token_hash && stored.token_hash !== token,
      String(stored.token_hash).slice(0, 12));
    check('the stored hash is the sha256 of the token',
      stored.token_hash === require('crypto').createHash('sha256').update(token).digest('hex'));
    check('the connector list never returns the token or its hash',
      !JSON.stringify((await admin.call('GET', '/api/connectors')).data).includes(token));

    const pushed = await anon.call('POST', inboundUrl, billing.csv, 'text/csv');
    check('a system with the token (and no session) can push a CSV', pushed.status === 201,
      JSON.stringify(pushed.data).slice(0, 140));
    check('the push reports how many rows arrived', pushed.data.rows === 3, String(pushed.data.rows));
    check('the push says the rows still need cleaning and importing',
      /clean, map and import/i.test(pushed.data.message || ''), String(pushed.data.message));
    const ds = dbGet('SELECT * FROM datasets WHERE id = ?', pushed.data.datasetId);
    check('the push created exactly one dataset', dbGet('SELECT COUNT(*) AS n FROM datasets').n === before.n + 1);
    check('the dataset is real: it has a name, a kind and a row count',
      !!ds && !!ds.name && ds.row_count === 3, JSON.stringify(ds && { name: ds.name, rows: ds.row_count }));
    check('the dataset is not imported on arrival (status stays "uploaded")', ds.status === 'uploaded', ds.status);
    const rawCount = dbGet('SELECT COUNT(*) AS n FROM raw_rows WHERE dataset_id = ?', ds.id).n;
    check('the raw rows are stored, so the cleaning screen has something to work on', rawCount === 3, String(rawCount));
    const pushAudit = dbRows("SELECT detail FROM audit_log WHERE action = 'connector.pushed'");
    check('the push is audited with its row count, not the file contents',
      pushAudit.length > 0 && /rows/.test(pushAudit[pushAudit.length - 1].detail || ''),
      String(pushAudit.length));
    const datasetsNow = dbGet('SELECT COUNT(*) AS n FROM datasets').n;
    const badToken = await anon.call('POST', '/api/connector-in/dlc_' + '0'.repeat(48), billing.csv, 'text/csv');
    check('an unknown token is refused with 401', badToken.status === 401, String(badToken.status));
    check('...and it creates no dataset for anybody', dbGet('SELECT COUNT(*) AS n FROM datasets').n === datasetsNow);
    const emptyPush = await anon.call('POST', inboundUrl, '', 'text/csv');
    check('an empty push is refused with a reason', emptyPush.status === 400, String(emptyPush.status));
    check('the refused push is audited against its own connector, with the reason',
      dbRows("SELECT detail FROM audit_log WHERE action = 'connector.push_rejected'")
        .some(r => /empty_body/.test(r.detail || '')));

    // An oversized push is refused with a real reason, not a generic 500.
    const bigPushConn = await admin.call('POST', '/api/connectors', { name: 'Big push target', kind: 'inbound' });
    const bigBody = 'invoice_no,customer,amount\n' + 'INV-1,Buyer,1000\n'.repeat(400000); // ~7 MB
    const bigPush = await anon.call('POST', bigPushConn.data.inboundUrl, bigBody, 'text/csv');
    check('a push bigger than 5 MB is refused with 413 and a reason',
      bigPush.status === 413 && /larger than 5 MB/i.test(bigPush.data.error || ''),
      `${bigPush.status} ${String(bigPush.data.error).slice(0, 60)}`);
    check('the oversized push is audited as rejected for size',
      dbRows("SELECT detail FROM audit_log WHERE action = 'connector.push_rejected'")
        .some(r => /too_large/.test(r.detail || '')));

    // A leaked token cannot be hammered: 60 pushes / 10 min per token and address.
    let lastPush = null;
    let pushes = 0;
    for (let i = 0; i < 62; i++) {
      lastPush = await anon.call('POST', bigPushConn.data.inboundUrl, billing.csv, 'text/csv');
      pushes++;
      if (lastPush.status === 429) break;
    }
    check('repeated pushes eventually hit the rate limit', lastPush.status === 429,
      `after ${pushes} pushes: ${lastPush.status}`);
    check('the limit says how long to wait and how many are allowed',
      !!lastPush.data && /Too many pushes/i.test(lastPush.data.error || '')
        && /60 per 10 minutes/i.test(lastPush.data.error || '')
        && /Try again in \d+ seconds/i.test(lastPush.data.error || ''),
      String(lastPush.data && lastPush.data.error).slice(0, 110));
    check('the limit is per token, so a different connector still works',
      (await anon.call('POST', made.data.inboundUrl, billing.csv, 'text/csv')).status === 201);
    check('a rate-limited push stores nothing',
      dbGet('SELECT COUNT(*) AS n FROM connector_runs WHERE connector_id = ?', bigPushConn.data.id).n <= 60);
    check('the rate-limit rejection is audited with its reason',
      dbRows("SELECT detail FROM audit_log WHERE action = 'connector.push_rejected'")
        .some(r => /rate_limited/.test(r.detail || '')));

    // -------------------------------------------------- C. pull from a URL
    console.log('\nC. A pull connector really fetches, with the header it was given, and fails loudly');
    const pull = await admin.call('POST', '/api/connectors', {
      name: 'Xero invoices export', kind: 'pull', url: url('/needs-auth'), credential: 'Bearer s3cret',
    });
    check('an admin can create a pull connector', pull.status === 201, JSON.stringify(pull.data).slice(0, 140));
    const authStored = dbGet('SELECT auth_header FROM connectors WHERE id = ?', pull.data.id).auth_header;
    check('the auth header is stored encrypted, not in clear text',
      !!authStored && !String(authStored).includes('s3cret'), String(authStored).slice(0, 16));
    check('the list reports only that a credential exists',
      (await admin.call('GET', '/api/connectors')).data.connectors
        .find(c => c.id === pull.data.id).hasCredential === true);

    const run = await admin.call('POST', `/api/connectors/${pull.data.id}/run`, {});
    check('pressing Sync fetches the file', run.status === 200 && run.data.ok === true,
      JSON.stringify(run.data).slice(0, 160));
    check('the fetched rows arrive as a new dataset', run.data.rows === 3 && !!run.data.datasetId,
      `rows=${run.data.rows} ds=${run.data.datasetId}`);
    check('the credential was actually sent to the billing system',
      billing.hits.some(h => h.url === '/needs-auth' && h.auth === 'Bearer s3cret'));
    const runRow = dbGet('SELECT * FROM connector_runs WHERE id = ?', run.data.runId);
    check('the run is recorded with its status, rows and dataset',
      runRow.status === 'ok' && runRow.rows === 3 && runRow.dataset_id === run.data.datasetId,
      JSON.stringify(runRow));
    const afterRun = dbGet('SELECT last_status, last_rows, last_run_at FROM connectors WHERE id = ?', pull.data.id);
    check('the connector remembers its last run', afterRun.last_status === 'ok' && afterRun.last_rows === 3,
      JSON.stringify(afterRun));

    // failure paths, each with a reason
    const missing = await admin.call('POST', '/api/connectors', { name: 'Broken export', kind: 'pull', url: url('/missing') });
    const failRun = await admin.call('POST', `/api/connectors/${missing.data.id}/run`, {});
    check('a 404 is a failed sync, not a silent success', failRun.status === 502 && failRun.data.ok === false,
      String(failRun.status));
    check('the failure says what happened (the source answered 404)',
      /404/.test(failRun.data.error || ''), String(failRun.data.error));
    check('the failed run is stored against the connector',
      dbGet('SELECT status FROM connector_runs WHERE id = ?', failRun.data.runId).status === 'failed');
    check('the failure is audited', dbRows("SELECT detail FROM audit_log WHERE action = 'connector.run_failed'").length > 0);
    check('a failed sync imports nothing',
      dbGet('SELECT COUNT(*) AS n FROM connector_runs WHERE id = ? AND dataset_id IS NOT NULL', failRun.data.runId).n === 0);

    const empty = await admin.call('POST', '/api/connectors', { name: 'Empty export', kind: 'pull', url: url('/garbage') });
    const emptyRun = await admin.call('POST', `/api/connectors/${empty.data.id}/run`, {});
    check('an empty file is refused with a reason', emptyRun.data.ok === false && /empty|no rows|header/i.test(emptyRun.data.error || ''),
      String(emptyRun.data.error));

    const huge = await admin.call('POST', '/api/connectors', { name: 'Too big', kind: 'pull', url: url('/huge') });
    const hugeRun = await admin.call('POST', `/api/connectors/${huge.data.id}/run`, {});
    check('an oversized file is refused rather than filling the disk',
      hugeRun.data.ok === false && /large|size|MB/i.test(hugeRun.data.error || ''), String(hugeRun.data.error));

    const redirMeta = await admin.call('POST', '/api/connectors', { name: 'Redirect to metadata', kind: 'pull', url: url('/redirect-to-metadata') });
    const redirMetaRun = await admin.call('POST', `/api/connectors/${redirMeta.data.id}/run`, {});
    check('a source that redirects to the metadata service is refused, not followed',
      redirMetaRun.data.ok === false && /refuse|metadata/i.test(redirMetaRun.data.error || ''),
      String(redirMetaRun.data.error));
    const redirChain = await admin.call('POST', '/api/connectors', { name: 'Redirect loop', kind: 'pull', url: url('/redirect-chain') });
    const redirChainRun = await admin.call('POST', `/api/connectors/${redirChain.data.id}/run`, {});
    check('an endless redirect loop stops with a reason instead of spinning',
      redirChainRun.data.ok === false && /redirected too many times/i.test(redirChainRun.data.error || ''),
      String(redirChainRun.data.error));
    const redirOk = await admin.call('POST', '/api/connectors', { name: 'Redirect to the file', kind: 'pull', url: url('/redirect-ok') });
    const redirOkRun = await admin.call('POST', `/api/connectors/${redirOk.data.id}/run`, {});
    check('an ordinary redirect to the file still works', redirOkRun.data.ok === true && redirOkRun.data.rows === 3,
      JSON.stringify(redirOkRun.data).slice(0, 120));

    const hang = await admin.call('POST', '/api/connectors', { name: 'Never answers', kind: 'pull', url: url('/hang') });
    const t0 = Date.now();
    const hangRun = await admin.call('POST', `/api/connectors/${hang.data.id}/run`, {});
    const waited = Date.now() - t0;
    check('a source that never answers times out instead of hanging the request',
      hangRun.data.ok === false && /did not answer within 8 seconds|timed out|timeout/i.test(hangRun.data.error || ''),
      `${String(hangRun.data.error)} after ${waited}ms`);
    check('...and it gave up in the ballpark of the 8s limit', waited < 15000, `${waited}ms`);

    // -------------------------------------------------- D. safety rails
    console.log('\nD. Safety rails on what a connector may reach');
    const meta = await admin.call('POST', '/api/connectors', { name: 'Metadata', kind: 'pull', url: 'http://169.254.169.254/latest/meta-data/' });
    check('the cloud metadata endpoint is refused at creation', meta.status === 400 && /metadata/i.test(meta.data.error || ''),
      String(meta.data.error));
    const ftp = await admin.call('POST', '/api/connectors', { name: 'FTP', kind: 'pull', url: 'ftp://example.com/a.csv' });
    check('a non-http scheme is refused', ftp.status === 400 && /http/i.test(ftp.data.error || ''), String(ftp.data.error));
    const noName = await admin.call('POST', '/api/connectors', { name: '', kind: 'pull', url: url('/x') });
    check('a connector without a name is refused', noName.status === 400, String(noName.status));
    const notadmin = await analyst.call('POST', '/api/connectors', { name: 'Mine', kind: 'inbound' });
    check('an analyst cannot create a connector', notadmin.status === 403, String(notadmin.status));
    const analystList = await analyst.call('GET', '/api/connectors');
    check('an analyst can see the connectors and runs (they use the data)', analystList.status === 200
      && Array.isArray(analystList.data.connectors), String(analystList.status));
    const analystRun = await analyst.call('POST', `/api/connectors/${pull.data.id}/run`, {});
    check('an analyst can press Sync', analystRun.status === 200, String(analystRun.status));
    const analystDelete = await analyst.call('DELETE', `/api/connectors/${pull.data.id}`);
    check('an analyst cannot delete a connector', analystDelete.status === 403, String(analystDelete.status));
    check('an executive cannot list connectors at all',
      (await exec.call('GET', '/api/connectors')).status === 403);
    check('a department user cannot list connectors at all',
      (await dept.call('GET', '/api/connectors')).status === 403);
    check('signed-out visitors get 401, not the catalogue',
      (await anon.call('GET', '/api/connectors')).status === 401);

    // switching off kills the token
    await admin.call('PUT', `/api/connectors/${made.data.id}`, { enabled: false });
    const paused = await anon.call('POST', inboundUrl, billing.csv, 'text/csv');
    check('switching a connector off stops its token working immediately', paused.status === 401, String(paused.status));
    await admin.call('PUT', `/api/connectors/${made.data.id}`, { enabled: true });

    // rotation
    const rotated = await admin.call('POST', `/api/connectors/${made.data.id}/rotate`, {});
    check('rotating issues a new token', /^dlc_/.test(rotated.data.token || '') && rotated.data.token !== token);
    check('the old token stops working after a rotation',
      (await anon.call('POST', inboundUrl, billing.csv, 'text/csv')).status === 401);
    check('the new token works', (await anon.call('POST', rotated.data.inboundUrl, billing.csv, 'text/csv')).status === 201);

    // tenant wall
    const other = makeClient(); await other.login('admin@zenith-demo.com');
    check('another company cannot see these connectors', (await other.call('GET', '/api/connectors')).data.connectors.length === 0);
    check('another company cannot run one of these connectors',
      (await other.call('POST', `/api/connectors/${pull.data.id}/run`, {})).status === 404);

    // -------------------------------------------------- E. dashboards unaffected
    console.log('\nE. Delivered rows wait for a human');
    const findingsBefore = dbGet('SELECT COUNT(*) AS n FROM findings').n;
    const again = await admin.call('POST', `/api/connectors/${pull.data.id}/run`, {});
    check('a second sync adds another dataset', again.data.datasetId !== run.data.datasetId);
    check('syncs alone add no findings (import is still a human step)',
      dbGet('SELECT COUNT(*) AS n FROM findings').n === findingsBefore);
    const dataScreen = (await admin.call('GET', '/api/datasets')).data;
    const listed = (dataScreen.datasets || []).find(d => d.id === again.data.datasetId);
    check('the new dataset shows up on the Data screen, ready to clean and map', !!listed,
      JSON.stringify((dataScreen.datasets || []).slice(0, 1)));
    check('the dataset is labelled as an upload, so its origin is honest',
      listed.status === 'uploaded', String(listed && listed.status));

    // -------------------------------------------------- F. language
    console.log('\nF. Language: the account carries the choice, nothing shows a raw key');
    const src = fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8');
    const page = await makePage(admin.cookies);
    const W = page.window;
    const I = W.__I18N;
    check('the dictionary offers English and French', I.languages().map(l => l.id).sort().join(',') === 'en,fr',
      JSON.stringify(I.languages()));
    const enKeys = Object.keys(I.dict.en);
    const frKeys = Object.keys(I.dict.fr);
    check('both languages are fully populated', enKeys.length === frKeys.length && enKeys.length > 100,
      `${enKeys.length} en / ${frKeys.length} fr`);
    check('no French entry is left as an empty string',
      frKeys.every(k => String(I.dict.fr[k]).trim().length > 0));

    // every T('key') used by the app resolves in both languages
    const used = new Set();
    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    for (const m of appSrc.matchAll(/T\('([^']+)'\)/g)) used.add(m[1]);
    const missingEn = [...used].filter(k => !(k in I.dict.en));
    const missingFr = [...used].filter(k => !(k in I.dict.fr));
    check(`every key the app asks for exists in English (${used.size} keys)`, missingEn.length === 0, missingEn.join(','));
    check(`...and in French, so nothing falls back to a code (${used.size} keys)`, missingFr.length === 0, missingFr.join(','));
    const navKeys = ['nav.home', 'nav.cases', 'nav.findings', 'nav.actions', 'nav.reports', 'nav.ask',
      'nav.forecast', 'nav.alerts', 'nav.data', 'nav.screening', 'nav.connectors', 'nav.settings',
      'nav.admin', 'nav.profile', 'nav.more', 'common.signout'];
    check('every label the chrome renames has a French translation',
      navKeys.every(k => k in I.dict.fr), navKeys.filter(k => !(k in I.dict.fr)).join(','));

    // The chrome really switches, driven through the real Settings screen.
    // (loading app.js boots the app - there is no separate boot() to call)
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    await sleep(700);
    W.location.hash = '#/settings';
    await sleep(700);
    const langSel = W.document.querySelector('#set-lang');
    check('Settings offers a language choice, not just a sentence about one', !!langSel);
    check('...with English and French on it', langSel && langSel.options.length === 2, langSel && langSel.options.length);
    check("...and it starts on the account's language (English)",
      langSel && langSel.value === 'en', langSel && langSel.value);
    check('Settings says plainly how far the translation goes',
      /Long reports and findings are still English/i.test(W.document.querySelector('#lang-note').textContent || ''));
    const enNav = W.document.querySelector('.nav-list a[data-nav="home"] span:last-child').textContent;
    const enBottom = W.document.querySelector('.bottom-nav [data-bnav="home"] small').textContent;
    check('the menu is English before switching', enNav === 'Overview' && enBottom === 'Overview', `${enNav}/${enBottom}`);

    langSel.value = 'fr';
    langSel.dispatchEvent(new W.Event('change'));
    await sleep(700);
    const frNav = W.document.querySelector('.nav-list a[data-nav="home"] span:last-child').textContent;
    const frCases = W.document.querySelector('.nav-list a[data-nav="cases"] span:last-child').textContent;
    const frSignout = W.document.querySelector('#more-logout').textContent;
    check('choosing French changes the menu', frNav !== enNav && /Vue/.test(frNav), frNav);
    check('...and the phone bar and sign-out too', frCases === 'Dossiers' && /déconnecter/i.test(frSignout),
      `${frCases} / ${frSignout}`);
    check('the page language attribute follows the choice', W.document.documentElement.lang === 'fr',
      W.document.documentElement.lang);
    const navTexts = [...W.document.querySelectorAll('.nav-list a[data-nav] span:last-child, .bottom-nav small, #more-sheet a')]
      .map(el => el.textContent.trim());
    check('no menu label ever shows a raw key',
      navTexts.every(t => !/^[a-z]+\.[a-z.]+$/i.test(t) && t.length > 0), JSON.stringify(navTexts.slice(0, 6)));
    check('switching language raised no errors in the page', page.errors.length === 0, page.errors.join(' | '));

    // the preference is saved on the account and follows the person
    check('the choice made on screen is saved to the account',
      (await admin.call('GET', '/api/auth/me')).data.user.language === 'fr');
    check('...and on a fresh sign-in from another device',
      (await (async () => { const c = makeClient(); await c.login('admin@aurora-demo.com'); return c.call('GET', '/api/auth/me'); })())
        .data.user.language === 'fr');
    check('the language is stored on the user row, not in a cookie',
      dbGet("SELECT language FROM users WHERE email = 'admin@aurora-demo.com'").language === 'fr');
    check('a language that does not exist is refused, not silently accepted',
      (await admin.call('PATCH', '/api/auth/preferences', { language: 'de' })).status === 400);
    check('the refusal is not written over the current choice',
      (await admin.call('GET', '/api/auth/me')).data.user.language === 'fr');
    check('the change is audited without any translated text being copied',
      dbRows("SELECT detail FROM audit_log WHERE action = 'user.language_changed'").length > 0);
    // a second device starts in French because the account says so
    const pageFr = await makePage(admin.cookies);
    await sleep(700);
    check('a page loaded for a French account starts in French',
      await pageFr.window.eval('window.__I18N.lang') === 'fr', pageFr.window.document.documentElement.lang);
    check('...with the menu already in French',
      /Vue/.test(pageFr.window.document.querySelector('.nav-list a[data-nav="home"] span:last-child').textContent));
    // leave the demo account in English
    await admin.call('PATCH', '/api/auth/preferences', { language: 'en' });

    // -------------------------------------------------- G. regional hosting
    console.log('\nG. Regional hosting, stated honestly');
    const reg = (await admin.call('GET', '/api/admin/region')).data;
    check('the app says where it runs', !!reg.hosting.platform && !!reg.hosting.regionLabel,
      JSON.stringify(reg.hosting && { p: reg.hosting.platform, r: reg.hosting.regionLabel }));
    check('it says whether that storage is durable', reg.hosting.durable === false);
    check('it states one deployment = one region', (reg.notOffered || []).some(x => /region/i.test(x)),
      JSON.stringify(reg.notOffered));
    check('it does not claim a data-residency guarantee', (reg.notOffered || []).some(x => /residency/i.test(x)));
    check('it does not claim failover between regions', (reg.notOffered || []).some(x => /failover/i.test(x)));
    check('the options listed are real, each with a trade-off',
      reg.options.length >= 2 && reg.options.every(o => o.effect && o.tradeOff),
      JSON.stringify(reg.options.map(o => o.key)));
    check('moving the database is labelled as not built', reg.options.some(o => /not built/i.test(o.tradeOff)));
    check('it says plainly that none of this is a switch on the screen', /switch you can flip/i.test(reg.honesty || ''),
      String(reg.honesty));
    check('an analyst cannot read the hosting details', (await analyst.call('GET', '/api/admin/region')).status === 403);

    // -------------------------------------------------- H. screens render
    console.log('\nH. The Connectors screen renders what the API returns');
    const page2 = await makePage(admin.cookies);
    const W2 = page2.window;
    await new Promise(r => setTimeout(r, 700));
    W2.location.hash = '#/connectors';
    await new Promise(r => setTimeout(r, 900));
    const viewHtml = W2.document.querySelector('#view') ? W2.document.querySelector('#view').innerHTML : '';
    check('the screen shows the connectors created in this run', /Billing nightly push|Xero invoices export/.test(viewHtml),
      viewHtml.slice(0, 100));
    check('the screen shows the run history', /Runs \(/.test(viewHtml));
    check('the screen repeats the honesty: not in dashboards until imported',
      /until you clean, map and import/i.test(viewHtml));
    check('the screen lists what is not supported', /no app store, no OAuth/i.test(viewHtml));
    check('the screen shows the token hint, not the token', /token ends …/.test(viewHtml));
    check('the screen states the push limit rather than hiding it', /60 pushes per 10 minutes/.test(viewHtml));
    check('the screen has no error text', !/alert-error|Something went wrong/.test(viewHtml), page2.errors.join(' | '));
    const connHref = W2.document.querySelector('a[href="#/connectors"]');
    check('Connectors is reachable from the menu', !!connHref);
    check('the Connectors screen raised no script errors', page2.errors.length === 0, page2.errors.join(' | '));

    // -------------------------------------------------- I. audit trail
    console.log('\nI. Every connector action leaves a trace');
    for (const action of ['connector.created', 'connector.ran', 'connector.run_failed',
      'connector.pushed', 'connector.push_rejected', 'connector.updated', 'connector.token_rotated']) {
      check(`${action} is in the audit log`, dbRows('SELECT detail FROM audit_log WHERE action = ?', action).length > 0);
    }
    const leaks = dbRows("SELECT detail FROM audit_log WHERE action LIKE 'connector.%'")
      .filter(r => /s3cret|dlc_/.test(r.detail || ''));
    check('no audit entry contains a token or a credential', leaks.length === 0, String(leaks.length));
  } finally {
    billing.server.close();
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
