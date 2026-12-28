'use strict';
/**
 * Provider adapters - the difference between "we can fetch a CSV" and "we can
 * read your billing system".
 *
 * Every adapter does the same three things, and nothing else:
 *   1. get a credential (refresh an OAuth token, or use a stored key),
 *   2. call one documented endpoint and read JSON,
 *   3. turn the records into a CSV buffer and hand it to the *existing* import
 *      pipeline (`saveDataset`), so cleaning, mapping, review and "nothing is
 *      used until a person imports it" behave exactly as they do for an upload.
 *
 * What that deliberately means:
 *   - no two-way sync, no writing back to a vendor;
 *   - no claim of a "native integration": each adapter is one endpoint, named in
 *     `docs/INTEGRATIONS.md` §2b, and it is the endpoint the vendor documents;
 *   - a refresh token is what the Admin pastes. The three-legged browser consent
 *     flow is **not** built (see `docs/INTEGRATIONS.md` §2b "What is not built").
 *
 * Base URLs are pinned per provider, because a connector that can be pointed at
 * an arbitrary host is a server-side request forgery machine. `base_url` may be
 * overridden only when `ALLOW_PROVIDER_BASE_OVERRIDE=true`, which exists so the
 * test suite (and a customer with a regional or sandbox tenant) can point at a
 * different host on purpose.
 */
const fs = require('fs');
const path = require('path');
const { getDb, nowIso } = require('./db');
const { encryptField, decryptField } = require('./crypto');

const FETCH_TIMEOUT_MS = 20000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PAGES = 20;

const isLocal = (host) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
const overridesAllowed = () => process.env.ALLOW_PROVIDER_BASE_OVERRIDE === 'true';

/** https only, unless it is this machine and overrides are explicitly allowed. */
function checkBaseUrl(raw, fallback) {
  if (!raw) return { url: fallback };
  let u;
  try { u = new URL(String(raw)); } catch (e) { return { error: 'That base URL is not a URL.' }; }
  if (!/^https?:$/.test(u.protocol)) return { error: 'Only http(s) base URLs are supported.' };
  if (u.protocol !== 'https:' && !(overridesAllowed() && isLocal(u.hostname))) {
    return { error: 'A provider base URL must be https. (http is allowed only for localhost when ALLOW_PROVIDER_BASE_OVERRIDE=true.)' };
  }
  return { url: u.toString().replace(/\/+$/, '') };
}

