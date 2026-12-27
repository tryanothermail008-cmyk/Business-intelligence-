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

const app = express();
const PORT = parseInt(process.env.PORT || '4100', 10);

// Behind the preview proxy: trust first hop so req.secure + cookies work on HTTPS
app.set('trust proxy', 1);
app.disable('x-powered-by');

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

// Public health probe for uptime checks: no auth, no secrets, no data.
app.get('/api/health', (req, res) => {
  let seeded = false;
  try {
    seeded = !!getDb().prepare('SELECT id FROM companies WHERE slug = ?').get('aurora-demo');
  } catch (e) { /* db not ready */ }
  res.json({ ok: true, app: 'decision-layer', phase: 6, seeded, node: process.version });
});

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
app.use((err, req, res, next) => {
  console.error('[error]', err.message);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Something went wrong on our side. Your data was not changed.' });
});

function start() {
  getDb(); // run migrations
  const { startScheduler } = require('./scheduler');
  startScheduler(); // Phase 4: due scheduled digests (runs while this process lives)
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Decision Layer (Phase 6) listening on http://0.0.0.0:${PORT}`);
  });
  server.keepAliveTimeout = 61000;
  server.headersTimeout = 65000;
  return server;
}

if (require.main === module) start();

module.exports = { app, start };
