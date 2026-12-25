'use strict';
/**
 * Case layer core (build steps 2-4): membership, per-case roles, stage
 * machine, waiting-on-me, stats and plain-language banners.
 *
 * Access is ALWAYS enforced here on the server: no membership -> the case
 * does not exist for that user (404, no existence leak). Levels come from
 * the editable access table (rbac.caseAccessLevel), never from the client.
 */
const { CASE_TABS, LEVEL_OPS, caseAccessLevel } = require('./rbac');

const STAGES = ['Draft', 'Data ready', 'Findings', 'Action proposed', 'Approval', 'In progress', 'Money received', 'Closed'];

// Who advances OUT of each stage: the person responsible for that step.
const STAGE_RESPONSIBLE = {
  'Draft': 'analyst',
  'Data ready': 'analyst',
  'Findings': 'analyst',
  'Action proposed': 'executive',
  'Approval': 'executive',
  'In progress': 'department',
  'Money received': 'executive',
  'Closed': null,
};

const STAGE_FORWARD = {
  'Draft': 'Data ready',
  'Data ready': 'Findings',
  'Findings': 'Action proposed',
  'Action proposed': 'Approval',
  'Approval': 'In progress',
  'In progress': 'Money received',
  'Money received': 'Closed',
};

const STAGE_BACK = {};
for (const [a, b] of Object.entries(STAGE_FORWARD)) STAGE_BACK[b] = a;

const SAMPLE_LABEL = 'SAMPLE: based on public company reports, not verified findings';

function getCase(db, id) {
  return db.prepare('SELECT * FROM cases WHERE id = ?').get(Number(id));
}

function memberOf(db, caseId, userId) {
  return db.prepare('SELECT * FROM case_members WHERE case_id = ? AND user_id = ?')
    .get(Number(caseId), Number(userId));
}

/** The user's role on this case: explicit membership, else system admin. */
function caseRoleFor(db, c, user) {
  const m = memberOf(db, c.id, user.id);
  if (m) return m.case_role;
  if (user.role === 'admin') return 'admin';
  return null;
}

/** Case ids the user may see at all (members + system admins). */
function visibleCaseIds(db, user) {
  if (user.role === 'admin') {
    return db.prepare('SELECT id FROM cases WHERE company_id = ?').all(user.companyId).map(r => r.id);
  }
  return db.prepare(
    'SELECT case_id FROM case_members WHERE user_id = ?'
  ).all(user.id).map(r => r.case_id);
}

/** Access level for a tab, from the (editable) access table. 'none' hides the tab. */
function tabLevel(db, c, user, tab, role) {
  if (role === undefined) role = caseRoleFor(db, c, user);
  if (!role) return 'none';
  return caseAccessLevel(c.company_id, tab, role);
}

function levelOps(level) {
  return LEVEL_OPS[level] || [];
}

function canTab(db, c, user, tab, op, role) {
  if (role === undefined) role = caseRoleFor(db, c, user);
  return levelOps(tabLevel(db, c, user, tab, role)).includes(op);
}

function logCaseEvent(db, { caseId, kind, fromValue = null, toValue = null, reason = null, userId = null, unit = null }) {
  db.prepare(`
    INSERT INTO case_events (case_id, kind, from_value, to_value, reason, user_id, unit, at)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(Number(caseId), kind, fromValue, toValue, reason, userId, unit, new Date().toISOString());
}

function memberUnit(db, caseId, userId) {
  const m = memberOf(db, caseId, userId);
  return m ? m.business_unit || null : null;
}

function caseStats(db, c) {
  const found = db.prepare(
    `SELECT COALESCE(SUM(COALESCE(value_base, value)), 0) AS v,
            COUNT(*) AS n
     FROM findings WHERE case_id = ? AND status = 'new'`
  ).get(c.id);
  const approved = db.prepare(
    `SELECT COALESCE(SUM(expected_value), 0) AS v FROM actions
     WHERE case_id = ? AND status IN ('approved','in_progress','completed')`
  ).get(c.id).v;
  const proposed = db.prepare(
    `SELECT COUNT(*) AS n FROM actions WHERE case_id = ? AND status = 'proposed'`
  ).get(c.id).n;
  const received = db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS v FROM ledger
     WHERE case_id = ? AND decision = 'received_verified'`
  ).get(c.id).v;
  return {
    found: found.v,
    openFindings: found.n,
    approved,
    proposed,
    received,
  };
}

