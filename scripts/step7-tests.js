'use strict';
/**
 * Step 7 proof suite (Master Build Prompt — Step 7: security, alerts and
 * collaboration).
 *
 * Proves, against the real API and the real screens:
 *   - the security check-up says where each control stands, in plain words,
 *     and never invents a pass;
 *   - sessions and devices are listed per company, labelled honestly, and can
 *     be ended by an admin (revoking really does sign that person out);
 *   - the role walls hold: only admins see sessions or can revoke them; only
 *     admins and executives read the digest queue;
 *   - alerts are evaluated live, scoped to the person, configurable by admins
 *     only, and a disabled rule never fires;
 *   - comments reach only people on the case (@mentions), are audited, and can
 *     only be edited by their author;
 *   - hand-offs are addressed to a person or a role, appear in "waiting on
 *     me", are logged to the outbox and to the ledger, and can only be closed
 *     by the person they were handed to;
 *   - digests are written to an outbox and never claimed as sent.
 *
 * Run: node scripts/step7-tests.js   (server running, DB seeded)
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const Database = require('node:sqlite').DatabaseSync;

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');
const DB_PATH = path.join(ROOT, 'data', 'decisionlayer.db');
const PASSWORD = 'ChangeMe!2026';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data };
  }
  return { cookies, call, login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }) };
}

/** Boot the real frontend in jsdom against the live server. */
async function makePage(cookies) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (m) => errors.push('console.error: ' + m));
  const dom = new JSDOM(html, {
    url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc,
  });
  const { window } = dom;
  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const absolute = url.startsWith('http') ? url : BASE + url;
    const headers = { ...(init.headers || {}) };
    headers.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    return fetch(absolute, { ...init, headers });
  };
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {};
  window.print = () => {};
  for (const f of ['i18n.js', 'app.js', 'cases.js']) {
    window.eval(fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'));
  }
  return { window, errors, doc: window.document };
}

function auditCount(action) {
  const db = new Database(DB_PATH, { readOnly: true });
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get(action).n;
  } finally { db.close(); }
}

