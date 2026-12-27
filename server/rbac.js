'use strict';
const { getDb } = require('./db');
/**
 * Authorisation: role checks, business-unit scoping, field masking, export rules.
 * Every check here runs on the SERVER. The browser only ever displays what
 * the server already decided to send.
 */
const { audit } = require('./audit');

const ROLES = ['admin', 'analyst', 'executive', 'department'];
const ROLE_LABELS = {
  admin: 'Admin',
  analyst: 'Analyst',
  executive: 'Executive',
  department: 'Department user',
};

// MFA policy is read once per process: MFA_REQUIRED_ROLES=admin,executive
let MFA_POLICY = null;
function mfaRequiredRoles() {
  if (!MFA_POLICY) {
    try { MFA_POLICY = require('./config').buildConfig().security.mfaRequiredRoles || []; }
    catch (e) { MFA_POLICY = []; }
  }
  return MFA_POLICY;
}
function resetMfaPolicy() { MFA_POLICY = null; }

function requireAuth(req, res, next) {
  if (!req.user) {
    const end = res.locals && res.locals.sessionEnd;
    return res.status(401).json({ error: 'Sign in to continue.', ended: end || null });
  }
  // Users with a temporary password must finish the change inside /api/auth
  // (req.baseUrl is the mount point, e.g. '/api/auth').
  const inAuth = String(req.baseUrl || '').startsWith('/api/auth');
  if (req.user.mustChangePassword && !inAuth) {
    return res.status(403).json({ error: 'password_change_required', message: 'Set a new password to continue.' });
  }
  // Enforced second factor: a role listed in MFA_REQUIRED_ROLES cannot use the
  // product until it has enrolled. Enrolment itself lives under /api/auth, so
  // the wall does not lock the person out of the screen that fixes it.
  if (!inAuth && mfaRequiredRoles().includes(req.user.role) && !req.user.mfaEnabled) {
    return res.status(403).json({
      error: 'mfa_enrollment_required',
      message: 'Your role requires two-factor authentication. Turn it on to continue.',
    });
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      const end = res.locals && res.locals.sessionEnd;
      return res.status(401).json({ error: 'Sign in to continue.', ended: end || null });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: `This area is for ${roles.map(r => ROLE_LABELS[r]).join(' or ')} users.` });
    }
    next();
  };
}

/**
 * Returns SQL fragment + params restricting rows to the caller's business unit.
 * Admin / analyst / executive see the whole company; department users only
 * see rows whose unit matches their assigned business unit.
 */
function unitScope(user, column = 'unit') {
  if (user.role === 'department' && user.businessUnit) {
    return { sql: ` AND ${column} = ?`, params: [user.businessUnit] };
  }
  return { sql: '', params: [] };
}

/** Restrict a dataset list to what this user may see. */
function canSeeDataset(user, ds) {
  if (user.role !== 'department') return true;
  // Department users see datasets, but row previews are filtered later.
  return true;
}

/* ---------------- field masking ---------------- */

// Field names whose values are masked for roles without full-data access.
const SENSITIVE_PATTERNS = [
  /email/i, /phone/i, /mobile/i, /contact/i, /account/i, /bank/i,
  /nin\b/i, /ssn/i, /password/i, /secret/i, /token/i,
];

function isSensitiveField(name) {
  return SENSITIVE_PATTERNS.some(re => re.test(String(name)));
}

function maskValue(value) {
  const s = String(value);
  if (s.includes('@')) {
    const [local, domain] = s.split('@');
    const head = local.slice(0, Math.min(2, local.length));
    return `${head}${'*'.repeat(Math.max(3, local.length - head.length))}@${domain}`;
  }
  if (s.length <= 4) return '*'.repeat(s.length);
  return s.slice(0, 2) + '*'.repeat(Math.max(3, s.length - 4)) + s.slice(-2);
}

/** Roles that see unmasked sensitive fields. */
function seesUnmasked(user) {
  return user && (user.role === 'admin' || user.role === 'analyst');
}

/** Mask a row object (or array of objects) for the current user. */
function maskRow(user, row) {
  if (!row || seesUnmasked(user)) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = (v !== null && v !== undefined && v !== '' && isSensitiveField(k)) ? maskValue(v) : v;
  }
  return out;
}
function maskRows(user, rows) { return (rows || []).map(r => maskRow(user, r)); }

/* ---------------- export rules ---------------- */

/**
 * Exports by role (server-enforced):
 *  - admin:     everything
 *  - analyst:   row-level data + dashboards
 *  - executive: dashboard aggregates only (no raw row export)
 *  - department: no export
 */
function canExportRows(user) {
  return user && (user.role === 'admin' || user.role === 'analyst');
}
function canExportDashboard(user) {
  return user && user.role !== 'department';
}

function requireExportRows(req, res, next) {
  if (!canExportRows(req.user)) {
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'export.denied',
      entityType: 'export', entityId: null, ip: null,
      detail: { scope: 'rows', role: req.user.role },
    });
    return res.status(403).json({
      error: 'Your role cannot export row-level data. Ask an admin or analyst for an export.',
    });
  }
  next();
}

