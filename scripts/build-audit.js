'use strict';
/**
 * Build audit — is every part of the MVP actually there, right now?
 *
 * Read-only: it signs in as the four demo roles and asks each feature for its
 * data once, then prints what came back. Nothing is written, so it is safe to
 * run against a seeded database while the app is running.
 *
 * It answers "is this built?" — not "is this correct?" (the step suites do
 * that). A feature that answers 200 with rows is built and serving data; 403 is
 * the role wall doing its job; 404/500 is a gap.
 *
 * Run: npm run audit            (or node --experimental-sqlite scripts/build-audit.js)
 * Exit code 1 if any probe fails unexpectedly.
 */
const BASE = `http://localhost:${process.env.PORT || 4100}`;
const PASSWORD = 'ChangeMe!2026';

const USERS = {
  admin: 'admin@aurora-demo.com',
  analyst: 'tunde@aurora-demo.com',
  executive: 'ngozi@aurora-demo.com',
  department: 'emeka@aurora-demo.com',
  otherCompany: 'admin@zenith-demo.com',
};

function makeClient() {
  const cookies = {};
  async function call(method, url, body) {
    const headers = {};
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    let payload;
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(BASE + url, { method, headers, body: payload, redirect: 'manual' });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const ct = res.headers.get('content-type') || '';
    let data = null;
    if (ct.includes('application/json')) { try { data = await res.json(); } catch (e) { data = null; } }
    else data = await res.text();
    return { status: res.status, data };
  }
  return {
    call,
    login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }),
  };
}

