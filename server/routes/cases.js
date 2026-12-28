'use strict';
/**
 * Cases API — case list, workspace tabs, teams, access table, stage flow,
 * case actions with separation of duties, case Decision Ledger (expected
 * values only for sample cases), comments, handoffs, exports, and the
 * sample-mode test-user switcher.
 *
 * EVERY route checks membership + the access table on the server. The
 * client only hides what the server would refuse anyway.
 */
const express = require('express');
const { getDb, nowIso } = require('../db');
const { requireAuth, requireRole } = require('../rbac');
const { audit } = require('../audit');
const { appendEntry, verifyChain } = require('../ledger');
const { createSession, setSessionCookie, ABS_TIMEOUT_S, clientIp } = require('../auth');
const {
  STAGES, STAGE_FORWARD, STAGE_BACK, SAMPLE_LABEL, ROLE_PLAIN,
  getCase, memberOf, caseRoleFor, visibleCaseIds, tabLevel, levelOps, canTab,
  logCaseEvent, memberUnit, caseStats, computeWaiting, stageInfo, bannerFor, deptFilter,
  waitingOnList,
} = require('../cases');
const {
  CASE_TABS, CASE_ACCESS_DEFAULT, LEVEL_OPS, caseAccessLevel, saveCaseAccess,
} = require('../rbac');
const { buildScreeningEntity } = require('../screen');

const router = express.Router();
router.use(requireAuth);

/* ---------------- shared helpers ---------------- */
function notFound(res) {
  // No existence leak: a case you cannot see simply does not exist.
  res.status(404).json({ error: 'Case not found.' });
}

function denied(res, role, tab, need) {
  res.status(403).json({
    error: `Your role on this case (${ROLE_PLAIN[role] || role}) cannot ${need} on the ${tab} tab. Ask your case Admin if you need this.`,
  });
}

/** Load case + membership + level + op check. Returns ctx or null (responded). */
function loadTab(req, res, tab, op) {
  const db = getDb();
  const c = getCase(db, req.params.id);
  if (!c || c.company_id !== req.user.companyId) { notFound(res); return null; }
  const role = caseRoleFor(db, c, req.user);
  if (!role) { notFound(res); return null; }
  const level = tabLevel(db, c, req.user, tab, role);
  const ops = levelOps(level);
  if (!ops.includes(op)) {
    const need = { view: 'look at this', edit: 'change anything', propose: 'propose actions',
      approve: 'approve or reject', sign: 'sign off', confirm: 'confirm money received',
      export: 'export this' }[op] || `use ${op}`;
    denied(res, role, tab, need);
    return null;
  }
  return { db, c, role, level, ops, id: Number(c.id) };
}

function bad(res, msg, status = 400) { res.status(status).json({ error: msg }); }

function str(v, min, max, msg) {
  const s = String(v == null ? '' : v).trim();
  if (s.length < min || s.length > max) return { error: msg };
  return { value: s };
}

function logEventAndAudit(req, ctx, event, aud) {
  logCaseEvent(ctx.db, event);
  audit({ companyId: ctx.c.company_id, userId: req.user.id, ip: clientIp(req), ...aud });
}

/* ============================================================
   Access table (Admin settings) + test-user switcher
   ============================================================ */

router.get('/matrix', requireRole('admin'), (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT value FROM settings WHERE company_id = ? AND key = ?')
    .all(req.user.companyId, 'case_matrix');
  let override = {};
  try { if (rows[0]) override = JSON.parse(rows[0].value); } catch (e) { override = {}; }
  res.json({ tabs: CASE_TABS,
    levels: ['none', 'view', 'view_own', 'edit', 'edit_own', 'propose', 'approve',
      'expected', 'sign', 'confirm_own', 'export', 'owner', 'view_all'],
    default: CASE_ACCESS_DEFAULT, override, effective: mergeMatrix(CASE_ACCESS_DEFAULT, override) });
});

function mergeMatrix(def, over) {
  const out = {};
  for (const tab of Object.keys(def)) {
    out[tab] = { ...def[tab], ...(over[tab] || {}) };
  }
  return out;
}

router.put('/matrix', requireRole('admin'), (req, res) => {
  const body = req.body || {};
  const cells = body.cells;
  if (!cells || typeof cells !== 'object') return bad(res, 'No changes supplied.');
  const allowed = ['none', 'view', 'view_own', 'edit', 'edit_own', 'propose', 'approve',
    'expected', 'sign', 'confirm_own', 'export', 'owner', 'view_all'];
  const roles = ['admin', 'analyst', 'executive', 'department'];
  for (const [tab, row] of Object.entries(cells)) {
    if (!CASE_TABS.includes(tab)) return bad(res, 'Unknown tab in access table.');
    for (const [role, level] of Object.entries(row)) {
      if (!roles.includes(role) || !allowed.includes(level)) {
        return bad(res, 'Unknown role or level in access table.');
      }
    }
  }
  const db = getDb();
  const cur = db.prepare('SELECT value FROM settings WHERE company_id = ? AND key = ?')
    .get(req.user.companyId, 'case_matrix');
  let over = {};
  try { if (cur) over = JSON.parse(cur.value); } catch (e) { over = {}; }
  for (const [tab, row] of Object.entries(cells)) {
    over[tab] = { ...(over[tab] || {}), ...row };
  }
  saveCaseAccess(req.user.companyId, over);
  audit({ companyId: req.user.companyId, userId: req.user.id, ip: clientIp(req),
    action: 'admin.case_matrix.updated', entityType: 'settings', entityId: null,
    detail: { cells } });
  res.json({ ok: true, effective: mergeMatrix(CASE_ACCESS_DEFAULT, over),
    message: 'Access table saved. It is enforced on the server from the next request.' });
});

router.get('/team-options', requireRole('admin', 'analyst'), (req, res) => {
  const db = getDb();
  const users = db.prepare(
    "SELECT id, name, email, role, business_unit FROM users WHERE company_id = ? AND status = 'active' ORDER BY name"
  ).all(req.user.companyId);
  res.json({ users: users.map(u => ({ id: u.id, name: u.name, email: u.email,
    role: u.role, unit: u.business_unit || null })) });
});

router.get('/switchable', requireRole('admin'), (req, res) => {
  const db = getDb();
  const co = db.prepare('SELECT is_sample FROM companies WHERE id = ?').get(req.user.companyId);
  if (!co || !co.is_sample) return bad(res, 'Test-user switching is only available in sample mode.', 403);
  const users = db.prepare(
    'SELECT id, name, email, role, business_unit FROM users WHERE company_id = ? AND status = ? ORDER BY name'
  ).all(req.user.companyId, 'active');
  res.json({ users: users.map(u => ({ id: u.id, name: u.name, email: u.email,
    role: u.role, unit: u.business_unit || null })) });
});

/** Switch identity — sample mode + admin only, fully audited, real session. */
router.post('/switch-user', requireRole('admin'), (req, res) => {
  const db = getDb();
  const co = db.prepare('SELECT is_sample FROM companies WHERE id = ?').get(req.user.companyId);
  if (!co || !co.is_sample) return bad(res, 'Test-user switching is only available in sample mode.', 403);
  if (req.user.switchedFrom) return bad(res, 'Switch back to your own account first.', 400);
  const targetId = Number((req.body || {}).userId);
  const t = db.prepare('SELECT * FROM users WHERE id = ? AND company_id = ? AND status = ?')
    .get(targetId, req.user.companyId, 'active');
  if (!t) return bad(res, 'That person was not found in your company.', 404);
  if (t.id === req.user.id) return bad(res, 'You are already viewing as that person.', 400);

  const token = createSession(req, { id: t.id }, false);
  db.prepare('UPDATE sessions SET switched_from = ? WHERE token_hash = ?')
    .run(req.user.id, require('../auth').sessionHashOf(token));
  // Revoke the session we are leaving so exactly one identity is live.
  db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').run(req.session.id);
  setSessionCookie(res, token, ABS_TIMEOUT_S);
  audit({ companyId: req.user.companyId, userId: req.user.id, ip: clientIp(req),
    action: 'auth.switch_user', entityType: 'user', entityId: t.id,
    detail: { from: req.user.email, to: t.email, sampleMode: true } });
  res.json({ ok: true, viewing: { name: t.name, role: t.role } });
});

router.post('/switch-back', (req, res) => {
  if (!req.user || !req.user.switchedFrom) return bad(res, 'You are not switching users.', 400);
  const db = getDb();
  const orig = db.prepare('SELECT * FROM users WHERE id = ? AND company_id = ? AND status = ?')
    .get(req.user.switchedFrom, req.user.companyId, 'active');
  if (!orig) return bad(res, 'The original account is no longer available. Sign in again.', 400);
  const token = createSession(req, { id: orig.id }, false);
  db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').run(req.session.id);
  setSessionCookie(res, token, ABS_TIMEOUT_S);
  audit({ companyId: req.user.companyId, userId: orig.id, ip: clientIp(req),
    action: 'auth.switch_back', entityType: 'user', entityId: orig.id,
    detail: { from: req.user.email, to: orig.email } });
  res.json({ ok: true });
});