function requireExportDashboard(req, res, next) {
  if (!canExportDashboard(req.user)) {
    audit({
      companyId: req.user.companyId, userId: req.user.id, action: 'export.denied',
      entityType: 'export', entityId: null, ip: null,
      detail: { scope: 'dashboard', role: req.user.role },
    });
    return res.status(403).json({ error: 'Your role cannot export dashboards.' });
  }
  next();
}

/** Audit a successful view of sensitive rows or an export. */
function auditView(req, entityType, entityId, detail) {
  if (!req.user) return;
  audit({
    companyId: req.user.companyId, userId: req.user.id,
    action: 'data.view', entityType, entityId: entityId != null ? String(entityId) : null,
    ip: null, detail: detail || {},
  });
}

/* ---------------- role / capability matrix (single source of truth) ----------------
 * Every capability below is enforced on the SERVER by the routes named in
 * `enforcedBy`. The UI reads the same matrix (via /api/auth/me and
 * /api/admin/roles) so what each persona SEES always matches what the
 * server ALLOWS.
 */
const CAPABILITIES = [
  { id: 'view_home', label: 'Home & attention feed', enforcedBy: 'loadSession', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'view_findings', label: 'View leakage findings (own unit for Department)', enforcedBy: 'findings router unit scope', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'run_detection', label: 'Run detection', enforcedBy: 'POST /api/findings/run', roles: ['admin', 'analyst'] },
  { id: 'configure_rules', label: 'Configure detection rules & thresholds', enforcedBy: 'PUT /api/findings/rules/:code', roles: ['admin'] },
  { id: 'dismiss_findings', label: 'Dismiss / restore findings', enforcedBy: 'POST /api/findings/:id/dismiss', roles: ['admin', 'analyst'] },
  { id: 'view_actions', label: 'View recovery actions', enforcedBy: 'actions router unit scope', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'propose_actions', label: 'Propose recovery actions', enforcedBy: 'actionflow PROPOSE_ROLES', roles: ['admin', 'analyst', 'department'] },
  { id: 'approve_actions', label: 'Approve / reject actions (never your own proposal)', enforcedBy: 'actionflow APPROVE_ROLES', roles: ['admin', 'executive'] },
  { id: 'view_ledger', label: 'Decision Ledger (identified vs approved vs recovered)', enforcedBy: 'GET /api/ledger', roles: ['admin', 'analyst', 'executive'] },
  { id: 'view_reports', label: 'Stakeholder report', enforcedBy: 'GET /api/reports/stakeholder', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'export_reports', label: 'Export report CSV', enforcedBy: 'requireExportRows', roles: ['admin', 'analyst'] },
  { id: 'view_dashboards', label: 'Dashboards (company-wide)', enforcedBy: 'dashboards router', roles: ['admin', 'analyst', 'executive'] },
  { id: 'view_department_dashboard', label: 'Department dashboard (own unit for Department)', enforcedBy: 'metrics unitScope', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'export_dashboards', label: 'Export dashboards (CSV/XLSX)', enforcedBy: 'requireExportDashboard', roles: ['admin', 'analyst', 'executive'] },
  { id: 'view_data', label: 'View datasets', enforcedBy: 'GET /api/datasets', roles: ['admin', 'analyst'] },
  { id: 'upload_data', label: 'Upload / map / clean / import data', enforcedBy: 'POST /api/datasets/* requireRole', roles: ['admin', 'analyst'] },
  { id: 'export_rows', label: 'Export row-level data', enforcedBy: 'requireExportRows', roles: ['admin', 'analyst'] },
  { id: 'delete_datasets', label: 'Deactivate / delete datasets', enforcedBy: 'DELETE /api/datasets/:id', roles: ['admin'] },
  { id: 'view_screening', label: 'Company screening, ranking & scenarios', enforcedBy: 'GET /api/screening', roles: ['admin', 'analyst'] },
  { id: 'run_screening', label: 'Run screening on uploaded metrics', enforcedBy: 'POST /api/screening/run', roles: ['admin', 'analyst'] },
  { id: 'ask', label: 'Ask (figures with row citations)', enforcedBy: 'POST /api/chat', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'forecast', label: 'Cash-flow forecast & what-if', enforcedBy: 'GET /api/forecast', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'alerts', label: 'View alerts', enforcedBy: 'GET /api/alerts', roles: ['admin', 'analyst', 'executive', 'department'] },
  { id: 'configure_alerts', label: 'Configure alert rules', enforcedBy: 'PUT /api/alerts/:code', roles: ['admin'] },
  { id: 'manage_schedules', label: 'Create / run scheduled digests', enforcedBy: 'POST /api/schedules', roles: ['admin'] },
  { id: 'manage_users', label: 'Manage users & roles', enforcedBy: 'admin router requireRole', roles: ['admin'] },
  { id: 'security_audit', label: 'Security settings, audit log, backups, FX', enforcedBy: 'admin router requireRole', roles: ['admin'] },
  { id: 'mfa_self', label: 'Two-factor authentication (own account)', enforcedBy: 'POST /api/auth/mfa/*', roles: ['admin', 'analyst', 'executive', 'department'] },
];

