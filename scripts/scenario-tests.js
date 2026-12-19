#!/usr/bin/env node
'use strict';
/**
 * Scenario tests — the three reported company scenarios plus persona access.
 * Runs against a LIVE server seeded by `npm run seed`. Groups A-D are
 * read-only; group E (cases) writes only to a throwaway case it creates
 * plus idempotent checks on the sample cases — reseed before preview.
 *
 *   node scripts/scenario-tests.js [baseUrl]     # default http://localhost:4100
 *
 * Every figure asserted here is computed by the server from the seeded
 * filing rows — the tests never invent a number, they only check the
 * server's own output against the published figures (with tolerances).
 */
const BASE = process.argv[2] || 'http://localhost:4100';

let pass = 0;
let fail = 0;
const failed = [];

function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  \u2713 ' + label); }
  else { fail++; failed.push(label); console.log('  \u2717 ' + label + (extra !== undefined ? ' \u2014 ' + extra : '')); }
}
function near(v, target, tol, label) {
  ok(v != null && Number.isFinite(Number(v)) && Math.abs(Number(v) - target) <= tol,
    label, `got ${v}, want ${target} \u00b1${tol}`);
}

/* cookie-aware fetch (same pattern as verify-security) */
async function api(jar, method, url, body) {
  const h = {};
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  if (ck) h.Cookie = ck;
  let payload;
  if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + url, { method, headers: h, body: payload, redirect: 'manual' });
  const setc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of setc) {
    const kv = c.split(';')[0];
    const i = kv.indexOf('=');
    jar[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : null;
  return { status: res.status, data };
}

async function login(email) {
  const jar = {};
  const r = await api(jar, 'POST', '/api/auth/login', { email, password: 'ChangeMe!2026' });
  if (r.status !== 200 || !r.data || r.data.ok === false || r.data.mfaRequired) {
    throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.data || {}).slice(0, 160)}`);
  }
  return jar;
}

function deepFind(obj, key, out = []) {
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === key) out.push(v);
      deepFind(v, key, out);
    }
  }
  return out;
}

async function main() {
  /* health first — fail fast if the server is down */
  const h = await fetch(BASE + '/api/health').then(r => r.json()).catch(e => null);
  if (!h) { console.error('Server not reachable at ' + BASE); process.exit(2); }

  const admin = await login('admin@aurora-demo.com');
  const analyst = await login('analyst@aurora-demo.com');
  const exec = await login('exec@aurora-demo.com');
  const dept = await login('ops@aurora-demo.com');

  /* ============ A. CWG Plc ============ */
  console.log('\nA. CWG Plc \u2014 revenue vs cash, billing lag, thin provisions');
  const list = (await api(admin, 'GET', '/api/screening')).data;
  ok(list && Array.isArray(list.entities), 'A1 screening list loads');
  const cwg = (list.entities || []).find(e => e.entity === 'CWG Plc');
  ok(!!cwg, 'A2 CWG Plc is screened', JSON.stringify((list.entities || []).map(e => e.entity)));

  const cw = (await api(admin, 'GET', '/api/screening/' + encodeURIComponent('CWG Plc'))).data;
  const cwCodes = new Set((cw.findings || []).map(f => f.rule_code));
  ok(cwCodes.has('REVENUE_CASH_DIVERGENCE'), 'A3 revenue up + operating cash flow down flagged');
  ok(cwCodes.has('UNBILLED_CONTRACT_ASSETS'), 'A4 billing lag on contract assets flagged');
  ok(cwCodes.has('THIN_CREDIT_PROVISION'), 'A5 thin credit provision flagged');
  near(cw.derived && cw.derived.moneyAtRisk, 19.9e9, 1, 'A6 money at risk = 8.3bn receivables + 11.6bn contract assets = 19.9bn');
  ok(cw.derived && cw.derived.growthTiedUpPct >= 66 && cw.derived.growthTiedUpPct <= 68,
    'A7 ~67% of the revenue increase sits in receivables/contract assets', `got ${cw.derived && cw.derived.growthTiedUpPct}`);

  const diverg = (cw.findings || []).find(f => f.rule_code === 'REVENUE_CASH_DIVERGENCE');
  ok(diverg && (diverg.evidence || []).some(ev => String(ev.label).includes('Technext24')),
    'A8 revenue-vs-cash flag cites its source (Technext24 audited accounts)',
    diverg && JSON.stringify((diverg.evidence || []).map(e => e.label)));

  const thin = (cw.findings || []).find(f => f.rule_code === 'THIN_CREDIT_PROVISION');
  near(thin && thin.value_base, 8.0704e9, 1e6, 'A9 uncovered value = receivables \u2212 provisions (\u2248\u20a68.07bn at ~0.9% coverage)');

  /* each flag links to its source line via the finding detail */
  if (diverg) {
    const det = (await api(admin, 'GET', '/api/findings/' + diverg.id)).data;
    ok(det && det.rule && det.rule.code === 'REVENUE_CASH_DIVERGENCE',
      'A10 finding detail renders its rule ("How the rule works")');
    ok(det && Array.isArray(det.evidence) && det.evidence.length > 0
      && det.evidence[0].row && det.evidence[0].row.source,
      'A11 evidence rows carry the source column',
      det && JSON.stringify((det.evidence || []).slice(0, 1).map(e => e.row && e.row.source)));
  }

  /* identified stays separate from recovered \u2014 screening never touches the ledger */
  const rep = (await api(admin, 'GET', '/api/reports/stakeholder')).data;
  const recoveredVals = deepFind(rep, 'recovered').filter(v => typeof v === 'number');
  const recovered = recoveredVals.find(v => Math.abs(v - 31534846.35) <= 0.01);
  near(recovered, 31534846.35, 0.01, 'A12 recovered cash unchanged by screening (\u20a631,534,846.35)');
  const led = (await api(admin, 'GET', '/api/ledger')).data;
  ok(led && led.chain && led.chain.ok !== false, 'A13 decision-ledger chain still verifies');
  const screenCodes = ['REVENUE_CASH_DIVERGENCE', 'UNBILLED_CONTRACT_ASSETS', 'THIN_CREDIT_PROVISION'];
  ok(led && (led.items || []).every(it => !screenCodes.some(c => String(it.summary || '').includes(c))),
    'A14 no ledger entry was created by screening (identified \u2260 recovered)');

  /* ============ B. SCOA Nigeria ============ */
  console.log('\nB. SCOA Nigeria \u2014 highest collection risk of the three');
  const ranked = (list.entities || []).filter(e => e.derived.riskScore != null);
  ok(ranked.length >= 3, 'B1 three scored entities', `got ${ranked.length}`);
  ok(ranked[0] && ranked[0].entity === 'SCOA Nigeria' && ranked[0].rank === 1,
    'B2 SCOA ranks #1 on collection risk',
    ranked[0] && `${ranked[0].entity} (${ranked[0].derived.riskScore})`);

  const sc = (await api(admin, 'GET', '/api/screening/' + encodeURIComponent('SCOA Nigeria'))).data;
  near(sc.derived.dsoDays, 500, 3, 'B3 days sales outstanding \u2248 500 days (\u22481 year of revenue in receivables)');
  near(sc.derived.leverage, 11.5, 0.2, 'B4 liabilities \u2248 11.5x equity');
  ok(sc.derived.receivablesYoyPct >= 1000, 'B5 receivables grew \u226510x year on year', `got ${sc.derived.receivablesYoyPct}%`);

  const scCodes = new Set((sc.findings || []).map(f => f.rule_code));
  ok(scCodes.has('FINANCE_COST_ANOMALY'), 'B6 zero finance costs on \u20a612bn borrowings flagged');
  ok(scCodes.has('LEVERAGE_SPIKE'), 'B7 leverage spike flagged');
  ok(scCodes.has('RECEIVABLES_MIX_UNCLEAR'), 'B8 "trade and other" without a trade-only breakdown flagged (caveat, not assumed)');
  ok(scCodes.has('SOURCE_AUDIT_CONFLICT'), 'B9 audit-status conflict between sources flagged (needs NGX-filing confirmation)');
  const valueConflicts = (sc.findings || []).filter(f => f.rule_code === 'SOURCE_VALUE_CONFLICT');
  ok(valueConflicts.length >= 1, 'B10 at least one source-value conflict flagged', `got ${valueConflicts.length}`);
  ok(scCodes.has('RECEIVABLES_SPIKE'), 'B11 receivables spike flagged');
  const mix = (sc.metricTable || []).some(r => r.metric === 'trade_and_other_receivables')
    && !(sc.metricTable || []).some(r => r.metric === 'trade_receivables');
  ok(mix, 'B12 source lines show trade-and-other only \u2014 breakdown requested, nothing assumed');
  const auditF = (sc.findings || []).find(f => f.rule_code === 'SOURCE_AUDIT_CONFLICT');
  ok(auditF && /audited|unaudited|audit/i.test((auditF.explanation || '') + (auditF.title || '')),
    'B13 audit conflict explains audited vs unaudited');

  /* ============ C. Transcorp / Transcorp Power ============ */
  console.log('\nC. Transcorp Power \u2014 receivables, provisions, counterparty concentration');
  const tp = (await api(admin, 'GET', '/api/screening/' + encodeURIComponent('Transcorp Power'))).data;
  const tpSpike = (tp.findings || []).find(f => f.rule_code === 'RECEIVABLES_SPIKE');
  near(tpSpike && tpSpike.value_base, 170e9, 1e9, 'C1 receivables increase \u2248 \u20a6170bn (+57%) flagged as the spike value');
  const tpThin = (tp.findings || []).find(f => f.rule_code === 'THIN_CREDIT_PROVISION');
  near(tpThin && tpThin.value_base, 445.23e9, 1e9, 'C2 provisions cover only ~5% \u2014 uncovered \u2248 \u20a6445bn flagged');
  const conc = (tp.findings || []).find(f => f.rule_code === 'COUNTERPARTY_CONCENTRATION');
  near(conc && conc.value_base, 418.5e9, 1e9, 'C3 counterparty exposure \u2248 \u20a6418.5bn of \u20a6432.15bn flagged');
  const totalRow = (tp.metricTable || []).find(r => r.period === '9M2025' && r.metric === 'total_receivables_and_related');
  ok(conc && totalRow && totalRow.value && (conc.value_base / totalRow.value) >= 0.90,
    'C4 concentration share \u2265 90% of the invoice book',
    totalRow && `${((conc.value_base / totalRow.value) * 100).toFixed(1)}%`);

  const sc4 = (await api(admin, 'GET',
    `/api/screening/${encodeURIComponent('Transcorp Power')}/scenarios?slipMonths=12&lossPct=10`)).data;
  const slip = sc4.scenarios && sc4.scenarios.slip;
  ok(slip && slip.monthsRevenueInArrears >= 13 && slip.monthsRevenueInArrears <= 15,
    'C5 "collection slips 12 months" \u2192 ~14 months of revenue tied up', slip && slip.monthsRevenueInArrears);
  const loss = sc4.scenarios && sc4.scenarios.loss;
  near(loss && loss.uncovered, 23.679e9, 23.679e9 * 0.01, 'C6 "10% never collected" \u2192 uncovered \u2248 \u20a623.7bn after provisions');
  const settle = sc4.scenarios && sc4.scenarios.settlement;
  ok(settle && settle.reconciledAndSigned === true, 'C7 signed-off reconciliations recognised (signed = yes)');
  ok(settle && settle.cashReceived === 0,
    'C8 settlement cash still 0 \u2014 signed is NOT cash', settle && settle.cashReceived);
  near(settle && settle.unrecognisedInterest, 72.2e9, 1e6,
    'C9 unrecognised interest \u2248 \u20a672.2bn reported separately');
  near(sc4.scenarios && sc4.scenarios.exposure, 468.39e9, 1e6,
    'C10 exposure = signed receivables only \u2014 unrecognised interest NOT added');
  const tpVC = (tp.findings || []).filter(f => f.rule_code === 'SOURCE_VALUE_CONFLICT');
  ok(tpVC.length >= 2, 'C11 conflicting sources on provisions and operating cash flow flagged', `got ${tpVC.length}`);
  const vcText = tpVC.map(f => (f.title || '') + ' ' + (f.explanation || '') + ' ' + (f.subject_key || '')).join(' | ');
  ok(/provision/i.test(vcText), 'C12 provisions conflict present');
  ok(/operating_cash_flow|operating cash|cash flow/i.test(vcText), 'C13 operating-cash-flow conflict present');

  const tg = (list.entities || []).find(e => e.entity === 'Transcorp Group');
  ok(tg && tg.derived.riskScore == null && tg.rank == null,
    'C14 Transcorp Group shows \u2014 (not enough components to score, no fabricated number)',
    tg && `score ${tg.derived.riskScore}`);

  /* ============ D. Persona access ============ */
  console.log('\nD. Persona access \u2014 server-enforced, matching the role matrix');
  const matrix = (await api(admin, 'GET', '/api/admin/roles')).data;
  ok(matrix && Array.isArray(matrix.roles) && matrix.roles.length === 4,
    'D1 /api/admin/roles returns the 4-role matrix');
  ok(matrix && Array.isArray(matrix.capabilities) && matrix.capabilities.length >= 25,
    'D2 capability catalogue exposed', matrix && String(matrix.capabilities && matrix.capabilities.length));

  const meA = (await api(admin, 'GET', '/api/auth/me')).data;
  const meN = (await api(analyst, 'GET', '/api/auth/me')).data;
  const meE = (await api(exec, 'GET', '/api/auth/me')).data;
  const meD = (await api(dept, 'GET', '/api/auth/me')).data;

  const cap = (me, id) => me && me.access && me.access.capabilities[id] && me.access.capabilities[id].granted;
  ok(cap(meA, 'manage_users') === true && cap(meA, 'view_screening') === true,
    'D3 admin: users + screening granted');
  ok(cap(meN, 'view_screening') === true && cap(meN, 'view_data') === true
    && cap(meN, 'approve_actions') === false && cap(meN, 'propose_actions') === true,
    'D4 analyst: screening + data + propose granted, approve denied');
  ok(cap(meE, 'view_screening') === false && cap(meE, 'view_data') === false
    && cap(meE, 'view_ledger') === true && cap(meE, 'approve_actions') === true
    && cap(meE, 'propose_actions') === false,
    'D5 executive: approve + ledger granted, screening/data/propose denied');
  ok(cap(meD, 'view_findings') === true && cap(meD, 'view_screening') === false
    && cap(meD, 'view_ledger') === false && cap(meD, 'propose_actions') === true
    && cap(meD, 'approve_actions') === false,
    'D6 department: own-area view + propose granted, screening/ledger/approve denied');

  /* every /me access flag must equal the matrix (single source of truth) */
  const byRole = { admin: meA, analyst: meN, executive: meE, department: meD };
  let mismatch = [];
  for (const c of (matrix.capabilities || [])) {
    for (const [role, me] of Object.entries(byRole)) {
      const granted = me.access.capabilities[c.id] && me.access.capabilities[c.id].granted;
      if (granted !== c.roles[role]) mismatch.push(`${role}:${c.id}(${granted} vs ${c.roles[role]})`);
    }
  }
  ok(mismatch.length === 0, 'D7 /me access map matches the server role matrix exactly',
    mismatch.slice(0, 5).join(', '));

  /* hard 403s (not hidden menus) */
  const eRun = await api(exec, 'POST', '/api/screening/run', {});
  ok(eRun.status === 403, 'D8 executive POST /api/screening/run → 403', eRun.status);
  const eData = await api(exec, 'GET', '/api/datasets');
  ok(eData.status === 403, 'D9 executive GET /api/datasets → 403', eData.status);
  const eUp = await api(exec, 'POST', '/api/datasets/upload', {});
  ok(eUp.status === 403, 'D10 executive POST upload → 403', eUp.status);
  const dScr = await api(dept, 'GET', '/api/screening');
  ok(dScr.status === 403, 'D11 department GET /api/screening → 403', dScr.status);
  const dLed = await api(dept, 'GET', '/api/ledger');
  ok(dLed.status === 403, 'D12 department GET /api/ledger → 403', dLed.status);
  const dRule = await api(dept, 'PUT', '/api/findings/rules/INV-1073', { thresholds: {} });
  ok(dRule.status === 403, 'D13 department PUT rules → 403', dRule.status);
  const nScr = await api(analyst, 'GET', '/api/screening');
  ok(nScr.status === 200, 'D14 analyst GET /api/screening → 200', nScr.status);

  /* dashboards reflect the role with a server-computed scope note */
  const eDash = await api(exec, 'GET', '/api/dashboards/executive');
  ok(eDash.status === 200 && eDash.data && typeof eDash.data.scopeNote === 'string'
    && eDash.data.scopeNote.includes('Company-wide'),
    'D15 executive dashboard carries a server scope note',
    eDash.data && eDash.data.scopeNote);
  const dDash = await api(dept, 'GET', '/api/dashboards/department');
  ok(dDash.status === 200 && dDash.data && typeof dDash.data.scopeNote === 'string'
    && dDash.data.scopeNote.includes('Role-based scope'),
    'D16 department dashboard carries a server scope note',
    dDash.data && dDash.data.scopeNote);

  /* search never offers a page the role cannot open */
  const eSearch = (await api(exec, 'GET', '/api/search?q=data')).data;
  ok(eSearch && !(eSearch.results || []).some(r => r.href === '#/data'),
    'D17 executive search does not offer the Data page');
  const nSearch = (await api(analyst, 'GET', '/api/search?q=screening')).data;
  ok(nSearch && (nSearch.results || []).some(r => r.href === '#/screening'),
    'D18 analyst search finds the screening page');

  /* ============ E. Case layer: ACL, IDOR, SoD, switcher, stage, handoffs ============ */
  console.log('\nE. Case layer — role views, separation of duties, test-user switcher');
  const tunde = await login('tunde@aurora-demo.com');    // analyst ON sample case 1
  const ngozi = await login('ngozi@aurora-demo.com');    // executive ON case 1, ON case 3
  const femi = await login('femi@aurora-demo.com');      // department (Revenue Collections) ON case 3
  const outsider = await login('analyst@aurora-demo.com'); // global analyst, NOT on any case

  const eList = (await api(admin, 'GET', '/api/cases?tab=all')).data;
  ok(eList && eList.cases.length >= 3, 'E1 admin sees the sample cases',
    eList && eList.cases.length);
  ok(eList.cases.filter(c => c.sample).length >= 3, 'E2 every seeded case is labelled SAMPLE');
  const outList = (await api(outsider, 'GET', '/api/cases?tab=all')).data;
  ok(outList && outList.cases.length === 0, 'E3 non-member case list is empty (IDOR blocked)',
    outList && outList.cases.length);
  const idor = await api(outsider, 'GET', '/api/cases/1');
  ok(idor.status === 404, 'E4 non-member direct case fetch = 404', idor.status);

  const hdrA = (await api(admin, 'GET', '/api/cases/1')).data;
  ok(hdrA && hdrA.levels.data === 'edit' && hdrA.levels.actions === 'view',
    'E5 admin header levels (data=edit, actions=view)', hdrA && hdrA.levels);
  const hdrE = await api(ngozi, 'GET', '/api/cases/1');
  ok(hdrE.status === 200 && hdrE.data.levels.data === 'none',
    'E6 executive Data tab level = none', hdrE.data && hdrE.data.levels);
  const eCaseData = await api(ngozi, 'GET', '/api/cases/1/data');
  ok(eCaseData.status === 403, 'E7 executive Data fetch = 403 (server-enforced)', eCaseData.status);
  const eTeam = await api(ngozi, 'GET', '/api/cases/1/team');
  ok(eTeam.status === 403, 'E8 executive Team fetch = 403', eTeam.status);
  const dData = await api(femi, 'GET', '/api/cases/3/data');
  ok(dData.status === 403, 'E9 department Data fetch = 403', dData.status);
  const dAnalysis = await api(femi, 'GET', '/api/cases/3/analysis');
  ok(dAnalysis.status === 403, 'E10 department Analysis fetch = 403', dAnalysis.status);

  const find1 = (await api(admin, 'GET', '/api/cases/1/findings')).data;
  ok(find1 && find1.findings.length > 0, 'E11 sample case carries linked findings',
    find1 && find1.findings.length);
  const led1 = (await api(admin, 'GET', '/api/cases/1/ledger')).data;
  ok(led1 && led1.totals.found > 0 && led1.totals.approved === 0,
    'E12 found>0 with approved=0 on the untouched sample case', led1 && led1.totals);

  /* separation of duties on a throwaway case */
  const created = await api(admin, 'POST', '/api/cases', {
    name: 'E-test throwaway case', summary: 'Created by scenario-tests group E.',
    team: [{ userId: 6, caseRole: 'analyst' }, { userId: 7, caseRole: 'executive' },
      { userId: 13, caseRole: 'department', unit: 'Billing' }],
  });
  ok(created.status === 201 && created.data.id, 'E13 wizard API creates a draft case',
    created.status);
  const cid = created.data.id;
  const prop = await api(tunde, 'POST', `/api/cases/${cid}/actions`, {
    title: 'E-test proposal', expectedValue: 500 });
  ok(prop.status === 201, 'E14 analyst proposes an action', prop.status);
  const self = await api(tunde, 'POST', `/api/cases/${cid}/actions/${prop.data.id}/approve`,
    { note: 'self' });
  ok(self.status === 403, 'E15 proposer cannot approve (separation of duties)', self.status);
  const appr = await api(ngozi, 'POST', `/api/cases/${cid}/actions/${prop.data.id}/approve`,
    { note: 'Approved in test.' });
  ok(appr.status === 200, 'E16 executive approves someone else proposal', appr.status);

  const noProof = await api(femi, 'POST', `/api/cases/${cid}/ledger`, {
    decision: 'received', amount: 100, evidence: '' });
  ok(noProof.status === 400, 'E17 money received without proof = 400', noProof.status);
  const withProof = await api(femi, 'POST', `/api/cases/${cid}/ledger`, {
    decision: 'received', amount: 100, evidence: 'Statement line 1 dated 2026-12-17' });
  ok(withProof.status === 201, 'E18 money received with proof = 201', withProof.status);
  const selfV = await api(femi, 'POST', `/api/cases/${cid}/ledger`, { decision: 'received_verified' });
  ok(selfV.status === 403, 'E19 same person cannot second-check', selfV.status);
  const okV = await api(ngozi, 'POST', `/api/cases/${cid}/ledger`, { decision: 'received_verified' });
  ok(okV.status === 201, 'E20 a second person verifies', okV.status);
  const ledT = (await api(femi, 'GET', `/api/cases/${cid}/ledger`)).data;
  ok(ledT && ledT.totals.received === 100 && ledT.totals.approved > 0,
    'E21 ledger totals keep found / approved / received separate', ledT && ledT.totals);

  /* stage moves with reasons */
  const fwdFirst = await api(tunde, 'POST', `/api/cases/${cid}/stage`, { to: 'Data ready' });
  ok(fwdFirst.status === 200, 'E22 forward stage = 200', fwdFirst.status);
  const backNo = await api(tunde, 'POST', `/api/cases/${cid}/stage`, { to: 'Draft' });
  ok(backNo.status === 400, 'E23 backward stage without a reason = 400', backNo.status);
  const backYes = await api(tunde, 'POST', `/api/cases/${cid}/stage`, { to: 'Draft',
    reason: 'Team list needs fixing first.' });
  ok(backYes.status === 200, 'E24 backward stage with a reason = 200', backYes.status);
  const adv = await api(tunde, 'POST', `/api/cases/${cid}/stage`, { to: 'Data ready' });
  ok(adv.status === 200, 'E25 forward stage again = 200', adv.status);

  /* test-user switcher (sample mode, admin only) */
  const swDeny = await api(outsider, 'POST', '/api/cases/switch-user', { userId: 1 });
  ok(swDeny.status === 403, 'E25 non-admin switch-user = 403', swDeny.status);
  const sw = await api(admin, 'POST', '/api/cases/switch-user', { userId: 6 });
  ok(sw.status === 200, 'E26 admin switches test user', sw.status);
  const meSw = (await api(admin, 'GET', '/api/auth/me')).data;
  ok(meSw && meSw.viewingAs && meSw.viewingAs.role === 'analyst',
    'E27 /me carries viewingAs while switched', meSw && meSw.viewingAs);
  const swList = (await api(admin, 'GET', '/api/cases?tab=all')).data;
  ok(swList && swList.cases.length >= 1 && !swList.cases.some(c => c.id === 2),
    'E28 switched identity never sees a case they are not on', swList && swList.cases.length);
  const swBack = await api(admin, 'POST', '/api/cases/switch-back', {});
  ok(swBack.status === 200, 'E29 switch back = 200', swBack.status);
  const meBack = (await api(admin, 'GET', '/api/auth/me')).data;
  ok(meBack && !meBack.viewingAs && meBack.user.role === 'admin', 'E30 restored to admin');

  /* access table: readable by all, writable by admin only */
  const mx = await api(admin, 'GET', '/api/cases/matrix');
  ok(mx.status === 200 && mx.data.tabs.length === 9 && mx.data.levels.length >= 10,
    'E31 matrix has 9 tabs and all levels', mx.data && [mx.data.tabs.length, mx.data.levels.length]);
  const mxDeny = await api(tunde, 'PUT', '/api/cases/matrix',
    { cells: { data: { executive: 'view' } } });
  ok(mxDeny.status === 403, 'E32 analyst cannot rewrite the access table', mxDeny.status);

  /* handoffs need a note; comments are case-scoped */
  const hoEmpty = await api(tunde, 'POST', `/api/cases/${cid}/handoffs`,
    { kind: 'send_for_approval', note: '' });
  ok(hoEmpty.status === 400, 'E33 handoff without a note = 400', hoEmpty.status);
  const hoOk = await api(tunde, 'POST', `/api/cases/${cid}/handoffs`,
    { kind: 'send_for_approval', note: 'Ready for your decision on the evidence pack.' });
  ok(hoOk.status === 201, 'E34 handoff with a note = 201', hoOk.status);
  const cmOk = await api(tunde, 'POST', `/api/cases/${cid}/comments`,
    { tab: 'overview', body: 'Ping @Ngozi for the sign-off.' });
  ok(cmOk.status === 201 && cmOk.data.mentions >= 1, 'E35 comment with mention',
    cmOk.status + '/' + (cmOk.data && cmOk.data.mentions));
  const cmDeny = await api(outsider, 'POST', `/api/cases/${cid}/comments`,
    { tab: 'overview', body: 'Should be blocked.' });
  ok(cmDeny.status === 404, 'E36 non-member comment = 404', cmDeny.status);

  /* exports: allowed level only, watermark present */
  const expOk = await api(ngozi, 'GET', `/api/cases/${cid}/export?tab=findings`);
  ok(expOk.status === 200, 'E37 executive can export case CSV', expOk.status);
  const expDeny = await api(femi, 'GET', `/api/cases/${cid}/export?tab=findings`);
  ok(expDeny.status === 403, 'E38 department export = 403', expDeny.status);
  const expOut = await api(outsider, 'GET', `/api/cases/1/export?tab=findings`);
  ok(expOut.status === 404, 'E39 non-member export = 404', expOut.status);

  /* new-case wizard keeps stage at Draft until something happens */
  const cHdr = (await api(admin, 'GET', `/api/cases/${cid}`)).data;
  ok(cHdr && cHdr.case.stage === 'Data ready' && cHdr.stats.approved > 0,
    'E40 case still tracks approvals in stats', cHdr && cHdr.case.stage);

  /* ============ summary ============ */
  console.log(`\nScenario tests: ${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('Failed:');
    for (const f of failed) console.log('  - ' + f);
    process.exit(1);
  }
  process.exit(0);
}

main().catch(e => {
  console.error('scenario-tests fatal:', e && e.stack || e);
  process.exit(2);
});
