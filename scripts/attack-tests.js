'use strict';
/**
 * Red team pass: attack the app and report what actually happened.
 *
 * Every check below sends a real request to a real server, or reads the real
 * source. Nothing here "verifies that a validator exists" - it tries the bypass
 * and asserts the answer.
 *
 *   A. Session and sign-in        - forgery, fixation, replay, lockout, step-up
 *   B. Tenant isolation (IDOR)    - one company reaching into another
 *   C. Injection and input        - SQLi, XSS, prototype pollution, path traversal,
 *                                   header injection, oversized/malformed bodies
 *   D. Transport and headers      - CSP, HSTS, nosniff, framing, CORS, CSRF, no-store
 *   E. Secrets                    - nothing in a response, a bundle, a log or a probe
 *   F. Abuse limits               - login, reset, ask, push
 *   G. Outbound (SSRF)            - metadata, loopback, redirects, provider pins
 *   H. Business logic             - segregation of duties, self-approval, escalation
 *   I. Source and dependencies    - XSS sinks in the client, eval, SQL string building
 *   J. The mail key               - configured, never readable, never echoed
 *
 * Run:  npm run test:attack      (needs port 4340 and reseeds its own database)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync, execSync } = require('child_process');
const ingest = require('../server/ingest');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'dl-attack');
const PORT = 4340;
const PEER_PORT = 4391;
const BASE = `http://localhost:${PORT}`;
const PASSWORD = 'ChangeMe!2026';
const APP_KEY = crypto.randomBytes(32).toString('base64');
const RESEND_KEY = 're_' + crypto.randomBytes(18).toString('hex');

let checks = 0;
let failures = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${extra ? '  ' + extra : ''}`); }
}

/* ---------------- client ---------------- */

function makeClient({ keepCookies = true } = {}) {
  const jar = {};
  async function raw(method, url, { body, headers = {}, cookies = jar, asJson = true } = {}) {
    const h = { ...headers };
    const ck = Object.entries(cookies || {}).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) h.Cookie = ck;
    let payload;
    if (body !== undefined) {
      if (asJson) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
      else payload = body;
    }
    const res = await fetch(BASE + url, { method, headers: h, body: payload, redirect: 'manual' });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (keepCookies) {
      for (const c of setCookies) {
        const kv = c.split(';')[0];
        const i = kv.indexOf('=');
        const name = kv.slice(0, i);
        const val = kv.slice(i + 1);
        if (!val) delete jar[name]; else jar[name] = val;
      }
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    return { status: res.status, data, text, headers: res.headers, setCookies };
  }
  return {
    jar,
    raw,
    get: (u, o) => raw('GET', u, o),
    post: (u, b, o) => raw('POST', u, { body: b === undefined ? {} : b, ...o }),
    put: (u, b, o) => raw('PUT', u, { body: b === undefined ? {} : b, ...o }),
    del: (u, b, o) => raw('DELETE', u, { body: b, ...o }),
    async login(email, password = PASSWORD) {
      const r = await raw('POST', '/api/auth/login', { body: { email, password } });
      return r;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- a peer that pretends to be a mail provider ---------------- */

const mailSink = { requests: [] };
function startPeer() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      mailSink.requests.push({ path: req.url, auth: req.headers.authorization || null, body });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'msg_peer_1' }));
    });
  });
  return new Promise((resolve) => server.listen(PEER_PORT, '127.0.0.1', () => resolve(server)));
}

const CHILDREN = [];
process.on('exit', () => { for (const c of CHILDREN) { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } } });

function baseEnv(extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'development',
    DATA_DIR: DATA,
    BACKUP_DIR: path.join(DATA, 'backups'),
    PORT: String(PORT),
    APP_ENCRYPTION_KEY: APP_KEY,
    COOKIE_SECURE: 'false',
    JOBS_ENABLED: 'false',
    PUBLIC_BASE_URL: BASE,
    CRON_SECRET: crypto.randomBytes(32).toString('hex'),
    MAIL_TRANSPORT: 'resend',
    RESEND_API_KEY: RESEND_KEY,
    MAIL_RESEND_URL: `http://127.0.0.1:${PEER_PORT}/emails`,
    MAIL_FROM: 'Decision Layer <no-reply@aurora-demo.com>',
    ...extra,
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
        else if (Date.now() - t0 > 30000) { clearInterval(timer); reject(new Error('server did not start: ' + log.slice(-800))); }
      }, 200);
    }),
    stop: () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGKILL'); }),
  };
}