function handoffReason(h) {
  const kind = {
    send_for_approval: 'Send for approval',
    assign_department: 'Assigned to your unit',
    ask_for_proof: 'Proof needed',
    return_to_analyst: 'Returned to you by the reviewer',
  }[h.kind] || 'Handoff';
  const note = String(h.note || '').slice(0, 90);
  return `${kind}: ${note}`;
}

/**
 * "Waiting on me" for THIS user on THIS case, in priority order:
 * handoff -> approval -> own-unit work -> the stage step they own.
 */
function computeWaiting(db, c, user, role) {
  if (!role) return { waiting: false };
  const h = db.prepare(
    `SELECT * FROM case_handoffs
     WHERE case_id = ? AND status = 'open' AND (to_user = ? OR to_role = ?)
     ORDER BY id DESC LIMIT 1`
  ).get(c.id, user.id, role);
  if (h) return { waiting: true, kind: 'handoff', reason: handoffReason(h) };

  if (role === 'executive') {
    const n = db.prepare(
      `SELECT COUNT(*) AS n FROM actions WHERE case_id = ? AND status = 'proposed'`
    ).get(c.id).n;
    if (n > 0) {
      return { waiting: true, kind: 'approval', reason: `${n} action${n === 1 ? '' : 's'} waiting for your approval` };
    }
  }

  if (role === 'department') {
    const unit = memberUnit(db, c.id, user.id);
    const n = db.prepare(
      `SELECT COUNT(*) AS n FROM actions
       WHERE case_id = ? AND status IN ('approved','in_progress')
         AND (unit IS NULL OR unit = ?)`
    ).get(c.id, unit).n;
    if (n > 0) {
      return { waiting: true, kind: 'task', reason: `${n} task${n === 1 ? '' : 's'} ready for your unit` };
    }
  }

  const resp = STAGE_RESPONSIBLE[c.stage];
  if (resp && resp === role) {
    return {
      waiting: true, kind: 'stage',
      reason: `This case is at “${c.stage}” — it is your step to move it forward`,
    };
  }
  return { waiting: false };
}

const ROLE_PLAIN = {
  admin: 'Admin', analyst: 'Analyst', executive: 'Executive', department: 'Department user',
};

function stageInfo(db, c, user, role) {
  const next = STAGE_FORWARD[c.stage] || null;
  const back = STAGE_BACK[c.stage] || null;
  const responsibleRole = STAGE_RESPONSIBLE[c.stage];
  let responsibleName = null;
  if (responsibleRole) {
    const m = db.prepare(
      `SELECT u.name FROM case_members cm JOIN users u ON u.id = cm.user_id
       WHERE cm.case_id = ? AND cm.case_role = ? ORDER BY cm.id ASC LIMIT 1`
    ).get(c.id, responsibleRole);
    responsibleName = m ? m.name : null;
  }
  const canAdvance = !!next && role !== null && (role === responsibleRole || role === 'admin') && c.stage !== 'Closed';
  const canBack = !!back && (role === 'admin' || role === 'analyst') && c.stage !== 'Draft';
  return {
    current: c.stage,
    next,
    back,
    responsibleRole,
    responsibleRolePlain: responsibleRole ? ROLE_PLAIN[responsibleRole] : null,
    responsibleName,
    canAdvance,
    canBack,
  };
}

/**
 * "Who is waiting on whom" — one plain-language list per case, computed here
 * so the screen never has to guess. Each item says who the case is waiting on,
 * what they need to do, and since when.
 */
