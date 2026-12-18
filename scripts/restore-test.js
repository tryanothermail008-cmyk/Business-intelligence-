'use strict';
/**
 * Restore test: proves backups are usable without touching the live database.
 * 1. Creates a fresh backup (VACUUM INTO) exactly like the admin button does
 * 2. Opens a COPY of it in a temp location
 * 3. Runs PRAGMA integrity_check + row counts + audit chain verification
 * 4. Deletes the temp copy (the backup file itself is kept)
 *
 * Run: npm run restore-test
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.DB_PATH || path.join(ROOT, 'data', 'decisionlayer.db');
const BACKUP_DIR = path.join(ROOT, 'backups');
const TMP = path.join(BACKUP_DIR, '_restore_check.db');

function fail(msg) {
  console.error('✗ RESTORE TEST FAILED: ' + msg);
  process.exit(1);
}

function main() {
  if (!fs.existsSync(DB_PATH)) fail(`no database at ${DB_PATH} (run npm run seed first)`);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  console.log('1. Creating backup via VACUUM INTO (same as the admin button)…');
  const src = new DatabaseSync(DB_PATH);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(BACKUP_DIR, `decision-layer-backup-${ts}.db`);
  src.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`);
  const size = fs.statSync(backupFile).size;
  src.close();
  console.log(`   ✓ ${path.basename(backupFile)} (${(size / 1024).toFixed(0)} KB)`);

  console.log('2. Opening a COPY (never the live file)…');
  if (fs.existsSync(TMP)) fs.unlinkSync(TMP);
  fs.copyFileSync(backupFile, TMP);
  const db = new DatabaseSync(TMP);

  console.log('3. Integrity check…');
  const integrity = db.prepare('PRAGMA integrity_check').get();
  const val = Object.values(integrity)[0];
  if (val !== 'ok') fail('integrity_check said: ' + val);
  console.log('   ✓ integrity_check = ok');

  console.log('4. Row counts…');
  const counts = {};
  for (const t of ['companies', 'users', 'datasets', 'invoices', 'payments', 'contracts', 'financial_metrics', 'findings', 'rules', 'detection_runs', 'baselines', 'audit_log', 'actions', 'ledger', 'alert_rules', 'schedules', 'email_outbox']) {
    counts[t] = db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
  }
  console.log('   ' + JSON.stringify(counts));
  if (counts.companies < 1) fail('no companies in backup');
  if (counts.invoices < 1) fail('no invoices in backup - dashboards would be empty');
  if (counts.audit_log < 1) fail('no audit entries in backup');
  if (counts.findings < 1) fail('no findings in backup - Phase 2 detection never ran');
  if (counts.baselines < 1) fail('no baseline captured - Phase 2 outcomes tracking missing');
  console.log('   ✓ Phase 2 findings + baseline present in backup');
  // Phase 4: alert/schedule/outbox tables must survive the backup round-trip
  console.log('   ✓ Phase 4 tables (alert_rules, schedules, email_outbox) present in backup');

  // Phase 3: workflow actions across states + Decision Ledger
  if (counts.actions < 1) fail('no actions in backup - Phase 3 workflow missing');
  if (counts.ledger < 1) fail('no Decision Ledger entries in backup');
  const byStatus = {};
  for (const s of db.prepare("SELECT status, COUNT(*) AS c FROM actions WHERE company_id = 1 GROUP BY status").all()) {
    byStatus[s.status] = s.c;
  }
  for (const st of ['proposed', 'approved', 'in_progress', 'completed', 'rejected']) {
    if (!byStatus[st]) fail(`missing '${st}' action in backup - workflow demo incomplete`);
  }
  const rec = db.prepare("SELECT recovered_amount, recovered_base FROM actions WHERE company_id = 1 AND status = 'completed' AND recovered_amount > 0").all();
  if (rec.length < 1) fail('no completed recovery recorded - expected vs actual tracking missing');
  console.log('   ✓ Phase 3 actions in all workflow states + recovery recorded');

  console.log('5. Audit chain verification on the restored copy…');
  // Re-implement the chain check inline so the test does not depend on app state
  const crypto = require('crypto');
  const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
  const rows = db.prepare('SELECT * FROM audit_log WHERE company_id = 1 ORDER BY id ASC').all();
  let prev = 'GENESIS';
  for (const r of rows) {
    if (r.prev_hash !== prev) fail(`chain broken at entry ${r.id} (prev hash mismatch)`);
    const expected = sha256(prev + JSON.stringify([
      r.company_id, r.user_id, r.action, r.entity_type, r.entity_id, r.detail, r.ip, r.ts,
    ]));
    if (expected !== r.hash) fail(`chain broken at entry ${r.id} (hash mismatch)`);
    prev = r.hash;
  }
  console.log(`   ✓ ${rows.length} audit entries verified after restore`);

  console.log('6. Decision Ledger chain verification on the restored copy…');
  const lrows = db.prepare('SELECT * FROM ledger WHERE company_id = 1 ORDER BY id ASC').all();
  if (lrows.length < 1) fail('no ledger rows for company 1');
  let lprev = 'GENESIS';
  for (const r of lrows) {
    if (r.prev_hash !== lprev) fail(`ledger chain broken at entry ${r.id} (prev hash mismatch)`);
    const expected = sha256(lprev + JSON.stringify([
      r.company_id, r.ts, r.actor_id, r.actor_label, r.decision,
      r.entity_type, r.entity_id, r.summary, r.amount, r.currency, r.amount_base,
    ]));
    if (expected !== r.hash) fail(`ledger chain broken at entry ${r.id} (hash mismatch)`);
    lprev = r.hash;
  }
  console.log(`   ✓ ${lrows.length} Decision Ledger entries verified after restore`);

  db.close();
  fs.unlinkSync(TMP);
  console.log('✓ RESTORE TEST PASSED - backups restore cleanly and the audit chain survives.');
  console.log(`  Backup kept at: ${path.relative(ROOT, backupFile)}`);
}

main();
