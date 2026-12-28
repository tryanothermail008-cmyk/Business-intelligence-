'use strict';
/**
 * Decision Layer - server entry point (Phases 1-3).
 * Express app: security headers, sessions, API routes, static frontend.
 */
require('dotenv').config();
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

const { getDb } = require('./db');
const { loadSession } = require('./auth');
const { buildConfig, assertStartup, publicView } = require('./config');
const obs = require('./observability');

const app = express();
const PORT = parseInt(process.env.PORT || '4100', 10);
const CFG = buildConfig();

// Behind the preview proxy: trust first hop so req.secure + cookies work on HTTPS
app.set('trust proxy', CFG.session.trustProxy);
app.disable('x-powered-by');

app.use(obs.requestId);
app.use(obs.accessLog);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  crossOriginResourcePolicy: { policy: 'same-origin' },
}));

app.use(express.json({ limit: '1mb' }));

/**
 * A body that is not JSON, or is too large, must be answered as a client error.
 * Without this, Express's own parser error reaches the generic handler and a
 * caller sees a 500 (and, in a careless handler, a stack trace).
 */
app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That request body is too large. The limit is 1 MB of JSON; upload files through the upload endpoint.' });
  }
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'The request body is not valid JSON.' });
  }
  if (err.type === 'encoding.unsupported') return res.status(415).json({ error: 'Unsupported content encoding.' });
  return next(err);
});

// Nothing this API returns is cacheable: it is one tenant's data behind a
// session cookie, and a shared cache must never keep a copy.
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  next();
});

app.use(cookieParser());
app.use(loadSession);

// Simple CSRF defence: state-changing requests must come from our own origin
// (checked via Origin/Referer header) in addition to SameSite cookies.
app.use((req, res, next) => {
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method) && req.path.startsWith('/api/')) {
    const origin = req.headers.origin || req.headers.referer;
    if (origin) {
      try {
        const o = new URL(origin);
        const host = req.headers.host;
        if (o.host !== host && process.env.ALLOW_CROSS_ORIGIN !== 'true') {
          return res.status(403).json({ error: 'Request blocked (origin mismatch).' });
        }
      } catch (e) { /* fallthrough */ }
    }
  }
  next();
});

/* ---------------- operational endpoints ----------------
 * /api/health is a liveness probe: is this process answering? No auth, no
 * data, no secrets, cheap enough for a 30-second uptime check.
 * /api/ready is a readiness probe: can this instance actually serve a
 * customer? It looks at the database, the schema and the configuration, and
 * answers 503 when the answer is no - which is what a load balancer should see.
 */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, app: 'decision-layer', phase: 11, node: process.version, uptimeSeconds: Math.round(process.uptime()) });
});

/**
 * A deliberate failure, for proving the error path end to end (logged, counted,
 * posted to the error sink, 500 with a request id). Registered only when
 * ERROR_PROBE=true, which no deployment sets; the test suites do.
 */
if (process.env.ERROR_PROBE === 'true') {
  app.get('/api/__probe/error', () => {
    throw new Error('deliberate probe error');
  });
}

app.get('/api/ready', (req, res) => {
  const checks = [];
  let dbOk = false;
  let tables = 0;
  try {
    const db = getDb();
    tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n;
    db.prepare('SELECT COUNT(*) AS n FROM companies').get();
    dbOk = tables >= 30;
  } catch (e) {
    checks.push({ check: 'database', ok: false, error: e.message });
  }
  if (dbOk) checks.push({ check: 'database answers and the schema is applied', ok: true, tables });
  const view = publicView(CFG);
  checks.push({ check: 'configuration', ok: view.errors.length === 0, errors: view.errors.map(e => e.code) });
  checks.push({ check: 'storage is durable or explicitly accepted', ok: view.storage.durable });
  checks.push({ check: 'mail transport delivers', ok: view.mail.delivers, transport: view.mail.transport });
  // Two different questions, deliberately separated:
  //   ok       - can this instance serve traffic? (the load balancer's question)
  //   prodReady- would we run a company on this configuration? (ours)
  // A demo on /tmp answers yes to the first and no to the second, which is
  // exactly what the Admin screen shows.
  const prodReady = dbOk && view.errors.length === 0;
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    prodReady,
    app: 'decision-layer',
    env: CFG.env,
    checks,
    configErrors: view.errors,
    warnings: view.warnings.map(w => w.code),
    degraded: !view.storage.durable || !view.mail.delivers,
    at: new Date().toISOString(),
  });
});

