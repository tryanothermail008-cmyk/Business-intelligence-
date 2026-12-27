'use strict';
/** Phase 4 - Scheduled emails API: CRUD, run-now, outbox review. */
const express = require('express');
const { getDb, nowIso } = require('../db');
const { requireAuth, requireRole } = require('../rbac');
const { runSchedule, nextRun } = require('../scheduler');
const { audit } = require('../audit');

const router = express.Router();
router.use(requireAuth);

const CADENCES = ['daily', 'weekly', 'monthly'];

/** What is actually true about delivery right now, not what was true at build time. */
function deliveryInfo() {
  const cfg = require('../config').buildConfig();
  return {
    smtpConfigured: cfg.mail.delivers,
    transport: cfg.mail.transport,
    deliveryNote: cfg.mail.delivers
      ? `Messages are delivered through ${cfg.mail.transport}. A message is marked "sent" only when the transport accepted it; refusals are kept with their reason.`
      : 'No mail transport is configured in this deployment: generated emails are written to the outbox '
        + 'for review (status "logged"), never claimed as sent. Use Run now to generate one on demand.',
  };
}

function listFor(companyId) {
  const db = getDb();
  const schedules = db.prepare(`
    SELECT * FROM schedules WHERE company_id = ? ORDER BY id
  `).all(companyId);
  const outbox = db.prepare(`
    SELECT id, schedule_id, recipients, subject, status, created_at
    FROM email_outbox WHERE company_id = ? ORDER BY id DESC LIMIT 10
  `).all(companyId);
  return {
    schedules,
    outbox,
    ...deliveryInfo(),
  };
}

/**
 * Digests carry the stakeholder figures and the recipient list, so they are
 * read by Admins and Executives only. Everyone else still gets the alerts that
 * concern them from /api/alerts - this is the mail queue, not the alert feed.
 */
router.get('/', requireRole('admin', 'executive'), (req, res) => {
  const { schedules, outbox } = listFor(req.user.companyId);
  res.json(listFor(req.user.companyId));
});

router.post('/', requireRole('admin'), (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  const cadence = CADENCES.includes(b.cadence) ? b.cadence : null;
  const recipients = String(b.recipients || '').trim().slice(0, 300);
  if (!name || !cadence || !recipients) {
    return res.status(400).json({ error: 'Name, cadence and recipients are required.' });
  }
  // crude but honest email-list check: something@something.tld, comma separated
  const addrs = recipients.split(',').map(s => s.trim()).filter(Boolean);
  if (!addrs.length || addrs.some(a => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a))) {
    return res.status(400).json({ error: 'Recipients must be a comma-separated list of email addresses.' });
  }
  const db = getDb();
  const ts = nowIso();
  const info = db.prepare(`
    INSERT INTO schedules (company_id, name, cadence, recipients, format, enabled, next_run_at, created_at, created_by)
    VALUES (?, ?, ?, ?, 'stakeholder_digest', 1, ?, ?, ?)
  `).run(req.user.companyId, name, cadence, addrs.join(', '), nextRun(cadence), ts, req.user.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'schedule.created',
    entityType: 'schedule', entityId: Number(info.lastInsertRowid),
    detail: { name, cadence, recipients: addrs.length }, ip: req.ip,
  });
  res.json({ ok: true, ...listFor(req.user.companyId) });
});

router.put('/:id', requireRole('admin'), (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM schedules WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!s) return res.status(404).json({ error: 'Schedule not found.' });
  const enabled = req.body && req.body.enabled !== undefined ? (req.body.enabled ? 1 : 0) : s.enabled;
  db.prepare('UPDATE schedules SET enabled = ? WHERE id = ?').run(enabled, s.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'schedule.updated',
    entityType: 'schedule', entityId: s.id, detail: { enabled: !!enabled }, ip: req.ip,
  });
  res.json({ ok: true, ...listFor(req.user.companyId) });
});

router.delete('/:id', requireRole('admin'), (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM schedules WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!s) return res.status(404).json({ error: 'Schedule not found.' });
  db.prepare('DELETE FROM schedules WHERE id = ?').run(s.id);
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'schedule.deleted',
    entityType: 'schedule', entityId: s.id, detail: { name: s.name }, ip: req.ip,
  });
  res.json({ ok: true, ...listFor(req.user.companyId) });
});

router.post('/:id/run', requireRole('admin'), async (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM schedules WHERE id = ? AND company_id = ?')
    .get(Number(req.params.id), req.user.companyId);
  if (!s) return res.status(404).json({ error: 'Schedule not found.' });
  const result = await runSchedule(s, { manual: true });
  audit({
    companyId: req.user.companyId, userId: req.user.id, action: 'schedule.ran',
    entityType: 'schedule', entityId: s.id, detail: { outboxId: result.outboxId }, ip: req.ip,
  });
  res.json({ ok: true, result, ...listFor(req.user.companyId) });
});

module.exports = router;