/* ============================================================
   Case list (first screen for everyone)
   ============================================================ */

const ACTIVITY_WORDS = {
  case_created: 'Case created',
  stage_change: 'Stage moved',
  stage: 'Stage moved',
  team_added: 'Person added to the team',
  team_removed: 'Person removed from the team',
  member_added: 'Person added to the team',
  member_removed: 'Person removed from the team',
  commented: 'Comment added',
  comment: 'Comment added',
  handoff: 'Handoff sent',
  handoff_closed: 'Handoff closed',
  task: 'Task recorded',
  action_proposed: 'Action proposed',
  action_approved: 'Action approved',
  action_rejected: 'Action rejected',
  action_started: 'Work started',
  action_completed: 'Work completed',
  action_cancelled: 'Action cancelled',
  approval: 'Approval recorded',
  expected_entered: 'Expected value recorded',
  signed_off: 'Signed off',
  money_received: 'Money marked received',
  money_verified: 'Money verified',
  exported: 'Report exported',
  access_change: 'Access changed',
};

/** Who is on the case, and when something last happened on it. */
function casePeople(db, caseId) {
  return db.prepare(`
    SELECT u.id, u.name, cm.case_role, cm.business_unit
    FROM case_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.case_id = ? ORDER BY cm.created_at, cm.id
  `).all(caseId).map(m => ({
    id: m.id, name: m.name, caseRole: m.case_role,
    caseRolePlain: ROLE_PLAIN[m.case_role] || m.case_role,
    businessUnit: m.business_unit || null,
  }));
}

function caseLastActivity(db, c) {
  const ev = db.prepare(`
    SELECT e.kind, e.from_value, e.to_value, e.reason, e.at, u.name AS user_name
    FROM case_events e LEFT JOIN users u ON u.id = e.user_id
    WHERE e.case_id = ? ORDER BY e.id DESC LIMIT 1
  `).get(c.id);
  if (!ev) return { at: c.updated_at, label: 'No activity yet', by: null, kind: null };
  let label = ACTIVITY_WORDS[ev.kind] || String(ev.kind || 'Activity').replace(/_/g, ' ');
  if (ev.kind === 'stage_change' && ev.to_value) label = `Stage moved to ${ev.to_value}`;
  else if (ev.to_value && ['case_created', 'action_proposed', 'access_change'].includes(ev.kind)) {
    label = label + ': ' + String(ev.to_value).slice(0, 60);
  }
  return { at: ev.at, label, by: ev.user_name || null, kind: ev.kind };
}

function caseRow(db, c, user) {
  const role = caseRoleFor(db, c, user);
  const stats = caseStats(db, c);
  const waiting = computeWaiting(db, c, user, role);
  const owner = c.owner_user_id
    ? db.prepare('SELECT id, name FROM users WHERE id = ?').get(c.owner_user_id)
    : null;
  const people = casePeople(db, c.id);
  return {
    id: c.id,
    name: c.name,
    summary: c.summary,
    sector: c.sector || null,
    stage: c.stage,
    severity: c.severity,
    dueDate: c.due_date,
    updatedAt: c.updated_at,
    entity: c.entity_code || null,
    sample: !!c.sample_label,
    sampleLabel: c.sample_label,
    owner: owner ? { id: owner.id, name: owner.name } : null,
    people,
    peopleCount: people.length,
    lastActivity: caseLastActivity(db, c),
    myRole: role,
    myRolePlain: role ? ROLE_PLAIN[role] : null,
    moneyAtRisk: stats.found,
    moneyApproved: stats.approved,
    moneyReceived: stats.received,
    openFindings: stats.openFindings,
    waiting,
  };
}

