'use strict';
/**
 * Step 3 proof suite (Master Build Prompt, PART 12 — Step 3: Case workspace).
 *
 * Proves, against the real server and the real frontend in jsdom:
 *   - all nine tabs exist (Overview, Data, Findings, Analysis, Actions,
 *     Decision Ledger, Team, Activity, Report) and each one answers for the
 *     roles that may see it, and is refused for the roles that may not;
 *   - role-specific views differ (Executive decision view, Department "My part",
 *     Analyst workspace, Admin quick links) and the Data tab stays closed to
 *     Executive and Department;
 *   - stage tracking: the eight stages in order, only the responsible role may
 *     move forward, moving back needs a reason, closing needs an Executive
 *     sign-off note, stage changes land in the timeline and the audit trail;
 *   - the Team tab lists who is on the case with their role and their access
 *     level (None / View / Comment / Edit / Approve) and only owners may change it;
 *   - the Activity timeline shows names and times, accepts a comment, and
 *     narrows for Department users;
 *   - the Report tab renders the plain-language report and its CSV export;
 *   - the Overview answers "who is waiting on whom".
 *
 * Run: node scripts/step3-tests.js   (server must be running, DB seeded)
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');
const PASSWORD = 'ChangeMe!2026';
const TABS = ['overview', 'data', 'findings', 'analysis', 'actions', 'ledger', 'team', 'activity', 'report'];

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout = 9000, label = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const v = fn(); if (v) return v; } catch (e) { /* retry */ }
    await sleep(60);
  }
  throw new Error('timeout waiting for ' + label);
}
function $$(sel, doc) { return [...doc.querySelectorAll(sel)]; }

function makeClient() {
  const cookies = {};
  async function call(method, url, body) {
    const headers = {};
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(BASE + url, {
      method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual',
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    let data = null;
    const text = await res.text();
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data, text };
  }
  return { cookies, call, login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }) };
}

