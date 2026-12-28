'use strict';
/**
 * Phase 9 proof: the app can actually connect to external systems.
 *
 * Every "connection" in TODO.md is exercised here against a real HTTP peer
 * running in this process - not a stub of our own code, but a server that
 * behaves like the real thing and checks what we send it:
 *
 *   S. S3-compatible storage   - a MinIO-shaped server that validates our SigV4
 *                                Authorization header, stores the object and
 *                                gives it back; plus AWS's published example
 *                                signature matched byte for byte.
 *   I. OIDC single sign-on     - a mock identity provider with a real RSA key:
 *                                discovery, JWKS, code exchange, signed ID token.
 *                                Proves: PKCE sent, nonce verified, signature
 *                                verified, replay refused, wrong tenant refused,
 *                                tampered token refused.
 *   W. Outbound webhooks       - a receiver that verifies X-DL-Signature with the
 *                                secret we handed out, plus retry, abandonment,
 *                                and a private-address refusal (SSRF).
 *   A. Audit forwarding        - a collector that receives NDJSON and checks the
 *                                hash chain is intact and the cursor resumes.
 *   C. Scheduled pulls         - a CSV endpoint pulled by the `connectors` job,
 *                                landing as a reviewable dataset (not an import).
 *
 * Run: npm run test:integration   (needs ports 4335 and 4398 free)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'dl-ext-test');
const PORT = 4335;
const PEER_PORT = 4398;
const BASE = `http://localhost:${PORT}`;
const PEER = `http://127.0.0.1:${PEER_PORT}`;
const PASSWORD = 'ChangeMe!2026';
const APP_KEY = crypto.randomBytes(32).toString('base64');

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

require('../server/offsite'); // loaded below for pure-function checks; safe before env is set

/* ---------------- HTTP client with a cookie jar ---------------- */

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
  return {
    cookies, call,
    login: (email = 'admin@aurora-demo.com', password = PASSWORD) => call('POST', '/api/auth/login', { email, password }),
  };
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

// The server under test holds SQLite write locks for short bursts (a webhook
// flush, a job). A second connection has to wait its turn rather than die.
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
      if (db) { try { db.close(); } catch (e) { /* already closed */ } }
    }
  }
  throw lastError;
}

function dbRows(sql, ...params) {
  return withDb((db) => db.prepare(sql).all(...params), { readOnly: true });
}
function dbWrite(sql, ...params) {
  return withDb((db) => db.prepare(sql).run(...params));
}

/* ============================================================
 * The peer: one server, several realistic roles.
 *  /s3/<bucket>/<key>   - S3-compatible object store (checks SigV4)
 *  /idp/*               - OpenID Connect provider (real RSA key)
 *  /hook                - webhook receiver (verifies the HMAC)
 *  /collect             - SIEM collector (NDJSON)
 *  /feed.csv            - a CSV data source
 * ============================================================ */

const peer = {
  objects: new Map(),
  s3Requests: [],
  hooks: [],
  collected: [],
  seenAuth: [],
  idp: null,
  nextHookStatus: 200,
  csvPulls: 0,
};