router.get('/', (req, res) => {
  const db = getDb();
  const ids = visibleCaseIds(db, req.user);
  if (!ids.length) {
    return res.json({ cases: [], counts: { waiting: 0, mine: 0, all: 0 },
      attention: [], filters: { stages: [], sectors: [], owners: [],
        active: { q: '', stage: '', sector: '', owner: '', waiting: false } },
      canCreate: ['admin', 'analyst'].includes(req.user.role),
      sampleMode: !!req.user.companyIsSample,
      emptyReason: req.user.role === 'admin'
        ? 'No cases yet. Create the first one.'
        : 'You are not on any case teams yet. An Admin can add you.' });
  }
  const ph = ids.map(() => '?').join(',');
  const all = db.prepare(`SELECT * FROM cases WHERE id IN (${ph})`).all(...ids);
  const rows = all.map(c => caseRow(db, c, req.user));

  const q = String(req.query.q || '').trim().toLowerCase();
  // Filters (Step 2): search, stage, sector, owner and "waiting on me".
  // They all run here, server-side, on the cases this person may already see.
  const stageFilter = STAGES.includes(String(req.query.stage || '')) ? String(req.query.stage) : '';
  const sectorFilter = String(req.query.sector || '').trim();
  const ownerParam = String(req.query.owner || '').trim();
  const ownerFilter = ownerParam === 'me' ? req.user.id
    : (/^\d+$/.test(ownerParam) ? Number(ownerParam) : null);
  const waitingOnly = req.query.waiting === '1';

  let list = rows;
  if (q) {
    list = list.filter(r => (r.name + ' ' + (r.summary || '') + ' ' + (r.sector || '') + ' '
      + (r.owner ? r.owner.name : '')).toLowerCase().includes(q));
  }
  if (stageFilter) list = list.filter(r => r.stage === stageFilter);
  if (sectorFilter) list = list.filter(r => (r.sector || '') === sectorFilter);
  if (ownerFilter) list = list.filter(r => r.owner && r.owner.id === ownerFilter);
  if (waitingOnly) list = list.filter(r => r.waiting.waiting);

  const tab = ['waiting', 'mine', 'all'].includes(req.query.tab) ? req.query.tab : 'waiting';
  const isMine = (r) => db.prepare('SELECT 1 x FROM case_members WHERE case_id = ? AND user_id = ?')
    .get(r.id, req.user.id);
  // Tab counts follow the filters, so the numbers match what is on screen.
  const counts = {
    waiting: list.filter(r => r.waiting.waiting).length,
    mine: list.filter(r => isMine(r)).length,
    all: list.length,
  };
  let page = list;
  if (tab === 'waiting') page = list.filter(r => r.waiting.waiting);
  else if (tab === 'mine') page = list.filter(r => isMine(r));

  // Values offered in the filter dropdowns — only what this person can see.
  const ownerMap = new Map();
  rows.forEach(r => { if (r.owner) ownerMap.set(r.owner.id, r.owner.name); });
  const filters = {
    stages: STAGES.filter(st => rows.some(r => r.stage === st)),
    sectors: [...new Set(rows.map(r => r.sector).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    owners: [...ownerMap.entries()].map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    active: { q, stage: stageFilter, sector: sectorFilter,
      owner: ownerParam === 'me' ? 'me' : (ownerFilter ? String(ownerFilter) : ''),
      waiting: waitingOnly },
  };

  const sort = req.query.sort || 'updated';
  const sevRank = { critical: 3, high: 2, medium: 1, low: 0 };
  page = [...page].sort((a, b) => {
    if (sort === 'due') return String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999'));
    if (sort === 'severity') return (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0);
    if (sort === 'money') return b.moneyAtRisk - a.moneyAtRisk;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const attention = rows.filter(r => r.waiting.waiting)
    .sort((a, b) => (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0))
    .slice(0, 3)
    .map(r => ({ caseId: r.id, name: r.name, reason: r.waiting.reason,
      kind: r.waiting.kind, severity: r.severity }));

  res.json({ cases: page, counts, attention, filters,
    canCreate: ['admin', 'analyst'].includes(req.user.role),
    sampleMode: !!req.user.companyIsSample });
});

/* ---------------- new case (4-step wizard, saved as draft) ---------------- */
router.post('/', requireRole('admin', 'analyst'), (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 3, 140, 'Give the case a short name (3–140 characters).');
  if (name.error) return bad(res, name.error);
  const summary = String(b.summary || '').trim().slice(0, 600);
  const due = b.dueDate ? String(b.dueDate).slice(0, 10) : null;
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return bad(res, 'Due date must be a calendar date.');
  const sector = String(b.sector || '').trim().slice(0, 60) || null;

  const db = getDb();
  const co = db.prepare('SELECT is_sample FROM companies WHERE id = ?').get(req.user.companyId);
  const sampleLabel = co && co.is_sample ? SAMPLE_LABEL : null;

  // Owner defaults to the person creating the case; if they name someone else,
  // that person must be an active user in this same company.
  let ownerId = req.user.id;
  if (b.ownerUserId) {
    const owner = db.prepare('SELECT id FROM users WHERE id = ? AND company_id = ? AND status = ?')
      .get(Number(b.ownerUserId), req.user.companyId, 'active');
    if (!owner) return bad(res, 'That owner is not an active person in your company.');
    ownerId = owner.id;
  }

  let newId;
  try {
    db.exec('BEGIN');
    {
      const info = db.prepare(`
        INSERT INTO cases (company_id, name, summary, kind, sample_label, entity_code,
          sector, stage, severity, due_date, owner_user_id, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,'Draft','medium',?,?,?,?,?)
      `).run(req.user.companyId, name.value, summary || null,
        sampleLabel ? 'sample' : 'real', sampleLabel, null, sector,
        due, ownerId, req.user.id, nowIso(), nowIso());
      const cid = Number(info.lastInsertRowid);
      // Creator joins with the right case role for their global role.
      const myCaseRole = req.user.role === 'admin' ? 'admin' : 'analyst';
      db.prepare(`
        INSERT INTO case_members (case_id, user_id, case_role, business_unit, added_by, created_at)
        VALUES (?,?,?,?,?,?)
      `).run(cid, req.user.id, myCaseRole, req.user.business_unit || null, req.user.id, nowIso());
      // Optional team from wizard step 2.
      for (const m of (Array.isArray(b.team) ? b.team : [])) {
        const uid = Number(m.userId);
        const u = db.prepare('SELECT * FROM users WHERE id = ? AND company_id = ? AND status = ?')
          .get(uid, req.user.companyId, 'active');
        const cr = ['admin', 'analyst', 'executive', 'department'].includes(m.caseRole) ? m.caseRole : null;
        if (!u || !cr || uid === req.user.id) continue;
        db.prepare(`
          INSERT OR IGNORE INTO case_members (case_id, user_id, case_role, business_unit, added_by, created_at)
          VALUES (?,?,?,?,?,?)
        `).run(cid, uid, cr, cr === 'department' ? String(m.unit || u.business_unit || null) : null, req.user.id, nowIso());
      }
      logCaseEvent(db, { caseId: cid, kind: 'case_created', toValue: name.value, userId: req.user.id });
      newId = cid;
      db.exec('COMMIT');
    }
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* already rolled back */ }
    console.error('[case-create]', e && e.message);
    return bad(res, 'The case could not be saved. Check the details and try again.', 500);
  }
  audit({ companyId: req.user.companyId, userId: req.user.id, ip: clientIp(req),
    action: 'case.created', entityType: 'case', entityId: newId,
    detail: { name: name.value, sector, ownerUserId: ownerId } });
  try {
    require('../webhooks').emit('case.created', req.user.companyId,
      { caseId: newId, name: name.value, sector, ownerUserId: ownerId });
  } catch (e) { /* a webhook must never fail a case creation */ }
  res.status(201).json({ ok: true, id: newId, href: '#/cases/' + newId });
});

/* ============================================================
   Workspace header (every tab needs this)
   ============================================================ */

router.get('/:id', (req, res) => {
  const db = getDb();
  const c = getCase(db, req.params.id);
  if (!c || c.company_id !== req.user.companyId) return notFound(res);
  const role = caseRoleFor(db, c, req.user);
  if (!role) return notFound(res);

  const levels = {};
  for (const t of CASE_TABS) levels[t] = tabLevel(db, c, req.user, t, role);
  const stats = caseStats(db, c);
  const si = stageInfo(db, c, req.user, role);
  const members = db.prepare(`
    SELECT cm.case_role, cm.business_unit, u.id, u.name, u.email, u.role AS global_role
    FROM case_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.case_id = ? ORDER BY CASE cm.case_role
      WHEN 'admin' THEN 0 WHEN 'analyst' THEN 1 WHEN 'executive' THEN 2 ELSE 3 END, u.name
  `).all(c.id);
  const openHandoffs = db.prepare(
    `SELECT * FROM case_handoffs WHERE case_id = ? AND status = 'open' ORDER BY id DESC`
  ).all(c.id).filter(h => h.to_user === req.user.id || h.to_role === role || role === 'admin');

  res.json({
    case: {
      id: c.id, name: c.name, summary: c.summary, sector: c.sector || null,
      stage: c.stage, severity: c.severity,
      lastActivity: caseLastActivity(db, c),
      dueDate: c.due_date, updatedAt: c.updated_at, entity: c.entity_code || null,
      sample: !!c.sample_label, sampleLabel: c.sample_label,
      createdBy: c.created_by, createdAt: c.created_at,
      owner: c.owner_user_id
        ? (() => {
          const o = db.prepare('SELECT id, name FROM users WHERE id = ?').get(c.owner_user_id);
          return o ? { id: o.id, name: o.name } : null;
        })()
        : null,
    },
    myRole: role,
    myRolePlain: ROLE_PLAIN[role],
    banner: bannerFor(role),
    levels,
    stageInfo: si,
    waitingOn: waitingOnList(db, c, si),
    stats,
    waiting: computeWaiting(db, c, req.user, role),
    members: members.map(m => ({ userId: m.id, name: m.name, email: m.email,
      caseRole: m.case_role, caseRolePlain: ROLE_PLAIN[m.case_role],
      unit: m.business_unit, globalRole: m.global_role })),
    openHandoffs: openHandoffs.map(h => ({ id: h.id, kind: h.kind, note: h.note,
      fromUser: h.from_user, toUser: h.to_user, toRole: h.to_role, createdAt: h.created_at })),
    tabs: CASE_TABS,
  });
});

/* ============================================================
   Tabs
   ============================================================ */

/* --- Data (admin/analyst only) --- */
router.get('/:id/data', (req, res) => {
  const ctx = loadTab(req, res, 'data', 'view');
  if (!ctx) return;
  const { db, c } = ctx;
  const datasets = db.prepare(
    'SELECT id, name, kind, status, row_count, is_sample FROM datasets WHERE company_id = ? ORDER BY created_at DESC'
  ).all(c.company_id);
  let figures = [];
  let entityDetail = null;
  if (c.entity_code) {
    figures = db.prepare(
      `SELECT period, metric, value, currency, source, audited, note
       FROM financial_metrics WHERE company_id = ? AND entity = ?
       ORDER BY period DESC, metric ASC`
    ).all(c.company_id, c.entity_code);
    entityDetail = buildScreeningEntity(c.company_id, c.entity_code, {});
  }
  res.json({
    entity: c.entity_code,
    figures: figures.map(f => ({ period: f.period, metric: f.metric, value: f.value,
      currency: f.currency, source: f.source, audited: f.audited, note: f.note })),
    sources: [...new Set(figures.map(f => f.source))],
    datasets: datasets.map(d => ({ id: d.id, name: d.name, kind: d.kind,
      status: d.status, rows: d.row_count, sample: !!d.is_sample })),
    riskScore: entityDetail && entityDetail.derived ? entityDetail.derived.riskScore : null,
    note: c.entity_code
      ? 'Figures come from the uploaded public filings for this entity. Source is shown next to every figure.'
      : 'No figures linked to this case yet. Upload data from Data & uploads, or copy a sample case as a template.',
  });
});

/* --- Findings (dept sees own unit only) --- */
router.get('/:id/findings', (req, res) => {
  const ctx = loadTab(req, res, 'findings', 'view');
  if (!ctx) return;
  const { db, c, role } = ctx;
  const unit = role === 'department' ? memberUnit(db, c.id, req.user.id) : null;
  const scope = deptFilter(role, unit);
  const rows = db.prepare(`
    SELECT id, rule_code, title, severity, value, currency, status, explanation,
           subject_label, unit, first_detected_at, last_detected_at, dismissed_at, resolved_at
    FROM findings WHERE case_id = ? AND status != 'dismissed'${scope.clause}
    ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
             COALESCE(value_base, value) DESC
  `).all(c.id, ...scope.params);
  res.json({
    findings: rows.map(f => ({ id: f.id, rule: f.rule_code, title: f.title,
      severity: f.severity, value: f.value, currency: f.currency, status: f.status,
      explanation: f.explanation, subject: f.subject_label, unit: f.unit,
      firstSeen: f.first_detected_at, lastSeen: f.last_detected_at })),
    hiddenForUnit: role === 'department' ? unit : null,
    note: role === 'department'
      ? `Your unit only (${unit || 'no unit set'}). Other units’ items are hidden.`
      : 'Every flag links to its source rows. Found amounts are identified, not proven, not recovered.',
  });
});

/* --- Analysis (forecast + what-if; none for department) --- */
function analysisPayload(c, opts) {
  const detail = c.entity_code ? buildScreeningEntity(c.company_id, c.entity_code, opts) : null;
  if (!detail) {
    return { available: false, note: c.entity_code
      ? 'Not enough uploaded figures to analyse this case yet.'
      : 'This case has no linked public-report figures yet.' };
  }
  return {
    available: true,
    entity: detail.entity,
    derived: detail.derived,
    scenarios: detail.scenarios || null,
    flags: detail.flags || [],
    metricTable: detail.metricTable || [],
    note: 'All figures computed by code from the uploaded filings. Sample case — not a verified finding.',
  };
}

router.get('/:id/analysis', (req, res) => {
  const ctx = loadTab(req, res, 'analysis', 'view');
  if (!ctx) return;
  res.json(analysisPayload(ctx.c, req.query));
});

router.post('/:id/analysis/run', (req, res) => {
  const ctx = loadTab(req, res, 'analysis', 'edit');
  if (!ctx) return;
  const b = req.body || {};
  res.json(analysisPayload(ctx.c, { slipMonths: b.slipMonths, lossPct: b.lossPct }));
});

/* --- Actions (propose / approve / own tasks) --- */
function actionRow(a, role, user) {
  return {
    id: a.id, title: a.title, description: a.description, status: a.status,
    expectedValue: a.expected_value, currency: a.currency,
    proposedBy: a.proposed_by, proposedByName: a.proposed_by_name,
    approvedBy: a.approved_by, approvedByName: a.approved_by_name,
    approvalNote: a.approval_note, rejectionReason: a.rejection_reason,
    unit: a.unit, proposedAt: a.proposed_at, approvedAt: a.approved_at,
    startedAt: a.started_at, completedAt: a.completed_at,
    iProposed: a.proposed_by === user.id,
    iApproved: a.approved_by === user.id,
    canApprove: role === 'executive' && a.status === 'proposed' && a.proposed_by !== user.id,
    canReject: role === 'executive' && a.status === 'proposed' && a.proposed_by !== user.id,
    canStart: role === 'department' && a.status === 'approved'
      && (a.unit == null || a.unit === (user.businessUnit || null)),
    canComplete: role === 'department' && a.status === 'in_progress'
      && (a.unit == null || a.unit === (user.businessUnit || null)),
  };
}

const ACTION_SELECT = `
  SELECT a.*, pu.name AS proposed_by_name, au.name AS approved_by_name
  FROM actions a
  LEFT JOIN users pu ON pu.id = a.proposed_by
  LEFT JOIN users au ON au.id = a.approved_by
`;

router.get('/:id/actions', (req, res) => {
  const ctx = loadTab(req, res, 'actions', 'view');
  if (!ctx) return;
  const { db, c, role } = ctx;
  const unit = role === 'department' ? memberUnit(db, c.id, req.user.id) : null;
  const scope = deptFilter(role, unit);
  const rows = db.prepare(
    `${ACTION_SELECT} WHERE a.case_id = ?${scope.clause}
     ORDER BY CASE a.status WHEN 'proposed' THEN 0 WHEN 'approved' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END, a.id DESC`
  ).all(c.id, ...scope.params);
  res.json({
    actions: rows.map(a => actionRow(a, role, req.user)),
    canPropose: levelOps(ctx.level === 'none' ? 'none' : tabLevel(db, c, req.user, 'actions', role)).includes('propose'),
    sod: 'Separation of duties: the person who proposes cannot approve, and the person who approves cannot confirm money received.',
    note: 'Case actions carry expected values only. Cash shows up in the Decision Ledger after proof and a second check.',
  });
});

router.post('/:id/actions', (req, res) => {
  const ctx = loadTab(req, res, 'actions', 'propose');
  if (!ctx) return;
  const { db, c } = ctx;
  const title = str((req.body || {}).title, 5, 200, 'Give the action a short title (5–200 characters).');
  if (title.error) return bad(res, title.error);
  const description = String((req.body || {}).description || '').trim().slice(0, 1000) || null;
  let expected = Number((req.body || {}).expectedValue || 0);
  if (!Number.isFinite(expected) || expected < 0) expected = 0;
  const unit = ctx.role === 'department' ? memberUnit(db, c.id, req.user.id) : null;

  const id = Number(db.prepare(`
    INSERT INTO actions (company_id, finding_id, title, description, status, expected_value,
      currency, proposed_by, proposed_at, unit, case_id, created_at, updated_at)
    VALUES (?,?,?,?,'proposed',?,?,?, ?,?,?, ?, ?)
  `).run(c.company_id, null, title.value, description, expected, req.user.baseCurrency || 'NGN',
    req.user.id, nowIso(), unit, c.id, nowIso(), nowIso()).lastInsertRowid);

  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'action_proposed', toValue: title.value,
    userId: req.user.id, unit }, {
    action: 'case.action.proposed', entityType: 'action', entityId: id,
    detail: { caseId: c.id, title: title.value, expected } });
  res.status(201).json({ ok: true, id, message: 'Action proposed. An Executive on this case must approve it — you cannot approve your own proposal.' });
});

