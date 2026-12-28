'use strict';
/**
 * Phase 10 proof: the app can read a vendor's API, not only a CSV file.
 *
 * Every adapter is exercised against a peer that behaves like the documented
 * endpoint: an OAuth token endpoint that checks the Basic credential and the
 * grant, and vendor-shaped JSON bodies. The peer records what we sent, so the
 * assertions are about our requests, not about a stub of our own code.
 *
 *   P. providers   - the catalogue, config validation, and one real pull per
 *                    adapter (Xero, QuickBooks, Google Sheets, Salesforce with
 *                    pagination, a generic REST API with pagination)
 *   T. tokens      - refresh happens once and the token is reused; an expired
 *                    token is refreshed again; a refused refresh fails the run
 *                    with a readable reason and imports nothing
 *   F. folder      - a file dropped on a share is read once, not twice; a newer
 *                    file is read again; a path outside the inbox is refused
 *   J. JSON        - an inbound push of .json / .xlsx lands as a dataset
 *   S. secrecy     - no credential ever appears in an API response
 *
 * Run: npm run test:providers   (needs ports 4336 and 4397 free)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'dl-prov-test');
const INBOX = path.join(DATA, 'connector-inbox');
const PORT = 4336;
const PEER_PORT = 4397;
const BASE = `http://localhost:${PORT}`;
const PEER = `http://127.0.0.1:${PEER_PORT}`;
const PASSWORD = 'ChangeMe!2026';
const APP_KEY = crypto.randomBytes(32).toString('base64');
const CLIENT_ID = 'client-abc';
const CLIENT_SECRET = 'secret-xyz';
const REFRESH = 'refresh-111';
const API_KEY = 'AIzaTESTKEY';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function withDb(fn, { readOnly = false } = {}) {
  const file = path.join(DATA, 'decisionlayer.db');
  let lastError = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    let db = null;
    try {
      db = new DatabaseSync(file, { readOnly });
      return fn(db);
    } catch (e) {
      lastError = e;
      if (!/locked|busy/i.test(String(e.message))) throw e;
      sleepSync(120);
    } finally {
      if (db) { try { db.close(); } catch (e) { /* closed */ } }
    }
  }
  throw lastError;
}
const dbRows = (sql, ...p) => withDb((db) => db.prepare(sql).all(...p), { readOnly: true });
const dbWrite = (sql, ...p) => withDb((db) => db.prepare(sql).run(...p));

/* ---------------- HTTP client ---------------- */

function makeClient() {
  const cookies = {};
  async function call(method, url, body) {
    const headers = {};
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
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
      if (!val) delete cookies[name]; else cookies[name] = val;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data, headers: res.headers, text };
  }
  return { cookies, call, login: () => call('POST', '/api/auth/login', { email: 'admin@aurora-demo.com', password: PASSWORD }) };
}

/* ============================================================
 * The peer: a vendor-shaped API
 * ============================================================ */

const peer = {
  tokenCalls: [],
  requests: [],
  xeroInvoices: [
    { InvoiceNumber: 'INV-001', Contact: { Name: 'Ada Ltd' }, DateString: '2026-11-01', DueDateString: '2026-11-30', Status: 'AUTHORISED', SubTotal: 1000, TotalTax: 75, Total: 1075, AmountDue: 1075, AmountPaid: 0, CurrencyCode: 'NGN', Reference: 'PO-1' },
    { InvoiceNumber: 'INV-002', Contact: { Name: 'Bello Plc' }, DateString: '2026-11-05', DueDateString: '2026-12-05', Status: 'PAID', SubTotal: 2000, TotalTax: 150, Total: 2150, AmountDue: 0, AmountPaid: 2150, CurrencyCode: 'NGN', Reference: 'PO-2' },
  ],
  qboInvoices: [
    { Id: '104', DocNumber: 'Q-104', CustomerRef: { name: 'Chika & Sons', value: '58' }, TxnDate: '2026-11-02', TotalAmt: 1500.5, Balance: 1500.5, CurrencyRef: { value: 'NGN' } },
  ],
  sfPages: {
    first: [{ attributes: { type: 'Opportunity' }, Id: '006A', Name: 'Lagos expansion', Amount: 5000000, StageName: 'Proposal' }],
    second: [{ attributes: { type: 'Opportunity' }, Id: '006B', Name: 'Abuja pilot', Amount: 2500000, StageName: 'Closed Won' }],
  },
};

