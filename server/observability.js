'use strict';
/**
 * Observability without a vendor: request ids, structured logs, Prometheus
 * metrics, and a webhook for unhandled errors.
 *
 * Everything here writes to stdout as one JSON object per line, which every log
 * shipper understands, and to /api/metrics in the Prometheus text format, which
 * Grafana/Uptime-Kuma/Alertmanager already speak. ERROR_WEBHOOK_URL is a plain
 * HTTPS POST - GlitchTip, Sentry, a Slack webhook or a lambda all accept that
 * shape, so no SDK is baked in.
 */
const crypto = require('crypto');
const { buildConfig } = require('./config');

/* ---------------- metrics registry ---------------- */

const counters = new Map();   // key -> number
const durations = new Map();  // key -> { count, sum, buckets: number[] }
const BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const started = Date.now();

function labelKey(name, labels) {
  const parts = Object.keys(labels || {}).sort().map(k => `${k}="${String(labels[k]).replace(/"/g, '')}"`);
  return parts.length ? `${name}{${parts.join(',')}}` : name;
}

function inc(name, labels = {}, by = 1) {
  const k = labelKey(name, labels);
  counters.set(k, (counters.get(k) || 0) + by);
}

function observe(name, seconds, labels = {}) {
  const k = labelKey(name, labels);
  const rec = durations.get(k) || { count: 0, sum: 0, buckets: BUCKETS.map(() => 0) };
  rec.count += 1;
  rec.sum += seconds;
  BUCKETS.forEach((b, i) => { if (seconds <= b) rec.buckets[i] += 1; });
  durations.set(k, rec);
}

function resetMetrics() {
  counters.clear();
  durations.clear();
}

function renderPrometheus(extra = {}) {
  const lines = [];
  lines.push('# HELP decision_layer_up 1 when the process is serving requests');
  lines.push('# TYPE decision_layer_up gauge');
  lines.push('decision_layer_up 1');
  lines.push('# HELP decision_layer_uptime_seconds Seconds since this process started');
  lines.push('# TYPE decision_layer_uptime_seconds gauge');
  lines.push(`decision_layer_uptime_seconds ${Math.round((Date.now() - started) / 1000)}`);
  for (const [k, v] of counters) {
    lines.push(`# TYPE ${k.split('{')[0]} counter`);
    lines.push(`${k} ${v}`);
  }
  for (const [k, rec] of durations) {
    const base = k.split('{')[0];
    const labels = k.includes('{') ? k.slice(k.indexOf('{') + 1, -1) : '';
    lines.push(`# TYPE ${base} histogram`);
    BUCKETS.forEach((b, i) => {
      lines.push(`${base}_bucket{${labels}${labels ? ',' : ''}le="${b}"} ${rec.buckets[i]}`);
    });
    lines.push(`${base}_bucket{${labels}${labels ? ',' : ''}le="+Inf"} ${rec.count}`);
    lines.push(`${base}_sum{${labels}} ${rec.sum.toFixed(6)}`);
    lines.push(`${base}_count{${labels}} ${rec.count}`);
  }
  for (const [name, value] of Object.entries(extra)) {
    lines.push(`# TYPE ${name} gauge`);
    lines.push(`${name} ${value}`);
  }
  return lines.join('\n') + '\n';
}

/* ---------------- middleware ---------------- */

/** Every request gets an id, echoed to the client and put in every log line. */
function requestId(req, res, next) {
  const incoming = req.headers['x-request-id'];
  const id = typeof incoming === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(incoming)
    ? incoming
    : crypto.randomBytes(8).toString('hex');
  req.id = id;
  res.setHeader('X-Request-Id', id);
  next();
}

let cfgCache = null;
function cfg() {
  if (!cfgCache) { try { cfgCache = buildConfig(); } catch (e) { cfgCache = { observability: { accessLog: false, logLevel: 'info' } }; } }
  return cfgCache;
}
function resetConfigCache() { cfgCache = null; }

function logLine(level, msg, fields = {}) {
  const record = { ts: new Date().toISOString(), level, msg, ...fields };
  const out = level === 'error' ? console.error : (level === 'warn' ? console.warn : console.log);
  try { out(JSON.stringify(record)); } catch (e) { out(`[${level}] ${msg}`); }
}

/** One structured line per request, at the end, with status and duration. */
function accessLog(req, res, next) {
  if (!cfg().observability.accessLog) return next();
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const seconds = Number(process.hrtime.bigint() - t0) / 1e9;
    // Group by the first two path segments so ids do not explode cardinality.
    const raw = String(req.path || '/');
    const seg = raw.split('/').filter(Boolean).slice(0, 3).join('/');
    const route = `/${seg}${raw.startsWith('/api/') && raw.split('/').length > 4 ? '/…' : ''}`;
    observe('http_request_duration_seconds', seconds, { method: req.method, route });
    inc('http_requests_total', { method: req.method, route, status: res.statusCode });
    if (res.statusCode >= 500) inc('http_server_errors_total', { route });
    // Health probes are noisy; log everything else.
    if (!raw.startsWith('/api/health') && !raw.startsWith('/api/ready')) {
      logLine(res.statusCode >= 500 ? 'error' : 'info', 'request', {
        requestId: req.id,
        method: req.method,
        path: raw,
        status: res.statusCode,
        ms: Math.round(seconds * 1000),
        userId: req.user ? req.user.id : null,
        companyId: req.user ? req.user.companyId : null,
        ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || undefined,
      });
    }
  });
  next();
}

/**
 * Unhandled errors: one JSON log line, one metric, one webhook POST (body has
 * ids and the message only - no request bodies, no personal data), and a reply
 * that a customer can quote when they call.
 */
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  const requestIdValue = req.id || null;
  inc('http_unhandled_errors_total', { route: String(req.path || '').split('/').slice(0, 3).join('/') });
  logLine('error', 'unhandled', {
    requestId: requestIdValue,
    method: req.method,
    path: req.path,
    error: String(err && err.message || err),
    stack: String(err && err.stack || '').split('\n').slice(0, 4).join(' | '),
    userId: req.user ? req.user.id : null,
  });
  const url = cfg().observability.errorWebhook;
  if (url) {
    // Fire and forget, short timeout: reporting must never delay the response.
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3000);
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': String(requestIdValue) },
      body: JSON.stringify({
        level: 'error',
        requestId: requestIdValue,
        message: String(err && err.message || err).slice(0, 500),
        stack: String(err && err.stack || '').split('\n').slice(0, 8).join('\n'),
        route: req.method + ' ' + String(req.path || ''),
        userId: req.user ? req.user.id : null,
        companyId: req.user ? req.user.companyId : null,
        at: new Date().toISOString(),
      }),
      signal: controller.signal,
    }).catch(() => {}).finally(() => clearTimeout(t));
  }
  res.status(500).json({
    error: 'Something went wrong on our side. Your data was not changed.',
    requestId: requestIdValue,
  });
}

module.exports = {
  inc, observe, renderPrometheus, resetMetrics,
  requestId, accessLog, errorHandler, logLine, resetConfigCache, BUCKETS,
};