router.post('/:id/actions/:aid/approve', (req, res) => {
  const ctx = loadTab(req, res, 'actions', 'approve');
  if (!ctx) return;
  const { db, c } = ctx;
  const a = db.prepare('SELECT * FROM actions WHERE id = ? AND case_id = ?')
    .get(Number(req.params.aid), c.id);
  if (!a) return notFound(res);
  if (a.status !== 'proposed') return bad(res, 'This action is not waiting for approval.');
  if (a.proposed_by === req.user.id) {
    return bad(res, 'You proposed this action — someone else must approve it (separation of duties).', 403);
  }
  const note = String((req.body || {}).note || '').trim().slice(0, 500);
  if (note.length < 3) return bad(res, 'Add a short approval note saying why this is approved.');
  db.prepare(`UPDATE actions SET status = 'approved', approved_by = ?, approved_at = ?,
    approval_note = ?, updated_at = ? WHERE id = ?`)
    .run(req.user.id, nowIso(), note, nowIso(), a.id);
  appendEntry({ companyId: c.company_id, actorId: req.user.id, actorLabel: req.user.name,
    decision: 'case_action_approved', entityType: 'case_action', entityId: a.id,
    summary: `Approved in case “${c.name}”: ${a.title} — ${note}`,
    amount: a.expected_value || null, currency: a.currency, amountBase: null,
    caseId: c.id });
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'action_approved', toValue: a.title,
    userId: req.user.id, reason: note }, {
    action: 'case.action.approved', entityType: 'action', entityId: a.id,
    detail: { caseId: c.id, note } });
  res.json({ ok: true, message: 'Approved. The team can now start the work.' });
});

router.post('/:id/actions/:aid/reject', (req, res) => {
  const ctx = loadTab(req, res, 'actions', 'approve');
  if (!ctx) return;
  const { db, c } = ctx;
  const a = db.prepare('SELECT * FROM actions WHERE id = ? AND case_id = ?')
    .get(Number(req.params.aid), c.id);
  if (!a) return notFound(res);
  if (a.status !== 'proposed') return bad(res, 'This action is not waiting for approval.');
  if (a.proposed_by === req.user.id) {
    return bad(res, 'You proposed this action — someone else must decide on it.', 403);
  }
  const reason = String((req.body || {}).reason || '').trim().slice(0, 500);
  if (reason.length < 5) return bad(res, 'A reason is required so the analyst understands the decision.');
  db.prepare(`UPDATE actions SET status = 'rejected', rejected_by = ?, rejected_at = ?,
    rejection_reason = ?, updated_at = ? WHERE id = ?`)
    .run(req.user.id, nowIso(), reason, nowIso(), a.id);
  // A rejection is a money-relevant decision too: the expected value is NOT
  // pursued. It goes in the ledger so the "we chose not to" trail is permanent.
  appendEntry({ companyId: c.company_id, actorId: req.user.id, actorLabel: req.user.name,
    decision: 'case_action_rejected', entityType: 'case_action', entityId: a.id,
    summary: `Rejected in case “${c.name}”: ${a.title} — ${reason}`,
    amount: a.expected_value || null, currency: a.currency, amountBase: null,
    caseId: c.id });
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'action_rejected', toValue: a.title,
    userId: req.user.id, reason }, {
    action: 'case.action.rejected', entityType: 'action', entityId: a.id,
    detail: { caseId: c.id, reason } });
  res.json({ ok: true, message: 'Rejected with your reason. The analyst sees it in the case history.' });
});

router.post('/:id/actions/:aid/start', (req, res) => {
  const ctx = loadTab(req, res, 'actions', 'edit');
  if (!ctx) return;
  if (ctx.role !== 'department') return denied(res, ctx.role, 'actions', 'start tasks');
  const { db, c } = ctx;
  const a = db.prepare('SELECT * FROM actions WHERE id = ? AND case_id = ?')
    .get(Number(req.params.aid), c.id);
  if (!a) return notFound(res);
  if (a.status !== 'approved') return bad(res, 'Only approved actions can be started.');
  const unit = memberUnit(db, c.id, req.user.id);
  if (a.unit != null && a.unit !== unit) return denied(res, ctx.role, 'actions', 'start tasks for another unit');
  db.prepare(`UPDATE actions SET status = 'in_progress', started_by = ?, started_at = ?, updated_at = ? WHERE id = ?`)
    .run(req.user.id, nowIso(), nowIso(), a.id);
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'action_started', toValue: a.title,
    userId: req.user.id, unit }, {
    action: 'case.action.started', entityType: 'action', entityId: a.id, detail: { caseId: c.id } });
  res.json({ ok: true, message: 'Started. Update it when the work is done.' });
});