function startPeer() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const url = new URL(req.url, PEER);
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj)); };
      peer.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization || null, tenant: req.headers['xero-tenant-id'] || null, key: url.searchParams.get('key') });

      /* ---- OAuth token endpoint (Xero / QuickBooks / Salesforce shape) ---- */
      if (url.pathname === '/oauth/token' && req.method === 'POST') {
        const form = new URLSearchParams(buf.toString('utf8'));
        const expected = 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
        peer.tokenCalls.push({ auth: req.headers.authorization, grant: form.get('grant_type'), refresh: form.get('refresh_token') });
        if (form.get('grant_type') !== 'refresh_token') return send(400, { error: 'unsupported_grant_type' });
        if (req.headers.authorization !== expected) return send(401, { error: 'invalid_client', error_description: 'bad client credentials' });
        if (String(form.get('refresh_token')) === 'revoked') return send(400, { error: 'invalid_grant', error_description: 'refresh token revoked' });
        if (String(form.get('refresh_token')) === 'already-expired') {
          return send(200, { access_token: 'tok-short', token_type: 'Bearer', expires_in: 0 });
        }
        const n = peer.tokenCalls.length;
        return send(200, {
          access_token: `tok-${n}`, token_type: 'Bearer', expires_in: 3600,
          refresh_token: n === 1 ? 'rotated-refresh' : undefined,
        });
      }

      /* ---- Xero ---- */
      if (url.pathname === '/xero/api.xro/2.0/Invoices') {
        if (!/^Bearer tok-/.test(String(req.headers.authorization))) return send(401, { error: 'unauthorized' });
        if (req.headers['xero-tenant-id'] !== 'tenant-abc') return send(400, { error: 'tenant missing' });
        return send(200, { Invoices: peer.xeroInvoices });
      }

      /* ---- QuickBooks ---- */
      if (url.pathname.startsWith('/qbo/v3/company/123/query')) {
        if (!/^Bearer tok-/.test(String(req.headers.authorization))) return send(401, { error: 'unauthorized' });
        const q = url.searchParams.get('query') || '';
        if (!/select \* from Invoice/i.test(q)) return send(400, { error: 'unsupported query' });
        return send(200, { QueryResponse: { Invoice: peer.qboInvoices } });
      }

      /* ---- Google Sheets ---- */
      if (url.pathname.startsWith('/sheets/v4/spreadsheets/SHEET1/values/')) {
        if (url.searchParams.get('key') !== API_KEY) return send(403, { error: { message: 'API key not valid' } });
        return send(200, {
          range: 'Sheet1!A1:C3',
          majorDimension: 'ROWS',
          values: [['Invoice', 'Customer', 'Amount'], ['INV-9', 'Ada Ltd', '1200'], ['INV-10', 'Bello Plc', '800']],
        });
      }

      /* ---- Salesforce: two pages ---- */
      if (url.pathname === '/sf/services/data/v60.0/query') {
        const q = url.searchParams.get('q') || '';
        if (!/from Opportunity/i.test(q)) return send(400, [{ message: 'unexpected token', errorCode: 'MALFORMED_QUERY' }]);
        return send(200, { totalSize: 2, done: false, nextRecordsUrl: '/sf/services/data/v60.0/query/01g-2000', records: peer.sfPages.first });
      }
      if (url.pathname === '/sf/services/data/v60.0/query/01g-2000') {
        return send(200, { totalSize: 2, done: true, records: peer.sfPages.second });
      }

      /* ---- generic REST with page param ---- */
      if (url.pathname === '/rest/items') {
        const page = Number(url.searchParams.get('page') || '1');
        if (page === 1) return send(200, { data: { items: [{ id: 'a', amount: 10 }, { id: 'b', amount: 20 }] } });
        if (page === 2) return send(200, { data: { items: [{ id: 'c', amount: 30 }] } });
        return send(200, { data: { items: [] } });
      }
      if (url.pathname === '/rest/notjson') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>we are down</html>');
        return;
      }
      if (url.pathname === '/rest/big') {
        // ~6 MB of JSON: over the 5 MB ceiling.
        return send(200, { data: { items: Array.from({ length: 40000 }, (_, i) => ({ id: i, note: 'x'.repeat(140) })) } });
      }
      if (url.pathname === '/rest/redirect') {
        res.writeHead(302, { Location: `${PEER}/rest/items` }).end();
        return;
      }
      if (url.pathname === '/rest/unauthorised') {
        return send(401, { error: { message: 'token expired' } });
      }

      send(404, { error: 'no such path on the peer' });
    });
  });
  return new Promise((resolve) => server.listen(PEER_PORT, '127.0.0.1', () => resolve(server)));
}