function can(user, capabilityId) {
  const cap = CAPABILITIES.find(c => c.id === capabilityId);
  return !!user && !!cap && cap.roles.includes(user.role);
}

/** Capability map for the current user (sent with /api/auth/me). */
function accessFor(user) {
  const caps = {};
  for (const c of CAPABILITIES) {
    caps[c.id] = {
      granted: c.roles.includes(user.role),
      label: c.label,
      enforcedBy: c.enforcedBy,
    };
  }
  return { role: user.role, businessUnit: user.businessUnit || null, capabilities: caps };
}

function roleMatrix() {
  return {
    roles: ROLES.map(r => ({ id: r, label: ROLE_LABELS[r] })),
    capabilities: CAPABILITIES.map(c => ({
      id: c.id, label: c.label, enforcedBy: c.enforcedBy,
      roles: Object.fromEntries(ROLES.map(r => [r, c.roles.includes(r)])),
    })),
    note: 'This matrix is the single source of truth: the server routes enforce it and the UI renders it. Hiding a menu item is never the control - the 401/403 is.',
  };
}

/* ============================================================
   Phase 6: case access table (None/View/Comment/Edit/Approve family).
   Editable in Admin settings; enforced by server/cases.js on every
   case route. Comment is allowed wherever View is (case comments).
   ============================================================ */
const CASE_TABS = ['overview', 'data', 'findings', 'analysis', 'actions',
  'ledger', 'team', 'activity', 'report'];

const CASE_ACCESS_DEFAULT = {
  overview:   { admin: 'view',      analyst: 'edit',     executive: 'view',      department: 'view' },
  data:       { admin: 'edit',      analyst: 'edit',     executive: 'none',      department: 'none' },
  findings:   { admin: 'view',      analyst: 'edit',     executive: 'view',      department: 'view' },
  analysis:   { admin: 'view',      analyst: 'edit',     executive: 'view',      department: 'none' },
  actions:    { admin: 'view',      analyst: 'propose',  executive: 'approve',   department: 'edit_own' },
  ledger:     { admin: 'view',      analyst: 'expected', executive: 'sign',      department: 'confirm_own' },
  team:       { admin: 'edit',      analyst: 'owner',    executive: 'none',      department: 'none' },
  activity:   { admin: 'view_all',  analyst: 'view',     executive: 'view',      department: 'view_own' },
  report:     { admin: 'edit',      analyst: 'edit',     executive: 'export',    department: 'none' },
};

// What each level allows. Tab access needs 'view' at minimum.
const LEVEL_OPS = {
  none: [],
  view: ['view'],
  view_own: ['view'],
  view_all: ['view'],
  edit: ['view', 'edit', 'export'],
  edit_own: ['view', 'edit'],
  propose: ['view', 'propose'],
  approve: ['view', 'approve'],
  expected: ['view', 'edit'],
  sign: ['view', 'sign'],
  confirm_own: ['view', 'confirm'],
  export: ['view', 'export'],
  owner: ['view', 'edit'],
};

function mergedMatrix(companyId) {
  const db = getDb();
  let over = {};
  try {
    const row = db.prepare('SELECT value FROM settings WHERE company_id = ? AND key = ?')
      .get(companyId, 'case_matrix');
    if (row) over = JSON.parse(row.value);
  } catch (e) { over = {}; }
  const out = {};
  for (const tab of CASE_TABS) out[tab] = { ...(CASE_ACCESS_DEFAULT[tab] || {}), ...(over[tab] || {}) };
  return out;
}

/** Effective level for (tab, case role) — default table overridden by Admin. */
function caseAccessLevel(companyId, tab, caseRole) {
  const m = mergedMatrix(companyId);
  const row = m[tab];
  if (!row) return 'none';
  return row[caseRole] || 'none';
}

function saveCaseAccess(companyId, override) {
  const db = getDb();
  db.prepare(`
    INSERT INTO settings (company_id, key, value) VALUES (?, 'case_matrix', ?)
    ON CONFLICT(company_id, key) DO UPDATE SET value = excluded.value
  `).run(companyId, JSON.stringify(override));
}

module.exports = { mfaRequiredRoles, resetMfaPolicy,
  CASE_TABS, CASE_ACCESS_DEFAULT, LEVEL_OPS, caseAccessLevel, saveCaseAccess,
  ROLES, ROLE_LABELS, requireAuth, requireRole, unitScope, canSeeDataset,
  maskRow, maskRows, seesUnmasked, isSensitiveField,
  canExportRows, canExportDashboard, requireExportRows, requireExportDashboard,
  auditView, CAPABILITIES, can, accessFor, roleMatrix,
};
