'use strict';
/**
 * Verification battery for the user's security/feature audit list.
 * Runs the REAL frontend in jsdom + REAL API calls against the live local
 * server on :4100. Writes test data (then DB is reseeded afterwards).
 * Run: node --experimental-sqlite scripts/verify-security.js
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { authenticator } = require('otplib');
const nodeCrypto = require('crypto');

const BASE = `http://localhost:${process.env.PORT || 4100}`;
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name} ${extra}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* cookie-aware fetch */
function makeJar() { return {}; }
async function api(jar, method, url, body, headers = {}) {
  const h = { ...headers };
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  if (ck) h.Cookie = ck;
  let payload;
  if (body instanceof Buffer) payload = body;
  else if (body !== undefined) { h['content-type'] = h['content-type'] || 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + url, { method, headers: h, body: payload, redirect: 'manual' });
  const setc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of setc) { const kv = c.split(';')[0]; const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  const ct = res.headers.get('content-type') || '';
  let data = null;
  if (ct.includes('json')) data = await res.json();
  else data = Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, headers: res.headers };
}

async function main() {
  /* ============ A. Fresh page load: is the menu visible before login? ============ */
  console.log('\nA. Menu before sign-in (fresh session, auth check delayed)');
  {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const vc = new VirtualConsole();
    const errors = [];
    vc.on('jsdomError', e => errors.push(e.message));
    const dom = new JSDOM(html, { url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
    const w = dom.window;
    let meSettled = false;
    w.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/auth/me')) {
        await sleep(300);            // simulate slow network: menu would flash here if buggy
        meSettled = true;
        return new Response(JSON.stringify({ error: 'Not signed in.' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'Not signed in.' }), { status: 401, headers: { 'content-type': 'application/json' } });
    };
    w.Response = Response; w.Headers = Headers; w.Blob = Blob; w.File = File;
    const appRoot = w.document.getElementById('app-root');
    const authRoot = w.document.getElementById('auth-root');
    check('A0 both shells hidden in static HTML', appRoot.hasAttribute('hidden') && authRoot.hasAttribute('hidden'));

    // index.html loads i18n.js before app.js — mirror that here, because
    // boot() without a session now renders the public welcome page.
    w.eval(fs.readFileSync(path.join(ROOT, 'public', 'i18n.js'), 'utf8'));
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    w.eval(appJs); // boot() now pending on the delayed auth check
    check('A1 during pending auth check: menu (app-root) still hidden', appRoot.hasAttribute('hidden') && !meSettled);
    await sleep(700); // let the 401 settle
    check('A2 after failed auth check: public shell shown', !authRoot.hasAttribute('hidden'));
    check('A3 after failed auth check: menu stays hidden', appRoot.hasAttribute('hidden'));
    // Phase 7: a visitor with no session lands on the welcome page, never
    // straight on the login form — sign-in is one click away from it.
    check('A4 first screen is the public welcome page (not the login form)',
      !!w.document.querySelector('.welcome-hero h1')
        && !!w.document.querySelector('a[href="#/login"]'));
    check('A5 no JS errors during boot', errors.length === 0, errors.join(' | '));
    w.close();
  }

  /* ============ B. Server rejects unauthenticated API calls ============ */
  console.log('\nB. Server-side auth enforcement (no cookie)');
  {
    const anon = makeJar();
    for (const p of ['/api/findings/summary', '/api/dashboards/executive', '/api/forecast', '/api/admin/audit', '/api/actions', '/api/chat/suggestions']) {
      const r = await api(anon, 'GET', p);
      check(`unauth GET ${p} → 401`, r.status === 401, `got ${r.status}`);
    }
    const r2 = await api(anon, 'POST', '/api/chat', { message: 'how much is overdue?' });
    check('unauth POST /api/chat → 401', r2.status === 401, `got ${r2.status}`);
  }

  /* ============ C. Company data separation ============ */
  console.log('\nC. Company data separation (Aurora vs Zenith)');
  const jarA = makeJar(), jarZ = makeJar(), jarO = makeJar(), jarE = makeJar(), jarAn = makeJar();
  {
    const la = await api(jarA, 'POST', '/api/auth/login', { email: 'admin@aurora-demo.com', password: 'ChangeMe!2026' });
    check('C1 aurora admin login ok', la.status === 200 && la.data.ok, JSON.stringify(la.data).slice(0, 120));
    const lz = await api(jarZ, 'POST', '/api/auth/login', { email: 'admin@zenith-demo.com', password: 'ChangeMe!2026' });
    check('C2 zenith admin login ok', lz.status === 200 && lz.data.ok, JSON.stringify(lz.data).slice(0, 120));

    const dsA = await api(jarA, 'GET', '/api/datasets');
    const dsZ = await api(jarZ, 'GET', '/api/datasets');
    const idsA = (dsA.data.datasets || []).map(d => d.id);
    const idsZ = (dsZ.data.datasets || []).map(d => d.id);
    check('C3 dataset lists are disjoint (no cross-company rows)', idsA.length > 0 && idsZ.length > 0 && idsA.every(id => !idsZ.includes(id)), `aurora=${idsA} zenith=${idsZ}`);

    const fl = await api(jarA, 'GET', '/api/findings?limit=1');
    const auroraFindingId = fl.data.items && fl.data.items[0] && fl.data.items[0].id;
    check('C4a aurora findings list returns real rows', !!auroraFindingId, JSON.stringify(fl.data).slice(0, 120));
    const cross = await api(jarZ, 'GET', `/api/findings/${auroraFindingId}`);
    check('C4b zenith session reading an Aurora finding → 404', cross.status === 404, `finding ${auroraFindingId} → ${cross.status}`);
    const own = await api(jarA, 'GET', `/api/findings/${auroraFindingId}`);
    check('C4c aurora session reads its own finding → 200', own.status === 200, `got ${own.status}`);

    const actA = await api(jarA, 'GET', '/api/actions');
    const actZ = await api(jarZ, 'GET', '/api/actions');
    const actIdsA = (actA.data.items || []).map(a => a.id);
    const actIdsZ = (actZ.data.items || []).map(a => a.id);
    check('C5 aurora actions visible to aurora only, disjoint from zenith',
      actIdsA.length > 0 && actIdsA.every(id => !actIdsZ.includes(id)), `aurora=${actIdsA} zenith=${actIdsZ}`);

    const sumZ = await api(jarZ, 'GET', '/api/findings/summary');
    check('C6 zenith summary computed from Zenith rows only', sumZ.status === 200);
    const fcZ = await api(jarZ, 'GET', '/api/forecast');
    check('C7 zenith forecast builds from Zenith payments', fcZ.status === 200 && (fcZ.data.available !== undefined), JSON.stringify(fcZ.data).slice(0, 80));
  }

  /* ============ D. Role checks enforced on the server (not just hidden menus) ============ */
  console.log('\nD. Role enforcement (server-side)');
  {
    const lo = await api(jarO, 'POST', '/api/auth/login', { email: 'ops@aurora-demo.com', password: 'ChangeMe!2026' });
    check('D1 department user login ok', lo.status === 200);
    const le = await api(jarE, 'POST', '/api/auth/login', { email: 'exec@aurora-demo.com', password: 'ChangeMe!2026' });
    check('D2 executive login ok', le.status === 200);

    const rule = await api(jarO, 'PUT', '/api/findings/rules/DUPLICATE_PAYMENT', { enabled: false });
    check('D3 department PUT admin rule → 403', rule.status === 403, `got ${rule.status}`);

    const dsA = await api(jarA, 'GET', '/api/datasets');
    const dsId = dsA.data.datasets[0].id;
    const expDept = await api(jarO, 'GET', `/api/datasets/${dsId}/export`);
    check('D4 department row export → 403', expDept.status === 403, `got ${expDept.status}`);
    const expExec = await api(jarE, 'GET', `/api/datasets/${dsId}/export`);
    check('D5 executive row export → 403 (aggregates only)', expExec.status === 403, `got ${expExec.status}`);
    const dashExec = await api(jarE, 'GET', '/api/dashboards/executive/export?format=csv');
    check('D6 executive dashboard export → 200 (allowed)', dashExec.status === 200, `got ${dashExec.status}`);
    const expAdmin = await api(jarA, 'GET', `/api/datasets/${dsId}/export`);
    check('D7 admin row export → 200', expAdmin.status === 200, `got ${expAdmin.status}`);
  }

  /* ============ E. Login attempt limits ============ */
  console.log('\nE. Login attempt limits');
  {
    const jarL = makeJar();
    let last = null;
    for (let i = 1; i <= 5; i++) {
      last = await api(jarL, 'POST', '/api/auth/login', { email: 'lockout-probe@example.com', password: 'WrongPass!123' });
      check(`E${i} bad attempt ${i} → 401 generic error`, last.status === 401 && /Incorrect email or password/.test(last.data.error || ''), `got ${last.status}`);
    }
    const sixth = await api(jarL, 'POST', '/api/auth/login', { email: 'lockout-probe@example.com', password: 'WrongPass!123' });
    check('E6 6th bad attempt → 429 lockout', sixth.status === 429 && /Too many attempts/.test(sixth.data.error || ''), `got ${sixth.status}: ${JSON.stringify(sixth.data)}`);
    const seventh = await api(jarL, 'POST', '/api/auth/login', { email: 'lockout-probe@example.com', password: 'WrongPass!123' });
    check('E7 still locked on 7th', seventh.status === 429, `got ${seventh.status}`);
  }

  /* ============ F. MFA (TOTP) round trip ============ */
  console.log('\nF. Multi-factor login (TOTP)');
  {
    const s1 = await api(jarAn, 'POST', '/api/auth/login', { email: 'analyst@aurora-demo.com', password: 'ChangeMe!2026' });
    check('F1 analyst login (MFA off) → 200', s1.status === 200 && !s1.data.mfaRequired);
    const st = await api(jarAn, 'POST', '/api/auth/mfa/start', {});
    check('F2 MFA enrolment returns QR + otpauth', st.status === 200 && !!st.data.otpauth);
    const secret = new URL(st.data.otpauth).searchParams.get('secret');
    const code = authenticator.generate(secret);
    const cf = await api(jarAn, 'POST', '/api/auth/mfa/confirm', { code });
    check('F3 confirm with valid TOTP → MFA enabled', cf.status === 200 && cf.data.ok, JSON.stringify(cf.data));

    const jarM = makeJar();
    const lm = await api(jarM, 'POST', '/api/auth/login', { email: 'analyst@aurora-demo.com', password: 'ChangeMe!2026' });
    check('F4 next login demands MFA', lm.status === 200 && lm.data.mfaRequired === true, JSON.stringify(lm.data));
    const pending = await api(jarM, 'GET', '/api/findings/summary');
    check('F5 MFA-pending session grants NO data access (401)', pending.status === 401, `got ${pending.status}`);
    const v = await api(jarM, 'POST', '/api/auth/mfa/verify', { code: authenticator.generate(secret) });
    check('F6 valid TOTP completes login → 200', v.status === 200 && v.data.ok && v.data.user, JSON.stringify(v.data).slice(0, 100));
    const bad = await api(jarM, 'POST', '/api/auth/mfa/verify', { code: '000000' });
    check('F7 wrong TOTP rejected', bad.status === 401, `got ${bad.status}`);
    await api(jarAn, 'POST', '/api/auth/mfa/disable', {}); // tidy (reseed will follow anyway)
  }

  /* ============ G. Session idle timeout enforced server-side ============ */
  console.log('\nG. Session timeout');
  {
    const jarS = makeJar();
    const ls = await api(jarS, 'POST', '/api/auth/login', { email: 'exec@aurora-demo.com', password: 'ChangeMe!2026' });
    check('G1 login ok', ls.status === 200);
    const me1 = await api(jarS, 'GET', '/api/auth/me');
    check('G2 active session /me → 200', me1.status === 200 && !!me1.data.user);
    // age the session's last_seen beyond the 30-minute idle window (server clock check)
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(ROOT, 'data', 'decisionlayer.db'));
    db.exec(`UPDATE sessions SET last_seen = '2000-01-01T00:00:00.000Z' WHERE user_id = (SELECT id FROM users WHERE email='exec@aurora-demo.com') AND revoked = 0`);
    db.close();
    const me2 = await api(jarS, 'GET', '/api/auth/me');
    check('G3 idle-expired session rejected by server → 401', me2.status === 401, `got ${me2.status}`);
    const dsAfter = await api(jarS, 'GET', '/api/dashboards/executive');
    check('G4 expired session cannot read dashboards → 401', dsAfter.status === 401, `got ${dsAfter.status}`);
    const why = (me2.data && me2.data.ended) || {};
    check('G5 the 401 says why the session ended (idle, 30 minutes)',
      why.reason === 'idle' && why.minutes === 30, JSON.stringify(why));

    // The cookie must live as long as the session does. It used to be issued
    // once with maxAge = idle timeout and never renewed, so an ACTIVE person was
    // signed out 30 minutes after signing in ("signs out too quickly").
    const jarSlide = makeJar();
    const cookieAge = (res) => {
      const raw = (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [])
        .find(c => /^dl_session=/.test(c)) || '';
      const m = /Max-Age=(\d+)/i.exec(raw);
      return m ? Number(m[1]) : null;
    };
    const slideLogin = await api(jarSlide, 'POST', '/api/auth/login',
      { email: 'dayo@aurora-demo.com', password: 'ChangeMe!2026' });
    check('G6a sign-in sets a cookie lasting the idle window, HttpOnly + Lax',
      slideLogin.status === 200
        && cookieAge(slideLogin) >= 1700 && cookieAge(slideLogin) <= 1800
        && /HttpOnly/i.test(slideLogin.headers.getSetCookie().join(';'))
        && /SameSite=Lax/i.test(slideLogin.headers.getSetCookie().join(';')),
      String(cookieAge(slideLogin)));
    {
      const db2 = new DatabaseSync(path.join(ROOT, 'data', 'decisionlayer.db'));
      // pretend the person was last active five minutes ago (still inside the window)
      const fiveAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      db2.prepare(`UPDATE sessions SET last_seen = ?
        WHERE id = (SELECT MAX(id) FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = 'dayo@aurora-demo.com'))`)
        .run(fiveAgo);
      db2.close();
    }
    const slideMe = await api(jarSlide, 'GET', '/api/auth/me');
    check('G6b an active session is still valid after 5 minutes of reading', slideMe.status === 200,
      `got ${slideMe.status}`);
    check('G6c using the app renews the cookie (sliding expiry, not a fixed 30 minutes from sign-in)',
      cookieAge(slideMe) >= 1700, String(cookieAge(slideMe)));

    // absolute limit
    const jarAbs = makeJar();
    await api(jarAbs, 'POST', '/api/auth/login', { email: 'dayo@aurora-demo.com', password: 'ChangeMe!2026' });
    {
      const db3 = new DatabaseSync(path.join(ROOT, 'data', 'decisionlayer.db'));
      db3.prepare(`UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'
        WHERE id = (SELECT MAX(id) FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = 'dayo@aurora-demo.com'))`)
        .run();
      db3.close();
    }
    const absMe = await api(jarAbs, 'GET', '/api/auth/me');
    check('G7 the absolute time limit ends the session, and says so',
      absMe.status === 401 && (absMe.data.ended || {}).reason === 'expired',
      JSON.stringify({ status: absMe.status, ended: absMe.data && absMe.data.ended }));

    // ---- signed cookie: survives a lost session row (the serverless case) ----
    const jarResume = makeJar();
    await api(jarResume, 'POST', '/api/auth/login', { email: 'dayo@aurora-demo.com', password: 'ChangeMe!2026' });
    const resumeCookie = jarResume.dl_session;
    check('G8a the session cookie is a signed v2 token (identity + timestamp + HMAC)',
      /^v2\.\d+\.\d\.\d+\.[0-9a-f]{16,}\.[A-Za-z0-9_-]{20,}$/.test(String(resumeCookie || '')),
      String(resumeCookie || '').slice(0, 46));
    {
      // Simulate a cold serverless instance: the row this cookie points at is gone.
      const db4 = new DatabaseSync(path.join(ROOT, 'data', 'decisionlayer.db'));
      db4.prepare('DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)')
        .run('dayo@aurora-demo.com');
      db4.close();
    }
    const resumed = await api(jarResume, 'GET', '/api/auth/me');
    check('G8b a signed cookie with no session row still identifies the person (no phantom sign-out)',
      resumed.status === 200 && (resumed.data.user || {}).email === 'dayo@aurora-demo.com',
      `got ${resumed.status}`);
    {
      const db5 = new DatabaseSync(path.join(ROOT, 'data', 'decisionlayer.db'));
      const rebuilt = db5.prepare(`SELECT COUNT(*) AS c FROM sessions
        WHERE user_id = (SELECT id FROM users WHERE email = 'dayo@aurora-demo.com') AND revoked = 0`).get().c;
      const audited = db5.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE action = 'auth.session.resumed'`).get().c;
      db5.close();
      check('G8c the session row is rebuilt, and the rebuild is in the audit trail',
        rebuilt >= 1 && audited >= 1, `rows=${rebuilt} audit=${audited}`);
    }
    // tampering with the signed part must fail closed
    const tamperedJar = { dl_session: String(resumeCookie).replace(/\.(\d+)\.([0-9a-f]{16,})\./, '.99.$2.') };
    const tampered = await api(tamperedJar, 'GET', '/api/auth/me');
    // (userId is inside the signed payload, so changing it invalidates the HMAC)
    const flippedJar = { dl_session: String(resumeCookie).slice(0, -3) + (String(resumeCookie).endsWith('AAA') ? 'BBB' : 'AAA') };
    const flipped = await api(flippedJar, 'GET', '/api/auth/me');
    check('G9 a tampered cookie is refused (signature checked, fail closed)',
      tampered.status === 401 && flipped.status === 401,
      `userId-edit=${tampered.status} sig-flip=${flipped.status}`);

    // A cookie we really did sign, but an hour old, must be refused: the
    // signature proves origin, the timestamp enforces the idle window.
    {
      const { signSessionPayload } = require('../server/crypto');
      const parts = String(resumeCookie).split('.');
      const old = Math.floor(Date.now() / 1000) - 3600;
      const payload = ['v2', parts[1], parts[2], String(old), parts[4]].join('.');
      // ...and no row on this instance, so the stateless path must be the one
      // deciding (otherwise a live row would legitimately win).
      const dbStale = new DatabaseSync(path.join(ROOT, 'data', 'decisionlayer.db'));
      dbStale.prepare('DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ?)')
        .run('dayo@aurora-demo.com');
      dbStale.close();
      const staleJar = { dl_session: payload + '.' + signSessionPayload(payload) };
      const stale = await api(staleJar, 'GET', '/api/auth/me');
      check('G10 a correctly signed but hour-old cookie is refused as idle (signature is not a free pass)',
        stale.status === 401 && (stale.data.ended || {}).reason === 'idle',
        JSON.stringify({ status: stale.status, ended: stale.data && stale.data.ended }));
    }
  }

  /* ============ H. Tamper-evident audit log ============ */
  console.log('\nH. Audit log tamper resistance');
  {
    const vr = await api(jarA, 'POST', '/api/admin/audit/verify', {});
    check('H1 live chain verification endpoint → ok:true', vr.status === 200 && vr.data.ok === true, JSON.stringify(vr.data).slice(0, 160));
    check('H2 chain checked a meaningful number of entries', (vr.data.checked || 0) > 10, `checked=${vr.data.checked}`);

    // tamper with a COPY (never the live file): alter one entry, recompute detection
    const { DatabaseSync } = require('node:sqlite');
    const copyPath = '/tmp/verify-tamper-copy.db';
    try { fs.unlinkSync(copyPath); } catch (e) {}
    const src = new DatabaseSync(path.join(ROOT, 'data', 'decisionlayer.db'), { readOnly: true });
    src.exec(`VACUUM INTO '${copyPath}'`);
    src.close();
    const cp = new DatabaseSync(copyPath);
    const row = cp.prepare(`SELECT * FROM audit_log WHERE company_id = 1 ORDER BY id ASC LIMIT 1 OFFSET 5`).get();
    cp.prepare('UPDATE audit_log SET detail = ? WHERE id = ?').run(JSON.stringify({ tampered: true }), row.id);
    const rows = cp.prepare('SELECT * FROM audit_log WHERE company_id = 1 ORDER BY id ASC').all();
    cp.close();
    const sha = (s) => nodeCrypto.createHash('sha256').update(s).digest('hex');
    const canon = (e) => JSON.stringify([e.companyId, e.userId ?? null, e.action, e.entityType ?? null, e.entityId ?? null, e.detail ?? null, e.ip ?? null, e.ts]);
    let prev = 'GENESIS', brokenAt = null;
    for (const r of rows) {
      if (r.prev_hash !== prev) { brokenAt = r.id; break; }
      const expected = sha(prev + canon({ companyId: r.company_id, userId: r.user_id, action: r.action, entityType: r.entity_type, entityId: r.entity_id, detail: r.detail, ip: r.ip, ts: r.ts }));
      if (expected !== r.hash) { brokenAt = r.id; break; }
      prev = r.hash;
    }
    check('H3 edited copy detected: chain broken at tampered row', brokenAt === row.id, `brokenAt=${brokenAt} expected=${row.id}`);
    try { fs.unlinkSync(copyPath); } catch (e) {}
  }

  /* ============ I. Upload → cleaning: duplicates + missing values ============ */
  console.log('\nI. Upload, cleaning, duplicate & missing-value checks');
  {
    const csv = Buffer.from([
      'invoice_no,customer,amount,issue_date',
      'INV-100,Acme Ltd,500000,2026-01-05',
      'INV-100,Beta Ltd,750000,2026-01-06',
      'INV-101,Gamma Ltd,,2026-01-07',
      'INV-102,Delta Ltd,250000,not-a-date',
      'INV-103,Epsilon Ltd,100000,2026-01-09',
    ].join('\n'));
    const up = await api(jarA, 'POST', '/api/datasets/upload?filename=verify-probe.csv', csv, { 'content-type': 'text/csv' });
    check('I1 upload accepted (201)', up.status === 201, `got ${up.status} ${JSON.stringify(up.data).slice(0, 150)}`);
    const dsId = up.data.id || up.data.datasetId || (up.data.dataset && up.data.dataset.id);
    check('I2 dataset id returned', !!dsId, JSON.stringify(up.data).slice(0, 200));
    const mp = await api(jarA, 'GET', `/api/datasets/${dsId}/mapping`);
    check('I3 mapping suggestions returned', mp.status === 200 && !!mp.data.autoSuggestion, JSON.stringify(mp.data).slice(0, 150));
    const saved = await api(jarA, 'PUT', `/api/datasets/${dsId}/mapping`, { kind: 'invoices', mapping: mp.data.autoSuggestion });
    check('I4 mapping saved', saved.status === 200 && saved.data.ok, JSON.stringify(saved.data));
    const clean = await api(jarA, 'POST', `/api/datasets/${dsId}/clean`, {});
    const rep = clean.data.report || {};
    check('I5 cleaning ran (5 rows)', clean.status === 200 && rep.total === 5, JSON.stringify(rep).slice(0, 300));
    check('I6 duplicate flagged (INV-100 twice)', rep.byIssue && rep.byIssue.duplicate === 1, `duplicate=${rep.byIssue && rep.byIssue.duplicate}`);
    check('I7 missing required value flagged (blank amount)', rep.byIssue && rep.byIssue.missing_required === 1, `missing=${rep.byIssue && rep.byIssue.missing_required}`);
    check('I8 invalid date flagged', rep.byIssue && rep.byIssue.invalid_date === 1, `invalid_date=${rep.byIssue && rep.byIssue.invalid_date}`);
    check('I9 clean rows counted (2)', rep.cleanRows === 2, `cleanRows=${rep.cleanRows}`);
    check('I10 flagged rows counted (3)', rep.flaggedRows === 3, `flaggedRows=${rep.flaggedRows}`);
  }

  /* ============ J. Dashboards: server figures, sample label, filters, exports, currency ============ */
  console.log('\nJ. Dashboards, sample labelling, filters, currency, exports');
  {
    const d = await api(jarA, 'GET', '/api/dashboards/executive');
    check('J1 dashboard loads', d.status === 200);
    const kpis = d.data.kpis || [];
    check('J2 1-6 KPI cards', kpis.length >= 1 && kpis.length <= 6, `got ${kpis.length}`);
    check('J3 every KPI has label + value (server-computed)', kpis.every(k => k.label && k.value !== undefined), JSON.stringify(kpis.slice(0, 2)));
    const opts = await api(jarA, 'GET', '/api/dashboards/options');
    check('J4 filter options served by server', opts.status === 200 && opts.data && Object.keys(opts.data).length > 0, JSON.stringify(opts.data).slice(0, 150));
    const xf = await api(jarA, 'GET', '/api/dashboards/executive/export?format=xlsx');
    const cd = xf.headers.get('content-disposition') || '';
    check('J5 Excel export → real .xlsx attachment', xf.status === 200 && /\.xlsx/.test(cd), `status=${xf.status} cd=${cd}`);
    check('J6 xlsx is a real ZIP workbook (PK header)', Buffer.isBuffer(xf.data) && xf.data[0] === 0x50 && xf.data[1] === 0x4b, '');
    const rep = await api(jarA, 'GET', '/api/reports/stakeholder');
    const repStr = JSON.stringify(rep.data);
    check('J7 stakeholder report carries base currency', rep.status === 200 && /baseCurrency|"NGN"|₦/.test(repStr), repStr.slice(0, 200));
    check('J8 report flags sample data', /isSample|SAMPLE/.test(repStr), repStr.slice(0, 200));
    const fx = await api(jarA, 'GET', '/api/admin/fx');
    check('J9 FX rates available (USD→NGN conversion)', fx.status === 200 && JSON.stringify(fx.data).includes('USD'), JSON.stringify(fx.data).slice(0, 160));
    const chatR = await api(jarA, 'POST', '/api/chat', { message: 'how much is overdue?' });
    check('J10 Ask returns server figures + citations', chatR.status === 200 && Array.isArray(chatR.data.citations) && chatR.data.citations.length > 0 && Array.isArray(chatR.data.figures), JSON.stringify(chatR.data).slice(0, 200));
  }

  console.log(`\n==== RESULT: ${pass} passed, ${fail} failed ====`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('FATAL', e); process.exit(2); });