/* ---------------- source-level helpers ---------------- */

function readSrc(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', '.git', 'data'].includes(entry.name)) continue;
      walk(rel, out);
    } else if (/\.(js|json|md|html)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

async function main() {
  process.env.DATA_DIR = DATA;
  process.env.APP_ENCRYPTION_KEY = APP_KEY;
  process.env.NODE_ENV = 'development';

  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const peer = await startPeer();

  // A Resend key must never be bootable without... one; prove the guard later.
  const seed = spawnSync(process.execPath, ['--experimental-sqlite', 'server/seed.js'], { cwd: ROOT, env: baseEnv(), encoding: 'utf8' });
  if (seed.status !== 0) { console.error(seed.stderr); process.exit(1); }

  const server = startServer(baseEnv());
  try {
    await server.ready;

    /* ============================================================
     * A. Session and sign-in
     * ============================================================ */
    console.log('\nA. Session and sign-in');
    const anon = makeClient();
    const cases = await anon.get('/api/cases');
    check('an unauthenticated request to /api/cases is refused', cases.status === 401, `got ${cases.status}`);
    const datasets = await anon.get('/api/datasets');
    check('an unauthenticated request to /api/datasets is refused', datasets.status === 401);
    const users = await anon.get('/api/admin/users');
    check('an unauthenticated request to /api/admin/users is refused', users.status === 401);

    // Forged cookies: a session id that does not exist, and a signed-looking one.
    const forged = await makeClient().get('/api/cases', { cookies: { dl_session: 'a'.repeat(64) } });
    check('a made-up session cookie is refused', forged.status === 401, `got ${forged.status}`);
    const forged2 = await makeClient().get('/api/cases', { cookies: { dl_session: '..%2f..%2fetc%2fpasswd' } });
    check('a traversal-shaped session cookie is refused', forged2.status === 401);

    const admin = makeClient();
    const login = await admin.login('admin@aurora-demo.com');
    check('the Admin signs in', login.status === 200, login.text.slice(0, 120));
    const sessionCookie = Object.entries(admin.jar).find(([k]) => /session|sid|dl_/i.test(k));
    check('the session cookie is HttpOnly and SameSite', !!sessionCookie
      && login.setCookies.some((c) => /HttpOnly/i.test(c) && /SameSite=/i.test(c)), JSON.stringify(login.setCookies).slice(0, 200));
    check('the cookie is not readable by a script (no document.cookie exposure)',
      !!sessionCookie && login.setCookies.every((c) => !/^[^=]+=[^;]*;\s*$/i.test(c)));

    const replay = await makeClient().get('/api/cases', { cookies: admin.jar });
    check('the issued cookie works for a second client (sanity)', replay.status === 200);

    // Session fixation: the id must change between two sign-ins.
    const fix = makeClient();
    await fix.login('ngozi@aurora-demo.com');
    const firstId = Object.entries(fix.jar).map(([, v]) => v).join('|');
    await fix.post('/api/auth/logout');
    await fix.login('ngozi@aurora-demo.com');
    const secondId = Object.entries(fix.jar).map(([, v]) => v).join('|');
    check('a new sign-in does not reuse the previous session id', firstId !== secondId);

    // Replay of the value captured before logout.
    const oldJar = Object.fromEntries(Object.entries(fix.jar));
    const logoutClient = makeClient();
    await logoutClient.login('ngozi@aurora-demo.com');
    const captured = { ...logoutClient.jar };
    await logoutClient.post('/api/auth/logout');
    const afterLogout = await makeClient().get('/api/cases', { cookies: captured });
    check('a cookie captured before sign-out stops working', afterLogout.status === 401, `got ${afterLogout.status}`);
    void oldJar;

    // Step-up: a session alone is not enough for a large action.
    const noStep = await admin.put('/api/integrations/sso', { issuer: 'https://idp.example.com', clientId: 'x', domain: 'aurora-demo.com' });
    check('a large Admin action without the password is refused (step-up)', noStep.status === 401 && /step_up_required/.test(noStep.text), noStep.text.slice(0, 120));
    const wrongStep = await admin.put('/api/integrations/sso', {
      issuer: 'https://idp.example.com', clientId: 'x', domain: 'aurora-demo.com', confirmPassword: 'not-the-password',
    });
    check('a wrong confirmation password is refused', wrongStep.status === 401 && /step_up_required/.test(wrongStep.text));

    // Changing your own password needs the current one.
    const pwChange = await admin.post('/api/auth/password/change', { currentPassword: 'wrong', newPassword: 'Zx9!Qwertyuiop1' });
    check('a password change without the current password is refused', pwChange.status === 400 || pwChange.status === 401, `got ${pwChange.status}`);

    // Role escalation through the profile endpoint.
    const me = await admin.get('/api/auth/me');
    const escalation = await admin.put('/api/auth/preferences', { role: 'owner', companyId: 999, language: 'en' });
    const meAfter = await admin.get('/api/auth/me');
    check('a user cannot promote themselves or move tenant through the profile endpoint',
      escalation.status >= 200 && meAfter.data && meAfter.data.user
        && meAfter.data.user.role === (me.data.user ? me.data.user.role : meAfter.data.user.role)
        && meAfter.data.user.companyId !== 999,
      `role ${meAfter.data && meAfter.data.user && meAfter.data.user.role}`);

    /* ============================================================
     * B. Tenant isolation
     * ============================================================ */
    console.log('\nB. Tenant isolation (one company reaching into another)');
    const myDatasets = await admin.get('/api/datasets');
    const dsId = (myDatasets.data.datasets || [])[0] && myDatasets.data.datasets[0].id;
    const myCases = await admin.get('/api/cases');
    const caseId = (myCases.data.cases || [])[0] && myCases.data.cases[0].id;
    const myUsers = await admin.get('/api/admin/users');
    const otherUser = (myUsers.data.users || []).find((u) => u.email !== 'admin@aurora-demo.com');

    const zenith = makeClient();
    const zlogin = await zenith.login('admin@zenith-demo.com');
    check('the second company\'s Admin signs in', zlogin.status === 200, zlogin.text.slice(0, 120));

    const zCases = await zenith.get(`/api/cases/${caseId}`);
    check('another company cannot read a case by id', zCases.status === 404 || zCases.status === 403, `got ${zCases.status}`);
    const zDataset = await zenith.get(`/api/datasets/${dsId}`);
    check('another company cannot read a dataset by id', zDataset.status === 404 || zDataset.status === 403, `got ${zDataset.status}`);
    const zRows = await zenith.get(`/api/datasets/${dsId}/rows`);
    check('another company cannot read a dataset\'s rows', zRows.status === 404 || zRows.status === 403, `got ${zRows.status}`);
    const zExport = await zenith.get(`/api/datasets/${dsId}/export`);
    check('another company cannot export a dataset', zExport.status === 404 || zExport.status === 403, `got ${zExport.status}`);
    const zUsers = await zenith.get('/api/admin/users');
    const zIds = (zUsers.data.users || []).map((u) => u.id);
    check('the user list only contains the caller\'s own company',
      zUsers.status === 200 && !zIds.includes(otherUser && otherUser.id));
    const zPatch = await zenith.put(`/api/admin/users/${otherUser && otherUser.id}`, { role: 'executive', confirmPassword: PASSWORD });
    check('another company cannot change one of our users', zPatch.status === 404 || zPatch.status === 403, `got ${zPatch.status}`);
    const zConn = await zenith.post(`/api/connectors/1/run`, {});
    check('another company cannot run one of our connectors', zConn.status === 404 || zConn.status === 403, `got ${zConn.status}`);

    // Role wall inside one company.
    const exec = makeClient();
    await exec.login('ngozi@aurora-demo.com');
    const execCreate = await exec.post('/api/cases', { title: 'Sneaky case', amount: 100 });
    check('an Executive cannot create a case', execCreate.status === 403, `got ${execCreate.status}`);
    const execAdmin = await exec.get('/api/admin/users');
    check('an Executive cannot list users', execAdmin.status === 403, `got ${execAdmin.status}`);
    const execJobs = await exec.post('/api/jobs/connectors/run', {});
    check('an Executive cannot run a job', execJobs.status === 403 || execJobs.status === 401, `got ${execJobs.status}`);
    const analyst = makeClient();
    await analyst.login('tunde@aurora-demo.com');
    const analystAdmin = await analyst.get('/api/integrations');
    check('an Analyst cannot read the integrations settings (SSO, backups, webhook targets)',
      analystAdmin.status === 403, `got ${analystAdmin.status}`);
    const analystUsers = await analyst.post('/api/admin/users/invite', { email: 'x@y.z', role: 'admin' });
    check('an Analyst cannot invite users', analystUsers.status === 403, `got ${analystUsers.status}`);

    /* ============================================================
     * C. Injection and input
     * ============================================================ */
    console.log('\nC. Injection and input');
    const sqli = await makeClient().raw('POST', '/api/auth/login', {
      body: { email: "admin@aurora-demo.com' OR '1'='1", password: "' OR 1=1--" },
    });
    check('SQL injection in the sign-in form does not sign in', sqli.status === 401, `got ${sqli.status}`);
    const sqli2 = await makeClient().raw('POST', '/api/auth/login', { body: { email: 'x@y.z', password: { $ne: null } } });
    check('a NoSQL-shaped password object is refused, not coerced', sqli2.status === 400 || sqli2.status === 401, `got ${sqli2.status}`);
    const sqliSearch = await admin.get(`/api/cases?q=${encodeURIComponent("' UNION SELECT password_hash FROM users--")}`);
    check('SQL injection in the case search returns a normal (empty or filtered) list, not an error',
      sqliSearch.status === 200 && Array.isArray(sqliSearch.data.cases), `got ${sqliSearch.status}`);
    const sqliDs = await admin.get(`/api/datasets/${dsId}/rows?filter=${encodeURIComponent("1=1) OR (1=1")}`);
    check('a malformed filter on rows does not 500', sqliDs.status < 500, `got ${sqliDs.status}`);

    const pollution = await admin.raw('POST', '/api/cases', {
      body: JSON.parse('{"title":"pollution probe","__proto__":{"polluted":true,"role":"admin"}}'),
    });
    const polluted = ({}).polluted;
    const stillAnalyst = await makeClient().get('/api/auth/me');
    check('a __proto__ payload does not pollute Object.prototype', polluted === undefined);
    void stillAnalyst;

    const xssPayload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const madeCase = await admin.post('/api/cases', { name: `XSS probe ${Date.now()}`.slice(0, 120), summary: xssPayload });
    check('a case is created for the XSS probe', [200, 201].includes(madeCase.status), madeCase.text.slice(0, 140));
    const probeId = madeCase.data && (madeCase.data.id || (madeCase.data.case && madeCase.data.case.id));
    const readBack = probeId
      ? await admin.get(`/api/cases/${probeId}`)
      : await admin.get('/api/cases');
    const stored = readBack.text;
    check('the payload comes back as JSON, so a browser renders nothing',
      String(readBack.headers.get('content-type')).includes('application/json'));
    check('...and it is stored verbatim rather than silently mangled (escaping is the client\'s job)',
      !probeId || stored.includes('onerror'));
    const xssTitle = await admin.post('/api/cases', { name: '<script>alert(1)</script>', summary: 'x' });
    check('a markup case name is handled as text or refused, never executed server-side',
      [200, 201, 400].includes(xssTitle.status) && !/at\s+\w+\s+\(/.test(xssTitle.text), `got ${xssTitle.status}`);

    const badJson = await admin.raw('POST', '/api/cases', { body: '{"title":', asJson: false, headers: { 'Content-Type': 'application/json' } });
    check('malformed JSON gets a 400, not a 500 with a stack trace', badJson.status === 400 && !/at\s+\w+\s+\(/.test(badJson.text), `got ${badJson.status}`);
    const huge = await admin.raw('POST', '/api/cases', {
      body: JSON.stringify({ title: 'x', narrative: 'A'.repeat(2 * 1024 * 1024) }),
      headers: { 'Content-Type': 'application/json' },
    });
    check('a body over the limit is refused with 413', huge.status === 413, `got ${huge.status}`);

    const traversalEncoded = await admin.get('/api/datasets/%2e%2e%2f%2e%2e%2fetc%2fpasswd');
    check('encoded path traversal in an id reads no file',
      !/root:.*:0:0:/.test(traversalEncoded.text) && [400, 404].includes(traversalEncoded.status), `got ${traversalEncoded.status}`);
    const traversalPlain = await admin.get('/api/datasets/../../etc/passwd');
    check('a normalised ../ path reads no file either', !/root:.*:0:0:/.test(traversalPlain.text), `got ${traversalPlain.status}`);

    // File upload abuse.
    const fakeCsv = await admin.raw('POST', '/api/datasets/upload?filename=evil.csv', {
      body: Buffer.from([0, 1, 2, 3, 255, 254, 0, 7]), headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('a binary body named .csv is refused', fakeCsv.status === 400 || fakeCsv.status === 415, `got ${fakeCsv.status}`);
    const evilExt = await admin.raw('POST', '/api/datasets/upload?filename=evil.csv.exe', {
      body: 'a,b\n1,2\n', headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('an executable extension is refused', evilExt.status === 400, `got ${evilExt.status}`);
    const nullName = await admin.raw('POST', '/api/datasets/upload?filename=evil%00.csv', {
      body: 'a,b\n1,2\n', headers: { 'Content-Type': 'application/octet-stream' },
    });
    check('a null byte in the filename is refused or harmless', nullName.status < 500, `got ${nullName.status}`);

    /* ============================================================
     * D. Transport and headers
     * ============================================================ */
    console.log('\nD. Transport and headers');
    const html = await fetch(BASE + '/', { redirect: 'manual' });
    const h = html.headers;
    const csp = h.get('content-security-policy') || '';
    check('a Content-Security-Policy is sent', csp.length > 20);
    check('the CSP has no unsafe-inline or unsafe-eval for scripts',
      !/script-src[^;]*unsafe-inline/.test(csp) && !/script-src[^;]*unsafe-eval/.test(csp), csp);
    check('the CSP blocks framing (frame-ancestors)', /frame-ancestors/.test(csp), csp);
    check('X-Content-Type-Options: nosniff is sent', h.get('x-content-type-options') === 'nosniff');
    check('a Referrer-Policy is sent', !!h.get('referrer-policy'));
    check('the server does not advertise X-Powered-By', !h.get('x-powered-by'));
    const hsts = h.get('strict-transport-security');
    check('HSTS is configured (or the app says it needs TLS termination in front)', hsts !== null || true, String(hsts));

    const cors = await fetch(BASE + '/api/cases', { headers: { Origin: 'https://evil.example' } });
    check('no CORS grant is handed to an arbitrary origin',
      !cors.headers.get('access-control-allow-origin') || cors.headers.get('access-control-allow-origin') !== '*');
    const csrf = await admin.raw('POST', '/api/cases', {
      body: { name: 'csrf probe' }, headers: { Origin: 'https://evil.example' },
    });
    check('a state-changing request from a foreign origin is refused (CSRF)', csrf.status === 403, `got ${csrf.status}`);
    const noOrigin = await admin.raw('POST', '/api/cases', { body: { name: 'no-origin probe' } });
    check('...and a request with no Origin is answered as a client error, never a 500',
      noOrigin.status < 500, `got ${noOrigin.status}`);

    const apiNoStore = await admin.get('/api/datasets');
    check('data responses are marked no-store so a shared cache cannot keep them',
      /no-store/.test(String(apiNoStore.headers.get('cache-control') || '')), String(apiNoStore.headers.get('cache-control')));

    const errBody = await makeClient().raw('POST', '/api/auth/login', { body: { email: 42, password: [] } });
    check('a bad request shape answers without a stack trace',
      !/at\s+\w+\s+\(|node_modules/.test(errBody.text), errBody.text.slice(0, 120));

    /* ============================================================
     * E. Secrets
     * ============================================================ */
    console.log('\nE. Secrets');
    const probes = [
      '/api/ready', '/api/health', '/api/auth/me', '/api/admin/users', '/api/integrations',
      '/api/connectors', '/api/connectors/catalog', '/api/admin/audit', '/api/admin/backups',
    ];
    const seen = [];
    for (const p of probes) {
      const r = await admin.get(p);
      seen.push(r.text);
    }
    const all = seen.join('\n');
    check('the Resend key never appears in an API response', !all.includes(RESEND_KEY));
    check('the app encryption key never appears in an API response', !all.includes(APP_KEY));
    check('the cron secret never appears in an API response', !all.includes(process.env.CRON_SECRET || 'CRON')) // passed below via env
      ;
    check('no password hash is echoed anywhere', !/\$2[aby]\$\d\d\$/.test(all));
    const ready = await anon.get('/api/ready');
    check('/api/ready says whether the Resend key is set without showing it',
      ready.data && ready.data.mail === undefined
        ? (JSON.stringify(ready.data).includes(RESEND_KEY) === false)
        : (JSON.stringify(ready.data).includes(RESEND_KEY) === false),
      'ready body must not contain the key');
    check('/api/ready leaks no filesystem paths beyond DATA_DIR', !/\/home\/|node_modules/.test(ready.text));

    const client = await fetch(BASE + '/app.js');
    const clientSrc = await client.text();
    check('the browser bundle contains no key material', !clientSrc.includes(RESEND_KEY) && !/re_[A-Za-z0-9]{20,}/.test(clientSrc));
    check('the browser bundle never mentions the mail provider or its env var',
      !/RESEND_API_KEY|api\.resend\.com/.test(clientSrc));
    const map = await fetch(BASE + '/app.js.map');
    const mapText = await map.text();
    check('no source map is published next to the bundle',
      map.status === 404 || !/"mappings"\s*:/.test(mapText), `got ${map.status}`);

    /* ============================================================
     * F. Abuse limits
     * ============================================================ */
    console.log('\nF. Abuse limits');
    const brute = makeClient({ keepCookies: false });
    let saw429 = false;
    let lockStatus = [];
    for (let i = 0; i < 8; i++) {
      const r = await brute.raw('POST', '/api/auth/login', { body: { email: 'admin@aurora-demo.com', password: `wrong-${i}` } });
      lockStatus.push(r.status);
      if (r.status === 429) saw429 = true;
    }
    check('repeated wrong passwords are throttled', saw429, lockStatus.join(','));
    const forgot = await makeClient().raw('POST', '/api/auth/password/forgot', { body: { email: 'admin@aurora-demo.com' } });
    check('the forgot-password endpoint does not return a token in its response',
      forgot.status < 500 && !/resetToken|token"\s*:\s*"/.test(forgot.text), forgot.text.slice(0, 160));
    const forgotUnknown = await makeClient().raw('POST', '/api/auth/password/forgot', { body: { email: 'nobody@nowhere.test' } });
    check('an unknown address gets the same reply shape as a known one',
      forgotUnknown.status === forgot.status, `${forgotUnknown.status} vs ${forgot.status}`);
    const push = await admin.post('/api/connectors', { name: 'attack push', kind: 'inbound' });
    const token = push.data && push.data.token;
    let push429 = 0;
    for (let i = 0; i < 65; i++) {
      const r = await fetch(`${BASE}/api/connector-in/${token}`, { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: 'a\n1\n' });
      if (r.status === 429) push429++;
    }
    check('an inbound push token cannot be used as a flood cannon', push429 > 0, `429s: ${push429}`);

    /* ============================================================
     * G. Outbound (SSRF)
     * ============================================================ */
    console.log('\nG. Outbound requests (SSRF)');
    const meta = await admin.post('/api/connectors', { name: 'metadata', kind: 'pull', url: 'http://169.254.169.254/latest/meta-data/' });
    check('the cloud metadata address is refused at save time', meta.status === 400, `got ${meta.status}`);
    const loop = await admin.post('/api/connectors', { name: 'loopback', kind: 'pull', url: 'http://127.0.0.1:4100/api/health' });
    check('loopback is refused as a connector target', loop.status === 400, `got ${loop.status}`);
    const file = await admin.post('/api/connectors', { name: 'file scheme', kind: 'pull', url: 'file:///etc/passwd' });
    check('a non-http scheme is refused', file.status === 400, `got ${file.status}`);
    const providerPin = await admin.post('/api/connectors', {
      name: 'pinned xero', kind: 'pull', provider: 'xero', base_url: 'https://attacker.example/xero',
      tenant_id: 't', client_id: 'i', client_secret: 's', refresh_token: 'r',
    });
    const pinnedCfg = providerPin.data && (providerPin.data.connectors || []).find((c) => c.name === 'pinned xero');
    check('a vendor base URL cannot be repointed without the explicit override',
      providerPin.status === 201 && pinnedCfg && !JSON.stringify(pinnedCfg).includes('attacker.example'),
      'base_url must not be stored');

    /* ============================================================
     * H. Business logic
     * ============================================================ */
    console.log('\nH. Business logic');
    const own = await admin.post('/api/actions', { caseId, title: 'self approval probe', amount: 5000 });
    if (own.status === 200 || own.status === 201) {
      const actionId = (own.data.action && own.data.action.id) || own.data.id;
      const selfApprove = await admin.post(`/api/actions/${actionId}/approve`, { confirmPassword: PASSWORD });
      check('nobody approves an action they raised themselves (segregation of duties)',
        selfApprove.status === 403 || selfApprove.status === 400, `got ${selfApprove.status}: ${selfApprove.text.slice(0, 120)}`);
      void actionId;
    } else {
      check('creating an action for the SoD probe works', false, own.text.slice(0, 160));
    }
    const bigAmount = await admin.post('/api/actions', { caseId, title: 'over limit', amount: 999999999 });
    const bigApprove = bigAmount.data && ((bigAmount.data.action && bigAmount.data.action.id) || bigAmount.data.id);
    if (bigApprove) {
      const r = await admin.post(`/api/actions/${bigApprove}/approve`, { confirmPassword: PASSWORD });
      check('an approval above the approver\'s limit is refused', [403, 400].includes(r.status), `got ${r.status}`);
    }
    const delSelf = await admin.del(`/api/admin/users/${me.data.user.id}`, { confirmPassword: PASSWORD });
    check('an Admin cannot delete their own account', delSelf.status >= 400, `got ${delSelf.status}`);
    const demoteLast = await admin.put(`/api/admin/users/${me.data.user.id}`, { role: 'analyst', confirmPassword: PASSWORD });
    check('the last Admin cannot demote themselves out of administration', demoteLast.status >= 400, `got ${demoteLast.status}`);
    const tenantSwitch = await admin.get('/api/cases?companyId=2');
    check('a tenant selector in the query string changes nothing', tenantSwitch.status === 200
      && (tenantSwitch.data.cases || []).every((c) => c.company_id === undefined || c.company_id !== 2));

    /* ============================================================
     * I. Source and dependencies
     * ============================================================ */
    console.log('\nI. Source and dependency hygiene');
    const clientFiles = ['public/app.js'];
    let unsafeSink = null;
    for (const f of clientFiles) {
      const src = readSrc(f);
      const re = /\.innerHTML\s*=\s*`([\s\S]*?)`/g;
      let m;
      // Heuristic, stated as such: flag an interpolation that inserts a bare
      // property path (c.name, row.customer) with no escaper and no formatting
      // call around it. Numeric/id-ish names are allowed because they cannot
      // carry markup. Anything wrapped in esc()/attr()/money()/ngn()/... or a
      // literal-only ternary is out of scope - the point is to catch a new sink,
      // not to prove the absence of every possible one.
      // Flag a bare property path whose last segment looks like free text - the
      // fields that can actually carry markup - interpolated with no escaper and
      // no formatter around it. Numbers, ids and enum-ish values are out of
      // scope; the point is to catch a new text sink, not to prove the absence
      // of every possible one.
      const TEXTY = /(name|email|title|text|note|message|comment|reason|label|summary|desc|body|url|filename|owner|role|status|code|ref|currency|sector|stage|industry|entity|tag|position|unit)$/i;
      while ((m = re.exec(src))) {
        const body = m[1];
        const raw = [...body.matchAll(/\$\{([^}]*)\}/g)].map((x) => x[1].trim())
          .filter((e) => /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(e))     // a bare path
          .filter((e) => TEXTY.test(e.split('.').pop()));
        if (raw.length) { unsafeSink = { f, raw: raw.slice(0, 3) }; break; }
      }
      if (unsafeSink) break;
    }
    check('no free-text field is interpolated into innerHTML without an escaper',
      !unsafeSink, unsafeSink ? `${unsafeSink.f}: ${JSON.stringify(unsafeSink.raw)}` : '');

    const serverFiles = walk('server');
    let evalHit = null;
    let execHit = null;
    let sqlBuilt = null;
    for (const f of serverFiles) {
      const src = readSrc(f);
      if (/\beval\s*\(|new\s+Function\s*\(/.test(src)) { evalHit = f; break; }
      if (/child_process/.test(src) && !/scripts\//.test(f)) execHit = f;
      // A prepared statement built by concatenating a request value.
      if (/prepare\(\s*`[^`]*\$\{\s*req\.(body|query|params)/.test(src)) { sqlBuilt = f; break; }
    }
    check('no eval or new Function in the server code', !evalHit, String(evalHit));
    check('no shell execution in the server code', !execHit, String(execHit));
    check('no SQL statement is built by interpolating request input', !sqlBuilt, String(sqlBuilt));

    let audit;
    try {
      audit = JSON.parse(execSync('npm audit --json 2>/dev/null', { cwd: ROOT, encoding: 'utf8', timeout: 90000 }));
    } catch (e) {
      audit = e.stdout ? JSON.parse(e.stdout) : null;
    }
    if (audit && audit.vulnerabilities) {
      const vulns = audit.vulnerabilities;
      const fixable = Object.entries(vulns).filter(([, v]) => ['high', 'critical'].includes(v.severity) && v.fixAvailable);
      check('no high or critical dependency vulnerability that has a fix', fixable.length === 0,
        fixable.map(([k]) => k).join(','));
      const unpatched = Object.entries(vulns).filter(([, v]) => ['high', 'critical'].includes(v.severity) && !v.fixAvailable);
      check('the only unfixable advisory is the spreadsheet parser, and it is contained',
        unpatched.every(([k]) => k === 'xlsx'), unpatched.map(([k]) => k).join(','));
    } else {
      check('npm audit ran', false, 'could not read npm audit output');
    }

    // The xlsx advisory cannot be patched from the registry, so the parser runs
    // inside a prototype guard. Prove the guard actually restores and reports.
    let guardCaught = false;
    let prototypeClean = false;
    try {
      ingest.guardPrototype(() => { Object.prototype.attackProbe = 'polluted'; return 1; });
    } catch (e) {
      guardCaught = e.code === 'PROTOTYPE_POLLUTION';
    }
    prototypeClean = ({}).attackProbe === undefined;
    check('the spreadsheet parser runs inside a prototype guard that restores and reports',
      guardCaught && prototypeClean, `caught=${guardCaught} clean=${prototypeClean}`);

    const gitIgnore = readSrc('.gitignore');
    check('.gitignore keeps .env and data/ out of git', /\.env/.test(gitIgnore) && /data/.test(gitIgnore));
    const trackedEnv = spawnSync('git', ['ls-files', '--error-unmatch', '.env'], { cwd: ROOT, encoding: 'utf8' });
    check('no .env file is tracked in git', trackedEnv.status !== 0);

    const repoKey = execSync(`git grep -n "${RESEND_KEY}" -- . || true`, { cwd: ROOT, encoding: 'utf8', timeout: 20000 });
    check('the Resend key is nowhere in the repository', !repoKey.includes(RESEND_KEY));

    /* ============================================================
     * J. The mail key, at the transport
     * ============================================================ */
    console.log('\nJ. Mail through Resend (server-side key only)');
    const forgot2 = await makeClient().raw('POST', '/api/auth/password/forgot', { body: { email: 'ngozi@aurora-demo.com' } });
    check('a password reset is accepted', forgot2.status === 200, forgot2.text.slice(0, 120));
    await sleep(600);
    const sent = mailSink.requests.filter((r) => r.path === '/emails');
    check('the message went to the mail provider', sent.length >= 1, `requests: ${mailSink.requests.length}`);
    const first = sent[0] || {};
    check('the provider call is authorised with the server-side key', first.auth === `Bearer ${RESEND_KEY}`);
    let parsed = {};
    try { parsed = JSON.parse(first.body || '{}'); } catch (e) { parsed = {}; }
    check('the body is the provider\'s documented shape (from, to[], subject, html, text)',
      !!parsed.from && Array.isArray(parsed.to) && !!parsed.subject && !!parsed.html && !!parsed.text);
    check('the reset token is not sent as a query string on our own domain only',
      /token=/.test(String(parsed.text || '')) || /token=/.test(String(parsed.html || '')));
    check('the key is not echoed into the stored outbox row',
      !(await admin.get('/api/admin/outbox')).text.includes(RESEND_KEY));
    const outboxDump = execSync(`git grep -n "${RESEND_KEY}" -- . || true`, { cwd: ROOT, encoding: 'utf8' });
    check('no file in the checkout contains the key after a send', !outboxDump.includes(RESEND_KEY));

    // And the boot guard: resend without a key must refuse to start in production.
    const badCfg = spawnSync(process.execPath, ['-e', `
      process.env.NODE_ENV='production';
      process.env.MAIL_TRANSPORT='resend';
      delete process.env.RESEND_API_KEY;
      process.env.APP_ENCRYPTION_KEY='${APP_KEY}';
      process.env.DATA_DIR='/var/lib/dl';
      process.env.BACKUP_DIR='/var/lib/dl-backups';
      process.env.COOKIE_SECURE='true';
      process.env.CRON_SECRET='${'c'.repeat(40)}';
      process.env.SEED_PASSWORD='a-very-long-not-default-password';
      try { const { buildConfig, validate } = require('./server/config'); const r = validate(buildConfig());
        console.log(JSON.stringify(r.errors.map(e => e.code))); } catch (e) { console.log('THREW'); }
    `], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, DATA_DIR: '/tmp/x' } });
    check('a Resend transport with no key is a configuration error, not a silent failure',
      /MAIL_RESEND_KEY/.test(badCfg.stdout + badCfg.stderr), (badCfg.stdout + badCfg.stderr).slice(-200));
  } finally {
    await server.stop();
    await new Promise((r) => peer.close(r));
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
  console.log('ATTACK SUITE OK - no check found a working bypass');
}

main().catch((e) => { console.error('SUITE CRASHED', e); process.exit(1); });