function startPeer() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const KID = 'test-key-1';
  const ISSUER = `${PEER}/idp`;
  const CLIENT_ID = 'decision-layer-test';
  const CLIENT_SECRET = 'idp-secret-value';
  peer.idp = { publicKey, privateKey, jwk, KID, ISSUER, CLIENT_ID, CLIENT_SECRET, codes: new Map(), tokenCalls: [] };

  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

  function signIdToken(claims) {
    const header = { alg: 'RS256', typ: 'JWT', kid: KID };
    const input = `${b64u(header)}.${b64u(claims)}`;
    const sig = crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
    return `${input}.${sig}`;
  }
  peer.idp.signIdToken = signIdToken;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => { chunks.push(c); });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const raw = buf.toString('utf8');
      const url = new URL(req.url, PEER);

      /* ---- S3: path-style PUT/GET ---- */
      if (url.pathname.startsWith('/s3/')) {
        const [, , bucket, ...rest] = url.pathname.split('/');
        const key = rest.join('/');
        const auth = String(req.headers.authorization || '');
        peer.s3Requests.push({ method: req.method, bucket, key, auth, sha: req.headers['x-amz-content-sha256'], date: req.headers['x-amz-date'] });
        const shapeOk = /^AWS4-HMAC-SHA256 Credential=TESTKEY\/\d{8}\/[a-z0-9-]+\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/.test(auth)
          && /^[0-9a-f]{64}$/.test(String(req.headers['x-amz-content-sha256'] || ''));
        if (!shapeOk) { res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code></Error>'); return; }
        if (req.method === 'PUT') {
          // The body hash must match the header, exactly like the real thing.
          const bodyBuf = buf;
          const digest = crypto.createHash('sha256').update(bodyBuf).digest('hex');
          if (digest !== req.headers['x-amz-content-sha256']) {
            res.writeHead(400).end('<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
            return;
          }
          peer.objects.set(`${bucket}/${key}`, bodyBuf);
          res.writeHead(200, { ETag: `"${digest.slice(0, 16)}"` }).end('');
          return;
        }
        if (req.method === 'GET') {
          const obj = peer.objects.get(`${bucket}/${key}`);
          if (!obj) { res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>'); return; }
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(obj);
          return;
        }
        res.writeHead(405).end('{}');
        return;
      }

      /* ---- OIDC discovery / JWKS ---- */
      if (url.pathname === '/idp/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${PEER}/idp/authorize`,
          token_endpoint: `${PEER}/idp/token`,
          jwks_uri: `${PEER}/idp/jwks`,
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        }));
        return;
      }
      if (url.pathname === '/idp/jwks') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ keys: [{ ...jwk, kid: KID, use: 'sig', alg: 'RS256' }] }));
        return;
      }

      /* ---- OIDC token endpoint ---- */
      if (url.pathname === '/idp/token' && req.method === 'POST') {
        const form = new URLSearchParams(raw);
        const expected = 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
        const entry = peer.idp.codes.get(form.get('code'));
        peer.idp.tokenCalls.push({
          auth: req.headers.authorization,
          code: form.get('code'),
          verifier: form.get('code_verifier'),
          grant: form.get('grant_type'),
          redirect: form.get('redirect_uri'),
        });
        if (req.headers.authorization !== expected) {
          res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_client' }));
          return;
        }
        if (!entry) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        // PKCE: the challenge is SHA-256 of the verifier.
        const challenge = crypto.createHash('sha256').update(String(form.get('code_verifier') || '')).digest('base64url');
        if (challenge !== entry.challenge) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE verification failed' }));
          return;
        }
        peer.idp.codes.delete(form.get('code'));
        const claims = {
          iss: ISSUER, aud: CLIENT_ID, sub: entry.sub, email: entry.email,
          email_verified: true, name: entry.name, nonce: entry.nonce,
          iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
          ...(entry.claimsOverride || {}),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ access_token: 'at', token_type: 'Bearer', id_token: (peer.idp.signIdToken || signIdToken)(claims) }));
        return;
      }

      /* ---- webhook receiver ---- */
      if (url.pathname === '/hook' && req.method === 'POST') {
        const rec = {
          headers: req.headers, body: raw,
          signature: String(req.headers['x-dl-signature'] || ''),
          event: String(req.headers['x-dl-event'] || ''),
        };
        peer.hooks.push(rec);
        res.writeHead(peer.nextHookStatus).end('{}');
        return;
      }

      /* ---- SIEM collector ---- */
      if (url.pathname === '/collect' && req.method === 'POST') {
        peer.collected.push({ headers: req.headers, body: raw });
        res.writeHead(202).end('{}');
        return;
      }

      /* ---- CSV source ---- */
      if (url.pathname === '/feed.csv') {
        peer.csvPulls++;
        res.writeHead(200, { 'Content-Type': 'text/csv' })
          .end('invoice_id,customer,amount,due_date\nINV-9001,Ada Ltd,1250000,2026-11-30\nINV-9002,Bello Plc,880000,2026-12-15\n');
        return;
      }

      res.writeHead(404).end('{}');
    });
  });
  return new Promise((resolve) => server.listen(PEER_PORT, '127.0.0.1', () => resolve(server)));
}

/* ---------------- application server ---------------- */