function pick(obj, dotted) {
  return String(dotted || '').split('.').filter(Boolean).reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

function str(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Records -> CSV the existing pipeline already understands. */
function toCsv(headers, rows) {
  const esc = (v) => {
    const s = str(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [headers.map(esc).join(',')];
  for (const r of rows) lines.push(headers.map((h) => esc(r[h])).join(','));
  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

/** Objects -> {headers, rows} with a stable column order (first seen wins). */
function normalise(records, { flatten = true } = {}) {
  const rows = [];
  const headers = [];
  for (const rec of records) {
    const flat = {};
    for (const [k, v] of Object.entries(rec || {})) {
      if (k === 'attributes') continue; // Salesforce metadata
      if (v && typeof v === 'object' && flatten && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v)) { if (v2 === null || typeof v2 !== 'object') flat[`${k}.${k2}`] = str(v2); }
        flat[`${k}`] = str(v); // keep the raw object too, so nothing is silently lost
      } else {
        flat[k] = str(v);
      }
    }
    for (const k of Object.keys(flat)) if (!headers.includes(k)) headers.push(k);
    rows.push(flat);
  }
  return { headers, rows };
}

/* ============================================================
 * The providers
 * ============================================================ */

const PROVIDERS = {
  csv: {
    id: 'csv',
    label: 'A CSV file at a URL',
    kind: 'generic',
    auth: 'header',
    summary: 'Fetch a CSV over HTTPS with an optional auth header. Redirects are re-checked.',
    fields: [
      { key: 'url', label: 'CSV URL', required: true, placeholder: 'https://billing.example.com/exports/invoices.csv' },
      { key: 'credential', label: 'Auth header (optional)', secret: true, placeholder: 'Bearer …' },
    ],
  },

  folder: {
    id: 'folder',
    label: 'A file dropped in a folder',
    kind: 'file',
    auth: 'none',
    summary: 'Read the newest .csv / .xlsx / .json in a folder on this server (a mounted share, or a directory your ERP drops exports into).',
    fields: [
      { key: 'folder', label: 'Sub-folder of the inbox', required: true, placeholder: 'finance (relative path under CONNECTOR_FOLDER_ROOT)' },
      { key: 'pattern', label: 'File pattern', placeholder: '*.csv' },
    ],
  },

  googlesheets: {
    id: 'googlesheets',
    label: 'Google Sheets',
    kind: 'vendor',
    auth: 'apikey_or_oauth',
    summary: 'Read a range from a spreadsheet with the Sheets API (v4). A sheet shared with "anyone with the link" can use an API key; a private sheet needs an OAuth token.',
    docs: 'https://developers.google.com/sheets/api/reference/rest/v4/spreadsheets.values/get',
    fields: [
      { key: 'spreadsheet_id', label: 'Spreadsheet ID', required: true, placeholder: 'the long id in the sheet URL' },
      { key: 'range', label: 'Range', required: true, placeholder: 'Sheet1!A1:Z1000 or Sheet1' },
      { key: 'api_key', label: 'API key (public sheet)', secret: true, placeholder: 'AIza…' },
    ],
    tokenUrl: 'https://oauth2.googleapis.com/token',
    request(cfg, creds) {
      const base = checkBaseUrl(cfg.base_url, 'https://sheets.googleapis.com');
      if (base.error) throw new Error(base.error);
      const url = new URL(`${base.url}/v4/spreadsheets/${encodeURIComponent(cfg.spreadsheet_id)}/values/${encodeURIComponent(cfg.range)}`);
      url.searchParams.set('majorDimension', 'ROWS');
      const headers = { Accept: 'application/json' };
      if (creds.api_key) url.searchParams.set('key', creds.api_key);
      else if (creds.access_token) headers.Authorization = `Bearer ${creds.access_token}`;
      else throw new Error('Google Sheets needs an API key or an OAuth token.');
      return { url: url.toString(), headers };
    },
    rows(json) {
      const values = Array.isArray(json && json.values) ? json.values : [];
      if (values.length < 2) return { headers: [], rows: [] };
      const head = values[0].map((h, i) => (str(h).trim() ? str(h).trim() : `column_${i + 1}`));
      return {
        headers: head,
        rows: values.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, str(r[i])]))),
      };
    },
  },

  xero: {
    id: 'xero',
    label: 'Xero (invoices)',
    kind: 'vendor',
    auth: 'oauth2',
    summary: 'GET /api.xro/2.0/Invoices with a Bearer token and your Xero tenant id. Uses the refresh token you paste here.',
    docs: 'https://developer.xero.com/documentation/api/accounting/invoices',
    scopes: 'accounting.transactions offline_access',
    tokenUrl: 'https://identity.xero.com/connect/token',
    fields: [
      { key: 'tenant_id', label: 'Xero tenant id', required: true, placeholder: 'from GET https://api.xero.com/connections' },
      { key: 'refresh_token', label: 'Refresh token', required: true, secret: true, placeholder: 'from your Xero app / custom connection' },
      { key: 'client_id', label: 'Client id', required: true },
      { key: 'client_secret', label: 'Client secret', required: true, secret: true },
      { key: 'statuses', label: 'Statuses (optional)', placeholder: 'AUTHORISED,PAID' },
    ],
    request(cfg, creds) {
      const base = checkBaseUrl(cfg.base_url, 'https://api.xero.com');
      if (base.error) throw new Error(base.error);
      const url = new URL(`${base.url}/api.xro/2.0/Invoices`);
      if (cfg.statuses) url.searchParams.set('where', `Status==${String(cfg.statuses).split(',')[0].trim()}`);
      return {
        url: url.toString(),
        headers: { Authorization: `Bearer ${creds.access_token}`, 'xero-tenant-id': cfg.tenant_id, Accept: 'application/json' },
      };
    },
    rows(json) {
      const list = (json && (json.Invoices || json.Invoices?.Invoice)) || [];
      return {
        headers: ['InvoiceNumber', 'Contact', 'Date', 'DueDate', 'Status', 'SubTotal', 'TotalTax', 'Total', 'AmountDue', 'AmountPaid', 'CurrencyCode', 'Reference'],
        rows: list.map((i) => ({
          InvoiceNumber: str(i.InvoiceNumber),
          Contact: str(pick(i, 'Contact.Name')),
          Date: str(i.DateString || i.Date),
          DueDate: str(i.DueDateString || i.DueDate),
          Status: str(i.Status),
          SubTotal: str(i.SubTotal),
          TotalTax: str(i.TotalTax),
          Total: str(i.Total),
          AmountDue: str(i.AmountDue),
          AmountPaid: str(i.AmountPaid),
          CurrencyCode: str(i.CurrencyCode),
          Reference: str(i.Reference),
        })),
      };
    },
  },

  quickbooks: {
    id: 'quickbooks',
    label: 'QuickBooks Online (query)',
    kind: 'vendor',
    auth: 'oauth2',
    summary: 'GET /v3/company/{realm}/query with a Bearer token and the entity name you want (Invoice by default).',
    docs: 'https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/invoice',
    scopes: 'com.intuit.quickbooks.accounting',
    tokenUrl: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    fields: [
      { key: 'realm_id', label: 'Company (realm) id', required: true },
      { key: 'entity', label: 'Entity', placeholder: 'Invoice (default)' },
      { key: 'refresh_token', label: 'Refresh token', required: true, secret: true },
      { key: 'client_id', label: 'Client id', required: true },
      { key: 'client_secret', label: 'Client secret', required: true, secret: true },
    ],
    request(cfg, creds) {
      const base = checkBaseUrl(cfg.base_url, 'https://quickbooks.api.quickbooks.com');
      if (base.error) throw new Error(base.error);
      const entity = String(cfg.entity || 'Invoice').replace(/[^A-Za-z]/g, '');
      const url = new URL(`${base.url}/v3/company/${encodeURIComponent(cfg.realm_id)}/query`);
      url.searchParams.set('query', `select * from ${entity}`);
      url.searchParams.set('minorversion', '65');
      return { url: url.toString(), headers: { Authorization: `Bearer ${creds.access_token}`, Accept: 'application/json' } };
    },
    rows(json, cfg) {
      const entity = String(cfg.entity || 'Invoice').replace(/[^A-Za-z]/g, '');
      const list = pick(json, `QueryResponse.${entity}`);
      return normalise(Array.isArray(list) ? list : []);
    },
  },

  salesforce: {
    id: 'salesforce',
    label: 'Salesforce (SOQL)',
    kind: 'vendor',
    auth: 'oauth2',
    summary: 'POST-free: GET /services/data/{version}/query?q=<SOQL>, following nextRecordsUrl until the batch is complete.',
    docs: 'https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/dome_query.htm',
    tokenUrl: 'https://login.salesforce.com/services/oauth2/token',
    fields: [
      { key: 'instance_url', label: 'Instance URL', required: true, placeholder: 'https://yourcompany.my.salesforce.com' },
      { key: 'soql', label: 'SOQL query', required: true, placeholder: 'select Id, Name, Amount, StageName from Opportunity' },
      { key: 'refresh_token', label: 'Refresh token', required: true, secret: true },
      { key: 'client_id', label: 'Consumer key', required: true },
      { key: 'client_secret', label: 'Consumer secret', required: true, secret: true },
      { key: 'api_version', label: 'API version', placeholder: 'v60.0' },
    ],
    request(cfg) {
      const base = checkBaseUrl(cfg.instance_url, null);
      if (base.error || !base.url) throw new Error(base.error || 'An instance URL is required.');
      const url = new URL(`${base.url}/services/data/${cfg.api_version || 'v60.0'}/query`);
      url.searchParams.set('q', String(cfg.soql));
      return { url: url.toString(), headers: { Accept: 'application/json' }, paginate: 'salesforce' };
    },
    rows(json) {
      return normalise(Array.isArray(json && json.records) ? json.records : [], { flatten: false });
    },
    nextUrl(json) {
      return json && json.done === false ? json.nextRecordsUrl : null;
    },
  },

  rest: {
    id: 'rest',
    label: 'Any REST/JSON API',
    kind: 'generic',
    auth: 'bearer_or_apikey',
    summary: 'GET a JSON endpoint, pick the array that holds the records, and optionally walk simple pagination. Works with most in-house and SaaS REST APIs.',
    fields: [
      { key: 'url', label: 'URL', required: true, placeholder: 'https://api.example.com/v1/invoices' },
      { key: 'records_path', label: 'Path to the records', placeholder: 'data.items (blank = the response is the array)' },
      { key: 'bearer', label: 'Bearer token (optional)', secret: true },
      { key: 'api_key_header', label: 'API-key header name (optional)', placeholder: 'X-Api-Key' },
      { key: 'api_key', label: 'API key (optional)', secret: true },
      { key: 'page_param', label: 'Page parameter (optional)', placeholder: 'page' },
      { key: 'max_pages', label: 'Max pages', placeholder: '5' },
    ],
    request(cfg, creds) {
      let u;
      try { u = new URL(String(cfg.url)); } catch (e) { throw new Error('That is not a valid URL.'); }
      if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs are supported.');
      // A bearer token over plain http is a token in the clear: refuse it
      // unless this is a loopback peer and the override is deliberately on.
      if (u.protocol !== 'https:' && !(overridesAllowed() && isLocal(u.hostname))) {
        throw new Error('A REST source URL must be https. (http is allowed only for localhost when ALLOW_PROVIDER_BASE_OVERRIDE=true.)');
      }
      const headers = { Accept: 'application/json' };
      if (creds.bearer) headers.Authorization = `Bearer ${creds.bearer}`;
      if (cfg.api_key_header && creds.api_key) headers[String(cfg.api_key_header)] = String(creds.api_key);
      return { url: u.toString(), headers, paginate: cfg.page_param ? 'page' : 'none' };
    },
    rows(json, cfg) {
      const list = cfg.records_path ? pick(json, cfg.records_path) : json;
      if (!Array.isArray(list)) {
        throw new Error(`No array of records at "${cfg.records_path || '(root)'}". Check the path - the response was ${Array.isArray(json) ? 'an array at the root' : 'an object'}.`);
      }
      return normalise(list);
    },
  },
};

