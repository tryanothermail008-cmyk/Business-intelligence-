'use strict';
/**
 * Production-readiness proof (TODO.md Phases 0-6).
 *
 * Runs its own server, its own data directory and a local HTTP "mail gateway"
 * on 127.0.0.1, so every claim below is made against code doing real work:
 *
 *   C. Configuration fails closed     - each unsafe production setting is refused, and a
 *                                       real boot with those settings exits non-zero.
 *   O. Observability                  - health, readiness, Prometheus metrics, request ids,
 *                                       and an unhandled error reaching the error webhook.
 *   R. Password reset (the P0 fix)    - the token is never in the HTTP response; it goes
 *                                       out by mail; it is single-use; re-issuing kills the
 *                                       previous link; unknown addresses leak nothing.
 *   M. Mail accounting                - 'sent' only when a transport accepted it; a refusal is
 *                                       recorded as failed with the reason; retries are counted.
 *   J. Jobs                           - authenticated by CRON_SECRET or an Admin only; recorded;
 *                                       a second caller cannot duplicate a running job.
 *   P. Retention & erasure            - the purge really deletes, dry-run really does not,
 *                                       erasure anonymises a person and keeps the audit trail.
 *   B. Backups                        - encrypted at rest, hash-checked, tamper-detected,
 *                                       restorable, and no password means no backup.
 *   S. Identity hardening (last)      - MFA enforced by policy, TOTP + recovery codes, session
 *                                       revoke, password reuse refused, temp passwords, step-up.
 *
 * Run: npm run test:prod   (needs ports 4331, 4332 and 4399 free)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { authenticator } = require('otplib');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'dl-prod-test');
const PORT = 4331;
const PORT2 = 4332;
const SINK_PORT = 4399;
const BASE = `http://localhost:${PORT}`;
const BASE2 = `http://localhost:${PORT2}`;
const PASSWORD = 'ChangeMe!2026';
const CRON = crypto.randomBytes(32).toString('hex');
const METRICS_TOKEN = crypto.randomBytes(16).toString('hex');
const APP_KEY = crypto.randomBytes(32).toString('base64');
const SINK_TOKEN = 'sink-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- tiny HTTP client with a cookie jar ---------------- */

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
    return { status: res.status, data, headers: res.headers, text };
  }
  return {
    cookies, call,
    login: (email, password = PASSWORD) => call('POST', '/api/auth/login', { email, password }),
    logout: () => call('POST', '/api/auth/logout', {}),
  };
}

