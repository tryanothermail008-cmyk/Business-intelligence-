'use strict';
/**
 * Scheduled-job endpoints.
 *
 * Two ways in, both explicit:
 *   - a scheduler (Vercel cron, systemd timer, plain cron + curl) presents
 *     `Authorization: Bearer <CRON_SECRET>`; it is not a user and has no session;
 *   - a signed-in Admin presses "Run now" in the UI.
 * Anything else is 401. The secret is compared in constant time and the
 * endpoint is the only thing CRON_SECRET can do.
 */
const express = require('express');
const crypto = require('crypto');
const { runJob, recentRuns, jobNames, catalogue } = require('../jobs');
const { buildConfig } = require('../config');
const { audit } = require('../audit');

const router = express.Router();

function tokenMatches(provided, expected) {
  if (!expected || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function authorise(req, res, next) {
  const cfg = buildConfig();
  const header = String(req.headers.authorization || '');
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (bearer && tokenMatches(bearer, cfg.jobs.cronSecret)) {
    req.jobTrigger = 'cron';
    req.jobActor = 'cron';
    return next();
  }
  if (req.user && req.user.role === 'admin') {
    req.jobTrigger = 'manual';
    req.jobActor = `user:${req.user.id}`;
    req.jobActorUser = req.user;
    return next();
  }
  if (req.user) {
    return res.status(403).json({ error: 'Only an Admin can run scheduled jobs.' });
  }
  return res.status(401).json({
    error: 'This endpoint needs either a signed-in Admin session or "Authorization: Bearer <CRON_SECRET>".',
  });
}

router.use(authorise);

router.get('/', (req, res) => {
  res.json({
    jobs: catalogue(),
    recent: recentRuns(20),
    scheduler: 'Configure a platform cron (see vercel.json) or a systemd timer to POST these endpoints with the CRON_SECRET bearer token.',
  });
});

router.get('/:name', (req, res) => {
  if (!jobNames().includes(req.params.name)) {
    return res.status(404).json({ error: `Unknown job. Known jobs: ${jobNames().join(', ')}` });
  }
  res.json({ job: req.params.name, recent: recentRuns(10, req.params.name) });
});

async function runner(req, res) {
  const name = req.params.name;
  const options = {
    dryRun: String(req.query.dryRun || (req.body && req.body.dryRun) || '') === 'true',
    days: req.query.days ? parseInt(req.query.days, 10) : undefined,
    trigger: req.jobTrigger,
    actor: req.jobActorUser || null,
    companyId: req.jobActorUser ? req.jobActorUser.companyId : undefined,
  };
  const out = await runJob(name, { trigger: req.jobTrigger, actor: req.jobActor, options });
  if (out.status === 404) return res.status(404).json({ error: out.error });
  if (req.jobActorUser) {
    audit({
      companyId: req.jobActorUser.companyId, userId: req.jobActorUser.id, action: 'admin.job.run',
      entityType: 'job', entityId: out.runId || null, ip: req.ip, detail: { job: name, status: out.status, trigger: req.jobTrigger },
    });
  }
  res.status(out.ok ? 200 : 500).json(out);
}

// Crons issue GET; humans and scripts mostly POST. Both do the same thing.
router.get('/:name/run', runner);
router.post('/:name/run', runner);

module.exports = router;