function waitingOnList(db, c, si) {
  const out = [];
  if (si.next) {
    const who = si.responsibleName || (si.responsibleRolePlain ? 'an ' + si.responsibleRolePlain : 'someone');
    const lastChange = db.prepare(
      `SELECT at FROM case_events WHERE case_id = ? AND kind = 'stage_change' ORDER BY id DESC LIMIT 1`
    ).get(c.id);
    out.push({
      who,
      whoRole: si.responsibleRolePlain || null,
      what: `move the case from “${c.stage}” to “${si.next}”`,
      since: lastChange ? lastChange.at : c.updated_at,
      kind: 'stage',
    });
  }
  // Open handoffs: one person is waiting for another.
  const handoffs = db.prepare(`
    SELECT h.kind, h.note, h.created_at, h.to_role, tu.name AS to_name
    FROM case_handoffs h LEFT JOIN users tu ON tu.id = h.to_user
    WHERE h.case_id = ? AND h.status = 'open' ORDER BY h.id
  `).all(c.id);
  for (const h of handoffs) {
    out.push({
      who: h.to_name || (h.to_role ? 'a ' + (ROLE_PLAIN[h.to_role] || h.to_role) : 'the team'),
      whoRole: h.to_role ? ROLE_PLAIN[h.to_role] || h.to_role : null,
      what: h.note,
      since: h.created_at,
      kind: 'handoff',
    });
  }
  // Actions proposed and waiting for an approval that the proposer cannot give.
  const proposed = db.prepare(`
    SELECT a.title, a.proposed_at, a.unit, u.name AS proposer
    FROM actions a LEFT JOIN users u ON u.id = a.proposed_by
    WHERE a.case_id = ? AND a.status = 'proposed' ORDER BY a.id
  `).all(c.id);
  if (proposed.length) {
    const execs = db.prepare(`
      SELECT u.name FROM case_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.case_id = ? AND cm.case_role = 'executive' ORDER BY cm.id
    `).all(c.id).map(r => r.name);
    for (const a of proposed) {
      out.push({
        who: execs.length ? execs.join(' or ') : 'an Executive on this case',
        whoRole: 'Executive',
        what: `approve “${a.title}”${a.proposer ? ` (proposed by ${a.proposer})` : ''}`,
        since: a.proposed_at,
        kind: 'approval',
      });
    }
  }
  // Money confirmed as received by one person still needs a different person.
  const lastReceived = db.prepare(
    `SELECT actor_id, actor_label, ts, amount, currency FROM ledger
     WHERE case_id = ? AND decision = 'received' ORDER BY id DESC LIMIT 1`
  ).get(c.id);
  const verified = lastReceived ? db.prepare(
    `SELECT id FROM ledger WHERE case_id = ? AND decision = 'received_verified' AND id > (
       SELECT id FROM ledger WHERE case_id = ? AND decision = 'received' ORDER BY id DESC LIMIT 1
     ) LIMIT 1`
  ).get(c.id, c.id) : null;
  if (lastReceived && !verified) {
    out.push({
      who: 'someone other than ' + (lastReceived.actor_label || 'the person who confirmed'),
      whoRole: null,
      what: 'confirm the proof so the money counts as received',
      since: lastReceived.ts,
      kind: 'second_check',
    });
  }
  return out;
}

/** Role banner: what this person sees, and what is hidden. */
function bannerFor(role) {
  switch (role) {
    case 'admin':
      return 'You are viewing as Admin: team, data sources, rules and history. Money approvals still need an Executive on this case.';
    case 'analyst':
      return 'You are viewing as Analyst: full detail with source rows, charts, forecasts, drafts and all comments.';
    case 'executive':
      return 'You are viewing as Executive: decision view — money at risk, stage, top points and approvals. Raw data stays hidden until you open a finding’s evidence.';
    case 'department':
      return 'You are viewing as Department user: your unit’s items, what is due and what proof is needed. Other units’ names and amounts are hidden.';
    default:
      return '';
  }
}

/** Department users only see their own unit's items (company-wide items included). */
function deptFilter(role, unit) {
  if (role !== 'department') return { clause: '', params: [] };
  return { clause: ' AND (unit IS NULL OR unit = ?)', params: [unit || ''] };
}

module.exports = {
  STAGES, STAGE_RESPONSIBLE, STAGE_FORWARD, STAGE_BACK, SAMPLE_LABEL, ROLE_PLAIN,
  getCase, memberOf, caseRoleFor, visibleCaseIds, tabLevel, levelOps, canTab,
  logCaseEvent, memberUnit, caseStats, computeWaiting, stageInfo, bannerFor, deptFilter,
  waitingOnList,
};