router.post('/:id/actions/:aid/complete', (req, res) => {
  const ctx = loadTab(req, res, 'actions', 'edit');
  if (!ctx) return;
  if (ctx.role !== 'department') return denied(res, ctx.role, 'actions', 'complete tasks');
  const { db, c } = ctx;
  const a = db.prepare('SELECT * FROM actions WHERE id = ? AND case_id = ?')
    .get(Number(req.params.aid), c.id);
  if (!a) return notFound(res);
  if (a.status !== 'in_progress') return bad(res, 'Only actions in progress can be marked done.');
  const unit = memberUnit(db, c.id, req.user.id);
  if (a.unit != null && a.unit !== unit) return denied(res, ctx.role, 'actions', 'complete tasks for another unit');
  const note = String((req.body || {}).note || '').trim().slice(0, 500);
  if (note.length < 3) return bad(res, 'Add a short note about what was done.');
  // Case actions never record recovered cash directly — money received is
  // confirmed in the Decision Ledger with proof and a second check.
  db.prepare(`UPDATE actions SET status = 'completed', completed_by = ?, completed_at = ?,
    completion_note = ?, updated_at = ? WHERE id = ?`)
    .run(req.user.id, nowIso(), note, nowIso(), a.id);
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'action_completed', toValue: a.title,
    userId: req.user.id, unit, reason: note }, {
    action: 'case.action.completed', entityType: 'action', entityId: a.id,
    detail: { caseId: c.id, note } });
  res.json({ ok: true, message: 'Marked done. If money was received, confirm it in the Decision Ledger with proof — a second person must verify it.' });
});

