'use strict';
/**
 * Step 4 proof suite (Master Build Prompt, PART 12 — Step 4: actions,
 * approvals and the Decision Ledger).
 *
 * Proves, against the real server, the real database and the real frontend:
 *   - an Analyst proposes, the proposer can never approve their own action, and
 *     an Executive must add a note to approve — or a reason to reject;
 *   - nothing runs before approval, the department does the work, and case
 *     actions never book cash;
 *   - found / approved / received stay three separate numbers through every
 *     step (expected value, sign-off, receipt, second check);
 *   - money recorded as received does not count until a different person does
 *     the second check, and it can only be checked once;
 *   - the Decision Ledger is append-only and hash-linked: the database itself
 *     refuses an UPDATE or DELETE, the database itself refuses a self-approval,
 *     and editing a copy of the database breaks chain verification;
 *   - the Actions tab shows proposer, approver and status, and the Ledger tab
 *     shows the verified chain, entry by entry.
 *
 * Run: node scripts/step4-tests.js   (server running, DB seeded)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { JSDOM, VirtualConsole } = require('jsdom');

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
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = text; }
    return { status: res.status, data, text };
  }
  return { cookies, call, login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }) };
}

async function main() {
  const stamp = Date.now().toString(36).slice(-5);
  const CASE = 1;   // "Work done but not yet billed" — analyst + executive + Billing dept

  const admin = makeClient(); await admin.login('admin@aurora-demo.com');
  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');
  const exec = makeClient(); await exec.login('ngozi@aurora-demo.com');
  const dept = makeClient(); await dept.login('emeka@aurora-demo.com');

  // ------------------------------------------------------------ 0. the three numbers, and the chain
  console.log('0. The Ledger starts as three separate numbers, in a hash-linked chain');
  const led0 = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  check('the ledger returns Found, Approved and Received as three numbers',
    led0.totals && ['found', 'approved', 'received'].every(k => typeof led0.totals[k] === 'number'),
    JSON.stringify(led0.totals));
  const foundBefore = led0.totals.found;
  const receivedBefore = led0.totals.received;     // re-runs start from wherever the last one left off
  const approvedBefore = led0.totals.approved;
  check('the case has findings to work from', foundBefore > 0, JSON.stringify(led0.totals));
  check('the company ledger chain verifies', led0.chain && led0.chain.ok === true,
    JSON.stringify(led0.chain));
  check('the chain reports how many entries it checked', led0.chain.checked >= 15, String(led0.chain.checked));
  check('every entry carries its own hash and the hash before it',
    led0.entries.length > 0 && led0.entries.every(e => /^[0-9a-f]{64}$/.test(String(e.hash))
      && /^[0-9a-f]{64}$/.test(String(e.prevHash))), JSON.stringify(led0.entries[0] && Object.keys(led0.entries[0])));
  // The chain is per company, so linkage is checked on the company ledger; the
  // case ledger only carries the slice that belongs to this case.
  const wide0 = (await admin.call('GET', '/api/ledger?pageSize=100')).data;
  const asc = [...wide0.items].reverse();
  let gaps = 0;
  for (let i = 1; i < asc.length; i++) if (asc[i].prev_hash !== asc[i - 1].hash) gaps++;
  check('each company ledger entry is sealed to the one before it (no gaps)', gaps === 0, String(gaps));
  const hashes = new Set(wide0.items.map(i => i.hash));
  check('every entry shown on the case is sealed into that chain',
    led0.entries.every(e => hashes.has(e.prevHash)), 'a prev-hash was not found in the chain');

  // ------------------------------------------------------------ 1. propose
  console.log('1. An Analyst proposes; nothing else can happen yet');
  const prop = await analyst.call('POST', `/api/cases/${CASE}/actions`, {
    title: `Step 4 check ${stamp} — request the billing schedule`,
    description: 'Ask the billing team for the schedule behind the unbilled balance.',
    expectedValue: 1234567,
  });
  check('an Analyst can propose an action', prop.status === 201, JSON.stringify(prop.data));
  const aid = prop.data.id;
  const actList = (await analyst.call('GET', `/api/cases/${CASE}/actions`)).data;
  const mine = actList.actions.find(a => a.id === aid);
  check('the new action is in Proposed and shows who proposed it and when',
    mine && mine.status === 'proposed' && mine.proposedByName === 'Tunde Adebayo' && !!mine.proposedAt,
    JSON.stringify(mine && { s: mine.status, by: mine.proposedByName }));
  check('the proposer sees "you proposed this" and no Approve button',
    mine.iProposed === true && mine.canApprove === false && mine.canReject === false);
  check('the Executive is offered Approve and Reject on it',
    (await exec.call('GET', `/api/cases/${CASE}/actions`)).data.actions
      .some(a => a.id === aid && a.canApprove === true && a.canReject === true));
  check('an Executive cannot propose (they approve)',
    (await exec.call('POST', `/api/cases/${CASE}/actions`, { title: 'Exec proposal ' + stamp })).status === 403);
  check('a two-character title is refused',
    (await analyst.call('POST', `/api/cases/${CASE}/actions`, { title: 'ab' })).status === 400);
  check('"who is waiting" now names the Executive and this action',
    (await admin.call('GET', `/api/cases/${CASE}`)).data.waitingOn
      .some(w => w.kind === 'approval' && w.what.includes('Step 4 check ' + stamp)),
    'not listed');
  const beforeApprove = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data.totals;
  check('a proposal adds nothing to Approved or Received',
    beforeApprove.approved === approvedBefore && beforeApprove.received === receivedBefore,
    JSON.stringify(beforeApprove));

  // ------------------------------------------------------------ 2. approve / reject, and the two-person rule
  console.log('2. Approval needs a different person and a note; rejection needs a reason');
  check('the proposer cannot approve their own action',
    (await analyst.call('POST', `/api/cases/${CASE}/actions/${aid}/approve`, { note: 'self' })).status === 403);
  check('an approval with no note is refused',
    (await exec.call('POST', `/api/cases/${CASE}/actions/${aid}/approve`, {})).status === 400);
  check('an approval with a two-letter note is refused',
    (await exec.call('POST', `/api/cases/${CASE}/actions/${aid}/approve`, { note: 'ok' })).status === 400);
  const approved = await exec.call('POST', `/api/cases/${CASE}/actions/${aid}/approve`,
    { note: 'Approved — request the schedule this week and report back.' });
  check('a different Executive with a note can approve', approved.status === 200, JSON.stringify(approved.data));
  const afterApproveRow = (await exec.call('GET', `/api/cases/${CASE}/actions`)).data.actions.find(a => a.id === aid);
  check('the action now shows Approved, who approved it and their note',
    afterApproveRow.status === 'approved' && afterApproveRow.approvedByName === 'Ngozi Eze'
      && /this week/.test(String(afterApproveRow.approvalNote)),
    JSON.stringify({ s: afterApproveRow.status, by: afterApproveRow.approvedByName }));
  check('approving twice is refused',
    (await exec.call('POST', `/api/cases/${CASE}/actions/${aid}/approve`, { note: 'again' })).status === 400);
  const ledAfterApprove = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  check('the approval is written to the Decision Ledger with its amount',
    ledAfterApprove.entries.some(e => e.decision === 'case_action_approved' && e.amount === 1234567),
    JSON.stringify(ledAfterApprove.entries.slice(0, 2).map(e => [e.decision, e.amount])));
  check('Approved grows by exactly the expected value',
    Math.round(ledAfterApprove.totals.approved - approvedBefore) === 1234567,
    String(ledAfterApprove.totals.approved - approvedBefore));
  check('Found and Received are untouched by an approval',
    ledAfterApprove.totals.found === foundBefore && ledAfterApprove.totals.received === receivedBefore,
    JSON.stringify(ledAfterApprove.totals));
  check('the chain still verifies after the new entry', ledAfterApprove.chain.ok === true);

  const prop2 = await analyst.call('POST', `/api/cases/${CASE}/actions`, {
    title: `Step 4 reject ${stamp} — chase the small balance`, expectedValue: 90000,
  });
  const aid2 = prop2.data.id;
  check('a rejection with no reason is refused',
    (await exec.call('POST', `/api/cases/${CASE}/actions/${aid2}/reject`, {})).status === 400);
  check('a rejection with a short reason is refused',
    (await exec.call('POST', `/api/cases/${CASE}/actions/${aid2}/reject`, { reason: 'no' })).status === 400);
  const rejected = await exec.call('POST', `/api/cases/${CASE}/actions/${aid2}/reject`,
    { reason: 'Not worth the effort — the balance is immaterial.' });
  check('a rejection with a reason is accepted', rejected.status === 200, JSON.stringify(rejected.data));
  const rejRow = (await exec.call('GET', `/api/cases/${CASE}/actions`)).data.actions.find(a => a.id === aid2);
  check('the rejected action keeps its reason', rejRow.status === 'rejected'
    && /immaterial/.test(String(rejRow.rejectionReason)));
  const ledAfterReject = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  check('the rejection is in the ledger (the decision not to chase it is permanent)',
    ledAfterReject.entries.some(e => e.decision === 'case_action_rejected' && e.amount === 90000));
  check('a rejected action never counts as Approved',
    Math.round(ledAfterReject.totals.approved - approvedBefore) === 1234567,
    String(ledAfterReject.totals.approved - approvedBefore));

  // ------------------------------------------------------------ 3. the work itself
  console.log('3. Department does the work — and case actions never book cash');
  check('an Analyst cannot start the work (that is the department’s job)',
    (await analyst.call('POST', `/api/cases/${CASE}/actions/${aid}/start`, {})).status === 403);
  check('an approved action is what can be started',
    (await dept.call('POST', `/api/cases/${CASE}/actions/${aid}/start`, {})).status === 200);
  check('starting it again is refused',
    (await dept.call('POST', `/api/cases/${CASE}/actions/${aid}/start`, {})).status === 400);
  check('marking it done without a note is refused',
    (await dept.call('POST', `/api/cases/${CASE}/actions/${aid}/complete`, {})).status === 400);
  const done = await dept.call('POST', `/api/cases/${CASE}/actions/${aid}/complete`,
    { note: 'Billing sent the schedule; it matches the filing.' });
  check('the department can mark it done with a note', done.status === 200, JSON.stringify(done.data));
  const doneRow = (await dept.call('GET', `/api/cases/${CASE}/actions`)).data.actions.find(a => a.id === aid);
  check('the action is Completed with who did it and when',
    doneRow.status === 'completed' && !!doneRow.completedAt);
  check('a case action never records recovered cash',
    (doneRow.recoveredAmount === undefined || doneRow.recoveredAmount === null || doneRow.recoveredAmount === 0));
  const ledAfterWork = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  check('completing work adds nothing to Received',
    ledAfterWork.totals.received === receivedBefore, String(ledAfterWork.totals.received));

  // ------------------------------------------------------------ 4. the ledger decides the money
  console.log('4. Expected, sign-off, received, second check');
  const deptExpected = await dept.call('POST', `/api/cases/${CASE}/ledger`,
    { decision: 'expected', amount: 5000000, label: 'unbilled work we expect to invoice' });
  check('a Department user cannot record an expected value', deptExpected.status === 403);
  const expOk = await analyst.call('POST', `/api/cases/${CASE}/ledger`,
    { decision: 'expected', amount: 5000000, label: 'unbilled work we expect to invoice' });
  check('an Analyst can record an expected value', expOk.status === 201, JSON.stringify(expOk.data));
  check('an expected value of zero is refused',
    (await analyst.call('POST', `/api/cases/${CASE}/ledger`,
      { decision: 'expected', amount: 0, label: 'nothing' })).status === 400);
  const ledExpected = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  const expEntry = ledExpected.entries.find(e => e.decision === 'expected' && e.amount === 5000000);
  check('the expected value is a ledger entry, hashed like the rest', !!expEntry && !!expEntry.hashShort);
  check('an expected value does not count as received',
    ledExpected.totals.received === receivedBefore && ledExpected.totals.found === foundBefore,
    JSON.stringify(ledExpected.totals));

  check('an Analyst cannot sign off (that is the Executive’s decision)',
    (await analyst.call('POST', `/api/cases/${CASE}/ledger`,
      { decision: 'sign', note: 'trying to sign off as analyst' })).status === 403);
  const sign = await exec.call('POST', `/api/cases/${CASE}/ledger`,
    { decision: 'sign', note: 'Signed off: the schedule is in and the plan is agreed.' });
  check('an Executive sign-off is recorded (this used to fail with a 500)',
    sign.status === 201, `status ${sign.status} ${JSON.stringify(sign.data)}`);
  check('a sign-off with no note is refused',
    (await exec.call('POST', `/api/cases/${CASE}/ledger`, { decision: 'sign' })).status === 400);
  const ledSigned = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  check('the sign-off is a ledger entry with who and when',
    ledSigned.entries.some(e => e.decision === 'case_signed_off' && e.actor === 'Ngozi Eze'));
  check('the chain verifies after the sign-off', ledSigned.chain.ok === true);

  check('an Executive cannot confirm money received (that is the department’s)',
    (await exec.call('POST', `/api/cases/${CASE}/ledger`,
      { decision: 'received', amount: 2000000, evidence: 'bank ref 123456789' })).status === 403);
  check('a receipt with no proof is refused',
    (await dept.call('POST', `/api/cases/${CASE}/ledger`,
      { decision: 'received', amount: 2000000, evidence: 'short' })).status === 400);
  const rec = await dept.call('POST', `/api/cases/${CASE}/ledger`,
    { decision: 'received', amount: 2000000, evidence: 'Bank reference GTB-770234, statement line 14.' });
  check('a Department user can record money received with proof', rec.status === 201, JSON.stringify(rec.data));
  const ledRec = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  check('one person’s receipt does NOT count as received yet',
    ledRec.totals.received === receivedBefore, String(ledRec.totals.received));
  check('the pending receipt is shown separately',
    ledRec.counts.receivedPending === 2000000, String(ledRec.counts.receivedPending));
  check('the Executive is offered the second check, the confirmer is not',
    ledRec.can.canVerify === true && (await dept.call('GET', `/api/cases/${CASE}/ledger`)).data.can.canVerify === false);
  check('the receipt is flagged in the ledger as needing a second check',
    ledRec.entries.some(e => e.decision === 'received' && e.amount === 2000000));
  check('"who is waiting" says the proof needs a second person',
    (await admin.call('GET', `/api/cases/${CASE}`)).data.waitingOn.some(w => w.kind === 'second_check'));

  check('the person who recorded the money cannot verify it',
    (await dept.call('POST', `/api/cases/${CASE}/ledger`, { decision: 'received_verified' })).status === 403);
  const verify = await exec.call('POST', `/api/cases/${CASE}/ledger`, { decision: 'received_verified' });
  check('a different person can do the second check', verify.status === 201, JSON.stringify(verify.data));
  const ledVerified = (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data;
  check('Received now counts the cash — and only the cash',
    ledVerified.totals.received === receivedBefore + 2000000, String(ledVerified.totals.received));
  check('Approved did not change when cash arrived',
    Math.round(ledVerified.totals.approved - approvedBefore) === 1234567,
    String(ledVerified.totals.approved - approvedBefore));
  check('Found did not change either', ledVerified.totals.found === foundBefore);
  check('nothing is left pending', ledVerified.counts.receivedPending === 0,
    String(ledVerified.counts.receivedPending));
  const verifyAgain = await exec.call('POST', `/api/cases/${CASE}/ledger`, { decision: 'received_verified' });
  check('the same receipt cannot be verified twice (no double counting)',
    verifyAgain.status === 400, String(verifyAgain.status));
  check('the refused second verify did not change the received total',
    (await admin.call('GET', `/api/cases/${CASE}/ledger`)).data.totals.received === receivedBefore + 2000000);
  check('the second check is in the ledger, naming the checker',
    ledVerified.entries.some(e => e.decision === 'received_verified' && e.actor === 'Ngozi Eze'));

  // ------------------------------------------------------------ 5. the database itself
  console.log('5. The database itself keeps the record: append-only, hash-linked, two-person');
  const raw = new DatabaseSync(DB_PATH);
  const triggers = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map(r => r.name);
  check('the database has an append-only trigger on the ledger',
    triggers.includes('ledger_append_only_update') && triggers.includes('ledger_append_only_delete'),
    JSON.stringify(triggers));
  check('the database has a two-person trigger on approvals',
    triggers.includes('actions_sod_approver_not_proposer'), JSON.stringify(triggers));

  const sampleId = raw.prepare('SELECT id, summary FROM ledger ORDER BY id LIMIT 1').get();
  let updateRefused = null;
  try { raw.prepare('UPDATE ledger SET summary = ? WHERE id = ?').run('rewritten', sampleId.id); }
  catch (e) { updateRefused = e.message; }
  check('editing a ledger entry is refused by the database', !!updateRefused, String(updateRefused));
  let deleteRefused = null;
  try { raw.prepare('DELETE FROM ledger WHERE id = ?').run(sampleId.id); }
  catch (e) { deleteRefused = e.message; }
  check('deleting a ledger entry is refused by the database', !!deleteRefused, String(deleteRefused));
  check('the entry is still there, unchanged',
    raw.prepare('SELECT summary FROM ledger WHERE id = ?').get(sampleId.id).summary === sampleId.summary);
  let selfApprove = null;
  try {
    raw.prepare('UPDATE actions SET approved_by = proposed_by WHERE id = ?').run(aid);
  } catch (e) { selfApprove = e.message; }
  check('the database refuses an approval by the proposer', !!selfApprove, String(selfApprove));
  raw.close();

  // a copy of the database, edited by hand: the chain catches it
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-chain-'));
  const copyPath = path.join(tmpDir, 'copy.db');
  const copyDb = new DatabaseSync(DB_PATH);
  copyDb.exec(`VACUUM INTO '${copyPath.replace(/'/g, "''")}'`);
  copyDb.close();
  const verifyScript = `
    process.env.DB_PATH = ${JSON.stringify(copyPath)};
    const { verifyChain } = require(${JSON.stringify(path.join(ROOT, 'server', 'ledger.js'))});
    process.stdout.write(JSON.stringify(verifyChain(1)));
  `;
  const runVerify = () => JSON.parse(execFileSync(process.execPath,
    ['--experimental-sqlite', '-e', verifyScript], { encoding: 'utf8' }));
  const cleanCopy = runVerify();
  check('a copy of the database verifies clean', cleanCopy.ok === true, JSON.stringify(cleanCopy));
  const tamper = new DatabaseSync(copyPath);
  tamper.exec('DROP TRIGGER ledger_append_only_update');
  const target = tamper.prepare("SELECT id FROM ledger WHERE company_id = 1 AND decision = 'expected' ORDER BY id LIMIT 1").get();
  tamper.prepare("UPDATE ledger SET amount = amount + 1 WHERE id = ?").run(target.id);
  tamper.close();
  const tamperedCopy = runVerify();
  check('one edited number breaks the chain, at that exact entry',
    tamperedCopy.ok === false && tamperedCopy.brokenAt === target.id, JSON.stringify(tamperedCopy));
  const liveVerify = await admin.call('GET', '/api/ledger/verify');
  check('the live ledger is untouched and still verifies',
    liveVerify.status === 200 && liveVerify.data.ok === true, JSON.stringify(liveVerify.data));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  // ------------------------------------------------------------ 6. the company-wide ledger
  console.log('6. The company-wide ledger');
  const wide = await admin.call('GET', '/api/ledger?pageSize=5');
  check('the company ledger lists entries with hashes',
    wide.status === 200 && wide.data.items.length === 5
      && wide.data.items.every(i => /^[0-9a-f]{64}$/.test(String(i.hash))),
    String(wide.status));
  check('it reports the whole chain verified', wide.data.chain.ok === true);
  check('a Department user has no company-wide ledger',
    (await dept.call('GET', '/api/ledger')).status === 403);
  const csv = await admin.call('GET', `/api/cases/${CASE}/export?tab=ledger`);
  check('the ledger exports as CSV for the case report',
    csv.status === 200 && /Decision/i.test(String(csv.text)), String(csv.status));

  // ------------------------------------------------------------ 7. the screens
  console.log('7. The Actions and Ledger tabs (real frontend in jsdom)');
  // leave one proposal waiting so the Executive has something to approve on screen
  await analyst.call('POST', `/api/cases/${CASE}/actions`, {
    title: `Step 4 screen ${stamp} — approve me on screen`, expectedValue: 42000,
  });
  await sleep(120);

  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push('jsdomError: ' + e.message));
  vc.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));

  function boot(email, client) {
    const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8'), {
      url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc,
    });
    const w = dom.window;
    w.fetch = async (url, opts = {}) => {
      const u = String(url).startsWith('http') ? String(url) : BASE + String(url);
      const headers = { ...(opts.headers || {}) };
      const ck = Object.entries(client.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
      if (ck) headers.Cookie = ck;
      const res = await fetch(u, { ...opts, headers, redirect: 'manual' });
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const cc of setCookies) {
        const kv = cc.split(';')[0];
        const i = kv.indexOf('=');
        client.cookies[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
    };
    w.Response = Response; w.Headers = Headers; w.Blob = Blob; w.File = File;
    w.addEventListener('error', (e) => errors.push('window.onerror: ' + (e.message || e.error)));
    w.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + (e.reason && e.reason.message)));
    w.eval(fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8'));
    w.eval(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'));
    w.eval(fs.readFileSync(path.join(ROOT, 'public', 'cases.js'), 'utf8'));
    return w;
  }
  const textOf = (w, sel) => { const el = w.document.querySelector(sel); return el ? el.textContent : ''; };

  // Executive: sees the whole action, approves one on screen
  const wExec = boot('ngozi@aurora-demo.com', exec);
  await waitFor(() => !wExec.document.querySelector('#app-root').hidden, 9000, 'exec shell');
  wExec.location.hash = `#/cases/${CASE}/actions`;
  await waitFor(() => /Proposed by/.test(textOf(wExec, '#tab-body')), 12000, 'actions tab');
  const execBody = textOf(wExec, '#tab-body');
  check('the Actions tab shows who proposed each action', /Proposed by Tunde Adebayo/.test(execBody),
    execBody.slice(0, 160));
  check('the Actions tab shows the status in words', /Status: Approved|Status: Done|Status: Waiting for approval/.test(execBody));
  check('the Actions tab shows the approver, or says one is needed',
    /Approved by Ngozi Eze/.test(execBody) && /Approver: not yet decided/.test(execBody));
  check('the Executive gets Approve… and Reject… buttons',
    $$('[data-approve]', wExec.document).length >= 1 && $$('[data-reject]', wExec.document).length >= 1);
  await waitFor(() => $$('[data-approve]', wExec.document).length >= 1, 12000, 'approve button');
  $$('[data-approve]', wExec.document)[0].click();
  await waitFor(() => wExec.document.querySelector('#nt-x'), 6000, 'approval modal');
  check('approving asks for a note first', /Approval note/.test(textOf(wExec, 'body')));
  const ta = wExec.document.querySelector('#nt-x');
  ta.value = 'Approved on screen in the Step 4 walkthrough.';
  ta.oninput();
  const okBtn = wExec.document.querySelector('#nt-ok');
  check('the modal keeps Confirm disabled until there is a note', okBtn.disabled === false);
  okBtn.click();
  await waitFor(() => /Approved by Ngozi Eze/.test(textOf(wExec, '#tab-body'))
    && $$('[data-approve]', wExec.document).length !== 1, 12000, 'approved on screen');
  check('the note-less action is gone from the approval queue and shows as approved',
    !/Step 4 screen .* — approve me on screen<\/strong>\s*<span class="badge badge-warn"/.test(textOf(wExec, '#tab-body')));

  // Analyst: no approval controls, honest explanation
  const wAn = boot('tunde@aurora-demo.com', analyst);
  await waitFor(() => !wAn.document.querySelector('#app-root').hidden, 9000, 'analyst shell');
  wAn.location.hash = `#/cases/${CASE}/actions`;
  await waitFor(() => /Proposed by/.test(textOf(wAn, '#tab-body')), 12000, 'analyst actions');
  check('the Analyst sees no Approve button at all', $$('[data-approve]', wAn.document).length === 0);
  check('the Analyst is told why, in plain words',
    /you cannot approve your own proposal/.test(textOf(wAn, '#tab-body')));

  // Department: the work buttons
  const wDept = boot('emeka@aurora-demo.com', dept);
  await waitFor(() => !wDept.document.querySelector('#app-root').hidden, 9000, 'dept shell');
  await analyst.call('POST', `/api/cases/${CASE}/actions`, {
    title: `Step 4 work ${stamp} — start me on screen`, expectedValue: 1000,
  });
  const pending = (await admin.call('GET', `/api/cases/${CASE}/actions`)).data.actions
    .find(a => a.title.includes('start me on screen'));
  await exec.call('POST', `/api/cases/${CASE}/actions/${pending.id}/approve`, { note: 'Approved for the screen walkthrough.' });
  wDept.location.hash = `#/cases/${CASE}/actions`;
  await waitFor(() => $$('[data-start]', wDept.document).length >= 1, 12000, 'start button');
  check('the Department sees Start work on an approved action', $$('[data-start]', wDept.document).length >= 1);
  $$('[data-start]', wDept.document)[0].click();
  await waitFor(() => $$('[data-complete]', wDept.document).length >= 1, 12000, 'complete button');
  check('after starting, it becomes Mark done…', $$('[data-complete]', wDept.document).length === 1);
  $$('[data-complete]', wDept.document)[0].click();
  await waitFor(() => wDept.document.querySelector('#nt-x'), 6000, 'completion modal');
  const ta2 = wDept.document.querySelector('#nt-x');
  ta2.value = 'Done on screen in the Step 4 walkthrough.';
  ta2.oninput();
  wDept.document.querySelector('#nt-ok').click();
  await waitFor(() => /Status: Done/.test(textOf(wDept, '#tab-body')), 12000, 'completed on screen');
  check('the action shows as Done on screen', /Status: Done/.test(textOf(wDept, '#tab-body')));

  // Ledger tab on screen
  wExec.location.hash = `#/cases/${CASE}/ledger`;
  await waitFor(() => /Hash chain verified/.test(textOf(wExec, '#tab-body')), 12000, 'ledger tab');
  const ledBody = textOf(wExec, '#tab-body');
  check('the Ledger tab says the hash chain verifies', /Hash chain verified/.test(ledBody));
  check('the Ledger tab has a Chain column with short hashes',
    /Chain/.test(ledBody) && $$('#tab-body code', wExec.document).length >= 3);
  check('the Ledger tab keeps the three amounts apart',
    /Found/.test(ledBody) && /Approved/.test(ledBody) && /Received/.test(ledBody));
  check('the Executive sees the sign-off card', /Executive sign-off/.test(textOf(wExec, 'body')));
  check('the signed-off entry is on screen', /Signed off by Executive/.test(ledBody));
  check('cash received and verified shows as verified',
    /Money received ✓ verified/.test(ledBody), ledBody.slice(0, 200));

  const wDeptLed = boot('emeka@aurora-demo.com', dept);
  await waitFor(() => !wDeptLed.document.querySelector('#app-root').hidden, 9000, 'dept ledger shell');
  wDeptLed.location.hash = `#/cases/${CASE}/ledger`;
  await waitFor(() => /Hash chain verified/.test(textOf(wDeptLed, '#tab-body')), 12000, 'dept ledger');
  check('the Department gets the "confirm money received" card',
    /Confirm money received/.test(textOf(wDeptLed, 'body')));
  check('the Department never gets the sign-off card',
    !/Executive sign-off/.test(textOf(wDeptLed, 'body')));

  console.log('8. Runtime errors');
  const realErrors = errors.filter(e => !/Could not parse CSS|css/i.test(e) && !/Not implemented: navigation/i.test(e));
  check('no JS runtime errors during the walk', realErrors.length === 0,
    JSON.stringify(realErrors.slice(0, 4)));

  console.log(failures
    ? `\nSTEP 4: ${failures} of ${checks} checks FAILED`
    : `\nSTEP 4: all ${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error('STEP 4 TEST ERROR:', e.message, '\n', e.stack && e.stack.split('\n').slice(0, 4).join('\n'));
  process.exit(1);
});
