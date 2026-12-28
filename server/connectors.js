'use strict';
/**
 * Step 9 - connectors to billing / ERP systems, built honestly.
 *
 * What this really is: two ways to get a CSV out of another system and into the
 * SAME pipeline a manual upload uses (parse -> clean -> map -> import), with
 * every run recorded. It is not a native Xero/Sage/SAP integration and there is
 * no OAuth handshake; nothing here claims otherwise. The catalogue text below
 * is what the screens show, so the limits are stated where people will look.
 *
 *   pull    - we fetch a CSV from a URL you own (basic auth or a bearer token),
 *             on demand from the Connectors screen.
 *   inbound - the other system POSTs a CSV to a per-connector token URL; useful
 *             for schedulers, Make/Zapier, or a nightly export job.
 *
 * Secrets: an inbound token is shown once and only a SHA-256 hash is stored; a
 * pull credential is encrypted with the app key and never returned to a browser.
 */
const crypto = require('crypto');
const { getDb, nowIso } = require('./db');
const { parseUpload } = require('./ingest');
const { encryptField, decryptField, sha256 } = require('./crypto');

const MAX_FETCH_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
/**
 * Inbound push limit: 60 pushes per token AND per source address in any
 * 10-minute window. In-process only - on a multi-instance deployment each
 * instance keeps its own count, which is stated rather than hidden.
 */
const PUSH_LIMIT = 60;        // per token
const PUSH_IP_LIMIT = 300;    // per source address, across all tokens
const PUSH_WINDOW_MS = 10 * 60 * 1000;
const pushHits = new Map();

const CATALOG = [
  {
    kind: 'pull',
    name: 'Pull a CSV from a URL (billing / ERP export)',
    how: 'Give a URL that returns a CSV. Press Sync and we fetch it, then hand it to the normal cleaning and mapping steps.',
    goodFor: 'A billing system with a scheduled CSV export, an SFTP-to-HTTPS bridge, or a Google Sheets "publish as CSV" link.',
    limits: 'No OAuth and no vendor-specific API: the URL has to return CSV. Only http/https; link-local metadata addresses are refused.',
  },
  {
    kind: 'inbound',
    name: 'Inbound push to a private token URL',
    how: 'We give you a URL with a secret token. Whatever posts a CSV to it becomes a new dataset for your review.',
    goodFor: 'Nightly jobs, Make/Zapier/Workato, or a billing system that can POST a file on an event.',
    limits: 'Whoever holds the token can post. Rotate it if it leaks; only the hash is stored, so it cannot be shown again.',
  },
  {
    kind: 'manual',
    name: 'Manual upload (already built)',
    how: 'Drag a file onto the Data screen.',
    goodFor: 'One-off imports and anything too sensitive to automate.',
    limits: 'Nothing is imported until you clean and confirm the mapping.',
  },
];

/** The connector types actually supported, and what is deliberately not. */
function catalog() {
  const providers = require('./providers').list();
  return {
    providers,
    catalog: CATALOG,
    notSupported: [
      'Native vendor apps (Xero, QuickBooks, Sage, SAP, Oracle) - no app store, no OAuth consent flow.',
      'Two-way sync: nothing is ever written back to the billing system.',
      'Streaming or real-time feeds: a connector delivers a file, which then waits for your review.',
    ],
    note: 'A connector is a pipe into the same pipeline as a manual upload. Nothing reaches dashboards until the file is cleaned, mapped and imported.',
  };
}

function tokenFor() {
  return 'dlc_' + crypto.randomBytes(24).toString('hex');
}

function hostOf(url) {
  try { return new URL(url).host; } catch (e) { return null; }
}

/** Refuse the obvious SSRF footguns while still allowing an on-prem host. */
const allowPrivateTargets = () => process.env.ALLOW_PRIVATE_CONNECTOR_TARGETS === 'true';

