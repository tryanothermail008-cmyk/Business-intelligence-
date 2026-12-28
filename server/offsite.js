'use strict';
/**
 * Offsite backup storage, S3-compatible, with no SDK.
 *
 * "Point rclone at the directory" is a fine answer for a careful operator and a
 * bad one for a product: the step that silently stops happening is exactly the
 * one nobody notices until a restore. So the app can upload its own encrypted
 * backups to any S3-compatible store - AWS S3, MinIO (AGPL, self-hosted),
 * Cloudflare R2, Wasabi, Backblaze B2's S3 API - using plain SigV4 over fetch.
 *
 * Why hand-rolled SigV4: the official SDK is a very large dependency for four
 * HTTP verbs, and this file is verifiable against AWS's own published test
 * vector (see `awsTestVector()`), which an SDK would hide.
 *
 * Credentials live encrypted in `offsite_config` (AES-256-GCM, app key), not in
 * environment variables, so a company can change their own destination without
 * a redeploy - and a dump of the process environment is not a bucket takeover.
 */
const crypto = require('crypto');
const { getDb, nowIso } = require('./db');
const { encryptField, decryptField } = require('./crypto');
const { audit } = require('./audit');

const SERVICE = 's3';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** RFC 3986 encoding for the canonical URI (S3 is fussy: spaces are %20, not +). */
function uriEncode(str, encodeSlash = true) {
  return String(str).split('').map((ch) => {
    if (/[A-Za-z0-9\-._~]/.test(ch)) return ch;
    if (ch === '/' && !encodeSlash) return ch;
    return Array.from(Buffer.from(ch, 'utf8')).map((b) => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join('');
  }).join('');
}

function canonicalQuery(query = {}) {
  return Object.keys(query).sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k])}`)
    .join('&');
}

/**
 * Build a signed request. Returns { url, headers } ready for fetch.
 * Path-style addressing (https://endpoint/bucket/key) is the default because
 * MinIO and most compatible stores expect it; virtual-host style is optional.
 */
function signRequest({
  method, endpoint, bucket, key, region = 'us-east-1', accessKey, secretKey,
  query = {}, headers = {}, payload = '', pathStyle = true, now = new Date(),
}) {
  const url = new URL(endpoint);
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const dateStamp = amzDate.slice(0, 8);
  const host = url.host;
  // An endpoint may carry a path prefix (`https://gateway.internal/s3`); it is
  // part of the canonical URI and therefore part of the signature.
  const basePath = url.pathname.replace(/\/+$/, '');
  const canonicalUri = (pathStyle
    ? `${basePath}/${uriEncode(bucket)}${key ? '/' + uriEncode(key, false) : ''}`
    : `${basePath}${key ? '/' + uriEncode(key, false) : '/'}`) || '/';

  const bodyHash = sha256Hex(payload || '');
  const allHeaders = {
    host,
    'x-amz-content-sha256': bodyHash,
    'x-amz-date': amzDate,
    ...headers,
  };
  // Lower-case and sort for the canonical request.
  const headerNames = Object.keys(allHeaders).map((h) => h.toLowerCase()).sort();
  const lower = {};
  for (const [k, v] of Object.entries(allHeaders)) lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const canonicalHeaders = headerNames.map((h) => `${h}:${lower[h]}\n`).join('');
  const signedHeaders = headerNames.join(';');
  const canonicalRequest = [
    method.toUpperCase(), canonicalUri, canonicalQuery(query), canonicalHeaders, signedHeaders, bodyHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, SERVICE);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const finalUrl = `${url.protocol}//${host}${canonicalUri}${canonicalQuery(query) ? '?' + canonicalQuery(query) : ''}`;
  return {
    url: finalUrl,
    headers: { ...lower, authorization },
    signature,
    canonicalRequest,
    stringToSign,
    bodyHash,
  };
}

/**
 * AWS's own published example - "Example: GET Object" from the Amazon S3
 * Signature Version 4 documentation (2013-05-24T00:00:00Z, us-east-1,
 * examplebucket.s3.amazonaws.com, key test.txt, Range: bytes=0-9). The
 * signature below is the one AWS prints. Run on every test pass, so a refactor
 * of the signer cannot silently start producing 403s in someone's bucket.
 */