function list() {
  return Object.values(PROVIDERS).map((p) => ({
    id: p.id, label: p.label, kind: p.kind, auth: p.auth, summary: p.summary, scopes: p.scopes || null,
    docs: p.docs || null, fields: p.fields.map((f) => ({ key: f.key, label: f.label, required: !!f.required, secret: !!f.secret, placeholder: f.placeholder || '' })),
  }));
}

/** Split a submitted body into non-secret config and a secret blob. */
function validate(providerId, body = {}) {
  const p = PROVIDERS[providerId];
  if (!p) return { error: `Unknown provider "${providerId}".` };
  const config = {};
  const creds = {};
  for (const f of p.fields) {
    const raw = body[f.key];
    if (f.secret) {
      if (raw !== undefined && raw !== null && String(raw) !== '') creds[f.key] = String(raw);
    } else if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      config[f.key] = String(raw).trim();
    }
    if (f.required && !config[f.key] && !creds[f.key]) return { error: `${f.label} is required.` };
  }
  if (providerId === 'rest' || providerId === 'folder') {
    // nothing extra
  }
  // A base URL and a token endpoint override exist for a vendor sandbox or a
  // test peer. They are only read when ALLOW_PROVIDER_BASE_OVERRIDE is on, so a
  // normal install cannot be pointed at somebody else's server.
  if (body.base_url && overridesAllowed()) {
    const u = new URL(String(body.base_url).trim());
    if (u.protocol !== 'https:' && !(isLocal(u.hostname))) return { error: 'An override base URL must be https or loopback.' };
    config.base_url = String(body.base_url).trim();
  }
  if (providerId === 'rest' && config.url) {
    const u = new URL(config.url);
    if (u.protocol !== 'https:' && !(overridesAllowed() && isLocal(u.hostname))) {
      return { error: 'A REST source URL must be https. (http is allowed only for localhost when ALLOW_PROVIDER_BASE_OVERRIDE=true.)' };
    }
  }
  if (body.token_url && overridesAllowed()) {
    const u = new URL(String(body.token_url).trim());
    if (u.protocol !== 'https:' && !(isLocal(u.hostname))) return { error: 'An override token URL must be https or loopback.' };
    config.token_url = String(body.token_url).trim();
  }
  return { provider: p, config, creds };
}