/* --- Decision Ledger (found / approved / received kept apart) --- */
router.get('/:id/ledger', (req, res) => {
  const ctx = loadTab(req, res, 'ledger', 'view');
  if (!ctx) return;
  const { db, c, role } = ctx;
  const rows = db.prepare(`
    SELECT id, ts, actor_label, decision, summary, amount, currency,
      entity_type, entity_id, prev_hash, hash
    FROM ledger WHERE case_id = ? ORDER BY id DESC LIMIT 100
  `).all(c.id);
  const stats = caseStats(db, c);
  const canEnterExpected = levelOps(ctx.level).includes('edit');
  const canSign = levelOps(ctx.level).includes('sign');
  const canConfirm = levelOps(ctx.level).includes('confirm');
  const lastReceived = db.prepare(
    `SELECT id, actor_id FROM ledger WHERE case_id = ? AND decision = 'received' ORDER BY id DESC LIMIT 1`
  ).get(c.id);
  const verifiedSince = lastReceived
    ? db.prepare(`SELECT id FROM ledger WHERE case_id = ? AND decision = 'received_verified' AND id > ?`)
      .get(c.id, lastReceived.id)
    : null;
  const canVerify = ['admin', 'executive'].includes(role)
    && !!lastReceived && !verifiedSince && lastReceived.actor_id !== req.user.id;
  // The chain is per company (one chain, every case in it), so verification
  // covers more than this case — that is what makes an edit anywhere break it.
  const chain = verifyChain(c.company_id);
  res.json({
    entries: rows.map(r => ({ id: r.id, ts: r.ts, actor: r.actor_label, decision: r.decision,
      summary: r.summary, amount: r.amount, currency: r.currency,
      hash: r.hash, prevHash: r.prev_hash, hashShort: String(r.hash || '').slice(0, 10) })),
    chain: { ok: chain.ok, checked: chain.checked, brokenAt: chain.brokenAt || null,
      brokenReason: chain.reason || null },
    totals: { found: stats.found, approved: stats.approved, received: stats.received },
    counts: {
      proposed: stats.proposed,
      approvedActions: db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE case_id = ?
        AND status IN ('approved','in_progress','completed')`).get(c.id).n,
      receivedPending: db.prepare(`SELECT COALESCE(SUM(amount), 0) AS v FROM ledger
        WHERE case_id = ? AND decision = 'received'
          AND id > COALESCE((SELECT MAX(id) FROM ledger WHERE case_id = ?
            AND decision = 'received_verified'), 0)`).get(c.id, c.id).v,
    },
    can: { enterExpected: canEnterExpected, sign: canSign, confirm: canConfirm, canVerify,
      // "I confirmed the last receipt and it is still waiting for someone else"
      // — once it has been verified, this person can record a new receipt.
      iConfirmedLast: !!(lastReceived && !verifiedSince && lastReceived.actor_id === req.user.id) },
    note: 'Found, approved and received are three separate numbers. Sample cases record expected values only — no recovered amounts, because none are proven.',
  });
});

router.post('/:id/ledger', (req, res) => {
  const b = req.body || {};
  const decision = String(b.decision || '');
  const db0 = getDb();

  if (decision === 'expected') {
    const ctx = loadTab(req, res, 'ledger', 'edit');
    if (!ctx) return;
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) return bad(res, 'Enter the expected amount (a positive number).');
    const label = str(b.label, 3, 160, 'Add a short label for this expected value.');
    if (label.error) return bad(res, label.error);
    appendEntry({ companyId: ctx.c.company_id, actorId: req.user.id, actorLabel: req.user.name,
      decision: 'expected', entityType: 'case', entityId: ctx.c.id,
      summary: `Expected value in case “${ctx.c.name}”: ${label.value} — expected, not received.`,
      amount, currency: b.currency || 'NGN', amountBase: null,
    caseId: ctx.c.id });
    logEventAndAudit(req, ctx, { caseId: ctx.c.id, kind: 'expected_entered',
      toValue: String(amount), userId: req.user.id, reason: label.value }, {
      action: 'case.ledger.expected', entityType: 'case', entityId: ctx.c.id,
      detail: { amount, label: label.value } });
    return res.status(201).json({ ok: true, message: 'Expected value recorded. It stays separate from anything received.' });
  }

  if (decision === 'sign') {
    const ctx = loadTab(req, res, 'ledger', 'sign');
    if (!ctx) return;
    const note = str(b.note, 5, 400, 'Add a short sign-off note (5–400 characters).');
    if (note.error) return bad(res, note.error);
    appendEntry({ companyId: ctx.c.company_id, actorId: req.user.id, actorLabel: req.user.name,
      decision: 'case_signed_off', entityType: 'case', entityId: ctx.c.id,
      summary: `Executive signed off in “${ctx.c.name}”: ${note.value}`, amount: null, currency: null, amountBase: null,
    caseId: ctx.c.id });
    logEventAndAudit(req, ctx, { caseId: ctx.c.id, kind: 'signed_off', userId: req.user.id,
      reason: note.value }, {
      action: 'case.ledger.sign', entityType: 'case', entityId: ctx.c.id, detail: { note: note.value } });
    return res.status(201).json({ ok: true, message: 'Signed off and written to the Decision Ledger.' });
  }

  if (decision === 'received') {
    const ctx = loadTab(req, res, 'ledger', 'confirm');
    if (!ctx) return;
    if (ctx.role !== 'department') return denied(res, ctx.role, 'ledger', 'confirm money received');
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) return bad(res, 'Enter the amount that was actually received.');
    const evidence = str(b.evidence, 10, 400, 'Proof is required: describe the evidence (min 10 characters) — bank reference, receipt number, statement line.');
    if (evidence.error) return bad(res, evidence.error);
    const unit = memberUnit(db0, ctx.c.id, req.user.id);
    appendEntry({ companyId: ctx.c.company_id, actorId: req.user.id, actorLabel: req.user.name,
      decision: 'received', entityType: 'case', entityId: ctx.c.id,
      summary: `Money received (pending second check) in “${ctx.c.name}”: ${evidence.value}`,
      amount, currency: b.currency || 'NGN', amountBase: null,
    caseId: ctx.c.id });
    logEventAndAudit(req, ctx, { caseId: ctx.c.id, kind: 'money_received', toValue: String(amount),
      userId: req.user.id, unit, reason: evidence.value }, {
      action: 'case.ledger.received', entityType: 'case', entityId: ctx.c.id,
      detail: { amount, evidence: evidence.value } });
    return res.status(201).json({ ok: true,
      message: 'Recorded as received — pending a second check by a different person. It will not count as received until they verify it.' });
  }

  if (decision === 'received_verified') {
    const ctx = loadTab(req, res, 'ledger', 'view');
    if (!ctx) return;
    if (!['admin', 'executive'].includes(ctx.role)) {
      return denied(res, ctx.role, 'ledger', 'run the second check on money received');
    }
    const last = db0.prepare(
      `SELECT * FROM ledger WHERE case_id = ? AND decision = 'received' ORDER BY id DESC LIMIT 1`
    ).get(ctx.c.id);
    if (!last) return bad(res, 'There is no received entry waiting for a second check.');
    if (last.actor_id === req.user.id) {
      return bad(res, 'The same person cannot confirm and verify — ask a second person.', 403);
    }
    // One second check per receipt: verifying twice would count the cash twice.
    const already = db0.prepare(
      `SELECT id FROM ledger WHERE case_id = ? AND decision = 'received_verified' AND id > ?`
    ).get(ctx.c.id, last.id);
    if (already) {
      return bad(res, 'That receipt was already given a second check. Nothing is waiting for verification.');
    }
    appendEntry({ companyId: ctx.c.company_id, actorId: req.user.id, actorLabel: req.user.name,
      decision: 'received_verified', entityType: 'case', entityId: ctx.c.id,
      summary: `Second check done by ${req.user.name} — money confirmed received in “${ctx.c.name}”.`,
      amount: last.amount, currency: last.currency, amountBase: null,
    caseId: ctx.c.id });
    logEventAndAudit(req, ctx, { caseId: ctx.c.id, kind: 'money_verified',
      toValue: String(last.amount), userId: req.user.id, reason: `verifies entry ${last.id}` }, {
      action: 'case.ledger.verified', entityType: 'case', entityId: ctx.c.id,
      detail: { amount: last.amount, ledgerId: last.id } });
    return res.status(201).json({ ok: true, message: 'Second check done. The amount now counts as received.' });
  }

  return bad(res, 'Unknown ledger decision.');
});

/* --- Team --- */
/**
 * A person's access level on this case, derived from the access table for their
 * case role. The spec's words are None / View / Comment / Edit / Approve;
 * everything beyond those (propose, sign, confirm, export) is named in `can`.
 */
const ACCESS_OPS_WORD = {
  view: 'see it',
  edit: 'change it',
  propose: 'propose actions',
  approve: 'approve actions',
  sign: 'sign off',
  confirm: 'confirm money received',
  export: 'export',
};

function memberAccess(matrix, caseRole) {
  const ops = new Set();
  const tabs = [];
  for (const tab of CASE_TABS) {
    const level = (matrix[tab] || {})[caseRole] || 'none';
    if (level !== 'none') tabs.push(tab);
    for (const op of (LEVEL_OPS[level] || [])) ops.add(op);
  }
  const has = (...names) => names.some(n => ops.has(n));
  const canComment = tabs.includes('activity');
  let headline = 'None';
  if (has('approve', 'sign')) headline = 'Approve';
  else if (has('edit', 'propose', 'expected')) headline = 'Edit';
  else if (canComment) headline = 'Comment';
  else if (has('view')) headline = 'View';
  const can = [...new Set([...ops].map(op => ACCESS_OPS_WORD[op] || op).filter(Boolean))];
  if (canComment && !can.includes(ACCESS_OPS_WORD.confirm)) can.unshift('comment on the timeline');
  return {
    accessLevel: headline,
    accessPlain: headline,
    accessTabs: tabs.map(t => t.charAt(0).toUpperCase() + t.slice(1)),
    can,
  };
}

router.get('/:id/team', (req, res) => {
  const ctx = loadTab(req, res, 'team', 'view');
  if (!ctx) return;
  const { db, c, role, level } = ctx;
  const members = db.prepare(`
    SELECT cm.id, cm.case_role, cm.business_unit, u.id AS user_id, u.name, u.email, u.role AS global_role
    FROM case_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.case_id = ?
    ORDER BY CASE cm.case_role WHEN 'admin' THEN 0 WHEN 'analyst' THEN 1
      WHEN 'executive' THEN 2 ELSE 3 END, u.name
  `).all(c.id);
  const canEdit = levelOps(level).includes('edit');
  let available = [];
  if (canEdit) {
    const on = members.map(m => m.user_id);
    available = db.prepare(
      `SELECT id, name, email, role, business_unit FROM users
       WHERE company_id = ? AND status = 'active' ORDER BY name`
    ).all(c.company_id).filter(u => !on.includes(u.id))
      .map(u => ({ id: u.id, name: u.name, email: u.email, role: u.role, unit: u.business_unit || null }));
  }
  const matrix = effectiveMatrix(c.company_id);
  res.json({
    members: members.map(m => ({ id: m.id, userId: m.user_id, name: m.name, email: m.email,
      caseRole: m.case_role, caseRolePlain: ROLE_PLAIN[m.case_role],
      unit: m.business_unit, globalRole: m.global_role,
      access: memberAccess(matrix, m.case_role) })),
    canEdit,
    available,
    matrix: effectiveMatrix(c.company_id),
    tabs: CASE_TABS,
    levels: ['none', 'view', 'view_own', 'edit', 'edit_own', 'propose', 'approve', 'expected', 'sign', 'confirm_own', 'export', 'owner', 'view_all'],
    note: 'One person can hold a different role on each case. This table is enforced on the server.',
  });
});

function effectiveMatrix(companyId) {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE company_id = ? AND key = ?')
    .get(companyId, 'case_matrix');
  let over = {};
  try { if (row) over = JSON.parse(row.value); } catch (e) { over = {}; }
  return mergeMatrix(CASE_ACCESS_DEFAULT, over);
}

router.post('/:id/members', (req, res) => {
  const ctx = loadTab(req, res, 'team', 'edit');
  if (!ctx) return;
  const { db, c } = ctx;
  const b = req.body || {};
  const uid = Number(b.userId);
  const cr = String(b.caseRole || '');
  if (!['admin', 'analyst', 'executive', 'department'].includes(cr)) {
    return bad(res, 'Choose a valid role for this case: Admin, Analyst, Executive or Department user.');
  }
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND company_id = ? AND status = ?')
    .get(uid, c.company_id, 'active');
  if (!u) return bad(res, 'That person was not found in your company.', 404);
  if (memberOf(db, c.id, uid)) return bad(res, 'That person is already on this case team.');
  const unit = cr === 'department' ? String(b.unit || u.business_unit || '').trim() : null;
  if (cr === 'department' && !unit) return bad(res, 'Department users need a unit (their part of the work).');
  db.prepare(`
    INSERT INTO case_members (case_id, user_id, case_role, business_unit, added_by, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(c.id, uid, cr, unit, req.user.id, nowIso());
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'team_added', toValue: `${u.name} → ${ROLE_PLAIN[cr]}`,
    userId: req.user.id }, {
    action: 'case.team.added', entityType: 'case', entityId: c.id,
    detail: { userId: uid, caseRole: cr, unit } });
  res.status(201).json({ ok: true, message: `${u.name} joined as ${ROLE_PLAIN[cr]}.` });
});

router.delete('/:id/members/:mid', (req, res) => {
  const ctx = loadTab(req, res, 'team', 'edit');
  if (!ctx) return;
  const { db, c } = ctx;
  const m = db.prepare('SELECT * FROM case_members WHERE id = ? AND case_id = ?')
    .get(Number(req.params.mid), c.id);
  if (!m) return notFound(res);
  if (m.case_role === 'admin') {
    const admins = db.prepare(
      `SELECT COUNT(*) AS n FROM case_members WHERE case_id = ? AND case_role = 'admin'`
    ).get(c.id).n;
    if (admins <= 1) return bad(res, 'A case must keep at least one Admin on the team.');
  }
  const name = db.prepare('SELECT name FROM users WHERE id = ?').get(m.user_id);
  db.prepare('DELETE FROM case_members WHERE id = ?').run(m.id);
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'team_removed',
    toValue: name ? name.name : String(m.user_id), userId: req.user.id }, {
    action: 'case.team.removed', entityType: 'case', entityId: c.id,
    detail: { userId: m.user_id, caseRole: m.case_role } });
  res.json({ ok: true, message: 'Removed from this case team.' });
});

/* --- Stage flow (backwards needs a reason) --- */
router.post('/:id/stage', (req, res) => {
  const ctx = loadTab(req, res, 'overview', 'view');
  if (!ctx) return;
  const { db, c, role } = ctx;
  const to = String((req.body || {}).to || '');
  const reason = String((req.body || {}).reason || '').trim().slice(0, 400);
  const forward = STAGE_FORWARD[c.stage] === to;
  const back = STAGE_BACK[c.stage] === to;
  if (!forward && !back) return bad(res, `Choose the next step (or go back one step). From “${c.stage}” that is “${STAGE_FORWARD[c.stage] || '—'}”.`);
  if (!STAGES.includes(to)) return bad(res, 'Unknown stage.');

  if (forward) {
    const responsible = require('../cases').STAGE_RESPONSIBLE[c.stage];
    if (!(role === responsible || role === 'admin')) {
      return denied(res, role, 'overview', `move this case forward (waiting on the ${ROLE_PLAIN[responsible] || responsible})`);
    }
    if (to === 'Closed') {
      if (role !== 'executive' && role !== 'admin') return denied(res, role, 'overview', 'close this case');
      if (reason.length < 5) return bad(res, 'Closing needs a sign-off note (what was decided and why).');
    }
  } else {
    if (!(role === 'admin' || role === 'analyst')) {
      return denied(res, role, 'overview', 'move this case back');
    }
    if (reason.length < 5) return bad(res, 'Moving back needs a reason — the history must explain it.');
  }

  db.prepare('UPDATE cases SET stage = ?, updated_at = ? WHERE id = ?').run(to, nowIso(), c.id);
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'stage_change', fromValue: c.stage,
    toValue: to, userId: req.user.id, reason: reason || null }, {
    action: 'case.stage.changed', entityType: 'case', entityId: c.id,
    detail: { from: c.stage, to, reason: reason || null } });
  try {
    require('../webhooks').emit('case.stage_changed', req.user.companyId,
      { caseId: c.id, from: c.stage, to });
  } catch (e) { /* never block a stage move */ }
  res.json({ ok: true, stage: to, message: back
    ? `Moved back to “${to}”. Your reason is in the case history.`
    : `Moved to “${to}”.` });
});