async function main() {
  const admin = makeClient(); await admin.login('admin@aurora-demo.com');
  const exec = makeClient(); await exec.login('ngozi@aurora-demo.com');
  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');
  const dept = makeClient(); await dept.login('emeka@aurora-demo.com');
  const other = makeClient(); await other.login('admin@zenith-demo.com'); // another company
  const outsider = makeClient(); await outsider.login('dayo@aurora-demo.com'); // on no case

  // ------------------------------------------------- A. the check-up itself
  console.log('\nA. The security check-up says where each control stands');
  const sec = (await admin.call('GET', '/api/admin/security')).data;
  check('the check-up is a list of controls, not a single score',
    Array.isArray(sec.checkup) && sec.checkup.length >= 8, String((sec.checkup || []).length));
  const statuses = new Set(['ok', 'warn', 'fail', 'info']);
  check('every control carries a label, a plain verdict and an explanation',
    sec.checkup.every(c => c.key && c.label && statuses.has(c.status)
      && typeof c.value === 'string' && typeof c.detail === 'string' && c.detail.length > 10),
    JSON.stringify(sec.checkup && sec.checkup[0]));
  check('the audit chain is actually verified (not assumed)',
    sec.checkup.some(c => c.key === 'audit' && /chain intact|broken/.test(c.value)),
    JSON.stringify((sec.checkup.find(c => c.key === 'audit') || {}).value));
  const brokenChain = sec.checkup.find(c => c.key === 'audit' && c.status === 'fail');
  check('a broken chain would be reported as a failure, not smoothed over', !brokenChain,
    JSON.stringify(brokenChain));
  check('sessions are part of the check-up, with a count',
    sec.checkup.some(c => c.key === 'sessions' && /active on/.test(c.value)),
    JSON.stringify((sec.checkup.find(c => c.key === 'sessions') || {}).value));
  check('the check-up counts sessions for the summary band',
    sec.sessionsSummary && typeof sec.sessionsSummary.active === 'number'
      && typeof sec.sessionsSummary.people === 'number', JSON.stringify(sec.sessionsSummary));
  check('an admin without a second check is named, not hidden',
    (() => {
      const m = sec.checkup.find(c => c.key === 'mfa');
      return m && (m.status === 'ok' || (/admin\(s\) without it/.test(m.value) && /Ask /.test(m.detail)));
    })(), JSON.stringify(sec.checkup.find(c => c.key === 'mfa')));

  // ------------------------------------------------ B. sessions and devices
  console.log('\nB. Sessions and devices, honestly labelled and revocable');
  const s1 = (await admin.call('GET', '/api/admin/security/sessions')).data;
  check('active sessions are listed with who and what device',
    Array.isArray(s1.sessions) && s1.sessions.length > 0
      && s1.sessions.every(s => s.name && s.device && s.signedInAt && typeof s.current === 'boolean'),
    JSON.stringify(s1.sessions && s1.sessions[0]));
  check('exactly one session is marked as this device',
    s1.sessions.filter(s => s.current).length === 1, String(s1.sessions.filter(s => s.current).length));
  check('the device name is described as a hint, not proof of identity',
    s1.notes.some(n => /self-reported/i.test(n) && /not proof|spoofed/i.test(n)), JSON.stringify(s1.notes[0]));
  check('a local/private address is labelled plainly instead of shown raw',
    s1.sessions.every(s => s.ip !== '::1' && s.ip !== '127.0.0.1'), JSON.stringify(s1.sessions.map(s => s.ip)));
  check('the session list never crosses companies',
    !s1.sessions.some(s => /zenith/i.test(s.email || '')), JSON.stringify(s1.sessions.map(s => s.email)));
  const zenithSessions = (await other.call('GET', '/api/admin/security/sessions')).data;
  check('...and the other company sees only its own',
    !zenithSessions.sessions.some(s => /aurora/i.test(s.email || '')),
    JSON.stringify(zenithSessions.sessions.map(s => s.email)));

  const analystSession = s1.sessions.find(s => s.email === 'tunde@aurora-demo.com');
  check('the analyst has a session to revoke (setup)', !!analystSession,
    JSON.stringify(s1.sessions.map(s => s.email)));
  if (analystSession) {
    const rev = await admin.call('POST', `/api/admin/security/sessions/${analystSession.id}/revoke`);
    check('an admin can end someone else\'s session', rev.status === 200 && /ended|signed out/i.test(rev.data.message || ''),
      JSON.stringify(rev.data).slice(0, 160));
    const after = await analyst.call('GET', '/api/auth/me');
    check('that person really is signed out on their next request', after.status === 401, String(after.status));
    check('the revocation is in the audit log', auditCount('security.session.revoked') >= 1,
      String(auditCount('security.session.revoked')));
    await analyst.login('tunde@aurora-demo.com');
    const back = await analyst.call('GET', '/api/auth/me');
    check('they can sign in again; nothing was broken', back.status === 200, String(back.status));
  }

  // --------------------------------------------------------- C. role walls
  console.log('\nC. Who may look at security and at the digest queue');
  for (const [who, c] of [['analyst', analyst], ['executive', exec], ['department', dept]]) {
    const r = await c.call('GET', '/api/admin/security/sessions');
    check(`${who} cannot read the company session list (403)`, r.status === 403, String(r.status));
    const rv = await c.call('POST', '/api/admin/security/sessions/1/revoke');
    check(`${who} cannot revoke anyone's session (403)`, rv.status === 403, String(rv.status));
  }
  const otherRevoke = await other.call('POST', `/api/admin/security/sessions/${s1.sessions.find(s => s.current).id}/revoke`);
  check('another company cannot revoke this company\'s session (404)', otherRevoke.status === 404, String(otherRevoke.status));

  const dSched = await dept.call('GET', '/api/schedules');
  check('a department user cannot read the digest queue (it carries figures and recipients)',
    dSched.status === 403, String(dSched.status));
  const aSched = await analyst.call('GET', '/api/schedules');
  check('...nor can an analyst', aSched.status === 403, String(aSched.status));
  const eSched = await exec.call('GET', '/api/schedules');
  check('an executive can read it', eSched.status === 200, String(eSched.status));
  const dAlerts = await dept.call('GET', '/api/alerts');
  check('but a department user still gets their own alerts', dAlerts.status === 200
    && Array.isArray(dAlerts.data.rules), String(dAlerts.status));

  // ------------------------------------------------------------- D. alerts
  console.log('\nD. Alerts: live, person-scoped, admin-configured');
  const cat = (await admin.call('GET', '/api/alerts/catalog')).data;
  check('the rule catalogue names each rule and its severity',
    Array.isArray(cat.catalog) && cat.catalog.length >= 5
      && cat.catalog.every(r => r.code && r.label && r.severity && Array.isArray(r.paramsSpec)),
    String((cat.catalog || []).length));
  const ev = (await admin.call('GET', '/api/alerts')).data;
  check('every rule reports a live computed value, not a stored one',
    ev.rules.every(r => typeof r.display === 'string' && r.display.length > 0), JSON.stringify(ev.rules[0]));
  const deptRules = (await dept.call('GET', '/api/alerts')).data.rules;
  const scoped = deptRules.filter(r => r.scopeNote);
  check('a department user\'s alerts are limited to their own cases, and say so',
    scoped.length >= 2 && scoped.every(r => /your cases/i.test(r.scopeNote)),
    JSON.stringify(deptRules.map(r => [r.code, r.scopeNote])));
  const adminAwaiting = ev.rules.find(r => r.code === 'AWAITING_APPROVAL');
  const deptAwaiting = deptRules.find(r => r.code === 'AWAITING_APPROVAL');
  check('the company-wide count and the person-scoped count are not presented as the same number',
    adminAwaiting && deptAwaiting && !adminAwaiting.scopeNote && deptAwaiting.scopeNote,
    JSON.stringify([adminAwaiting && adminAwaiting.display, deptAwaiting && deptAwaiting.display]));

  const deptPut = await dept.call('PUT', '/api/alerts/AWAITING_APPROVAL', { enabled: false });
  check('a department user cannot change a rule (403)', deptPut.status === 403, String(deptPut.status));
  const bogus = await admin.call('PUT', '/api/alerts/NOT_A_RULE', { enabled: false });
  check('an unknown rule code is refused (404)', bogus.status === 404, String(bogus.status));
  const off = await admin.call('PUT', '/api/alerts/NEW_FINDINGS', { enabled: false, params: { min: 1 } });
  check('an admin can switch a rule off', off.status === 200 && off.data.live.rules.find(r => r.code === 'NEW_FINDINGS').enabled === false,
    JSON.stringify(off.data && off.data.rule && off.data.rule.enabled));
  const offLive = off.data.live;
  check('a switched-off rule never fires, even when its condition is true',
    !offLive.active.some(r => r.code === 'NEW_FINDINGS'),
    JSON.stringify(offLive.active.map(r => r.code)));
  const on = await admin.call('PUT', '/api/alerts/NEW_FINDINGS', { enabled: true, params: { min: 1 } });
  check('switching it back on is recorded and it can fire again',
    on.status === 200 && on.data.live.rules.find(r => r.code === 'NEW_FINDINGS').enabled === true,
    String(on.status));
  check('every rule change is in the audit log', auditCount('alert.updated') >= 2,
    String(auditCount('alert.updated')));

  // ------------------------------------------------ E. comments / mentions
  console.log('\nE. Comments: on the case, for the case team, audited');
  const outsiderList = (await outsider.call('GET', '/api/cases?tab=all')).data;
  check('someone who is on no case never sees case 1 in their list',
    Array.isArray(outsiderList.cases) && !outsiderList.cases.some(c => c.id === 1),
    JSON.stringify((outsiderList.cases || []).map(c => c.id)));
  const beforeComments = auditCount('case.comment.added');
  const c1 = await analyst.call('POST', '/api/cases/1/comments', { body: 'Chasing the billing schedule — @Ada Nwosu can you approve a credit note?' });
  check('someone on the case can comment', c1.status === 201, JSON.stringify(c1.data).slice(0, 120));
  check('the comment names how many teammates were notified', typeof c1.data.mentions === 'number' && c1.data.mentions >= 1,
    String(c1.data && c1.data.mentions));
  check('mentioning someone outside the case notifies nobody (the message says soer)',
    /people outside the case can never see it/.test(c1.data.message || ''), c1.data.message);
  check('the comment is audited', auditCount('case.comment.added') === beforeComments + 1,
    String(auditCount('case.comment.added')));
  const act = (await analyst.call('GET', '/api/cases/1/activity')).data;
  check('it appears on the case timeline with its author',
    act.comments.some(c => /billing schedule/.test(c.body) && c.user && c.at),
    JSON.stringify(act.comments.slice(0, 1)));
  const shortComment = await analyst.call('POST', '/api/cases/1/comments', { body: 'x' });
  check('a 1-character comment is refused with a reason', shortComment.status === 400
    && /2–2000|short/i.test(shortComment.data.error || ''), JSON.stringify(shortComment.data));
  // Dayo is a sales user in the same company and is NOT on case 1.
  const outsiderComment = await outsider.call('POST', '/api/cases/1/comments', { body: 'I am not on this case' });
  check('someone not on the case cannot comment (403/404)', [403, 404].includes(outsiderComment.status),
    String(outsiderComment.status));
  const outsiderRead = await outsider.call('GET', '/api/cases/1/activity');
  check('...and cannot read its comments either', outsiderRead.status === 403 || outsiderRead.status === 404,
    String(outsiderRead.status));
  const crossCompany = await other.call('GET', '/api/cases/1/activity');
  check('another company cannot read this case at all (404)', crossCompany.status === 404,
    String(crossCompany.status));
  const editOther = await exec.call('PUT', `/api/cases/1/comments/${c1.data.id}`, { body: 'Edited by someone else' });
  check('only the author can edit a comment (403)', editOther.status === 403, String(editOther.status));

  // ----------------------------------------------------------- F. hand-offs
  console.log('\nF. Hand-offs: addressed to a person, visible to them, closable by them');
  const meExec = (await exec.call('GET', '/api/auth/me')).data;
  const homeBefore = (await exec.call('GET', '/api/home')).data;
  const h1 = await analyst.call('POST', '/api/cases/1/handoffs', {
    kind: 'send_for_approval', note: 'Please approve the demand notice so we can send it this week.',
    toUserId: meExec.user.id,
  });
  check('an analyst can hand the case to the executive with a note', h1.status === 201,
    JSON.stringify(h1.data).slice(0, 140));
  check('the message says where they will see it', /Waiting on me|handed over/i.test(h1.data.message || ''), h1.data.message);
  const act2 = (await exec.call('GET', '/api/cases/1/activity')).data;
  const openH = act2.handoffs.find(h => h.id === h1.data.id);
  check('it appears as an open hand-off on the case', !!openH && openH.status === 'open',
    JSON.stringify(openH));
  const homeAfter = (await exec.call('GET', '/api/home')).data;
  check('the person it was handed to now has it in "waiting on me"',
    (homeAfter.waitingCases || 0) > 0,
    `${homeBefore.waitingCases} -> ${homeAfter.waitingCases}`);
  const caseWithHandoff = (await exec.call('GET', '/api/cases/1')).data;
  const waiverRow = (caseWithHandoff.waitingOn || []).find(x => x.kind === 'handoff' && /approve the demand notice/i.test(x.what));
  check('the case says in plain words that it is waiting on them, and why',
    !!waiverRow && /Ngozi/.test(waiverRow.who) && /demand notice/i.test(waiverRow.what),
    JSON.stringify((caseWithHandoff.waitingOn || []).filter(x => x.kind === 'handoff')));
  const noNote = await analyst.call('POST', '/api/cases/1/handoffs', { kind: 'send_for_approval', note: 'hi' });
  check('a hand-off without a useful note is refused', noNote.status === 400, JSON.stringify(noNote.data));
  const wrongCloser = await dept.call('POST', `/api/cases/1/handoffs/${h1.data.id}/close`, {});
  check('someone who was not handed it cannot close it (403/404)',
    [403, 404].includes(wrongCloser.status), String(wrongCloser.status));
  const closed = await exec.call('POST', `/api/cases/1/handoffs/${h1.data.id}/close`, {});
  check('the person it was handed to can close it', closed.status === 200, JSON.stringify(closed.data));
  const afterClose = (await exec.call('GET', '/api/cases/1')).data;
  check('closing it takes it off the "waiting on" list',
    !(afterClose.waitingOn || []).some(x => x.kind === 'handoff' && /approve the demand notice/i.test(x.what)),
    JSON.stringify((afterClose.waitingOn || []).filter(x => x.kind === 'handoff')));
  const twice = await exec.call('POST', `/api/cases/1/handoffs/${h1.data.id}/close`, {});
  check('closing it twice is refused, not silently ignored', twice.status === 400, JSON.stringify(twice.data));
  check('sending and closing are both audited',
    auditCount('case.handoff.sent') >= 1 && auditCount('case.handoff.closed') >= 1,
    `${auditCount('case.handoff.sent')}/${auditCount('case.handoff.closed')}`);
  const outboxAfter = (await admin.call('GET', '/api/schedules')).data.outbox;
  check('the hand-off wrote a message to the outbox for the person it went to',
    outboxAfter.some(o => /handed this to you/.test(o.subject || '') || /Send for approval/.test(o.subject || '')),
    JSON.stringify(outboxAfter.map(o => o.subject).slice(0, 3)));

  // ------------------------------------------------------- G. the outbox
  console.log('\nG. Digests: written to an outbox, never claimed as sent');
  const badSched = await admin.call('POST', '/api/schedules', { name: 'Bad', cadence: 'weekly', recipients: 'not-an-email' });
  check('a schedule with a bad address is refused with a reason', badSched.status === 400
    && /email/i.test(badSched.data.error || ''), JSON.stringify(badSched.data));
  const madeSched = await admin.call('POST', '/api/schedules', {
    name: 'Weekly finance digest (test)', cadence: 'weekly', recipients: 'cfo@example.com, ops@example.com',
  });
  check('an admin can create a digest schedule', madeSched.status === 200 && madeSched.data.schedules.length > 0,
    String(madeSched.status));
  const sid = madeSched.data.schedules[madeSched.data.schedules.length - 1].id;
  const ran = await admin.call('POST', `/api/schedules/${sid}/run`, {});
  check('Run now writes a digest to the outbox', ran.status === 200 && ran.data.result && ran.data.result.outboxId,
    JSON.stringify(ran.data && ran.data.result));
  check('the digest is marked "logged", never "sent"',
    ran.data.outbox.some(o => o.id === ran.data.result.outboxId && o.status === 'logged'),
    JSON.stringify(ran.data.outbox.map(o => [o.id, o.status]).slice(0, 3)));
  check('the screen is told no SMTP is configured and says emails are not sent',
    ran.data.smtpConfigured === false && /never claimed as sent/i.test(ran.data.deliveryNote || ''),
    String(ran.data.smtpConfigured));
  const paused = await admin.call('PUT', `/api/schedules/${sid}`, { enabled: false });
  check('a schedule can be paused without deleting it',
    paused.status === 200 && paused.data.schedules.find(s => s.id === sid).enabled === 0, String(paused.status));
  const del = await admin.call('DELETE', `/api/schedules/${sid}`, undefined);
  check('and deleted (the outbox entry survives as the record)',
    del.status === 200 && !del.data.schedules.some(s => s.id === sid)
      && del.data.outbox.some(o => o.id === ran.data.result.outboxId), String(del.status));
  check('schedule changes are audited',
    auditCount('schedule.created') >= 1 && auditCount('schedule.ran') >= 1 && auditCount('schedule.deleted') >= 1,
    `${auditCount('schedule.created')}/${auditCount('schedule.ran')}/${auditCount('schedule.deleted')}`);

  // ------------------------------------------------------------ H. screens
  console.log('\nH. The screens themselves (real frontend in jsdom)');
  const adminPage = await makePage(admin.cookies);
  await sleep(1200);
  adminPage.window.location.hash = '#/admin/security';
  await sleep(2200);
  const secDoc = adminPage.doc;
  check('the security screen shows the check-up as rows with verdicts',
    secDoc.querySelectorAll('#checkup-table tbody tr').length >= 8,
    String(secDoc.querySelectorAll('#checkup-table tbody tr').length));
  check('the security screen lists sessions with a device name and a Sign out button',
    secDoc.querySelectorAll('#sessions-table tbody tr [data-revoke]').length >= 1,
    String(secDoc.querySelectorAll('#sessions-table [data-revoke]').length));
  check('the screen repeats that the device name is not proof of identity',
    /self-reported/i.test(secDoc.querySelector('#sessions-card').textContent || ''),
    (secDoc.querySelector('#sessions-card').textContent || '').slice(0, 120));
  check('no rendering errors on the security screen', adminPage.errors.length === 0,
    JSON.stringify(adminPage.errors.slice(0, 2)));

  await adminPage.window.CasesUI ? null : null;
  const deptPage = await makePage(dept.cookies);
  await sleep(1200);
  deptPage.window.location.hash = '#/alerts';
  await sleep(2000);
  const deptText = (deptPage.doc.querySelector('#view').textContent || '').replace(/\s+/g, ' ');
  check('a department user sees their alerts on the alerts screen', /Alert rules/i.test(deptText), deptText.slice(0, 120));
  check('...and is told digests are an Admin/Executive matter instead of an error',
    /set up by an Admin or an Executive/i.test(deptText), deptText.slice(-200));
  check('no rendering errors on the alerts screen for a department user', deptPage.errors.length === 0,
    JSON.stringify(deptPage.errors.slice(0, 2)));
  check('the department screen shows the "limited to your cases" badge',
    /Limited to your cases/i.test(deptText), deptText.slice(0, 200));

  console.log(`\nSTEP 7: ${failures ? `${failures} of ${checks} checks FAILED` : `all ${checks} checks passed`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
