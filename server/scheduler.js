'use strict';
/**
 * Phase 4: scheduled digests.
 *
 * buildDigest() computes a stakeholder summary from real state (findings,
 * actions, alerts, ledger). runSchedule() hands the digest to the mail
 * transport (server/mailer.js): delivered when a transport is configured,
 * stored as 'logged' when it is not. Nothing is ever called "sent" unless a
 * transport accepted it.
 *
 * startScheduler() is a convenience for long-lived hosts. The durable path is
 * the `scheduler` job in server/jobs.js, called by cron - the timer only lives
 * while a process lives, which on a serverless host is not long.
 */
const { getDb, nowIso } = require('./db');
const { getFindingsSummary } = require('./detect');
const { evaluateAll } = require('./alerts');
const { fmtMoney, round2 } = require('./metrics');
const mailer = require('./mailer');

const BASE = process.env.BASE_CURRENCY || 'NGN';
let timer = null;

function nextRun(cadence, from = new Date()) {
  const d = new Date(from.getTime());
  if (cadence === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (cadence === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (cadence === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1);
  else d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

/** Compute the digest text from real server-side figures. */
function buildDigest(companyId) {
  const db = getDb();
  const lines = [];
  let sum = null;
  try { sum = getFindingsSummary(companyId, null); } catch (e) { sum = null; }

  const awaiting = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(expected_base), 0) AS v
    FROM actions WHERE company_id = ? AND status = 'proposed'
  `).get(companyId);
  const recovered = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(recovered_base), 0) AS v
    FROM actions WHERE company_id = ? AND status = 'completed'
  `).get(companyId);
  let alertsActive = 0;
  try {
    const ev = evaluateAll(companyId, { role: 'admin', companyId });
    alertsActive = ev.active.length;
  } catch (e) { alertsActive = 0; }
  const ledgerN = db.prepare('SELECT COUNT(*) AS n FROM ledger WHERE company_id = ?').get(companyId).n;
  const top = db.prepare(`
    SELECT title, severity, value_base FROM findings
    WHERE company_id = ? AND status = 'new' ORDER BY value_base DESC LIMIT 3
  `).all(companyId);

  lines.push('DECISION LAYER - STAKEHOLDER DIGEST');
  lines.push(`Generated ${nowIso()} (computed by code from stored rows).`);
  lines.push('');
  lines.push('OUTCOMES (kept separate - never added together)');
  if (sum) {
    lines.push(`  Identified leakage: ${fmtMoney(sum.identified, BASE)} (${sum.identifiedCount} open findings, rule-based)`);
    lines.push(`  Recovered (cash):   ${fmtMoney(recovered.v, BASE)} from ${recovered.n} completed action(s)`);
  } else {
    lines.push('  Detected data unavailable — run detection to see identified leakage.');
    lines.push(`  Recovered (cash): ${fmtMoney(recovered.v, BASE)} from ${recovered.n} completed action(s)`);
  }
  lines.push(`  Awaiting approval: ${awaiting.n} proposal(s), expected ${fmtMoney(awaiting.v, BASE)}`);
  lines.push(`  Active alerts: ${alertsActive}`);
  lines.push(`  Decision Ledger: ${ledgerN} hash-chained entries`);
  if (top.length) {
    lines.push('');
    lines.push('TOP OPEN FINDINGS');
    top.forEach((f, i) => lines.push(`  ${i + 1}. [${f.severity}] ${f.title} - ${fmtMoney(f.value_base, BASE)}`));
  }
  lines.push('');
  lines.push('Open the app for the full Stakeholder Report, Forecast and Decision Ledger.');
  return lines.join('\n');
}

/**
 * Send the digest to every recipient and stamp the schedule timing.
 * One message per address, so one bad address cannot hide the others.
 */
async function runSchedule(schedule, { manual = false } = {}) {
  const db = getDb();
  const subject = `Decision Layer digest: ${schedule.name} (${schedule.cadence})`;
  const body = buildDigest(schedule.company_id);
  const ts = nowIso();
  const addresses = String(schedule.recipients || '').split(',').map(a => a.trim()).filter(Boolean);

  const sends = [];
  for (const to of addresses) {
    // eslint-disable-next-line no-await-in-loop
    const sent = await mailer.sendMail({
      companyId: schedule.company_id,
      scheduleId: schedule.id,
      to,
      subject,
      text: body,
      kind: 'digest',
    });
    sends.push({ to, id: sent.id, status: sent.status, delivered: !!sent.delivered, error: sent.error || null });
  }

  db.prepare('UPDATE schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?')
    .run(ts, nextRun(schedule.cadence), schedule.id);

  const first = sends[0] || {};
  const delivered = sends.filter(x => x.status === 'sent').length;
  return {
    outboxId: first.id || null,
    outboxIds: sends.map(x => x.id).filter(Boolean),
    status: sends.length === 0 ? 'skipped' : (delivered === sends.length ? 'sent' : 'logged'),
    sends,
    subject,
    ranAt: ts,
    manual,
    note: delivered === sends.length && sends.length
      ? `Delivered to ${delivered} recipient(s) through ${mailer.cfg().mail.transport}.`
      : (sends.length
        ? `Stored in the outbox: ${delivered} of ${sends.length} delivered. Nothing is claimed as sent unless a transport accepted it.`
        : 'No recipients on this schedule, so nothing was generated.'),
  };
}

/** Due schedules across all companies (used by the timer, jobs and tests). */
async function tick(now = new Date()) {
  const db = getDb();
  const due = db.prepare(`
    SELECT * FROM schedules
    WHERE enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)
  `).all(now.toISOString());
  const results = [];
  for (const s of due) {
    try { results.push(await runSchedule(s)); }
    catch (e) { console.error('[scheduler]', s.id, e.message); }
  }
  return results;
}

function startScheduler() {
  if (timer) return;
  timer = setInterval(() => { tick().catch((e) => console.error('[scheduler]', e.message)); }, 60000);
  if (timer.unref) timer.unref();
  // Catch up once at boot (harmless when nothing is due).
  tick().catch((e) => console.error('[scheduler]', e.message));
}

function stopScheduler() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = { buildDigest, runSchedule, tick, startScheduler, stopScheduler, nextRun };