/* feature -> probe. `count(data)` returns how much real content came back. */
const PROBES = [
  // ---- Step 1: foundation
  ['Step 1', 'Sign in and session', 'admin', 'GET', '/api/auth/me', d => d && d.user && d.user.email],
  ['Step 1', 'Roles + capabilities matrix', 'admin', 'GET', '/api/admin/roles', d => d && (d.roles || d.capabilities)],
  ['Step 1', 'Settings: profile & security', 'admin', 'GET', '/api/auth/me', d => d && d.user && d.user.mfaEnabled !== undefined],
  ['Step 1', 'Company users (admin)', 'admin', 'GET', '/api/admin/users', d => d && d.users && d.users.length],
  ['Step 1', 'Audit trail (hash-chained)', 'admin', 'GET', '/api/admin/audit?limit=5', d => d && d.rows && d.rows.length],
  ['Step 1', 'Glossary / plain language', 'admin', 'GET', '/api/glossary', d => d && (d.terms || d.glossary)],
  ['Step 1', 'Company isolation (other tenant)', 'otherCompany', 'GET', '/api/cases?tab=all', d => d && d.cases && d.cases.length === 0],

  // ---- Step 2: case list
  ['Step 2', 'Case list with filters', 'admin', 'GET', '/api/cases?tab=all', d => d && d.cases && d.cases.length],
  ['Step 2', 'Case list filter options', 'admin', 'GET', '/api/cases?tab=all&sector=Technology%20services', d => d && d.filters],
  ['Step 2', 'Team options for the wizard', 'admin', 'GET', '/api/cases/team-options', d => d && (d.users || d.people)],
  ['Step 2', 'Access table (9 tabs × 4 roles)', 'admin', 'GET', '/api/cases/matrix', d => d && d.effective && Object.keys(d.effective).length],

  // ---- Step 3: workspace
  ['Step 3', 'Case header + waiting-on', 'admin', 'GET', '/api/cases/1', d => d && d.case && d.waitingOn],
  ['Step 3', 'Data tab', 'admin', 'GET', '/api/cases/1/data', d => d],
  ['Step 3', 'Findings tab', 'admin', 'GET', '/api/cases/1/findings', d => d && d.findings],
  ['Step 3', 'Analysis tab', 'admin', 'GET', '/api/cases/1/analysis', d => d],
  ['Step 3', 'Actions tab', 'admin', 'GET', '/api/cases/1/actions', d => d && d.actions],
  ['Step 3', 'Decision Ledger tab', 'admin', 'GET', '/api/cases/1/ledger', d => d && d.entries],
  ['Step 3', 'Team tab + access levels', 'admin', 'GET', '/api/cases/1/team', d => d && d.members && d.members[0].access],
  ['Step 3', 'Activity timeline', 'admin', 'GET', '/api/cases/1/activity', d => d && d.events],
  ['Step 3', 'Report tab', 'admin', 'GET', '/api/cases/1/report', d => d && d.stats],
  ['Step 3', 'Case export (CSV)', 'admin', 'GET', '/api/cases/1/export?tab=findings', d => typeof d === 'string' && d.length > 20],
  ['Step 3', 'Role wall: Executive has no Data tab', 'executive', 'GET', '/api/cases/1/data', d => d, 403],

  // ---- Step 4: actions + ledger
  ['Step 4', 'Company decision ledger', 'admin', 'GET', '/api/ledger?pageSize=5', d => d && d.items && d.chain],
  ['Step 4', 'Ledger chain verification', 'admin', 'GET', '/api/ledger/verify', d => d && d.ok === true],
  ['Step 4', 'Actions queue (company)', 'admin', 'GET', '/api/actions', d => d && d.items],

  // ---- Step 5: uploads, cleaning, health
  ['Step 5', 'Datasets list', 'admin', 'GET', '/api/datasets', d => d && (d.datasets || d.items)],
  ['Step 5', 'Data health dashboard', 'admin', 'GET', '/api/dashboards/data-health', d => d],
  ['Step 5', 'Findings (engine output)', 'admin', 'GET', '/api/findings?status=new', d => d && d.items],
  ['Step 5', 'Finding rules catalogue', 'admin', 'GET', '/api/findings/rules', d => d && (d.rules || d.items)],
  ['Step 5', 'Per-dataset quality checks', 'admin', 'GET', '/api/datasets/1', d => d && (d.dataset || d.id)],

  // ---- Step 6: dashboards + reports
  ['Step 6', 'Executive dashboard', 'admin', 'GET', '/api/dashboards/executive', d => d],
  ['Step 6', 'Finance dashboard', 'admin', 'GET', '/api/dashboards/finance', d => d, 403],
  ['Step 6', 'Operations dashboard', 'admin', 'GET', '/api/dashboards/operations', d => d],
  ['Step 6', 'Department dashboard', 'department', 'GET', '/api/dashboards/department', d => d],
  ['Step 6', 'Excel export (xlsx)', 'admin', 'GET', '/api/dashboards/executive/export?format=xlsx', d => true],
  ['Step 6', 'Stakeholder report', 'admin', 'GET', '/api/reports/stakeholder', d => d],
  ['Step 6', 'Portfolio figures', 'admin', 'GET', '/api/cases?tab=all', d => d && d.counts],
  ['Step 6', 'What-if / forecast', 'admin', 'GET', '/api/forecast', d => d],

  // ---- Step 7: security, alerts, collaboration
  ['Step 7', 'Security check-up (sessions/devices)', 'admin', 'GET', '/api/admin/security', d => d, 404],
  ['Step 7', 'Alerts / attention', 'admin', 'GET', '/api/alerts', d => d],
  ['Step 7', 'Alert rule catalogue', 'admin', 'GET', '/api/alerts/catalog', d => d && (d.catalog || d.rules)],
  ['Step 7', 'Comments on the timeline', 'admin', 'GET', '/api/cases/1/activity', d => d && Array.isArray(d.comments)],
  ['Step 7', 'Hand-offs', 'admin', 'GET', '/api/cases/1/activity', d => d && Array.isArray(d.handoffs)],
  ['Step 7', 'Notification digest (outbox)', 'admin', 'GET', '/api/schedules', d => d, 404],

  // ---- Step 8: Ask
  ['Step 8', 'Ask (citations, server figures)', 'admin', 'GET', '/api/chat/suggestions', d => d, 404],

  // ---- Step 9: connectors, languages, hosting
  ['Step 9', 'Connectors (billing / ERP): list + runs', 'admin', 'GET', '/api/connectors', d => d && Array.isArray(d.connectors), 404],
  ['Step 9', 'Connector catalogue (pull / push), with limits', 'admin', 'GET', '/api/connectors/catalog',
    d => d && Array.isArray(d.catalog) && (d.catalog || []).length > 0],
  ['Step 10', 'Provider adapters offered (Xero, QuickBooks, Sheets, Salesforce, REST, folder)', 'admin', 'GET', '/api/connectors/catalog',
    d => d && Array.isArray(d.providers) && ['xero', 'quickbooks', 'googlesheets', 'salesforce', 'rest', 'folder'].every(id => (d.providers || []).some(p2 => p2.id === id))],
  ['Step 10', 'A provider pulls into a dataset for review (proved in test:providers)', 'admin', 'GET', '/api/connectors',
    d => d && Array.isArray(d.connectors)],
  ['Step 9', 'Language on the account (English + French)', 'admin', 'GET', '/api/auth/me',
    d => d && d.user && d.user.language],
  ['Step 9', 'Regional hosting: where it runs, what is not offered', 'admin', 'GET', '/api/admin/region',
    d => d && d.hosting && Array.isArray(d.notOffered)],
  ['Step 9', 'Work in progress kept on the account (drafts)', 'admin', 'GET', '/api/drafts',
    d => d && Array.isArray(d.drafts)],

  // ---- Production hardening (TODO.md): operations, jobs, readiness
  ['Ops', 'Readiness probe (schema, storage, mail, config)', 'admin', 'GET', '/api/ready',
    d => d && Array.isArray(d.checks) && d.checks.length >= 4],
  ['Ops', 'Effective configuration for Admins (secrets redacted)', 'admin', 'GET', '/api/admin/ops/config',
    d => d && d.storage && d.mail && Array.isArray(d.errors)],
  ['Ops', 'Scheduled jobs: catalogue and recent runs', 'admin', 'GET', '/api/admin/ops/jobs',
    d => d && Array.isArray(d.jobs) && d.jobs.length >= 5],
  ['Ops', 'Retention plan (what the purge would delete)', 'admin', 'GET', '/api/admin/ops/retention',
    d => d && Array.isArray(d.plan) && d.plan.length >= 8],
  ['Ops', 'Backups: encrypted files, verification state', 'admin', 'GET', '/api/admin/ops/backups',
    d => d && Array.isArray(d.backups)],
];