/* ============================================================
 * Credentials
 * ============================================================ */

function readCreds(connector) {
  if (!connector.oauth_enc) return {};
  try { return JSON.parse(decryptField(connector.oauth_enc) || '{}'); } catch (e) {
    throw new Error('The stored provider credential could not be read (was the app encryption key changed?).');
  }
}

function writeCreds(connectorId, creds) {
  getDb().prepare('UPDATE connectors SET oauth_enc = ?, oauth_expires_at = ? WHERE id = ?')
    .run(encryptField(JSON.stringify(creds)), creds.expires_at || null, connectorId);
}

/**
 * Return usable credentials, refreshing the OAuth token when it is close to
 * expiry. A refresh is written back immediately, so a token is used once and
 * rotated - the same behaviour the vendors require.
 */
async function ensureCreds(connector, provider, { force = false, cfg = {} } = {}) {
  const creds = readCreds(connector);
  const needsOauth = provider.auth === 'oauth2' || (provider.auth === 'apikey_or_oauth' && !creds.api_key && !creds.access_token);
  if (!needsOauth) return creds;
  if (creds.api_key && provider.auth === 'apikey_or_oauth') return creds;

  const expires = creds.expires_at ? Date.parse(creds.expires_at) : 0;
  if (!force && creds.access_token && expires && expires - Date.now() > 60000) return creds;
  if (!force && creds.access_token && !expires) return creds; // token with unknown lifetime: use it
  if (!creds.refresh_token) {
    throw new Error('The access token has expired and no refresh token is stored. Paste a new refresh token in Connectors.');
  }
  if (!provider.tokenUrl) throw new Error('This provider has no token endpoint configured.');

  // The token endpoint follows the same rule as the base URL: pinned by the
  // adapter, overridable only on purpose (a vendor sandbox, or the test suite).
  const tokenUrlRaw = (overridesAllowed() && cfg.token_url) ? String(cfg.token_url) : provider.tokenUrl;
  const tokenUrl = new URL(tokenUrlRaw);
  if (tokenUrl.protocol !== 'https:' && !(overridesAllowed() && isLocal(tokenUrl.hostname))) {
    throw new Error('The token endpoint must be https.');
  }
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: String(creds.refresh_token) });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  // The client id is not a secret, so it lives in the public config; the client
  // secret is encrypted. Accept either store, so a rotated credential keeps
  // working whichever half was re-entered.
  const clientId = creds.client_id || cfg.client_id;
  const clientSecret = creds.client_secret || cfg.client_secret;
  if (clientId && clientSecret) {
    headers.Authorization = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  let json;
  try {
    const res = await fetch(tokenUrl.toString(), { method: 'POST', headers, body: body.toString(), signal: ctrl.signal, redirect: 'manual' });
    const text = await res.text();
    if (!res.ok) {
      const detail = (() => { try { const j = JSON.parse(text); return j.error_description || j.error || ''; } catch (e) { return ''; } })();
      throw new Error(`The provider refused the token refresh (${res.status}${detail ? ': ' + detail : ''}). Check the client id/secret and the refresh token.`);
    }
    json = JSON.parse(text);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`The token endpoint did not answer within ${FETCH_TIMEOUT_MS / 1000}s.`);
    const cause = e.cause && (e.cause.message || e.cause.code);
    throw new Error(cause ? `${e.message} (${cause})` : e.message);
  } finally { clearTimeout(timer); }

  if (!json.access_token) throw new Error('The token endpoint answered without an access token.');
  const next = {
    ...creds,
    access_token: json.access_token,
    // Some providers rotate the refresh token; keep the old one when they do not.
    refresh_token: json.refresh_token || creds.refresh_token,
    // expires_in: 0 is a real answer ("this token is already dead"); it must not
    // be read as "lifetime unknown", which would cache a dead token forever.
    expires_at: json.expires_in === undefined || json.expires_in === null
      ? null
      : new Date(Date.now() + Number(json.expires_in) * 1000).toISOString(),
  };
  writeCreds(connector.id, next);
  getDb().prepare('UPDATE connectors SET last_token_refresh_at = ? WHERE id = ?').run(nowIso(), connector.id);
  return next;
}

