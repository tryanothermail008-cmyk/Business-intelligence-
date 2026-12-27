'use strict';
/**
 * Central writable-path resolution.
 *
 * - Local:        <repo>/data and <repo>/backups (unchanged behaviour)
 * - Vercel:       /tmp/decisionlayer — the serverless filesystem is read-only
 *                 everywhere except /tmp, so the SQLite DB, generated key,
 *                 sample CSVs and backups live there. /tmp is per function
 *                 instance and the app auto-seeds sample data on cold start.
 */
const fs = require('fs');
const path = require('path');

const IS_VERCEL = !!process.env.VERCEL;
const DATA_DIR = process.env.DATA_DIR
  || (IS_VERCEL ? '/tmp/decisionlayer' : path.join(__dirname, '..', 'data'));
// A backup must sit with the data it belongs to. If DATA_DIR was moved (a
// mounted volume, /tmp on Vercel), the backups follow it instead of landing in
// the application directory - which on most hosts is read-only, so the copy
// would fail exactly when it is needed.
const BACKUP_DIR = process.env.BACKUP_DIR
  || (IS_VERCEL || process.env.DATA_DIR ? path.join(DATA_DIR, 'backups') : path.join(__dirname, '..', 'backups'));
const SAMPLES_DIR = path.join(DATA_DIR, 'samples');

function ensureDirs() {
  for (const d of [DATA_DIR, BACKUP_DIR, SAMPLES_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) { /* best effort */ }
  }
}
ensureDirs();

module.exports = { IS_VERCEL, DATA_DIR, BACKUP_DIR, SAMPLES_DIR, ensureDirs };
