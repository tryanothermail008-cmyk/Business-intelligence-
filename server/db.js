'use strict';
/**
 * Decision Layer - database layer (Phase 1)
 * Uses Node's built-in SQLite (node:sqlite). Run node with --experimental-sqlite.
 *
 * Data isolation rule: every business table carries company_id and every query
 * MUST filter on it. This is the tenant boundary - enforced server-side.
 */
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const { DATA_DIR, ensureDirs } = require('./paths');

ensureDirs();

const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'decisionlayer.db');

let db = null;

function getDb() {
  if (db) return db;
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  base_currency TEXT NOT NULL DEFAULT 'NGN',
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','analyst','executive','department')),
  business_unit TEXT,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  mfa_secret_enc TEXT,
  mfa_enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (company_id, email)
);

CREATE TABLE IF NOT EXISTS invite_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','analyst','executive','department')),
  business_unit TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  mfa_pending INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  ip TEXT NOT NULL,
  ts TEXT NOT NULL,
  success INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_email_ts ON login_attempts(email, ts);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

-- Tamper-evident, hash-chained audit log (one chain per company)
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  user_id INTEGER,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  detail TEXT,
  ip TEXT,
  ts TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_company_ts ON audit_log(company_id, ts);

CREATE TABLE IF NOT EXISTS datasets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('invoices','payments','contracts','financials')),
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('uploaded','mapped','cleaned','active','error')),
  row_count INTEGER NOT NULL DEFAULT 0,
  imported_rows INTEGER NOT NULL DEFAULT 0,
  is_sample INTEGER NOT NULL DEFAULT 0,
  mapping_json TEXT,
  cleaning_json TEXT,
  error TEXT,
  uploaded_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_datasets_company ON datasets(company_id, status);

-- Raw uploaded rows kept as evidence (text is DATA, never instructions)
CREATE TABLE IF NOT EXISTS raw_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL,
  row_no INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  flags_json TEXT,
  excluded INTEGER NOT NULL DEFAULT 0,
  excluded_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_raw_rows_dataset ON raw_rows(dataset_id);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  dataset_id INTEGER NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  raw_row_id INTEGER,
  invoice_no TEXT NOT NULL,
  customer TEXT,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  issue_date TEXT,
  due_date TEXT,
  unit TEXT,
  region TEXT,
  payment_terms TEXT,
  contact_email TEXT,
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoices_company_date ON invoices(company_id, issue_date);
CREATE INDEX IF NOT EXISTS idx_invoices_no ON invoices(company_id, invoice_no);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  dataset_id INTEGER NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  raw_row_id INTEGER,
  payment_no TEXT NOT NULL,
  invoice_no TEXT,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  paid_date TEXT,
  method TEXT,
  unit TEXT,
  region TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_company_date ON payments(company_id, paid_date);
CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(company_id, invoice_no);

CREATE TABLE IF NOT EXISTS contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  dataset_id INTEGER NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  raw_row_id INTEGER,
  contract_no TEXT NOT NULL,
  customer TEXT,
  start_date TEXT,
  end_date TEXT,
  value REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  billing_terms TEXT,
  unit TEXT,
  region TEXT,
  auto_renew TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contracts_company ON contracts(company_id, start_date);

-- One definition per metric (enforced by UNIQUE per company)
CREATE TABLE IF NOT EXISTS metric_definitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  formula_note TEXT NOT NULL,
  owner TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (company_id, name)
);

-- Sample FX rates (clearly labelled; used only to aggregate multi-currency totals)
CREATE TABLE IF NOT EXISTS fx_rates (
  currency TEXT NOT NULL,
  rate_to_base REAL NOT NULL,
  as_of TEXT NOT NULL,
  is_sample INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (currency)
);

CREATE TABLE IF NOT EXISTS settings (
  company_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (company_id, key)
);

CREATE TABLE IF NOT EXISTS backup_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL
);