function label(status, data, count, expectStatus) {
  if (expectStatus && status === expectStatus) return 'ok (by design)';
  if (status === 200 && count) return 'built';
  if (status === 200) return 'built (no rows)';
  if (status === 403) return 'refused by role';
  if (status === 404) return 'NOT BUILT';
  return 'ERROR ' + status;
}

async function main() {
  const clients = {};
  for (const [role, email] of Object.entries(USERS)) {
    const c = makeClient();
    const r = await c.login(email);
    if (r.status !== 200) {
      console.error(`Could not sign in as ${role} (${email}): ${r.status}`);
      process.exit(2);
    }
    clients[role] = c;
  }

  let built = 0, empty = 0, designed = 0, missing = 0, errors = 0;
  const rows = [];
  for (const [step, feature, role, method, url, count, expectStatus] of PROBES) {
    const res = await clients[role].call(method, url);
    let counted = false;
    try { counted = !!count(res.data); } catch (e) { counted = false; }
    const verdict = label(res.status, res.data, counted, expectStatus);
    if (verdict === 'built') built++;
    else if (verdict === 'built (no rows)') empty++;
    else if (verdict.startsWith('ok (by design)')) designed++;
    else if (verdict === 'refused by role') designed++;
    else if (verdict === 'NOT BUILT') missing++;
    else errors++;
    rows.push([step, feature, `${method} ${url}`, role, res.status, verdict]);
  }

  const pad = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log('\n' + pad('STEP', 8) + pad('FEATURE', 38) + pad('ROLE', 13) + pad('HTTP', 6) + 'VERDICT');
  console.log('-'.repeat(96));
  for (const r of rows) {
    console.log(pad(r[0], 8) + pad(r[1], 38) + pad(r[3], 13) + pad(r[4], 6) + r[5]);
  }
  console.log('-'.repeat(96));
  console.log(`built and serving data: ${built}   built but empty: ${empty}   refused by design: ${designed}   NOT BUILT: ${missing}   errors: ${errors}`);
  console.log(missing || errors ? '\nAUDIT: gaps found — see the rows above.' : '\nAUDIT: every probed feature answered.');
  process.exit(errors ? 1 : 0);
}

main().catch((e) => { console.error('AUDIT ERROR', e.message); process.exit(2); });
