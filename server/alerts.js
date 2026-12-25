'use strict';
/**
 * Phase 4: alert rules - evaluated on the server from real state.
 * A rule fires only when its computed value crosses the configured threshold;
 * disabled rules never fire. Defaults are seeded per company on first read.
 */
const { getDb, nowIso } = require('./db');
const { dataHealth, aggregate, parseFilters, round2, memberCaseIds } = require('./metrics');

const CATALOG = [
  {
    code: 'AWAITING_APPROVAL',
    label: 'Actions awaiting approval',
    severity: 'high',
    defaultParams: { hours: 24 },
    paramsSpec: [{ key: 'hours', label: 'Older than (hours)', min: 1, max: 720 }],
    href: '#/actions',
    evaluate(db, cid, p, user) {
      const cutoff = new Date(Date.now() - (p.hours || 24) * 3600000).toISOString();
      // A department user is only told about proposals on the cases they are on;
      // everyone else sees the company queue.
      const mine = user && user.role === 'department' ? memberCaseIds(db, cid, user.id) : null;
      if (mine && !mine.length) {
        return { active: false, value: 0, display: 'nothing waiting on your cases',
          detail: 'You are not on any case yet, so there is nothing here to approve.', scopeNote: 'Limited to your cases.' };
      }
      const sql = `SELECT COUNT(*) AS n, COALESCE(SUM(expected_base), 0) AS v
        FROM actions WHERE company_id = ? AND status = 'proposed' AND proposed_at <= ?`
        + (mine ? ` AND case_id IN (${mine.map(() => '?').join(',')})` : '');
      const row = db.prepare(sql).get(cid, cutoff, ...(mine || []));
      return {
        active: row.n > 0,
        value: row.n,
        display: `${row.n} proposal(s) waiting >${p.hours}h`,
        detail: row.v > 0
          ? `Expected value ${round2(row.v)} base currency. Nothing executes without approval.`
          : 'Expected value not set on the proposal(s). Nothing executes without approval.',
        scopeNote: mine ? 'Limited to your cases.' : null,
      };
    },
  },
  {
    code: 'NEW_FINDINGS',
    label: 'New leakage findings in last 24h',
    severity: 'medium',
    defaultParams: { min: 1 },
    paramsSpec: [{ key: 'min', label: 'Minimum count', min: 1, max: 100 }],
    href: '#/findings',
    evaluate(db, cid, p, user) {
      const cutoff = new Date(Date.now() - 24 * 3600000).toISOString();
      const mine = user && user.role === 'department' ? memberCaseIds(db, cid, user.id) : null;
      if (mine && !mine.length) {
        return { active: false, value: 0, display: 'no new findings on your cases',
          detail: 'Nothing new was found on the cases you are on.', scopeNote: 'Limited to your cases.' };
      }
      const sql = `SELECT COUNT(*) AS n FROM findings
        WHERE company_id = ? AND status = 'new' AND created_at >= ?`
        + (mine ? ` AND case_id IN (${mine.map(() => '?').join(',')})` : '');
      const row = db.prepare(sql).get(cid, cutoff, ...(mine || []));
      return {
        active: row.n >= (p.min || 1),
        value: row.n,
        display: `${row.n} new finding(s) in 24h`,
        detail: 'Detection found new rule hits since yesterday.',
        scopeNote: mine ? 'Limited to your cases.' : null,
      };
    },
  },
  {
    code: 'OVERDUE_SHARE',
    label: 'Overdue share of invoicing',
    severity: 'high',
    defaultParams: { maxPct: 15 },
    paramsSpec: [{ key: 'maxPct', label: 'Max overdue % of invoiced', min: 1, max: 100 }],
    href: '#/dashboards/finance',
    evaluate(db, cid, p, user) {
      const a = aggregate(cid, parseFilters({}, user));
      const inv = a.invoicedBase || 0;
      if (inv <= 0) return { active: false, value: 0, display: 'no invoicing in range', detail: '—' };
      const pct = round2(((a.overdueBase || 0) / inv) * 100);
      return {
        active: pct > (p.maxPct || 15),
        value: pct,
        display: `${pct}% overdue (limit ${p.maxPct}%)`,
        detail: `Overdue ${round2(a.overdueBase)} of ${round2(inv)} invoiced, all periods.`,
      };
    },
  },
  {
    code: 'DATA_HEALTH',
    label: 'Data health score',
    severity: 'medium',
    defaultParams: { minScore: 80 },
    paramsSpec: [{ key: 'minScore', label: 'Minimum score', min: 1, max: 100 }],
    href: '#/dashboards/data-health',
    evaluate(db, cid, p) {
      const h = dataHealth(cid);
      if (h.insufficient) return { active: false, value: null, display: 'insufficient data', detail: '—' };
      return {
        active: h.score < (p.minScore || 80),
        value: h.score,
        display: `score ${h.score}/100 (min ${p.minScore})`,
        detail: `${h.flagged} flagged, ${h.excluded} excluded row(s).`,
      };
    },
  },
  {
    code: 'STALE_DATA',
    label: 'No fresh data import',
    severity: 'low',
    defaultParams: { days: 14 },
    paramsSpec: [{ key: 'days', label: 'Max age (days)', min: 1, max: 365 }],
    href: '#/data',
    evaluate(db, cid, p) {
      const row = db.prepare(`
        SELECT MAX(updated_at) AS last FROM datasets
        WHERE company_id = ? AND status = 'active'
      `).get(cid);
      if (!row || !row.last) return { active: false, value: null, display: 'no active dataset', detail: '—' };
      const ageDays = Math.floor((Date.now() - new Date(row.last).getTime()) / 86400000);
      return {
        active: ageDays > (p.days || 14),
        value: ageDays,
        display: `newest import ${ageDays} day(s) old (max ${p.days})`,
        detail: `Last active dataset update: ${row.last.slice(0, 10)}.`,
      };
    },
  },
];