function dbRows(sql, ...params) {
  const db = new DatabaseSync(path.join(DATA, 'decisionlayer.db'), { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function dbWrite(sql, ...params) {
  const db = new DatabaseSync(path.join(DATA, 'decisionlayer.db'));
  try { return db.prepare(sql).run(...params); } finally { db.close(); }
}

/* ---------------- local mail / error sink ---------------- */

function startSink() {
  const state = { mail: [], errors: [], failFor: [/fail@/i] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch (e) { body = { raw }; }
      if (req.url.startsWith('/errors')) {
        state.errors.push({ headers: req.headers, body });
        res.writeHead(202).end('{}');
        return;
      }
      if (req.url.startsWith('/mail')) {
        const auth = String(req.headers.authorization || '');
        if (auth !== `Bearer ${SINK_TOKEN}`) { res.writeHead(401).end('bad token'); return; }
        const mustFail = state.failFor.some((re) => re.test(String(body.to || '')));
        state.mail.push({ ...body, failed: mustFail });
        if (mustFail) { res.writeHead(502).end('gateway refuses for this recipient'); return; }
        res.writeHead(200).end('{"id":"sink-ok"}');
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  return new Promise((resolve) => server.listen(SINK_PORT, '127.0.0.1', () => resolve({ server, state })));
}

/* ---------------- server lifecycle ---------------- */

function baseEnv(extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'development',
    DATA_DIR: DATA,
    PORT: String(PORT),
    APP_ENCRYPTION_KEY: APP_KEY,
    CRON_SECRET: CRON,
    METRICS_TOKEN,
    MAIL_TRANSPORT: 'http',
    ERROR_PROBE: 'true',
    MAIL_HTTP_URL: `http://127.0.0.1:${SINK_PORT}/mail`,
    MAIL_HTTP_TOKEN: SINK_TOKEN,
    MAIL_FROM: 'Decision Layer <no-reply@decisionlayer.test>',
    ERROR_WEBHOOK_URL: `http://127.0.0.1:${SINK_PORT}/errors`,
    PUBLIC_BASE_URL: BASE,
    JOBS_ENABLED: 'false',
    COOKIE_SECURE: 'false',
    ...extra,
  };
}

const CHILDREN = [];
process.on('exit', () => { for (const c of CHILDREN) { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } } });

function startServer(env, port, { expectExit = false } = {}) {
  const child = spawn(process.execPath, ['--experimental-sqlite', 'server/index.js'], {
    cwd: ROOT, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  CHILDREN.push(child);
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  return {
    child,
    log: () => log,
    exited,
    ready: new Promise((resolve, reject) => {
      const t0 = Date.now();
      const timer = setInterval(() => {
        if (/listening/i.test(log)) { clearInterval(timer); resolve(); }
        else if (expectExit && /Refusing to start/.test(log)) { clearInterval(timer); resolve(); }
        else if (Date.now() - t0 > 30000) { clearInterval(timer); reject(new Error('server did not start: ' + log.slice(-500))); }
      }, 200);
    }),
    stop: () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGKILL'); }),
  };
}

async function main() {
  // The suite itself also drives the server modules directly (claims, keys,
  // decryption), so point them at the same isolated directory and key as the
  // child process. Without this they would touch the developer's own data.
  process.env.DATA_DIR = DATA;
  process.env.APP_ENCRYPTION_KEY = APP_KEY;
  process.env.NODE_ENV = 'development';

  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const sink = await startSink();

  // Seed the isolated data directory with the same demo data the product ships.
  const seed = spawnSync(process.execPath, ['--experimental-sqlite', 'server/seed.js'], {
    cwd: ROOT, env: baseEnv(), encoding: 'utf8',
  });
  check('the demo data seeds into the isolated directory', seed.status === 0, (seed.stderr || '').slice(-200));

  /* ============================================================
   * C. Configuration fails closed (pure validation, no boot)
   * ============================================================ */
  console.log('\nC. An unsafe production configuration is refused');
  const config = require('../server/config');
  const prodEnv = (extra = {}) => ({
    NODE_ENV: 'production',
    DATA_DIR: '/var/lib/decisionlayer',
    BACKUP_DIR: '/var/backups/decisionlayer',
    APP_ENCRYPTION_KEY: APP_KEY,
    SEED_PASSWORD: 'a-real-password-not-the-demo-one',
    COOKIE_SECURE: 'true',
    CRON_SECRET: CRON,
    MAIL_TRANSPORT: 'http',
    ERROR_PROBE: 'true',
    MAIL_HTTP_URL: 'https://mail.example.com/send',
    PUBLIC_BASE_URL: 'https://decisionlayer.example.com',
    ...extra,
  });
  const codes = (env) => config.validate(config.buildConfig(env, { paths: { DATA_DIR: env.DATA_DIR, BACKUP_DIR: env.BACKUP_DIR } })).errors.map((e) => e.code);

  check('a full production environment produces no errors', codes(prodEnv()).length === 0, codes(prodEnv()).join(','));
  check('a missing or placeholder encryption key is refused', codes(prodEnv({ APP_ENCRYPTION_KEY: 'CHANGE_ME_32_BYTE_BASE64_KEY_HERE' })).includes('APP_KEY'));
  check('temporary storage is refused in production', codes(prodEnv({ DATA_DIR: '/tmp/dl-bad' })).includes('EPHEMERAL_STORAGE'));
  check('an insecure cookie flag is refused in production', codes(prodEnv({ COOKIE_SECURE: 'false' })).includes('COOKIE_INSECURE'));
  check('the published demo password is refused in production', codes(prodEnv({ SEED_PASSWORD: 'ChangeMe!2026' })).includes('SEED_PASSWORD'));
  check('an undeliverable mail transport is refused in production', codes(prodEnv({ MAIL_TRANSPORT: 'outbox' })).includes('MAIL_NOT_CONFIGURED'));
  check('a short cron secret is refused in production', codes(prodEnv({ CRON_SECRET: 'short' })).includes('CRON_SECRET'));
  check('the same environment is only warnings in development',
    config.validate(config.buildConfig({ NODE_ENV: 'development', DATA_DIR: '/tmp/dl-dev' }, { paths: { DATA_DIR: '/tmp/dl-dev', BACKUP_DIR: '/tmp/dl-dev/backups' } })).errors.length === 0);

  const badBoot = startServer({
    ...process.env, NODE_ENV: 'production', DATA_DIR: '/tmp/dl-boot-refusal', PORT: String(4398),
    COOKIE_SECURE: 'false', CRON_SECRET: '', MAIL_TRANSPORT: 'outbox',
    APP_ENCRYPTION_KEY: 'CHANGE_ME_32_BYTE_BASE64_KEY_HERE',
  }, 4398, { expectExit: true });
  await badBoot.ready.catch(() => {});
  const exitCode = await Promise.race([badBoot.exited, sleep(8000).then(() => 'still-running')]);
  check('a real production boot with those settings exits instead of serving', exitCode !== 0 && exitCode !== 'still-running', String(exitCode));
  check('...and says what is wrong, item by item', /Refusing to start/.test(badBoot.log()) && /APP_KEY/.test(badBoot.log()) && /MAIL_NOT_CONFIGURED/.test(badBoot.log()));
  if (exitCode === 'still-running') badBoot.stop();

  // The guard must not be so strict that it blocks a correct deployment:
  // a full production environment must actually serve, and say so.
  const checkDir = path.join(os.homedir(), '.dl-prodcheck');
  fs.rmSync(checkDir, { recursive: true, force: true });
  const goodBoot = startServer({
    ...baseEnv(),
    NODE_ENV: 'production',
    DATA_DIR: path.join(checkDir, 'data'),
    BACKUP_DIR: path.join(checkDir, 'backups'),
    COOKIE_SECURE: 'true',
    SEED_PASSWORD: 'NotTheDemoPassword!1',
    PUBLIC_BASE_URL: 'https://decisions.example.com',
    JOBS_ENABLED: 'true',
  }, 4333);
  await goodBoot.ready;
  const prodReadyRes = await fetch('http://localhost:4333/api/ready');
  const prodReadyBody = await prodReadyRes.json();
  check('a correct production configuration DOES start and report ready',
    prodReadyRes.status === 200 && prodReadyBody.prodReady === true && prodReadyBody.configErrors.length === 0,
    JSON.stringify(prodReadyBody).slice(0, 200));
  check('...with only optional warnings, not blocking errors',
    prodReadyBody.warnings.every((c) => ['NO_ERROR_SINK', 'NO_METRICS_TOKEN', 'MFA_SOFT', 'NO_PUBLIC_URL'].includes(c)),
    prodReadyBody.warnings.join(','));
  await goodBoot.stop();
  fs.rmSync(checkDir, { recursive: true, force: true });

  /* ============================================================
   * Start the server under test
   * ============================================================ */
  const srv = startServer(baseEnv(), PORT);
  await srv.ready;
  const admin = makeClient();
  const login = await admin.login('admin@aurora-demo.com');
  check('the server starts with the test configuration and an Admin can sign in', login.status === 200, JSON.stringify(login.data).slice(0, 120));

  /* ============================================================
   * O. Observability
   * ============================================================ */
  console.log('\nO. Observability');
  const health = await fetch(`${BASE}/api/health`);
  const healthBody = await health.json();
  check('liveness answers without a session', health.status === 200 && healthBody.ok === true);
  check('a request id is issued and echoed', /^[a-f0-9]{16}$/.test(health.headers.get('x-request-id') || ''));
  const echo = await fetch(`${BASE}/api/health`, { headers: { 'X-Request-Id': 'test-request-1234' } });
  check('a supplied request id is honoured (so logs can be joined to a ticket)', echo.headers.get('x-request-id') === 'test-request-1234');

  const ready = await fetch(`${BASE}/api/ready`);
  const readyBody = await ready.json();
  check('readiness answers 200 and names the checks', ready.status === 200 && Array.isArray(readyBody.checks) && readyBody.checks.length >= 4, String(ready.status));
  check('readiness reports the schema as applied', readyBody.checks.some((c) => c.check === 'database answers and the schema is applied' && c.tables >= 30));
  check('readiness separates "can serve" from "would run a company on this"', readyBody.ok === true && typeof readyBody.prodReady === 'boolean');

  check('metrics are not public', (await fetch(`${BASE}/api/metrics`)).status === 401);
  const metricsRes = await fetch(`${BASE}/api/metrics`, { headers: { Authorization: `Bearer ${METRICS_TOKEN}` } });
  const metricsText = await metricsRes.text();
  check('metrics answer in Prometheus text format for the token holder',
    metricsRes.status === 200 && /text\/plain/.test(metricsRes.headers.get('content-type') || '') && /decision_layer_up 1/.test(metricsText));
  check('metrics carry real request counters', /http_requests_total\{/.test(metricsText));
  check('metrics carry a duration histogram', /http_request_duration_seconds_bucket\{/.test(metricsText));

  // An unhandled error must be logged, counted and posted to the error sink.
  const beforeErrors = sink.state.errors.length;
  // Malformed JSON is now answered as a 400 by the body-parser guard (see
  // attack-tests group D), so the unhandled-error path is provoked on purpose.
  const broken = await fetch(`${BASE}/api/__probe/error`);
  const brokenBody = await broken.json().catch(() => ({}));
  check('an unhandled error gets a 500-shaped reply with a request id to quote',
    broken.status === 500 && !!brokenBody.requestId, `${broken.status} ${JSON.stringify(brokenBody).slice(0, 80)}`);
  await sleep(600);
  check('the unhandled error reaches the error webhook', sink.state.errors.length > beforeErrors,
    `${sink.state.errors.length} vs ${beforeErrors}`);
  check('the webhook payload carries ids, not personal data',
    sink.state.errors.length > 0 && !/password/i.test(JSON.stringify(sink.state.errors[sink.state.errors.length - 1].body)));
  const accessLines = srv.log().split('\n').filter((l) => l.trim().startsWith('{'));
  check('the access log is one JSON object per line', accessLines.some((l) => { try { const o = JSON.parse(l); return o.msg === 'request' && o.status; } catch (e) { return false; } }));

  /* ============================================================
   * R. Password reset - the P0 security fix
   * ============================================================ */
  console.log('\nR. Password reset never returns the token');
  const anon = makeClient();
  const mailBefore = sink.state.mail.length;
  const forgot = await anon.call('POST', '/api/auth/password/forgot', { email: 'bisi@aurora-demo.com' });
  const forgotJson = JSON.stringify(forgot.data);
  check('forgot-password answers 200', forgot.status === 200, String(forgot.status));
  check('the response contains no reset token', !/token/i.test(forgotJson) && !forgot.data.token, forgotJson.slice(0, 160));
  check('the response no longer pretends to be an email', !forgot.data.simulatedEmail);
  check('the message does not confirm that the address exists', /if that email exists/i.test(String(forgot.data.message)));

  const resetMail = sink.state.mail.filter((m) => m.kind === 'password_reset').slice(-1)[0];
  check('the reset link is delivered through the mail transport', !!resetMail && sink.state.mail.length > mailBefore);
  const tokenMatch = resetMail && /#\/reset\?token=([A-Za-z0-9_-]+)/.exec(resetMail.text || '');
  const token = tokenMatch ? tokenMatch[1] : null;
  check('the delivered message carries a one-time link', !!token);

  const outboxReset = dbRows("SELECT * FROM email_outbox WHERE kind = 'password_reset' ORDER BY id DESC LIMIT 1")[0];
  check('the outbox records it as sent, with the transport named',
    outboxReset && outboxReset.status === 'sent' && outboxReset.transport === 'http' && !!outboxReset.sent_at,
    outboxReset ? `${outboxReset.status}/${outboxReset.transport}` : 'no row');
  check('the stored copy is redacted - the token is not kept in the database',
    outboxReset && token && !String(outboxReset.body).includes(token) && /\[redacted\]|#\/reset\?token=/.test(String(outboxReset.body)));

  const newPassword = 'Zebra-Harbour-42!x';
  const reset = await anon.call('POST', '/api/auth/password/reset', { token, newPassword });
  check('the link sets a new password', reset.status === 200, JSON.stringify(reset.data).slice(0, 120));
  const reuse = await anon.call('POST', '/api/auth/password/reset', { token, newPassword: 'Another-Valid-99!z' });
  check('the same link cannot be used twice', reuse.status === 400, String(reuse.status));
  const oldLogin = await makeClient().login('bisi@aurora-demo.com', PASSWORD);
  const newLogin = await makeClient().login('bisi@aurora-demo.com', newPassword);
  check('the old password stops working', oldLogin.status === 401, String(oldLogin.status));
  check('the new password works', newLogin.status === 200, String(newLogin.status));

  // Re-issuing a link kills the one before it.
  await anon.call('POST', '/api/auth/password/forgot', { email: 'bisi@aurora-demo.com' });
  const firstLink = (sink.state.mail.filter((m) => m.kind === 'password_reset').slice(-1)[0].text.match(/#\/reset\?token=([A-Za-z0-9_-]+)/) || [])[1];
  await anon.call('POST', '/api/auth/password/forgot', { email: 'bisi@aurora-demo.com' });
  const secondLink = (sink.state.mail.filter((m) => m.kind === 'password_reset').slice(-1)[0].text.match(/#\/reset\?token=([A-Za-z0-9_-]+)/) || [])[1];
  check('asking again invalidates the previous link',
    (await anon.call('POST', '/api/auth/password/reset', { token: firstLink, newPassword: 'Another-Valid-77!z' })).status === 400);
  check('...and the newest link works', (await anon.call('POST', '/api/auth/password/reset', { token: secondLink, newPassword: newPassword })).status === 200);

  const unknownMail = sink.state.mail.length;
  const unknown = await anon.call('POST', '/api/auth/password/forgot', { email: 'nobody-here@example.com' });
  check('an unknown address gets the same reply', unknown.status === 200 && unknown.data.message === forgot.data.message);
  check('...and no mail is sent for it', sink.state.mail.length === unknownMail);

  /* ============================================================
   * M. Mail accounting
   * ============================================================ */
  console.log('\nM. Mail is recorded honestly');
  const mailer = require('../server/mailer');
  check('redaction removes tokens from stored copies',
    !mailer.redact('link /#/reset?token=abcdefghijklmnopqrstuvwx', ['abcdefghijklmnopqrstuvwx']).includes('abcdefghijklmnopqrstuvwx'));

  const failing = await admin.call('POST', '/api/schedules', {
    name: `Failing digest ${Date.now().toString().slice(-5)}`,
    cadence: 'daily', recipients: 'fail@example.com', format: 'stakeholder_digest',
  });
  check('a schedule can be created for a recipient the gateway will refuse', failing.status === 200 || failing.status === 201, String(failing.status));
  const schedName = (failing.data && failing.data.schedules ? failing.data.schedules[0].name : null);
  const schedRow = dbRows('SELECT id, name FROM schedules ORDER BY id DESC LIMIT 1')[0];
  check('the new schedule is stored', !!schedRow && !!schedName, JSON.stringify(failing.data).slice(0, 120));
  // Make it due now (the app schedules the next run a day ahead).
  dbWrite('UPDATE schedules SET next_run_at = NULL WHERE id = ?', schedRow.id);
  const runDue = await fetch(`${BASE}/api/jobs/scheduler/run`, { headers: { Authorization: `Bearer ${CRON}` } });
  check('the scheduler job runs when the cron secret is presented', runDue.status === 200, String(runDue.status));
  const failedMail = dbRows("SELECT * FROM email_outbox WHERE status = 'failed' ORDER BY id DESC LIMIT 1")[0];
  check('a refused message is stored as failed, with the reason',
    !!failedMail && /502|refus/i.test(String(failedMail.error || '')), failedMail ? String(failedMail.error).slice(0, 80) : 'no failed row');
  check('a message is never marked sent when the transport refused it',
    !!failedMail && !failedMail.sent_at);

  const retried = await admin.call('POST', '/api/admin/ops/jobs/mail-retry/run', {});
  check('the retry job picks failed messages up and counts the attempt',
    retried.status === 200 && !!(retried.data.detail || {}).attempted,
    JSON.stringify(retried.data).slice(0, 140));

  /* ============================================================
   * J. Jobs
   * ============================================================ */
  console.log('\nJ. Scheduled jobs are authenticated and recorded');
  check('jobs are not reachable without a credential', (await fetch(`${BASE}/api/jobs`)).status === 401);
  check('a wrong bearer token is refused',
    (await fetch(`${BASE}/api/jobs/scheduler/run`, { headers: { Authorization: `Bearer ${'x'.repeat(32)}` } })).status === 401);
  const catalogueRes = await fetch(`${BASE}/api/jobs`, { headers: { Authorization: `Bearer ${CRON}` } });
  const catalogue = await catalogueRes.json();
  check('the cron credential can read the job catalogue', catalogueRes.status === 200 && catalogue.jobs.length >= 5);
  check('every job states what it does', catalogue.jobs.every((j) => j.description && j.description.length > 20));

  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');
  check('an analyst cannot run jobs', (await analyst.call('POST', '/api/admin/ops/jobs/retention/run', {})).status === 403);
  check('an unknown job is a 404, not a crash',
    (await fetch(`${BASE}/api/jobs/not-a-job/run`, { headers: { Authorization: `Bearer ${CRON}` } })).status === 404);

  const manual = await admin.call('POST', '/api/admin/ops/jobs/retention/run', { dryRun: true });
  check('an Admin can run a job from the UI path', manual.status === 200 && manual.data.ok === true, String(manual.status));
  const runs = dbRows('SELECT * FROM job_runs ORDER BY id DESC LIMIT 5');
  check('runs are recorded with trigger, status and duration',
    runs.length >= 2 && runs.every((r) => ['ok', 'skipped', 'failed'].includes(r.status)) && runs.some((r) => r.trigger === 'cron') && runs.some((r) => r.trigger === 'manual'));
  check('a failing-safe run leaves a finished_at', runs.every((r) => r.finished_at));

  // Overlap: a second claim on a running job must not start a second run.
  const jobsMod = require('../server/jobs');
  const first = jobsMod.claim('scheduler', { trigger: 'test' });
  const second = jobsMod.claim('scheduler', { trigger: 'test' });
  check('two schedulers cannot run the same job at once', first.claimed === true && second.claimed === false);
  if (first.claimed) dbWrite("UPDATE job_runs SET status='ok', finished_at = ? WHERE id = ?", new Date().toISOString(), first.id);

  /* ============================================================
   * P. Retention and erasure
   * ============================================================ */
  console.log('\nP. Retention executes, and erasure keeps the audit trail');
  const plan = await admin.call('GET', '/api/admin/ops/retention');
  check('the retention plan lists the operational tables', plan.status === 200 && plan.data.plan.length >= 8);
  check('the plan says business data is not touched by the timer', /never deleted by a timer/i.test(String(plan.data.note)));

  check('a purge without the password is refused with step-up',
    (await admin.call('POST', '/api/admin/ops/retention/purge', {}))
      .data.error === 'step_up_required');
  const dry = await admin.call('POST', '/api/admin/ops/retention/purge', { dryRun: true, confirmPassword: PASSWORD });
  check('a dry run deletes nothing', dry.status === 200 && dry.data.deleted === 0, JSON.stringify(dry.data).slice(0, 120));

  // Age some real rows so the purge has something to remove.
  const throwaway = makeClient(); await throwaway.login('yusuf@aurora-demo.com');
  await throwaway.logout();
  const old = new Date(Date.now() - 400 * 864e5).toISOString();
  dbWrite("UPDATE sessions SET created_at = ?, last_seen = ? WHERE revoked = 1", old, old);
  dbWrite("UPDATE login_attempts SET ts = ? WHERE success = 0", old);
  const aged = dbRows('SELECT COUNT(*) AS n FROM sessions WHERE revoked = 1')[0].n;
  const purge = await admin.call('POST', '/api/admin/ops/retention/purge', { confirmPassword: PASSWORD, days: 90 });
  check('a confirmed purge deletes aged operational rows', purge.status === 200 && purge.data.deleted > 0, JSON.stringify(purge.data).slice(0, 140));
  check('...and they are really gone', dbRows('SELECT COUNT(*) AS n FROM sessions WHERE revoked = 1')[0].n < aged);
  check('...and the purge itself is in the audit log',
    dbRows("SELECT * FROM audit_log WHERE action = 'admin.retention.purged'").length > 0);
  check('business data survives the purge', dbRows('SELECT COUNT(*) AS n FROM cases')[0].n > 0);

  // Erasure
  const victimEmail = `erasure-${Date.now().toString().slice(-6)}@aurora-demo.com`;
  const made = await admin.call('POST', '/api/admin/users', {
    name: 'Erasure Test', email: victimEmail, role: 'analyst', password: 'Temp-Passw0rd!77',
  });
  const victim = made.data && (made.data.user ? made.data.user.id : made.data.id);
  check('a person can be created to erase', !!victim, JSON.stringify(made.data).slice(0, 120));
  const wrongConfirm = await admin.call('POST', '/api/admin/ops/erasure', {
    userId: victim, confirmEmail: 'wrong@example.com', confirmPassword: PASSWORD,
  });
  check('erasure demands the exact address typed in', wrongConfirm.status === 400 && wrongConfirm.data.confirmRequired === true);
  const erased = await admin.call('POST', '/api/admin/ops/erasure', {
    userId: victim, confirmEmail: victimEmail, confirmPassword: PASSWORD,
  });
  check('a confirmed erasure succeeds', erased.status === 200 && erased.data.ok === true, JSON.stringify(erased.data).slice(0, 160));
  const erasedRow = dbRows('SELECT * FROM users WHERE id = ?', victim)[0];
  check('the identity is gone from the users table',
    erasedRow && erasedRow.email === `erased-${victim}@removed.invalid` && erasedRow.name.startsWith('Erased person'));
  check('the account can no longer sign in', (await makeClient().login(victimEmail)).status === 401);
  check('the audit trail keeps the erasure record',
    dbRows('SELECT * FROM audit_log WHERE action = \'privacy.person_erased\'').length > 0);
  check('the erased person\'s name is not left in the response of a user list',
    !JSON.stringify((await admin.call('GET', '/api/admin/users')).data).includes('Erasure Test'));

  /* ============================================================
   * B. Backups
   * ============================================================ */
  console.log('\nB. Backups are encrypted, verifiable and restorable');
  check('a backup without the password is refused',
    (await admin.call('POST', '/api/admin/ops/backups', {})).data.error === 'step_up_required');
  const madeBackup = await admin.call('POST', '/api/admin/ops/backups', { confirmPassword: PASSWORD });
  check('a confirmed backup is created and reported encrypted',
    madeBackup.status === 200 && madeBackup.data.encrypted === true && madeBackup.data.sizeBytes > 0,
    JSON.stringify(madeBackup.data).slice(0, 160));
  const backupPath = madeBackup.data.path;
  const blob = fs.readFileSync(backupPath);
  check('the file on disk starts with the backup magic, not with SQLite', blob.subarray(0, 6).toString() === 'DLBAK1');
  check('the plaintext database is not sitting next to it', !blob.includes(Buffer.from('SQLite format 3')));
  check('a manifest with the SHA-256 is written beside it', fs.existsSync(backupPath + '.json'));

  const backupId = madeBackup.data.id;
  const verified = await admin.call('POST', `/api/admin/ops/backups/${backupId}/verify`, {});
  check('verification decrypts, checks the hash and reads real rows',
    verified.status === 200 && verified.data.ok === true && verified.data.users > 0 && verified.data.tables >= 30,
    JSON.stringify(verified.data).slice(0, 160));

  const backupsMod = require('../server/backups');
  const goodKey = backupsMod.backupKeyBytes().key;
  check('the file cannot be decrypted with a different key',
    (() => { try { backupsMod.decryptBuffer(blob, crypto.randomBytes(32)); return false; } catch (e) { return true; } })());
  const tampered = Buffer.from(blob); tampered[tampered.length - 5] ^= 0xff;
  check('a tampered file is detected, not restored',
    (() => { try { backupsMod.decryptBuffer(tampered, goodKey); return false; } catch (e) { return true; } })());
  const scratch = path.join(os.tmpdir(), `dl-restore-${Date.now()}.db`);
  backupsMod.decryptToFile(backupPath, scratch);
  const restored = new DatabaseSync(scratch, { readOnly: true });
  const restoredUsers = restored.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const restoredCases = restored.prepare('SELECT COUNT(*) AS n FROM cases').get().n;
  restored.close();
  check('a verified backup restores into a database with the same people and cases',
    restoredUsers > 0 && restoredCases > 0, `users=${restoredUsers} cases=${restoredCases}`);
  fs.rmSync(scratch, { force: true });
  // The documented restore command must work on the file the app produced.
  const cli = spawnSync(process.execPath, ['scripts/restore-backup.js', '--verify', backupPath], {
    cwd: ROOT, env: baseEnv(), encoding: 'utf8',
  });
  check('the documented restore CLI verifies the backup it was given',
    cli.status === 0 && /VERIFIED/.test(cli.stdout), (cli.stdout || cli.stderr || '').slice(-200));
  const tamperedFile = path.join(os.tmpdir(), `dl-tampered-${Date.now()}.enc`);
  fs.writeFileSync(tamperedFile, tampered);
  const cliBad = spawnSync(process.execPath, ['scripts/restore-backup.js', '--verify', tamperedFile], {
    cwd: ROOT, env: baseEnv(), encoding: 'utf8',
  });
  check('...and refuses a damaged one with a reason',
    cliBad.status === 1 && /RESTORE REFUSED/.test(cliBad.stdout + cliBad.stderr), String(cliBad.status));
  fs.rmSync(tamperedFile, { force: true });

  const listed = await admin.call('GET', '/api/admin/ops/backups');
  check('the backup list shows encryption and verification state',
    (listed.data.backups || []).some((b) => b.encrypted && b.verifiedAt));

  /* ============================================================
   * S. Identity hardening
   * ============================================================ */
  console.log('\nS. Identity hardening');
  check('the database download needs the password, not just the session',
    (await admin.call('GET', '/api/admin/export')).status === 401);
  const exported = await admin.call('GET', '/api/admin/export', undefined, { 'X-Confirm-Password': PASSWORD });
  check('...and opens the database when it is confirmed', exported.status === 200 && String(exported.text).startsWith('SQLite format 3'));

  // Temporary password for somebody else.
  const tempEmail = `temp-${Date.now().toString().slice(-6)}@aurora-demo.com`;
  const tempUser = await admin.call('POST', '/api/admin/users', {
    name: 'Temp Login', email: tempEmail, role: 'analyst', password: 'Temp-Passw0rd!88',
  });
  const tempId = tempUser.data && tempUser.data.id;
  const tempIssued = await admin.call('POST', `/api/admin/users/${tempId}/temp-password`, { confirmPassword: PASSWORD });
  check('an Admin can issue a temporary password (the no-email way back in)',
    tempIssued.status === 200 && !!tempIssued.data.temporaryPassword, JSON.stringify(tempIssued.data).slice(0, 120));
  const tempClient = makeClient();
  const tempLogin = await tempClient.call('POST', '/api/auth/login', {
    email: tempEmail, password: tempIssued.data.temporaryPassword,
  });
  check('the temporary password signs in', tempLogin.status === 200, String(tempLogin.status));
  check('...but everything outside /api/auth is blocked until it is changed',
    (await tempClient.call('GET', '/api/cases')).data.error === 'password_change_required');

  // Password reuse
  const reuseClient = makeClient();
  const reuseLogin = await reuseClient.login('yusuf@aurora-demo.com');
  check('the reuse test account signs in', reuseLogin.status === 200);
  const setNew = await reuseClient.call('POST', '/api/auth/password/change', { currentPassword: PASSWORD, newPassword: 'Reuse-Test-11!a' });
  const backAgain = await reuseClient.call('POST', '/api/auth/password/change', { currentPassword: 'Reuse-Test-11!a', newPassword: PASSWORD });
  check('a password can be changed', setNew.status === 200, JSON.stringify(setNew.data).slice(0, 100));
  check('...and the previous one cannot be set straight back', backAgain.status === 400 && /recently/i.test(JSON.stringify(backAgain.data)), JSON.stringify(backAgain.data).slice(0, 140));

  // Audit export
  const ndjson = await admin.call('GET', '/api/admin/audit/export');
  const lines = String(ndjson.text).trim().split('\n');
  check('the audit trail exports as NDJSON with its hash chain',
    ndjson.status === 200 && lines.length > 0 && (() => { const o = JSON.parse(lines[0]); return o.hash && o.action; })());

  /* ---- MFA enforcement needs its own process (policy is read at boot) ---- */
  const srv2 = startServer(baseEnv({ MFA_REQUIRED_ROLES: 'admin' }), PORT2);
  await srv2.ready;
  const admin2 = makeClient(BASE2);
  const l2 = await admin2.login('admin@aurora-demo.com');
  check('the policy server accepts the same credentials', l2.status === 200, String(l2.status));
  const blocked = await admin2.call('GET', '/api/cases');
  check('a role that requires MFA cannot use the product before enrolling',
    blocked.status === 403 && blocked.data.error === 'mfa_enrollment_required', JSON.stringify(blocked.data).slice(0, 120));
  const enrol = await admin2.call('POST', '/api/auth/mfa/start', {});
  check('...but can still reach the screen that fixes it', enrol.status === 200 && !!enrol.data.otpauth);
  const secret = (enrol.data.otpauth.match(/secret=([A-Z2-7]+)/) || [])[1];
  check('the enrolment gives a real TOTP secret', !!secret);
  const confirmed = await admin2.call('POST', '/api/auth/mfa/confirm', { code: authenticator.generate(secret) });
  check('a valid code turns two-factor on', confirmed.status === 200, JSON.stringify(confirmed.data).slice(0, 120));
  check('the wall lifts once MFA is on', (await admin2.call('GET', '/api/cases')).status === 200);

  const recoveryCodes = await admin2.call('POST', '/api/auth/mfa/recovery-codes', {});
  check('ten recovery codes can be issued', recoveryCodes.status === 200 && (recoveryCodes.data.codes || []).length === 10);
  await admin2.logout();
  const relogin = await admin2.login('admin@aurora-demo.com');
  check('signing in again now requires the second factor', relogin.data.mfaRequired === true, JSON.stringify(relogin.data).slice(0, 100));
  check('a wrong code is refused',
    (await admin2.call('POST', '/api/auth/mfa/verify', { code: '000000' })).status === 401);
  const recovery = await admin2.call('POST', '/api/auth/mfa/verify', { code: recoveryCodes.data.codes[0] });
  check('a recovery code works as a second factor', recovery.status === 200, JSON.stringify(recovery.data).slice(0, 100));
  await admin2.logout();
  await admin2.login('admin@aurora-demo.com');
  const recoveryReuse = await admin2.call('POST', '/api/auth/mfa/verify', { code: recoveryCodes.data.codes[0] });
  check('...and a recovery code cannot be used twice', recoveryReuse.status === 401, String(recoveryReuse.status));

  // Session inventory (the account now needs its second factor at every sign-in)
  await admin2.logout();
  await admin2.login('admin@aurora-demo.com');
  await admin2.call('POST', '/api/auth/mfa/verify', { code: authenticator.generate(secret) });
  const sessionList = await admin2.call('GET', '/api/auth/sessions');
  check('a person can see their own sessions, with the current one marked',
    sessionList.status === 200 && sessionList.data.sessions.some((s) => s.current));
  const victimSession = sessionList.data.sessions.find((s) => !s.current && !s.revoked);
  if (victimSession) {
    const revoked = await admin2.call('POST', `/api/auth/sessions/${victimSession.id}/revoke`, {});
    check('...and sign one out by id', revoked.status === 200 && revoked.data.ok === true);
  } else {
    check('...and sign one out by id (no second session to revoke - skipped)', true);
  }

  await srv2.stop();

  /* ============================================================ */
  await srv.stop();
  sink.server.close();
  fs.rmSync(DATA, { recursive: true, force: true });

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) { console.error(`${failures} FAILED`); process.exit(1); }
}

main().catch((e) => { console.error('SUITE CRASHED:', e); process.exit(2); });