// Prometheus text exposition. Bearer METRICS_TOKEN for scrapers; otherwise an
// Admin session. Never public: the numbers describe the whole installation.
app.get('/api/metrics', (req, res) => {
  const crypto = require('crypto');
  const header = String(req.headers.authorization || '');
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const expected = CFG.observability.metricsToken;
  let allowed = false;
  if (bearer && expected) {
    const a = Buffer.from(bearer), b = Buffer.from(expected);
    allowed = a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!allowed && req.user && req.user.role === 'admin') allowed = true;
  if (!allowed) {
    return res.status(401).json({ error: 'Metrics need "Authorization: Bearer <METRICS_TOKEN>" or an Admin session.' });
  }
  const extra = {};
  try {
    const db = getDb();
    extra.decision_layer_sessions_active = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE revoked = 0 AND expires_at > ?').get(new Date().toISOString()).n;
    extra.decision_layer_outbox_failed = db.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE status = 'failed'").get().n;
    extra.decision_layer_jobs_failed_24h = db.prepare("SELECT COUNT(*) AS n FROM job_runs WHERE status = 'failed' AND started_at >= ?").get(new Date(Date.now() - 864e5).toISOString()).n;
    extra.decision_layer_storage_durable = publicView(CFG).storage.durable ? 1 : 0;
    extra.decision_layer_mail_delivers = publicView(CFG).mail.delivers ? 1 : 0;
  } catch (e) { /* metrics must not be the thing that breaks */ }
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(obs.renderPrometheus(extra));
});

// SSO start/callback live under /api/auth so the redirect URI is one path.
const integrations = require('./routes/integrations');
app.use('/api/auth/sso', integrations.ssoPublic);
app.use('/api/auth', require('./routes/auth'));
app.use('/api/datasets', require('./routes/datasets'));
app.use('/api/dashboards', require('./routes/dashboards'));
app.use('/api/findings', require('./routes/findings'));
app.use('/api/actions', require('./routes/actions'));
app.use('/api/ledger', require('./routes/ledger'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/chat', require('./routes/chat'));
app.use('/api/forecast', require('./routes/forecast'));
app.use('/api/alerts', require('./routes/alerts'));
app.use('/api/schedules', require('./routes/schedules'));
app.use('/api/screening', require('./routes/screening'));
// Step 9 connectors. The inbound router sits OUTSIDE the session wall on
// purpose: its per-connector token is the credential (hashed at rest).
{
  const connectorsRoute = require('./routes/connectors');
  app.use('/api/connectors', connectorsRoute.router);
  app.use('/api/connector-in', connectorsRoute.inbound);
}

// Work in progress, on the account: survives a refresh, a sign-out, another tab.
{
  const draftsRoute = require('./routes/drafts');
  app.use('/api/drafts', draftsRoute.router);
}
// Scheduled jobs: invoked by a platform cron with CRON_SECRET, or by an Admin.
app.use('/api/jobs', require('./routes/jobs'));
app.use('/api/integrations', integrations.router);
app.use('/api/cases', require('./routes/cases'));
app.use('/api', require('./routes/public')); // no-auth sample preview (before authed /api routes)
app.use('/api', require('./routes/misc'));

app.use(express.static(path.join(__dirname, '..', 'public'), {
  index: 'index.html',
  maxAge: '1h',
}));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found.' });
  }
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use(obs.errorHandler);

function start() {
  // Refuse to boot into an unsafe production configuration. In development the
  // same findings are printed as warnings so `npm start` still just works.
  const verdict = assertStartup(CFG);
  for (const w of verdict.warnings) obs.logLine('warn', 'config', { code: w.code, detail: w.message });
  getDb(); // run migrations
  const { startScheduler } = require('./scheduler');
  // The in-process timer is a convenience for long-lived hosts; the durable
  // path is /api/jobs/* driven by cron. Both call the same idempotent code.
  if (CFG.jobs.enabled) startScheduler();
  const server = app.listen(PORT, '0.0.0.0', () => {
    obs.logLine('info', 'listening', {
      port: PORT, env: CFG.env, storageDurable: !CFG.storage.ephemeral,
      mail: CFG.mail.transport, jobs: CFG.jobs.enabled, cronSecretSet: CFG.jobs.cronSecret.length >= 32,
    });
  });
  server.keepAliveTimeout = 61000;
  server.headersTimeout = 65000;
  return server;
}

if (require.main === module) start();

module.exports = { app, start };