/* ============================================================
 * Pulling
 * ============================================================ */

async function fetchJson(url, headers, { method = 'GET' } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method, headers, signal: ctrl.signal, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      throw new Error('The provider answered with a redirect, which is not followed (that is how a source bounces you somewhere else).');
    }
    const len = Number(res.headers.get('content-length') || 0);
    if (len && len > MAX_BYTES) throw new Error('The provider returned more than 5 MB. Narrow the query (a date range, fewer fields) and try again.');
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('The provider returned more than 5 MB. Narrow the query and try again.');
    if (!res.ok) {
      let detail = '';
      try { const j = JSON.parse(text); detail = j.error_description || (j.error && (j.error.message || j.error)) || ''; } catch (e) { detail = text.slice(0, 200); }
      throw new Error(`The provider answered ${res.status}${detail ? ': ' + String(detail).slice(0, 200) : ''}`);
    }
    try { return { json: JSON.parse(text), text }; } catch (e) {
      throw new Error('The provider answered with something that is not JSON.');
    }
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`The provider did not answer within ${FETCH_TIMEOUT_MS / 1000}s.`);
    // Node hides the useful part of a network failure in `cause`; surface it,
    // because "fetch failed" tells an administrator nothing.
    const cause = e.cause && (e.cause.message || e.cause.code);
    throw new Error(cause ? `${e.message} (${cause})` : e.message);
  } finally { clearTimeout(timer); }
}