/** Loopback, link-local, RFC1918, CGNAT, IPv6 unique-local and their hostnames. */
function isPrivateHost(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '::' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { return { error: 'That is not a valid URL.' }; }
  if (!/^https?:$/.test(u.protocol)) return { error: 'Only http:// and https:// URLs are supported.' };
  const host = u.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === 'metadata') {
    return { error: 'That address is the cloud metadata service - it is refused on purpose.' };
  }
  if (!host) return { error: 'That URL has no host.' };
  // A connector that can be pointed at loopback or a private range is a way to
  // read this server's own admin API, or another service on the internal
  // network, with the app's privileges. Public addresses only, unless the
  // operator says otherwise (a self-hosted install pulling from its own LAN).
  if (!allowPrivateTargets() && isPrivateHost(host)) {
    return {
      error: 'That address is on a private network or this server itself. A connector may only read a public address. '
        + 'If you really do pull from your own LAN, set ALLOW_PRIVATE_CONNECTOR_TARGETS=true and restart.',
    };
  }
  return { url: u.toString(), host };
}

function listFor(companyId) {
  const db = getDb();
  // auth_header is deliberately NOT selected: the encrypted credential never
  // leaves the server, the UI only needs to know that one exists.
  const connectors = db.prepare(`
    SELECT id, name, kind, url, token_hint, enabled, created_at, created_by,
           last_run_at, last_status, last_rows, provider, config_json,
           oauth_expires_at, last_token_refresh_at, sync_minutes, next_sync_at, oauth_enc,
           (auth_header IS NOT NULL) AS hasCredential,
           (oauth_enc IS NOT NULL) AS hasProviderCredential
    FROM connectors WHERE company_id = ? ORDER BY id DESC
  `).all(companyId).map((c) => {
    // config_json holds no secrets (validate() splits them out), but it is still
    // summarised rather than echoed: the screen needs a target, not the config.
    let cfg = {};
    try { cfg = c.config_json ? JSON.parse(c.config_json) : {}; } catch (e) { cfg = {}; }
    const out = {
      ...c,
      provider: c.provider || 'csv',
      hasCredential: !!c.hasCredential,
      hasProviderCredential: !!c.hasProviderCredential,
      config: {
        tenant_id: cfg.tenant_id || null,
        realm_id: cfg.realm_id || null,
        spreadsheet_id: cfg.spreadsheet_id || null,
        range: cfg.range || null,
        instance_url: cfg.instance_url || null,
        entity: cfg.entity || null,
        folder: cfg.folder || null,
        pattern: cfg.pattern || null,
        records_path: cfg.records_path || null,
      },
    };
    delete out.config_json;
    delete out.oauth_enc;
    const prov = require('./providers');
    const def = prov.PROVIDERS[out.provider];
    out.providerLabel = def ? def.label : out.provider;
    // What we can say about the credential without ever returning it.
    out.credential = prov.credentialState(c);
    return out;
  });
  const runs = db.prepare(`
    SELECT r.*, c.name AS connector_name FROM connector_runs r
    JOIN connectors c ON c.id = r.connector_id
    WHERE r.company_id = ? ORDER BY r.id DESC LIMIT 15
  `).all(companyId);
  return { connectors, runs };
}