const AWS_EXAMPLE_SIGNATURE = 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41';

function awsTestVector() {
  const signed = signRequest({
    method: 'GET',
    endpoint: 'https://examplebucket.s3.amazonaws.com',
    bucket: '',
    key: 'test.txt',
    region: 'us-east-1',
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    headers: { range: 'bytes=0-9' },
    pathStyle: false,
    now: new Date('2013-05-24T00:00:00Z'),
  });
  return { ...signed, expected: AWS_EXAMPLE_SIGNATURE, matches: signed.signature === AWS_EXAMPLE_SIGNATURE };
}

/* ---------------- configuration ---------------- */

function getConfig(companyId) {
  const row = getDb().prepare('SELECT * FROM offsite_config WHERE company_id = ?').get(companyId);
  if (!row) return null;
  return {
    id: row.id,
    endpoint: row.endpoint,
    bucket: row.bucket,
    region: row.region,
    prefix: row.prefix || '',
    enabled: !!row.enabled,
    updatedAt: row.updated_at,
    lastUploadAt: row.last_upload_at,
    lastStatus: row.last_status,
    accessKey: decryptField(row.access_key_enc) || '',
    secretKey: decryptField(row.secret_key_enc) || '',
  };
}

function saveConfig(companyId, user, { endpoint, bucket, region = 'us-east-1', prefix = '', accessKey, secretKey, enabled = true }) {
  const db = getDb();
  let parsed;
  try { parsed = new URL(String(endpoint)); } catch (e) { return { error: 'The endpoint must be a URL, e.g. https://s3.eu-west-1.amazonaws.com', status: 400 }; }
  if (!/^https?:$/.test(parsed.protocol)) return { error: 'The endpoint must be http or https.', status: 400 };
  // Keep any path prefix: gateways and self-hosted MinIO are often mounted at
  // /s3 rather than the root, and the signature covers the path.
  const endpointBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  if (!String(bucket).trim()) return { error: 'A bucket name is required.', status: 400 };
  if (!String(accessKey).trim() || !String(secretKey).trim()) return { error: 'Access key and secret key are required.', status: 400 };
  const ts = nowIso();
  const existing = db.prepare('SELECT id FROM offsite_config WHERE company_id = ?').get(companyId);
  if (existing) {
    db.prepare(`UPDATE offsite_config SET endpoint = ?, bucket = ?, region = ?, prefix = ?,
      access_key_enc = ?, secret_key_enc = ?, enabled = ?, updated_at = ? WHERE company_id = ?`)
      .run(endpointBase, String(bucket).trim(), String(region).trim() || 'us-east-1', String(prefix || '').replace(/^\/+|\/+$/g, ''),
        encryptField(String(accessKey).trim()), encryptField(String(secretKey).trim()), enabled ? 1 : 0, ts, companyId);
  } else {
    db.prepare(`INSERT INTO offsite_config (company_id, endpoint, bucket, region, prefix, access_key_enc, secret_key_enc, enabled, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(companyId, endpointBase, String(bucket).trim(), String(region).trim() || 'us-east-1', String(prefix || '').replace(/^\/+|\/+$/g, ''),
        encryptField(String(accessKey).trim()), encryptField(String(secretKey).trim()), enabled ? 1 : 0, ts);
  }
  audit({
    companyId, userId: user ? user.id : null, action: 'integration.offsite.configured',
    entityType: 'offsite', entityId: null, ip: null,
    detail: { endpoint: endpointBase, bucket: String(bucket).trim(), region, enabled: !!enabled },
  });
  return { ok: true, config: publicConfig(companyId) };
}

function publicConfig(companyId) {
  const c = getConfig(companyId);
  if (!c) return null;
  return {
    endpoint: c.endpoint, bucket: c.bucket, region: c.region, prefix: c.prefix,
    enabled: c.enabled, updatedAt: c.updatedAt, lastUploadAt: c.lastUploadAt, lastStatus: c.lastStatus,
    accessKeyHint: c.accessKey ? `${c.accessKey.slice(0, 4)}…${c.accessKey.slice(-2)}` : null,
    secretSet: !!c.secretKey,
  };
}

/* ---------------- object operations ---------------- */

function objectKey(cfg, filename) {
  const parts = [cfg.prefix, new Date().toISOString().slice(0, 10), filename].filter(Boolean);
  return parts.join('/');
}

async function request(cfg, method, key, payload, extraHeaders = {}, query = {}) {
  const signed = signRequest({
    method,
    endpoint: cfg.endpoint,
    bucket: cfg.bucket,
    key,
    region: cfg.region,
    accessKey: cfg.accessKey,
    secretKey: cfg.secretKey,
    headers: extraHeaders,
    payload,
    query,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(signed.url, {
      method,
      headers: signed.headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : payload,
      signal: controller.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) {
      const text = buf.toString('utf8').slice(0, 300);
      const e = new Error(`bucket answered ${res.status}${text ? ': ' + text.replace(/<[^>]+>/g, ' ').trim().slice(0, 200) : ''}`);
      e.status = res.status;
      throw e;
    }
    return { ok: true, status: res.status, body: buf, etag: res.headers.get('etag') };
  } finally { clearTimeout(timer); }
}

/** Upload one backup file (and its manifest) and record where it went. */
async function uploadBackup(companyId, user, { file, manifestFile = null, key = null }) {
  const cfg = getConfig(companyId);
  if (!cfg || !cfg.enabled) return { error: 'No offsite destination is configured for this company.', status: 400 };
  const fs = require('fs');
  const filename = key || objectKey(cfg, require('path').basename(file));
  const body = fs.readFileSync(file);
  try {
    await request(cfg, 'PUT', filename, body, {
      'content-type': 'application/octet-stream',
      'x-amz-server-side-encryption': 'AES256',
    });
    if (manifestFile && fs.existsSync(manifestFile)) {
      await request(cfg, 'PUT', filename + '.json', fs.readFileSync(manifestFile), { 'content-type': 'application/json' });
    }
    const db = getDb();
    db.prepare('UPDATE offsite_config SET last_upload_at = ?, last_status = ? WHERE company_id = ?')
      .run(nowIso(), 'ok', companyId);
    const location = `s3://${cfg.bucket}/${filename}`;
    // Remember where it went on the backup row the job created.
    try {
      db.prepare(`UPDATE backup_log SET location = ? WHERE filename = ? AND company_id = ?`)
        .run(location, require('path').basename(file), companyId);
    } catch (e) { /* the upload still happened */ }
    audit({
      companyId, userId: user ? user.id : null, action: 'admin.backup.uploaded',
      entityType: 'backup', entityId: filename, ip: null,
      detail: { location, bytes: body.length },
    });
    return { ok: true, location, bytes: body.length };
  } catch (e) {
    getDb().prepare('UPDATE offsite_config SET last_status = ? WHERE company_id = ?')
      .run(String(e.message).slice(0, 200), companyId);
    return { error: `Upload failed: ${e.message}`, status: 502 };
  }
}

/** Fetch an object back (used by the verify drill and by disaster recovery). */
async function downloadObject(companyId, key) {
  const cfg = getConfig(companyId);
  if (!cfg) return { error: 'No offsite destination is configured.', status: 400 };
  try {
    const out = await request(cfg, 'GET', key, '');
    return { ok: true, body: out.body, etag: out.etag };
  } catch (e) {
    return { error: e.message, status: 502 };
  }
}

/** Is the destination reachable and are the credentials right? */
async function check(companyId) {
  const cfg = getConfig(companyId);
  if (!cfg) return { ok: false, error: 'No offsite destination is configured.' };
  if (!cfg.enabled) return { ok: false, error: 'The offsite destination is switched off.' };
  try {
    // A zero-byte PUT to a probe key: writes nothing meaningful, proves auth+write.
    const key = objectKey(cfg, `probe-${Date.now()}.txt`);
    await request(cfg, 'PUT', key, Buffer.from('decision-layer connectivity probe\n'), { 'content-type': 'text/plain' });
    return { ok: true, key, message: `Wrote ${key} - credentials and bucket are working.` };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = {
  signRequest, awsTestVector, AWS_EXAMPLE_SIGNATURE, uriEncode, canonicalQuery, sha256Hex, EMPTY_SHA256,
  getConfig, saveConfig, publicConfig, uploadBackup, downloadObject, check, objectKey, request,
};