-- Phase 2: leakage rule configuration (logic lives in code; this stores
-- per-company enable/disable and thresholds so rules stay transparent)
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  code TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  thresholds_json TEXT,
  updated_by INTEGER,
  updated_at TEXT NOT NULL,
  UNIQUE (company_id, code)
);

-- Phase 2: findings - each has value, severity, plain-language explanation
-- and evidence (source rows). identified != approved != recovered: statuses
-- start at 'new'; Phase 3 adds approval/action states.
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  rule_code TEXT NOT NULL,
  title TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  value REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  value_base REAL,
  status TEXT NOT NULL DEFAULT 'new',
  explanation TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  subject_type TEXT,
  subject_key TEXT NOT NULL,
  subject_label TEXT,
  unit TEXT,
  region TEXT,
  first_detected_at TEXT NOT NULL,
  last_detected_at TEXT NOT NULL,
  resolved_at TEXT,
  dismissed_at TEXT,
  dismissed_by INTEGER,
  dismiss_reason TEXT,
  run_id INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (company_id, rule_code, subject_key)
);
CREATE INDEX IF NOT EXISTS idx_findings_company_status ON findings(company_id, status, severity);
CREATE INDEX IF NOT EXISTS idx_findings_rule ON findings(company_id, rule_code);

CREATE TABLE IF NOT EXISTS detection_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  triggered_by INTEGER,
  new_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  resolved_count INTEGER NOT NULL DEFAULT 0,
  open_count INTEGER NOT NULL DEFAULT 0,
  identified_base REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_runs_company ON detection_runs(company_id, finished_at);

-- Baseline captured on first detection run - outcomes are measured against it
CREATE TABLE IF NOT EXISTS baselines (
  company_id INTEGER PRIMARY KEY REFERENCES companies(id),
  captured_at TEXT NOT NULL,
  identified_base REAL NOT NULL,
  findings_count INTEGER NOT NULL,
  run_id INTEGER
);

-- Phase 3: actions with a mandatory approval workflow.
-- Nothing is ever executed without approval: status starts at 'proposed'
-- and only an approver who did NOT propose it can move it forward.
-- identified (findings) != approved (authorized here) != recovered (actual).
CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  finding_id INTEGER REFERENCES findings(id),
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','approved','in_progress','completed','rejected','cancelled')),
  expected_value REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  expected_base REAL,
  proposed_by INTEGER NOT NULL REFERENCES users(id),
  proposed_at TEXT NOT NULL,
  approved_by INTEGER, approved_at TEXT, approval_note TEXT,
  rejected_by INTEGER, rejected_at TEXT, rejection_reason TEXT,
  started_by INTEGER, started_at TEXT,
  completed_by INTEGER, completed_at TEXT,
  recovered_amount REAL, recovered_currency TEXT, recovered_base REAL,
  completion_note TEXT,
  unit TEXT, region TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_company_status ON actions(company_id, status);
CREATE INDEX IF NOT EXISTS idx_actions_finding ON actions(finding_id);
-- at most one live action per finding (prevents double-counting recovery)
CREATE UNIQUE INDEX IF NOT EXISTS uq_actions_finding_live ON actions(company_id, finding_id)
  WHERE finding_id IS NOT NULL AND status IN ('proposed','approved','in_progress','completed');

-- Separation of duties in the database itself: the person who proposed an
-- action can never be the person who approves it, whatever the API layer does.
CREATE TRIGGER IF NOT EXISTS actions_sod_approver_not_proposer
BEFORE UPDATE OF approved_by ON actions
WHEN NEW.approved_by IS NOT NULL AND NEW.approved_by = NEW.proposed_by
BEGIN
  SELECT RAISE(ABORT, 'separation of duties: the proposer cannot approve their own action');
END;

