#!/usr/bin/env node
'use strict';
/**
 * Restore an encrypted backup — and refuse unless it proves itself first.
 *
 *   node scripts/restore-backup.js <file.enc|file.db> [--out /path/restored.db] [--force]
 *   node scripts/restore-backup.js --verify <file>       # check only, writes nothing outside /tmp
 *
 * Steps: decrypt (AES-256-GCM) -> compare the SHA-256 with the manifest ->
 * open the copy as SQLite -> count the rows that matter -> only then write the
 * output file. A file that fails any step is left alone; the point of a restore
 * tool is that it never turns a damaged backup into a "successful" restore.
 *
 * To put the result live: stop the service, move the file to DATA_DIR as
 * decisionlayer.db (remove the -wal/-shm siblings first), start the service.
 * Migrations are idempotent, so a slightly older schema is upgraded on boot.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
const verifyOnly = args.includes('--verify');
const force = args.includes('--force');
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const file = args.find((a, i) => !a.startsWith('--') && i !== outIdx + 1);

if (!file) {
  console.error('Usage: node scripts/restore-backup.js <backup file> [--out <path>] [--verify] [--force]');
  process.exit(2);
}
if (!fs.existsSync(file)) {
  console.error(`No such file: ${file}`);
  process.exit(2);
}

const { decryptBuffer, bwkey } = (() => {
  // Load the app's own key handling so the restore uses exactly the key the
  // backup job used (BACKUP_KEY, or HKDF from APP_ENCRYPTION_KEY).
  require('dotenv').config();
  const mod = require('../server/backups');
  return { decryptBuffer: mod.decryptBuffer, bwkey: mod.backupKeyBytes };
})();
const crypto = require('crypto');

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function counts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const q = (sql) => db.prepare(sql).get().n;
    return {
      tables: q("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'"),
      companies: q('SELECT COUNT(*) AS n FROM companies'),
      users: q('SELECT COUNT(*) AS n FROM users'),
      cases: q('SELECT COUNT(*) AS n FROM cases'),
      ledger: q('SELECT COUNT(*) AS n FROM ledger'),
      audit: q('SELECT COUNT(*) AS n FROM audit_log'),
    };
  } finally { db.close(); }
}

(function main() {
  const manifestPath = `${file}.json`;
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  const encrypted = file.endsWith('.enc');
  const scratch = path.join(os.tmpdir(), `dl-restore-${process.pid}-${Date.now()}.db`);

  try {
    let plainPath = file;
    if (encrypted) {
      const { key, id } = bwkey();
      console.log(`  key:        ${id}`);
      fs.writeFileSync(scratch, decryptBuffer(fs.readFileSync(file), key), { mode: 0o600 });
      console.log('  decrypted:  ok (AES-256-GCM authentication tag verified)');
      plainPath = scratch;
    } else {
      console.log('  format:     plain SQLite (no encryption)');
    }

    const hash = sha256(plainPath);
    if (manifest && manifest.plaintextSha256) {
      if (hash !== manifest.plaintextSha256) {
        throw new Error('hash does not match the manifest — the backup is damaged or was modified; refusing to restore');
      }
      console.log(`  sha256:     matches the manifest (${hash.slice(0, 16)}…)`);
    } else {
      console.log(`  sha256:     ${hash} (no manifest to compare against)`);
    }

    const c = counts(plainPath);
    if (c.companies === 0 || c.users === 0) throw new Error('the copy contains no companies or no users — not a usable database');
    console.log(`  contents:   ${c.tables} tables · ${c.companies} companies · ${c.users} users · ${c.cases} cases · ${c.ledger} ledger rows · ${c.audit} audit rows`);

    if (verifyOnly) {
      console.log('\nVERIFIED — the file is intact, decryptable and complete. Nothing was overwritten.');
      return;
    }

    const dest = outPath || path.join(process.cwd(), `restored-${Date.now()}.db`);
    if (fs.existsSync(dest) && !force) {
      throw new Error(`${dest} already exists; pass --force to overwrite it`);
    }
    fs.copyFileSync(plainPath, dest);
    fs.chmodSync(dest, 0o600);
    console.log(`  restored:   ${dest}`);
    console.log('\nNext: stop the service, move this file to DATA_DIR/decisionlayer.db');
    console.log('(delete decisionlayer.db-wal and -shm beside it first), then start the service.');
  } catch (e) {
    console.error(`\nRESTORE REFUSED: ${e.message}`);
    process.exitCode = 1;
  } finally {
    try { if (fs.existsSync(scratch)) fs.unlinkSync(scratch); } catch (e) { /* best effort */ }
  }
})();
