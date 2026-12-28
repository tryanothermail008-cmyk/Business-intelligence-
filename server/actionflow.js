'use strict';
/**
 * Action workflow service (Phase 3).
 *
 * State machine: proposed -> approved -> in_progress -> completed
 *                                 \-> rejected (from proposed)
 *                                 \-> cancelled (while live)
 *
 * Rules enforced here (server-side, once, for API + seed):
 *  - Nothing executes without approval: only 'approved' actions can start.
 *  - Two-person rule: the proposer can never approve/reject their own action.
 *  - Department users only see/touch actions in their own business unit.
 *  - identified (finding) != approved (authorized) != recovered (actual cash):
 *    expected_value and recovered_amount are stored separately and never merged.
 *  - Every transition writes an audit entry AND a Decision Ledger entry.
 */
const { getDb, nowIso, tx } = require('./db');
const { audit } = require('./audit');
const { appendEntry } = require('./ledger');
const { fxMap, round2 } = require('./metrics');

const BASE = process.env.BASE_CURRENCY || 'NGN';
const PROPOSE_ROLES = ['admin', 'analyst', 'department'];
const APPROVE_ROLES = ['admin', 'executive'];
const WORK_ROLES = ['admin', 'analyst', 'department'];
const LIVE_STATUSES = ['proposed', 'approved', 'in_progress', 'completed'];

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function toBase(amount, currency) {
  if (amount === null || amount === undefined) return null;
  const r = fxMap()[currency || BASE];
  if (r === undefined) return null; // no sample rate -> never invent one
  return round2(amount * r);
}

/*
 * Outbound webhooks are a *side effect*, never part of the transaction: the
 * emit is queued after the commit and swallows its own errors, so a customer's
 * dead endpoint can never roll back an approval.
 */
function emitActionEvent(companyId, action, verb) {
  try {
    const webhooks = require('./webhooks');
    const event = verb === 'approve' ? 'action.approved' : verb === 'complete' ? 'action.completed' : null;
    if (event) webhooks.emit(event, companyId, { actionId: action.id, title: action.title, status: action.status });
  } catch (e) { /* never block the approval */ }
}

function actorLabel(actor) {
  return actor.name || actor.email || `user#${actor.id}`;
}

/* ---------------- permissions ---------------- */

function permsFor(action, actor) {
  const p = {
    canApprove: false, canReject: false, canStart: false,
    canComplete: false, canCancel: false, note: null,
  };
  const inScope = actor.role !== 'department'
    || (action.unit != null && action.unit === actor.businessUnit);
  if (!inScope) {
    p.note = 'This action belongs to a different business unit.';
    return p;
  }
  const isProposer = actor.id === action.proposed_by;
  const approver = APPROVE_ROLES.includes(actor.role);
  const worker = WORK_ROLES.includes(actor.role);
  const st = action.status;

  if (st === 'proposed') {
    if (approver) {
      if (isProposer) {
        p.note = 'Two-person rule: you proposed this action, so a different approver must review it.';
      } else {
        p.canApprove = true;
        p.canReject = true;
      }
    }
    if (worker || isProposer) p.canCancel = true; // withdraw before approval
  } else if (st === 'approved' || st === 'in_progress') {
    if (worker) {
      p.canStart = st === 'approved';
      p.canComplete = st === 'in_progress';
    }
    if (worker || isProposer) p.canCancel = true;
  }
  return p;
}

/* ---------------- create ---------------- */