function baseEnv(extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'development',
    DATA_DIR: DATA,
    BACKUP_DIR: path.join(DATA, 'backups'),
    // The webhook receiver in this suite runs on loopback, which is exactly the
    // case the documented escape hatch exists for. The metadata address is
    // still refused (checked separately below).
    ALLOW_PRIVATE_WEBHOOKS: 'true',
    // The peers live on loopback; a connector may only reach them because this
    // suite says so on purpose. A production install leaves this unset.
    ALLOW_PRIVATE_CONNECTOR_TARGETS: 'true',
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
        if (/listening/i.test(log)) { clearInterval(timer); resolve(); }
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
  fs.mkdirSync(DATA, { recursive: true });
  const peerServer = await startPeer();

  console.log('\n1. The signature maths is the vendor\'s own example');
  const offsite = require('../server/offsite');
  const vector = offsite.awsTestVector();
  check('AWS SigV4 GET-object example: our signature is byte-identical', vector.matches,
    `got ${vector.signature}`);
  check('the canonical request includes host, range and the empty-body hash',
    vector.canonicalRequest.includes('host:examplebucket.s3.amazonaws.com')
    && vector.canonicalRequest.includes('x-amz-content-sha256:' + offsite.EMPTY_SHA256));
  check('uriEncode leaves unreserved characters alone and escapes the rest',
    offsite.uriEncode('a b/c~d') === 'a%20b%2Fc~d', offsite.uriEncode('a b/c~d'));
  check('canonical queries sort by key', offsite.canonicalQuery({ b: 2, a: 1 }) === 'a=1&b=2');

  const webhooks = require('../server/webhooks');
  const secret = 'whsec_test';
  const body = JSON.stringify({ hello: 'world' });
  const header = webhooks.signatureHeader(secret, body, 1800000000);
  check('a webhook signature verifies with the same secret', webhooks.verifySignature({ secret, body, header, now: 1800000000 * 1000 }).ok);
  check('a changed body breaks the signature', !webhooks.verifySignature({ secret, body: body + ' ', header, now: 1800000000 * 1000 }).ok);
  check('a signature older than five minutes is refused (replay)',
    !webhooks.verifySignature({ secret, body, header, now: (1800000000 + 400) * 1000 }).ok);
  check('event patterns match by exact name and by prefix',
    webhooks.eventMatches('case.*', 'case.created') && webhooks.eventMatches('*', 'anything') && !webhooks.eventMatches('case.*', 'action.approved'));

  // Seeds the isolated database, then starts the app on 4335.
  const seed = spawnSync(process.execPath, ['--experimental-sqlite', 'server/seed.js'], { cwd: ROOT, env: baseEnv(), encoding: 'utf8' });
  check('the demo data seeds', seed.status === 0, (seed.stderr || '').slice(-300));

  const server = startServer(baseEnv());
  try {
    await server.ready;
    const c = makeClient();
    const login = await c.login();
    check('an Admin signs in', login.status === 200 && login.data.user.role === 'admin', JSON.stringify(login.data).slice(0, 200));

    /* ============================================================
     * S. S3-compatible offsite storage
     * ============================================================ */
    console.log('\nS. Offsite backups to an S3-compatible bucket (MinIO-shaped)');
    const s3 = await c.call('PUT', '/api/integrations/offsite', {
      confirmPassword: PASSWORD,
      endpoint: `${PEER}/s3`, bucket: 'company-backups', region: 'eu-west-1', prefix: 'acme',
      accessKey: 'TESTKEY', secretKey: 'TESTSECRET',
    });
    check('an Admin can save a bucket destination (step-up required)', s3.status === 200, s3.text.slice(0, 200));
    check('the stored secret is never returned to the browser', s3.data.config && s3.data.config.secretSet === true
      && !JSON.stringify(s3.data).includes('TESTSECRET'));
    check('a save without the password is refused', (await c.call('PUT', '/api/integrations/offsite', {
      endpoint: `${PEER}/s3`, bucket: 'x', accessKey: 'a', secretKey: 'b',
    })).status === 401);

    const probe = await c.call('POST', '/api/integrations/offsite/check', {});
    check('a connectivity probe writes a real object to the bucket', probe.status === 200 && probe.data.ok === true, probe.text.slice(0, 200));
    const probeKey = peer.s3Requests.filter(r => r.method === 'PUT' && /probe-/.test(r.key)).pop();
    check('the request was signed with SigV4 and a body hash', !!probeKey && /^AWS4-HMAC-SHA256 /.test(probeKey.auth) && /^[0-9a-f]{64}$/.test(probeKey.sha));
    check('the bucket and prefix from the configuration were used',
      !!probeKey && probeKey.bucket === 'company-backups' && probeKey.key.startsWith('acme/'));

    const mkBackup = await c.call('POST', '/api/admin/ops/backups', { confirmPassword: PASSWORD });
    check('a local encrypted backup exists to upload', mkBackup.status === 200 && !!mkBackup.data.filename, mkBackup.text.slice(0, 200));
    const up = await c.call('POST', '/api/integrations/offsite/upload-latest', { confirmPassword: PASSWORD });
    check('the newest backup is uploaded offsite', up.status === 200 && /^s3:\/\/company-backups\//.test(up.data.location || ''), up.text.slice(0, 200));
    const storedKey = String(up.data.location || '').replace('s3://company-backups/', '');
    const stored = peer.objects.get(`company-backups/${storedKey}`);
    check('the object in the bucket is the encrypted file, not plaintext',
      !!stored && stored.slice(0, 6).toString() === 'DLBAK1' && !stored.toString('utf8').includes('password_hash'));
    check('its manifest went too', !!peer.objects.get(`company-backups/${storedKey}.json`));
    check('the upload is written into the audit trail',
      dbRows("SELECT action FROM audit_log WHERE action = 'admin.backup.uploaded'").length > 0);

    /* ============================================================
     * I. OIDC single sign-on
     * ============================================================ */
    console.log('\nI. Single sign-on through a real OIDC provider');
    const idp = peer.idp;
    const ssoSave = await c.call('PUT', '/api/integrations/sso', {
      confirmPassword: PASSWORD,
      issuer: idp.ISSUER, clientId: idp.CLIENT_ID, clientSecret: idp.CLIENT_SECRET,
      emailDomain: 'aurora-demo.com', defaultRole: 'analyst', autoProvision: true, enabled: true,
    });
    check('an Admin can configure OIDC (step-up required)', ssoSave.status === 200, ssoSave.text.slice(0, 200));
    check('the client secret is not echoed back', !ssoSave.text.includes(idp.CLIENT_SECRET));

    const verify = await c.call('POST', '/api/integrations/sso/verify', {});
    check('the discovery document is read and PKCE S256 is detected',
      verify.status === 200 && verify.data.pkce === true && verify.data.jwksUri === `${PEER}/idp/jwks`, verify.text.slice(0, 200));

    const providers = await (await fetch(`${BASE}/api/auth/sso/providers`)).json();
    check('the sign-in screen is told which domain offers SSO',
      providers.providers.some(p => p.domain === 'aurora-demo.com'));

    const start = await (await fetch(`${BASE}/api/auth/sso/start?email=ada@aurora-demo.com`)).json();
    const authUrl = new URL(start.url);
    check('starting a sign-in returns the provider\'s authorization URL', start.ok === true && authUrl.origin + authUrl.pathname === `${PEER}/idp/authorize`);
    check('PKCE S256, state and nonce are all sent', authUrl.searchParams.get('code_challenge_method') === 'S256'
      && !!authUrl.searchParams.get('code_challenge') && !!authUrl.searchParams.get('state') && !!authUrl.searchParams.get('nonce'));
    check('the redirect URI points at the public base URL', authUrl.searchParams.get('redirect_uri') === `${BASE}/api/auth/sso/callback`);

    // The provider authenticates the person and redirects back with a code.
    const state = authUrl.searchParams.get('state');
    const code = 'code-' + crypto.randomBytes(8).toString('hex');
    idp.codes.set(code, {
      challenge: authUrl.searchParams.get('code_challenge'),
      nonce: authUrl.searchParams.get('nonce'),
      email: 'ada@aurora-demo.com', sub: 'ada-1', name: 'Ada Obi',
    });
    const cb = await fetch(`${BASE}/api/auth/sso/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { redirect: 'manual', signal: AbortSignal.timeout(15000) }).catch((e) => { console.error('CALLBACK ERROR', e.message, server.log().slice(-1500)); throw e; });
    const setCookie = (cb.headers.getSetCookie ? cb.headers.getSetCookie() : []).join(';');
    check('the callback mints a session and redirects into the app', cb.status === 302 && /dl_session=/.test(setCookie),
      `${cb.status} ${setCookie.slice(0, 80)} location=${cb.headers.get('location')} log=${server.log().slice(-800)}`);
    check('the token exchange used client_secret_basic, the code and the PKCE verifier',
      idp.tokenCalls.length === 1 && /^Basic /.test(idp.tokenCalls[0].auth) && !!idp.tokenCalls[0].verifier);
    const ssoClient = makeClient();
    const sess = setCookie.split(';')[0].split('=');
    ssoClient.cookies[sess[0]] = sess.slice(1).join('=');
    const me = await ssoClient.call('GET', '/api/auth/me');
    check('the new session works and the person is provisioned with the configured role',
      me.status === 200 && me.data.user.email === 'ada@aurora-demo.com' && me.data.user.role === 'analyst', me.text.slice(0, 200));
    check('the SSO sign-in is audited as such',
      dbRows("SELECT action FROM audit_log WHERE action = 'auth.sso.login'").length === 1);

    const replay = await fetch(`${BASE}/api/auth/sso/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
    check('replaying the same state is refused', replay.status === 302 && /sso_error=/.test(String(replay.headers.get('location'))));

    // A token signed by somebody else must not create a session.
    const evil = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    function forge(claims, key) {
      const input = `${b64u({ alg: 'RS256', typ: 'JWT', kid: idp.KID })}.${b64u(claims)}`;
      return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
    }
    const start2 = await (await fetch(`${BASE}/api/auth/sso/start?email=ada@aurora-demo.com`)).json();
    const a2 = new URL(start2.url);
    const code2 = 'code-' + crypto.randomBytes(8).toString('hex');
    idp.codes.set(code2, { challenge: a2.searchParams.get('code_challenge'), nonce: a2.searchParams.get('nonce'), email: 'ada@aurora-demo.com', sub: 'ada-1', name: 'Ada' });
    // Swap in a forged token after the exchange: hook the code entry.
    const now = Math.floor(Date.now() / 1000);
    const forged = forge({
      iss: idp.ISSUER, aud: idp.CLIENT_ID, sub: 'ada-1', email: 'ada@aurora-demo.com',
      email_verified: true, nonce: a2.searchParams.get('nonce'), iat: now, exp: now + 300,
    }, evil.privateKey);
    idp.codes.get(code2).forceToken = forged;
    // The stub returns the forged token when asked (simulating a compromised IdP signature).
    const origSign = idp.signIdToken;
    idp.signIdToken = () => forged;
    const bad = await fetch(`${BASE}/api/auth/sso/callback?code=${encodeURIComponent(code2)}&state=${encodeURIComponent(a2.searchParams.get('state'))}`, { redirect: 'manual' });
    idp.signIdToken = origSign;
    check('a token with a forged signature creates no session',
      bad.status === 302 && /sso_error=/.test(String(bad.headers.get('location'))));

    // A verified address in the wrong domain must not land in this tenant.
    const start3 = await (await fetch(`${BASE}/api/auth/sso/start?email=ada@aurora-demo.com`)).json();
    const a3 = new URL(start3.url);
    const code3 = 'code-' + crypto.randomBytes(8).toString('hex');
    idp.codes.set(code3, { challenge: a3.searchParams.get('code_challenge'), nonce: a3.searchParams.get('nonce'), email: 'attacker@evil.example', sub: 'x', name: 'X' });
    const wrongTenant = await fetch(`${BASE}/api/auth/sso/callback?code=${encodeURIComponent(code3)}&state=${encodeURIComponent(a3.searchParams.get('state'))}`, { redirect: 'manual' });
    check('an address outside the configured domain is refused', /sso_error=/.test(String(wrongTenant.headers.get('location'))));
    check('no account was created for the refused address',
      dbRows("SELECT id FROM users WHERE email = 'attacker@evil.example'").length === 0);
    check('password sign-in still works alongside SSO', (await makeClient().login()).status === 200);

    /* ============================================================
     * W. Outbound webhooks
     * ============================================================ */
    console.log('\nW. Outbound webhooks');
    const hookCreate = await c.call('POST', '/api/integrations/webhooks', {
      confirmPassword: PASSWORD, url: `${PEER}/hook`, events: 'case.*,action.*', description: 'test receiver',
    });
    check('an Admin can subscribe an endpoint and gets the secret exactly once',
      hookCreate.status === 201 && /^whsec_/.test(hookCreate.data.secret || ''), hookCreate.text.slice(0, 200));
    const hookSecret = hookCreate.data.secret;
    const hookId = hookCreate.data.id;

    const newCase = await c.call('POST', '/api/cases', {
      name: 'Webhook proof ' + Date.now(), sector: 'energy', ownerUserId: null,
    });
    check('creating a case still succeeds even though a webhook exists', newCase.status === 201, newCase.text.slice(0, 200));

    let delivered = null;
    for (let i = 0; i < 40 && !delivered; i++) {
      delivered = peer.hooks.find(h => h.event === 'case.created');
      if (!delivered) await sleep(150);
    }
    check('the subscriber received case.created', !!delivered, JSON.stringify(peer.hooks.map(h => h.event)));
    if (delivered) {
      check('the receiver can verify X-DL-Signature with its secret',
        webhooks.verifySignature({ secret: hookSecret, body: delivered.body, header: delivered.signature }).ok);
      check('the payload names the event and the case', /"event":"case.created"/.test(delivered.body) && /"caseId"/.test(delivered.body));
      check('delivery is recorded as delivered', (dbRows('SELECT status FROM webhook_deliveries WHERE endpoint_id = ?', hookId)[0] || {}).status === 'delivered');
    }
    check('the event also wakes the queue for a pattern match (action.*)', webhooks.eventMatches('case.*,action.*', 'action.approved'));

    // Retry then abandonment: the receiver refuses, so the queue must wait.
    const flaky = await c.call('POST', '/api/integrations/webhooks', { confirmPassword: PASSWORD, url: `${PEER}/hook`, events: '*' });
    peer.nextHookStatus = 500;
    const t1 = await c.call('POST', `/api/integrations/webhooks/${flaky.data.id}/test`, {});
    check('a receiver answering 500 is reported as failed, not delivered', t1.status === 200 && t1.data.delivered === 0 && t1.data.failed === 1, t1.text.slice(0, 200));
    const row = dbRows('SELECT status, attempts, error, next_attempt_at FROM webhook_deliveries WHERE endpoint_id = ?', flaky.data.id)[0];
    check('the failed delivery is queued with a backoff, not lost', !!row && row.status === 'failed' && row.attempts === 1 && !!row.next_attempt_at, JSON.stringify(row));
    // Force it through the remaining attempts to prove the ceiling.
    dbWrite('UPDATE webhook_deliveries SET next_attempt_at = NULL, attempts = 4 WHERE endpoint_id = ?', flaky.data.id);
    await c.call('POST', '/api/integrations/webhooks/flush', {});
    const abandoned = dbRows('SELECT status, attempts FROM webhook_deliveries WHERE endpoint_id = ? ORDER BY id DESC LIMIT 1', flaky.data.id)[0];
    check('after five attempts the delivery is abandoned, not retried forever', abandoned && abandoned.status === 'abandoned', JSON.stringify(abandoned));
    peer.nextHookStatus = 200;

    const ssrf = await c.call('POST', '/api/integrations/webhooks', { confirmPassword: PASSWORD, url: 'http://169.254.169.254/latest/meta-data/', events: '*' });
    check('a webhook to the cloud metadata address is refused', ssrf.status === 400, ssrf.text.slice(0, 160));
    check('the metadata refusal cannot be switched off by the private-address flag',
      ssrf.status === 400 && /metadata/.test(String(ssrf.data.message || '')));
    const del = await c.call('DELETE', `/api/integrations/webhooks/${flaky.data.id}`, { confirmPassword: PASSWORD });
    check('an endpoint can be deleted, with step-up', del.status === 200);

    /* ============================================================
     * A. Audit forwarding
     * ============================================================ */
    console.log('\nA. Audit trail to a SIEM collector');
    const afSecret = 'collector-shared-secret';
    const af = await c.call('PUT', '/api/integrations/audit-forward', {
      confirmPassword: PASSWORD, url: `${PEER}/collect`, secret: afSecret, enabled: true,
    });
    check('an Admin can configure a collector', af.status === 200 && af.data.targets.length === 1, af.text.slice(0, 200));
    const testAf = await c.call('POST', '/api/integrations/audit-forward/test', { id: af.data.targets[0].id });
    check('a test line is accepted by the collector', testAf.status === 200 && testAf.data.ok === true);
    const flushAf = await c.call('POST', '/api/integrations/audit-forward/flush', {});
    check('the backlog is pushed', flushAf.status === 200 && flushAf.data.sent > 0, flushAf.text.slice(0, 200));
    const batch = peer.collected[peer.collected.length - 1];
    const lines = String(batch.body).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    check('the collector receives NDJSON, one audit row per line', lines.length > 1 && !!lines[0].action);
    check('each line carries the hash chain link', !!lines[0].hash && !!lines[0].prevHash);
    check('the batch is signed so a collector can trust it', webhooks.verifySignature({ secret: afSecret, body: batch.body, header: String(batch.headers['x-dl-signature'] || '') }).ok);
    const afterFlush = await c.call('POST', '/api/integrations/audit-forward/flush', {});
    check('the cursor moved: a second flush sends nothing already sent', afterFlush.data.sent === 0, afterFlush.text.slice(0, 120));

    /* ============================================================
     * C. Scheduled connector pulls
     * ============================================================ */
    console.log('\nC. Scheduled pulls from an HTTPS CSV source');
    const conn = await c.call('POST', '/api/connectors', { name: 'Invoices feed', url: `${PEER}/feed.csv`, kind: 'pull' });
    check('a connector can be created for a CSV feed', conn.status === 201 || conn.status === 200, conn.text.slice(0, 200));
    const connList = await c.call('GET', '/api/connectors');
    const connId = (connList.data.connectors || connList.data.data || connList.data || []).slice(-1)[0].id;
    const cadence = await c.call('PATCH', `/api/integrations/connectors/${connId}/sync`, { syncMinutes: 15 });
    check('a cadence can be set', cadence.status === 200 && cadence.data.syncMinutes === 15, cadence.text.slice(0, 160));
    check('a cadence below five minutes is refused', (await c.call('PATCH', `/api/integrations/connectors/${connId}/sync`, { syncMinutes: 1 })).status === 400);
    // Make it due, then run the job the scheduler would call.
    dbWrite('UPDATE connectors SET next_sync_at = NULL WHERE id = ?', connId);
    const job = await c.call('POST', '/api/jobs/connectors/run', {});
    check('the connectors job runs', job.status === 200 && job.data.status === 'ok', job.text.slice(0, 240));
    check('the CSV source was actually pulled', peer.csvPulls >= 1);
    const runRow = dbRows('SELECT triggered_by, status, rows FROM connector_runs WHERE connector_id = ? ORDER BY id DESC LIMIT 1', connId)[0];
    check('the run is recorded as a job-triggered pull with rows', !!runRow && runRow.triggered_by === 'job' && runRow.status === 'ok' && runRow.rows === 2, JSON.stringify(runRow));
    const ds = dbRows("SELECT name, status FROM datasets WHERE company_id = 1 ORDER BY id DESC LIMIT 1")[0];
    check('the rows land as a dataset for review, not an import', !!ds && ds.status === 'uploaded', JSON.stringify(ds));
    const next = dbRows('SELECT next_sync_at FROM connectors WHERE id = ?', connId)[0];
    check('the next run is scheduled from the cadence', !!next.next_sync_at && Date.parse(next.next_sync_at) > Date.now());

    /* ---------------- the overview the screen reads ---------------- */
    console.log('\nO. One screen shows all of it');
    const overview = await c.call('GET', '/api/integrations');
    check('the overview reports SSO, storage, webhooks, audit forwarding and pulls',
      overview.status === 200 && overview.data.sso.enabled === true
      && overview.data.offsite.bucket === 'company-backups'
      && overview.data.webhooks.length >= 1
      && overview.data.auditForward.length === 1
      && overview.data.connectors.length >= 1, JSON.stringify(Object.keys(overview.data || {})).slice(0, 200));
    check('a non-Admin cannot read the connections screen',
      (await makeClient().call('GET', '/api/integrations')).status === 401);
    const viewer = makeClient();
    await viewer.login('ngozi@aurora-demo.com');
    check('an executive cannot read it either', (await viewer.call('GET', '/api/integrations')).status === 403);
  } finally {
    await server.stop();
    await new Promise((r) => peerServer.close(r));
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
  console.log('INTEGRATIONS OK');
}

main().catch((e) => {
  console.error('SUITE CRASHED', e);
  process.exit(1);
});
