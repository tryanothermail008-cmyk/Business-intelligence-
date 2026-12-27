'use strict';
/**
 * Backups that can be proved.
 *
 * The old endpoint wrote an unencrypted copy of the database next to itself,
 * on the same disk, and nothing ran it. This module fixes the parts that are
 * fixable in code:
 *
 *  - the copy is encrypted at rest (AES-256-GCM, key from BACKUP_KEY or an
 *    HKDF-derived key from APP_ENCRYPTION_KEY, domain-separated so the two are
 *    not interchangeable);
 *  - every file has a SHA-256 manifest, so a truncated or tampered file is
 *    detected instead of being "restored" into nonsense;
 *  - `verifyBackup()` decrypts, opens the copy with SQLite and reads real rows
 *    back, so "verified" means somebody looked;
 *  - the nightly job exists (server/jobs.js) and is off until BACKUP_DIR points
 *    somewhere durable.
 *
 * Shipping the file off the host is deliberately not faked: `location` records
 * where the app put it, and docs/DEPLOYMENT.md says to point rclone/restic (or
 * an S3-compatible bucket) at that directory.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { getDb, nowIso } = require('./db');
const { audit } = require('./audit');
const { buildConfig } = require('./config');

const MAGIC = 'DLBAK1';

function backupKeyBytes() {
  const cfg = buildConfig();
  if (cfg.crypto.backupKey) {
    const raw = Buffer.from(cfg.crypto.backupKey, 'base64');
    if (raw.length === 32) return { key: raw, id: 'BACKUP_KEY' };
    throw new Error('BACKUP_KEY must be 32 bytes of base64');
  }
  let app = cfg.crypto.appKey;
  if (!app) {
    // Development fallback: server/crypto.js keeps a generated key beside the
    // data. Using the same file means a local backup is decryptable by the same
    // install that wrote it. In production the boot guard requires a real key.
    const keyFile = path.join(cfg.storage.dataDir, '.app_key');
    if (fs.existsSync(keyFile)) app = fs.readFileSync(keyFile, 'utf8').trim();
  }
  if (!app) throw new Error('No APP_ENCRYPTION_KEY and no BACKUP_KEY: refusing to write a backup nobody can decrypt');
  const raw = Buffer.from(app, 'base64');
  // HKDF with a distinct info string: the two keys are never interchangeable.
  const key = Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), 'decision-layer-backup-v1', 32));
  return { key, id: 'app-key/hkdf/backup-v1' };
}

function encryptBuffer(buf, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from(MAGIC, 'ascii'), iv, tag, enc]);
}

function decryptBuffer(blob, key) {
  if (blob.subarray(0, MAGIC.length).toString('ascii') !== MAGIC) {
    throw new Error('not a Decision Layer backup (bad magic)');
  }
  const iv = blob.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = blob.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const data = blob.subarray(MAGIC.length + 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Create a backup. `encrypt` defaults to true; the plain option exists only so
 * scripts/restore-test.js can keep proving the SQLite-level restore path.
 */
function createBackup({ companyId = 1, userId = null, encrypt = true, dir = null, label = 'manual' } = {}) {
  const cfg = buildConfig();
  const db = getDb();
  const outDir = dir || cfg.storage.backupDir;
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `decision-layer-backup-${stamp}`;
  const plainPath = path.join(outDir, `${base}.db`);
  const finalPath = encrypt ? `${plainPath}.enc` : plainPath;

  // Consistent copy while the app is in use.
  db.exec(`VACUUM INTO '${plainPath.replace(/'/g, "''")}'`);
  const plainBuf = fs.readFileSync(plainPath);
  const plainHash = crypto.createHash('sha256').update(plainBuf).digest('hex');

  let fileNameOut = path.basename(plainPath);
  if (encrypt) {
    const { key, id } = backupKeyBytes();
    fs.writeFileSync(finalPath, encryptBuffer(plainBuf, key), { mode: 0o600 });
    fs.unlinkSync(plainPath);
    fileNameOut = path.basename(finalPath);
    const manifest = {
      file: fileNameOut,
      createdAt: nowIso(),
      label,
      encrypted: 'aes-256-gcm',
      keyId: id,
      plaintextSha256: plainHash,
      ciphertextSha256: sha256File(finalPath),
      plaintextBytes: plainBuf.length,
      magic: MAGIC,
      note: 'Restore with: node scripts/restore-backup.js <file> (decrypts, verifies the hash, opens the copy).',
    };
    fs.writeFileSync(`${finalPath}.json`, JSON.stringify(manifest, null, 2));
  }

  const size = fs.statSync(finalPath).size;
  const info = db.prepare(`
    INSERT INTO backup_log (company_id, filename, size_bytes, created_by, created_at, sha256, encrypted, location, verified_at)
    VALUES (?,?,?,?,?,?,?,?,NULL)
  `).run(companyId, fileNameOut, size, userId, nowIso(), plainHash, encrypt ? 1 : 0, finalPath);

  audit({
    companyId, userId, action: 'admin.backup.created', entityType: 'backup', entityId: fileNameOut,
    ip: null, detail: { sizeBytes: size, encrypted: !!encrypt, sha256: plainHash },
  });

  return {
    id: Number(info.lastInsertRowid),
    filename: fileNameOut,
    path: finalPath,
    sizeBytes: size,
    encrypted: !!encrypt,
    sha256: plainHash,
    directory: outDir,
  };
}