-- Phase 3: Decision Ledger - append-only, hash-chained record of every
-- money-relevant decision (propose/approve/reject/complete/dismiss/baseline).
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  ts TEXT NOT NULL,
  actor_id INTEGER,
  actor_label TEXT NOT NULL,
  decision TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  summary TEXT NOT NULL,
  amount REAL, currency TEXT, amount_base REAL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_company_ts ON ledger(company_id, ts);

-- The Decision Ledger is append-only, and the database is what says so.
-- (The hash chain proves nothing was rewritten; these triggers stop the
-- rewrite from happening in the first place.)
CREATE TRIGGER IF NOT EXISTS ledger_append_only_update
BEFORE UPDATE ON ledger
BEGIN
  SELECT RAISE(ABORT, 'the Decision Ledger is append-only: entries cannot be edited');
END;
CREATE TRIGGER IF NOT EXISTS ledger_append_only_delete
BEFORE DELETE ON ledger
BEGIN
  SELECT RAISE(ABORT, 'the Decision Ledger is append-only: entries cannot be deleted');
END;

-- Phase 4: alert rules (per company; defaults seeded lazily on first read).
CREATE TABLE IF NOT EXISTS alert_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  code TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  params_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  updated_by INTEGER,
  UNIQUE (company_id, code)
);

-- Phase 4: scheduled digests (emails go to the outbox; SMTP is optional).
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL,
  cadence TEXT NOT NULL CHECK (cadence IN ('daily','weekly','monthly')),
  recipients TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'stakeholder_digest',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  created_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_schedules_company ON schedules(company_id, enabled, next_run_at);

-- Phase 4: outbound email outbox, now with honest delivery states. A message
-- is 'queued' until a transport accepts it ('sent') or refuses ('failed', with
-- the reason). With MAIL_TRANSPORT=outbox (development) it stays 'logged' -
-- stored for review, never claimed as sent.
CREATE TABLE IF NOT EXISTS email_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
  recipients TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','logged','sent','failed')),
  transport TEXT,
  kind TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_company ON email_outbox(company_id, created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON email_outbox(status, attempts);

-- Screening: one row per reported financial metric (entity / period / metric /
-- source). Multiple sources for the same figure are kept side by side so the
-- screening engine can flag disagreements instead of silently picking one.
CREATE TABLE IF NOT EXISTS financial_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  dataset_id INTEGER NOT NULL REFERENCES datasets(id),
  raw_row_id INTEGER,
  entity TEXT NOT NULL,
  period TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  source TEXT NOT NULL,
  audited TEXT NOT NULL DEFAULT 'unknown' CHECK (audited IN ('yes','no','unknown')),
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fmetrics_company ON financial_metrics(company_id, entity, period, metric);

-- Phase 6: cases (one scenario each), teams, stage history, comments, handoffs.
CREATE TABLE IF NOT EXISTS cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL,
  summary TEXT,
  kind TEXT NOT NULL DEFAULT 'sample' CHECK (kind IN ('sample','real')),
  sample_label TEXT,
  entity_code TEXT,
  sector TEXT,
  stage TEXT NOT NULL DEFAULT 'Draft',
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('critical','high','medium','low')),
  due_date TEXT,
  owner_user_id INTEGER REFERENCES users(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cases_company ON cases(company_id, stage);
CREATE TABLE IF NOT EXISTS case_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  case_role TEXT NOT NULL CHECK (case_role IN ('admin','analyst','executive','department')),
  business_unit TEXT,
  added_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (case_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_case_members_user ON case_members(user_id);
CREATE TABLE IF NOT EXISTS case_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  from_value TEXT,
  to_value TEXT,
  reason TEXT,
  user_id INTEGER REFERENCES users(id),
  unit TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_case_events_case ON case_events(case_id, id);
CREATE TABLE IF NOT EXISTS case_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  tab TEXT NOT NULL DEFAULT 'overview',
  body TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  user_id INTEGER NOT NULL REFERENCES users(id),
  edited_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_case_comments_case ON case_comments(case_id, id);
CREATE TABLE IF NOT EXISTS case_handoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  note TEXT NOT NULL,
  from_user INTEGER NOT NULL REFERENCES users(id),
  to_user INTEGER REFERENCES users(id),
  to_role TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_case_handoffs_case ON case_handoffs(case_id, status);
`);

  // datasets.kind gained 'financials' (company screening uploads). SQLite
  // cannot ALTER a CHECK constraint - rebuild the table once if the live DB
  // predates the change (fresh DBs already create the new schema above).
  const dsRow = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='datasets'"
  ).get();
  if (dsRow && dsRow.sql && !dsRow.sql.includes("'financials'")) {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(`
CREATE TABLE datasets_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('invoices','payments','contracts','financials')),
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('uploaded','mapped','cleaned','active','error')),
  row_count INTEGER NOT NULL DEFAULT 0,
  imported_rows INTEGER NOT NULL DEFAULT 0,
  is_sample INTEGER NOT NULL DEFAULT 0,
  mapping_json TEXT,
  cleaning_json TEXT,
  error TEXT,
  uploaded_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO datasets_v2 SELECT * FROM datasets;