function createAction({ companyId, actor, title, description, findingId }) {
  const db = getDb();
  if (!PROPOSE_ROLES.includes(actor.role)) {
    throw fail(403, 'Executives review and approve actions but do not propose them.');
  }
  title = String(title || '').trim();
  if (title.length < 3) throw fail(400, 'A short action title is required (min 3 characters).');
  if (title.length > 200) throw fail(400, 'Title must be 200 characters or fewer.');
  description = String(description || '').trim().slice(0, 1000) || null;

  let expected = 0;
  let currency = BASE;
  let unit = null;
  let region = null;
  let finding = null;

  if (findingId) {
    finding = db.prepare('SELECT * FROM findings WHERE id = ? AND company_id = ?')
      .get(Number(findingId), companyId);
    if (!finding) throw fail(404, 'Finding not found.');
    if (actor.role === 'department' && finding.unit !== actor.businessUnit) {
      throw fail(403, 'You can only act on findings from your own business unit.');
    }
    const live = db.prepare(`
      SELECT id FROM actions
      WHERE company_id = ? AND finding_id = ?
        AND status IN ('proposed','approved','in_progress','completed')
    `).get(companyId, finding.id);
    if (live) throw fail(409, `Finding already has a live action (#${live.id}).`);
    expected = Number(finding.value) || 0;
    currency = finding.currency || BASE;
    unit = finding.unit || null;
    region = finding.region || null;
  } else if (actor.role === 'department') {
    unit = actor.businessUnit; // standalone department actions stay unit-scoped
  }

  const expectedBase = expected > 0 ? toBase(expected, currency) : null;
  const ts = nowIso();
  const id = Number(db.prepare(`
    INSERT INTO actions (company_id, finding_id, title, description, status,
      expected_value, currency, expected_base, proposed_by, proposed_at,
      unit, region, created_at, updated_at)
    VALUES (?,?,?,?,'proposed',?,?,?,?,?,?,?,?,?)
  `).run(companyId, finding ? finding.id : null, title, description,
    expected, currency, expectedBase, actor.id, ts, unit, region, ts, ts
  ).lastInsertRowid);

  const summary = finding
    ? `Proposed "${title}" from ${finding.rule_code} finding ${finding.subject_label || ''}`.trim()
    : `Proposed "${title}"`;
  audit({
    companyId, userId: actor.id, action: 'action.created',
    entityType: 'action', entityId: id, ip: null,
    detail: { title, findingId: finding ? finding.id : null, expected, currency, unit },
  });
  appendEntry({
    companyId, actorId: actor.id, actorLabel: actorLabel(actor),
    decision: 'action.proposed', entityType: 'action', entityId: id,
    summary, amount: expected, currency, amountBase: expectedBase,
  });
  return getAction(companyId, id);
}

/* ---------------- transitions ---------------- */

const VERBS = {
  approve: { to: 'approved', perm: 'canApprove', audit: 'action.approved', decision: 'action.approved' },
  reject: { to: 'rejected', perm: 'canReject', audit: 'action.rejected', decision: 'action.rejected' },
  start: { to: 'in_progress', perm: 'canStart', audit: 'action.started', decision: 'action.started' },
  complete: { to: 'completed', perm: 'canComplete', audit: 'action.completed', decision: 'action.completed' },
  cancel: { to: 'cancelled', perm: 'canCancel', audit: 'action.cancelled', decision: 'action.cancelled' },
};

