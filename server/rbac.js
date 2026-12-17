'use strict';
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

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Sign in to continue.' });
  }
  // Users with a temporary password must finish the change inside /api/auth
  // (req.baseUrl is the mount point, e.g. '/api/auth').
  const inAuth = String(req.baseUrl || '').startsWith('/api/auth');
  if (req.user.mustChangePassword && !inAuth) {
    return res.status(403).json({ error: 'password_change_required', message: 'Set a new password to continue.' });
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in to continue.' });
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

module.exports = {
  ROLES, ROLE_LABELS, requireAuth, requireRole, unitScope, canSeeDataset,
  maskRow, maskRows, seesUnmasked, isSensitiveField,
  canExportRows, canExportDashboard, requireExportRows, requireExportDashboard,
  auditView,
};