DROP TABLE datasets;
ALTER TABLE datasets_v2 RENAME TO datasets;
CREATE INDEX IF NOT EXISTS idx_datasets_company ON datasets(company_id, status);
`);
    db.exec('PRAGMA foreign_keys = ON');
  }

  // Phase 6 columns on pre-existing tables (idempotent).
  const addColumn = (sql) => { try { db.exec(sql); } catch (e) { /* exists */ } };
  addColumn('ALTER TABLE findings ADD COLUMN case_id INTEGER');
  addColumn('ALTER TABLE actions ADD COLUMN case_id INTEGER');
  addColumn('ALTER TABLE ledger ADD COLUMN case_id INTEGER');
  addColumn('ALTER TABLE sessions ADD COLUMN switched_from INTEGER');
  // Step 2: sector on a case (free text, shown and filterable on the case list).
  addColumn('ALTER TABLE cases ADD COLUMN sector TEXT');
  addColumn('ALTER TABLE case_comments ADD COLUMN updated_at TEXT');
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_findings_case ON findings(case_id)'); } catch (e) {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_actions_case ON actions(case_id)'); } catch (e) {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_ledger_case ON ledger(case_id)'); } catch (e) {}

  // Step 9: a person's chosen language travels with their account, not the device.
  addColumn("ALTER TABLE users ADD COLUMN language TEXT NOT NULL DEFAULT 'en'");

  // Step 9: connectors (billing / ERP) and every sync run they perform.
  // A connector is a pipe, not a magic integration: it delivers a CSV into the
  // same cleaning -> mapping -> import pipeline as a manual upload.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS connectors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('pull','inbound')),
      url TEXT,
      token_hash TEXT,
      token_hint TEXT,
      auth_header TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      last_run_at TEXT,
      last_status TEXT,
      last_rows INTEGER
    );
    -- Work in progress, kept on the account so a refresh, a sign-out or a
    -- different device does not throw away what somebody was typing.
    CREATE TABLE IF NOT EXISTS user_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, key)
    );
    CREATE INDEX IF NOT EXISTS idx_drafts_user ON user_drafts(user_id);

    CREATE TABLE IF NOT EXISTS connector_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      connector_id INTEGER NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL CHECK (status IN ('ok','failed')),
      rows INTEGER NOT NULL DEFAULT 0,
      dataset_id INTEGER,
      triggered_by TEXT NOT NULL,
      message TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_connector_runs ON connector_runs(connector_id);
    `);
  } catch (e) { /* already there */ }

  // ---------------------------------------------------------------------
  // Production hardening (Phases 1-6 of TODO.md).
  // ---------------------------------------------------------------------

  // Background jobs: one row per attempt, with the claim that stops two
  // schedulers (platform cron + a human pressing "run now") doing the same
  // work twice. A job is identified by name, not by a container.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS job_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL CHECK (status IN ('running','ok','skipped','failed')),
      trigger TEXT NOT NULL,
      actor TEXT,
      duration_ms INTEGER,
      detail TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs(job, started_at);
    CREATE INDEX IF NOT EXISTS idx_job_runs_status ON job_runs(status, started_at);
    `);
  } catch (e) { /* already there */ }

  // Recovery codes for MFA (hashed, single use) - an enterprise expectation,
  // and the difference between "I lost my phone" and "I lost my account".
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recovery_user ON mfa_recovery_codes(user_id);
    `);
  } catch (e) { /* already there */ }

  // Password history: the last two hashes per person, so a reset cannot land
  // straight back on the password that was just replaced.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS password_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_password_history_user ON password_history(user_id);
    `);
  } catch (e) { /* already there */ }

  // Audit forwarding to a SIEM: what has been delivered, to where, and when.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS audit_forwards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      url TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_id INTEGER NOT NULL DEFAULT 0,
      last_at TEXT,
      last_status TEXT,
      created_at TEXT NOT NULL
    );
    `);
  } catch (e) { /* already there */ }

  // The outbox now records delivery honestly: queued / sent / failed, with
  // the transport that handled it and the error if one came back. The original
  // CHECK constraint only allowed ('logged','sent'), so the table is rebuilt
  // once, preserving every row.
  const outboxCols = db.prepare('PRAGMA table_info(email_outbox)').all().map(c => c.name);
  if (outboxCols.length && !outboxCols.includes('attempts')) {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(`
    ALTER TABLE email_outbox RENAME TO email_outbox_old;
    CREATE TABLE email_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      schedule_id INTEGER REFERENCES schedules(id) ON DELETE SET NULL,
      recipients TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued','logged','sent','failed')),
      transport TEXT,
      kind TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    INSERT INTO email_outbox
      (id, company_id, schedule_id, recipients, subject, body, status, created_at)
      SELECT id, company_id, schedule_id, recipients, subject, body,
             CASE WHEN status = 'sent' THEN 'sent' ELSE 'logged' END, created_at
      FROM email_outbox_old;
    DROP TABLE email_outbox_old;
    CREATE INDEX IF NOT EXISTS idx_outbox_company ON email_outbox(company_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_outbox_status ON email_outbox(status, attempts);
    `);
    db.exec('PRAGMA foreign_keys = ON');
  }

  // Backups learn where they went, what they hash to, and whether they are
  // encrypted - a backup you cannot verify is a rumour.
  addColumn('ALTER TABLE backup_log ADD COLUMN sha256 TEXT');
  addColumn('ALTER TABLE backup_log ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0');
  addColumn('ALTER TABLE backup_log ADD COLUMN location TEXT');
  addColumn('ALTER TABLE backup_log ADD COLUMN verified_at TEXT');

  // ---------------------------------------------------------------------
  // External connections (TODO.md Phase 9): SSO, offsite storage,
  // outbound webhooks, scheduled connector pulls.
  // ---------------------------------------------------------------------

  // An SSO login in flight. Server-side (not a cookie) so a login started on
  // one instance can finish on another, and so a state can only be used once.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS oidc_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      state_hash TEXT NOT NULL UNIQUE,
      company_id INTEGER NOT NULL DEFAULT 0,
      nonce TEXT NOT NULL,
      code_verifier_enc TEXT NOT NULL,
      redirect_after TEXT,
      created_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_oidc_states_age ON oidc_states(created_at);
    `);
  } catch (e) { /* already there */ }

  // One OIDC connection per company. The secret is encrypted; the issuer and
  // client id are not secret. `email_domain` decides which company an address
  // belongs to - it is set by an Admin, never guessed from the login form.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS sso_config (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL UNIQUE REFERENCES companies(id),
      issuer TEXT NOT NULL,
      client_id TEXT NOT NULL,
      client_secret_enc TEXT NOT NULL,
      email_domain TEXT NOT NULL,
      default_role TEXT NOT NULL DEFAULT 'executive',
      auto_provision INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      last_login_at TEXT,
      last_error TEXT
    );
    `);
  } catch (e) { /* already there */ }

  // Which company an SSO sign-in lands in, by verified email domain. Explicit,
  // because guessing a tenant from an address is how one company sees another.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS sso_domains (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      domain TEXT NOT NULL UNIQUE,
      default_role TEXT NOT NULL DEFAULT 'executive',
      created_at TEXT NOT NULL
    );
    `);
  } catch (e) { /* already there */ }

  // Outbound webhooks: a subscription is an endpoint plus the events it wants.
  // Deliveries are rows, so a customer outage retries instead of losing events.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      url TEXT NOT NULL,
      secret_enc TEXT NOT NULL,
      events TEXT NOT NULL DEFAULT '*',
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      last_status TEXT,
      last_at TEXT
    );
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_id INTEGER NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      event TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed','abandoned')),
      attempts INTEGER NOT NULL DEFAULT 0,
      response_code INTEGER,
      error TEXT,
      created_at TEXT NOT NULL,
      next_attempt_at TEXT,
      delivered_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending ON webhook_deliveries(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_company ON webhook_endpoints(company_id);
    `);
  } catch (e) { /* already there */ }

  // Offsite backup destination (S3-compatible: AWS, MinIO, R2, Wasabi).
  // Credentials are encrypted with the app key like every other secret.
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS offsite_config (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL UNIQUE REFERENCES companies(id),
      endpoint TEXT NOT NULL,
      bucket TEXT NOT NULL,
      region TEXT NOT NULL DEFAULT 'us-east-1',
      prefix TEXT,
      access_key_enc TEXT NOT NULL,
      secret_key_enc TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      last_upload_at TEXT,
      last_status TEXT
    );
    `);
  } catch (e) { /* already there */ }

  // Provider adapters (TODO.md Phase 10): a connector can talk a vendor's API
  // instead of fetching a CSV. Non-secret settings live in config_json; the
  // tokens and client secrets live encrypted in oauth_enc.
  addColumn("ALTER TABLE connectors ADD COLUMN provider TEXT NOT NULL DEFAULT 'csv'");
  addColumn('ALTER TABLE connectors ADD COLUMN config_json TEXT');
  addColumn('ALTER TABLE connectors ADD COLUMN oauth_enc TEXT');
  addColumn('ALTER TABLE connectors ADD COLUMN oauth_expires_at TEXT');
  addColumn('ALTER TABLE connectors ADD COLUMN last_token_refresh_at TEXT');

  // Connector pulls get a cadence, so "nightly billing feed" is a setting
  // rather than a person pressing a button.
  addColumn('ALTER TABLE connectors ADD COLUMN sync_minutes INTEGER');
  addColumn('ALTER TABLE connectors ADD COLUMN next_sync_at TEXT');
  // Audit forwarding: HMAC secret and where to resume.
  addColumn('ALTER TABLE audit_forwards ADD COLUMN secret_enc TEXT');

  // Users: when they last proved a second factor, and whether a reset is
  // pending because an Admin issued a temporary password.
  addColumn('ALTER TABLE users ADD COLUMN mfa_enrolled_at TEXT');
  addColumn('ALTER TABLE users ADD COLUMN sso_subject TEXT');
  addColumn('ALTER TABLE users ADD COLUMN email_verified_at TEXT');
  addColumn('ALTER TABLE users ADD COLUMN erased_at TEXT');
}

function nowIso() { return new Date().toISOString(); }

/** Run fn inside a transaction (node:sqlite has no automatic tx helper). */
function tx(fn) {
  const d = getDb();
  d.exec('BEGIN');
  try {
    const r = fn(d);
    d.exec('COMMIT');
    return r;
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  }
}

module.exports = { getDb, nowIso, tx, DB_PATH, DATA_DIR };