/* ---------------- app server ---------------- */

function baseEnv(extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'development',
    DATA_DIR: DATA,
    BACKUP_DIR: path.join(DATA, 'backups'),
    CONNECTOR_FOLDER_ROOT: INBOX,
    // The peer above is on loopback over http; this flag exists for exactly
    // this (a sandbox tenant, or the test suite). It is refused in production
    // by nothing - so it is documented as a deliberate override.
    ALLOW_PROVIDER_BASE_OVERRIDE: 'true',
    PORT: String(PORT),
    APP_ENCRYPTION_KEY: APP_KEY,
    COOKIE_SECURE: 'false',
    JOBS_ENABLED: 'false',
    PUBLIC_BASE_URL: BASE,
    CRON_SECRET: crypto.randomBytes(32).toString('hex'),
    ...extra,
  };
}

const CHILDREN = [];
process.on('exit', () => { for (const c of CHILDREN) { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } } });

function startServer(env) {
  const child = spawn(process.execPath, ['--experimental-sqlite', 'server/index.js'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  CHILDREN.push(child);
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  return {
    child,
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

async function main() {
  process.env.DATA_DIR = DATA;
  process.env.APP_ENCRYPTION_KEY = APP_KEY;
  process.env.NODE_ENV = 'development';

  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(INBOX, { recursive: true });
  const peerServer = await startPeer();

  console.log('\n1. The catalogue');
  const providers = require('../server/providers');
  const ids = providers.list().map((p) => p.id);
  check('csv, folder, Google Sheets, Xero, QuickBooks, Salesforce and any REST API are offered',
    ['csv', 'folder', 'googlesheets', 'xero', 'quickbooks', 'salesforce', 'rest'].every((id) => ids.includes(id)), ids.join(','));
  check('each provider declares its non-secret fields and which are secret',
    providers.list().every((p) => Array.isArray(p.fields) && p.fields.every((f) => 'secret' in f)));

  const seed = spawnSync(process.execPath, ['--experimental-sqlite', 'server/seed.js'], { cwd: ROOT, env: baseEnv(), encoding: 'utf8' });
  check('the demo data seeds', seed.status === 0, (seed.stderr || '').slice(-300));

  const server = startServer(baseEnv());
  try {
    await server.ready;
    const c = makeClient();
    const login = await c.login();
    check('an Admin signs in', login.status === 200 && login.data.user.role === 'admin');

    const catalog = await c.call('GET', '/api/connectors/catalog');
    check('the API publishes the same catalogue', catalog.status === 200 && (catalog.data.providers || []).length >= 7);

    /* ---------------- P. one real pull per adapter ---------------- */
    console.log('\nP. A pull from each kind of source');

    // Xero -------------------------------------------------------------
    const badXero = await c.call('POST', '/api/connectors', { name: 'Xero invoices', kind: 'pull', provider: 'xero', base_url: `${PEER}/xero` });
    check('a Xero connector without its tenant id / refresh token is refused', badXero.status === 400 && /required/i.test(String(badXero.data.error)), badXero.text.slice(0, 160));

    const xero = await c.call('POST', '/api/connectors', {
      name: 'Xero invoices', kind: 'pull', provider: 'xero',
      base_url: `${PEER}/xero`, token_url: `${PEER}/oauth/token`,
      tenant_id: 'tenant-abc', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: REFRESH,
    });
    check('a Xero connector is created', xero.status === 201, xero.text.slice(0, 200));
    check('the response never contains the client secret or refresh token',
      !xero.text.includes(CLIENT_SECRET) && !xero.text.includes(REFRESH));
    const xeroId = xero.data.id;

    const xeroRun = await c.call('POST', `/api/connectors/${xeroId}/run`, {});
    check('the Xero pull works', xeroRun.status === 200 && xeroRun.data.ok === true && xeroRun.data.rows === 2, xeroRun.text.slice(0, 240));
    const firstToken = peer.tokenCalls[0];
    check('the token was refreshed with grant_type=refresh_token and Basic client credentials',
      peer.tokenCalls.length === 1 && firstToken.grant === 'refresh_token' && /^Basic /.test(String(firstToken.auth)) && firstToken.refresh === REFRESH);
    check('the invoice request carried the Bearer token and the Xero tenant header',
      peer.requests.some((r) => r.path === '/xero/api.xro/2.0/Invoices' && /^Bearer tok-/.test(String(r.auth)) && r.tenant === 'tenant-abc'));
    const xeroRows = dbRows("SELECT r.data_json FROM raw_rows r JOIN datasets d ON d.id = r.dataset_id WHERE d.company_id = 1 AND d.id = (SELECT MAX(id) FROM datasets)");
    check('the rows landed in a dataset as named columns', xeroRows.length === 2
      && /"InvoiceNumber":"INV-001"/.test(xeroRows[0].data_json) && /"Contact":"Ada Ltd"/.test(xeroRows[0].data_json), String(xeroRows[0] && xeroRows[0].data_json).slice(0, 160));

    const xeroAgain = await c.call('POST', `/api/connectors/${xeroId}/run`, {});
    check('a second pull reuses the cached token instead of refreshing again',
      xeroAgain.status === 200 && peer.tokenCalls.length === 1, `token calls: ${peer.tokenCalls.length}`);

    // QuickBooks -------------------------------------------------------
    const qbo = await c.call('POST', '/api/connectors', {
      name: 'QuickBooks invoices', kind: 'pull', provider: 'quickbooks',
      base_url: `${PEER}/qbo`, token_url: `${PEER}/oauth/token`,
      realm_id: '123', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: 'refresh-qbo',
    });
    check('a QuickBooks connector is created', qbo.status === 201, qbo.text.slice(0, 200));
    const qboRun = await c.call('POST', `/api/connectors/${qbo.data.id}/run`, {});
    check('the QuickBooks query pull returns its entity rows', qboRun.status === 200 && qboRun.data.rows === 1, qboRun.text.slice(0, 240));
    const qboRow = dbRows('SELECT data_json FROM raw_rows WHERE dataset_id = (SELECT MAX(dataset_id) FROM raw_rows)')[0];
    check('flattened nested fields arrive as readable columns',
      /"Id":"104"/.test(qboRow.data_json) && /"CustomerRef.name":"Chika & Sons"/.test(qboRow.data_json), qboRow.data_json.slice(0, 200));

    // Google Sheets ----------------------------------------------------
    const sheet = await c.call('POST', '/api/connectors', {
      name: 'Budget sheet', kind: 'pull', provider: 'googlesheets',
      base_url: `${PEER}/sheets`, spreadsheet_id: 'SHEET1', range: 'Sheet1', api_key: API_KEY,
    });
    check('a Google Sheets connector is created with an API key', sheet.status === 201, sheet.text.slice(0, 200));
    const sheetRun = await c.call('POST', `/api/connectors/${sheet.data.id}/run`, {});
    check('the sheet pull reads the values range', sheetRun.status === 200 && sheetRun.data.rows === 2, sheetRun.text.slice(0, 240));
    const sheetRow = dbRows('SELECT data_json FROM raw_rows WHERE dataset_id = (SELECT MAX(dataset_id) FROM raw_rows)')[0];
    check('the first row of the sheet becomes the header row', /"Invoice":"INV-9"/.test(sheetRow.data_json), sheetRow.data_json.slice(0, 160));

    // Salesforce (two pages) -------------------------------------------
    const sf = await c.call('POST', '/api/connectors', {
      name: 'Opportunities', kind: 'pull', provider: 'salesforce',
      token_url: `${PEER}/oauth/token`, instance_url: `${PEER}/sf`,
      soql: 'select Id, Name, Amount, StageName from Opportunity',
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: 'refresh-sf',
    });
    check('a Salesforce connector is created', sf.status === 201, sf.text.slice(0, 200));
    const sfRun = await c.call('POST', `/api/connectors/${sf.data.id}/run`, {});
    check('Salesforce pagination is followed to the end', sfRun.status === 200 && sfRun.data.rows === 2, sfRun.text.slice(0, 240));
    check('both pages were requested', peer.requests.some((r) => r.path === '/sf/services/data/v60.0/query/01g-2000')
      && peer.requests.filter((r) => r.path === '/sf/services/data/v60.0/query').length >= 1);

    // Generic REST with pagination -------------------------------------
    const rest = await c.call('POST', '/api/connectors', {
      name: 'In-house billing', kind: 'pull', provider: 'rest',
      url: `${PEER}/rest/items`, records_path: 'data.items', page_param: 'page', max_pages: 3, bearer: 'rest-token',
    });
    check('a generic REST connector is created', rest.status === 201, rest.text.slice(0, 200));
    const restRun = await c.call('POST', `/api/connectors/${rest.data.id}/run`, {});
    check('the REST pull walks pages until they run out', restRun.status === 200 && restRun.data.rows === 3, restRun.text.slice(0, 240));

    /* ---------------- T. token behaviour and failures ---------------- */
    console.log('\nT. Tokens, refusals and unreadable answers');
    const short = await c.call('POST', '/api/connectors', {
      name: 'Expiring token', kind: 'pull', provider: 'xero',
      base_url: `${PEER}/xero`, token_url: `${PEER}/oauth/token`,
      tenant_id: 'tenant-abc', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: 'already-expired',
    });
    const before = peer.tokenCalls.length;
    await c.call('POST', `/api/connectors/${short.data.id}/run`, {});
    await c.call('POST', `/api/connectors/${short.data.id}/run`, {});
    check('a token that came back already expired is refreshed again next run',
      peer.tokenCalls.length === before + 2, `refreshes: ${peer.tokenCalls.length - before}`);

    const revoked = await c.call('POST', '/api/connectors', {
      name: 'Revoked credential', kind: 'pull', provider: 'xero',
      base_url: `${PEER}/xero`, token_url: `${PEER}/oauth/token`,
      tenant_id: 'tenant-abc', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: 'revoked',
    });
    const revokedRun = await c.call('POST', `/api/connectors/${revoked.data.id}/run`, {});
    check('a refused refresh fails the run with a readable reason',
      revokedRun.status === 502 && /refused the token refresh|400/i.test(String(revokedRun.data.error)), revokedRun.text.slice(0, 200));
    check('...and nothing was imported', revokedRun.data.datasetId === null && revokedRun.data.rows === 0);
    const revokedRunRow = dbRows('SELECT status, message FROM connector_runs WHERE connector_id = ? ORDER BY id DESC LIMIT 1', revoked.data.id)[0];
    check('the failure is recorded against the connector', revokedRunRow.status === 'failed' && /refresh/i.test(revokedRunRow.message));

    const unauth = await c.call('POST', '/api/connectors', {
      name: 'Expired API token', kind: 'pull', provider: 'rest', url: `${PEER}/rest/unauthorised`, bearer: 'old-token',
    });
    const unauthRun = await c.call('POST', `/api/connectors/${unauth.data.id}/run`, {});
    check('a 401 from the source is reported with the provider\'s own message',
      unauthRun.status === 502 && /401/.test(String(unauthRun.data.error)) && /token expired/.test(String(unauthRun.data.error)), unauthRun.text.slice(0, 200));

    const notJson = await c.call('POST', '/api/connectors', {
      name: 'HTML endpoint', kind: 'pull', provider: 'rest', url: `${PEER}/rest/notjson`,
    });
    const notJsonRun = await c.call('POST', `/api/connectors/${notJson.data.id}/run`, {});
    check('a non-JSON answer is refused with a plain explanation',
      notJsonRun.status === 502 && /not JSON/i.test(String(notJsonRun.data.error)), notJsonRun.text.slice(0, 200));

    const wrongPath = await c.call('POST', '/api/connectors', {
      name: 'Wrong record path', kind: 'pull', provider: 'rest', url: `${PEER}/rest/items`, records_path: 'data.nope',
    });
    const wrongPathRun = await c.call('POST', `/api/connectors/${wrongPath.data.id}/run`, {});
    check('a wrong records path says so instead of importing nothing silently',
      wrongPathRun.status === 502 && /No array of records/i.test(String(wrongPathRun.data.error)), wrongPathRun.text.slice(0, 200));

    /* ---------------- F. a file on a share ---------------- */
    console.log('\nF. A file dropped in a folder');
    const folder = await c.call('POST', '/api/connectors', {
      name: 'Finance share', kind: 'pull', provider: 'folder', folder: 'finance', pattern: '*.csv',
    });
    check('a folder connector is created without any credential', folder.status === 201, folder.text.slice(0, 200));
    fs.mkdirSync(path.join(INBOX, 'finance'), { recursive: true });
    const f1 = path.join(INBOX, 'finance', 'invoices.csv');
    fs.writeFileSync(f1, 'invoice_id,customer,amount\nINV-1,Ada Ltd,500\nINV-2,Bello Plc,700\n');
    const fRun1 = await c.call('POST', `/api/connectors/${folder.data.id}/run`, {});
    check('the newest file is read', fRun1.status === 200 && fRun1.data.rows === 2, fRun1.text.slice(0, 200));
    const fRun2 = await c.call('POST', `/api/connectors/${folder.data.id}/run`, {});
    check('the same unchanged file is not imported twice', fRun2.status === 200 && fRun2.data.rows === 0, fRun2.text.slice(0, 200));
    const datasetCountBefore = dbRows("SELECT count(*) c FROM datasets WHERE company_id = 1")[0].c;
    await sleep(20);
    fs.writeFileSync(f1, 'invoice_id,customer,amount\nINV-1,Ada Ltd,500\nINV-2,Bello Plc,700\nINV-3,Chika & Sons,900\n');
    const fRun3 = await c.call('POST', `/api/connectors/${folder.data.id}/run`, {});
    check('a newer file is read again', fRun3.status === 200 && fRun3.data.rows === 3, fRun3.text.slice(0, 200));
    check('...which really created another dataset', dbRows("SELECT count(*) c FROM datasets WHERE company_id = 1")[0].c === datasetCountBefore + 1);

    const escape = await c.call('POST', '/api/connectors', {
      name: 'Escape attempt', kind: 'pull', provider: 'folder', folder: '../../etc',
    });
    const escapeRun = await c.call('POST', `/api/connectors/${escape.data.id}/run`, {});
    check('a folder outside the inbox is refused', escapeRun.status === 502 && /outside the connector inbox/i.test(String(escapeRun.data.error)), escapeRun.text.slice(0, 200));

    const empty = await c.call('POST', '/api/connectors', { name: 'Empty share', kind: 'pull', provider: 'folder', folder: 'nothing-here', pattern: '*.csv' });
    const emptyRun = await c.call('POST', `/api/connectors/${empty.data.id}/run`, {});
    check('a missing folder says which one is missing', emptyRun.status === 502 && /does not exist/i.test(String(emptyRun.data.error)), emptyRun.text.slice(0, 200));

    /* ---------------- J. inbound push of JSON and Excel ---------------- */
    console.log('\nJ. Pushing JSON and Excel, not only CSV');
    const push = await c.call('POST', '/api/connectors', { name: 'Push anything', kind: 'inbound' });
    const token = push.data.token;
    check('an inbound connector hands out its token once', !!token && /^dlc_[0-9a-f]{20,}$/.test(token), String(token).slice(0, 12));

    const jsonPush = await fetch(`${BASE}/api/connector-in/${token}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ id: 1, name: 'Ada', amount: 100 }, { id: 2, name: 'Bello', amount: 250 }]),
    });
    const jsonPushBody = await jsonPush.json();
    check('a JSON push becomes a dataset', jsonPush.status === 201 && jsonPushBody.rows === 2, JSON.stringify(jsonPushBody).slice(0, 200));

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['id', 'name', 'amount'], [1, 'Ada', 100]]), 'Sheet1');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const xlsxPush = await fetch(`${BASE}/api/connector-in/${token}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: xlsxBuf,
    });
    const xlsxBody = await xlsxPush.json();
    check('an Excel push becomes a dataset too', xlsxPush.status === 201 && xlsxBody.rows === 1, JSON.stringify(xlsxBody).slice(0, 200));

    const badPush = await fetch(`${BASE}/api/connector-in/${token}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"not":"an array"}',
    });
    const badPushBody = await badPush.json();
    check('a JSON push with no records is refused with a reason', badPush.status === 400 && /array of records/i.test(String(badPushBody.error)), JSON.stringify(badPushBody).slice(0, 200));

    /* ---------------- S. nothing secret goes out ---------------- */
    console.log('\nS. Credentials stay inside the server');
    const list = await c.call('GET', '/api/connectors');
    check('the connector list is served', list.status === 200 && (list.data.connectors || []).length >= 8);
    const raw = list.text;
    check('no client secret, refresh token, API key or bearer token is in it',
      !raw.includes(CLIENT_SECRET) && !raw.includes(REFRESH) && !raw.includes(API_KEY) && !raw.includes('rest-token') && !raw.includes('secret-xyz'));
    check('the list does say a credential exists (so the screen can show it)',
      (list.data.connectors || []).some((x) => x.hasProviderCredential === true || x.hasCredential === true));
    const stored = dbRows('SELECT oauth_enc FROM connectors WHERE provider = ? LIMIT 1', 'xero')[0];
    check('the stored credential is encrypted, not plaintext',
      !!stored && stored.oauth_enc !== null && !String(stored.oauth_enc).includes(CLIENT_SECRET));
    check('every provider pull is audited as a run (not as an import)',
      dbRows("SELECT count(*) c FROM connector_runs WHERE status = 'ok'")[0].c >= 6);

    /* ---------------- R. the fences ---------------- */
    console.log('\nR. The fences around a pull');
    const unknown = await c.call('POST', '/api/connectors', { name: 'Mystery', kind: 'pull', provider: 'sap-erp' });
    check('an unknown provider is refused by name', unknown.status === 400 && /Unknown provider/.test(String(unknown.data.error)), unknown.text.slice(0, 160));

    const big = await c.call('POST', '/api/connectors', { name: 'Huge answer', kind: 'pull', provider: 'rest', url: `${PEER}/rest/big`, records_path: 'data.items' });
    const bigRun = await c.call('POST', `/api/connectors/${big.data.id}/run`, {});
    check('an answer over 5 MB is refused rather than stored',
      bigRun.status === 502 && /5 MB|too large|larger/i.test(String(bigRun.data.error)), bigRun.text.slice(0, 200));

    const redirect = await c.call('POST', '/api/connectors', { name: 'Redirects away', kind: 'pull', provider: 'rest', url: `${PEER}/rest/redirect`, records_path: 'data.items' });
    const redirectRun = await c.call('POST', `/api/connectors/${redirect.data.id}/run`, {});
    check('a redirect is refused, not followed to another host',
      redirectRun.status === 502 && /redirect/i.test(String(redirectRun.data.error)), redirectRun.text.slice(0, 200));

    // The override gate, proved in-process: with the flag off, a plain-http
    // vendor base URL is refused and the override is not even stored.
    const savedFlag = process.env.ALLOW_PROVIDER_BASE_OVERRIDE;
    delete process.env.ALLOW_PROVIDER_BASE_OVERRIDE;
    let gateErr = null;
    let gateCfg = null;
    try {
      gateCfg = providers.validate('xero', {
        tenant_id: 't', client_id: 'i', client_secret: 's', refresh_token: 'r', base_url: 'http://127.0.0.1:4397/xero',
      });
      providers.PROVIDERS.rest.request({ url: 'http://127.0.0.1:4397/rest/items' }, {});
    } catch (e) { gateErr = e; }
    process.env.ALLOW_PROVIDER_BASE_OVERRIDE = savedFlag;
    check('with the override flag off, a http vendor URL is refused outright',
      !!gateErr && /must be https/i.test(gateErr.message), gateErr && gateErr.message);
    check('...and a submitted base_url override is simply not stored',
      !!gateCfg && gateCfg.config && gateCfg.config.base_url === undefined);
  } finally {
    await server.stop();
    await new Promise((r) => peerServer.close(r));
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
  console.log('PROVIDERS OK');
}

main().catch((e) => {
  console.error('SUITE CRASHED', e);
  process.exit(1);
});