/** Decrypt a backup into a scratch file and return its path. */
function decryptToFile(file, outPath) {
  const blob = fs.readFileSync(file);
  const { key } = backupKeyBytes();
  const plain = decryptBuffer(blob, key);
  fs.writeFileSync(outPath, plain, { mode: 0o600 });
  return outPath;
}

/**
 * Prove a backup: decrypt (if needed), hash-check against the manifest, open it
 * with SQLite and read the tables that matter. Returns counts, not promises.
 */
function verifyBackup(file, { companyId = null } = {}) {
  const result = { file, ok: false, checks: [] };
  const tmp = path.join(require('os').tmpdir(), `dl-verify-${process.pid}-${Date.now()}.db`);
  try {
    const isEnc = String(file).endsWith('.enc');
    const manifestPath = `${file}.json`;
    let manifest = null;
    if (isEnc && fs.existsSync(manifestPath)) manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    const plain = isEnc ? decryptToFile(file, tmp) : file;
    result.checks.push({ check: isEnc ? 'decrypted with the configured key' : 'plain backup', ok: true });

    const hash = crypto.createHash('sha256').update(fs.readFileSync(plain)).digest('hex');
    if (manifest && manifest.plaintextSha256) {
      const match = hash === manifest.plaintextSha256;
      result.checks.push({ check: 'sha256 matches the manifest', ok: match });
      if (!match) throw new Error('backup hash does not match its manifest - the file was changed or truncated');
    } else {
      result.checks.push({ check: 'sha256 computed (no manifest to compare)', ok: true, hash });
    }

    const scratch = new DatabaseSync(plain, { readOnly: true });
    try {
      const tables = scratch.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n;
      const users = scratch.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      const companies = scratch.prepare('SELECT COUNT(*) AS n FROM companies').get().n;
      const ledger = scratch.prepare('SELECT COUNT(*) AS n FROM ledger').get().n;
      const auditRows = scratch.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
      result.checks.push({ check: 'opens as a SQLite database', ok: tables > 20 });
      result.checks.push({ check: 'contains people and companies', ok: companies > 0 && users > 0 });
      Object.assign(result, { tables, users, companies, ledger, auditRows, sha256: hash });
    } finally {
      scratch.close();
    }

    // Mark the log row verified so the Admin screen can tell the difference
    // between "a file exists" and "somebody checked it".
    try {
      const db = getDb();
      const row = db.prepare('SELECT id FROM backup_log WHERE filename = ?').get(path.basename(file));
      if (row) db.prepare('UPDATE backup_log SET verified_at = ? WHERE id = ?').run(nowIso(), row.id);
    } catch (e) { /* verification stands on its own */ }

    result.ok = result.checks.every(c => c.ok);
    return result;
  } catch (e) {
    result.error = e.message;
    result.checks.push({ check: 'verification failed', ok: false, error: e.message });
    return result;
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { /* best effort */ }
  }
}

function listBackups(companyId, limit = 20) {
  return getDb().prepare(`
    SELECT id, filename, size_bytes, created_by, created_at, sha256, encrypted, location, verified_at
    FROM backup_log WHERE company_id = ? ORDER BY id DESC LIMIT ?
  `).all(companyId, limit).map(r => ({
    id: r.id, filename: r.filename, sizeBytes: r.size_bytes, createdBy: r.created_by,
    createdAt: r.created_at, sha256: r.sha256, encrypted: !!r.encrypted,
    location: r.location, verifiedAt: r.verified_at,
  }));
}

module.exports = {
  createBackup, verifyBackup, decryptToFile, listBackups,
  encryptBuffer, decryptBuffer, backupKeyBytes, sha256File, MAGIC,
};