async function main() {
  const stamp = Date.now().toString(36).slice(-5);

  // ---------------------------------------------------------------- 0. header + waiting-on
  console.log('0. Case header answers "who is waiting on whom"');
  const admin = makeClient();
  await admin.login('admin@aurora-demo.com');
  const list = await admin.call('GET', '/api/cases?tab=all');
  const seeded = (list.data.cases || []).filter(c => c.sample);
  check('there are sample cases to open', seeded.length >= 3, String(seeded.length));

  const openCase = seeded.find(c => c.stage === 'Action proposed') || seeded[0];
  const hdr = await admin.call('GET', '/api/cases/' + openCase.id);
  check('the header loads', hdr.status === 200, String(hdr.status));
  const c = hdr.data.case;
  check('header carries the nine tabs', TABS.every(t => t in hdr.data.levels),
    JSON.stringify(Object.keys(hdr.data.levels || {})));
  check('header carries sector, owner and last activity',
    !!c.sector && !!c.owner && !!c.lastActivity && !!c.lastActivity.label,
    JSON.stringify({ sector: c.sector, owner: c.owner, last: c.lastActivity && c.lastActivity.label }));
  check('stage info names the next step and who owns it',
    hdr.data.stageInfo.current && typeof hdr.data.stageInfo.next !== 'undefined'
      && !!hdr.data.stageInfo.responsibleRolePlain,
    JSON.stringify(hdr.data.stageInfo));
  check('"who is waiting on whom" is a real list with who, what and since',
    Array.isArray(hdr.data.waitingOn) && hdr.data.waitingOn.length >= 1
      && hdr.data.waitingOn.every(w => w.who && w.what && w.since),
    JSON.stringify(hdr.data.waitingOn));

  // ---------------------------------------------------------------- 1. nine tabs, per role
  console.log('1. All nine tabs answer for the roles that may see them');
  // Overview is built from the case header (the nine-tab list plus money and
  // stage); the other eight tabs have their own endpoint.
  const tabsSeen = ['overview'];
  for (const t of TABS.slice(1)) {
    const r = await admin.call('GET', `/api/cases/${openCase.id}/${t}`);
    if (r.status === 200 && r.data && typeof r.data === 'object') tabsSeen.push(t);
  }
  check('an Admin can open all nine tabs', tabsSeen.length === 9, JSON.stringify(tabsSeen));

  console.log('2. Role-specific views and refusals');
  const exec = makeClient();
  await exec.login('ngozi@aurora-demo.com');   // Executive ON the sample cases
  const execCase = (await exec.call('GET', '/api/cases?tab=all')).data.cases[0];
  const execHdr = await exec.call('GET', '/api/cases/' + execCase.id);
  check('Executive is not offered the Data tab', execHdr.data.levels.data === 'none',
    String(execHdr.data.levels.data));
  check('Executive gets the decision view on Overview (server banner says so)',
    /decision|approv/i.test(String(execHdr.data.banner)), String(execHdr.data.banner));
  check('Executive is refused the Data tab by the server',
    (await exec.call('GET', `/api/cases/${execCase.id}/data`)).status === 403);
  check('Executive is refused the Team tab by the server',
    (await exec.call('GET', `/api/cases/${execCase.id}/team`)).status === 403);
  check('Executive may read Actions and the Decision Ledger',
    (await exec.call('GET', `/api/cases/${execCase.id}/actions`)).status === 200
      && (await exec.call('GET', `/api/cases/${execCase.id}/ledger`)).status === 200);

  const dept = makeClient();
  await dept.login('emeka@aurora-demo.com');   // Department (Billing) ON case 1
  const deptList = await dept.call('GET', '/api/cases?tab=all');
  check('the Department user sees a case they are on', (deptList.data.cases || []).length >= 1);
  const deptCase = deptList.data.cases[0];
  const deptHdr = await dept.call('GET', '/api/cases/' + deptCase.id);
  const deptOpen = TABS.filter(t => (deptHdr.data.levels[t] || 'none') !== 'none');
  check('Department is offered a narrower set of tabs', deptOpen.length < 9 && deptOpen.length >= 3,
    JSON.stringify(deptOpen));
  check('Department is refused the Data, Analysis and Team tabs',
    (await dept.call('GET', `/api/cases/${deptCase.id}/data`)).status === 403
      && (await dept.call('GET', `/api/cases/${deptCase.id}/analysis`)).status === 403
      && (await dept.call('GET', `/api/cases/${deptCase.id}/team`)).status === 403);
  check('Department may open Findings and Activity',
    (await dept.call('GET', `/api/cases/${deptCase.id}/findings`)).status === 200
      && (await dept.call('GET', `/api/cases/${deptCase.id}/activity`)).status === 200);

  const outsider = makeClient();
  await outsider.login('analyst@aurora-demo.com');   // global analyst, on no case team
  check('someone not on the team cannot open any tab',
    (await outsider.call('GET', `/api/cases/${openCase.id}/overview`)).status === 404
      && (await outsider.call('GET', `/api/cases/${openCase.id}/activity`)).status === 404);

  // ---------------------------------------------------------------- 3. stage tracking
  console.log('3. Stage tracking (who may move it, and with what), on a fresh case');
  const analyst = makeClient();
  await analyst.login('tunde@aurora-demo.com');
  const created = await analyst.call('POST', '/api/cases', {
    name: `Stage walk ${stamp}`,
    summary: 'Created by the Step 3 suite to walk the eight stages.',
    sector: 'Logistics',
  });
  check('an analyst can start a case to walk through the stages', created.status === 201,
    JSON.stringify(created.data));
  const cid = created.data.id;
  // A case needs an Executive on its team before anything can be approved
  // (separation of duties: the proposer can never approve).
  const users = (await admin.call('GET', '/api/admin/users')).data.users;
  const execUser = users.find(u => u.email === 'ngozi@aurora-demo.com');
  check('an Executive can be added to the new case team',
    (await admin.call('POST', `/api/cases/${cid}/members`,
      { userId: execUser.id, caseRole: 'executive' })).status === 201,
    'could not add the Executive');
  const step = (client, to, reason) => client.call('POST', `/api/cases/${cid}/stage`,
    reason ? { to, reason } : { to });
  check('Draft → Data ready by the analyst', (await step(analyst, 'Data ready')).status === 200);
  check('Data ready → Findings by the analyst', (await step(analyst, 'Findings')).status === 200);
  let h = await analyst.call('GET', '/api/cases/' + cid);
  check('the case is now in Findings', h.data.case.stage === 'Findings', h.data.case.stage);
  check('the analyst may move it forward, and the next stage is named',
    h.data.stageInfo.canAdvance === true && h.data.stageInfo.next === 'Action proposed',
    JSON.stringify(h.data.stageInfo));
  check('skipping a stage is refused',
    (await step(analyst, 'In progress')).status !== 200);
  check('a stage that does not exist is refused',
    (await step(analyst, 'Done')).status === 400);
  check('Findings → Action proposed by the analyst',
    (await step(analyst, 'Action proposed')).status === 200);
  const waitAfterPropose = (await admin.call('GET', '/api/cases/' + cid)).data.waitingOn;
  check('once the action is proposed, "who is waiting" names the Executive by name',
    waitAfterPropose.some(w => w.whoRole === 'Executive' && /Ngozi/.test(String(w.who))),
    JSON.stringify(waitAfterPropose));
  const analystTooFar = await step(analyst, 'Approval');
  check('the analyst cannot move it on — Approvals belong to the Executive',
    analystTooFar.status === 403, String(analystTooFar.status));
  check('the refusal names the role that is responsible',
    /Executive/i.test(String(analystTooFar.data && analystTooFar.data.error)),
    JSON.stringify(analystTooFar.data));
  check('the Executive moves Action proposed → Approval',
    (await step(exec, 'Approval')).status === 200);
  const backNoReason = await step(analyst, 'Action proposed');
  check('moving back without a reason is refused', backNoReason.status === 400,
    JSON.stringify(backNoReason.data));
  check('moving back with a reason is allowed',
    (await step(analyst, 'Action proposed', 'The figures need re-checking first.')).status === 200);
  const evBack = await analyst.call('GET', `/api/cases/${cid}/activity`);
  check('the stage changes are in the timeline with names and times',
    evBack.data.events.filter(e => e.kind === 'stage_change').length >= 3
      && evBack.data.events.every(e => e.at),
    String(evBack.data.events.length));
  check('the reason for moving back is kept',
    evBack.data.events.some(e => e.kind === 'stage_change' && /re-checking/.test(String(e.reason))));
  check('the move is in the audit trail',
    (await admin.call('GET', '/api/admin/audit?limit=80')).data.rows
      .some(r => r.action === 'case.stage.changed'));

  // Admin can walk the rest; closing is a separate, signed-off act.
  check('Admin moves it to Approval', (await step(admin, 'Approval')).status === 200);
  check('Admin moves it to In progress', (await step(admin, 'In progress')).status === 200);
  check('Admin moves it to Money received', (await step(admin, 'Money received')).status === 200);
  const closeNoNote = await step(exec, 'Closed');
  check('closing without a sign-off note is refused', closeNoNote.status === 400,
    JSON.stringify(closeNoNote.data));
  const closeOk = await step(exec, 'Closed', 'Signed off: the cash was confirmed and the case is finished.');
  check('closing with a sign-off note is allowed', closeOk.status === 200, JSON.stringify(closeOk.data));
  const closed = await admin.call('GET', '/api/cases/' + cid);
  check('the case is now Closed', closed.data.case.stage === 'Closed', closed.data.case.stage);
  check('a closed case has no next step and nobody waiting',
    closed.data.stageInfo.next === null && closed.data.waitingOn.length === 0,
    JSON.stringify({ next: closed.data.stageInfo.next, wait: closed.data.waitingOn.length }));
  const evClose = await admin.call('GET', `/api/cases/${cid}/activity`);
  check('the sign-off note is in the timeline',
    evClose.data.events.some(e => e.kind === 'stage_change' && e.to === 'Closed'
      && /Signed off/.test(String(e.reason))));

  // ---------------------------------------------------------------- 4. team tab
  console.log('4. Team tab: who is in, their role, and their access level');
  const team = await admin.call('GET', `/api/cases/${openCase.id}/team`);
  check('the team lists the people on the case', team.status === 200 && team.data.members.length >= 3,
    String(team.data && team.data.members.length));
  const WORDS = ['None', 'View', 'Comment', 'Edit', 'Approve'];
  check('each person carries an access level in the spec’s words',
    team.data.members.every(m => WORDS.includes(m.access.accessLevel)),
    JSON.stringify(team.data.members.map(m => [m.name, m.access.accessLevel])));
  check('the Executive on the case shows as Approve',
    team.data.members.some(m => m.caseRole === 'executive' && m.access.accessLevel === 'Approve'),
    JSON.stringify(team.data.members.map(m => [m.caseRole, m.access.accessLevel])));
  check('each person lists which tabs they can open and what they can do',
    team.data.members.every(m => Array.isArray(m.access.accessTabs) && m.access.accessTabs.length >= 1
      && Array.isArray(m.access.can) && m.access.can.length >= 1));
  check('the access table behind it is still 9 tabs × 4 roles',
    team.data.tabs.length === 9 && team.data.tabs.every(t => Object.keys(team.data.matrix[t]).length === 4));

  check('an Executive cannot add people to the case',
    (await exec.call('POST', `/api/cases/${openCase.id}/members`,
      { userId: 9, caseRole: 'analyst' })).status === 403);
  const addTarget = (await admin.call('GET', `/api/cases/${openCase.id}/team`)).data.available
    .find(u => u.role === 'department') || (await admin.call('GET', `/api/cases/${openCase.id}/team`)).data.available[0];
  const added = await admin.call('POST', `/api/cases/${openCase.id}/members`,
    { userId: addTarget.id, caseRole: 'analyst' });
  check('an owner can add a person', added.status === 201 || added.status === 200,
    JSON.stringify(added.data));
  const teamAfter = await admin.call('GET', `/api/cases/${openCase.id}/team`);
  check('the new person appears with a role and an access level',
    teamAfter.data.members.some(m => m.userId === addTarget.id && !!m.access.accessLevel));
  const addedRow = teamAfter.data.members.find(m => m.userId === addTarget.id);
  const removed = await admin.call('DELETE', `/api/cases/${openCase.id}/members/${addedRow.id}`);
  check('removing them works and is recorded', [200, 204].includes(removed.status), String(removed.status));
  check('they are gone from the team list',
    !(await admin.call('GET', `/api/cases/${openCase.id}/team`)).data.members
      .some(m => m.userId === addTarget.id));
  const auditRows = (await admin.call('GET', '/api/admin/audit?limit=120')).data.rows;
  check('the add is in the audit trail',
    auditRows.some(r => r.action === 'case.team.added'), JSON.stringify(auditRows.slice(0, 3).map(r => r.action)));
  check('the removal is in the audit trail',
    auditRows.some(r => r.action === 'case.team.removed'));

  // ---------------------------------------------------------------- 5. activity timeline
  console.log('5. Activity timeline');
  const act = await dept.call('GET', `/api/cases/${deptCase.id}/activity`);
  check('the timeline has events with names and times',
    act.data.events.length >= 1 && act.data.events.every(e => e.user && e.at),
    JSON.stringify(act.data.events.slice(0, 2)));
  check('comments and handoffs are part of the same timeline',
    Array.isArray(act.data.comments) && Array.isArray(act.data.handoffs));
  check('a Department user only sees their unit’s activity, and is told so',
    /unit/i.test(String(act.data.note)), String(act.data.note));
  const comment = await admin.call('POST', `/api/cases/${openCase.id}/comments`,
    { tab: 'activity', body: `Step 3 check ${stamp}: the figures were re-checked against the filing.` });
  check('posting a comment works', [200, 201].includes(comment.status), JSON.stringify(comment.data));
  const act2 = await admin.call('GET', `/api/cases/${openCase.id}/activity`);
  const posted = act2.data.comments.find(x => String(x.body).includes(stamp));
  check('the comment is in the timeline with its author and time',
    !!(posted && posted.user && posted.at), JSON.stringify(act2.data.comments.slice(0, 2)));

  // ---------------------------------------------------------------- 6. report tab
  console.log('6. Report tab');
  const rep = await admin.call('GET', `/api/cases/${openCase.id}/report`);
  check('the report loads', rep.status === 200);
  check('the report keeps the three amounts separate',
    rep.data.stats && ['found', 'approved', 'received'].every(k => k in rep.data.stats),
    JSON.stringify(rep.data.stats));
  check('the report says who generated it and when',
    !!rep.data.generatedBy && !!rep.data.generatedAt);
  const csv = await admin.call('GET', `/api/cases/${openCase.id}/export?tab=findings`);
  check('the findings export is a CSV attachment',
    csv.status === 200 && /Title/.test(String(csv.text)), String(csv.status));
  check('a Department user cannot export the report',
    (await dept.call('GET', `/api/cases/${deptCase.id}/export?tab=findings`)).status === 403);

  // ---------------------------------------------------------------- 7. the screen itself
  console.log('7. The workspace screen (real frontend in jsdom)');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8'), {
    url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc,
  });
  const { window } = dom;
  const ui = makeClient();
  await ui.login('admin@aurora-demo.com');
  window.fetch = async (url, opts = {}) => {
    const u = String(url).startsWith('http') ? String(url) : BASE + String(url);
    const headers = { ...(opts.headers || {}) };
    const ck = Object.entries(ui.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    const res = await fetch(u, { ...opts, headers, redirect: 'manual' });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const cc of setCookies) {
      const kv = cc.split(';')[0];
      const i = kv.indexOf('=');
      ui.cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  window.Response = Response;
  window.Headers = Headers;
  window.Blob = Blob;
  window.File = File;
  window.addEventListener('error', (e) => errors.push('window.onerror: ' + (e.message || e.error)));
  window.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + (e.reason && e.reason.message)));
  const $ = (s) => window.document.querySelector(s);
  const text = (s) => { const el = $(s); return el ? el.textContent : ''; };

  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8'));

  await waitFor(() => !$('#app-root').hidden, 9000, 'signed-in shell');
  window.location.hash = `#/cases/${openCase.id}`;
  await waitFor(() => $$('.tab-strip [role="tab"]', window.document).length >= 9, 12000, 'workspace tabs');
  check('the workspace shows all nine tabs for an Admin',
    $$('.tab-strip [role="tab"]', window.document).length === 9,
    String($$('.tab-strip [role="tab"]', window.document).length));
  check('the header shows the sector, the owner and the last activity',
    /Owner:/.test(text('#view')) && /Last activity:/.test(text('#view'))
      && new RegExp(String(openCase.sector)).test(text('#view')),
    text('#view').slice(0, 300));
  await waitFor(() => /Who is waiting on whom/.test(text('#view')), 9000, 'waiting-on block');
  check('Overview answers "who is waiting on whom"',
    /Who is waiting on whom/.test(text('#view')) && /Next step/.test(text('#view')),
    text('#view').slice(0, 200));
  check('Overview keeps the three amounts separate',
    /Money we may be losing \(found\)/.test(text('#view'))
      && /Approved/.test(text('#view')) && /Received/.test(text('#view')),
    text('#view').slice(0, 260));
  check('the eight-stage track is drawn', $$('.stage-pill, .stage-bar > *', window.document).length >= 8,
    String($$('.stage-pill, .stage-bar > *', window.document).length));

  for (const t of TABS) {
    const before = errors.length;
    window.location.hash = `#/cases/${openCase.id}/${t}`;
    await sleep(650);
    const body = text('#tab-body') || text('#view');
    check(`${t} tab renders with content`, body.trim().length > 60, body.slice(0, 80));
    check(`${t} tab throws no runtime error`, errors.length === before, errors.slice(before).join(' | '));
  }

  window.location.hash = `#/cases/${openCase.id}/team`;
  await waitFor(() => /Case team/.test(text('#view')), 9000, 'team tab');
  check('Team tab shows an Access level column', /Access level/.test(text('#view')));
  check('Team tab shows a named person with Approve',
    /Approve/.test(text('#view')) && /Executive/.test(text('#view')), text('#view').slice(0, 200));
  check('Team tab explains the five access words',
    /None, View, Comment, Edit or Approve/.test(text('#view')));

  window.location.hash = `#/cases/${openCase.id}/activity`;
  await waitFor(() => /History/.test(text('#view')), 9000, 'activity tab');
  check('Activity tab shows the timeline with names and times',
    /Comment|Stage moved|Case created/.test(text('#view')), text('#view').slice(0, 200));
  check('Activity tab offers comments and handoffs', !!$('#cm-body')
    && $$('[data-handoff]', window.document).length >= 3);

  // a role that must not see a tab, through the real UI
  const deptDom = new JSDOM(fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8'), {
    url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const dw = deptDom.window;
  const uiDept = makeClient();
  await uiDept.login('emeka@aurora-demo.com');
  dw.fetch = async (url, opts = {}) => {
    const u = String(url).startsWith('http') ? String(url) : BASE + String(url);
    const headers = { ...(opts.headers || {}) };
    const ck = Object.entries(uiDept.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    const res = await fetch(u, { ...opts, headers, redirect: 'manual' });
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  dw.Response = Response; dw.Headers = Headers; dw.Blob = Blob; dw.File = File;
  dw.eval(fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8'));
  dw.eval(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'));
  dw.eval(fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8'));
  await waitFor(() => !dw.document.querySelector('#app-root').hidden, 9000, 'department shell');
  dw.location.hash = `#/cases/${deptCase.id}`;
  await waitFor(() => dw.document.querySelectorAll('.tab-strip [role="tab"]').length >= 3, 12000, 'dept tabs');
  const deptTabs = dw.document.querySelectorAll('.tab-strip [role="tab"]').length;
  check('the Department user gets fewer tabs than an Admin', deptTabs < 9, String(deptTabs));
  dw.location.hash = `#/cases/${deptCase.id}/data`;
  await sleep(900);
  const deptView = dw.document.querySelector('#tab-body').textContent
    + dw.document.querySelector('#view').textContent;
  check('a hidden tab says it is hidden, and that the server refuses it too',
    /hidden for your role|refuses it too/i.test(deptView), deptView.slice(0, 160));

  console.log('8. Runtime errors');
  const realErrors = errors.filter(e => !/Could not parse CSS|css/i.test(e));
  check('no JS runtime errors during the whole walk', realErrors.length === 0,
    JSON.stringify(realErrors.slice(0, 4)));

  console.log(failures
    ? `\nSTEP 3: ${failures} of ${checks} checks FAILED`
    : `\nSTEP 3: all ${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error('STEP 3 TEST ERROR:', e.message);
  process.exit(1);
});
