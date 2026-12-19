'use strict';
/* Temp API probe for the case layer (deleted before commit). */
const B = 'http://localhost:4100';
async function jar() {
  const c = {};
  const capture = (r) => {
    const set = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    for (const s of set) { const kv = s.split(';')[0]; c[kv.split('=')[0]] = kv.slice(kv.indexOf('=') + 1); }
  };
  return {
    async login(email) {
      const r = await fetch(B + '/api/auth/login', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'ChangeMe!2026' }) });
      capture(r);
      const j = await r.json();
      if (!Object.keys(c).length) throw new Error('login failed ' + email + ' ' + JSON.stringify(j));
      return j;
    },
    async call(method, path, body) {
      const r = await fetch(B + path, { method, headers: { 'content-type': 'application/json',
        cookie: Object.entries(c).map(([k, v]) => k + '=' + v).join('; '), origin: B },
        body: body ? JSON.stringify(body) : undefined });
      capture(r);
      let j = null; try { j = await r.json(); } catch (e) {}
      return { status: r.status, j };
    },
  };
}
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  const e = extra === undefined ? 'undefined' : JSON.stringify(extra);
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + ' :: ' + String(e).slice(0, 260)); }
};

(async () => {
  const admin = await jar(); await admin.login('admin@aurora-demo.com');
  const ngozi = await jar(); await ngozi.login('ngozi@aurora-demo.com');
  const tunde = await jar(); await tunde.login('tunde@aurora-demo.com');
  const femi = await jar(); await femi.login('femi@aurora-demo.com');
  const chidi = await jar(); await chidi.login('analyst@aurora-demo.com');
  ok('all five logins', true);

  const list = await admin.call('GET', '/api/cases?tab=all');
  ok('admin sees 3 cases', list.status === 200 && list.j.cases.length === 3, list.status === 200 ? list.j.cases.length : list);
  ok('case1 sample label', list.j.cases.some(c => c.id === 1 && c.sample && /public company reports/.test(c.sampleLabel)));
  const nl = await ngozi.call('GET', '/api/cases?tab=waiting');
  ok('Ngozi waiting on case1', nl.status === 200 && nl.j.cases.some(c => c.id === 1 && c.waiting.waiting), nl.j.cases && nl.j.cases.map(c => [c.id, c.waiting]));
  const fl = await femi.call('GET', '/api/cases?tab=waiting');
  ok('Femi waiting on case3', fl.status === 200 && fl.j.cases.length === 1 && fl.j.cases[0].id === 3, fl.j.cases && fl.j.cases.map(c => [c.id, c.waiting]));
  const cl = await chidi.call('GET', '/api/cases?tab=all');
  ok('non-member empty list', cl.status === 200 && cl.j.cases.length === 0, cl);

  const hdr = await admin.call('GET', '/api/cases/1');
  ok('header 200 + banner + levels', hdr.status === 200 && hdr.j.banner.includes('Admin') && hdr.j.levels.data === 'edit' && hdr.j.levels.actions === 'view', hdr.status === 200 ? hdr.j.levels : hdr);
  ok('stageInfo Action proposed', hdr.j.stageInfo && hdr.j.stageInfo.current === 'Action proposed' && hdr.j.stageInfo.canAdvance === true, hdr.j.stageInfo);
  ok('stats found>0 approved=0 received=0', hdr.j.stats.found > 0 && hdr.j.stats.approved === 0 && hdr.j.stats.received === 0, hdr.j.stats);
  ok('open handoff visible', hdr.j.openHandoffs.length === 1, hdr.j.openHandoffs);

  const findings = await admin.call('GET', '/api/cases/1/findings');
  ok('case1 findings = 5', findings.status === 200 && findings.j.findings.length === 5, findings.status === 200 ? findings.j.findings.length : findings);

  const ledSeed = await admin.call('GET', '/api/cases/1/ledger');
  ok('seed expected entry present', ledSeed.status === 200 && ledSeed.j.entries.some(e => e.decision === 'expected'), ledSeed.j && ledSeed.j.entries && ledSeed.j.entries.length);
  ok('seed totals found>0 approved=0 received=0', ledSeed.j.totals.found > 0 && ledSeed.j.totals.approved === 0 && ledSeed.j.totals.received === 0, ledSeed.j.totals);

  const nd = await ngozi.call('GET', '/api/cases/1/data');
  ok('exec Data = 403', nd.status === 403, nd.status);
  const nt = await ngozi.call('GET', '/api/cases/1/team');
  ok('exec Team = 403', nt.status === 403, nt.status);
  const na = await ngozi.call('GET', '/api/cases/1/actions');
  ok('exec sees proposed with canApprove', na.status === 200 && na.j.actions.some(a => a.status === 'proposed' && a.canApprove), na.status === 200 ? na.j.actions.map(a => [a.status, a.canApprove]) : na);

  const tPropose = await tunde.call('POST', '/api/cases/1/actions', { title: 'Probe: request billing evidence pack', expectedValue: 1000 });
  ok('analyst proposes', tPropose.status === 201, tPropose);
  const tApprove = await tunde.call('POST', `/api/cases/1/actions/${tPropose.j.id}/approve`, { note: 'self approve attempt' });
  ok('self-approve = 403', tApprove.status === 403, tApprove.status);
  const nApprove = await ngozi.call('POST', `/api/cases/1/actions/${tPropose.j.id}/approve`, { note: 'Approved - evidence pack requested.' });
  ok('exec approves others', nApprove.status === 200, nApprove);
  const ledAfter = await admin.call('GET', '/api/cases/1/ledger');
  ok('approval wrote case ledger + approved total', ledAfter.j.entries.some(e => e.decision === 'case_action_approved') && ledAfter.j.totals.approved > 0, ledAfter.j.totals);

  const fd = await femi.call('GET', '/api/cases/3/data');
  ok('dept Data = 403', fd.status === 403, fd.status);
  const fAct = await femi.call('GET', '/api/cases/3/actions');
  ok('dept own-unit task canStart', fAct.status === 200 && fAct.j.actions.some(a => a.canStart), fAct.status === 200 ? fAct.j.actions.map(a => [a.status, a.unit, a.canStart]) : fAct);
  const fLed = await femi.call('POST', '/api/cases/3/ledger', { decision: 'received', amount: 100, evidence: '' });
  ok('confirm without proof = 400', fLed.status === 400, fLed.status);
  const fLed2 = await femi.call('POST', '/api/cases/3/ledger', { decision: 'received', amount: 100, evidence: 'Bank statement line 4491 dated 18 Dec' });
  ok('confirm with proof = 201', fLed2.status === 201, fLed2);
  const vSame = await femi.call('POST', '/api/cases/3/ledger', { decision: 'received_verified' });
  ok('same-person verify = 403', vSame.status === 403, vSame.status);
  const vNgozi = await ngozi.call('POST', '/api/cases/3/ledger', { decision: 'received_verified' });
  ok('exec second check = 201', vNgozi.status === 201, vNgozi);
  const ledG = await femi.call('GET', '/api/cases/3/ledger');
  ok('received counted, found/approved separate', ledG.status === 200 && ledG.j.totals.received === 100 && ledG.j.totals.found > 0 && ledG.j.totals.approved > 0, ledG.j && ledG.j.totals);

  const c404 = await chidi.call('GET', '/api/cases/1');
  ok('non-member case = 404', c404.status === 404, c404.status);
  const sw1 = await chidi.call('POST', '/api/cases/switch-user', { userId: 1 });
  ok('non-admin switcher = 403', sw1.status === 403, sw1.status);
  const swUsers = await admin.call('GET', '/api/cases/switchable');
  const ngoziId = swUsers.j.users.find(x => x.email === 'ngozi@aurora-demo.com').id;
  const sw2 = await admin.call('POST', '/api/cases/switch-user', { userId: ngoziId });
  ok('admin switches', sw2.status === 200, sw2);
  const me2 = await admin.call('GET', '/api/auth/me');
  ok('viewingAs present', me2.status === 200 && me2.j.viewingAs && me2.j.viewingAs.originalName === 'Ada Nwosu', me2.j && me2.j.viewingAs);
  const asN = await admin.call('GET', '/api/cases?tab=all');
  ok('switched identity sees 2 cases', asN.status === 200 && asN.j.cases.length === 2, asN.status === 200 ? asN.j.cases.length : asN);
  const swb = await admin.call('POST', '/api/cases/switch-back', {});
  ok('switch back', swb.status === 200, swb.status);
  const me3 = await admin.call('GET', '/api/auth/me');
  ok('back to Ada', me3.status === 200 && !me3.j.viewingAs && me3.j.user.name === 'Ada Nwosu', me3.j && me3.j.user && me3.j.user.name);

  const mx = await admin.call('GET', '/api/cases/matrix');
  ok('matrix effective table', mx.status === 200 && mx.j.effective.data.executive === 'none', mx.j && mx.j.effective && mx.j.effective.data);
  const mxPut = await tunde.call('PUT', '/api/cases/matrix', { cells: { data: { executive: 'view' } } });
  ok('analyst matrix PUT = 403', mxPut.status === 403, mxPut.status);

  const cm = await tunde.call('POST', '/api/cases/1/comments', { tab: 'overview', body: 'Probe comment with @Ngozi mention' });
  ok('comment + mention', cm.status === 201 && cm.j.mentions >= 1, cm);
  const ho = await tunde.call('POST', '/api/cases/1/handoffs', { kind: 'send_for_approval', note: '' });
  ok('handoff note required = 400', ho.status === 400, ho.status);

  const led1 = await tunde.call('POST', '/api/cases/1/ledger', { decision: 'expected', amount: 500, label: 'probe expected' });
  ok('analyst expected = 201', led1.status === 201, led1);
  const led2 = await tunde.call('POST', '/api/cases/1/ledger', { decision: 'sign', note: 'trying to sign' });
  ok('analyst sign = 403', led2.status === 403, led2.status);

  const stageB = await tunde.call('POST', '/api/cases/1/stage', { to: 'Findings' });
  ok('backward w/o reason = 400', stageB.status === 400, stageB.status);
  const stageB2 = await tunde.call('POST', '/api/cases/1/stage', { to: 'Findings', reason: 'Billing schedule not confirmed yet' });
  ok('backward with reason = 200', stageB2.status === 200, stageB2);
  const stageAdv = await femi.call('POST', '/api/cases/3/stage', { to: 'Money received' });
  ok('dept advances own stage', stageAdv.status === 200, stageAdv);
  const stageWrong = await femi.call('POST', '/api/cases/2/stage', { to: 'Action proposed' });
  ok('non-member stage = 404', stageWrong.status === 404, stageWrong.status);

  const exp = await ngozi.call('GET', '/api/cases/1/export?tab=findings');
  ok('exec export csv', exp.status === 200, exp.status);
  const fexp = await femi.call('GET', '/api/cases/3/export?tab=findings');
  ok('dept export = 403', fexp.status === 403, fexp.status);

  const an = await tunde.call('GET', '/api/cases/1/analysis');
  ok('analyst analysis available', an.status === 200 && an.j.available === true && an.j.derived, an.status === 200 ? { avail: an.j.available, score: an.j.derived && an.j.derived.riskScore } : an);
  const anRun = await tunde.call('POST', '/api/cases/1/analysis/run', { slipMonths: 24, lossPct: 15 });
  ok('analyst re-runs what-if', anRun.status === 200 && anRun.j.scenarios, anRun.status);
  const anF = await femi.call('GET', '/api/cases/3/analysis');
  ok('dept Analysis = 403', anF.status === 403, anF.status);

  const rep = await admin.call('GET', '/api/cases/1/report');
  ok('report view', rep.status === 200 && rep.j.case && rep.j.generatedBy === 'Ada Nwosu', rep.status);

  const team = await tunde.call('GET', '/api/cases/1/team');
  ok('analyst team owner view', team.status === 200 && team.j.canEdit === true && team.j.members.length === 4, team.status === 200 ? team.j.members.length : team);
  const addBad = await tunde.call('POST', '/api/cases/1/members', { userId: await chidiId(tunde), caseRole: 'executive' });
  async function chidiId(j) { const u = await j.call('GET', '/api/cases/1/team'); return u.j.available.find(x => x.email === 'analyst@aurora-demo.com').id; }
  ok('analyst can add member', addBad.status === 201, addBad);
  const exAdd = await ngozi.call('POST', '/api/cases/1/members', { userId: 999999, caseRole: 'executive' });
  ok('exec Team POST = 403', exAdd.status === 403, exAdd.status);

  console.log(fail ? `\nPROBE FAILED: ${fail} (passed ${pass})` : `\nALL PROBES PASSED (${pass})`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('PROBE ERROR:', e); process.exit(1); });