function transition(companyId, actionId, verb, actor, opts = {}) {
  const db = getDb();
  const spec = VERBS[verb];
  if (!spec) throw fail(404, 'Unknown transition.');
  const action = db.prepare('SELECT * FROM actions WHERE id = ? AND company_id = ?')
    .get(Number(actionId), companyId);
  if (!action) throw fail(404, 'Action not found.');

  const perms = permsFor(action, actor);
  if (!perms[spec.perm]) {
    throw fail(403, perms.note || {
      approve: 'Only admins and executives can approve - and never their own proposal.',
      reject: 'Only admins and executives can reject - and never their own proposal.',
      start: 'Only approved actions can be started, by an admin, analyst or the proposer.',
      complete: 'Only in-progress actions can be completed, by an admin, analyst or the proposer.',
      cancel: 'Only the proposer or an admin can cancel a live action.',
    }[verb]);
  }

  const note = opts.note ? String(opts.note).trim().slice(0, 500) : null;
  const reason = opts.reason ? String(opts.reason).trim().slice(0, 500) : null;
  const ts = nowIso();
  const sets = ['status = ?', 'updated_at = ?'];
  const params = [spec.to, ts];
  let summary;
  let amount = null;
  let currency = null;
  let amountBase = null;

  if (verb === 'approve') {
    sets.push('approved_by = ?', 'approved_at = ?', 'approval_note = ?');
    params.push(actor.id, ts, note);
    summary = `Approved "${action.title}"${note ? ` - ${note}` : ''}`;
    amount = action.expected_value; currency = action.currency; amountBase = action.expected_base;
  } else if (verb === 'reject') {
    if (!reason || reason.length < 3) throw fail(400, 'A rejection reason is required (it is audited).');
    sets.push('rejected_by = ?', 'rejected_at = ?', 'rejection_reason = ?');
    params.push(actor.id, ts, reason);
    summary = `Rejected "${action.title}" - ${reason}`;
    amount = action.expected_value; currency = action.currency; amountBase = action.expected_base;
  } else if (verb === 'start') {
    sets.push('started_by = ?', 'started_at = ?');
    params.push(actor.id, ts);
    summary = `Started work on "${action.title}" (after approval)`;
  } else if (verb === 'complete') {
    if (!note || note.length < 3) throw fail(400, 'A completion note is required (what actually happened).');
    const rec = Number(opts.recoveredAmount);
    if (!Number.isFinite(rec) || rec < 0) {
      throw fail(400, 'Enter the money actually recovered (0 if nothing was recovered).');
    }
    const recBase = rec > 0 ? toBase(rec, action.currency) : 0;
    sets.push('completed_by = ?', 'completed_at = ?', 'recovered_amount = ?',
      'recovered_currency = ?', 'recovered_base = ?', 'completion_note = ?');
    params.push(actor.id, ts, rec, action.currency, recBase, note);
    summary = rec > 0
      ? `Completed "${action.title}" - recovered ${round2(rec).toLocaleString('en-US')} ${action.currency} (${note})`
      : `Completed "${action.title}" - no cash recovered, loss prevented (${note})`;
    amount = rec; currency = action.currency; amountBase = recBase;
  } else if (verb === 'cancel') {
    if (!reason || reason.length < 3) throw fail(400, 'A cancellation reason is required (it is audited).');
    sets.push('rejected_by = ?', 'rejected_at = ?', 'rejection_reason = ?'); // reuse cols for actor/time/reason
    params.push(actor.id, ts, reason);
    summary = `Cancelled "${action.title}" - ${reason}`;
  }

  params.push(action.id, companyId);
  tx(() => {
    db.prepare(`UPDATE actions SET ${sets.join(', ')} WHERE id = ? AND company_id = ?`)
      .run(...params);
    audit({
      companyId, userId: actor.id, action: spec.audit,
      entityType: 'action', entityId: action.id, ip: null,
      detail: { title: action.title, from: action.status, to: spec.to, note, reason,
        recovered: verb === 'complete' ? Number(opts.recoveredAmount) : undefined },
    });
    appendEntry({
      companyId, actorId: actor.id, actorLabel: actorLabel(actor),
      decision: spec.decision, entityType: 'action', entityId: action.id,
      summary, amount, currency, amountBase,
    });
  });
  emitActionEvent(companyId, action, verb);
  return getAction(companyId, action.id);
}

/* ---------------- reads ---------------- */

function getAction(companyId, id) {
  const db = getDb();
  return db.prepare(`
    SELECT a.*,
      pu.name AS proposed_by_name, au.name AS approved_by_name,
      su.name AS started_by_name, cu.name AS completed_by_name,
      ru.name AS closed_by_name,
      f.rule_code AS finding_rule, f.title AS finding_title,
      f.severity AS finding_severity, f.status AS finding_status,
      f.subject_label AS finding_subject
    FROM actions a
    LEFT JOIN users pu ON pu.id = a.proposed_by
    LEFT JOIN users au ON au.id = a.approved_by
    LEFT JOIN users su ON su.id = a.started_by
    LEFT JOIN users cu ON cu.id = a.completed_by
    LEFT JOIN users ru ON ru.id = a.rejected_by
    LEFT JOIN findings f ON f.id = a.finding_id
    WHERE a.id = ? AND a.company_id = ?
  `).get(Number(id), companyId) || null;
}

function timelineFor(a) {
  const steps = [
    { step: 'Proposed', at: a.proposed_at, by: a.proposed_by_name || 'unknown', note: a.description || null },
  ];
  if (a.approved_at) steps.push({ step: 'Approved', at: a.approved_at, by: a.approved_by_name || 'unknown', note: a.approval_note });
  if (a.started_at) steps.push({ step: 'Work started', at: a.started_at, by: a.started_by_name || 'unknown', note: null });
  if (a.completed_at) steps.push({
    step: 'Completed', at: a.completed_at, by: a.completed_by_name || 'unknown',
    note: a.completion_note,
    recovered: a.recovered_amount, currency: a.recovered_currency,
  });
  if (a.rejected_at && a.status === 'rejected') {
    steps.push({ step: 'Rejected', at: a.rejected_at, by: a.closed_by_name || 'unknown', note: a.rejection_reason });
  }
  if (a.rejected_at && a.status === 'cancelled') {
    steps.push({ step: 'Cancelled', at: a.rejected_at, by: a.closed_by_name || 'unknown', note: a.rejection_reason });
  }
  return steps;
}

module.exports = { createAction, transition, getAction, permsFor, timelineFor, toBase, LIVE_STATUSES, PROPOSE_ROLES, APPROVE_ROLES, WORK_ROLES, fail };