/** Insert any missing default rules for this company. */
function ensureRules(companyId) {
  const db = getDb();
  const ts = nowIso();
  const have = new Set(db.prepare('SELECT code FROM alert_rules WHERE company_id = ?').all(companyId).map(r => r.code));
  for (const r of CATALOG) {
    if (!have.has(r.code)) {
      db.prepare(`
        INSERT OR IGNORE INTO alert_rules (company_id, code, enabled, params_json, updated_at)
        VALUES (?, ?, 1, ?, ?)
      `).run(companyId, r.code, JSON.stringify(r.defaultParams), ts);
    }
  }
}

/** Full evaluation: every catalog rule with its stored config + live value. */
function evaluateAll(companyId, user) {
  ensureRules(companyId);
  const db = getDb();
  const stored = new Map(
    db.prepare('SELECT code, enabled, params_json FROM alert_rules WHERE company_id = ?')
      .all(companyId).map(r => [r.code, r])
  );
  const rules = [];
  const active = [];
  for (const c of CATALOG) {
    const s = stored.get(c.code);
    if (!s) continue;
    let params = { ...c.defaultParams };
    try { params = { ...params, ...(JSON.parse(s.params_json) || {}) }; } catch (e) { /* keep defaults */ }
    let ev;
    try { ev = c.evaluate(db, companyId, params, user); }
    catch (e) { ev = { active: false, value: null, display: 'evaluation error', detail: e.message }; }
    const item = {
      code: c.code, label: c.label, severity: c.severity, href: c.href,
      enabled: !!s.enabled, params, paramsSpec: c.paramsSpec,
      ...ev,
    };
    rules.push(item);
    if (item.enabled && item.active) active.push(item);
  }
  return { rules, active, checkedAt: nowIso() };
}

function updateRule(companyId, code, patch, userId) {
  const c = CATALOG.find(x => x.code === code);
  if (!c) return null;
  ensureRules(companyId);
  const db = getDb();
  const row = db.prepare('SELECT * FROM alert_rules WHERE company_id = ? AND code = ?').get(companyId, code);
  if (!row) return null;
  let params = { ...c.defaultParams };
  try { params = { ...params, ...(JSON.parse(row.params_json) || {}) }; } catch (e) { /* defaults */ }
  if (patch.enabled !== undefined) params = params; // handled below
  if (patch.params && typeof patch.params === 'object') {
    for (const spec of c.paramsSpec) {
      if (patch.params[spec.key] !== undefined) {
        const v = Number(patch.params[spec.key]);
        if (!isNaN(v)) params[spec.key] = Math.max(spec.min, Math.min(spec.max, v));
      }
    }
  }
  const enabled = patch.enabled === undefined ? row.enabled : (patch.enabled ? 1 : 0);
  db.prepare('UPDATE alert_rules SET enabled = ?, params_json = ?, updated_at = ?, updated_by = ? WHERE id = ?')
    .run(enabled, JSON.stringify(params), nowIso(), userId ?? null, row.id);
  return { code, enabled: !!enabled, params };
}

function catalog() {
  return CATALOG.map(c => ({
    code: c.code, label: c.label, severity: c.severity,
    defaultParams: c.defaultParams, paramsSpec: c.paramsSpec, href: c.href,
  }));
}

module.exports = { evaluateAll, updateRule, catalog, ensureRules, CATALOG };