/** Insert a dataset + its raw rows exactly as a manual upload would. */
function saveDataset({ companyId, userId, filename, buffer }) {
  const parsed = parseUpload(filename, buffer);
  if (parsed.error) return { error: parsed.error };
  const db = getDb();
  const ts = nowIso();
  const kind = /payment/i.test(filename) ? 'payments' : /contract/i.test(filename) ? 'contracts' : 'invoices';
  const name = filename.replace(/\.[^.]+$/, '').slice(0, 80);
  const info = db.prepare(`
    INSERT INTO datasets (company_id, name, kind, filename, size_bytes, status, row_count,
      uploaded_by, created_at, updated_at)
    VALUES (?,?,?,?,?,'uploaded',?,?,?,?)
  `).run(companyId, name, kind, filename, buffer.length, parsed.rows.length, userId || null, ts, ts);
  const datasetId = Number(info.lastInsertRowid);
  const insert = db.prepare('INSERT INTO raw_rows (dataset_id, company_id, row_no, data_json) VALUES (?,?,?,?)');
  db.exec('BEGIN');
  try {
    parsed.rows.forEach((r, i) => insert.run(datasetId, companyId, i + 1, JSON.stringify(r)));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { datasetId, rows: parsed.rows.length, headers: parsed.headers, kind };
}

function recordRun({ companyId, connectorId, status, rows, datasetId, message, triggeredBy }) {
  const db = getDb();
  const ts = nowIso();
  const info = db.prepare(`
    INSERT INTO connector_runs (company_id, connector_id, started_at, finished_at, status, rows, dataset_id, triggered_by, message)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(companyId, connectorId, ts, ts, status, rows || 0, datasetId || null, triggeredBy, String(message || '').slice(0, 400));
  db.prepare('UPDATE connectors SET last_run_at = ?, last_status = ?, last_rows = ? WHERE id = ?')
    .run(ts, status, rows || 0, connectorId);
  return Number(info.lastInsertRowid);
}

/** Fetch a CSV from the connector's URL and hand it to the pipeline. */
async function runPull(connector, user, triggeredBy = 'manual') {
  const started = nowIso();
  // A connector is a CSV fetch by default; a provider adapter (Xero, QuickBooks,
  // Google Sheets, Salesforce, any REST/JSON API, or a folder on this server)
  // does its own fetching and hands back a CSV buffer to the same pipeline.
  if ((connector.provider || 'csv') !== 'csv') {
    const providers = require('./providers');
    return providers.runProvider({ connector, user, triggeredBy, saveDataset, recordRun });
  }
  let buffer;
  try {
    const headers = { Accept: 'text/csv, text/plain, */*' };
    if (connector.auth_header) {
      try { headers.Authorization = decryptField(connector.auth_header); }
      catch (e) { throw new Error('The stored credential could not be read (was the app key changed?).'); }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      // Redirects are followed BY HAND: a URL that passes checkUrl must not be
      // able to 302 us into the cloud metadata service or another blocked host.
      let target = connector.url;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        res = await fetch(target, { headers, signal: ctrl.signal, redirect: 'manual' });
        const loc = res.headers.get('location');
        if (res.status < 300 || res.status >= 400 || !loc) break;
        const next = checkUrl(new URL(loc, target).toString());
        if (next.error) throw new Error(`The source redirected to an address we refuse (${next.error.replace(/ - .*$/, '')}).`);
        target = next.url;
        if (hop === MAX_REDIRECTS) throw new Error('The source redirected too many times.');
      }
    } finally { clearTimeout(timer); }
    if (!res.ok) throw new Error(`${hostOf(connector.url) || 'the source'} answered ${res.status}.`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len && len > MAX_FETCH_BYTES) throw new Error('That file is larger than 5 MB - upload it by hand instead.');
    buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_FETCH_BYTES) throw new Error('That file is larger than 5 MB - upload it by hand instead.');
    if (!buffer.length) throw new Error('The source returned an empty file.');
  } catch (e) {
    const message = e.name === 'AbortError'
      ? `The source did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds.`
      : e.message;
    const runId = recordRun({
      companyId: connector.company_id, connectorId: connector.id, status: 'failed',
      rows: 0, message, triggeredBy,
    });
    return { ok: false, runId, error: message, started };
  }

  const saved = saveDataset({
    companyId: connector.company_id, userId: user && user.id,
    filename: (connector.name || 'connector').replace(/[^\w.-]+/g, '-').slice(0, 40) + '.csv',
    buffer,
  });
  if (saved.error) {
    const runId = recordRun({
      companyId: connector.company_id, connectorId: connector.id, status: 'failed',
      rows: 0, message: saved.error, triggeredBy,
    });
    return { ok: false, runId, error: saved.error, started };
  }
  const runId = recordRun({
    companyId: connector.company_id, connectorId: connector.id, status: 'ok',
    rows: saved.rows, datasetId: saved.datasetId, triggeredBy,
    message: `${saved.rows} row(s) fetched from ${hostOf(connector.url) || 'the source'}.`,
  });
  return { ok: true, runId, datasetId: saved.datasetId, rows: saved.rows, started };
}

/**
 * Sliding-window limiter for the push endpoint, keyed by token hash and by the
 * caller's address. Returns { ok } or { ok:false, retryAfter }.
 */
function checkPushLimit(tokenHash, ip) {
  const now = Date.now();
  // A token gets its own budget; the address budget is deliberately higher so
  // one busy egress address (a proxy, a scheduler host) cannot starve every
  // other connector it happens to share an IP with.
  const buckets = [
    { key: `t:${tokenHash}`, limit: PUSH_LIMIT },
    { key: `i:${ip || 'unknown'}`, limit: PUSH_IP_LIMIT },
  ];
  for (const b of buckets) {
    const hits = (pushHits.get(b.key) || []).filter((t) => now - t < PUSH_WINDOW_MS);
    pushHits.set(b.key, hits);
    if (hits.length >= b.limit) {
      return { ok: false, retryAfter: Math.ceil((PUSH_WINDOW_MS - (now - hits[0])) / 1000), scope: b.key.startsWith('t:') ? 'token' : 'address' };
    }
  }
  for (const b of buckets) pushHits.get(b.key).push(now);
  // Keep the map from growing forever on a long-lived process.
  if (pushHits.size > 5000) {
    for (const [k, v] of pushHits) if (!v.length) pushHits.delete(k);
  }
  return { ok: true };
}

/** Accept a pushed CSV on a token URL (no session: the token is the credential). */
/**
 * What kind of file did the sender push? We sniff, because the extension the
 * sender chose is not something we can trust, and an inbound connector used to
 * accept CSV only.
 */
function sniffPushedFile(buffer) {
  if (!buffer || buffer.length < 2) return '.csv';
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) return '.xlsx';           // PK zip
  const head = buffer.subarray(0, 512).toString('utf8').trimStart();
  if (head.startsWith('{') || head.startsWith('[')) return '.json';
  if (buffer[0] === 0xd0 && buffer[1] === 0xcf) return '.xls';           // OLE2
  return '.csv';
}

function runInbound(connector, buffer) {
  const ext = sniffPushedFile(buffer);
  const saved = saveDataset({
    companyId: connector.company_id, userId: connector.created_by,
    filename: (connector.name || 'inbound').replace(/[^\w.-]+/g, '-').slice(0, 40) + '-push' + ext,
    buffer,
  });
  if (saved.error) {
    const runId = recordRun({
      companyId: connector.company_id, connectorId: connector.id, status: 'failed',
      rows: 0, message: saved.error, triggeredBy: 'inbound',
    });
    return { ok: false, runId, error: saved.error };
  }
  const runId = recordRun({
    companyId: connector.company_id, connectorId: connector.id, status: 'ok',
    rows: saved.rows, datasetId: saved.datasetId, triggeredBy: 'inbound',
    message: `${saved.rows} row(s) pushed in.`,
  });
  return { ok: true, runId, datasetId: saved.datasetId, rows: saved.rows };
}

function findByToken(token) {
  const db = getDb();
  return db.prepare('SELECT * FROM connectors WHERE token_hash = ? AND enabled = 1').get(sha256(String(token || '')));
}

module.exports = {
  CATALOG, catalog, checkUrl, hostOf, tokenFor, listFor,
  saveDataset, recordRun, runPull, runInbound, findByToken, checkPushLimit,
  MAX_FETCH_BYTES, FETCH_TIMEOUT_MS, MAX_REDIRECTS, PUSH_LIMIT, PUSH_IP_LIMIT, PUSH_WINDOW_MS,
};