/* ---------------- folder (a file dropped on a share) ---------------- */

function folderRoot() {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  return process.env.CONNECTOR_FOLDER_ROOT || path.join(dataDir, 'connector-inbox');
}

function readFolder(cfg) {
  const root = path.resolve(folderRoot());
  const target = path.resolve(root, String(cfg.folder || ''));
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('That folder is outside the connector inbox. Only CONNECTOR_FOLDER_ROOT (and folders inside it) can be read.');
  }
  let stat;
  try { stat = fs.statSync(target); } catch (e) { throw new Error(`The folder ${path.relative(root, target) || '.'} does not exist on this server.`); }
  if (!stat.isDirectory()) throw new Error('That path is not a folder.');
  const pattern = String(cfg.pattern || '*.csv');
  const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  const candidates = fs.readdirSync(target)
    .filter((f) => re.test(f) && !f.startsWith('.'))
    .map((f) => {
      const full = path.join(target, f);
      const st = fs.statSync(full);
      return { f, full, mtimeMs: st.mtimeMs, size: st.size };
    })
    .filter((x) => x.size > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!candidates.length) throw new Error(`No file matching ${pattern} in that folder yet.`);
  const newest = candidates[0];
  if (newest.size > MAX_BYTES) throw new Error('That file is larger than 5 MB - import it by hand instead.');
  return { file: newest, root };
}

/* ---------------- run one provider pull ---------------- */