/* --- Activity (dept: own unit + own actions + case-wide steps) --- */
router.get('/:id/activity', (req, res) => {
  const ctx = loadTab(req, res, 'activity', 'view');
  if (!ctx) return;
  const { db, c, role } = ctx;
  const events = db.prepare(`
    SELECT e.*, u.name AS user_name FROM case_events e
    LEFT JOIN users u ON u.id = e.user_id
    WHERE e.case_id = ? ORDER BY e.id DESC LIMIT 200
  `).all(c.id);
  const comments = db.prepare(`
    SELECT cm.*, u.name AS user_name FROM case_comments cm
    JOIN users u ON u.id = cm.user_id WHERE cm.case_id = ? ORDER BY cm.id DESC LIMIT 100
  `).all(c.id);
  const handoffs = db.prepare(`
    SELECT h.*, fu.name AS from_name, tu.name AS to_name
    FROM case_handoffs h
    LEFT JOIN users fu ON fu.id = h.from_user
    LEFT JOIN users tu ON tu.id = h.to_user
    WHERE h.case_id = ? ORDER BY h.id DESC LIMIT 100
  `).all(c.id);

  let evOut = events;
  if (role === 'department') {
    const unit = memberUnit(db, c.id, req.user.id);
    evOut = events.filter(e => e.user_id === req.user.id || e.unit == null
      || e.unit === unit || ['stage_change', 'case_created'].includes(e.kind));
  }
  const canSeeAll = role !== 'department';
  res.json({
    events: evOut.map(e => ({ id: e.id, kind: e.kind, at: e.at, user: e.user_name || 'system',
      from: e.from_value, to: e.to_value, reason: e.reason })),
    comments: comments.map(cm => ({ id: cm.id, tab: cm.tab, body: cm.body,
      user: cm.user_name, userId: cm.user_id, at: cm.created_at, editedAt: cm.edited_at,
      mentions: safeJson(cm.mentions) })),
    handoffs: handoffs.map(h => ({ id: h.id, kind: h.kind, note: h.note, status: h.status,
      from: h.from_name, to: h.to_name || h.to_role, createdAt: h.created_at })),
    canComment: levelOps(ctx.level).includes('view'),
    note: canSeeAll
      ? 'Every change is logged with who, when and why.'
      : 'Your unit’s activity only, plus case-wide steps like stage changes.',
  });
});

function safeJson(s) { try { return JSON.parse(s || '[]'); } catch (e) { return []; } }

/* --- Report + export (role-restricted, logged, watermarked) --- */
const DECISION_WORDS = {
  expected: 'Expected value recorded',
  case_signed_off: 'Signed off by an executive',
  received: 'Money recorded as received (waiting for a second check)',
  received_verified: 'Receipt confirmed by a second person',
  case_action_approved: 'Action approved',
  case_action_rejected: 'Action rejected',
  'action.proposed': 'Action proposed',
  'action.approved': 'Action approved',
  'action.rejected': 'Action rejected',
  'action.started': 'Work started',
  'action.completed': 'Work completed',
  'action.cancelled': 'Action cancelled',
  'finding.dismissed': 'Finding dismissed',
  'finding.restored': 'Finding restored',
  stage_move: 'Stage moved',
};

router.get('/:id/report', (req, res) => {
  const ctx = loadTab(req, res, 'report', 'view');
  if (!ctx) return;
  const { db, c } = ctx;
  const stats = caseStats(db, c);
  const findings = db.prepare(
    `SELECT title, severity, value, currency, status FROM findings
     WHERE case_id = ? AND status = 'new' ORDER BY COALESCE(value_base, value) DESC LIMIT 20`
  ).all(c.id);
  const actions = db.prepare(
    `SELECT title, status, expected_value, currency FROM actions WHERE case_id = ? ORDER BY id DESC LIMIT 20`
  ).all(c.id);
  const ledger = db.prepare(
    `SELECT ts, actor_label, decision, summary, amount, currency FROM ledger
     WHERE case_id = ? ORDER BY id DESC LIMIT 20`
  ).all(c.id);
  // "What was decided" - the decisions themselves, in plain words, and the
  // "next steps" the prompt asks for. Both are code-generated from stored rows,
  // never written by a model, so a report cannot invent a decision.
  const decisions = ledger.filter(e => e.decision && !['received_verified'].includes(e.decision))
    .slice(0, 8).map(e => ({
      at: e.ts, who: e.actor_label, decision: e.decision,
      words: DECISION_WORDS[e.decision] || e.decision,
      summary: e.summary || '',
      amount: e.amount, currency: e.currency,
    }));
  const nextSteps = [];
  const pending = actions.filter(a => a.status === 'proposed');
  if (pending.length) {
    nextSteps.push(`${pending.length} action${pending.length === 1 ? ' is' : 's are'} waiting for a second person to approve or reject.`);
  }
  const inProgress = actions.filter(a => a.status === 'in_progress');
  if (inProgress.length) nextSteps.push(`${inProgress.length} approved action${inProgress.length === 1 ? ' is' : 's are'} in progress — mark done with a note when the work is complete.`);
  if (stats.received === 0 && stats.approved > 0) {
    nextSteps.push('No money has been recorded as received yet on this case.');
  }
  if (c.stage !== 'Closed') {
    nextSteps.push(`Move the stage on when this case is done (currently "${c.stage}").`);
  }
  if (c.due_date) {
    const overdue = c.due_date < nowIso().slice(0, 10);
    nextSteps.push(`The case is due ${c.due_date}${overdue ? ' — that date has passed.' : '.'}`);
  }
  if (!nextSteps.length) nextSteps.push('Nothing is outstanding on this case.');
  res.json({
    case: { id: c.id, name: c.name, summary: c.summary, stage: c.stage,
      severity: c.severity, dueDate: c.due_date, sampleLabel: c.sample_label },
    stats, findings, actions, ledger,
    decisions, nextSteps,
    slide: {
      title: c.name,
      stage: c.stage,
      severity: c.severity,
      dueDate: c.due_date,
      identified: stats.found, approved: stats.approved, received: stats.received,
      baseCurrency: req.user.baseCurrency || 'NGN',
      headline: decisions.length ? decisions[0].words : 'No decision recorded yet',
      nextStep: nextSteps[0],
    },
    generatedBy: req.user.name, generatedAt: nowIso(),
    note: 'Found, approved and received are kept separate. Sample case — public figures, not verified findings.',
  });
});