async function runProvider({ connector, user, triggeredBy, saveDataset, recordRun }) {
  const started = nowIso();
  const providerId = connector.provider || 'csv';
  const provider = PROVIDERS[providerId];
  const fail = (message) => {
    const runId = recordRun({
      companyId: connector.company_id, connectorId: connector.id, status: 'failed',
      rows: 0, message, triggeredBy,
    });
    return { ok: false, runId, error: message, started };
  };
  if (!provider) return fail(`Unknown provider "${providerId}".`);

  let cfg = {};
  try { cfg = connector.config_json ? JSON.parse(connector.config_json) : {}; } catch (e) { cfg = {}; }

  /* ---- folder: no credential, no network ---- */
  if (providerId === 'folder') {
    let found;
    try { found = readFolder(cfg); } catch (e) { return fail(e.message); }
    const fingerprint = `${found.file.f}:${found.file.mtimeMs}:${found.file.size}`;
    if (cfg.lastFile === fingerprint) {
      const runId = recordRun({
        companyId: connector.company_id, connectorId: connector.id, status: 'ok',
        rows: 0, message: `${found.file.f} has not changed since the last run, so nothing was imported again.`,
        triggeredBy,
      });
      return { ok: true, runId, rows: 0, started, unchanged: true };
    }
    const buffer = fs.readFileSync(found.file.full);
    const saved = saveDataset({
      companyId: connector.company_id, userId: user && user.id,
      filename: found.file.f.replace(/[^\w.-]+/g, '-').slice(-80), buffer,
    });
    if (saved.error) return fail(saved.error);
    const nextCfg = { ...cfg, lastFile: fingerprint, lastImportedAt: nowIso() };
    getDb().prepare('UPDATE connectors SET config_json = ? WHERE id = ?').run(JSON.stringify(nextCfg), connector.id);
    const runId = recordRun({
      companyId: connector.company_id, connectorId: connector.id, status: 'ok',
      rows: saved.rows, datasetId: saved.datasetId,
      message: `${saved.rows} row(s) read from ${found.file.f} in the connector inbox.`, triggeredBy,
    });
    return { ok: true, runId, datasetId: saved.datasetId, rows: saved.rows, started };
  }

  /* ---- network providers ---- */
  let creds;
  try { creds = await ensureCreds(connector, provider, { cfg }); } catch (e) { return fail(e.message); }

  let pages = 0;
  let allRows = [];
  let headers = [];
  let url;
  let baseHeaders;
  try {
    const req = provider.request(cfg, creds);
    url = req.url;
    baseHeaders = req.headers || {};
    const mode = req.paginate || 'none';
    let nextUrl = url;
    const maxPages = Math.min(MAX_PAGES, Math.max(1, Number(cfg.max_pages || (mode === 'salesforce' ? 5 : 1))));
    while (nextUrl && pages < maxPages) {
      pages++;
      // eslint-disable-next-line no-await-in-loop
      const { json } = await fetchJson(nextUrl, baseHeaders);
      let out;
      try { out = provider.rows(json, cfg); } catch (e) { throw e; }
      if (!out || !Array.isArray(out.rows)) throw new Error('The provider answered, but no records were found where expected.');
      if (pages === 1) headers = out.headers;
      for (const r of out.rows) {
        for (const k of Object.keys(r)) if (!headers.includes(k)) headers.push(k);
        allRows.push(r);
      }
      if (mode === 'salesforce') {
        const next = provider.nextUrl ? provider.nextUrl(json) : null;
        nextUrl = next ? new URL(next, url).toString() : null;
        // Salesforce hands back a path (/services/data/...), not a full URL.
        if (nextUrl && !/^https?:/.test(nextUrl)) nextUrl = new URL(next, new URL(url).origin).toString();
      } else if (mode === 'page') {
        const param = cfg.page_param;
        const u = new URL(url);
        u.searchParams.set(param, String(pages + 1));
        nextUrl = out.rows.length ? u.toString() : null;
      } else {
        nextUrl = null;
      }
    }
  } catch (e) {
    return fail(e.message);
  }

  if (!allRows.length) return fail('The provider answered, but there were no rows. Nothing was imported.');
  if (allRows.length > 200000) return fail('That query returned more than 200 000 rows. Narrow it before connecting it.');

  const buffer = toCsv(headers, allRows);
  const saved = saveDataset({
    companyId: connector.company_id, userId: user && user.id,
    filename: `${providerId}-${new Date().toISOString().slice(0, 10)}.csv`, buffer,
  });
  if (saved.error) return fail(saved.error);
  const runId = recordRun({
    companyId: connector.company_id, connectorId: connector.id, status: 'ok',
    rows: saved.rows, datasetId: saved.datasetId,
    message: `${saved.rows} row(s) read from ${provider.label}${pages > 1 ? ` in ${pages} pages` : ''}.`, triggeredBy,
  });
  return { ok: true, runId, datasetId: saved.datasetId, rows: saved.rows, started, pages };
}

/** Used by the Connections screen so it can show "refreshed 4 minutes ago". */
function credentialState(connector) {
  if (!connector.oauth_enc) return { stored: false };
  const creds = (() => { try { return readCreds(connector); } catch (e) { return {}; } })();
  return {
    stored: true,
    hasRefreshToken: !!creds.refresh_token,
    hasApiKey: !!creds.api_key,
    hasStaticToken: !!creds.access_token && !creds.refresh_token,
    expiresAt: creds.expires_at || connector.oauth_expires_at || null,
  };
}

module.exports = {
  PROVIDERS, list, validate, runProvider, ensureCreds, credentialState, readCreds,
  toCsv, normalise, pick, folderRoot, checkBaseUrl, MAX_BYTES, MAX_PAGES, FETCH_TIMEOUT_MS,
};