router.get('/:id/export', (req, res) => {
  const ctx = loadTab(req, res, 'report', 'export');
  if (!ctx) return;
  const { db, c } = ctx;
  const tab = ['findings', 'actions', 'ledger'].includes(req.query.tab) ? req.query.tab : 'findings';
  const csvEscape = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  let lines = [];
  if (tab === 'findings') {
    lines.push(['Title', 'Severity', 'Amount', 'Currency', 'Status'].map(csvEscape).join(','));
    for (const f of db.prepare(
      `SELECT title, severity, value, currency, status FROM findings WHERE case_id = ? AND status = 'new'`
    ).all(c.id)) lines.push([f.title, f.severity, f.value, f.currency, f.status].map(csvEscape).join(','));
  } else if (tab === 'actions') {
    lines.push(['Action', 'Status', 'Expected value', 'Currency'].map(csvEscape).join(','));
    for (const a of db.prepare(
      `SELECT title, status, expected_value, currency FROM actions WHERE case_id = ?`
    ).all(c.id)) lines.push([a.title, a.status, a.expected_value, a.currency].map(csvEscape).join(','));
  } else {
    lines.push(['When', 'Who', 'Decision', 'Summary', 'Amount', 'Currency'].map(csvEscape).join(','));
    for (const r of db.prepare(
      `SELECT ts, actor_label, decision, summary, amount, currency FROM ledger WHERE case_id = ? ORDER BY id`
    ).all(c.id)) lines.push([r.ts, r.actor_label, r.decision, r.summary, r.amount, r.currency].map(csvEscape).join(','));
  }
  const watermark = `# Exported by ${req.user.name} at ${nowIso()} — sample case data, not verified findings`;
  audit({ companyId: c.company_id, userId: req.user.id, ip: clientIp(req),
    action: 'case.exported', entityType: 'case', entityId: c.id, detail: { tab, rows: lines.length - 1 } });
  logCaseEvent(db, { caseId: c.id, kind: 'exported', toValue: tab, userId: req.user.id });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="case-${c.id}-${tab}.csv"`);
  res.send(watermark + '\n' + lines.join('\n') + '\n');
});

/* ============================================================
   Collaboration: comments (@mentions among members only) + handoffs
   ============================================================ */

function mentionIds(db, c, body) {
  const ids = new Set();
  const members = db.prepare(`
    SELECT u.id, u.name FROM case_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.case_id = ?
  `).all(c.id);
  const re = /@([\w.\- ]{2,40})/g;
  let m;
  while ((m = re.exec(String(body)))) {
    const needle = m[1].toLowerCase().trim();
    for (const mem of members) {
      const n = mem.name.toLowerCase();
      const first = n.split(' ')[0];
      if (n.includes(needle) || first === needle || needle.startsWith(first)) ids.add(mem.id);
    }
  }
  return [...ids];
}

function notifyMentions(req, db, c, ids, body) {
  for (const uid of ids) {
    const u = db.prepare('SELECT email, name FROM users WHERE id = ?').get(uid);
    if (!u) continue;
    db.prepare(`
      INSERT INTO email_outbox (company_id, schedule_id, recipients, subject, body, status, created_at)
      VALUES (?, NULL, ?, ?, ?, 'logged', ?)
    `).run(c.company_id, u.email, `You were mentioned in case “${c.name}”`,
      `${req.user.name}: ${String(body).slice(0, 400)}\n\n(Sample mode: logged, not sent.)`, nowIso());
  }
}

router.post('/:id/comments', (req, res) => {
  const tab = CASE_TABS.includes((req.body || {}).tab) ? req.body.tab : 'overview';
  const ctx = loadTab(req, res, tab, 'view');
  if (!ctx) return;
  const { db, c } = ctx;
  const body = str((req.body || {}).body, 2, 2000, 'Write a short comment (2–2000 characters).');
  if (body.error) return bad(res, body.error);
  const mentions = mentionIds(db, c, body.value);
  const info = db.prepare(`
    INSERT INTO case_comments (case_id, tab, body, mentions, user_id, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(c.id, tab, body.value, JSON.stringify(mentions), req.user.id, nowIso());
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'commented', toValue: tab,
    userId: req.user.id, reason: body.value.slice(0, 120) }, {
    action: 'case.comment.added', entityType: 'case', entityId: c.id, detail: { tab } });
  notifyMentions(req, db, c, mentions, body.value);
  res.status(201).json({ ok: true, id: Number(info.lastInsertRowid),
    mentions: mentions.length,
    message: mentions.length
      ? `Comment added. ${mentions.length} teammate${mentions.length === 1 ? '' : 's'} on this case ${mentions.length === 1 ? 'was' : 'were'} notified (people outside the case can never see it).`
      : 'Comment added.' });
});

router.put('/:id/comments/:cid', (req, res) => {
  const ctx = loadTab(req, res, 'overview', 'view');
  if (!ctx) return;
  const { db, c } = ctx;
  const cm = db.prepare('SELECT * FROM case_comments WHERE id = ? AND case_id = ?')
    .get(Number(req.params.cid), c.id);
  if (!cm) return notFound(res);
  if (cm.user_id !== req.user.id) return bad(res, 'Only the author can edit a comment.', 403);
  const body = str((req.body || {}).body, 2, 2000, 'Write a short comment (2–2000 characters).');
  if (body.error) return bad(res, body.error);
  const loadedAt = String((req.body || {}).at || '');
  if (loadedAt && cm.created_at !== loadedAt && cm.updated_at !== loadedAt) {
    // Conflict: keep BOTH versions — the client offers "save as a new comment".
    return res.status(409).json({
      error: 'Someone else updated this comment while you were editing. Your text is kept — choose “Keep mine” to post it as a new comment.',
      current: { body: cm.body, at: cm.updated_at || cm.created_at, user: req.user.name },
    });
  }
  const mentions = mentionIds(db, c, body.value);
  db.prepare('UPDATE case_comments SET body = ?, mentions = ?, updated_at = ? WHERE id = ?')
    .run(body.value, JSON.stringify(mentions), nowIso(), cm.id);
  notifyMentions(req, db, c, mentions, body.value);
  res.json({ ok: true, at: nowIso(), message: 'Comment updated.' });
});

const HANDOFF_KINDS = {
  send_for_approval: ['analyst', 'admin'],
  assign_department: ['analyst', 'admin'],
  ask_for_proof: ['executive', 'admin'],
  return_to_analyst: ['executive', 'admin'],
};
const HANDOFF_PLAIN = {
  send_for_approval: 'Send for approval',
  assign_department: 'Assign to department',
  ask_for_proof: 'Ask for more proof',
  return_to_analyst: 'Return to analyst',
};

router.post('/:id/handoffs', (req, res) => {
  const ctx = loadTab(req, res, 'overview', 'view');
  if (!ctx) return;
  const { db, c, role } = ctx;
  const b = req.body || {};
  const kind = String(b.kind || '');
  if (!HANDOFF_KINDS[kind]) return bad(res, 'Choose what you want to hand off.');
  if (!HANDOFF_KINDS[kind].includes(role)) {
    return denied(res, role, 'overview', `hand off with “${HANDOFF_PLAIN[kind]}”`);
  }
  const note = str(b.note, 5, 500, 'A note is required — say what the next person needs to do (min 5 characters).');
  if (note.error) return bad(res, note.error);
  let toUser = null;
  let toRole = null;
  if (b.toUserId) {
    toUser = Number(b.toUserId);
    const mem = memberOf(db, c.id, toUser);
    if (!mem) return bad(res, 'Choose someone who is on this case team.');
    if (toUser === req.user.id) return bad(res, 'Hand it to a teammate, not yourself.');
    toRole = mem.case_role;
  } else {
    toRole = { send_for_approval: 'executive', assign_department: 'department',
      ask_for_proof: 'department', return_to_analyst: 'analyst' }[kind];
    const any = db.prepare(
      'SELECT user_id FROM case_members WHERE case_id = ? AND case_role = ? LIMIT 1'
    ).get(c.id, toRole);
    if (!any) return bad(res, `This case has no ${ROLE_PLAIN[toRole]} to hand to yet.`);
    toUser = any.user_id;
  }
  const info = db.prepare(`
    INSERT INTO case_handoffs (case_id, kind, note, from_user, to_user, to_role, status, created_at)
    VALUES (?,?,?,?,?,?,'open',?)
  `).run(c.id, kind, note.value, req.user.id, toUser, toRole, nowIso());
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'handoff', toValue: HANDOFF_PLAIN[kind],
    userId: req.user.id, reason: note.value.slice(0, 120) }, {
    action: 'case.handoff.sent', entityType: 'case', entityId: c.id,
    detail: { kind, toUser } });
  const to = db.prepare('SELECT email, name FROM users WHERE id = ?').get(toUser);
  if (to) {
    db.prepare(`
      INSERT INTO email_outbox (company_id, schedule_id, recipients, subject, body, status, created_at)
      VALUES (?, NULL, ?, ?, ?, 'logged', ?)
    `).run(c.company_id, to.email, `${HANDOFF_PLAIN[kind]}: case “${c.name}”`,
      `${req.user.name} handed this to you: ${note.value}\n\n(Sample mode: logged, not sent.)`, nowIso());
  }
  res.status(201).json({ ok: true, id: Number(info.lastInsertRowid),
    message: `${HANDOFF_PLAIN[kind]} — handed over with your note. They see it in “Waiting on me”.` });
});

router.post('/:id/handoffs/:hid/close', (req, res) => {
  const ctx = loadTab(req, res, 'overview', 'view');
  if (!ctx) return;
  const { db, c, role } = ctx;
  const h = db.prepare('SELECT * FROM case_handoffs WHERE id = ? AND case_id = ?')
    .get(Number(req.params.hid), c.id);
  if (!h) return notFound(res);
  const mine = h.to_user === req.user.id || h.to_role === role;
  if (!mine && role !== 'admin') return denied(res, role, 'overview', 'close this handoff');
  if (h.status !== 'open') return bad(res, 'That handoff is already closed.');
  db.prepare("UPDATE case_handoffs SET status = 'done', closed_at = ? WHERE id = ?").run(nowIso(), h.id);
  logEventAndAudit(req, ctx, { caseId: c.id, kind: 'handoff_closed',
    toValue: HANDOFF_PLAIN[h.kind] || h.kind, userId: req.user.id, reason: h.note.slice(0, 120) }, {
    action: 'case.handoff.closed', entityType: 'case', entityId: c.id, detail: { handoffId: h.id } });
  res.json({ ok: true, message: 'Handoff marked done.' });
});

module.exports = router;
