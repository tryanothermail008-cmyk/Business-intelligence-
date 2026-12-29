/* ============================================================
   Decision Layer - Phase 1 frontend
   Vanilla JS SPA: hash router, no build step, works on slow links.
   All figures come from the server (computed by code). The UI only
   renders what the API returns - it never invents numbers.
   ============================================================ */
'use strict';
(() => {

/* ---------------- tiny helpers ---------------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  user: null,
  glossary: null,
  dashFilters: {},
  currentDatasetTab: 'preview',
};

// Navigation sequence: every async view bumps it on start and re-checks after
// each await, so a slow response can never overwrite a newer view.
let viewSeq = 0;

function money(n, ccy) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return 'n/a';
  try {
    return new Intl.NumberFormat('en-NG', { style: 'currency', currency: ccy || 'NGN', maximumFractionDigits: 0 }).format(n);
  } catch (e) {
    return `${ccy || 'NGN'} ${Number(n).toLocaleString()}`;
  }
}
function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (!v) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0, x = v;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return `${x < 10 && i > 0 ? x.toFixed(1) : Math.round(x)} ${units[i]}`;
}
function num(n) { return Number(n || 0).toLocaleString(); }

/* ---------------- toasts ---------------- */
/* ---- drafts on the account (shared by every screen that collects typing) ----
 * A draft is a small object stored per person via /api/drafts/:key, so a
 * refresh, a sign-out or another device finds it again. Screens keep their own
 * in-memory copy; these helpers debounce the write and never throw.
 */
const draftTimers = {};
async function draftGet(key) {
  try {
    const r = await api(`/api/drafts/${encodeURIComponent(key)}`);
    return r && r.payload ? { ...r.payload, savedAt: r.updatedAt } : null;
  } catch (e) { return null; }
}
function draftPut(key, payload, delay = 400) {
  if (draftTimers[key]) clearTimeout(draftTimers[key]);
  draftTimers[key] = setTimeout(() => {
    api(`/api/drafts/${encodeURIComponent(key)}`, { method: 'PUT', body: { payload } }).catch(() => { /* offline */ });
  }, delay);
}
function draftClear(key) {
  if (draftTimers[key]) { clearTimeout(draftTimers[key]); delete draftTimers[key]; }
  api(`/api/drafts/${encodeURIComponent(key)}`, { method: 'DELETE' }).catch(() => { /* offline */ });
}

function toast(message, kind = '', ms = 4200) {
  const wrap = $('#toasts');
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.setAttribute('role', kind === 'bad' ? 'alert' : 'status');
  t.innerHTML = `<span>${esc(message)}</span><button aria-label="Dismiss">×</button>`;
  t.querySelector('button').onclick = () => t.remove();
  wrap.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

/* ---------------- modal ---------------- */
let lastFocus = null;
function openModal(html, { wide = false } = {}) {
  lastFocus = document.activeElement;
  const bd = $('#modal-backdrop');
  const m = $('#modal');
  m.className = 'modal' + (wide ? ' wide' : '');
  m.innerHTML = html;
  bd.hidden = false;
  const focusable = m.querySelector('input, select, textarea, button');
  if (focusable) focusable.focus();
  return m;
}
function closeModal() {
  $('#modal-backdrop').hidden = true;
  $('#modal').innerHTML = '';
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
$('#modal-backdrop').addEventListener('click', (e) => { if (e.target.id === 'modal-backdrop') closeModal(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#modal-backdrop').hidden) closeModal();
    else if (!$('#search-overlay').hidden) closeSearch();
  }
});

function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false, requireText = null }) {
  return new Promise((resolve) => {
    const m = openModal(`
      <h2 id="modal-title">${esc(title)}</h2>
      <p class="small" style="color:var(--ink-2)">${message}</p>
      ${requireText ? `<div class="field"><label for="cd-text">Type <span class="code-inline">${esc(requireText)}</span> to confirm</label>
        <input type="text" id="cd-text" autocomplete="off"></div>` : ''}
      <div class="modal-actions">
        <button class="btn" id="cd-cancel">Cancel</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="cd-ok" ${requireText ? 'disabled' : ''}>${esc(confirmLabel)}</button>
      </div>`);
    $('#cd-cancel', m).onclick = () => { closeModal(); resolve(false); };
    if (requireText) {
      const inp = $('#cd-text', m);
      inp.oninput = () => { $('#cd-ok', m).disabled = inp.value.trim() !== requireText; };
    }
    $('#cd-ok', m).onclick = () => { closeModal(); resolve(true); };
  });
}

/* ---------------- api ---------------- */
async function api(path, { method = 'GET', body, raw = false, headers = {}, silent401 = false } = {}) {
  const opts = { method, headers: { ...headers }, credentials: 'same-origin' };
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof File) && typeof body !== 'string') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  } else if (body !== undefined) {
    opts.body = body;
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    throw new Error('Cannot reach the server. Check your connection and try again.');
  }
  if (res.status === 401) {
    let ended = null;
    try {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) ended = (await res.json()).ended || null;
    } catch (e) { ended = null; }
    if (!silent401) showLogin(sessionEndedMessage(ended));
    throw new Error('Signed out.');
  }
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) data = await res.json();
  if (!res.ok) {
    if (data && data.error === 'password_change_required') {
      forcePasswordChange();
      throw new Error(data.message || 'Set a new password to continue.');
    }
    const msg = (data && (data.error || data.message)) || `Request failed (${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  if (raw) return res;
  return data;
}

/**
 * Why the session ended, in the person's own words. The server says which
 * limit was hit (idle / absolute / revoked / disabled) so the message is not
 * the generic "something went wrong".
 */
function sessionEndedMessage(ended) {
  const mins = ended && ended.minutes;
  switch (ended && ended.reason) {
    case 'idle':
      return `You were signed out after ${mins || 30} minutes without activity. Sign in again to continue.`;
    case 'expired':
      return 'Your session reached its time limit. Sign in again to continue.';
    case 'revoked':
      return 'That session was signed out. Sign in again to continue.';
    case 'disabled':
      return 'This account is no longer active. Ask an Admin to re-enable it.';
    default:
      return 'Your session ended. Sign in again to continue.';
  }
}

/**
 * The phone tab bar (Overview / Cases / Actions / Reports / More) and its
 * "More" sheet belong to the signed-in app. They must never appear on the
 * public homepage, the sign-in screens or the sample pages — those are for
 * visitors who are not signed in (and whose links would only bounce back to
 * sign-in). `hidden` is enough because the stylesheet has
 * `[hidden] { display: none !important; }`.
 */
function setAppChrome(on) {
  const nav = $('#bottom-nav');
  const sheet = $('#more-sheet');
  const moreBtn = $('#more-sheet-btn');
  if (nav) {
    nav.hidden = !on;
    if (on) nav.removeAttribute('aria-hidden'); else nav.setAttribute('aria-hidden', 'true');
  }
  if (moreBtn) moreBtn.setAttribute('aria-expanded', 'false');
  if (sheet) sheet.hidden = true;
  document.body.classList.toggle('is-signed-in', !!on);
}

/* ---------------- auth screens ---------------- */
function authShell(inner) {
  const root = $('#auth-root');
  setAppChrome(false);
  root.hidden = false;
  $('#app-root').hidden = true;
  root.innerHTML = `
    <div class="auth-side">
      <div>
        <div class="brand" style="margin-bottom:30px">
          <span class="brand-mark"><svg width="26" height="26" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d7a5a"/><path d="M8 21h4v3H8zm6-6h4v9h-4zm6-6h4v15h-4z" fill="#fff"/></svg></span>
          <span class="brand-name" style="color:#fff;font-size:18px">Decision Layer</span>
        </div>
        <h1>Find the money your data already knows about.</h1>
        <p>Decision Layer sits on top of your existing data and BI tools - it doesn't replace them. It finds revenue leakage, explains it in plain language, and proves what every decision delivered.</p>
        <ul class="auth-points">
          <li>Role-based access down to business unit, enforced on the server</li>
          <li>Tamper-resistant audit log of every login, view, export and change</li>
          <li>Each company's data fully isolated - encrypted in transit and at rest</li>
          <li>Every figure calculated by code, never guessed</li>
        </ul>
      </div>
      <p class="small" style="color:#64748b">Decision Layer · sample deployment — every figure computed server-side, never guessed.</p>
    </div>
    <div class="auth-panel"><div class="auth-card">${inner}</div></div>`;
  return root;
}

const DEMO_ACCOUNTS = [
  { email: 'admin@aurora-demo.com', role: 'Admin - users, data, security' },
  { email: 'analyst@aurora-demo.com', role: 'Analyst - investigates findings' },
  { email: 'exec@aurora-demo.com', role: 'Executive - impact & approvals' },
  { email: 'ops@aurora-demo.com', role: 'Department - Lagos Operations only' },
  { email: 'admin@zenith-demo.com', role: 'Admin of a SECOND company (isolation)' },
];

function showLogin(message = '', opts = {}) {
  const mfa = opts.mfa;
  authShell(`
    <div class="brand">
      <span class="brand-mark"><svg width="24" height="24" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d7a5a"/><path d="M8 21h4v3H8zm6-6h4v9h-4zm6-6h4v15h-4z" fill="#fff"/></svg></span>
      <span class="brand-name">Decision Layer</span>
    </div>
    <h2>${mfa ? 'Extra sign-in check' : 'Sign in'}</h2>
    <p class="small muted" style="margin-top:-4px">${mfa
      ? 'Enter the 6-digit code from your authenticator app.'
      : 'Decision intelligence for large companies.'}</p>
    ${message ? `<div class="alert alert-error" role="alert">${esc(message)}</div>` : ''}
    ${mfa ? `
      <form id="mfa-form">
        <div class="field">
          <label for="mfa-code">Authentication code</label>
          <input id="mfa-code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="8" required autofocus placeholder="123456">
        </div>
        <button class="btn btn-primary" style="width:100%" type="submit">Verify &amp; sign in</button>
      </form>
      <p class="small muted" style="margin-top:14px"><a href="#" id="mfa-back">← Use a different account</a></p>
    ` : `
      <form id="login-form">
        <div class="field">
          <label for="login-email">Work email</label>
          <input id="login-email" type="email" autocomplete="username" required autofocus placeholder="you@company.com">
        </div>
        <div class="field">
          <label for="login-password">Password</label>
          <input id="login-password" type="password" autocomplete="current-password" required placeholder="••••••••••">
        </div>
        <button class="btn btn-primary" style="width:100%" type="submit">Sign in</button>
        <p class="small" style="margin-top:12px"><a href="#/forgot">Forgot your password?</a></p>
        <p class="small"><a href="#/signup">New here? Create a workspace</a></p>
      </form>
      <div id="sso-box" class="hidden">
        <div class="spread" style="align-items:center;gap:10px;margin-top:14px">
          <hr style="flex:1;border:none;border-top:1px solid var(--line,#e5e7eb)">
          <span class="small muted">or</span>
          <hr style="flex:1;border:none;border-top:1px solid var(--line,#e5e7eb)">
        </div>
        <div id="sso-options"></div>
      </div>
      <div class="demo-box">
        <strong>DEMO ACCOUNTS</strong> - sample environment, all share password <span class="code-inline">ChangeMe!2026</span>
        <div class="table-wrap"><table><tbody>
          ${DEMO_ACCOUNTS.map(a => `<tr>
            <td>${esc(a.email)}</td><td class="muted">${esc(a.role)}</td>
            <td><button type="button" data-fill="${esc(a.email)}">fill</button></td></tr>`).join('')}
        </tbody></table></div>
      </div>
    `}`);

  if (mfa) {
    $('#mfa-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const r = await api('/api/auth/mfa/verify', { method: 'POST', body: { code: $('#mfa-code').value } });
        enterApp(r.user);
      } catch (err) { showLogin(err.message, { mfa: true }); }
    };
    $('#mfa-back').onclick = (e) => { e.preventDefault(); showLogin(); };
    return;
  }

  $$('[data-fill]').forEach(b => b.onclick = () => {
    $('#login-email').value = b.dataset.fill;
    $('#login-password').value = 'ChangeMe!2026';
    $('#login-password').focus();
  });

  // Single sign-on: only offered when a company here has it switched on, and
  // always started server-side so the browser never picks the tenant.
  const ssoErr = (() => {
    try { return new URLSearchParams(location.hash.split('?')[1] || '').get('sso_error'); } catch (e) { return null; }
  })();
  if (ssoErr) {
    const why = ssoErr === 'denied'
      ? 'Your identity provider did not confirm the sign-in.'
      : 'Single sign-on did not complete. Try again, or sign in with your password.';
    const box = document.querySelector('.auth-card');
    if (box) box.insertAdjacentHTML('afterbegin', `<div class="alert alert-error" role="alert">${esc(why)}</div>`);
    if (location.hash.includes('?')) { try { history.replaceState(null, '', '#/login'); } catch (e) { /* ignore */ } }
  }
  fetch('/api/auth/sso/providers').then(r => r.json()).then(({ providers }) => {
    if (!providers || !providers.length) return;
    const box = $('#sso-box');
    const list = $('#sso-options');
    box.classList.remove('hidden');
    list.innerHTML = providers.map(p => `
      <button class="btn" style="width:100%;margin-bottom:8px" data-sso="${esc(p.domain)}">
        Continue with ${esc(p.company)} single sign-on
      </button>`).join('');
    $$('[data-sso]').forEach(b => b.onclick = async () => {
      // The tenant comes from the configured domain, never from what is typed;
      // a typed address in the same domain is only used as an IdP login hint.
      const typed = ($('#login-email').value || '').trim().toLowerCase();
      const email = typed.endsWith('@' + b.dataset.sso) ? typed : 'user@' + b.dataset.sso;
      b.disabled = true; b.textContent = 'Redirecting to your identity provider…';
      const out = await api('/api/auth/sso/start?email=' + encodeURIComponent(email)).catch(e => ({ error: e.message }));
      if (out && out.url) { location.href = out.url; return; }
      b.disabled = false; b.textContent = 'Continue with single sign-on';
      list.insertAdjacentHTML('afterbegin', `<div class="alert alert-error">${esc((out && out.message) || (out && out.error) || 'Could not start single sign-on.')}</div>`);
    });
  }).catch(() => { /* no SSO configured, or the probe failed: the password form still works */ });

  $('#login-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true; btn.textContent = 'Signing in…';
    try {
      const r = await api('/api/auth/login', {
        method: 'POST',
        body: { email: $('#login-email').value, password: $('#login-password').value },
      });
      if (r.mfaRequired) return showLogin('', { mfa: true });
      enterApp(r.user);
    } catch (err) {
      showLogin(err.message);
    }
  };
}

/* ---------------- Sign up: create a company, become its Admin ---------------- */
function showSignup(message = '') {
  authScreen = 'signup';
  const T = (k) => window.__I18N.t(k);
  const root = authShell(`
    <h2>${esc(T('signup.title'))}</h2>
    <p class="small muted" style="margin-top:-4px">${esc(T('signup.sub'))}</p>
    ${message ? `<div class="alert alert-error" role="alert">${esc(message)}</div>` : ''}
    <div id="su-msg"></div>
    <form id="signup-form" novalidate>
      <div class="field">
        <label for="su-company">${esc(T('signup.company'))}</label>
        <input id="su-company" autocomplete="organization" maxlength="80" required
          placeholder="${esc(T('signup.companyPlaceholder'))}">
      </div>
      <div class="field">
        <label for="su-currency">${esc(T('signup.currency'))}</label>
        <select id="su-currency" required>
          <option value="NGN">Nigerian naira (NGN)</option>
        </select>
        <p class="small muted">${esc(T('signup.currencyHint'))}</p>
      </div>
      <div class="field">
        <label for="su-name">${esc(T('signup.yourName'))}</label>
        <input id="su-name" autocomplete="name" maxlength="80" required>
      </div>
      <div class="field">
        <label for="su-email">${esc(T('signup.email'))}</label>
        <input id="su-email" type="email" autocomplete="username" required placeholder="you@company.com">
      </div>
      <div class="field">
        <label for="su-password">${esc(T('signup.password'))}</label>
        <input id="su-password" type="password" autocomplete="new-password" required>
        <ul class="pw-rules small muted" id="su-rules">
          <li data-rule="len">${esc(T('signup.ruleLen'))}</li>
          <li data-rule="case">${esc(T('signup.ruleCase'))}</li>
          <li data-rule="num">${esc(T('signup.ruleNum'))}</li>
          <li data-rule="sym">${esc(T('signup.ruleSym'))}</li>
        </ul>
      </div>
      <label class="issue-check" style="display:flex;gap:8px;align-items:flex-start;margin:6px 0 14px">
        <input type="checkbox" id="su-ack" style="margin-top:3px">
        <span class="small">${esc(T('signup.ack'))}</span>
      </label>
      <button class="btn btn-primary" style="width:100%" type="submit" id="su-submit">${esc(T('signup.submit'))}</button>
      <p class="small" style="margin-top:14px">
        <a href="#/login">${esc(T('signup.haveAccount'))}</a> ·
        <a href="#/invite">${esc(T('signup.haveInvite'))}</a>
      </p>
    </form>`);

  // Currency list comes from the server so the app has one list, not two.
  fetch('/api/signup-options')
    .then(r => r.json())
    .then(d => {
      const sel = $('#su-currency');
      if (sel && Array.isArray(d.currencies) && d.currencies.length) {
        sel.innerHTML = d.currencies.map(c =>
          `<option value="${esc(c.code)}">${esc(c.label)}</option>`).join('');
      }
    })
    .catch(() => { /* keep the fallback currency */ });

  const pw = $('#su-password');
  const markRules = () => {
    const v = pw.value || '';
    const rules = {
      len: v.length >= 10,
      case: /[a-z]/.test(v) && /[A-Z]/.test(v),
      num: /[0-9]/.test(v),
      sym: /[^A-Za-z0-9]/.test(v),
    };
    Object.entries(rules).forEach(([k, ok]) => {
      const li = document.querySelector(`#su-rules [data-rule="${k}"]`);
      if (li) li.classList.toggle('pw-rule-ok', ok);
    });
  };
  pw.oninput = markRules;

  $('#signup-form').onsubmit = async (e) => {
    e.preventDefault();
    const msg = $('#su-msg');
    msg.innerHTML = '';
    const companyName = String($('#su-company').value || '').trim();
    const name = String($('#su-name').value || '').trim();
    const email = String($('#su-email').value || '').trim();
    const password = pw.value;
    const currency = $('#su-currency').value;
    const ack = $('#su-ack').checked;
    const fail = (text) => { msg.innerHTML = `<div class="alert alert-error" role="alert">${esc(text)}</div>`; };

    if (companyName.length < 2) return fail(T('signup.needCompany'));
    if (name.length < 2) return fail(T('signup.needName'));
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(T('signup.needEmail'));
    if (password.length < 10 || !/[a-z]/.test(password) || !/[A-Z]/.test(password)
      || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
      return fail(T('signup.needPassword'));
    }
    if (!ack) return fail(T('signup.needAck'));

    const btn = $('#su-submit');
    btn.disabled = true;
    btn.textContent = T('signup.creating');
    try {
      const r = await api('/api/auth/signup', {
        method: 'POST',
        body: { companyName, name, email, password, currency, acknowledgeSample: true },
      });
      const me = await api('/api/auth/me');
      enterApp(me.user, me);
      toast(r.message || 'Workspace created.', 'good');
    } catch (err) {
      btn.disabled = false;
      btn.textContent = T('signup.submit');
      fail(err.message);
    }
  };
}

function showForgot() {
  authShell(`
    <h2>Reset your password</h2>
    <p class="small muted">We'll send a link that expires in 30 minutes.</p>
    <div id="forgot-msg"></div>
    <form id="forgot-form">
      <div class="field">
        <label for="forgot-email">Work email</label>
        <input id="forgot-email" type="email" required autofocus>
      </div>
      <button class="btn btn-primary" style="width:100%" type="submit">Send reset link</button>
      <p class="small" style="margin-top:14px"><a href="#/login">← Back to sign in</a></p>
    </form>`);
  $('#forgot-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/auth/password/forgot', { method: 'POST', body: { email: $('#forgot-email').value } });
      // The server never returns the reset token: it is emailed, full stop.
      let html = `<div class="alert ${r.blocked ? 'alert-warn' : 'alert-good'}" role="status">${esc(r.message)}</div>`;
      if (r.blocked) {
        html += `<div class="alert alert-warn" role="note">This deployment has no mail transport configured
          (<span class="mono">MAIL_TRANSPORT=${esc((r.delivery || {}).transport || 'outbox')}</span>), so nothing was delivered.
          An Admin can issue a temporary password from <strong>Admin → People → Reset password</strong>.</div>`;
      }
      $('#forgot-msg').innerHTML = html;
    } catch (err) {
      $('#forgot-msg').innerHTML = `<div class="alert alert-error" role="alert">${esc(err.message)}</div>`;
    }
  };
}

function showReset(token) {
  authShell(`
    <h2>Choose a new password</h2>
    <p class="small muted">At least 10 characters with upper, lower, number and symbol.</p>
    <div id="reset-msg"></div>
    <form id="reset-form">
      <div class="field">
        <label for="reset-pw">New password</label>
        <input id="reset-pw" type="password" required autofocus autocomplete="new-password">
      </div>
      <div class="field">
        <label for="reset-pw2">Repeat new password</label>
        <input id="reset-pw2" type="password" required autocomplete="new-password">
      </div>
      <button class="btn btn-primary" style="width:100%" type="submit">Set new password</button>
      <p class="small" style="margin-top:14px"><a href="#/login">← Back to sign in</a></p>
    </form>`);
  $('#reset-form').onsubmit = async (e) => {
    e.preventDefault();
    const a = $('#reset-pw').value, b = $('#reset-pw2').value;
    if (a !== b) { $('#reset-msg').innerHTML = `<div class="alert alert-error">Passwords don't match.</div>`; return; }
    try {
      await api('/api/auth/password/reset', { method: 'POST', body: { token, newPassword: a } });
      location.hash = '#/login';
      showLogin('Password updated. Sign in with your new password.');
    } catch (err) {
      $('#reset-msg').innerHTML = `<div class="alert alert-error" role="alert">${esc(err.message)}</div>`;
    }
  };
}

function forcePasswordChange() {
  const m = openModal(`
    <h2 id="modal-title">Set a new password</h2>
    <p class="small">You're signing in with a temporary password. Choose a new one to keep your account safe.</p>
    <div class="field"><label for="fcp-old">Temporary password</label>
      <input id="fcp-old" type="password" required autocomplete="current-password"></div>
    <div class="field"><label for="fcp-new">New password</label>
      <input id="fcp-new" type="password" required autocomplete="new-password">
      <div class="field-hint">10+ characters, upper &amp; lower case, number, symbol.</div></div>
    <div class="field"><label for="fcp-new2">Repeat new password</label>
      <input id="fcp-new2" type="password" required autocomplete="new-password"></div>
    <div id="fcp-err"></div>
    <div class="modal-actions">
      <button class="btn btn-primary" id="fcp-save">Save &amp; continue</button>
      <button class="btn btn-ghost" id="fcp-logout">Sign out</button>
    </div>`);
  $('#fcp-save', m).onclick = async () => {
    if ($('#fcp-new').value !== $('#fcp-new2').value) {
      $('#fcp-err', m).innerHTML = `<div class="field-error">Passwords don't match.</div>`; return;
    }
    try {
      await api('/api/auth/password/change', {
        method: 'POST',
        body: { currentPassword: $('#fcp-old').value, newPassword: $('#fcp-new').value },
      });
      closeModal();
      toast('Password updated. Welcome!', 'good');
      boot();
    } catch (err) {
      $('#fcp-err', m).innerHTML = `<div class="field-error">${esc(err.message)}</div>`;
    }
  };
  $('#fcp-logout', m).onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); };
}

/* ---------------- app shell ---------------- */
function enterApp(user, me = null) {
  state.user = user;
  // The account's language wins over whatever this device had before.
  if (window.__I18N && user.language) {
    try { window.__I18N.setLang(user.language); } catch (e) { /* keep device default */ }
  }
  applyI18nChrome();
  setAppChrome(true);
  $('#auth-root').hidden = true;
  $('#auth-root').innerHTML = '';
  $('#app-root').hidden = false;
  $('#company-name').textContent = user.companyName || '';
  $('#company-sample-badge').hidden = !user.companyIsSample;
  $('#user-name').textContent = user.name;
  $('#user-role').textContent = roleLabel(user.role) + (user.businessUnit ? ' · ' + user.businessUnit : '');
  $('#user-avatar').textContent = (user.name || '?').split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
  $('#nav-admin').hidden = user.role !== 'admin';
  // Role-gated areas: hidden here for convenience, ENFORCED on the server
  // (datasets router and screening router both requireRole admin/analyst).
  const canData = ['admin', 'analyst'].includes(user.role);
  $('#nav-data-li').hidden = !canData;
  $('#nav-screening').hidden = !canData;
  $('#more-admin').hidden = user.role !== 'admin';
  const connLi = $('#nav-connectors-li');
  if (connLi) connLi.hidden = !canData;
  const connMore = $('#more-connectors');
  if (connMore) connMore.hidden = !canData;
  $('#menu-switch-user').hidden = !(user.role === 'admin' && user.companyIsSample);
  renderViewingBanner(me && me.viewingAs);
  // Change the hash (which triggers route via hashchange) or route directly -
  // never both, or views render twice and race each other.
  // Spec: the Executive Overview is the authenticated landing page; every
  // other section stays one click away in the grouped sidebar.
  if (!location.hash || location.hash === '#/login' || location.hash === '#/forgot') {
    location.hash = '#/home';
  } else {
    route();
  }
  refreshNotifications();
}

function renderViewingBanner(v) {
  const b = $('#viewing-banner');
  if (!v) { b.hidden = true; b.innerHTML = ''; return; }
  b.hidden = false;
  b.innerHTML = `Viewing as <strong>${esc(v.name)}</strong> (${esc(roleLabel(v.role))}) — sample test-user switch. Everything is enforced as if you signed in as them.
    <button class="btn btn-sm" id="switch-back">Switch back to ${esc(v.originalName)}</button>`;
  $('#switch-back').onclick = async () => {
    try { await api('/api/cases/switch-back', { method: 'POST', body: {} }); location.reload(); }
    catch (e) { toast(e.message, 'bad'); }
  };
}

function roleLabel(r) {
  return { admin: 'Admin', analyst: 'Analyst', executive: 'Executive', department: 'Department user' }[r] || r;
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
  state.user = null;
  // Spec: after logout, return to the public homepage — never leave the
  // visitor parked inside authenticated chrome.
  if (location.hash !== '#/') location.hash = '#/';
  showWelcome();
}

/* ---------------- sidebar groups, collapse, notifications ------------- */
function wireNavGroups() {
  $('#sidebar-collapse').onclick = toggleNavCollapsed;
  document.querySelectorAll('[data-group-toggle]').forEach((b) => {
    b.onclick = () => {
      const g = b.closest('.nav-group');
      const expanded = b.getAttribute('aria-expanded') === 'true';
      b.setAttribute('aria-expanded', String(!expanded));
      if (g) g.classList.toggle('collapsed', expanded);
      saveNavGroups();
    };
  });
  try {
    const saved = JSON.parse(localStorage.getItem('dl-groups') || '{}');
    Object.keys(saved).forEach((key) => {
      if (saved[key]) return;
      const g = document.querySelector(`.nav-group[data-group="${key}"]`);
      const t = g && g.querySelector('[data-group-toggle]');
      if (g && t) { g.classList.add('collapsed'); t.setAttribute('aria-expanded', 'false'); }
    });
  } catch (e) { /* private mode */ }
}

function saveNavGroups() {
  try {
    const snap = {};
    document.querySelectorAll('.nav-group[data-group]').forEach((g) => {
      const t = g.querySelector('[data-group-toggle]');
      snap[g.dataset.group] = !t || t.getAttribute('aria-expanded') === 'true';
    });
    localStorage.setItem('dl-groups', JSON.stringify(snap));
  } catch (e) { /* private mode */ }
}

function toggleNavCollapsed() {
  const on = $('#app-root').classList.toggle('nav-collapsed');
  const btn = $('#sidebar-collapse');
  btn.textContent = on ? '»' : '«';
  btn.setAttribute('aria-label', on ? 'Expand sidebar' : 'Collapse sidebar');
  btn.title = on ? 'Expand sidebar' : 'Collapse sidebar';
  try { localStorage.setItem('dl-nav-collapsed', on ? '1' : '0'); } catch (e) { /* private mode */ }
}

/* Notifications = the server's active alerts (GET /api/alerts). The bell
 * shows the count; each entry links to the record that explains it. */
async function refreshNotifications() {
  try {
    const a = await api('/api/alerts');
    state.alerts = (a && a.active) || [];
  } catch (e) { state.alerts = []; }
  const c = $('#notif-count');
  if (!c) return;
  const n = state.alerts.length;
  c.hidden = n === 0;
  c.textContent = String(n);
  $('#notif-btn').setAttribute('aria-label',
    n ? `Notifications: ${n} active alert${n === 1 ? '' : 's'}` : 'Notifications: none active');
}

function wireNotifications() {
  $('#notif-btn').onclick = (e) => {
    e.stopPropagation();
    const m = $('#notif-menu');
    const willOpen = m.hidden;
    if (willOpen) renderNotifMenu();
    m.hidden = !willOpen;
    $('#notif-btn').setAttribute('aria-expanded', String(!m.hidden));
  };
  document.addEventListener('click', () => {
    const m = $('#notif-menu');
    if (m && !m.hidden) {
      m.hidden = true;
      $('#notif-btn').setAttribute('aria-expanded', 'false');
    }
  });
}

function renderNotifMenu() {
  const items = state.alerts || [];
  const sevBadge = (s) => (s === 'high' ? 'badge-bad' : s === 'medium' ? 'badge-warn' : 'badge-info');
  $('#notif-menu').innerHTML = items.length
    ? items.slice(0, 6).map((a) => `
        <a role="menuitem" href="${esc(a.href || '#/alerts')}" class="notif-item">
          <span class="notif-item-top"><strong>${esc(a.label)}</strong>
            <span class="badge ${sevBadge(a.severity)}">${esc(a.severity)}</span></span>
          <small>${esc(a.display || a.detail || '')}</small>
        </a>`).join('') + `<a role="menuitem" href="#/alerts" class="notif-all">View all alerts →</a>`
    : `<div class="notif-empty">No active alerts right now — rules are evaluated on every view.</div>
       <a role="menuitem" href="#/alerts">Open alerts page</a>`;
}

/* ---------------- delegated chrome actions ----------------
 * These used to be inline event-handler attributes. The Content-Security-Policy
 * sends script-src-attr 'none', so a real browser silently refused to run them:
 * every "Cancel"/"Close"/"Got it" button in a dialog, and the clickable
 * dataset rows, did nothing. jsdom does not enforce CSP, which is why the
 * jsdom suite never noticed - the browser run did.
 */
document.addEventListener('click', (e) => {
  if (!e.target || !e.target.closest) return;
  const closer = e.target.closest('[data-close-modal]');
  if (closer) { e.preventDefault(); const bd = $('#modal-backdrop'); if (bd) bd.hidden = true; return; }
  const row = e.target.closest('[data-href]');
  if (row && !e.target.closest('a, button')) {
    const href = row.getAttribute('data-href');
    if (href) { e.preventDefault(); location.hash = href; }
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = e.target.closest && e.target.closest('[data-href]');
  if (!row || e.target.closest('a, button, input')) return;
  e.preventDefault();
  location.hash = row.getAttribute('data-href');
});

/* ---------------- router ---------------- */
const routes = [
  [/^#\/login$/, () => (state.user ? (location.hash = '#/home') : showLogin())],
  [/^#\/signup$/, () => (state.user ? (location.hash = '#/home') : showSignup())],
  [/^#\/forgot$/, () => showForgot()],
  [/^#\/reset\?token=(.+)$/, (m) => showReset(m[1])],
  [/^#\/home$/, viewHome],
  [/^#\/cases(?:\?|$)/, () => (window.CasesUI ? CasesUI.list() : viewHome())],
  [/^#\/cases\/new$/, () => window.CasesUI && CasesUI.wizard()],
  [/^#\/cases\/(\d+)\/report$/, (m) => viewCaseReport(Number(m[1]))],
  [/^#\/cases\/(\d+)\/([\w-]+)$/, (m) => window.CasesUI && CasesUI.workspace(Number(m[1]), m[2])],
  [/^#\/cases\/(\d+)$/, (m) => window.CasesUI && CasesUI.workspace(Number(m[1]), 'overview')],
  [/^#\/portfolio\/report$/, () => window.CasesUI && CasesUI.portfolioReport()],
  [/^#\/portfolio$/, () => window.CasesUI && CasesUI.portfolio()],
  [/^#\/settings$/, viewSettings],
  [/^#\/admin\/matrix$/, viewAdminMatrix],
  [/^#\/data$/, viewDataList],
  [/^#\/data\/(\d+)$/, (m) => viewDataset(Number(m[1]))],
  [/^#\/screening$/, () => viewScreening()],
  [/^#\/screening\/([^/]+)$/, (m) => viewScreeningEntity(decodeURIComponent(m[1]))],
  [/^#\/dashboards\/([\w-]+)$/, (m) => viewDashboard(m[1])],
  [/^#\/findings$/, viewFindings],
  [/^#\/findings\/rules$/, viewFindingsRules],
  [/^#\/findings\/(\d+)$/, (m) => viewFindingDetail(Number(m[1]))],
  [/^#\/actions$/, viewActions],
  [/^#\/actions\/(\d+)$/, (m) => viewActionDetail(Number(m[1]))],
  [/^#\/reports(?:\?.*)?$/, viewReports],
  [/^#\/ask$/, viewAsk],
  [/^#\/forecast$/, viewForecast],
  [/^#\/alerts$/, viewAlerts],
  [/^#\/connectors$/, viewConnectors],
  [/^#\/profile$/, viewProfile],
  [/^#\/admin\/users$/, viewAdminUsers],
  [/^#\/admin\/metrics$/, viewAdminMetrics],
  [/^#\/admin\/audit$/, viewAdminAudit],
  [/^#\/admin\/security$/, viewAdminSecurity],
  [/^#\/admin\/ops$/, viewAdminOps],
  [/^#\/admin\/connections$/, viewAdminConnections],
  [/^#\/admin$/, () => { location.hash = '#/admin/users'; }],
];

/**
 * Step 9: translate the app chrome (menu, phone bar, More sheet, sign-out).
 * Only what is actually in the dictionary changes - anything else stays in
 * English rather than showing a raw key, and the Settings screen says so.
 */
const NAV_I18N = {
  home: 'nav.home', cases: 'nav.cases', findings: 'nav.findings', actions: 'nav.actions',
  reports: 'nav.reports', ask: 'nav.ask', forecast: 'nav.forecast', alerts: 'nav.alerts',
  data: 'nav.data', screening: 'nav.screening', connectors: 'nav.connectors',
  settings: 'nav.settings', admin: 'nav.admin', profile: 'nav.profile',
  portfolio: 'nav.cases',
};
const HREF_I18N = {
  '#/findings': 'nav.findings', '#/data': 'nav.data', '#/screening': 'nav.screening',
  '#/dashboards/executive': 'nav.group.dashboards', '#/portfolio': 'nav.reports',
  '#/ask': 'nav.ask', '#/forecast': 'nav.forecast', '#/alerts': 'nav.alerts',
  '#/connectors': 'nav.connectors', '#/settings': 'nav.settings',
  '#/profile': 'nav.profile', '#/admin/users': 'nav.admin',
};

function applyI18nChrome() {
  if (!window.__I18N) return;
  const T = (k) => window.__I18N.t(k);
  document.documentElement.lang = window.__I18N.lang || 'en';
  $$('.nav-list a[data-nav]').forEach(a => {
    const key = NAV_I18N[a.dataset.nav];
    const span = a.querySelector('span:last-child') || a.querySelector('span');
    if (key && span) span.textContent = T(key);
  });
  $$('.bottom-nav [data-bnav]').forEach(a => {
    const key = NAV_I18N[a.dataset.bnav];
    const small = a.querySelector('small');
    if (key && small) small.textContent = T(key);
  });
  const moreBtn = $('#more-sheet-btn');
  if (moreBtn && moreBtn.querySelector('small')) moreBtn.querySelector('small').textContent = T('nav.more');
  $$('#more-sheet a').forEach(a => {
    const key = HREF_I18N[a.getAttribute('href')];
    if (key) a.textContent = T(key);
  });
  const lo = $('#more-logout');
  if (lo) lo.textContent = T('common.signout');
}

function setActiveNav(key) {
  $$('.nav-list a, .foot-link').forEach(a => {
    const on = a.dataset.nav === key;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  $$('.bottom-nav [data-bnav]').forEach(a => {
    const on = a.dataset.bnav === key;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
}

function route() {
  if (!state.user) return routeUnauth(location.hash || '#/');
  const hash = location.hash || '#/home';
  if (!hash.startsWith('#/connectors')) connectorTokenNotice = null;
  $('#sidebar').classList.remove('open');
  for (const [re, fn] of routes) {
    const m = hash.match(re);
    if (m) { fn(m); pushRecent(); return; }
  }
  viewHome();
}

window.addEventListener('hashchange', route);

/* ============================================================
   COMPANY SCREENING (uploaded filing figures, ranked by code)
   ============================================================ */
const ngn = v => (v == null ? '—' : money(v));
const pct1 = v => (v == null ? '—' : (Math.round(v * 10) / 10) + '%');

function screeningGuard() {
  const role = state.user && state.user.role;
  if (!['admin', 'analyst'].includes(role)) {
    toast('Company screening is an Admin/Analyst area — the server returns 403 for your role.', 'warn', 6000);
    location.hash = '#/home';
    return false;
  }
  return true;
}

async function viewScreening() {
  if (!screeningGuard()) return;
  const seq = ++viewSeq;
  setActiveNav('screening');
  const v = $('#view');
  v.innerHTML = `<h1>Company screening</h1>
    <p class="page-sub">Entities ranked by collection risk, computed by code from uploaded filing figures. Every flag links to the source rows behind it.</p>
    <div class="skeleton" style="height:90px"></div><div class="skeleton" style="height:240px;margin-top:14px"></div>`;
  try {
    const data = await api('/api/screening');
    if (seq !== viewSeq) return;
    const ents = data.entities || [];
    const scored = ents.filter(e => e.derived.riskScore != null);
    const top = scored[0] || null;
    const flags = ents.reduce((s, e) => s + (e.openFindings || 0), 0);
    const atRisk = ents.reduce((s, e) => s + (e.derived.moneyAtRisk || 0), 0);
    v.innerHTML = `
      <div class="spread no-print" style="margin-bottom:12px">
        <div class="row">
          <button class="btn btn-primary btn-sm" id="scr-run">▶ Run screening</button>
          <span class="small muted">same code as “Run screening” on this page — deterministic, no AI</span>
        </div>
        <a class="btn btn-sm" href="#/findings/rules">Rule catalogue →</a>
      </div>
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
        <div class="card kpi"><span class="kpi-label">Entities screened</span><span class="kpi-value">${num(ents.length)}</span></div>
        <div class="card kpi"><span class="kpi-label">Open flags</span><span class="kpi-value">${num(flags)}</span></div>
        <div class="card kpi"><span class="kpi-label">Highest collection risk</span><span class="kpi-value" style="font-size:20px">${top ? esc(top.entity) : '—'}</span>
          <span class="kpi-note">${top ? `score ${pct1(top.derived.riskScore)} of 100` : 'not enough data to rank'}</span></div>
        <div class="card kpi"><span class="kpi-label">Money at risk (all entities)</span><span class="kpi-value">${ngn(atRisk)}</span>
          <span class="kpi-note">receivables + contract assets — identified, not recovered</span></div>
      </div>

      <div class="section card" style="margin-top:14px">
        <div class="card-title"><h2 style="margin:0">Collection-risk ranking</h2>
          <span class="small muted">score = weighted components (growth 30 · DSO 30 · leverage 20 · cash 10 · revenue 10)</span></div>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Rank</th><th>Entity</th><th>Risk score</th><th>DSO (days)</th><th>Receivables YoY</th><th>Leverage</th><th>Money at risk</th><th>Flags</th></tr></thead>
          <tbody>
          ${ents.map(e => `
            <tr data-entity="${esc(e.entity)}" style="cursor:pointer">
              <td>${e.rank ?? '—'}</td>
              <td><strong>${esc(e.entity)}</strong> <span class="small muted">(${esc((e.periods || []).join(', '))})</span></td>
              <td>${e.derived.riskScore != null
                ? `<span class="badge ${e.derived.riskScore >= 60 ? 'badge-bad' : e.derived.riskScore >= 35 ? 'badge-warn' : 'badge-good'}">${pct1(e.derived.riskScore)}</span>`
                : '—'}</td>
              <td>${e.derived.dsoDays != null ? Math.round(e.derived.dsoDays) : '—'}</td>
              <td>${pct1(e.derived.receivablesYoyPct)}</td>
              <td>${e.derived.leverage != null ? pct1(e.derived.leverage) : '—'}</td>
              <td>${ngn(e.derived.moneyAtRisk)}</td>
              <td>${num(e.openFindings || 0)}</td>
            </tr>`).join('') || `<tr><td colspan="8" class="muted">No financial-metric rows uploaded yet. Load the screening CSVs from Data (or upload your own).</td></tr>`}
          </tbody>
        </table></div>
        <p class="conv-note" style="margin-top:10px">${esc(data.formula || '')}</p>
        <p class="small muted" style="margin-top:6px">${esc(data.note || '')}</p>
      </div>`;

    $('#scr-run').onclick = async () => {
      const btn = $('#scr-run');
      btn.disabled = true; btn.textContent = 'Screening…';
      try {
        const r = await api('/api/screening/run', { method: 'POST', body: {} });
        toast(r.message, 'good', 6000);
        viewScreening();
      } catch (e) {
        toast(e.message, 'bad', 6000);
        btn.disabled = false; btn.textContent = '▶ Run screening';
      }
    };
    $$('tr[data-entity]').forEach(tr => {
      tr.onclick = () => { location.hash = '#/screening/' + encodeURIComponent(tr.dataset.entity); };
    });
  } catch (e) {
    if (seq === viewSeq) v.innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`;
  }
}

async function viewScreeningEntity(entity) {
  if (!screeningGuard()) return;
  const seq = ++viewSeq;
  setActiveNav('screening');
  state.screeningSlip = state.screeningSlip ?? 12;
  state.screeningLoss = state.screeningLoss ?? 10;
  const v = $('#view');
  v.innerHTML = `<h1>${esc(entity)}</h1><p class="page-sub">Loading source lines & scenarios…</p>
    <div class="skeleton" style="height:110px"></div><div class="skeleton" style="height:260px;margin-top:14px"></div>`;
  try {
    const qs = `?slipMonths=${encodeURIComponent(state.screeningSlip)}&lossPct=${encodeURIComponent(state.screeningLoss)}`;
    const d = await api(`/api/screening/${encodeURIComponent(entity)}${qs}`);
    if (seq !== viewSeq) return;
    const D = d.derived || {};
    const S = d.scenarios || {};
    const flags = d.findings || [];
    const openFlags = flags.filter(f => f.status === 'new');

    v.innerHTML = `
      <div class="spread no-print">
        <a class="btn btn-sm" href="#/screening">← All entities</a>
        <span class="small muted">curFY ${esc(d.curFY || '—')} · latest ${esc(d.latestPeriod || '—')}</span>
      </div>

      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(160px,1fr));margin-top:12px">
        <div class="card kpi"><span class="kpi-label">Risk score</span>
          <span class="kpi-value">${D.riskScore != null ? pct1(D.riskScore) : '—'}</span>
          <span class="kpi-note">${D.riskScore != null ? 'of 100 · weighted' : 'not enough components to score'}</span></div>
        <div class="card kpi"><span class="kpi-label">Money at risk</span>
          <span class="kpi-value">${ngn(D.moneyAtRisk)}</span><span class="kpi-note">receivables + contract assets</span></div>
        <div class="card kpi"><span class="kpi-label">Days sales outstanding</span>
          <span class="kpi-value">${D.dsoDays != null ? Math.round(D.dsoDays) : '—'}</span><span class="kpi-note">days · receivables ÷ revenue × 365</span></div>
        <div class="card kpi"><span class="kpi-label">Receivables YoY</span>
          <span class="kpi-value">${pct1(D.receivablesYoyPct)}</span>
          <span class="kpi-note">${d.metrics && d.metrics.receivablesPrior != null ? `${ngn(d.metrics.receivablesPrior)} → ${ngn(d.metrics.receivables)}` : 'no prior-year figure'}</span></div>
        <div class="card kpi"><span class="kpi-label">Leverage</span>
          <span class="kpi-value">${D.leverage != null ? pct1(D.leverage) : '—'}</span><span class="kpi-note">liabilities ÷ equity</span></div>
        <div class="card kpi"><span class="kpi-label">Open flags</span>
          <span class="kpi-value">${num(openFlags.length)}</span>
          <span class="kpi-note">identified ${ngn(d.identifiedVsRecovered && d.identifiedVsRecovered.identified)} · recovered ${ngn(d.identifiedVsRecovered && d.identifiedVsRecovered.recovered)}</span></div>
      </div>

      <div class="section card" style="margin-top:14px">
        <div class="card-title"><h2 style="margin:0">Flags on this entity</h2>
          <span class="small muted">each links to its source line</span></div>
        ${flags.length ? flags.map(f => `
          <div style="border-left:3px solid ${f.severity === 'critical' ? 'var(--bad)' : f.severity === 'high' ? 'var(--warn)' : 'var(--info)'};padding:8px 0 8px 12px;margin-bottom:12px">
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <span class="badge badge-${f.severity === 'critical' || f.severity === 'high' ? 'bad' : f.severity === 'medium' ? 'warn' : 'info'}">${esc(f.severity)}</span>
              <strong>${esc(f.title)}</strong>
              <span class="small muted">${esc(f.rule_code)}</span>
              ${f.value_base ? `<span class="small">${ngn(f.value_base)}</span>` : ''}
              ${f.status === 'dismissed' ? '<span class="badge badge-neutral">dismissed</span>' : ''}
              <a class="small" href="#/findings/${f.id}">source rows →</a>
            </div>
            <p class="small" style="color:var(--ink-2);margin:6px 0 4px">${esc(f.explanation || '')}</p>
            ${(f.evidence || []).map(ev => `<div class="small muted" style="font-family:var(--mono)">• ${esc(ev.label || ev.kind)}</div>`).join('')}
          </div>`).join('')
        : `<p class="muted small">No open screening flags for this entity.</p>`}
      </div>

      <div class="grid grid-2" style="margin-top:14px">
        <div class="card section">
          <div class="card-title"><h2 style="margin:0">Scenario: collection slips</h2></div>
          <p class="small" style="color:var(--ink-2)">If the outstanding balance takes longer to collect, the money stays tied up — carried at the implied cost of debt from the filings.</p>
          <div class="row" style="align-items:flex-end">
            <div class="field" style="margin:0"><label for="sc-slip">Slip (months)</label>
              <input type="number" id="sc-slip" min="0" max="60" value="${esc(String(state.screeningSlip))}"></div>
            <button class="btn btn-primary btn-sm" id="sc-slip-run">Run scenario</button>
          </div>
          <div class="table-wrap"><table class="data kv" style="margin-top:12px;font-size:13.5px">
            <tr><td class="muted" style="width:210px">Exposure still outstanding</td><td class="mono">${ngn(S.exposure)}</td></tr>
            <tr><td class="muted">Months of revenue in arrears</td><td class="mono">${S.slip && S.slip.monthsRevenueInArrears != null ? (Math.round(S.slip.monthsRevenueInArrears * 10) / 10) : '—'}</td></tr>
            <tr><td class="muted">Implied rate on debt</td><td class="mono">${S.slip ? pct1(S.slip.impliedRate) : '—'}</td></tr>
            <tr><td class="muted">Carry cost of the slip</td><td class="mono">${S.slip ? ngn(S.slip.carryCost) : '—'}</td></tr>
          </table></div>
          <p class="small muted" style="margin-top:8px">${esc(S.slip ? S.slip.formula : S.note || '')}</p>
        </div>

        <div class="card section">
          <div class="card-title"><h2 style="margin:0">Scenario: part never collected</h2></div>
          <p class="small" style="color:var(--ink-2)">How much of the exposure would remain uncovered if this share never turns into cash, after the provisions already held.</p>
          <div class="row" style="align-items:flex-end">
            <div class="field" style="margin:0"><label for="sc-loss">Never collected (%)</label>
              <input type="number" id="sc-loss" min="0" max="100" value="${esc(String(state.screeningLoss))}"></div>
            <button class="btn btn-primary btn-sm" id="sc-loss-run">Run scenario</button>
          </div>
          <div class="table-wrap"><table class="data kv" style="margin-top:12px;font-size:13.5px">
            <tr><td class="muted" style="width:210px">Expected loss</td><td class="mono">${S.loss ? ngn(S.loss.expectedLoss) : '—'}</td></tr>
            <tr><td class="muted">Provisions already held</td><td class="mono">${S.loss ? ngn(S.loss.provisions) : '—'}</td></tr>
            <tr><td class="muted"><strong>Uncovered (money at risk)</strong></td><td class="mono"><strong>${S.loss ? ngn(S.loss.uncovered) : '—'}</strong></td></tr>
          </table></div>
          <p class="small muted" style="margin-top:8px">${esc(S.loss ? S.loss.formula : S.note || '')}</p>
        </div>
      </div>

      <div class="card section" style="margin-top:14px">
        <div class="card-title"><h2 style="margin:0">Settlement status — signed-off balances vs cash</h2>
          <span class="small muted">kept strictly apart from the scenarios above</span></div>
        <div class="table-wrap"><table class="data kv" style="font-size:13.5px;max-width:760px">
          <tr><td class="muted" style="width:320px">Reconciled &amp; signed with counterparty</td>
            <td>${S.settlement ? (S.settlement.reconciledAndSigned
              ? '<span class="badge badge-good">signed</span>' : '<span class="badge badge-neutral">no signed row uploaded</span>') : '—'}</td></tr>
          <tr><td class="muted">Settlement cash received</td>
            <td>${S.settlement && S.settlement.cashReceived != null ? ngn(S.settlement.cashReceived) : '—'} ${S.settlement ? `<span class="small muted">— ${esc(S.settlement.status)}</span>` : ''}</td></tr>
          <tr><td class="muted">Unrecognised interest (${esc((S.settlement && S.settlement.unrecognisedInterestPeriod) || '')})</td>
            <td class="mono">${S.settlement ? ngn(S.settlement.unrecognisedInterest) : '—'}</td></tr>
        </table></div>
        <p class="small muted" style="margin-top:8px">${esc(S.settlement ? S.settlement.unrecognisedInterestNote : '')}</p>
        <p class="small" style="margin-top:6px;color:var(--ink-2)">${esc(d.identifiedVsRecovered ? d.identifiedVsRecovered.note : '')}</p>
      </div>

      <div class="section card" style="margin-top:14px">
        <div class="card-title"><h2 style="margin:0">Source lines</h2>
          <span class="small muted">primary figure per metric+period (audited first), with any conflicting sources</span></div>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Period</th><th>Metric</th><th>Value</th><th>Source</th><th>Audit</th></tr></thead>
          <tbody>
          ${(d.metricTable || []).map(r => `
            <tr>
              <td>${esc(r.period)}</td>
              <td>${esc(r.metric)}</td>
              <td class="mono">${r.value == null ? '—' : (typeof r.value === 'number' && Math.abs(r.value) >= 1000 ? ngn(r.value) : esc(String(r.value)))}</td>
              <td class="small">${esc(r.source)}${r.conflicts && r.conflicts.length
                ? ` <span class="badge badge-warn" title="${esc(r.conflicts.map(c => `${c.source}: ${c.value}`).join(' | '))}">+${r.conflicts.length} conflict${r.conflicts.length > 1 ? 's' : ''}</span>` : ''}</td>
              <td><span class="badge ${r.audited === 'yes' ? 'badge-good' : r.audited === 'no' ? 'badge-warn' : 'badge-neutral'}">${esc(r.audited || 'unknown')}</span></td>
            </tr>`).join('')}
          </tbody>
        </table></div>
        <p class="small muted" style="margin-top:8px">Every figure above comes from an uploaded row — click a flag's “source rows →” to see the raw record and its dataset.</p>
      </div>

      <div class="section card" style="margin-top:14px">
        <div class="card-title"><h2 style="margin:0">Rule catalogue used</h2>
          <span class="small muted">code, not AI</span></div>
        <div class="grid grid-2">
          ${(d.catalog || []).map(c => `
            <div style="padding:8px 0;border-bottom:1px solid var(--line)">
              <strong class="small">${esc(c.name)}</strong> <span class="code-inline">${esc(c.code)}</span>
              <div class="small muted">${esc(c.checks)}</div>
            </div>`).join('')}
        </div>
        <p class="small muted" style="margin-top:8px">${esc(d.formula || '')}</p>
      </div>`;

    const rerun = () => viewScreeningEntity(entity);
    $('#sc-slip-run').onclick = () => {
      const n = Number($('#sc-slip').value);
      if (Number.isNaN(n)) { toast('Enter a number of months.', 'bad'); return; }
      state.screeningSlip = Math.max(0, Math.min(60, n));
      rerun();
    };
    $('#sc-loss-run').onclick = () => {
      const n = Number($('#sc-loss').value);
      if (Number.isNaN(n)) { toast('Enter a percentage.', 'bad'); return; }
      state.screeningLoss = Math.max(0, Math.min(100, n));
      rerun();
    };
  } catch (e) {
    if (seq === viewSeq) v.innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>
      <a class="btn btn-sm" href="#/screening">← All entities</a>`;
  }
}

/* ============================================================
   HOME
   ============================================================ */
async function viewHome() {
  const seq = ++viewSeq;
  setActiveNav('home');
  const v = $('#view');
  v.innerHTML = `<h1>What needs my attention today</h1>
    <p class="page-sub">Good ${greeting()}, ${esc((state.user.name || '').split(' ')[0])}.</p>
    <div class="grid" id="home-loading">
      <div class="skeleton" style="height:70px"></div>
      <div class="skeleton" style="height:70px"></div>
      <div class="skeleton" style="height:70px"></div>
    </div>`;
  try {
    const data = await api('/api/home');
    if (seq !== viewSeq) return;
    renderHome(data);
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    v.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening';
}

const ICONS = { upload: '⬆', alert: '⚠', rocket: '🚀', shield: '🛡', info: 'ℹ' };

function renderHome(data) {
  const v = $('#view');
  const needsSetup = !data.quick;
  const k = data.kpis || {};
  const fname = esc((state.user.name || '').split(' ')[0]);
  const today = new Date();
  const dateStr = today.toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const primaryAction = data.canCreateCase
    ? `<a class="btn btn-primary" href="#/cases/new">+ New case</a>`
    : `<a class="btn btn-primary" href="#/dashboards/executive">Open executive dashboard</a>`;

  // Executive KPI band: six linked cards, every figure computed server-side
  // over exactly the rows this role can see (spec: no decorative metrics).
  const kpiDefs = [
    { label: 'Active cases', value: String(k.activeCases || 0),
      hint: `${k.totalCases || 0} case${k.totalCases === 1 ? '' : 's'} in your view`,
      href: '#/cases', tone: '' },
    { label: 'Outstanding findings', value: String(k.openFindings || 0),
      hint: k.criticalFindings ? `${k.criticalFindings} critical/high — review first`
        : (k.newFindingsWeek ? `${k.newFindingsWeek} new this week` : 'open findings, none critical/high'),
      href: '#/findings', tone: k.criticalFindings ? 'bad' : '' },
    { label: 'Pending actions', value: String(k.pendingActions || 0),
      hint: k.pendingActions ? 'awaiting approval — nothing runs without it' : 'nothing awaiting approval',
      href: '#/actions', tone: k.pendingActions ? 'warn' : 'good' },
    { label: 'Active alerts', value: String(k.activeAlerts || 0),
      hint: k.highAlerts ? `${k.highAlerts} high severity` : 'threshold rules, evaluated server-side',
      href: '#/alerts', tone: k.activeAlerts ? 'warn' : '' },
    { label: 'Financial exposure', value: money(k.exposure || 0),
      hint: k.exposureCount ? `${k.exposureCount} open findings — identified, not recovered` : 'identified by rules — not yet recovered',
      href: '#/findings', tone: k.exposure > 0 ? 'bad' : 'good' },
    { label: 'Data health', value: k.health == null ? 'n/a' : `${k.health} / 100`,
      hint: k.health == null ? 'import data to score quality' : (k.healthFlagged ? `${k.healthFlagged} flagged rows excluded` : 'no flagged rows'),
      href: '#/dashboards/data-health', tone: k.health == null ? '' : (k.health >= 80 ? 'good' : 'warn') },
  ];
  const kpiBand = data.kpis ? `
    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">Executive KPIs</h2>
        <span class="badge badge-neutral">server-computed · your role's view</span>
      </div>
      <div class="kpis home-kpis">
        ${kpiDefs.map((d) => `
          <a class="kpi ${d.tone}" href="${d.href}" title="Open ${esc(d.label)}">
            <div class="kpi-label">${esc(d.label)}</div>
            <div class="kpi-value">${esc(d.value)}</div>
            <div class="kpi-hint">${esc(d.hint)}</div>
          </a>`).join('')}
      </div>
    </div>` : '';

  v.innerHTML = `
    <div class="home-head">
      <div class="home-head-text">
        <p class="home-kicker">Executive overview · <time datetime="${today.toISOString()}">${esc(dateStr)}</time></p>
        <h1>Good ${greeting()}, ${fname}.</h1>
        <p class="page-sub">What needs your attention across the organisation — every figure computed from your data, nothing guessed.</p>
      </div>
      <div class="home-head-actions">
        <label class="home-period-label" for="home-period">Reporting period
          <select id="home-period" class="home-select">
            <option value="7">Last 7 days</option>
            <option value="30" selected>Last 30 days</option>
            <option value="90">Last 90 days</option>
          </select>
        </label>
        ${primaryAction}
      </div>
    </div>

    ${kpiBand}

    ${data.money ? `
    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">Case money — three numbers, kept separate</h2>
        <span class="badge badge-neutral">cases you can see</span>
      </div>
      <div class="money-row">
        <div class="money-cell bad">
          <div class="kpi-label">Identified</div>
          <div class="kpi-value">${money(data.money.identified)}</div>
          <div class="kpi-hint">money we may be losing across your cases — not yet recovered</div>
        </div>
        <div class="money-cell warn">
          <div class="kpi-label">Approved</div>
          <div class="kpi-value">${money(data.money.approved)}</div>
          <div class="kpi-hint">approved to pursue in the workflow — agreed, still not cash</div>
        </div>
        <div class="money-cell good">
          <div class="kpi-label">Received</div>
          <div class="kpi-value">${money(data.money.received)}</div>
          <div class="kpi-hint">cash actually recorded back — kept separate on purpose</div>
        </div>
      </div>
    </div>` : (data.canCreateCase === false && data.quick ? `
    <div class="section"><div class="attention info">
      <div class="attention-icon" aria-hidden="true">ℹ</div>
      <div class="attention-body"><strong>No cases in your view yet</strong>
      <p>You are not on any case teams yet — an Admin can add you, and case money will appear here once you are on a team.</p></div>
    </div></div>` : '')}

    ${data.quick ? '' : `<div class="section">${setupWizardHtml()}</div>`}

    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">Decision intelligence</h2>
        <span class="badge badge-neutral">${data.items.length} item${data.items.length === 1 ? '' : 's'} · most important first</span>
      </div>
      <div class="attention-list">
        ${data.items.length ? data.items.map((i) => `
          <div class="attention ${i.severity}">
            <div class="attention-icon" aria-hidden="true">${ICONS[i.icon] || '•'}</div>
            <div class="attention-body">
              <div class="attention-top">
                <strong>${esc(i.title)}</strong>
                <span class="badge ${sevChip(i.severity)}">${esc(i.severity)}</span>
              </div>
              <p>${esc(i.body)}</p>
            </div>
            ${i.cta ? `<a class="btn btn-sm" href="${esc(i.cta.href)}">${esc(i.cta.label)}</a>` : ''}
          </div>`).join('') : `
          <div class="attention info"><div class="attention-icon">✓</div>
            <div class="attention-body"><strong>Nothing needs you right now</strong>
            <p>New data issues, security nudges and pending items will appear here.</p></div></div>`}
      </div>
    </div>

    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">Performance &amp; analytics</h2>
        <span class="badge badge-neutral" id="home-period-note">Rolling 30 days</span>
      </div>
      <div class="grid grid-2">
        <div class="chart-card">
          <h3>Findings by severity</h3>
          <p class="small muted" style="margin-top:-4px">First detected in the selected period · every row links to Findings</p>
          <div class="hbars" id="home-sev-bars"><div class="skeleton" style="height:120px"></div></div>
        </div>
        <div class="chart-card">
          <h3>Cases by stage</h3>
          <p class="small muted" style="margin-top:-4px">Where the pipeline stands today · click Cases in the sidebar to act</p>
          <div class="hbars" id="home-stage-bars">${
            (data.caseStages && data.caseStages.some((s) => s.n > 0))
              ? hbarRows(data.caseStages.filter((s) => s.n > 0).map((s) => ({ label: s.stage, n: s.n, tone: '' })), 'stage')
              : `<div class="chart-empty">No cases yet — create one to see the pipeline here.</div>`
          }</div>
        </div>
      </div>
    </div>

    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">Priority actions</h2>
        <a class="btn btn-sm" href="#/actions">Open action queue →</a>
      </div>
      <div id="home-priority"><div class="skeleton" style="height:110px"></div></div>
    </div>

    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">Quick actions</h2>
      </div>
      <div class="quick-actions">
        ${data.canCreateCase ? `<a class="btn" href="#/cases/new"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>New case</a>` : ''}
        ${['admin', 'analyst'].includes(state.user.role) ? `<a class="btn" href="#/data"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 16V4M6 10l6-6 6 6"/><path d="M4 20h16"/></svg>Upload data</a>` : ''}
        <a class="btn" href="#/findings"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>Review findings</a>
        <a class="btn" href="#/reports"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>Generate report</a>
        <a class="btn" href="#/ask"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>Ask P4</a>
        <a class="btn" href="#/forecast"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>View forecast</a>
      </div>
    </div>

    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">Recent activity</h2>
        <span class="badge badge-neutral">Decision Ledger · hash-chained</span>
      </div>
      <div class="card" id="home-activity"><div class="skeleton" style="height:110px"></div></div>
    </div>

    <div class="section">
      <div class="spread" style="margin-bottom:10px">
        <h2 style="margin:0">My cases</h2>
        ${data.canCreateCase ? `<a class="btn btn-primary btn-sm no-print" href="#/cases/new">+ New case</a>` : ''}
      </div>
      ${data.waitingCases > 0 ? `
        <div class="attention high" style="margin-bottom:10px">
          <div class="attention-icon" aria-hidden="true">✋</div>
          <div class="attention-body">
            <strong>${data.waitingCases} case${data.waitingCases === 1 ? '' : 's'} need your action</strong>
            <p>Handoffs, reviews and stage steps addressed to you or your role.</p>
          </div>
          <a class="btn btn-sm" href="#/cases?tab=waiting">Open waiting tab</a>
        </div>` : `
        <div class="attention info" style="margin-bottom:10px">
          <div class="attention-icon" aria-hidden="true">✓</div>
          <div class="attention-body"><strong>No cases waiting on you</strong>
          <p>When a case is handed to you or reaches your step, it shows up here.</p></div>
        </div>`}
      ${data.recentCases && data.recentCases.length ? `
        <div class="attention-list">
          ${data.recentCases.map((c) => `
            <div class="attention info">
              <div class="attention-icon" aria-hidden="true">📁</div>
              <div class="attention-body">
                <strong><a href="#/cases/${c.id}" style="color:inherit">${esc(c.name)}</a></strong>
                <p>${esc(c.stage)} · ${esc(c.severity)} · found ${money(c.found)}${c.kind === 'sample' ? ' · SAMPLE' : ''}</p>
              </div>
              <a class="btn btn-sm" href="#/cases/${c.id}">Open</a>
            </div>`).join('')}
        </div>` : `<p class="small muted">No cases yet.${data.canCreateCase ? ' Create the first one to see money here.' : ''}</p>`}
    </div>`;

  wireHome(data);
  if (needsSetup) wireSetupWizard();
}

/* ---- Overview helpers: period-scoped analytics, action queue, activity --- */
function sevChip(s) {
  return s === 'high' ? 'badge-bad' : s === 'medium' ? 'badge-warn'
    : s === 'low' ? 'badge-info' : 'badge-neutral';
}

function hbarRows(rows) {
  const max = Math.max(...rows.map((r) => r.n), 1);
  return rows.map((r) => `
    <div class="hbar-row" title="${esc(r.label)}: ${r.n}">
      <span class="hbar-label">${esc(r.label)}</span>
      <span class="hbar-track"><i class="hbar ${r.tone || ''}" style="width:${r.n ? Math.max(4, Math.round((r.n / max) * 100)) : 0}%"></i></span>
      <span class="hbar-val">${r.n}</span>
    </div>`).join('');
}

function homeEmpty(title, body) {
  return `<div class="attention info"><div class="attention-icon" aria-hidden="true">ℹ</div>
    <div class="attention-body"><strong>${esc(title)}</strong><p>${esc(body)}</p></div></div>`;
}

function wireHome(data) {
  const seq = viewSeq;
  const sel = $('#home-period');
  const daysOf = () => Number(sel && sel.value) || 30;
  const refresh = () => {
    const days = daysOf();
    const since = new Date(Date.now() - days * 86400000);
    const note = $('#home-period-note');
    if (note) note.textContent = `Rolling ${days} days · since ${fmtDate(since.toISOString())}`;
    loadHomeAnalytics(seq, days);
    loadHomeActivity(seq, days);
  };
  if (sel) sel.onchange = refresh;
  refresh();
  loadHomePriority(seq);
}

async function loadHomeAnalytics(seq, days) {
  const host = $('#home-sev-bars');
  if (!host) return;
  try {
    const from = new Date(Date.now() - days * 86400000).toISOString();
    const f = await api(`/api/findings?from=${encodeURIComponent(from)}&pageSize=100`);
    if (seq !== viewSeq) return;
    const counts = { critical: 0, high: 0, medium: 0, low: 0 };
    (f.items || []).forEach((x) => { if (counts[x.severity] !== undefined) counts[x.severity] += 1; });
    const rows = [
      { label: 'Critical', n: counts.critical, tone: 'bad' },
      { label: 'High', n: counts.high, tone: 'bad' },
      { label: 'Medium', n: counts.medium, tone: 'warn' },
      { label: 'Low', n: counts.low, tone: 'ok' },
    ];
    const total = counts.critical + counts.high + counts.medium + counts.low;
    const cap = f.total > 100 ? ` (first 100 of ${f.total})` : '';
    host.innerHTML = total
      ? hbarRows(rows) + `<p class="small muted" style="margin:8px 0 0">${total} finding(s) first detected in this period${cap} · <a href="#/findings">open Findings</a></p>`
      : `<div class="chart-empty">No findings first detected in this period. <a href="#/findings">Open Findings</a> for the full list.</div>`;
  } catch (e) {
    if (seq !== viewSeq) return;
    host.innerHTML = `<div class="chart-empty">Findings breakdown unavailable right now.</div>`;
  }
}

async function loadHomePriority(seq) {
  const host = $('#home-priority');
  if (!host) return;
  try {
    const a = await api('/api/actions?status=live&pageSize=6');
    if (seq !== viewSeq) return;
    const items = (a.items || []).slice(0, 6);
    if (!items.length) {
      host.innerHTML = homeEmpty('No live actions',
        'Proposals and in-flight work appear here with owners, deadlines and expected value.');
      return;
    }
    const today = new Date().toISOString().slice(0, 10);
    const statusLabel = { proposed: 'Awaiting approval', approved: 'Approved', in_progress: 'In progress' };
    const statusTone = { proposed: 'badge-warn', approved: 'badge-info', in_progress: 'badge-info' };
    host.innerHTML = `<div class="attention-list">${items.map((x) => {
      const overdue = x.due_date && x.due_date < today
        && ['proposed', 'approved', 'in_progress'].includes(x.status);
      const bits = [`<span class="badge ${statusTone[x.status] || 'badge-neutral'}">${esc(statusLabel[x.status] || x.status)}</span>`];
      if (overdue) bits.push(`<span class="badge badge-bad">Overdue · due ${esc(fmtDate(x.due_date))}</span>`);
      else if (x.due_date) bits.push(`<span class="small muted">due ${esc(fmtDate(x.due_date))}</span>`);
      if (x.expected_value != null) bits.push(`<span class="small muted">expected ${esc(money(x.expected_value, x.currency))}</span>`);
      return `
        <div class="attention ${overdue ? 'high' : 'info'}">
          <div class="attention-icon" aria-hidden="true">✓</div>
          <div class="attention-body">
            <div class="attention-top"><strong>${esc(x.title)}</strong></div>
            <p class="action-bits">${bits.join(' ')}</p>
          </div>
          <a class="btn btn-sm" href="#/actions/${x.id}">Open</a>
        </div>`;
    }).join('')}</div>`;
  } catch (e) {
    if (seq !== viewSeq) return;
    host.innerHTML = homeEmpty('Priority actions unavailable', e.message);
  }
}

async function loadHomeActivity(seq, days) {
  const host = $('#home-activity');
  if (!host) return;
  const cutoff = Date.now() - days * 86400000;
  const linkFor = (x) => {
    if (x.entity_type === 'case' && x.entity_id) return `#/cases/${x.entity_id}`;
    if (x.entity_type === 'finding' && x.entity_id) return `#/findings/${x.entity_id}`;
    if ((x.entity_type === 'action' || x.entity_type === 'case_action') && x.entity_id) return `#/actions/${x.entity_id}`;
    return null;
  };
  try {
    const l = await api('/api/ledger?pageSize=30');
    if (seq !== viewSeq) return;
    const items = (l.items || []).filter((x) => new Date(x.ts).getTime() >= cutoff).slice(0, 7);
    host.innerHTML = items.length ? `<ul class="activity-list">${items.map((x) => {
      const href = linkFor(x);
      return `<li class="activity-item">
        <time datetime="${esc(x.ts)}">${esc(fmtDateTime(x.ts))}</time>
        <div class="activity-body"><strong>${esc(x.actor_label || 'System')}</strong> — ${esc(x.summary || x.decision || '')}
        ${href ? ` · <a href="${href}">open record</a>` : ''}</div>
      </li>`;
    }).join('')}</ul>`
      : homeEmpty(`No ledger activity in the last ${days} days`,
        'Money-relevant decisions appear here the moment they are recorded.');
  } catch (e) {
    // Department roles don't receive the company-wide ledger — fall back to
    // what they can see (their findings) with an honest label.
    try {
      const f = await api('/api/findings?pageSize=6');
      if (seq !== viewSeq) return;
      const items = (f.items || [])
        .filter((x) => x.firstDetectedAt && new Date(x.firstDetectedAt).getTime() >= cutoff)
        .slice(0, 6);
      host.innerHTML = items.length ? `<ul class="activity-list">${items.map((x) => `
        <li class="activity-item">
          <time datetime="${esc(x.firstDetectedAt)}">${esc(fmtDateTime(x.firstDetectedAt))}</time>
          <div class="activity-body">New finding <strong>${esc(x.title)}</strong> (${esc(x.severity)}) · <a href="#/findings/${x.id}">open record</a></div>
        </li>`).join('')}</ul>`
        : homeEmpty(`No new findings in the last ${days} days`,
          'Your activity view shows the detections and decisions your role can see.');
    } catch (e2) {
      if (seq !== viewSeq) return;
      host.innerHTML = homeEmpty('Activity timeline unavailable', 'This view needs a case-team role.');
    }
  }
}

/* ---------------- guided setup wizard ---------------- */
function setupWizardHtml() {
  return `
    <div class="card">
      <div class="card-title"><h2>Guided setup - your first dashboard in 4 steps</h2>
        <span class="badge badge-info">No training needed</span></div>
      <div class="steps" id="setup-steps">
        <span class="step active" data-step="1"><span class="n">1</span> Upload</span>
        <span class="step" data-step="2"><span class="n">2</span> Map columns</span>
        <span class="step" data-step="3"><span class="n">3</span> Check quality</span>
        <span class="step" data-step="4"><span class="n">4</span> View findings</span>
      </div>
      <p class="small muted">Upload contracts, invoices and payments as CSV or Excel - or use our clearly-labelled sample data to see it working immediately.</p>
      <div class="row" style="margin-top:12px">
        <label class="btn btn-primary" style="margin:0">
          Choose file… <input type="file" id="setup-file" accept=".csv,.xlsx,.xls" hidden>
        </label>
        <button class="btn" id="setup-sample">Load sample data (3 files)</button>
        <a class="btn btn-ghost" href="#/data">Go to Data page</a>
      </div>
      <div id="setup-progress" hidden style="margin-top:14px">
        <div class="progress-line"><i id="setup-bar" style="width:5%"></i></div>
        <div class="setup-log" id="setup-log" style="margin-top:10px"></div>
      </div>
    </div>`;
}

function setupLog(msg) {
  const el = $('#setup-log');
  if (el) { el.textContent += msg + '\n'; el.scrollTop = el.scrollHeight; }
}
function setupStep(n) {
  $$('#setup-steps .step').forEach(s => {
    const i = Number(s.dataset.step);
    s.classList.toggle('active', i === n);
    s.classList.toggle('done', i < n);
  });
}
function setupBar(pct) { const b = $('#setup-bar'); if (b) b.style.width = pct + '%'; }

function wireSetupWizard() {
  const fileInput = $('#setup-file');
  if (fileInput) {
    fileInput.onchange = async () => {
      const f = fileInput.files[0];
      if (!f) return;
      $('#setup-progress').hidden = false;
      setupStep(1); setupBar(15);
      try {
        setupLog(`Uploading ${f.name} (${num(f.size)} bytes)…`);
        const r = await uploadFile(f);
        setupLog(`✓ ${num(r.rows)} rows received. Suggested type: ${r.suggestedKind}.`);
        setupStep(2); setupBar(40);
        location.hash = '#/data/' + r.datasetId;
        toast('File uploaded. Confirm the column mapping next.', 'good');
      } catch (err) {
        setupLog('✗ ' + err.message);
        toast(err.message, 'bad', 6000);
      }
    };
  }
  const sampleBtn = $('#setup-sample');
  if (sampleBtn) sampleBtn.onclick = () => runSampleSetup();
}

async function uploadFile(file) {
  return api(`/api/datasets/upload?filename=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    body: file,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}

async function runSampleSetup() {
  $('#setup-progress').hidden = false;
  const log = (m) => setupLog(m);
  try {
    log('Fetching clearly-labelled SAMPLE files…');
    const { samples } = await api('/api/samples');
    const wanted = ['SAMPLE_contracts.csv', 'SAMPLE_invoices.csv', 'SAMPLE_payments.csv']
      .map(n => samples.find(s => s.name === n)).filter(Boolean);
    if (!wanted.length) throw new Error('Sample files missing. Run: npm run seed');
    let done = 0;
    for (const s of wanted) {
      setupStep(1);
      log(`→ ${s.name}`);
      const text = await (await fetch('/api/samples/' + s.name)).text();
      const blob = new Blob([text], { type: 'text/csv' });
      const r = await uploadFile(new File([blob], s.name));
      log(`  ✓ ${num(r.rows)} rows. Mapping columns…`);
      setupStep(2); setupBar(20 + done * 25);
      await api(`/api/datasets/${r.datasetId}/mapping`, {
        method: 'PUT', body: { kind: r.suggestedKind, mapping: r.autoMapping },
      });
      log(`  ✓ mapped. Running data-quality checks…`);
      setupStep(3); setupBar(30 + done * 25);
      const clean = await api(`/api/datasets/${r.datasetId}/clean`, { method: 'POST' });
      const by = clean.report.byIssue;
      const issues = Object.entries(by).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(', ') || 'none';
      log(`  ✓ checks done (${clean.report.flaggedRows} flagged: ${issues}). Excluding duplicates & invalid rows…`);
      await api(`/api/datasets/${r.datasetId}/bulk-exclude`, {
        method: 'POST', body: { issues: ['duplicate', 'blank_key', 'missing_required', 'invalid_date', 'invalid_amount'], excluded: true },
      });
      const imp = await api(`/api/datasets/${r.datasetId}/import`, { method: 'POST' });
      log(`  ✓ imported ${num(imp.imported)} rows (${imp.skipped} held back).`);
      setupBar(45 + done * 25);
      done++;
    }
    setupStep(4); setupBar(100);
    log('🎉 Setup complete. Opening your Executive dashboard…');
    toast('Sample data loaded. Opening dashboards…', 'good');
    setTimeout(() => { location.hash = '#/dashboards/executive'; }, 900);
  } catch (err) {
    log('✗ ' + err.message);
    toast(err.message, 'bad', 7000);
  }
}

/* ============================================================
   DATA PAGE
   ============================================================ */
async function viewDataList() {
  const seq = ++viewSeq;
  setActiveNav('data');
  const v = $('#view');
  v.innerHTML = `<h1>Data</h1><p class="page-sub">Upload contracts, invoices and payments. Database and API connectors arrive in a later phase.</p>
    <div class="skeleton" style="height:180px"></div>`;
  try {
    const data = await api('/api/datasets');
    if (seq !== viewSeq) return;
    const canUpload = state.user.role === 'admin' || state.user.role === 'analyst';
    v.innerHTML = `
      <div class="spread">
        <div><h1>Data</h1><p class="page-sub">Upload contracts, invoices and payments. Files are validated, then you map columns and run quality checks. Database and API connectors arrive in a later phase.</p></div>
      </div>

      ${canUpload ? `
      <div class="card section">
        <div class="card-title"><h2>Upload a file</h2><span class="badge badge-neutral">CSV · XLSX · max ${'25'} MB</span></div>
        <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="Upload a CSV or Excel file">
          <strong>Drop a CSV or Excel file here</strong>
          <span>or click to choose · your file text is treated as data, never as instructions</span>
          <input type="file" id="file-input" accept=".csv,.xlsx,.xls" hidden>
        </div>
        <div class="row" style="margin-top:12px">
          <button class="btn btn-sm" id="load-sample">Load sample data instead</button>
          <span class="small muted">Sample files are clearly labelled and use generated data.</span>
        </div>
        <div id="upload-progress" hidden style="margin-top:12px">
          <div class="progress-line"><i style="width:40%"></i></div>
          <p class="small muted" id="upload-status">Uploading…</p>
        </div>
      </div>` : `
      <div class="alert alert-info">You can view datasets, but uploading and cleaning is for Admin and Analyst roles.</div>`}

      <div class="card section">
        <div class="card-title"><h2>Datasets</h2><span class="badge badge-neutral">${data.datasets.length} total</span></div>
        ${data.datasets.length ? `
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Name</th><th>Type</th><th>Status</th><th class="num">Rows</th><th class="num">Flagged</th><th>Uploaded</th><th></th></tr></thead>
          <tbody>
            ${data.datasets.map(d => `
              <tr class="clickable" data-go="#/data/${d.id}">
                <td><strong>${esc(d.name)}</strong>${d.isSample ? ' <span class="badge badge-sample">sample</span>' : ''}<br><span class="small muted mono">${esc(d.filename)}</span></td>
                <td>${esc(d.kindLabel)}</td>
                <td>${statusBadge(d.status)}</td>
                <td class="num">${num(d.rowCount)}</td>
                <td class="num">${d.flagged ? `<span class="row-flag">${num(d.flagged)}</span>` : '0'}</td>
                <td class="small muted">${fmtDateTime(d.createdAt)}${d.uploadedBy ? '<br>by ' + esc(d.uploadedBy) : ''}</td>
                <td><span class="btn btn-sm">Open</span></td>
              </tr>`).join('')}
          </tbody></table></div>` : `
          <div class="empty" style="text-align:center;padding:30px 10px">
            <div style="font-size:34px">📁</div>
            <h3>No data yet</h3>
            <p class="small muted">Upload a CSV/Excel file above, or load the sample data to explore Decision Layer in a minute.</p>
          </div>`}
      </div>

      <div class="card small muted">
        <strong>What happens next:</strong> map columns → quality checks (duplicates, missing values) → import → dashboards.
        One definition per metric is kept in <a href="#/admin/metrics">Admin → Metrics</a>.
      </div>`;

    if (canUpload) wireUpload();
    $$('tr[data-go]').forEach(tr => tr.onclick = () => { location.hash = tr.dataset.go; });
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    v.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

function statusBadge(s) {
  const map = {
    uploaded: ['badge-warn', 'Needs mapping'],
    mapped: ['badge-warn', 'Needs checks'],
    cleaned: ['badge-info', 'Ready to import'],
    active: ['badge-good', 'Active'],
    error: ['badge-bad', 'Error'],
  };
  const [cls, label] = map[s] || ['badge-neutral', s];
  return `<span class="badge ${cls}">${label}</span>`;
}

function wireUpload() {
  const dz = $('#dropzone');
  const fi = $('#file-input');
  if (!dz) return;
  dz.onclick = () => fi.click();
  dz.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } };
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
  dz.ondragleave = () => dz.classList.remove('drag');
  dz.ondrop = (e) => {
    e.preventDefault(); dz.classList.remove('drag');
    if (e.dataTransfer.files[0]) doUpload(e.dataTransfer.files[0]);
  };
  fi.onchange = () => { if (fi.files[0]) doUpload(fi.files[0]); };
  $('#load-sample').onclick = async () => {
    try {
      const { samples } = await api('/api/samples');
      const f = samples.find(s => s.name === 'SAMPLE_invoices.csv');
      if (!f) throw new Error('Sample files missing. Run npm run seed.');
      const text = await (await fetch('/api/samples/' + f.name)).text();
      doUpload(new File([new Blob([text])], f.name));
    } catch (err) { toast(err.message, 'bad'); }
  };
}

async function doUpload(file) {
  $('#upload-progress').hidden = false;
  $('#upload-status').textContent = `Uploading ${file.name}…`;
  try {
    const r = await uploadFile(file);
    toast(`${num(r.rows)} rows uploaded. Map the columns next.`, 'good');
    location.hash = '#/data/' + r.datasetId;
  } catch (err) {
    $('#upload-progress').hidden = true;
    toast(err.message, 'bad', 6500);
  }
}

/* ============================================================
   DATASET DETAIL
   ============================================================ */
async function viewDataset(id, tab) {
  const seq = ++viewSeq;
  setActiveNav('data');
  state.currentDatasetTab = tab || state.currentDatasetTab || 'preview';
  const v = $('#view');
  v.innerHTML = `<div class="skeleton" style="height:32px;width:40%"></div><div class="skeleton" style="height:240px;margin-top:14px"></div>`;
  try {
    const data = await api('/api/datasets/' + id);
    if (seq !== viewSeq) return;
    renderDataset(data, id);
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    v.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>
      <a class="btn" href="#/data">← Back to Data</a>`;
  }
}

function canEditData() { return ['admin', 'analyst'].includes(state.user.role); }

function renderDataset(data, id) {
  const d = data.dataset;
  const v = $('#view');
  const tabs = [
    ['preview', 'Preview rows'],
    ['map', 'Map columns'],
    ['clean', 'Quality checks'],
    ['manage', 'Manage'],
  ];
  v.innerHTML = `
    <div class="spread">
      <div>
        <a class="small" href="#/data">← Data</a>
        <h1>${esc(d.name)} ${d.isSample ? '<span class="badge badge-sample">sample</span>' : ''}</h1>
        <p class="page-sub" style="margin-bottom:8px">
          ${esc(d.kindLabel)} · <span class="mono">${esc(d.filename)}</span> · ${num(d.rowCount)} rows ·
          ${statusBadge(d.status)} · updated ${fmtDateTime(d.updatedAt)}
        </p>
      </div>
      <div class="row no-print">
        ${d.status === 'active'
          ? `<span class="badge badge-good">✓ In dashboards</span>`
          : d.importedRows > 0 ? `<span class="badge badge-neutral">Imported ${num(d.importedRows)} rows (inactive)</span>` : ''}
      </div>
    </div>
    <div class="tabs no-print" role="tablist">
      ${tabs.map(([k, label]) => `<button class="tab ${state.currentDatasetTab === k ? 'active' : ''}" data-tab="${k}" role="tab" aria-selected="${state.currentDatasetTab === k}">${label}</button>`).join('')}
    </div>
    <div id="ds-tab-panel"></div>`;

  $$('.tab', v).forEach(t => t.onclick = () => {
    state.currentDatasetTab = t.dataset.tab;
    $$('.tab', v).forEach(x => { x.classList.toggle('active', x === t); x.setAttribute('aria-selected', x === t); });
    renderTabPanel(data, id);
  });
  renderTabPanel(data, id);
}

function renderTabPanel(data, id) {
  const panel = $('#ds-tab-panel');
  const tab = state.currentDatasetTab;
  if (tab === 'preview') return renderPreviewTab(panel, data, id);
  if (tab === 'map') return renderMapTab(panel, data, id);
  if (tab === 'clean') return renderCleanTab(panel, data, id);
  if (tab === 'manage') return renderManageTab(panel, data, id);
}

/* ---- preview ---- */
let previewPage = 1;
async function renderPreviewTab(panel, data, id) {
  const seq = ++viewSeq;
  panel.innerHTML = `<div class="card"><div class="skeleton" style="height:200px"></div></div>`;
  try {
    const rows = await api(`/api/datasets/${id}/rows?page=${previewPage}&pageSize=50`);
    if (seq !== viewSeq) return;
    const headers = Object.keys(rows.rows[0]?.data || data.preview[0]?.data || {});
    panel.innerHTML = `
      <div class="card">
        <div class="card-title">
          <h2>Raw rows <span class="badge badge-neutral">evidence</span></h2>
          <div class="row">
            <span class="small muted">${num(rows.total)} rows · showing page ${rows.page}</span>
            ${canEditData() ? `<button class="btn btn-sm" id="toggle-explain">How exclusions work</button>` : ''}
          </div>
        </div>
        ${rows.rows.some(r => r.flags) ? `<div class="alert alert-warn small">Rows with an amber flag have quality issues (duplicate, missing or invalid values). They are kept as evidence; excluded rows never count in dashboards.</div>` : ''}
        <div class="table-wrap"><table class="data">
          <thead><tr><th>#</th>${headers.map(h => `<th>${esc(h)}</th>`).join('')}<th>Flags</th>${canEditData() ? '<th>Included</th>' : ''}</tr></thead>
          <tbody>
            ${rows.rows.map(r => `
              <tr>
                <td class="muted">${r.rowNo}</td>
                ${headers.map(h => `<td>${r.data[h] === '' || r.data[h] == null ? '<span class="empty-cell">—</span>' : esc(r.data[h])}</td>`).join('')}
                <td>${r.flags ? `<span class="badge badge-warn" title="${esc(r.flags.issues.join(', '))}">${esc(r.flags.issues.join(', '))}</span>` : '<span class="badge badge-good">clean</span>'}</td>
                ${canEditData() ? `<td>${data.dataset.status === 'active'
                  ? `<span class="small muted">${r.excluded ? 'excluded' : 'yes'}</span>`
                  : `<input type="checkbox" ${r.excluded ? '' : 'checked'} data-row="${r.id}" aria-label="Include row ${r.rowNo}">`}</td>` : ''}
              </tr>`).join('')}
          </tbody></table></div>
        <div class="pagination">
          <button class="btn btn-sm" id="pg-prev" ${rows.page <= 1 ? 'disabled' : ''}>← Previous</button>
          <span>Page ${rows.page} of ${Math.max(1, Math.ceil(rows.total / rows.pageSize))}</span>
          <button class="btn btn-sm" id="pg-next" ${rows.page * rows.pageSize >= rows.total ? 'disabled' : ''}>Next →</button>
        </div>
      </div>`;
    $('#pg-prev').onclick = () => { previewPage--; renderPreviewTab(panel, data, id); };
    $('#pg-next').onclick = () => { previewPage++; renderPreviewTab(panel, data, id); };
    $$('input[type=checkbox][data-row]', panel).forEach(cb => cb.onchange = async () => {
      try {
        await api(`/api/datasets/${id}/rows/${cb.dataset.row}/exclude`, {
          method: 'POST', body: { excluded: !cb.checked },
        });
        toast(cb.checked ? 'Row included.' : 'Row excluded from dashboards. You can re-enable it.', 'good');
      } catch (e) { toast(e.message, 'bad'); cb.checked = !cb.checked; }
    });
    const ex = $('#toggle-explain');
    if (ex) ex.onclick = () => openModal(`
      <h2 id="modal-title">Exclusions are safe & reversible</h2>
      <p class="small">Flagged rows are never silently dropped. They stay visible here as evidence.</p>
      <ul class="small" style="color:var(--ink-2);padding-left:18px">
        <li><strong>Duplicate</strong> - same business key (invoice/payment/contract number) seen before.</li>
        <li><strong>Missing required</strong> - a required value (amount, date, key) is blank.</li>
        <li><strong>Invalid</strong> - a date or amount could not be parsed.</li>
      </ul>
      <p class="small">You choose what to exclude on the <em>Quality checks</em> tab. Changes work until the dataset is imported; after import you can deactivate the whole dataset instead (undo available).</p>
      <div class="modal-actions"><button class="btn btn-primary" data-close-modal="1">Got it</button></div>`);
  } catch (e) {
    if (seq !== viewSeq) return;
    panel.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
  }
}

/* ---- mapping ---- */
function renderMapTab(panel, data, id) {
  const editable = canEditData() && data.dataset.status !== 'active';
  const mapping = data.mapping || {};
  const fields = data.fields;
  const headers = data.preview[0] ? Object.keys(data.preview[0].data) : [];
  panel.innerHTML = `
    <div class="card">
      <div class="card-title"><h2>Map columns</h2>
        ${data.dataset.status === 'active' ? '<span class="badge badge-good">Imported - mapping locked</span>' : ''}</div>
      <p class="small muted">Tell Decision Layer which column means what. Required fields are marked *. One source column can only be used once.</p>
      <div class="field" style="max-width:320px">
        <label for="ds-kind">Dataset type</label>
        <select id="ds-kind" ${editable ? '' : 'disabled'}>
          ${['invoices', 'payments', 'contracts'].map(k => `<option value="${k}" ${data.dataset.kind === k ? 'selected' : ''}>${k[0].toUpperCase() + k.slice(1)}</option>`).join('')}
        </select>
      </div>
      <div class="mapping-grid">
        ${fields.map(f => `
          <div class="mapping-item ${f.required ? 'required' : ''}">
            <label for="map-${f.name}">${esc(f.label)}</label>
            <select id="map-${f.name}" data-field="${esc(f.name)}" ${editable ? '' : 'disabled'}>
              <option value="">— not mapped —</option>
              ${headers.map(h => `<option value="${esc(h)}" ${mapping[f.name] === h ? 'selected' : ''}>${esc(h)}</option>`).join('')}
            </select>
            ${f.sensitive ? '<span class="badge badge-info">masked by role</span>' : ''}
            ${f.required ? '<span class="badge badge-warn">required</span>' : ''}
          </div>`).join('')}
      </div>
      ${editable ? `<div class="row" style="margin-top:16px">
        <button class="btn btn-primary" id="save-mapping">Save mapping &amp; run checks →</button>
        <button class="btn" id="auto-mapping">Re-run auto-mapping</button>
      </div>` : ''}
      <div id="map-msg"></div>
    </div>`;

  if (!editable) return;
  const draftKey = 'mapping-' + id;
  const readPicks = () => {
    const picks = {};
    fields.forEach(f => {
      const sel = $('#map-' + f.name);
      if (sel && sel.value) picks[f.name] = sel.value;
    });
    return { kind: $('#ds-kind').value, mapping: picks };
  };
  const note = (html) => { const box = $('#map-msg'); if (box) box.innerHTML = html; };

  // Picking 15 columns by hand and losing it to a refresh is exactly the kind
  // of work this app must not throw away: write the picks as they are made and
  // offer them back, clearly labelled as unsaved.
  fields.forEach(f => {
    const sel = $('#map-' + f.name);
    if (sel) sel.onchange = () => draftPut(draftKey, readPicks());
  });
  if ($('#ds-kind')) $('#ds-kind').onchange = () => draftPut(draftKey, readPicks());

  (async () => {
    const saved = await draftGet(draftKey);
    if (!saved || !saved.mapping) return;
    const changed = Object.keys(saved.mapping).filter(k => (data.mapping || {})[k] !== saved.mapping[k]);
    if (!changed.length) { draftClear(draftKey); return; }
    fields.forEach(f => {
      const sel = $('#map-' + f.name);
      if (sel && saved.mapping[f.name]) sel.value = saved.mapping[f.name];
    });
    if (saved.kind && $('#ds-kind')) $('#ds-kind').value = saved.kind;
    note(`<div class="card" style="border-color:var(--warn);margin-top:12px">
      <strong>We put your unsaved mapping back.</strong>
      <p class="small" style="margin:6px 0 0">${changed.length} column${changed.length === 1 ? '' : 's'} you had chosen
      ${changed.length === 1 ? 'was' : 'were'} not saved yet — restored from ${esc(new Date(saved.savedAt).toLocaleString())}.
      Press “Save mapping &amp; run checks” to keep ${changed.length === 1 ? 'it' : 'them'}.
      <button class="btn btn-sm" id="map-discard" style="margin-left:8px">Discard and start from the saved mapping</button></p>
    </div>`);
    const discard = $('#map-discard');
    if (discard) discard.onclick = () => {
      fields.forEach(f => { const sel = $('#map-' + f.name); if (sel) sel.value = (data.mapping || {})[f.name] || ''; });
      if ($('#ds-kind')) $('#ds-kind').value = data.dataset.kind;
      draftClear(draftKey);
      note('');
      toast('Back to the saved mapping.', 'ok');
    };
  })();

  $('#auto-mapping').onclick = () => {
    const auto = data.autoSuggestion || {};
    fields.forEach(f => { const s = $('#map-' + f.name); if (s) s.value = auto[f.name] || ''; });
    draftPut(draftKey, readPicks());
    toast('Auto-mapping applied from header names. Review before saving.', 'good');
  };
  $('#save-mapping').onclick = async () => {
    const mapping2 = {};
    fields.forEach(f => {
      // Read through the attribute the markup carries, so a renamed element id
      // cannot silently break the save.
      const s = $(`[data-field="${f.name}"]`) || $('#map-' + f.name);
      if (s && s.value) mapping2[f.name] = s.value;
    });
    try {
      await api(`/api/datasets/${id}/mapping`, {
        method: 'PUT', body: { kind: $('#ds-kind').value, mapping: mapping2 },
      });
      draftClear(draftKey);
      toast('Mapping saved. Running quality checks…', 'good');
      state.currentDatasetTab = 'clean';
      const fresh = await api('/api/datasets/' + id);
      renderDataset(fresh, id);
    } catch (e) {
      $('#map-msg').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
    }
  };
}

/* ---- clean ---- */
async function renderCleanTab(panel, data, id) {
  const seq = ++viewSeq;
  const editable = canEditData() && data.dataset.status !== 'active';
  panel.innerHTML = `<div class="card"><div class="skeleton" style="height:160px"></div></div>`;
  let report = data.cleaning;
  if (!report && data.dataset.status !== 'active' && editable) {
    try {
      const r = await api(`/api/datasets/${id}/clean`, { method: 'POST' });
      if (seq !== viewSeq) return;
      report = r.report;
      data.cleaning = report;
      toast(r.message, report.flaggedRows ? 'warn' : 'good');
    } catch (e) {
      if (seq !== viewSeq) return;
      panel.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
      return;
    }
  }
  if (!report) {
    panel.innerHTML = `<div class="card"><p class="muted">No quality report yet. Save the column mapping first, then return here.</p></div>`;
    return;
  }
  const by = report.byIssue;
  const issueLabels = {
    duplicate: 'Duplicates (same number again)',
    missing_required: 'Missing required values',
    invalid_date: 'Invalid dates',
    invalid_amount: 'Invalid amounts',
    blank_key: 'Missing key (invoice/payment/contract no)',
    mixed_currency: 'Mixed currencies (row uses a different currency from the rest of the file)',
  };
  const activeIssues = Object.entries(by).filter(([, n]) => n > 0);

  panel.innerHTML = `
    <div class="card">
      <div class="card-title"><h2>Quality checks</h2>
        <button class="btn btn-sm" id="re-run" ${editable ? '' : 'disabled'}>Re-run checks</button></div>
      <div class="check-summary">
        <div class="check-item"><span class="n">${num(report.total)}</span><span class="l">Rows scanned</span></div>
        <div class="check-item ${report.cleanRows === report.total ? 'goodish' : 'warnish'}"><span class="n">${num(report.cleanRows)}</span><span class="l">Fully clean</span></div>
        <div class="check-item ${report.flaggedRows ? 'warnish' : 'goodish'}"><span class="n">${num(report.flaggedRows)}</span><span class="l">Flagged rows</span></div>
        <div class="check-item"><span class="n">${esc(report.keyField)}</span><span class="l">Business key (duplicates checked on this)</span></div>
        ${report.currencies && report.currencies.length ? `
          <div class="check-item ${report.mixedCurrencies ? 'warnish' : 'goodish'}">
            <span class="n">${esc(report.currencies.map(c => `${c.code} (${num(c.rows)})`).join(' · '))}</span>
            <span class="l">${report.mixedCurrencies ? 'Mixed currencies found - amounts are converted to the base currency' : 'Currency in this file'}</span>
          </div>` : ''}
      </div>

      ${activeIssues.length ? `
        <h3>Issues found</h3>
        ${activeIssues.map(([k, n]) => `
          <label class="issue-check">
            <input type="checkbox" data-issue="${k}" ${['duplicate', 'blank_key', 'missing_required', 'invalid_date', 'invalid_amount', 'mixed_currency'].includes(k) ? 'checked' : ''} ${editable ? '' : 'disabled'}>
            <span>${esc(issueLabels[k] || k)} — <strong>${num(n)}</strong> rows</span>
          </label>`).join('')}
        ${editable ? `<div class="row" style="margin-top:8px">
          <button class="btn btn-sm" id="exclude-sel">Exclude selected</button>
          <button class="btn btn-sm btn-ghost" id="include-all">Include everything flagged</button>
        </div>` : ''}
        <p class="small muted" style="margin-top:8px">Rows with missing/invalid required values are <strong>always</strong> held back from import - dashboards only use numbers that parse.</p>
      ` : `<div class="alert alert-good">All ${num(report.total)} rows passed the checks. 🎉</div>`}

      ${report.samples.length ? `
        <h3 style="margin-top:16px">Sample flagged rows</h3>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Row</th><th>Issues</th><th>Content (first columns)</th></tr></thead>
          <tbody>${report.samples.map(s => `
            <tr><td class="muted">${s.rowNo}</td>
            <td><span class="badge badge-warn">${esc(s.issues.join(', '))}</span></td>
            <td class="mono small">${esc(Object.entries(s.data).slice(0, 5).map(([k, v]) => `${k}=${v}`).join(' | '))}</td></tr>`).join('')}
          </tbody></table></div>` : ''}

      <div class="row" style="margin-top:18px">
        ${data.dataset.status === 'active'
          ? `<span class="badge badge-good">Already imported</span><a class="btn" href="#/dashboards/finance">View dashboards →</a>`
          : editable ? `<button class="btn btn-primary" id="do-import">Import ${num(report.total - (report.byIssue.blank_key || 0) - (report.byIssue.missing_required || 0) - (report.byIssue.invalid_date || 0) - (report.byIssue.invalid_amount || 0) - (report.byIssue.duplicate || 0))}+ rows into dashboards →</button>
            <span class="small muted">Duplicates you excluded are skipped; everything else clean is imported.</span>` : ''}
      </div>
      <div id="clean-msg"></div>
    </div>`;

  $('#re-run').onclick = async () => {
    try {
      const r = await api(`/api/datasets/${id}/clean`, { method: 'POST' });
      data.cleaning = r.report;
      renderCleanTab(panel, data, id);
      toast(r.message, r.report.flaggedRows ? 'warn' : 'good');
    } catch (e) { toast(e.message, 'bad'); }
  };
  const sel = () => $$('input[data-issue]:checked', panel).map(c => c.dataset.issue);
  const exBtn = $('#exclude-sel');
  if (exBtn) exBtn.onclick = async () => {
    try {
      const r = await api(`/api/datasets/${id}/bulk-exclude`, { method: 'POST', body: { issues: sel(), excluded: true } });
      toast(`${r.changed} rows excluded from dashboards (reversible).`, 'good');
      const fresh = await api('/api/datasets/' + id);
      renderDataset(fresh, id);
    } catch (e) { toast(e.message, 'bad'); }
  };
  const inBtn = $('#include-all');
  if (inBtn) inBtn.onclick = async () => {
    try {
      const r = await api(`/api/datasets/${id}/bulk-exclude`, { method: 'POST', body: { issues: [], excluded: false } });
      toast(`${r.changed} rows included again.`, 'good');
      const fresh = await api('/api/datasets/' + id);
      renderDataset(fresh, id);
    } catch (e) { toast(e.message, 'bad'); }
  };
  const imp = $('#do-import');
  if (imp) imp.onclick = async () => {
    const ok = await confirmDialog({
      title: 'Import this dataset?',
      message: 'Clean rows will start counting in dashboards immediately. You can deactivate the dataset later if needed (undo).',
      confirmLabel: 'Import now',
    });
    if (!ok) return;
    imp.disabled = true; imp.textContent = 'Importing…';
    try {
      const r = await api(`/api/datasets/${id}/import`, { method: 'POST' });
      toast(r.message, 'good', 6000);
      const fresh = await api('/api/datasets/' + id);
      renderDataset(fresh, id);
    } catch (e) {
      imp.disabled = false; imp.textContent = 'Import →';
      $('#clean-msg').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
    }
  };
}

/* ---- manage ---- */
function renderManageTab(panel, data, id) {
  const d = data.dataset;
  const isAdmin = state.user.role === 'admin';
  const canRows = ['admin', 'analyst'].includes(state.user.role);
  panel.innerHTML = `
    <div class="grid grid-2">
      <div class="card">
        <h3>Export</h3>
        <p class="small muted">Exports are role-checked on the server and every export is written to the audit log. Spreadsheet-safe (formula injection blocked).</p>
        <div class="row">
          ${canRows ? `<button class="btn btn-sm" data-export="csv">Export CSV</button>
          <button class="btn btn-sm" data-export="xlsx">Export Excel</button>` :
          `<span class="small muted">Your role cannot export row-level data.</span>`}
        </div>
      </div>
      <div class="card">
        <h3>Inclusion in dashboards</h3>
        <p class="small muted">${d.status === 'active'
          ? 'This dataset is active - its rows count in every dashboard.'
          : d.importedRows > 0 ? 'Deactivated: imported rows exist but are kept out of dashboards.' : 'Not imported yet.'}</p>
        ${d.importedRows > 0 && isAdmin ? `
          <button class="btn btn-sm ${d.status === 'active' ? '' : 'btn-primary'}" id="toggle-status">
            ${d.status === 'active' ? 'Deactivate (remove from dashboards)' : 'Activate (include in dashboards)'}
          </button>
          <p class="small muted" style="margin-top:6px">Both directions work - this is your undo.</p>` : ''}
      </div>
    </div>
    ${isAdmin ? `
    <div class="card" style="border-color:#fecaca">
      <h3 style="color:var(--bad)">Danger zone</h3>
      <p class="small muted">Deleting removes the dataset, its rows and its imported figures. The deletion itself is recorded in the tamper-evident audit log and cannot be undone.</p>
      <button class="btn btn-danger btn-sm" id="del-ds">Delete dataset…</button>
    </div>` : ''}`;

  $$('[data-export]', panel).forEach(b => b.onclick = () => {
    window.open(`/api/datasets/${id}/export?format=${b.dataset.export}`, '_blank');
  });
  const ts = $('#toggle-status', panel);
  if (ts) ts.onclick = async () => {
    try {
      const target = d.status === 'active' ? 'mapped' : 'active';
      const r = await api(`/api/datasets/${id}/status`, { method: 'POST', body: { status: target } });
      toast(r.message, 'good', 6000);
      const fresh = await api('/api/datasets/' + id);
      renderDataset(fresh, id);
    } catch (e) { toast(e.message, 'bad'); }
  };
  const del = $('#del-ds', panel);
  if (del) del.onclick = async () => {
    const ok = await confirmDialog({
      title: 'Delete this dataset?',
      danger: true,
      confirmLabel: 'Delete forever',
      requireText: d.name,
      message: 'This removes <strong>all rows</strong> and imported figures for this dataset. It cannot be undone.',
    });
    if (!ok) return;
    try {
      const r = await api(`/api/datasets/${id}`, { method: 'DELETE', body: { confirm: d.name } });
      toast(r.message, 'good');
      location.hash = '#/data';
    } catch (e) { toast(e.message, 'bad'); }
  };
}

/* ============================================================
   DASHBOARDS
   ============================================================ */
const DASH_TITLES = {
  executive: ['Executive', 'Money in, money out, what needs deciding'],
  finance: ['Finance', 'Invoices, collections and overdue exposure'],
  operations: ['Operations', 'Throughput, timeliness and contract coverage'],
  department: ['Department', 'Your unit, scoped to what you own'],
  'data-health': ['Data Health', 'Is the data behind these numbers trustworthy?'],
};

async function viewDashboard(name) {
  if (!DASH_TITLES[name]) { location.hash = '#/home'; return; }
  const seq = ++viewSeq;
  setActiveNav('dash-' + name);
  const v = $('#view');
  const [title, sub] = DASH_TITLES[name];
  v.innerHTML = `
    <div class="spread no-print">
      <div><h1>${title}</h1><p class="page-sub">${sub}</p></div>
      <div class="row">
        <button class="btn btn-sm" id="print-btn" title="Opens your browser's print dialog - choose Save as PDF">Export PDF</button>
        ${state.user.role !== 'department' ? `
          <button class="btn btn-sm" id="exp-csv">Export CSV</button>
          <button class="btn btn-sm" id="exp-xlsx">Export Excel</button>` : ''}
      </div>
    </div>
    <div id="dash-body"><div class="skeleton" style="height:90px"></div>
      <div class="skeleton" style="height:120px;margin-top:14px"></div>
      <div class="skeleton" style="height:240px;margin-top:14px"></div></div>`;

  $('#print-btn').onclick = () => window.print();
  const f = state.dashFilters[name] || {};
  const expQ = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  /**
   * Exports are fetched with the session cookie and handed to the browser as a
   * download. `window.open` was the old way and it fails in two ordinary
   * situations - a pop-up blocker, and Safari on iOS - both of which leave the
   * button looking dead. This also lets the click be tested.
   */
  const exportDash = async (format) => {
    const url = `/api/dashboards/${name}/export?format=${format}${expQ ? '&' + expQ : ''}`;
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`Export failed (${res.status}).`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${name}.${format === 'xlsx' ? 'xlsx' : 'csv'}`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
      toast('Export ready.', 'ok');
    } catch (e) { toast(e.message, 'bad'); }
  };
  const csv = $('#exp-csv'); if (csv) csv.onclick = () => exportDash('csv');
  const xls = $('#exp-xlsx'); if (xls) xls.onclick = () => exportDash('xlsx');

  try {
    const [opts, data] = await Promise.all([
      api('/api/dashboards/options'),
      api('/api/dashboards/' + name + qs(f)),
    ]);
    if (seq !== viewSeq) return;
    renderDashboard(name, opts, data, f);
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    const b = $('#dash-body');
    const html = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>
      <button class="btn" id="retry">Try again</button>`;
    if (b) b.innerHTML = html;
    else toast(e.message, 'bad');
    const r = $('#retry'); if (r) r.onclick = () => viewDashboard(name);
  }
}

function qs(f) {
  const p = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
  const s = p.toString();
  return s ? '?' + s : '';
}

function renderDashboard(name, opts, data, f) {
  const body = $('#dash-body');
  const base = data.baseCurrency || 'NGN';

  if (data.insufficient && !data.kpis.length) {
    body.innerHTML = `
      ${filtersHtml(opts, f, name)}
      <div class="card" style="text-align:center;padding:44px 20px">
        <div style="font-size:38px">🧭</div>
        <h2>Nothing to show yet</h2>
        <p class="muted">${esc(data.message || 'No rows match these filters.')}</p>
        <div class="row" style="justify-content:center">
          <a class="btn btn-primary" href="#/data">Add data</a>
          <button class="btn" id="clear-filters-2">Clear filters</button>
        </div>
      </div>`;
    wireFilters(name, opts, f);
    const c2 = $('#clear-filters-2'); if (c2) c2.onclick = () => { state.dashFilters[name] = {}; viewDashboard(name); };
    return;
  }

  body.innerHTML = `
    ${filtersHtml(opts, f, name)}
    ${data.scopeNote ? `<div class="scope-note">🔒 ${esc(data.scopeNote)}</div>` : ''}
    ${data.trio ? `
      <div class="trio section" aria-label="Money in three numbers">
        <div class="trio-head">
          <h2>Money in three numbers</h2>
          <span class="small muted">Never added together — each is a different kind of number.</span>
        </div>
        <div class="trio-grid">
          <div class="trio-item identified">
            <div class="trio-label">Identified</div>
            <div class="trio-value">${money(data.trio.identified.value, base)}</div>
            <div class="trio-hint">Rule-based estimate from your rows · ${num(data.trio.identified.count)} open findings</div>
          </div>
          <div class="trio-item approved">
            <div class="trio-label">Approved</div>
            <div class="trio-value">${money(data.trio.approved.value, base)}</div>
            <div class="trio-hint">A second person authorised chasing it · ${num(data.trio.approved.count)} actions</div>
          </div>
          <div class="trio-item received">
            <div class="trio-label">Received</div>
            <div class="trio-value">${money(data.trio.received.value, base)}</div>
            <div class="trio-hint">Money in, checked by a different person · ${num(data.trio.received.count)} receipts</div>
          </div>
        </div>
      </div>` : ''}

    <div class="kpis section" aria-label="Headline figures">
      ${data.kpis.map(k => `
        <div class="kpi ${k.tone || ''}">
          <div class="kpi-label">${esc(k.label)} <span class="tooltip-term" title="${esc(k.hint || 'Calculated by code from your rows')}">ⓘ</span></div>
          <div class="kpi-value">${esc(String(k.value))}</div>
          ${k.hint ? `<div class="kpi-hint">${esc(k.hint)}</div>` : ''}
        </div>`).join('')}
    </div>

    ${data.changed && data.changed.available ? `
      <div class="what-changed no-print">
        <h3>🔎 What changed &amp; why</h3>
        <div class="headline">${esc(data.changed.headline || '')}</div>
        <div class="why">${esc(data.changed.why || '')}</div>
        <div class="period">Comparing ${fmtDate(data.changed.period.dateFrom)} – ${fmtDate(data.changed.period.dateTo)} (previous ${data.changed.period.days} days) with the selected period. Computed by code from your rows.</div>
      </div>` : data.changed ? `
      <div class="what-changed"><h3>🔎 What changed &amp; why</h3><div class="why">${esc(data.changed.message)}</div></div>` : ''}

    ${data.trend && data.trend.length ? `
      <div class="chart-card section">
        <div class="card-title"><h2 style="margin:0">Trend by month</h2>
          <span class="small muted">in ${esc(base)} (converted at sample FX rates)</span></div>
        <div class="chart-legend">
          <span><i style="background:#0d7a5a"></i>Invoiced</span>
          <span><i style="background:#10b981"></i>Collected</span>
        </div>
        ${trendSvg(data.trend, base)}
      </div>` : ''}

    ${data.ageing && data.ageing.length ? `
      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Receivables ageing</h2>
          <span class="small muted">Open value by days past due, in ${esc(base)}</span></div>
        <div class="table-wrap"><table class="data" id="ageing-table">
          <thead><tr><th>Bucket</th><th class="num">Invoices</th><th class="num">Open value</th></tr></thead>
          <tbody>${data.ageing.map(b => `<tr>
            <td>${esc(b.bucket)}</td><td class="num">${num(b.count)}</td>
            <td class="num">${money(b.value, base)}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>` : ''}

    ${data.topRisks && data.topRisks.length ? `
      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Top risks by rule</h2>
          <span class="small muted">Open findings · identified value · decisions this month: <strong>${num(data.decisionsThisMonth || 0)}</strong></span></div>
        <div class="table-wrap"><table class="data" id="risk-table">
          <thead><tr><th>Rule</th><th class="num">Open findings</th><th class="num">Identified value</th></tr></thead>
          <tbody>${data.topRisks.map(r => `<tr><td>${esc(ruleLabel(r.rule))}</td>
            <td class="num">${num(r.count)}</td><td class="num">${money(r.value, base)}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>` : ''}

    ${data.stuck ? `
      <div class="card section" id="stuck-card">
        <div class="card-title"><h2 style="margin:0">Items stuck</h2>
          <span class="small muted">${esc(data.stuck.label)}</span></div>
        <div class="kpis">
          <div class="kpi ${data.stuck.slowActions.count ? 'warn' : 'good'}">
            <div class="kpi-label">In progress over ${data.stuck.slowActions.afterDays} days</div>
            <div class="kpi-value">${num(data.stuck.slowActions.count)}</div>
            <div class="kpi-hint">${money(data.stuck.slowActions.value, base)} expected</div></div>
          <div class="kpi ${data.stuck.overdueCases ? 'bad' : 'good'}">
            <div class="kpi-label">Cases past their due date</div>
            <div class="kpi-value">${num(data.stuck.overdueCases)}</div>
            <div class="kpi-hint">Stage is not Closed</div></div>
        </div>
      </div>` : ''}

    ${data.tasks ? `
      <div class="card section" id="task-card">
        <div class="card-title"><h2 style="margin:0">Your open tasks and deadlines</h2>
          <span class="small muted">${num(data.taskSummary ? data.taskSummary.open : data.tasks.length)} open
            ${data.taskSummary && data.taskSummary.overdue ? `· <strong class="bad">${num(data.taskSummary.overdue)} past due</strong>` : ''}</span></div>
        ${data.tasks.length ? `<div class="table-wrap"><table class="data" id="task-table">
          <thead><tr><th>Task</th><th>Case</th><th>Status</th><th>Due</th></tr></thead>
          <tbody>${data.tasks.map(t => `<tr class="${t.overdue ? 'is-overdue' : ''}">
            <td>${esc(t.title)}</td>
            <td>${t.caseId ? `<a href="#/cases/${t.caseId}">${esc(t.caseName || 'Case ' + t.caseId)}</a>` : '—'}</td>
            <td>${esc(titleCase(t.status))}</td>
            <td>${t.dueDate ? esc(fmtDate(t.dueDate)) + (t.overdue ? ' <span class="badge badge-bad">late</span>' : '') : 'No date'}</td>
          </tr>`).join('')}</tbody></table></div>`
          : `<p class="muted small">Nothing open in your unit right now.</p>`}
      </div>` : ''}

    ${data.breakdown && data.breakdown.length ? `
      <div class="card section">
        <div class="card-title"><h2 style="margin:0">${name === 'finance' ? 'By currency (native amounts)' : 'By business unit'}</h2></div>
        <div class="table-wrap"><table class="data">
          <thead><tr>${Object.keys(data.breakdown[0]).map((k, i) => `<th class="${i ? 'num' : ''}">${esc(titleCase(k))}</th>`).join('')}</tr></thead>
          <tbody>${data.breakdown.map(r => `<tr>${Object.values(r).map((val, i) =>
            `<td class="${i ? 'num' : ''}">${typeof val === 'number' && kIsMoney(Object.keys(r)[i], base) ? money(val, name === 'finance' && data.breakdown[0].currency ? r.currency : base) : esc(String(val))}</td>`).join('')}</tr>`).join('')}</tbody>
        </table></div>
      </div>` : ''}

    ${data.table && data.table.length ? `
      <div class="card">
        <div class="card-title"><h2 style="margin:0">${esc(data.tableTitle || 'Details')}</h2>
          <span class="small muted">Click a row to see the exact source rows (evidence)</span></div>
        <div class="table-wrap"><table class="data">
          <thead><tr>${tableHeaders(data.table[0], name)}</tr></thead>
          <tbody>${data.table.map(r => tableRow(r, name)).join('')}</tbody>
        </table></div>
        ${data.table.length >= 25 ? `<p class="small muted" style="margin-top:8px">Showing top ${data.table.length} rows. Use filters to narrow down.</p>` : ''}
      </div>` : data.name !== 'data-health' ? `
      <div class="card muted small">No rows match these filters.</div>` : ''}

    ${data.health ? healthTable(data.health) : ''}
    ${data.conversionNote ? `<p class="conv-note">${esc(data.conversionNote)}</p>` : ''}
    <p class="conv-note">Every figure on this screen is calculated by code from your imported rows. Estimates, if any ever appear, will be labelled separately from results.</p>`;

  wireFilters(name, opts, f);
  $$('tr[data-evidence]').forEach(tr => tr.onclick = () => showEvidence(name, tr.dataset.evidence, tr.dataset.kind));
  $$('.health-ds').forEach(a => a.onclick = (e) => { e.stopPropagation(); });
}

/** Plain words for a rule code (the engine's codes are internal). */
const RULE_NAMES = {
  OVERDUE_INVOICE: 'Unpaid invoice past due',
  UNAPPROVED_DISCOUNT: 'Invoice far below customer norm',
  BELOW_CONTRACT_PRICE: 'Invoice priced below the contract rate',
  TERMS_NOT_ENFORCED: 'Contract terms not enforced',
  NO_ACTIVE_CONTRACT: 'Invoiced without an active contract',
  CONTRACT_NOT_BILLED: 'Active contract behind billing schedule',
  OVERPAYMENT: 'Payments exceed the invoice',
  PAYMENT_WITHOUT_INVOICE: 'Payment not matched to an invoice',
};
function ruleLabel(code) { return RULE_NAMES[code] || titleCase(String(code || '').toLowerCase()); }

function titleCase(s) {
  return String(s).replace(/[_A-Z]/g, m => ' ' + m).replace(/^./, c => c.toUpperCase()).trim();
}
function kIsMoney(key, base) {
  return ['invoiced', 'collected', 'outstanding', 'value'].includes(key);
}

function filtersHtml(opts, f, name) {
  return `
  <div class="filters no-print" role="group" aria-label="Dashboard filters">
    <div class="field"><label for="f-from">From</label><input type="date" id="f-from" value="${esc(f.dateFrom || '')}"></div>
    <div class="field"><label for="f-to">To</label><input type="date" id="f-to" value="${esc(f.dateTo || '')}"></div>
    <div class="field"><label for="f-unit">Business unit</label>
      <select id="f-unit"><option value="">All units</option>
        ${opts.units.map(u => `<option ${f.unit === u ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></div>
    <div class="field"><label for="f-region">Region</label>
      <select id="f-region"><option value="">All regions</option>
        ${opts.regions.map(u => `<option ${f.region === u ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></div>
    <div class="field"><label for="f-currency">Currency</label>
      <select id="f-currency"><option value="">All currencies</option>
        ${opts.currencies.map(u => `<option ${f.currency === u ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></div>
    <button class="btn btn-primary btn-sm" id="f-apply">Apply</button>
    <button class="btn btn-sm" id="f-reset">Reset</button>
    ${opts.dateMin ? `<span class="small muted" style="margin-left:auto">Data: ${fmtDate(opts.dateMin)} – ${fmtDate(opts.dateMax)}</span>` : ''}
  </div>`;
}

function wireFilters(name, opts, f) {
  $('#f-apply').onclick = () => {
    state.dashFilters[name] = {
      dateFrom: $('#f-from').value, dateTo: $('#f-to').value,
      unit: $('#f-unit').value, region: $('#f-region').value, currency: $('#f-currency').value,
    };
    viewDashboard(name);
  };
  $('#f-reset').onclick = () => { state.dashFilters[name] = {}; viewDashboard(name); };
  // Enter key applies
  $$('.filters input').forEach(i => i.onkeydown = (e) => { if (e.key === 'Enter') $('#f-apply').click(); });
}

function tableHeaders(row, name) {
  const keys = Object.keys(row);
  const preferred = ['invoice_no', 'customer', 'amount', 'currency', 'issue_date', 'due_date', 'unit',
    'openAmount', 'openBase', 'isOverdue', 'payment_no', 'paid_date', 'contract_no', 'value',
    'start_date', 'end_date', 'name', 'kind', 'status', 'rowCount', 'flagged', 'excluded', 'missingRequired', 'duplicates', 'updatedAt'];
  const ordered = [...preferred.filter(k => keys.includes(k)), ...keys.filter(k => !preferred.includes(k))];
  return ordered.slice(0, 9).map(k => `<th class="${['amount', 'openAmount', 'openBase', 'value', 'rowCount', 'flagged', 'excluded', 'missingRequired', 'duplicates'].includes(k) ? 'num' : ''}">${esc(titleCase(k))}</th>`).join('');
}

function tableRow(r, name) {
  const keys = Object.keys(tableHeadersRowSource(r));
  const preferred = ['invoice_no', 'customer', 'amount', 'currency', 'issue_date', 'due_date', 'unit',
    'openAmount', 'openBase', 'isOverdue', 'payment_no', 'paid_date', 'contract_no', 'value',
    'start_date', 'end_date', 'name', 'kind', 'status', 'rowCount', 'flagged', 'excluded', 'missingRequired', 'duplicates', 'updatedAt'];
  const ordered = [...preferred.filter(k => keys.includes(k)), ...keys.filter(k => !preferred.includes(k))].slice(0, 9);
  const kind = r.invoice_no ? 'invoices' : r.payment_no ? 'payments' : r.contract_no ? 'contracts' : null;
  return `<tr ${kind && r.id ? `data-evidence="${r.id}" data-kind="${kind}" class="clickable"` : ''}>
    ${ordered.map(k => {
      let val = r[k];
      if (val === null || val === undefined || val === '') val = '<span class="empty-cell">—</span>';
      else if (k === 'isOverdue') val = r.isOverdue ? '<span class="badge badge-bad">overdue</span>' : '<span class="badge badge-good">ok</span>';
      else if (k === 'status') val = statusBadge(r.status);
      else if (k === 'updatedAt' || k === 'createdAt') val = fmtDateTime(r[k]);
      else if (typeof r[k] === 'number' && ['amount', 'openAmount', 'value'].includes(k)) val = money(r[k], r.currency || 'NGN');
      else if (typeof r[k] === 'number' && k === 'openBase') val = money(r[k], 'NGN');
      else if (typeof r[k] === 'number' && ['rowCount', 'flagged', 'excluded', 'missingRequired', 'duplicates'].includes(k)) val = num(r[k]);
      else if (k === 'kind') val = esc(titleCase(r[k]));
      else val = esc(String(val));
      const numCol = ['amount', 'openAmount', 'openBase', 'value', 'rowCount', 'flagged', 'excluded', 'missingRequired', 'duplicates'].includes(k);
      return `<td class="${numCol ? 'num' : ''}">${val}</td>`;
    }).join('')}
  </tr>`;
}
function tableHeadersRowSource(r) { return r; }

function trendSvg(trend, base) {
  const W = 720, H = 240, padL = 64, padR = 12, padT = 14, padB = 40;
  const max = Math.max(...trend.flatMap(t => [t.invoiced, t.collected]), 1);
  const nice = niceMax(max);
  const iw = W - padL - padR, ih = H - padT - padB;
  const bw = Math.min(30, (iw / trend.length) * 0.38);
  const x = (i) => padL + (iw / trend.length) * (i + 0.5);
  const y = (v) => padT + ih - (v / nice) * ih;
  const ticks = 4;
  let grid = '', labels = '';
  for (let t = 0; t <= ticks; t++) {
    const val = (nice / ticks) * t;
    const yy = y(val);
    grid += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="#e2e8f0" stroke-dasharray="${t ? '3 4' : ''}"/>`;
    labels += `<text x="${padL - 7}" y="${yy + 4}" text-anchor="end" font-size="11" fill="#64748b">${shortNum(val)}</text>`;
  }
  let bars = '', xlab = '';
  trend.forEach((t, i) => {
    const cx = x(i);
    const hInv = ih - (y(t.invoiced) - padT);
    const hCol = ih - (y(t.collected) - padT);
    bars += `<rect x="${cx - bw - 1}" y="${y(t.invoiced)}" width="${bw}" height="${Math.max(hInv, 0)}" fill="#0d7a5a" rx="2"><title>${t.month}: invoiced ${money(t.invoiced, base)}</title></rect>`;
    bars += `<rect x="${cx + 1}" y="${y(t.collected)}" width="${bw}" height="${Math.max(hCol, 0)}" fill="#10b981" rx="2"><title>${t.month}: collected ${money(t.collected, base)}</title></rect>`;
    if (trend.length <= 16 || i % Math.ceil(trend.length / 12) === 0) {
      xlab += `<text x="${cx}" y="${H - 14}" text-anchor="middle" font-size="11" fill="#64748b">${t.month.slice(2)}</text>`;
    }
  });
  return `<svg class="trend" viewBox="0 0 ${W} ${H}" role="img" aria-label="Monthly invoiced versus collected bar chart">
    ${grid}${labels}${bars}${xlab}
    <text x="${padL}" y="10" font-size="11" fill="#64748b">${esc(base)}</text>
  </svg>`;
}
function niceMax(v) {
  const mag = Math.pow(10, Math.floor(Math.log10(v)));
  return Math.ceil(v / mag * 2) / 2 * mag;
}
function shortNum(v) {
  if (v >= 1e9) return (v / 1e9).toFixed(1) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(Math.round(v));
}

function healthTable(h) {
  if (!h.datasets.length) return '';
  return `
    <div class="card">
      <div class="card-title"><h2 style="margin:0">Datasets behind these numbers</h2>
        <span class="small muted">Health score ${h.score}/100</span></div>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Dataset</th><th>Type</th><th>Status</th><th class="num">Rows</th><th class="num">Imported</th>
          <th class="num">Duplicates</th><th class="num">Missing</th><th class="num">Excluded</th><th>Updated</th></tr></thead>
        <tbody>${h.datasets.map(d => `
          <tr class="clickable" data-href="#/data/${d.id}" tabindex="0" role="link">
            <td><strong>${esc(d.name)}</strong> ${d.isSample ? '<span class="badge badge-sample">sample</span>' : ''}</td>
            <td>${esc(titleCase(d.kind))}</td>
            <td>${statusBadge(d.status)}</td>
            <td class="num">${num(d.rowCount)}</td>
            <td class="num">${num(d.importedRows)}</td>
            <td class="num">${d.duplicates ? `<span class="row-flag">${num(d.duplicates)}</span>` : '0'}</td>
            <td class="num">${d.missingRequired ? `<span class="row-flag">${num(d.missingRequired)}</span>` : '0'}</td>
            <td class="num">${num(d.excluded)}</td>
            <td class="small muted">${fmtDateTime(d.updatedAt)}</td>
          </tr>`).join('')}</tbody>
      </table></div>
    </div>`;
}

async function showEvidence(dashName, entityId, kind) {
  try {
    const ev = await api(`/api/dashboards/${dashName}/evidence/${entityId}`);
    const row = ev.row;
    const raw = ev.rawRow;
    openModal(`
      <h2 id="modal-title">Evidence - source of this figure</h2>
      <p class="small muted">${esc(ev.note)}</p>
      <div class="grid grid-2" style="margin-bottom:12px">
        <div class="card" style="box-shadow:none">
          <h3>Dashboard row</h3>
          <div class="table-wrap"><table class="data" style="font-size:13px">${Object.entries(row).filter(([k]) => !['company_id', 'dataset_id', 'raw_row_id', 'created_at'].includes(k))
            .map(([k, v]) => `<tr><td class="muted">${esc(titleCase(k))}</td><td>${v === null || v === '' ? '—' : esc(typeof v === 'number' && ['amount', 'value'].includes(k) ? money(v, row.currency) : String(v))}</td></tr>`).join('')}</table></div>
        </div>
        <div class="card" style="box-shadow:none">
          <h3>Uploaded row ${raw ? '#' + raw.rowNo : ''} ${raw && raw.excluded ? '<span class="badge badge-warn">excluded</span>' : ''}</h3>
          ${raw ? `<div class="table-wrap"><table class="data" style="font-size:13px">${Object.entries(raw.data).map(([k, v]) =>
            `<tr><td class="muted">${esc(k)}</td><td class="mono">${v === '' || v == null ? '—' : esc(String(v))}</td></tr>`).join('')}</table></div>
            ${raw.flags ? `<p class="small" style="color:var(--warn)">Flags: ${esc(raw.flags.issues.join(', '))}</p>` : ''}`
            : '<p class="small muted">Original row no longer stored (deleted dataset).</p>'}
        </div>
      </div>
      ${ev.dataset ? `<p class="small muted">From dataset <strong>${esc(ev.dataset.name)}</strong> <span class="mono">${esc(ev.dataset.filename)}</span>${ev.dataset.is_sample ? ' · <span class="badge badge-sample">sample</span>' : ''}</p>` : ''}
      <div class="modal-actions">
        <a class="btn" href="#/data/${ev.dataset ? ev.dataset.id : ''}" data-close-modal="1">Open dataset</a>
        <button class="btn btn-primary" data-close-modal="1">Close</button>
      </div>`, { wide: true });
  } catch (e) { toast(e.message, 'bad'); }
}

/* ============================================================
   FINDINGS (Phase 2) - leakage rules, values, explanations, evidence
   ============================================================ */
const SEV_BADGE = { critical: 'badge-bad', high: 'badge-bad', medium: 'badge-warn', low: 'badge-info' };
const STATUS_BADGE = {
  new: ['badge-warn', 'Open'], dismissed: ['badge-neutral', 'Dismissed'],
  resolved: ['badge-good', 'Resolved'],
};
state.findingFilters = { severity: '', status: '', rule: '', q: '', unit: '', page: 1 };
state.findingsTab = 'list';

function findingsShell(activeTab) {
  return `
    <div class="spread no-print">
      <div>
        <h1>Findings</h1>
        <p class="page-sub">Revenue leakage found by clear, code-executed rules - each with value, severity, plain-language cause and the source rows behind it.</p>
      </div>
      <div class="row" id="findings-actions"></div>
    </div>
    <div class="tabs no-print" role="tablist">
      <button class="tab ${activeTab === 'list' ? 'active' : ''}" data-ftab="list" role="tab" aria-selected="${activeTab === 'list'}">Findings</button>
      <button class="tab ${activeTab === 'rules' ? 'active' : ''}" data-ftab="rules" role="tab" aria-selected="${activeTab === 'rules'}">Rules &amp; thresholds</button>
    </div>
    <div id="findings-panel"></div>`;
}

function wireFindingTabs() {
  $$('[data-ftab]').forEach(t => t.onclick = () => {
    if (t.dataset.ftab === 'rules') location.hash = '#/findings/rules';
    else location.hash = '#/findings';
  });
}

function runDetectionButton(canRun, lastRun) {
  if (!canRun) return '';
  return `<button class="btn btn-primary btn-sm" id="run-detection">▶ Run detection</button>`;
}

async function wireRunDetection(rerender) {
  const btn = $('#run-detection');
  if (!btn) return;
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = 'Scanning…';
    try {
      const r = await api('/api/findings/run', { method: 'POST', body: {} });
      toast(r.message, r.new ? 'good' : '', 6500);
      rerender();
    } catch (e) {
      toast(e.message, 'bad', 6000);
      btn.disabled = false;
      btn.textContent = '▶ Run detection';
    }
  };
}

async function viewFindings() {
  setActiveNav('findings');
  state.findingsTab = 'list';
  const v = $('#view');
  v.innerHTML = findingsShell('list') +
    `<div class="skeleton" style="height:90px"></div><div class="skeleton" style="height:240px;margin-top:14px"></div>`;
  wireFindingTabs();
  try {
    await renderFindingsList();
  } catch (e) {
    if (e.message === 'Signed out.') return;
    $('#findings-panel').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

async function renderFindingsList() {
  const panel = $('#findings-panel');
  const f = state.findingFilters;
  const qs2 = new URLSearchParams();
  for (const [k, val] of Object.entries(f)) {
    if (k === 'page') continue;
    if (val) qs2.set(k, val);
  }
  if (f.page > 1) qs2.set('page', f.page);
  const [data, rulesData] = await Promise.all([
    api('/api/findings?' + qs2.toString()),
    api('/api/findings/rules'),
  ]);
  const s = data.summary;
  const screeningRules = rulesData.screening || [];
  const ruleNames = Object.fromEntries(
    [...rulesData.rules, ...screeningRules].map(r => [r.code, r.name]));

  $('#findings-actions').innerHTML =
    runDetectionButton(data.canRun, s.lastRun) +
    (s.lastRun
      ? `<span class="small muted">Last run: ${fmtDateTime(s.lastRun.finishedAt)} · ${s.lastRun.newCount} new then</span>`
      : `<span class="small muted">Detection has not run yet</span>`);

  panel.innerHTML = `
    ${s.dataChangedSinceRun ? `
      <div class="alert alert-warn">Data changed since the last detection run -
        <button class="btn btn-sm" id="rerun-inline" style="margin-left:6px">Run again</button></div>` : ''}
    ${!s.lastRun ? `
      <div class="alert alert-info">No detection has run yet. Run it to scan every enabled rule against your imported rows.</div>` : ''}

    <div class="section card">
      <div class="card-title">
        <h2 style="margin:0">Outcomes so far</h2>
        <span class="small muted">measured against the baseline of your first detection run</span>
      </div>
      <div class="outcomes row" style="gap:26px;flex-wrap:wrap">
        <div><div class="small muted">Leakage identified</div>
          <div style="font-size:19px;font-weight:700;color:var(--bad)">${money(s.identified, 'NGN')}</div>
          <div class="small muted">${s.identifiedCount} open finding(s)</div></div>
        <div><div class="small muted">Baseline</div>
          <div style="font-size:19px;font-weight:700">${s.baseline ? money(s.baseline.identified, 'NGN') : '—'}</div>
          <div class="small muted">${s.baseline ? 'captured ' + fmtDate(s.baseline.capturedAt) : 'set on first run'}</div></div>
        <div><div class="small muted">Change vs baseline</div>
          <div style="font-size:19px;font-weight:700">${s.baseline ? money(s.baseline.change, 'NGN') : '—'}</div>
          <div class="small muted">new leakage minus resolved</div></div>
        <div><div class="small muted">Approved for recovery</div>
          <div style="font-size:19px;font-weight:700">${money(s.approved, 'NGN')}</div>
          <div class="small muted">${s.approvedCount || 0} action(s) approved - authorisation, not cash</div></div>
        <div><div class="small muted">Money recovered</div>
          <div style="font-size:19px;font-weight:700">${money(s.recovered, 'NGN')}</div>
          <div class="small muted">${s.recoveredCount || 0} completed action(s) - actual cash</div></div>
        <div><div class="small muted">Awaiting approval</div>
          <div style="font-size:19px;font-weight:700">${s.awaitingApproval || 0}</div>
          <div class="small muted">proposals waiting on an approver</div></div>
        <div><div class="small muted">Manual work reduced</div>
          <div style="font-size:19px;font-weight:700">—</div>
          <div class="small muted">measured once Ask/search data exists</div></div>
      </div>
      <p class="conv-note" style="margin-bottom:0">${esc(s.trackingNote)}</p>
    </div>

    <div class="kpis section" aria-label="Leakage outcomes">
      <div class="kpi ${s.identified > 0 ? 'bad' : 'good'}">
        <div class="kpi-label">Leakage identified <span class="tooltip-term" title="Sum of open finding values computed by the rules. Not recovered, not approved.">ⓘ</span></div>
        <div class="kpi-value">${money(s.identified, 'NGN')}</div>
        <div class="kpi-hint">${s.identifiedCount} open finding(s) · identified, not recovered</div>
      </div>
      <div class="kpi ${s.criticalHigh ? 'warn' : 'good'}">
        <div class="kpi-label">Critical + high</div>
        <div class="kpi-value">${num(s.criticalHigh)}</div>
        <div class="kpi-hint">of ${num(s.byStatus.new)} open</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">New this week</div>
        <div class="kpi-value">${num(s.newThisWeek)}</div>
        <div class="kpi-hint">first seen in last 7 days</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Baseline</div>
        <div class="kpi-value" style="font-size:16px">${s.baseline ? money(s.baseline.identified, 'NGN') : 'not captured'}</div>
        <div class="kpi-hint">${s.baseline ? 'captured ' + fmtDate(s.baseline.capturedAt) + ' · change ' + money(s.baseline.change, 'NGN') : 'set on first run'}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Rules active</div>
        <div class="kpi-value">${s.rulesActive} / ${s.rulesTotal}</div>
        <div class="kpi-hint"><a href="#/findings/rules">view catalogue</a></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Dismissed</div>
        <div class="kpi-value">${num(s.byStatus.dismissed)}</div>
        <div class="kpi-hint">reviewed false positives</div>
      </div>
    </div>

    <div class="filters no-print" role="group" aria-label="Finding filters">
      <div class="field"><label for="ff-sev">Severity</label>
        <select id="ff-sev"><option value="">All</option>
          ${['critical', 'high', 'medium', 'low'].map(x => `<option ${f.severity === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
      <div class="field"><label for="ff-status">Status</label>
        <select id="ff-status">
          <option value="" ${!f.status ? 'selected' : ''}>Active (open + dismissed)</option>
          <option value="new" ${f.status === 'new' ? 'selected' : ''}>Open only</option>
          <option value="dismissed" ${f.status === 'dismissed' ? 'selected' : ''}>Dismissed</option>
          <option value="resolved" ${f.status === 'resolved' ? 'selected' : ''}>Resolved</option>
          <option value="all" ${f.status === 'all' ? 'selected' : ''}>All</option>
        </select></div>
      <div class="field"><label for="ff-rule">Rule</label>
        <select id="ff-rule"><option value="">All rules</option>
          ${[...rulesData.rules, ...(rulesData.screening || [])].map(r => `<option value="${r.code}" ${f.rule === r.code ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>
      ${state.user.role !== 'department' ? `
      <div class="field"><label for="ff-unit">Business unit</label>
        <select id="ff-unit"><option value="">All units</option>
          ${(await safeOptions()).units.map(u => `<option ${f.unit === u ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></div>` : ''}
      <div class="field grow" style="min-width:180px"><label for="ff-q">Search</label>
        <input type="search" id="ff-q" value="${esc(f.q)}" placeholder="invoice number, customer, text…"></div>
      <button class="btn btn-primary btn-sm" id="ff-apply">Apply</button>
      <button class="btn btn-sm" id="ff-reset">Reset</button>
    </div>

    ${data.items.length ? `
    <div class="table-wrap"><table class="data">
      <thead><tr><th>Severity</th><th>Finding</th><th>Rule</th><th class="num">Value</th><th>Unit</th><th>First seen</th><th>Status</th></tr></thead>
      <tbody>${data.items.map(item => `
        <tr class="clickable" data-fid="${item.id}">
          <td><span class="badge ${SEV_BADGE[item.severity]}">${item.severity}</span></td>
          <td><strong>${esc(item.title)}</strong><br><span class="small muted">${esc(item.subjectLabel || '')}</span></td>
          <td class="small">${esc(ruleNames[item.ruleCode] || item.ruleCode)}</td>
          <td class="num">${item.value > 0 ? money(item.value, item.currency) : '<span class="muted">—</span>'}
            ${item.valueBase !== null && item.currency !== 'NGN' ? `<br><span class="small muted">≈ ${money(item.valueBase, 'NGN')}</span>` : ''}</td>
          <td class="small">${esc(item.unit || '—')}</td>
          <td class="small muted">${fmtDate(item.firstDetectedAt)}</td>
          <td><span class="badge ${STATUS_BADGE[item.status][0]}">${STATUS_BADGE[item.status][1]}</span></td>
        </tr>`).join('')}</tbody>
    </table></div>
    <div class="pagination">
      <button class="btn btn-sm" id="fp-prev" ${data.page <= 1 ? 'disabled' : ''}>← Previous</button>
      <span>Page ${data.page} of ${Math.max(1, Math.ceil(data.total / data.pageSize))} · ${num(data.total)} findings</span>
      <button class="btn btn-sm" id="fp-next" ${data.page * data.pageSize >= data.total ? 'disabled' : ''}>Next →</button>
    </div>` : `
    <div class="card" style="text-align:center;padding:38px 18px">
      <div style="font-size:34px">🎯</div>
      <h2>${s.lastRun ? 'No findings match these filters' : 'No detection run yet'}</h2>
      <p class="muted small">${s.lastRun
        ? 'Clear filters, or the data genuinely has no matches for the enabled rules.'
        : 'Run detection to scan your data with the leakage rules.'}</p>
    </div>`}

    <p class="conv-note">${esc(s.trackingNote)} ${s.missingRateCount ? `${s.missingRateCount} finding(s) are in a currency without a sample FX rate and are excluded from the NGN total.` : ''}</p>`;

  // wire controls
  $('#ff-apply').onclick = () => {
    state.findingFilters = {
      severity: $('#ff-sev').value, status: $('#ff-status').value,
      rule: $('#ff-rule').value, unit: $('#ff-unit') ? $('#ff-unit').value : '',
      q: $('#ff-q').value.trim(), page: 1,
    };
    renderFindingsList().catch(e => toast(e.message, 'bad'));
  };
  $('#ff-reset').onclick = () => {
    state.findingFilters = { severity: '', status: '', rule: '', q: '', unit: '', page: 1 };
    renderFindingsList().catch(e => toast(e.message, 'bad'));
  };
  $('#ff-q').onkeydown = (e) => { if (e.key === 'Enter') $('#ff-apply').click(); };
  const prev = $('#fp-prev'); if (prev) prev.onclick = () => { f.page--; renderFindingsList().catch(() => {}); };
  const next = $('#fp-next'); if (next) next.onclick = () => { f.page++; renderFindingsList().catch(() => {}); };
  $$('tr[data-fid]').forEach(tr => tr.onclick = () => { location.hash = '#/findings/' + tr.dataset.fid; });
  await wireRunDetection(() => renderFindingsList().catch(e => toast(e.message, 'bad')));
  const rr = $('#rerun-inline');
  if (rr) rr.onclick = () => $('#run-detection') && $('#run-detection').click();
}

async function safeOptions() {
  try { return await api('/api/dashboards/options'); } catch (e) { return { units: [], regions: [], currencies: [] }; }
}

/* ---- rules catalogue ---- */
async function viewFindingsRules() {
  setActiveNav('findings');
  state.findingsTab = 'rules';
  const v = $('#view');
  v.innerHTML = findingsShell('rules') +
    `<div class="skeleton" style="height:160px"></div><div class="skeleton" style="height:220px;margin-top:14px"></div>`;
  wireFindingTabs();
  try {
    const data = await api('/api/findings/rules');
    $('#findings-panel').innerHTML = `
      <div class="alert alert-info">${esc(data.note)}</div>
      <div class="grid grid-2">
        ${data.rules.map(r => `
          <div class="card">
            <div class="card-title">
              <h3 style="margin:0">${esc(r.name)}</h3>
              <span class="row">
                <span class="badge ${r.enabled ? 'badge-good' : 'badge-neutral'}">${r.enabled ? 'enabled' : 'disabled'}</span>
                <span class="chip">${esc(r.problem)}</span>
              </span>
            </div>
            <p class="small" style="color:var(--ink-2)">${esc(r.description)}</p>
            <div class="table-wrap"><table class="data kv" style="font-size:13px;background:transparent">
              <tr><td class="muted" style="width:90px;border:0">Checks</td><td style="border:0">${esc(r.checks)}</td></tr>
              <tr><td class="muted" style="border:0">Value</td><td style="border:0">${esc(r.valueMethod)}</td></tr>
              <tr><td class="muted" style="border:0">Severity</td><td style="border:0">${esc(r.severityBasis)}</td></tr>
            </table></div>
            <p class="small muted" style="margin-top:8px">Open findings: <strong>${num(r.openFindings)}</strong> · code: <span class="code-inline">${esc(r.code)}</span></p>
            ${data.canEdit && r.thresholdDefs.length ? `
              <details style="margin-top:6px">
                <summary class="small" style="cursor:pointer;font-weight:600">Thresholds (admin)</summary>
                <div class="row" style="margin-top:10px">
                  ${r.thresholdDefs.map(d => `
                    <div class="field" style="margin:0;min-width:200px">
                      <label for="th-${r.code}-${d.key}">${esc(d.label)}</label>
                      <input type="number" id="th-${r.code}-${d.key}" data-rule="${r.code}" data-key="${d.key}"
                        min="${d.min}" max="${d.max}" value="${r.thresholdValues[d.key] ?? ''}">
                    </div>`).join('')}
                </div>
                <div class="row" style="margin-top:10px">
                  <label class="issue-check" style="margin:0">
                    <input type="checkbox" id="en-${r.code}" ${r.enabled ? 'checked' : ''}> Rule enabled
                  </label>
                  <button class="btn btn-primary btn-sm" data-save-rule="${r.code}">Save rule</button>
                </div>
              </details>` : ''}
            ${data.canEdit && !r.thresholdDefs.length ? `
              <div class="row" style="margin-top:6px">
                <label class="issue-check" style="margin:0">
                  <input type="checkbox" id="en-${r.code}" ${r.enabled ? 'checked' : ''}> Rule enabled
                </label>
                <button class="btn btn-sm" data-save-rule="${r.code}">Save</button>
              </div>` : ''}
          </div>`).join('')}
      </div>

      <div class="section card" style="margin-top:14px">
        <div class="card-title"><h2 style="margin:0">Company screening rules</h2>
          <span class="row"><span class="badge badge-neutral">code, not AI</span>
          <span class="small muted">executed by Company screening on uploaded filing figures</span></span></div>
        <p class="small" style="color:var(--ink-2)">These rules run outside the detection scan (they watch uploaded financial metrics, not ledger rows) and raise their findings in the same Findings list. Values are identified amounts — never counted as recovered.</p>
        <div class="grid grid-2">
          ${(data.screening || []).map(r => `
            <div style="padding:10px 0;border-bottom:1px solid var(--line)">
              <div class="row" style="gap:8px;flex-wrap:wrap">
                <strong>${esc(r.name)}</strong>
                <span class="code-inline">${esc(r.code)}</span>
                <span class="chip">${esc(r.problem)}</span>
              </div>
              <p class="small" style="color:var(--ink-2);margin:6px 0">${esc(r.description)}</p>
              <div class="small muted">Checks: ${esc(r.checks)}</div>
              <div class="small muted">Value: ${esc(r.valueMethod)}</div>
              <div class="small muted">Severity: ${esc(r.severityBasis)}</div>
              <p class="small muted" style="margin-top:6px">Open findings: <strong>${num(r.openFindings)}</strong></p>
            </div>`).join('')}
        </div>
      </div>
      <p class="conv-note">Rules are executable code with fixed logic - no model writes or interprets them. Changing a threshold is audited; run detection afterwards to apply.</p>`;

    $$('[data-save-rule]').forEach(btn => btn.onclick = async () => {
      const code = btn.dataset.saveRule;
      const thresholds = {};
      $$(`input[data-rule="${code}"]`).forEach(inp => { thresholds[inp.dataset.key] = Number(inp.value); });
      const en = $('#en-' + code);
      try {
        const r = await api('/api/findings/rules/' + code, {
          method: 'PUT', body: { enabled: en ? en.checked : true, thresholds },
        });
        toast(r.message, 'good');
        viewFindingsRules();
      } catch (e) { toast(e.message, 'bad', 6000); }
    });
  } catch (e) {
    if (e.message === 'Signed out.') return;
    $('#findings-panel').innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
  }
}

/* ---- finding detail: explanation + evidence + dismiss ---- */
async function viewFindingDetail(id) {
  setActiveNav('findings');
  const v = $('#view');
  v.innerHTML = `<a class="small" href="#/findings">← Findings</a>
    <div class="skeleton" style="height:32px;width:50%;margin-top:8px"></div>
    <div class="skeleton" style="height:260px;margin-top:14px"></div>`;
  try {
    const data = await api('/api/findings/' + id);
    const f = data.finding;
    const rule = data.rule;
    v.innerHTML = `
      <a class="small" href="#/findings">← Findings</a>
      <div class="spread" style="margin-top:6px">
        <div>
          <h1 style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <span class="badge ${SEV_BADGE[f.severity]}">${f.severity}</span>
            <span class="badge ${STATUS_BADGE[f.status][0]}">${STATUS_BADGE[f.status][1]}</span>
            <span>${esc(f.title)}</span>
          </h1>
          <p class="page-sub">Rule <span class="code-inline">${esc(f.ruleCode)}</span> · first seen ${fmtDateTime(f.firstDetectedAt)} · last confirmed ${fmtDateTime(f.lastDetectedAt)}${f.unit ? ' · ' + esc(f.unit) : ''}</p>
        </div>
        <div class="row no-print" id="finding-actions"></div>
      </div>

      <div class="grid grid-3 section">
        <div class="kpi ${f.value > 0 ? 'bad' : ''}">
          <div class="kpi-label">Identified value</div>
          <div class="kpi-value">${f.value > 0 ? money(f.value, f.currency) : '—'}</div>
          <div class="kpi-hint">${f.value > 0 ? 'in ' + esc(f.currency) + (f.valueBase !== null && f.currency !== 'NGN' ? ' · ≈ ' + money(f.valueBase, data.baseCurrency) + ' base' : '') : 'no direct money value (compliance finding)'}
            · <strong>not approved, not recovered</strong></div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Subject</div>
          <div class="kpi-value" style="font-size:17px">${esc(f.subjectLabel || '—')}</div>
          <div class="kpi-hint">${esc(f.subjectType || '')}${f.region ? ' · ' + esc(f.region) : ''}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Evidence rows</div>
          <div class="kpi-value">${data.evidence.length}</div>
          <div class="kpi-hint">exact source rows used</div>
        </div>
      </div>

      ${data.action ? `
      <div class="alert alert-info section" role="status" style="margin-bottom:0">
        <strong>Live action for this finding:</strong>
        <a href="#/actions/${data.action.id}">${esc(data.action.title)}</a>
        — ${actionBadge(data.action.status)}
        <span class="small muted"> (expected value stays separate from identified; recovered is only recorded on completion)</span>
      </div>` : ''}

      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Why this was found</h2>
          <span class="badge badge-info">plain language · code-generated</span></div>
        <p style="font-size:15px;line-height:1.65;color:var(--ink-2);margin:0">${esc(f.explanation)}</p>
        ${f.status === 'dismissed' ? `
          <div class="alert alert-warn" style="margin-top:14px;margin-bottom:0">
            Dismissed ${fmtDateTime(f.dismissedAt)}${f.dismissedBy ? ' by ' + esc(f.dismissedBy) : ''}:
            “${esc(f.dismissReason || 'no reason recorded')}”</div>` : ''}
        ${f.status === 'resolved' ? `
          <div class="alert alert-good" style="margin-top:14px;margin-bottom:0">
            Resolved ${fmtDateTime(f.resolvedAt)} - the rows that triggered this rule no longer match.</div>` : ''}
      </div>

      ${rule ? `
      <div class="card section">
        <div class="card-title"><h2 style="margin:0">How the rule works</h2>
          <span class="badge badge-neutral">code, not AI</span></div>
        <p class="small" style="color:var(--ink-2)"><strong>${esc(rule.name)}</strong> — ${esc(rule.description)}</p>
        <div class="table-wrap"><table class="data kv" style="font-size:13.5px">
          <tr><td class="muted" style="width:130px">Checks</td><td>${esc(rule.checks)}</td></tr>
          <tr><td class="muted">Value method</td><td>${esc(rule.valueMethod)}</td></tr>
          <tr><td class="muted">Severity basis</td><td>${esc(rule.severityBasis)}</td></tr>
          <tr><td class="muted">Thresholds now</td><td class="mono">${esc(JSON.stringify(rule.config))}</td></tr>
        </table></div>
        <p class="small muted" style="margin-top:8px"><a href="#/findings/rules">Tune rules & thresholds →</a></p>
      </div>` : ''}

      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Evidence — source rows</h2>
          <span class="small muted">values masked according to your role</span></div>
        ${data.evidence.length ? data.evidence.map(ev => `
          <div style="margin-bottom:14px">
            <div class="row" style="margin-bottom:6px">
              <span class="badge badge-info">${esc(ev.kind)}</span>
              <strong class="small">${esc(ev.label)}</strong>
              ${ev.dataset ? `<a class="small" href="#/data/${ev.dataset.id}">in dataset ${esc(ev.dataset.name)}${ev.dataset.is_sample ? ' (sample)' : ''} →</a>` : ''}
            </div>
            <div class="table-wrap"><table class="data kv">
              <tbody>${Object.entries(ev.row).filter(([k]) => !['company_id', 'dataset_id', 'raw_row_id', 'created_at', 'id'].includes(k))
                .map(([k, val]) => `<tr><td class="muted" style="width:170px">${esc(titleCase(k))}</td>
                  <td class="mono">${val === null || val === '' ? '—' : esc(String(val))}</td></tr>`).join('')}</tbody>
            </table></div>
          </div>`).join('') : '<p class="muted small">Source rows are no longer stored (the dataset may have been deleted).</p>'}
      </div>

      <div class="card small muted">
        ${esc(data.phaseNote)}
      </div>`;

    const actions = $('#finding-actions');
    let parts = [];
    if (data.canProposeAction) {
      parts.push('<button class="btn btn-primary" id="propose-action-btn">＋ Propose action…</button>');
    }
    if (data.canDismiss && f.status !== 'resolved') {
      if (f.status === 'dismissed') {
        parts.push('<button class="btn" id="undismiss-btn">↩ Restore to open</button>');
      } else {
        parts.push('<button class="btn" id="dismiss-btn">Dismiss (false positive)…</button>');
      }
    }
    actions.innerHTML = parts.join(' ');
    const pa = $('#propose-action-btn');
    if (pa) pa.onclick = () => {
      // pre-select this finding in the create modal
      openModal(`
        <h2 id="modal-title">Propose an action for this finding</h2>
        <p class="small">Starts as <strong>Awaiting approval</strong> - an admin or executive (never you, if you proposed it) must approve before work starts.</p>
        <div class="field">
          <label for="pa-title">What should happen? (required)</label>
          <input id="pa-title" type="text" maxlength="200" value="${esc(f.title)}">
        </div>
        <div class="field">
          <label for="pa-desc">Detail (optional)</label>
          <textarea id="pa-desc" rows="2" placeholder="Steps, owner, expected outcome…"></textarea>
        </div>
        <div class="small muted">Expected value of the linked action: ${f.value > 0 ? money(f.value, f.currency) + ' (from this finding)' : 'none - compliance finding'}.</div>
        <div id="pa-msg"></div>
        <div class="modal-actions">
          <button class="btn" data-close-modal="1">Cancel</button>
          <button class="btn btn-primary" id="pa-ok">Propose (needs approval)</button>
        </div>`);
      $('#pa-ok').onclick = async () => {
        const title = $('#pa-title').value.trim();
        if (title.length < 3) { $('#pa-msg').innerHTML = '<div class="field-error">Please give a short title.</div>'; return; }
        try {
          const r = await api('/api/actions', { method: 'POST',
            body: { title, description: $('#pa-desc').value, finding_id: id } });
          closeModal(); toast(r.message, 'good', 5200);
          location.hash = '#/actions/' + r.action.id;
        } catch (e) { $('#pa-msg').innerHTML = `<div class="field-error">${esc(e.message)}</div>`; }
      };
    };
    const dis = $('#dismiss-btn');
    if (dis) dis.onclick = () => dismissModal(id, () => viewFindingDetail(id));
    const und = $('#undismiss-btn');
    if (und) und.onclick = async () => {
      try {
        const r = await api(`/api/findings/${id}/undismiss`, { method: 'POST', body: {} });
        toast(r.message, 'good'); viewFindingDetail(id);
      } catch (e) { toast(e.message, 'bad'); }
    };
  } catch (e) {
    if (e.message === 'Signed out.') return;
    v.innerHTML = `<a class="small" href="#/findings">← Findings</a>
      <div class="alert alert-error" role="alert" style="margin-top:10px">${esc(e.message)}</div>`;
  }
}

function dismissModal(id, done) {
  const m = openModal(`
    <h2 id="modal-title">Dismiss this finding?</h2>
    <p class="small">Dismissed findings stop counting toward identified leakage. The decision and your reason are written to the audit log - and you can restore it later.</p>
    <div class="field">
      <label for="dm-reason">Reason (required)</label>
      <textarea id="dm-reason" placeholder="e.g. Discount was approved by the commercial team - ref PO-2214"></textarea>
    </div>
    <div id="dm-msg"></div>
    <div class="modal-actions">
      <button class="btn" data-close-modal="1">Cancel</button>
      <button class="btn btn-primary" id="dm-ok">Dismiss finding</button>
    </div>`);
  $('#dm-ok', m).onclick = async () => {
    const reason = $('#dm-reason', m).value.trim();
    if (reason.length < 3) { $('#dm-msg', m).innerHTML = `<div class="field-error">Please give a short reason.</div>`; return; }
    try {
      const r = await api(`/api/findings/${id}/dismiss`, { method: 'POST', body: { reason } });
      closeModal(); toast(r.message, 'good'); done();
    } catch (e) { $('#dm-msg', m).innerHTML = `<div class="field-error">${esc(e.message)}</div>`; }
  };
}

/* ============================================================
   ACTIONS & APPROVALS (Phase 3)
   Nothing is ever executed without approval; the proposer can
   never approve their own action (two-person rule).
   ============================================================ */
const ACTION_BADGE = {
  proposed: ['badge-warn', 'Awaiting approval'],
  approved: ['badge-info', 'Approved'],
  in_progress: ['badge-info', 'In progress'],
  completed: ['badge-good', 'Completed'],
  rejected: ['badge-bad', 'Rejected'],
  cancelled: ['badge-neutral', 'Cancelled'],
};
function actionBadge(s) {
  const [cls, label] = ACTION_BADGE[s] || ['badge-neutral', s];
  return `<span class="badge ${cls}">${label}</span>`;
}
const ACTION_STATUS_LABEL = {
  proposed: 'Awaiting approval', approved: 'Approved', in_progress: 'In progress',
  completed: 'Completed', rejected: 'Rejected', cancelled: 'Cancelled',
};

async function viewActions() {
  setActiveNav('actions');
  state.actionFilters = state.actionFilters || { status: 'live', q: '' };
  const v = $('#view');
  v.innerHTML = `
    <div class="spread no-print">
      <div>
        <h1>Actions &amp; approvals</h1>
        <p class="page-sub">Propose an action, get it approved by someone else, then track it to completion.
          Nothing is ever executed without approval - and every decision is written to the Decision Ledger.</p>
      </div>
      <div class="row" id="actions-buttons"></div>
    </div>
    <div class="row no-print" style="gap:10px;align-items:center;margin-bottom:12px" id="actions-filters"></div>
    <div id="actions-panel">
      <div class="skeleton" style="height:90px"></div>
      <div class="skeleton" style="height:240px;margin-top:14px"></div>
    </div>`;
  try {
    await renderActionsList();
  } catch (e) {
    if (e.message === 'Signed out.') return;
    $('#actions-panel').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

async function renderActionsList() {
  const seq = ++viewSeq;
  const f = state.actionFilters;
  const qs2 = new URLSearchParams();
  if (f.status) qs2.set('status', f.status);
  if (f.q) qs2.set('q', f.q);
  const data = await api('/api/actions?' + qs2.toString());
  if (seq !== viewSeq) return;
  const s = data.summary;

  $('#actions-buttons').innerHTML =
    (data.canExport ? `
      <button class="btn btn-sm" id="exp-act-csv" title="Role-checked and audited on the server">Export CSV</button>
      <button class="btn btn-sm" id="exp-act-xlsx">Export Excel</button>` : '') +
    (data.canPropose ? `<button class="btn btn-primary" id="new-action-btn">＋ Propose action…</button>` : '');
  if (data.canExport) {
    $('#exp-act-csv').onclick = () => window.open('/api/actions/export?format=csv', '_blank');
    $('#exp-act-xlsx').onclick = () => window.open('/api/actions/export?format=xlsx', '_blank');
  }
  if (data.canPropose) $('#new-action-btn').onclick = () => createActionModal(data, () => viewActions());

  $('#actions-filters').innerHTML = `
    <label class="small muted" for="af-status">Show</label>
    <select id="af-status" style="max-width:210px">
      <option value="live" ${f.status === 'live' ? 'selected' : ''}>Live actions</option>
      <option value="all" ${f.status === 'all' ? 'selected' : ''}>All (incl. rejected/cancelled)</option>
      <option value="proposed" ${f.status === 'proposed' ? 'selected' : ''}>Awaiting approval</option>
      <option value="approved" ${f.status === 'approved' ? 'selected' : ''}>Approved</option>
      <option value="in_progress" ${f.status === 'in_progress' ? 'selected' : ''}>In progress</option>
      <option value="completed" ${f.status === 'completed' ? 'selected' : ''}>Completed</option>
      <option value="rejected" ${f.status === 'rejected' ? 'selected' : ''}>Rejected</option>
      <option value="cancelled" ${f.status === 'cancelled' ? 'selected' : ''}>Cancelled</option>
    </select>
    <input id="af-q" type="search" placeholder="Search actions…" value="${esc(f.q)}" style="max-width:240px" aria-label="Search actions">`;
  $('#af-status').onchange = (e) => { state.actionFilters.status = e.target.value; state.actionFilters.page = 1; renderActionsList(); };
  let qt = null;
  $('#af-q').oninput = (e) => {
    clearTimeout(qt);
    qt = setTimeout(() => { state.actionFilters.q = e.target.value.trim(); renderActionsList(); }, 350);
  };

  const approval = s.approvalAvgHours !== null
    ? `${s.approvalAvgHours} h avg · n=${s.approvalAvgN}` : 'no data yet';
  $('#actions-panel').innerHTML = `
    <div class="kpis section" aria-label="Workflow headline figures">
      <div class="kpi ${s.awaiting ? 'warn' : 'good'}">
        <div class="kpi-label">Awaiting approval <span class="tooltip-term" title="Proposals no one has approved yet. Nothing executes until an approver (never the proposer) signs off.">ⓘ</span></div>
        <div class="kpi-value">${num(s.awaiting)}</div>
        <div class="kpi-hint">proposals pending</div>
      </div>
      <div class="kpi"><div class="kpi-label">In progress</div>
        <div class="kpi-value">${num(s.inProgress)}</div><div class="kpi-hint">approved, work started</div></div>
      <div class="kpi"><div class="kpi-label">Completed</div>
        <div class="kpi-value">${num(s.completed)}</div><div class="kpi-hint">${num(s.recoveredCount)} with cash recovered</div></div>
      <div class="kpi"><div class="kpi-label">Approved value</div>
        <div class="kpi-value">${money(s.approvedValue, state.user.baseCurrency || 'NGN')}</div>
        <div class="kpi-hint">expected value of live approved actions</div></div>
      <div class="kpi ${s.recoveredValue > 0 ? 'good' : ''}">
        <div class="kpi-label">Recovered <span class="tooltip-term" title="Cash actually recorded on completed actions - kept separate from identified and approved.">ⓘ</span></div>
        <div class="kpi-value">${money(s.recoveredValue, state.user.baseCurrency || 'NGN')}</div>
        <div class="kpi-hint">actual, from ${num(s.recoveredCount)} completion(s)</div></div>
      <div class="kpi"><div class="kpi-label">Avg time to approve</div>
        <div class="kpi-value" style="font-size:19px">${approval}</div>
        <div class="kpi-hint">proposal → approval</div></div>
    </div>

    ${data.items.length ? `
    <div class="table-wrap section card">
      <table class="data">
        <thead><tr>
          <th>Status</th><th>Action</th><th>Expected</th><th>Recovered</th>
          <th>Proposed by</th><th>Updated</th><th></th>
        </tr></thead>
        <tbody>
        ${data.items.map(a => `
          <tr>
            <td>${actionBadge(a.status)}</td>
            <td><a href="#/actions/${a.id}"><strong>${esc(a.title)}</strong></a>
              ${a.finding_title ? `<div class="small muted">from finding: ${esc(a.finding_title)}</div>` : ''}
              ${a.unit ? `<div class="small muted">${esc(a.unit)}</div>` : ''}</td>
            <td class="mono">${a.expected_value > 0 ? money(a.expected_value, a.currency) : '—'}</td>
            <td class="mono">${a.status === 'completed' && a.recovered_amount != null ? money(a.recovered_amount, a.recovered_currency || a.currency) : '—'}</td>
            <td class="small">${esc(a.proposed_by_name || '—')}</td>
            <td class="small muted">${fmtDate(a.updated_at)}</td>
            <td class="small"><a href="#/actions/${a.id}">Open →</a></td>
          </tr>`).join('')}
        </tbody>
      </table>
    </div>` : `
    <div class="card section" style="text-align:center;padding:38px 20px">
      <div style="font-size:30px" aria-hidden="true">🗂</div>
      <h2 style="margin:8px 0 4px">No actions match this view</h2>
      <p class="small muted" style="max-width:460px;margin:0 auto 14px">
        ${f.q || f.status !== 'live'
          ? 'Try a different status filter or clear the search.'
          : 'Propose your first action from a finding - it will need approval from a different person before any work starts.'}</p>
      ${data.canPropose ? `<button class="btn btn-primary" id="empty-new-action">＋ Propose action…</button>` : ''}
    </div>`}

    <p class="small muted" style="margin-top:10px">${esc(data.phaseNote)}</p>`;
  const en = $('#empty-new-action');
  if (en) en.onclick = () => createActionModal(data, () => viewActions());
}

function createActionModal(listData, done) {
  const cands = listData.candidates || [];
  const m = openModal(`
    <h2 id="modal-title">Propose an action</h2>
    <p class="small">The action starts as <strong>Awaiting approval</strong>. An admin or executive - never you, if you proposed it - must approve before any work starts.</p>
    <div class="field">
      <label for="ca-title">What should happen? (required)</label>
      <input id="ca-title" type="text" maxlength="200" placeholder="e.g. Recover overdue balance - Terna Mills Plc" required>
    </div>
    <div class="field">
      <label for="ca-desc">Detail (optional)</label>
      <textarea id="ca-desc" rows="2" placeholder="Steps, owner, expected outcome…"></textarea>
    </div>
    <div class="field">
      <label for="ca-finding">Link to a finding (optional)</label>
      <select id="ca-finding">
        <option value="">— Standalone action (no finding) —</option>
        ${cands.map(c => `<option value="${c.id}">${esc(c.rule_code)} · ${esc(c.subject_label || c.title)}${c.value > 0 ? ' — ' + money(c.value, c.currency) : ' (compliance)'}</option>`).join('')}
      </select>
      <div class="small muted">${cands.length ? `${cands.length} open finding(s) without a live action (top by value).` : 'No open findings without a live action - a standalone action still works.'}</div>
    </div>
    <div id="ca-msg"></div>
    <div class="modal-actions">
      <button class="btn" data-close-modal="1">Cancel</button>
      <button class="btn btn-primary" id="ca-ok">Propose (needs approval)</button>
    </div>`);
  $('#ca-ok', m).onclick = async () => {
    const title = $('#ca-title', m).value.trim();
    const findingId = $('#ca-finding', m).value;
    if (title.length < 3) { $('#ca-msg', m).innerHTML = '<div class="field-error">Please give a short title.</div>'; return; }
    try {
      const r = await api('/api/actions', { method: 'POST', body: {
        title, description: $('#ca-desc', m).value, finding_id: findingId ? Number(findingId) : null,
      } });
      closeModal(); toast(r.message, 'good', 5200);
      location.hash = '#/actions/' + r.action.id; // detail view takes over via the router
    } catch (e) { $('#ca-msg', m).innerHTML = `<div class="field-error">${esc(e.message)}</div>`; }
  };
}

async function viewActionDetail(id) {
  setActiveNav('actions');
  const v = $('#view');
  v.innerHTML = `<a class="small" href="#/actions">← Actions</a>
    <div class="skeleton" style="height:32px;width:60%;margin-top:8px"></div>
    <div class="skeleton" style="height:260px;margin-top:14px"></div>`;
  try {
    const data = await api('/api/actions/' + id);
    if (data.action.company_id !== state.user.companyId) throw new Error('Action not found.');
    const a = data.action;
    const p = data.perms;
    const done = () => viewActionDetail(id);

    v.innerHTML = `
      <a class="small" href="#/actions">← Actions</a>
      <div class="spread" style="margin-top:6px">
        <div>
          <h1 style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            ${actionBadge(a.status)} <span>${esc(a.title)}</span></h1>
          <p class="page-sub">Proposed ${fmtDateTime(a.proposed_at)} by ${esc(a.proposed_by_name || 'unknown')}${a.unit ? ' · ' + esc(a.unit) : ''}
            ${a.finding ? ' · linked to a finding' : ''}</p>
        </div>
        <div class="row no-print" id="action-buttons"></div>
      </div>

      ${a.status === 'proposed' ? `
      <div class="alert alert-warn no-print" role="status">
        <strong>Waiting for approval.</strong> Nothing executes without it: an admin or executive must review this -
        and never the person who proposed it.
      </div>` : ''}
      ${p.note ? `<div class="alert alert-info no-print" role="status">${esc(p.note)}</div>` : ''}

      <div class="grid grid-3 section">
        <div class="kpi ${a.expected_value > 0 ? 'warn' : ''}">
          <div class="kpi-label">Expected value</div>
          <div class="kpi-value">${a.expected_value > 0 ? money(a.expected_value, a.currency) : '—'}</div>
          <div class="kpi-hint">${a.expected_value > 0 ? 'approved scope - ' + (a.expected_base != null ? '≈ ' + money(a.expected_base, state.user.baseCurrency || 'NGN') + ' base' : 'no sample FX rate for ' + esc(a.currency)) : 'compliance action, no direct money value'} · <strong>not yet recovered</strong></div>
        </div>
        <div class="kpi ${a.recovered_amount > 0 ? 'good' : ''}">
          <div class="kpi-label">Recovered (actual)</div>
          <div class="kpi-value">${a.recovered_amount != null ? money(a.recovered_amount, a.recovered_currency || a.currency) : '—'}</div>
          <div class="kpi-hint">${a.completed_at ? 'recorded on completion ' + fmtDate(a.completed_at) : 'recorded only when the action completes'}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Approval</div>
          <div class="kpi-value" style="font-size:17px">${a.approved_at ? esc(a.approved_by_name || 'approved') : '—'}</div>
          <div class="kpi-hint">${a.approved_at ? fmtDateTime(a.approved_at) : 'no approval yet'}</div>
        </div>
      </div>

      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Timeline</h2>
          <span class="small muted">every step is audited and in the Decision Ledger</span></div>
        <ol style="list-style:none;padding:0;margin:0">
          ${data.timeline.map(t => `
            <li style="display:flex;gap:14px;padding:10px 0;border-bottom:1px solid var(--line)">
              <div style="min-width:132px" class="small"><strong>${esc(t.step)}</strong><br>
                <span class="muted">${fmtDateTime(t.at)}</span></div>
              <div class="small">
                <div>by <strong>${esc(t.by)}</strong>${t.recovered != null ? ` · recovered ${money(t.recovered, t.currency)}` : ''}</div>
                ${t.note ? `<div class="muted" style="margin-top:3px">${esc(t.note)}</div>` : ''}
              </div>
            </li>`).join('')}
        </ol>
      </div>

      ${data.finding ? `
      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Linked finding</h2>
          <span class="badge ${SEV_BADGE[data.finding.severity] || 'badge-neutral'}">${esc(data.finding.severity || '')}</span></div>
        <p class="small" style="margin:0"><a href="#/findings/${data.finding.id}"><strong>${esc(data.finding.title)}</strong></a>
          - ${esc(data.finding.rule || '')} · status: ${esc(data.finding.status || '')}.</p>
      </div>` : ''}

      ${data.ledger.length ? `
      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Decision Ledger entries</h2>
          <a class="small" href="#/reports">Full ledger →</a></div>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>When</th><th>Decision</th><th>Record</th><th>Who</th></tr></thead>
          <tbody>${data.ledger.map(l => `
            <tr><td class="small muted">${fmtDateTime(l.ts)}</td>
              <td class="small"><span class="code-inline">${esc(l.decision)}</span></td>
              <td class="small">${esc(l.summary)}</td>
              <td class="small">${esc(l.actor_label)}</td></tr>`).join('')}
          </tbody></table></div>
      </div>` : ''}

      <div class="card small muted">${esc(data.phaseNote)}</div>`;

    // action buttons per server-computed permissions
    const btns = [];
    if (p.canApprove) btns.push('<button class="btn btn-primary" data-tr="approve">✓ Approve…</button>');
    if (p.canReject) btns.push('<button class="btn" data-tr="reject">✕ Reject…</button>');
    if (p.canStart) btns.push('<button class="btn btn-primary" data-tr="start">▶ Start work…</button>');
    if (p.canComplete) btns.push('<button class="btn btn-primary" data-tr="complete">🏁 Complete…</button>');
    if (p.canCancel) btns.push('<button class="btn" data-tr="cancel">Cancel…</button>');
    $('#action-buttons').innerHTML = btns.join('');
    $$('[data-tr]', $('#action-buttons')).forEach(b => {
      b.onclick = () => transitionModal(id, b.dataset.tr, a, done);
    });
  } catch (e) {
    if (e.message === 'Signed out.') return;
    v.innerHTML = `<a class="small" href="#/actions">← Actions</a>
      <div class="alert alert-error" role="alert" style="margin-top:10px">${esc(e.message)}</div>`;
  }
}

function transitionModal(id, verb, a, done) {
  const cfg = {
    approve: {
      title: 'Approve this action?', confirm: 'Approve',
      intro: `Approving authorises the work to start. Your name, the time and your note are written to the audit log and the Decision Ledger.`,
      fields: `<div class="field"><label for="tr-note">Note (optional)</label>
        <textarea id="tr-note" rows="2" placeholder="e.g. Approved - proceed with the demand notice."></textarea></div>`,
    },
    reject: {
      title: 'Reject this action?', confirm: 'Reject',
      intro: 'The action stops here. Your reason is required and is recorded permanently.',
      fields: `<div class="field"><label for="tr-reason">Reason (required)</label>
        <textarea id="tr-reason" rows="2" placeholder="e.g. Covered by the group MSA - false positive."></textarea></div>`,
    },
    start: {
      title: 'Start work?', confirm: 'Start work',
      intro: 'Only approved actions can start. Starting records who began the work and when.',
      fields: '',
    },
    complete: {
      title: 'Complete this action?', confirm: 'Complete',
      intro: `Enter the cash actually recovered. This is recorded separately from the identified leakage - never merged with it. Enter 0 if nothing was recovered (loss prevented).`,
      fields: `<div class="field"><label for="tr-rec">Money actually recovered (${esc(a.recovered_currency || a.currency || 'NGN')}) (required)</label>
        <input id="tr-rec" type="number" min="0" step="0.01" value="${a.recovered_amount ?? 0}">
        <div class="small muted">Expected value of this action: ${a.expected_value > 0 ? money(a.expected_value, a.currency) : 'none (compliance)'}</div></div>
        <div class="field"><label for="tr-note">What actually happened? (required)</label>
        <textarea id="tr-note" rows="2" placeholder="e.g. Part payment received (60%); remainder on a payment plan."></textarea></div>`,
    },
    cancel: {
      title: 'Cancel this action?', confirm: 'Cancel action',
      intro: 'Cancelling is recorded with your reason. History is never deleted - propose a new action if needed.',
      fields: `<div class="field"><label for="tr-reason">Reason (required)</label>
        <textarea id="tr-reason" rows="2" placeholder="e.g. Superseded by a group-level negotiation."></textarea></div>`,
    },
  }[verb];

  const m = openModal(`
    <h2 id="modal-title">${esc(cfg.title)}</h2>
    <p class="small">${cfg.intro}</p>
    ${cfg.fields}
    <div id="tr-msg"></div>
    <div class="modal-actions">
      <button class="btn" data-close-modal="1">Back</button>
      <button class="btn btn-primary" id="tr-ok">${esc(cfg.confirm)}</button>
    </div>`);
  $('#tr-ok', m).onclick = async () => {
    const body = {};
    if ($('#tr-note', m)) body.note = $('#tr-note', m).value;
    if ($('#tr-reason', m)) body.reason = $('#tr-reason', m).value;
    if ($('#tr-rec', m)) body.recovered_amount = Number($('#tr-rec', m).value);
    try {
      const r = await api(`/api/actions/${id}/${verb}`, { method: 'POST', body });
      closeModal(); toast(r.message, 'good', 5500); done();
    } catch (e) { $('#tr-msg', m).innerHTML = `<div class="field-error">${esc(e.message)}</div>`; }
  };
}

/* ============================================================
   STAKEHOLDER REPORT + DECISION LEDGER (Phase 3)
   ============================================================ */
async function viewReports() {
  setActiveNav('reports');
  // A citation from Ask can point at one ledger entry: #/reports?entry=18
  const focus = /[?&]entry=([^&]+)/.exec(location.hash || '');
  state.reportsFocus = focus ? decodeURIComponent(focus[1]) : null;
  if (state.reportsFocus) state.reportsTab = 'ledger';
  state.reportsTab = state.reportsTab || 'report';
  const canExport = ['admin', 'analyst'].includes(state.user.role);
  const v = $('#view');
  v.innerHTML = `
    <div class="spread no-print">
      <div>
        <h1>Stakeholder report</h1>
        <p class="page-sub">One page for leadership: outcomes, workflow speed, rule performance and proof -
          every figure computed by code from your rows, with sources and assumptions noted.</p>
      </div>
      <div class="row">
        <button class="btn btn-sm" id="rep-print" title="Opens your browser's print dialog - choose Save as PDF">Export PDF</button>
        ${canExport ? '<button class="btn btn-sm" id="rep-csv">Export report CSV</button>' : ''}
      </div>
    </div>
    <div class="tabs no-print" role="tablist">
      <button class="tab ${state.reportsTab === 'report' ? 'active' : ''}" data-rtab="report" role="tab"
        aria-selected="${state.reportsTab === 'report'}">Report</button>
      <button class="tab ${state.reportsTab === 'ledger' ? 'active' : ''}" data-rtab="ledger" role="tab"
        aria-selected="${state.reportsTab === 'ledger'}">Decision Ledger</button>
    </div>
    <div id="reports-panel">
      <div class="skeleton" style="height:120px"></div>
      <div class="skeleton" style="height:240px;margin-top:14px"></div>
    </div>`;
  $('#rep-print').onclick = () => window.print();
  if (canExport) $('#rep-csv').onclick = () => window.open('/api/reports/stakeholder/csv', '_blank');
  $$('[data-rtab]').forEach(t => t.onclick = () => {
    state.reportsTab = t.dataset.rtab;
    $$('[data-rtab]').forEach(x => {
      x.classList.toggle('active', x.dataset.rtab === state.reportsTab);
      x.setAttribute('aria-selected', String(x.dataset.rtab === state.reportsTab));
    });
    state.reportsTab === 'report' ? renderReportTab() : renderLedgerTab();
  });
  state.reportsTab === 'report' ? renderReportTab() : renderLedgerTab();
}

async function renderReportTab() {
  const panel = $('#reports-panel');
  const seq = ++viewSeq;
  try {
    const d = await api('/api/reports/stakeholder');
    if (seq !== viewSeq) return;
    const o = d.outcomes;
    const base = d.meta.baseCurrency;
    const timing = (t, label, expl) => `
      <div class="kpi">
        <div class="kpi-label">${label}</div>
        <div class="kpi-value" style="font-size:20px">${t ? t.avgHours + ' h' : '—'}</div>
        <div class="kpi-hint">${t ? `average over ${t.n} action(s)` : expl}</div>
      </div>`;
    panel.innerHTML = `
      <div class="section card">
        <div class="card-title">
          <h2 style="margin:0">${esc(d.meta.company)} — stakeholder report</h2>
          <span class="row" style="gap:8px">
            ${d.meta.isSample ? '<span class="badge badge-warn">SAMPLE DATA</span>' : ''}
            <span class="small muted">generated ${fmtDateTime(d.meta.generatedAt)} · base ${esc(base)} · ${esc(d.meta.scopeNote)}</span>
          </span>
        </div>

        <h3 style="margin:14px 0 6px">Outcomes - three separate numbers, never added together</h3>
        <div class="kpis">
          <div class="kpi bad"><div class="kpi-label">Identified leakage</div>
            <div class="kpi-value">${money(o.identified, base)}</div>
            <div class="kpi-hint">${num(o.identifiedCount)} open finding(s) · rule-based</div></div>
          <div class="kpi warn"><div class="kpi-label">Approved for recovery</div>
            <div class="kpi-value">${money(o.approved, base)}</div>
            <div class="kpi-hint">${num(o.approvedCount)} action(s) authorised by an approver</div></div>
          <div class="kpi ${o.recovered > 0 ? 'good' : ''}"><div class="kpi-label">Recovered (actual cash)</div>
            <div class="kpi-value">${money(o.recovered, base)}</div>
            <div class="kpi-hint">${num(o.recoveredCount)} completed action(s) with recovery</div></div>
          <div class="kpi"><div class="kpi-label">Baseline</div>
            <div class="kpi-value">${o.baseline ? money(o.baseline.identified, base) : '—'}</div>
            <div class="kpi-hint">${o.baseline ? 'captured ' + fmtDate(o.baseline.capturedAt) : 'set on first detection run'}</div></div>
          <div class="kpi"><div class="kpi-label">Change vs baseline</div>
            <div class="kpi-value">${o.change !== null && o.change !== undefined ? money(o.change, base) : '—'}</div>
            <div class="kpi-hint">new leakage minus resolved</div></div>
          <div class="kpi"><div class="kpi-label">Losses prevented</div>
            <div class="kpi-value">${money(o.prevented.value, base)}</div>
            <div class="kpi-hint">${num(o.prevented.count)} completed action(s) that recovered no cash</div></div>
        </div>
        <p class="conv-note" style="margin-bottom:0">
          ${num(o.awaitingApproval)} proposal(s) currently await approval. Identified, approved and recovered are
          reported separately on purpose: only "recovered" is money that actually moved.</p>
      </div>

      <div class="section card">
        <div class="card-title"><h2 style="margin:0">Workflow speed</h2>
          <span class="small muted">averages over actions that have real timestamps</span></div>
        <div class="kpis">
          ${timing(d.timings.detectionToProposal, 'Detection → proposal', 'no proposals yet')}
          ${timing(d.timings.proposalToApproval, 'Proposal → approval', 'no approvals yet')}
          ${timing(d.timings.approvalToCompletion, 'Approval → completion', 'no completions yet')}
        </div>
        <p class="small muted" style="margin-bottom:0">"—" means there is no data yet, not zero.
          Every timestamp comes from the workflow itself (audit-logged), never estimated.</p>
      </div>

      <div class="grid grid-2 section">
        <div class="card">
          <div class="card-title"><h2 style="margin:0">Actions by status</h2></div>
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Status</th><th>Count</th><th>Approved value</th><th>Recovered</th></tr></thead>
            <tbody>${d.actionsByStatus.length ? d.actionsByStatus.map(r => `
              <tr><td>${ACTION_STATUS_LABEL[r.status] || esc(r.status)}</td><td class="mono">${num(r.n)}</td>
                <td class="mono">${r.expected_base ? money(r.expected_base, base) : '—'}</td>
                <td class="mono">${r.recovered_base ? money(r.recovered_base, base) : '—'}</td></tr>`).join('')
              : '<tr><td colspan="4" class="muted small">No actions yet.</td></tr>'}</tbody>
          </table></div>
        </div>
        <div class="card">
          <div class="card-title"><h2 style="margin:0">Findings by rule</h2>
            <span class="small muted">open = counts toward identified</span></div>
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Rule</th><th>Open</th><th>Open value</th><th>Dismissed</th></tr></thead>
            <tbody>${d.rules.length ? d.rules.map(r => `
              <tr><td class="small"><span class="code-inline">${esc(r.rule)}</span></td>
                <td class="mono">${num(r.open)}</td>
                <td class="mono">${money(r.openValue, base)}</td>
                <td class="mono">${num(r.dismissed)}</td></tr>`).join('')
              : '<tr><td colspan="4" class="muted small">No findings yet.</td></tr>'}</tbody>
          </table></div>
        </div>
      </div>

      <div class="grid grid-3 section">
        <div class="card"><div class="kpi-label">Data health score</div>
          <div class="kpi-value" style="font-size:22px">${num(d.health.score)} / 100</div>
          <div class="kpi-hint">${num(d.health.flagged)} flagged · ${num(d.health.excluded)} excluded rows</div></div>
        <div class="card"><div class="kpi-label">Audit log</div>
          <div class="kpi-value" style="font-size:22px">${num(d.governance.auditCount)}</div>
          <div class="kpi-hint">hash-chained, tamper-evident</div></div>
        <div class="card"><div class="kpi-label">Decision Ledger</div>
          <div class="kpi-value" style="font-size:22px">${d.governance.ledgerCount === null ? '—' : num(d.governance.ledgerCount)}</div>
          <div class="kpi-hint">${d.governance.ledgerChain
            ? (d.governance.ledgerChain.ok ? `chain verified (${d.governance.ledgerChain.checked} entries)` : 'CHAIN BROKEN')
            : 'department scope'}</div></div>
      </div>

      <div class="card section">
        <div class="card-title"><h2 style="margin:0">Sources &amp; assumptions</h2>
          <span class="badge badge-info">transparency</span></div>
        <ul class="small" style="margin:0;padding-left:20px;color:var(--ink-2)">
          ${d.notes.map(n => `<li style="margin-bottom:4px">${esc(n)}</li>`).join('')}
        </ul>
      </div>`;
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    panel.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

async function renderLedgerTab() {
  const panel = $('#reports-panel');
  const seq = ++viewSeq;
  try {
    const d = await api('/api/ledger');
    if (seq !== viewSeq) return;
    panel.innerHTML = `
      <div class="section card">
        <div class="card-title">
          <h2 style="margin:0">Decision Ledger</h2>
          <span class="row" style="gap:8px">
            <span class="badge ${d.chain.ok ? 'badge-good' : 'badge-bad'}" id="chain-badge">
              ${d.chain.ok ? `✓ chain verified (${d.chain.checked} entries)` : '✗ chain broken'}</span>
            <button class="btn btn-sm" id="reverify">Verify now</button>
          </span>
        </div>
        <p class="small muted" style="margin-top:0">${esc(d.note)}</p>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>When</th><th>Decision</th><th>Record</th><th>Who</th><th>Amount</th></tr></thead>
          <tbody>${d.items.length ? d.items.map(l => `
            <tr id="ledger-${l.id}" ${String(state.reportsFocus) === String(l.id) ? 'style="background:#fef9c3"' : ''}>
              <td class="small muted">${fmtDateTime(l.ts)}</td>
              <td class="small"><span class="code-inline">${esc(l.decision)}</span></td>
              <td class="small">${esc(l.summary)}</td>
              <td class="small">${esc(l.actor_label)}</td>
              <td class="mono small">${l.amount != null && l.amount !== 0 ? money(l.amount, l.currency) : '—'}</td>
            </tr>`).join('') : '<tr><td colspan="5" class="muted small">No entries yet.</td></tr>'}</tbody>
        </table></div>
        <p class="small muted" style="margin-bottom:0">Showing ${d.items.length} of ${d.total} entries (latest first).
          Amounts are recorded in their own currency with the base equivalent where a sample FX rate exists.</p>
        ${state.reportsFocus && /^\d+$/.test(String(state.reportsFocus))
          ? (d.items.some(l => String(l.id) === String(state.reportsFocus))
            ? `<p class="small" style="margin:6px 0 0">Highlighted: entry #${esc(String(state.reportsFocus))}, the one the answer cited.</p>`
            : `<p class="small muted" style="margin:6px 0 0">Entry #${esc(String(state.reportsFocus))} is older than the entries shown here - widen the page size or use the audit log to see it.</p>`)
          : ''}
      </div>`;
    $('#reverify').onclick = async () => {
      try {
        const r = await api('/api/ledger/verify');
        const b = $('#chain-badge');
        b.className = 'badge ' + (r.ok ? 'badge-good' : 'badge-bad');
        b.textContent = r.ok ? `✓ chain verified (${r.checked} entries)` : '✗ chain broken';
        toast(r.ok ? 'Ledger chain verified - no entry was altered.' : 'CHAIN BROKEN - an entry was altered.', r.ok ? 'good' : 'bad', 5500);
      } catch (e) { toast(e.message, 'bad'); }
    };
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    panel.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

/* ============================================================
   PROFILE & SECURITY
   ============================================================ */
async function viewProfile() {
  const seq = ++viewSeq;
  setActiveNav('profile');
  const v = $('#view');
  v.innerHTML = `<h1>Profile &amp; security</h1><p class="page-sub">Your account, extra sign-in check and active sessions.</p>
    <div class="skeleton" style="height:200px"></div>`;
  try {
    const me = await api('/api/auth/me');
    if (seq !== viewSeq) return;
    const u = me.user;
    v.innerHTML = `
      <div class="grid grid-2">
        <div class="card">
          <h2>Account</h2>
          <div class="table-wrap"><table class="data" style="font-size:14px">
            <tr><td class="muted">Name</td><td>${esc(u.name)}</td></tr>
            <tr><td class="muted">Email</td><td>${esc(u.email)}</td></tr>
            <tr><td class="muted">Role</td><td>${roleLabel(u.role)}${u.businessUnit ? ' · ' + esc(u.businessUnit) : ''}</td></tr>
            <tr><td class="muted">Company</td><td>${esc(u.companyName)} ${u.companyIsSample ? '<span class="badge badge-sample">sample</span>' : ''}</td></tr>
          </table></div>
          <div class="alert alert-info small" style="margin-top:12px">
            Access is enforced on the server: your role and business unit are checked on every request, and each company's data is fully isolated.
          </div>
          <div style="margin-top:14px">
            <strong class="small">Your access — ${roleLabel(u.role)}${me.access && me.access.businessUnit ? ' · ' + esc(me.access.businessUnit) : ''}</strong>
            <div class="table-wrap"><table class="data kv" style="font-size:12.5px;margin-top:8px">
              ${me.access ? Object.values(me.access.capabilities).map(c => `
                <tr>
                  <td style="width:22px">${c.granted ? '<span class="badge badge-good">yes</span>' : '<span class="badge badge-neutral">no</span>'}</td>
                  <td>${esc(c.label)}</td>
                  <td class="small muted" style="text-align:right">${esc(c.enforcedBy)}</td>
                </tr>`).join('') : '<tr><td colspan="3" class="muted">—</td></tr>'}
            </table></div>
            <p class="small muted" style="margin-top:8px">Each line is enforced by the route named beside it (server-side 401/403) — menu items are hidden only for convenience.</p>
          </div>
        </div>

        <div class="card">
          <h2>Password</h2>
          <form id="pw-form">
            <div class="field"><label for="pw-cur">Current password</label>
              <input id="pw-cur" type="password" required autocomplete="current-password"></div>
            <div class="field"><label for="pw-new">New password</label>
              <input id="pw-new" type="password" required autocomplete="new-password">
              <div class="field-hint">10+ characters, upper &amp; lower, number, symbol.</div></div>
            <div class="field"><label for="pw-new2">Repeat new password</label>
              <input id="pw-new2" type="password" required autocomplete="new-password"></div>
            <button class="btn btn-primary" type="submit">Update password</button>
            <div id="pw-msg" style="margin-top:10px"></div>
          </form>
        </div>

        <div class="card">
          <h2>Extra sign-in check (authenticator app) ${u.mfaEnabled ? '<span class="badge badge-good">on</span>' : '<span class="badge badge-warn">off</span>'}</h2>
          <p class="small muted">Adds a 6-digit code step at sign-in using any authenticator app. Required for Admin, Executive and Analyst accounts before real data is loaded. Recommended for everyone.</p>
          <div id="mfa-area">
            ${u.mfaEnabled
              ? `<button class="btn btn-sm" id="mfa-off">Turn off extra sign-in check</button>
                 <button class="btn btn-sm" id="mfa-recovery" style="margin-left:6px">Get recovery codes</button>`
              : `<button class="btn btn-primary btn-sm" id="mfa-on">Turn on extra sign-in check</button>`}
          </div>
        </div>

        <div class="card">
          <h2>Sessions</h2>
          <p class="small muted">Idle timeout ${Math.round(me.session.idleTimeoutSeconds / 60)} minutes. Absolute session limit 12 hours.</p>
          <ul class="small" style="padding-left:18px;color:var(--ink-2)">
            ${me.sessions.map(s => `<li style="margin-bottom:4px">${s.current ? '<span class="badge badge-good">this device</span> ' : ''}${fmtDateTime(s.lastSeen)} · ${esc(s.ip || 'local')} · <span class="mono">${esc((s.agent || '').slice(0, 40))}</span>
              ${s.current ? '' : `<button class="btn btn-sm" data-signout="${s.id}" style="margin-left:6px;padding:1px 6px">Sign out</button>`}</li>`).join('')}
          </ul>
          <button class="btn btn-sm" id="revoke-others">Sign out all other sessions</button>
        </div>
      </div>`;

    $('#pw-form').onsubmit = async (e) => {
      e.preventDefault();
      const msg = $('#pw-msg');
      if ($('#pw-new').value !== $('#pw-new2').value) {
        msg.innerHTML = `<div class="field-error">Passwords don't match.</div>`; return;
      }
      try {
        const r = await api('/api/auth/password/change', {
          method: 'POST',
          body: { currentPassword: $('#pw-cur').value, newPassword: $('#pw-new').value },
        });
        msg.innerHTML = `<div class="alert alert-good" role="status">${esc(r.message)}</div>`;
        e.target.reset();
      } catch (err) { msg.innerHTML = `<div class="field-error">${esc(err.message)}</div>`; }
    };

    const on = $('#mfa-on');
    if (on) on.onclick = async () => {
      try {
        const r = await api('/api/auth/mfa/start', { method: 'POST' });
        openModal(`
          <h2 id="modal-title">Set up two-factor</h2>
          <ol class="small" style="color:var(--ink-2);padding-left:18px">
            <li>Open your authenticator app (Google Authenticator, Authy, 1Password…)</li>
            <li>Scan this QR code, or enter the key manually</li>
            <li>Type the 6-digit code it shows</li>
          </ol>
          ${r.qrDataUrl ? `<div style="text-align:center;margin:12px 0"><img src="${r.qrDataUrl}" alt="QR code for authenticator setup" width="190" height="190"></div>` : ''}
          <p class="mono small" style="word-break:break-all;background:var(--surface-2);padding:8px;border-radius:6px">${esc(r.otpauth)}</p>
          <div class="field"><label for="mfa-code-in">Authentication code</label>
            <input id="mfa-code-in" inputmode="numeric" maxlength="8" placeholder="123456"></div>
          <div id="mfa-msg"></div>
          <div class="modal-actions">
            <button class="btn" data-close-modal="1">Cancel</button>
            <button class="btn btn-primary" id="mfa-confirm">Confirm &amp; enable</button>
          </div>`);
        $('#mfa-confirm').onclick = async () => {
          try {
            await api('/api/auth/mfa/confirm', { method: 'POST', body: { code: $('#mfa-code-in').value } });
            closeModal(); toast('Two-factor authentication is on. 🎉', 'good'); viewProfile();
          } catch (err) { $('#mfa-msg').innerHTML = `<div class="field-error">${esc(err.message)}</div>`; }
        };
      } catch (err) { toast(err.message, 'bad'); }
    };
    const off = $('#mfa-off');
    if (off) off.onclick = async () => {
      const ok = await confirmDialog({
        title: 'Turn off two-factor?',
        message: 'Your account will only need a password at sign-in. Not recommended.',
        confirmLabel: 'Turn it off', danger: true,
      });
      if (!ok) return;
      await api('/api/auth/mfa/disable', { method: 'POST' });
      toast('Two-factor turned off.', 'warn'); viewProfile();
    };
    $$('[data-signout]').forEach(b => b.onclick = async () => {
      const ok = await confirmDialog({
        title: 'Sign that device out?',
        message: 'Its session stops working on the very next request.',
        confirmLabel: 'Sign out', danger: true,
      });
      if (!ok) return;
      try {
        const r = await api(`/api/auth/sessions/${b.dataset.signout}/revoke`, { method: 'POST', body: {} });
        toast(r.message, 'good'); viewProfile();
      } catch (e) { toast(e.message, 'error'); }
    });
    const recBtn = $('#mfa-recovery');
    if (recBtn) recBtn.onclick = async () => {
      const ok = await confirmDialog({
        title: 'New recovery codes?',
        message: 'This replaces any codes you already have. Ten codes, each works once, shown once.',
        confirmLabel: 'Issue codes',
      });
      if (!ok) return;
      try {
        const r = await api('/api/auth/mfa/recovery-codes', { method: 'POST', body: {} });
        openModal(`<h2 id="modal-title">Your recovery codes</h2>
          <div class="alert alert-warn">Store these somewhere other than your phone. Each works once, and this is the only time they are shown.</div>
          <pre class="mono" style="background:var(--surface-2);padding:12px;border-radius:8px;user-select:all">${esc(r.codes.join('\n'))}</pre>
          <p class="small muted">${esc(r.note)}</p>
          <div class="modal-actions"><button class="btn btn-primary" data-close-modal="1">I have saved them</button></div>`);
      } catch (e) { toast(e.message, 'error'); }
    };
    $('#revoke-others').onclick = async () => {
      const r = await api('/api/auth/sessions/revoke-others', { method: 'POST' });
      toast(r.message, 'good'); viewProfile();
    };
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    v.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
  }
}

/* ============================================================
   PHASE 4: ASK (chat with row citations)
   ============================================================ */
async function viewAsk() {
  const seq = ++viewSeq;
  setActiveNav('ask');
  const v = $('#view');
  v.innerHTML = `
    <div class="spread">
      <div>
        <h1>Ask your data</h1>
        <p class="page-sub">Plain-English answers with citations to the exact rows used - computed by server code from rows you are permitted to see. Deterministic question matching, no LLM: if a question type is not supported, the answer says so instead of guessing.</p>
      </div>
    </div>
    <div class="card">
      <div id="ask-log" aria-live="polite"></div>
      <div class="row" id="ask-sugs" style="gap:8px;flex-wrap:wrap;margin-top:10px"></div>
      <form id="ask-form" class="row" style="gap:8px;margin-top:12px" autocomplete="off">
        <input id="ask-input" type="text" maxlength="300" placeholder="e.g. How much is overdue?" aria-label="Your question" style="flex:1;min-width:200px" required>
        <button class="btn btn-primary" id="ask-send" type="submit">Ask</button>
      </form>
    </div>`;
  $('#ask-form').onsubmit = (e) => { e.preventDefault(); sendAsk($('#ask-input').value); };
  try {
    const s = await api('/api/chat/suggestions');
    if (seq !== viewSeq) return;
    const wrap = $('#ask-sugs');
    wrap.innerHTML = (s.suggestions || []).map(q => `<button class="btn" type="button" data-q="${esc(q)}">${esc(q)}</button>`).join('');
    wrap.querySelectorAll('button').forEach(b => {
      b.onclick = () => { $('#ask-input').value = b.dataset.q; sendAsk(b.dataset.q); };
    });
  } catch (e) { /* suggestions are optional */ }
}

function askBubbleHtml(a) {
  const figs = (a.figures || []).slice(0, 6);
  const cites = a.citations || [];
  return `
    <div class="ask-msg" style="margin-top:12px">
      <div style="font-weight:600;margin-bottom:4px">Answer <span class="small muted mono">${esc(a.intent || '')}</span></div>
      <p style="margin:0">${esc(a.message)}</p>
      ${figs.length ? `<div class="kpis" style="margin-top:10px">${figs.map(f => `
        <div class="kpi ${esc(f.tone || '')}">
          <div class="kpi-label">${esc(f.label)}</div>
          <div class="kpi-value">${esc(f.value)}</div>
          ${f.note ? `<div class="kpi-hint">${esc(f.note)}</div>` : ''}
        </div>`).join('')}</div>` : ''}
      ${cites.length ? `
        <div style="margin-top:10px">
          <span class="small muted">Rows used (click to open):</span>
          <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:4px">
            ${cites.map(c => `<a class="badge badge-info" href="${esc(c.href)}">${esc(c.label)}</a>`).join('')}
          </div>
        </div>` : `<div class="small muted" style="margin-top:8px">No stored rows were needed for this answer.</div>`}
      ${a.scope ? `<div class="small" style="margin-top:6px"><span class="badge badge-neutral">Scope: ${esc(a.scope)}</span></div>` : ''}
      ${a.computedAt ? `<div class="small muted" style="margin-top:6px">Computed by server code at ${esc(a.computedAt)}</div>` : ''}
      ${a.note ? `<div class="small" style="margin-top:4px">${esc(a.note)}</div>` : ''}
    </div>`;
}

async function sendAsk(message) {
  const q = String(message || '').trim();
  if (!q) return;
  const log = $('#ask-log');
  const input = $('#ask-input');
  const btn = $('#ask-send');
  if (!log || !input || !btn) return;
  log.insertAdjacentHTML('beforeend', `<div class="ask-msg" style="margin-top:12px"><div style="font-weight:600;margin-bottom:4px">You</div><p style="margin:0">${esc(q)}</p></div>`);
  input.value = '';
  btn.disabled = true;
  const thinking = document.createElement('div');
  thinking.className = 'ask-msg';
  thinking.style.marginTop = '12px';
  thinking.innerHTML = '<span class="small muted">Computing from stored rows…</span>';
  log.appendChild(thinking);
  try {
    const a = await api('/api/chat', { method: 'POST', body: { message: q } });
    thinking.outerHTML = askBubbleHtml(a);
  } catch (e) {
    thinking.outerHTML = `<div class="alert alert-error" style="margin-top:12px">${esc(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    input.focus();
  }
}

/* ============================================================
   PHASE 4: FORECAST (cash flow + what-if scenarios)
   ============================================================ */
const fcState = { weeks: 8, growthPct: 0, recoveryPct: 0 };

function forecastSvg(history, forecast, currency) {
  const W = 720, H = 240, padL = 64, padR = 12, padT = 14, padB = 40;
  const all = [...history.map(h => h.value), ...forecast.flatMap(f => [f.scenario, f.high])];
  const max = Math.max(...all, 1);
  const nice = niceMax(max);
  const iw = W - padL - padR, ih = H - padT - padB;
  const n = history.length + forecast.length;
  const bw = Math.min(30, (iw / n) * 0.62);
  const x = (i) => padL + (iw / n) * (i + 0.5);
  const y = (val) => padT + ih - (val / nice) * ih;
  let grid = '', labels = '';
  for (let t = 0; t <= 4; t++) {
    const val = (nice / 4) * t, yy = y(val);
    grid += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="#e2e8f0" stroke-dasharray="${t ? '3 4' : ''}"/>`;
    labels += `<text x="${padL - 7}" y="${yy + 4}" text-anchor="end" font-size="11" fill="#64748b">${shortNum(val)}</text>`;
  }
  let bars = '', xlab = '';
  history.forEach((h, i) => {
    const cx = x(i), hh = ih - (y(h.value) - padT);
    bars += `<rect x="${cx - bw / 2}" y="${y(h.value)}" width="${bw}" height="${Math.max(hh, 0)}" fill="#0d7a5a" rx="2"><title>${h.label}: actual ${money(h.value, currency)} (${h.n} payment${h.n === 1 ? '' : 's'})</title></rect>`;
  });
  forecast.forEach((f, j) => {
    const i = history.length + j, cx = x(i);
    // band (low..high) as a translucent rect behind the scenario bar
    const yHigh = y(f.high), yLow = y(f.low);
    bars += `<rect x="${cx - bw / 2 - 2}" y="${yHigh}" width="${bw + 4}" height="${Math.max(yLow - yHigh, 0)}" fill="#f59e0b" opacity="0.18" rx="2"><title>${f.label}: planning band ${money(f.low, currency)} - ${money(f.high, currency)}</title></rect>`;
    const hh = ih - (y(f.scenario) - padT);
    bars += `<rect x="${cx - bw / 2}" y="${y(f.scenario)}" width="${bw}" height="${Math.max(hh, 0)}" fill="#f59e0b" rx="2"><title>${f.label}: forecast ${money(f.scenario, currency)} (trend ${money(f.base, currency)})${f.includesRecovery ? ' incl. one-off recovery' : ''}</title></rect>`;
    if (j % Math.max(1, Math.ceil(forecast.length / 6)) === 0) {
      xlab += `<text x="${cx}" y="${H - 14}" text-anchor="middle" font-size="11" fill="#64748b">${f.label.replace(/^\d{4}-/, '')}</text>`;
    }
  });
  history.forEach((h, i) => {
    if (i % Math.max(1, Math.ceil(history.length / 6)) === 0) {
      xlab += `<text x="${x(i)}" y="${H - 26}" text-anchor="middle" font-size="11" fill="#94a3b8">${h.label.replace(/^\d{4}-/, '')}</text>`;
    }
  });
  return `<svg class="trend" viewBox="0 0 ${W} ${H}" role="img" aria-label="Weekly actual collections versus forecast scenario">
    ${grid}${labels}${bars}${xlab}
    <text x="${padL}" y="10" font-size="11" fill="#64748b">${esc(currency)} per week</text>
    <rect x="${W - 190}" y="4" width="10" height="10" fill="#0d7a5a" rx="2"/><text x="${W - 176}" y="13" font-size="11" fill="#64748b">actual</text>
    <rect x="${W - 130}" y="4" width="10" height="10" fill="#f59e0b" rx="2"/><text x="${W - 116}" y="13" font-size="11" fill="#64748b">forecast (band = ±30%)</text>
  </svg>`;
}

function fcQuery() {
  return `weeks=${fcState.weeks}&growthPct=${fcState.growthPct}&recoveryPct=${fcState.recoveryPct}`;
}

async function viewForecast() {
  const seq = ++viewSeq;
  setActiveNav('forecast');
  const v = $('#view');
  v.innerHTML = `
    <div class="spread">
      <div>
        <h1>Cash-flow forecast &amp; what-if</h1>
        <p class="page-sub">Projected weekly collections from your imported payment history. Every assumption is listed - forecasts are estimates, never booked receivables.</p>
      </div>
      <a class="btn" id="fc-csv" href="/api/forecast/csv">Download CSV</a>
    </div>
    <div class="card">
      <div class="row" style="gap:12px;flex-wrap:wrap;align-items:flex-end">
        <div class="field" style="margin:0">
          <label for="fc-weeks">Horizon (weeks)</label>
          <select id="fc-weeks">${[4, 8, 12, 13].map(w => `<option value="${w}" ${w === fcState.weeks ? 'selected' : ''}>${w}</option>`).join('')}</select>
        </div>
        <div class="field" style="margin:0">
          <label for="fc-growth">What-if growth %</label>
          <input id="fc-growth" type="number" min="-50" max="100" step="1" value="${fcState.growthPct}">
        </div>
        <div class="field" style="margin:0">
          <label for="fc-recovery">Overdue recovery % (week 1)</label>
          <input id="fc-recovery" type="number" min="0" max="100" step="1" value="${fcState.recoveryPct}">
        </div>
        <button class="btn btn-primary" id="fc-apply" type="button">Run scenario</button>
      </div>
      <p class="small muted" style="margin-top:8px">Growth applies flat to every projected week; recovery adds that share of the current overdue balance to week 1 only.</p>
    </div>
    <div id="fc-result"><div class="skeleton" style="height:120px"></div><div class="skeleton" style="height:240px;margin-top:12px"></div></div>`;
  $('#fc-apply').onclick = () => {
    fcState.weeks = Number($('#fc-weeks').value) || 8;
    fcState.growthPct = Number($('#fc-growth').value) || 0;
    fcState.recoveryPct = Number($('#fc-recovery').value) || 0;
    $('#fc-csv').href = '/api/forecast/csv?' + fcQuery();
    loadForecast(seq);
  };
  $('#fc-csv').href = '/api/forecast/csv?' + fcQuery();
  await loadForecast(seq);
}

async function loadForecast(seq) {
  try {
    const fc = await api('/api/forecast?' + fcQuery());
    if (seq !== viewSeq) return;
    renderForecast(fc);
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    $('#fc-result').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

function renderForecast(fc) {
  const el = $('#fc-result');
  if (!fc.available) {
    el.innerHTML = `
      <div class="card">
        <div class="card-title"><h2>No forecast yet</h2><span class="badge badge-neutral">honest gap</span></div>
        <p>${esc(fc.reason)}</p>
        <p class="small muted">Minimum ${fc.sufficiency.minWeeks} weeks of payment history are required; found ${fc.sufficiency.historyWeeks}. Upload or generate more payment data, then come back - no numbers are invented in the meantime.</p>
        <ul class="small muted">${(fc.assumptions || []).map(a => `<li>${esc(a)}</li>`).join('')}</ul>
      </div>`;
    return;
  }
  const h = fc.headline;
  const p = fc.params;
  const vs = h.vsRecent4WeeksPct == null ? '—' : `${h.vsRecent4WeeksPct > 0 ? '+' : ''}${h.vsRecent4WeeksPct}%`;
  el.innerHTML = `
    <div class="card">
      <div class="card-title"><h2>Scenario: ${esc(p.scenarioName)}</h2>
        <span class="badge badge-neutral">growth ${p.growthPct >= 0 ? '+' : ''}${p.growthPct}% · recovery ${p.recoveryPct}%</span></div>
      <div class="kpis">
        <div class="kpi"><div class="kpi-label">Next 4 weeks (scenario)</div>
          <div class="kpi-value">${money(h.next4Weeks, fc.currency)}</div>
          <div class="kpi-hint">estimate, not a receivable</div></div>
        <div class="kpi"><div class="kpi-label">Next 4 weeks (trend only)</div>
          <div class="kpi-value">${money(h.next4WeeksBase, fc.currency)}</div>
          <div class="kpi-hint">before what-if adjustments</div></div>
        <div class="kpi"><div class="kpi-label">Recent 4-week average</div>
          <div class="kpi-value">${money(h.recent4WeeksAvg, fc.currency)}</div>
          <div class="kpi-hint">actual collections</div></div>
        <div class="kpi"><div class="kpi-label">Scenario vs recent</div>
          <div class="kpi-value">${vs}</div>
          <div class="kpi-hint">first 4 weeks vs last 4</div></div>
        <div class="kpi"><div class="kpi-label">Overdue balance (source)</div>
          <div class="kpi-value">${money(h.overdueBase, fc.currency)}</div>
          <div class="kpi-hint">feeds recovery assumption</div></div>
        <div class="kpi"><div class="kpi-label">History used</div>
          <div class="kpi-value">${fc.sufficiency.historyWeeks} weeks</div>
          <div class="kpi-hint">${fc.sufficiency.paymentsUsed} payment rows</div></div>
      </div>
      ${forecastSvg(fc.history, fc.forecast, fc.currency)}
      <div class="table-wrap"><table class="data" style="margin-top:12px">
        <thead><tr><th>Week</th><th>Start</th><th>Trend (no what-if)</th><th>Scenario</th><th>Band low</th><th>Band high</th></tr></thead>
        <tbody>
          ${fc.forecast.map(f => `<tr>
            <td>${esc(f.label)}${f.includesRecovery ? ' <span class="badge badge-info">incl. recovery</span>' : ''}</td>
            <td>${esc(f.start)}</td>
            <td>${money(f.base, fc.currency)}</td>
            <td><strong>${money(f.scenario, fc.currency)}</strong></td>
            <td>${money(f.low, fc.currency)}</td>
            <td>${money(f.high, fc.currency)}</td>
          </tr>`).join('')}
        </tbody>
      </table></div>
      <div style="margin-top:14px">
        <div class="card-title"><h2>Assumptions (all of them)</h2></div>
        <ol class="small">${fc.assumptions.map(a => `<li>${esc(a)}</li>`).join('')}</ol>
        <p class="small muted">Method: ${esc(fc.method)} · computed at ${esc(fc.computedAt)}</p>
      </div>
    </div>`;
}

/* ============================================================
   PHASE 4: ALERTS + SCHEDULED EMAILS
   ============================================================ */
/* ---------------- connectors (Step 9) ----------------
 * Honest framing: a connector moves a file from a billing/ERP system into the
 * same upload pipeline a manual CSV uses. It does not map fields, does not
 * push anything back, and does not claim a native Xero/SAP integration.
 *
 * A token is shown once, so it survives the re-render that follows creation -
 * and is dropped as soon as you navigate away from the Connectors screen.
 */
let connectorTokenNotice = null;

async function viewConnectors() {
  const seq = ++viewSeq;
  setActiveNav('connectors');
  const v = $('#view');
  const u = state.user || {};
  const isAdmin = u.role === 'admin';
  const canSync = ['admin', 'analyst'].includes(u.role);
  v.innerHTML = `<h1>Connectors</h1><p class="page-sub">Loading…</p>`;
  let cat = { catalog: {}, notSupported: [] };
  let list = { connectors: [], runs: [] };
  try {
    [cat, list] = await Promise.all([
      api('/api/connectors/catalog'),
      api('/api/connectors'),
    ]);
  } catch (e) {
    if (seq !== viewSeq) return;
    v.innerHTML = `<h1>Connectors</h1><div class="card"><p>${esc(e.message)}</p></div>`;
    return;
  }
  if (seq !== viewSeq) return;
  const cons = list.connectors || [];
  const runs = list.runs || [];

  const statusChip = (c) => {
    if (!c.enabled) return '<span class="chip chip-warn">Paused</span>';
    if (c.last_status === 'ok') return '<span class="chip chip-ok">Last sync worked</span>';
    if (c.last_status === 'failed') return '<span class="chip chip-bad">Last sync failed</span>';
    return '<span class="chip">Never run</span>';
  };
  const host = (u2) => { try { return new URL(u2).host; } catch (e) { return '—'; } };

  v.innerHTML = `
    <h1>Connectors</h1>
    <p class="page-sub">Read billing, ERP, spreadsheet and in-house systems into the same pipeline as a manual upload — on demand, on a schedule you set in your own system, or by push. Every run is recorded, and a failure says why. Nothing reaches a dashboard until a person imports the dataset.</p>

    <div class="card section">
      <h2>What a connector does — and what it does not</h2>
      <div class="grid grid-2">
        <div>
          <p class="small"><strong>It does:</strong></p>
          <ul class="small muted" style="margin:0 0 0 18px">
            <li>read a source directly — Xero invoices, QuickBooks, a Google Sheet, Salesforce (SOQL), any REST/JSON API, or a file that lands in a folder,</li>
            <li>fetch a CSV export from a URL you give us (with an optional header), or</li>
            <li>receive a CSV, Excel or JSON file your system pushes to a private address and token,</li>
            <li>file it as a new dataset, exactly like an upload — same cleaning, same field mapping, same import step,</li>
            <li>record every run: when, how many rows, and the reason if it failed.</li>
          </ul>
        </div>
        <div>
          <p class="small"><strong>It does not:</strong></p>
          <ul class="small muted" style="margin:0 0 0 18px">
            ${(cat.notSupported || []).map(x => `<li>${esc(x)}</li>`).join('')}
          </ul>
        </div>
      </div>
    </div>

    ${isAdmin ? `
    <div class="card section">
      <h2>Add a connector</h2>
      <div class="grid grid-2">
        <div>
          <div class="field"><label for="conn-kind">How does the data arrive?</label>
            <select id="conn-kind">
              <option value="pull">We read it from the source (pull)</option>
              <option value="inbound">The source posts a file to us (push)</option>
            </select></div>
          <div class="field" id="conn-provider-field"><label for="conn-provider">Source</label>
            <select id="conn-provider"></select>
            <p class="small muted" style="margin:6px 0 0" id="conn-provider-note"></p></div>
          <div class="field"><label for="conn-name">Name</label>
            <input id="conn-name" placeholder="e.g. Xero invoices" maxlength="80"></div>
          <div id="conn-url-field"><div class="field"><label for="conn-url">CSV URL</label>
            <input id="conn-url" placeholder="https://billing.example.com/exports/invoices.csv">
            <p class="small muted" style="margin:6px 0 0">Must be https (http only for a loopback test peer) — and redirects are refused, so a source cannot bounce us to a blocked address. 20-second timeout, 5 MB cap.</p></div>
          <div class="field"><label for="conn-auth">Auth header (optional)</label>
            <input id="conn-auth" placeholder="Bearer … or Basic …" autocomplete="off">
            <p class="small muted" style="margin:6px 0 0">Stored encrypted, never shown again.</p></div></div>
          <div id="conn-provider-fields"></div>
          <p class="small muted" style="margin:0 0 10px">Push connectors accept up to 60 pushes per 10 minutes per token (300 per address across all connectors), 5 MB each, as CSV, Excel or JSON.</p>
          <p class="small muted">Each source is <strong>one documented, read-only endpoint</strong> — see the vendor docs linked under the fields. There is no write-back, and a vendor that is not listed is reached through “Any REST / JSON API” or a file push.</p>
          <button class="btn btn-primary" id="conn-create">Create connector</button>
          <div id="conn-create-out" class="small" style="margin-top:10px">${connectorTokenNotice || ''}</div>
        </div>
        <div>
          <p class="small"><strong>Which fits?</strong></p>
          ${Object.values(cat.catalog || {}).map(c => `
            <p class="small" style="margin:0 0 10px"><strong>${esc(c.name)}</strong><br>
            <span class="muted">${esc(c.how)}</span><br>
            <em class="muted">Good for: ${esc(c.goodFor)}</em></p>`).join('')}
        </div>
      </div>
    </div>` : ''}

    <div class="card section">
      <h2>Your connectors (${cons.length})</h2>
      ${cons.length === 0 ? '<p class="muted">None yet. A connector only appears here once it is created — nothing is pre-connected.</p>' : `
      <div class="table-wrap"><table class="table">
        <thead><tr><th>Name</th><th>Type</th><th>Target</th><th>State</th><th>Last run</th><th>Rows</th><th></th></tr></thead>
        <tbody>
          ${cons.map(c => `<tr>
            <td><strong>${esc(c.name)}</strong>${c.kind === 'inbound' && c.token_hint ? `<br><span class="small muted">token ends …${esc(c.token_hint)}</span>` : ''}
              ${c.hasCredential ? '<br><span class="small muted">auth header stored</span>' : ''}</td>
            <td class="small">${c.kind === 'pull' ? esc(c.providerLabel || 'CSV at a URL') : 'Push to us'}</td>
            <td class="small">${c.kind === 'pull'
              ? esc(c.config && c.config.folder ? `folder: ${c.config.folder}` : host(c.url))
              : 'Private address + token'}</td>
            <td>${statusChip(c)}${c.kind === 'pull' && c.provider !== 'csv' && c.provider !== 'folder'
              ? `<br><span class="small ${c.credential && c.credential.stored ? 'muted' : ''}">${c.credential && c.credential.stored
                  ? 'credential stored' + (c.credential.expiresAt ? ` · token to ${esc(new Date(c.credential.expiresAt).toLocaleString())}` : '')
                  : 'no credential yet'}</span>` : ''}</td>
            <td class="small">${c.last_run_at ? esc(new Date(c.last_run_at).toLocaleString()) : '—'}</td>
            <td class="small">${c.last_rows == null ? '—' : esc(String(c.last_rows))}</td>
            <td class="row-actions">
              ${canSync && c.kind === 'pull' && c.enabled ? `<button class="btn btn-sm" data-sync="${c.id}">Sync now</button>` : ''}
              ${isAdmin && c.kind === 'pull' && c.provider && c.provider !== 'csv' && c.provider !== 'folder' ? `<button class="btn btn-sm" data-cred="${c.id}">Replace credential</button>
              <button class="btn btn-sm" data-testcred="${c.id}">Test credential</button>` : ''}
              ${isAdmin ? `<button class="btn btn-sm" data-toggle="${c.id}">${c.enabled ? 'Pause' : 'Resume'}</button>
              ${c.kind === 'inbound' ? `<button class="btn btn-sm" data-rotate="${c.id}">New token</button>` : ''}
              <button class="btn btn-sm" data-del="${c.id}">Delete</button>` : ''}
            </td></tr>`).join('')}
        </tbody></table></div>`}
      <div id="conn-action-out" class="small" style="margin-top:10px"></div>
    </div>

    ${isAdmin ? `
    <div class="card section" id="conn-cred-card" hidden>
      <h2>Replace a credential</h2>
      <p class="small muted" id="conn-cred-for"></p>
      <div id="conn-cred-fields"></div>
      <button class="btn btn-primary" id="conn-cred-save">Save credential</button>
      <p class="small muted" style="margin-top:8px">Only the fields you fill in are replaced — the tenant, realm or sheet id already stored is kept. A new refresh token clears the cached access token, so the next sync fetches one.</p>
    </div>` : ''}

    <div class="card section">
      <h2>Runs (${runs.length})</h2>
      ${runs.length === 0 ? '<p class="muted">No runs yet. Press Sync now, or have your billing system push to its address.</p>' : `
      <div class="table-wrap"><table class="table">
        <thead><tr><th>When</th><th>Connector</th><th>Result</th><th>Rows</th><th>Detail</th><th>Dataset</th></tr></thead>
        <tbody>
          ${runs.slice(0, 40).map(r => `<tr>
            <td class="small">${esc(new Date(r.started_at).toLocaleString())}</td>
            <td class="small">${esc(r.connector_name || '—')}</td>
            <td>${r.status === 'ok' ? '<span class="chip chip-ok">Worked</span>' : '<span class="chip chip-bad">Failed</span>'}</td>
            <td class="small">${r.rows == null ? '—' : esc(String(r.rows))}</td>
            <td class="small">${esc(r.message || '—')}</td>
            <td class="small">${r.dataset_id ? `<a href="#/data">#${r.dataset_id}</a>` : '—'}</td>
          </tr>`).join('')}
        </tbody></table></div>
      <p class="small muted" style="margin-top:8px">A run that worked only means the file arrived. The rows are not in any dashboard until you clean, map and import the dataset under Data &amp; uploads.</p>`}
    </div>
  `;

  const out = $('#conn-action-out');
  const refresh = () => { if (location.hash.startsWith('#/connectors')) route(); };

  if (isAdmin) {
    const provs = (cat.providers || []);
    const kindSel = $('#conn-kind');
    const provSel = $('#conn-provider');
    const provFields = $('#conn-provider-fields');

    const fieldsHtml = (id, scope) => {
      const p = provs.find(x => x.id === id);
      if (!p) return '';
      const inputs = p.fields.map(f => `<div class="field"><label for="${scope}-${esc(f.key)}">${esc(f.label)}${f.required ? ' *' : ''}</label>
        <input id="${scope}-${esc(f.key)}" data-key="${esc(f.key)}" placeholder="${esc(f.placeholder || '')}" autocomplete="off"${f.secret ? ' type="password"' : ''}>
        ${f.secret ? '<p class="small muted" style="margin:6px 0 0">Stored encrypted. It is never shown again, and never appears in an API response.</p>' : ''}</div>`).join('');
      const foot = `<p class="small muted">${esc(p.summary)}${p.docs ? ` · <a href="${esc(p.docs)}" target="_blank" rel="noopener">vendor docs</a>` : ''}${p.scopes ? ` · scopes: <code class="small">${esc(p.scopes)}</code>` : ''}</p>`;
      return inputs + foot;
    };
    const readFields = (scope) => {
      const body = {};
      document.querySelectorAll(`#${scope} [data-key]`).forEach(el => {
        const v2 = String(el.value || '').trim();
        if (v2) body[el.dataset.key] = v2;
      });
      return body;
    };
    const syncFields = () => {
      const isPull = kindSel.value === 'pull';
      $('#conn-provider-field').hidden = !isPull;
      const pid = isPull ? provSel.value : '';
      const isCsv = !isPull || pid === 'csv';
      $('#conn-url-field').hidden = !isCsv;
      provFields.innerHTML = isPull && !isCsv ? fieldsHtml(pid, 'pf') : '';
      const p = provs.find(x => x.id === pid);
      $('#conn-provider-note').textContent = p ? p.summary : '';
    };
    if (provSel) {
      provSel.innerHTML = provs.map(p => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
      provSel.value = 'csv';
    }
    if (kindSel) { kindSel.onchange = syncFields; syncFields(); }
    if (provSel) provSel.onchange = syncFields;
    $('#conn-create').onclick = async () => {
      const name = $('#conn-name').value.trim();
      if (!name) return toast('Give the connector a name.', 'bad');
      const body = { name, kind: kindSel.value };
      if (kindSel.value === 'pull') {
        body.provider = provSel.value;
        if (provSel.value === 'csv') {
          body.url = $('#conn-url').value.trim();
          const h = $('#conn-auth').value.trim();
          if (h) body.credential = h;
        } else {
          Object.assign(body, readFields('pf'));
        }
      }
      try {
        const r = await api('/api/connectors', { method: 'POST', body });
        if (r.connector && r.connector.kind === 'inbound' && r.token) {
          const url = location.origin + r.inboundUrl;
          connectorTokenNotice = `<div class="card" id="conn-token" style="border-color:var(--ok)"><strong>Token — shown once.</strong>
            <p class="small">POST the CSV to:<br><code class="small" style="word-break:break-all">${esc(url)}</code></p>
            <p class="small muted">Example: <code class="small">curl -X POST --data-binary @invoices.csv -H 'content-type: text/csv' "${esc(url)}"</code></p>
            <p class="small muted">If you lose it, rotate the token — the old one stops working immediately.</p>
            <p class="small muted">The token is limited to 60 pushes per 10 minutes (and 300 per address across all connectors). Over that, a push is refused with a reason and nothing is stored.</p></div>`;
        } else {
          toast('Connector created.', 'ok');
        }
      } catch (e) { toast(e.message, 'bad'); return; }
      route();
    };
  }

  v.querySelectorAll('[data-cred]').forEach(b => {
    b.onclick = () => {
      const c = cons.find(x => String(x.id) === b.dataset.cred);
      if (!c) return;
      const card = $('#conn-cred-card');
      if (!card) return;
      card.hidden = false;
      card.dataset.connector = String(c.id);
      $('#conn-cred-for').textContent = `Connector: ${c.name} — ${c.providerLabel || c.provider}. Fill in the value that changed.`;
      $('#conn-cred-fields').innerHTML = fieldsHtml(c.provider, 'cf2');
      card.scrollIntoView({ block: 'center' });
    };
  });
  const saveCred = $('#conn-cred-save');
  if (saveCred) {
    saveCred.onclick = async () => {
      const card = $('#conn-cred-card');
      const id = card && card.dataset.connector;
      if (!id) return;
      const body = readFields('cf2');
      if (!Object.keys(body).length) return toast('Fill in at least one field.', 'bad');
      saveCred.disabled = true;
      try {
        const r = await api(`/api/connectors/${id}/credential`, { method: 'PUT', body });
        toast(r.message || 'Credential saved.', 'ok');
      } catch (e) {
        saveCred.disabled = false;
        return toast(e.message, 'bad');
      }
      saveCred.disabled = false;
      refresh();
    };
  }
  v.querySelectorAll('[data-testcred]').forEach(b => {
    b.onclick = async () => {
      b.disabled = true; b.textContent = 'Testing…';
      try {
        const r = await api(`/api/connectors/${b.dataset.testcred}/test-credential`, { method: 'POST' });
        toast(r.message || 'Credential accepted.', 'ok');
      } catch (e) { toast(e.message, 'bad'); }
      refresh();
    };
  });
  v.querySelectorAll('[data-sync]').forEach(b => {
    b.onclick = async () => {
      b.disabled = true; b.textContent = 'Syncing…';
      try {
        const r = await api(`/api/connectors/${b.dataset.sync}/run`, { method: 'POST' });
        toast(r.message || 'Synced.', r.ok ? 'ok' : 'bad');
      } catch (e) { toast(e.message, 'bad'); }
      refresh();
    };
  });
  v.querySelectorAll('[data-toggle]').forEach(b => {
    b.onclick = async () => {
      const c = cons.find(x => String(x.id) === b.dataset.toggle);
      try { await api(`/api/connectors/${b.dataset.toggle}`, { method: 'PUT', body: { enabled: !c.enabled } }); }
      catch (e) { return toast(e.message, 'bad'); }
      refresh();
    };
  });
  v.querySelectorAll('[data-rotate]').forEach(b => {
    b.onclick = async () => {
      if (!confirm('The current token stops working immediately. Continue?')) return;
      try {
        const r = await api(`/api/connectors/${b.dataset.rotate}/rotate`, { method: 'POST' });
        const url = location.origin + r.inboundUrl;
        connectorTokenNotice = `<div class="card" id="conn-token" style="border-color:var(--ok)"><strong>New token — shown once.</strong>
          <p class="small" style="word-break:break-all"><code class="small">${esc(url)}</code></p></div>`;
        toast('Token rotated.', 'ok');
        route();
      } catch (e) { toast(e.message, 'bad'); }
    };
  });
  v.querySelectorAll('[data-del]').forEach(b => {
    b.onclick = async () => {
      if (!confirm('Delete this connector? Datasets it already created stay.')) return;
      try { await api(`/api/connectors/${b.dataset.del}`, { method: 'DELETE' }); }
      catch (e) { return toast(e.message, 'bad'); }
      refresh();
    };
  });
}

async function viewAlerts() {
  const seq = ++viewSeq;
  setActiveNav('alerts');
  const v = $('#view');
  v.innerHTML = `
    <h1>Alerts &amp; scheduled digests</h1>
    <p class="page-sub">Rules are evaluated live against stored rows; thresholds are configurable. Digests are generated by code and written to the outbox - with no SMTP configured nothing is ever claimed as "emailed".</p>
    <div id="alerts-body"><div class="skeleton" style="height:100px"></div><div class="skeleton" style="height:200px;margin-top:12px"></div></div>`;
  try {
    // Digests are Admin/Executive only (they carry the recipient list and the
    // stakeholder figures). Everyone else still gets the alerts that concern them.
    const canDigest = state.user && (state.user.role === 'admin' || state.user.role === 'executive');
    const ev = await api('/api/alerts');
    const sch = canDigest
      ? await api('/api/schedules')
      : { denied: true, schedules: [], outbox: [], smtpConfigured: false,
          deliveryNote: 'Scheduled emails are set up by an Admin or an Executive. You still get the alerts that concern your own cases.' };
    if (seq !== viewSeq) return;
    renderAlerts(ev, sch);
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== viewSeq) return;
    $('#alerts-body').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

function renderAlerts(ev, sch) {
  const isAdmin = state.user && state.user.role === 'admin';
  const active = ev.rules.filter(r => r.enabled && r.active);
  const highActive = active.filter(r => r.severity === 'high').length;
  const el = $('#alerts-body');
  el.innerHTML = `
    <div class="kpis">
      <div class="kpi ${active.length ? 'bad' : ''}"><div class="kpi-label">Active alerts</div>
        <div class="kpi-value">${active.length}</div><div class="kpi-hint">of ${ev.rules.length} rules</div></div>
      <div class="kpi ${highActive ? 'bad' : ''}"><div class="kpi-label">High severity active</div>
        <div class="kpi-value">${highActive}</div><div class="kpi-hint">crossed their threshold</div></div>
      <div class="kpi"><div class="kpi-label">Rules enabled</div>
        <div class="kpi-value">${ev.rules.filter(r => r.enabled).length}</div><div class="kpi-hint">disabled rules never fire</div></div>
      <div class="kpi"><div class="kpi-label">Evaluated at</div>
        <div class="kpi-value" style="font-size:15px">${esc(ev.checkedAt.slice(11, 19))} UTC</div><div class="kpi-hint">${esc(ev.checkedAt.slice(0, 10))}</div></div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-title"><h2>Alert rules</h2><span class="badge badge-neutral">live evaluation</span></div>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Rule</th><th>Severity</th><th>Status</th><th>Computed value</th><th>Go to</th>${isAdmin ? '<th>Configure</th>' : ''}</tr></thead>
        <tbody>
          ${ev.rules.map(r => `
            <tr data-rule="${esc(r.code)}">
              <td><strong>${esc(r.label)}</strong><br><span class="small muted mono">${esc(r.code)}</span></td>
              <td><span class="badge badge-${r.severity === 'high' ? 'bad' : r.severity === 'medium' ? 'warn' : 'neutral'}">${esc(r.severity)}</span></td>
              <td>${!r.enabled ? '<span class="badge badge-neutral">disabled</span>' : r.active ? '<span class="badge badge-bad">firing</span>' : '<span class="badge badge-info">ok</span>'}</td>
              <td>${esc(r.display)}<br><span class="small muted">${esc(r.detail)}</span>
                ${r.scopeNote ? `<br><span class="badge badge-neutral">${esc(r.scopeNote)}</span>` : ''}</td>
              <td><a href="${esc(r.href)}">open</a></td>
              ${isAdmin ? `<td>
                <label class="small"><input type="checkbox" data-en="${esc(r.code)}" ${r.enabled ? 'checked' : ''}> enabled</label>
                ${r.paramsSpec.map(ps => `
                  <label class="small" style="display:block">${esc(ps.label)}
                    <input type="number" data-p="${esc(r.code)}:${esc(ps.key)}" value="${r.params[ps.key]}" min="${ps.min}" max="${ps.max}" style="width:90px">
                  </label>`).join('')}
                <button class="btn" data-save="${esc(r.code)}" type="button">Save</button>
              </td>` : ''}
            </tr>`).join('')}
        </tbody>
      </table></div>
      ${isAdmin ? '' : '<p class="small muted" style="margin-top:8px">Only admins can change thresholds.</p>'}
    </div>

    ${sch.denied ? `
    <div class="card" style="margin-top:14px">
      <div class="card-title"><h2>Scheduled emails</h2><span class="badge badge-neutral">Admin &amp; Executive</span></div>
      <p class="small muted" style="margin:0">${esc(sch.deliveryNote)}</p>
    </div>` : `
    <div class="card" style="margin-top:14px">
      <div class="card-title"><h2>Scheduled emails</h2>
        <span class="badge badge-${sch.smtpConfigured ? 'info' : 'sample'}">${sch.smtpConfigured ? 'SMTP configured' : 'outbox mode'}</span></div>
      <p class="small muted">${esc(sch.deliveryNote)}</p>
      ${sch.schedules.length ? `
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Name</th><th>Cadence</th><th>Recipients</th><th>Next run</th><th>Last run</th>${isAdmin ? '<th>Actions</th>' : ''}</tr></thead>
        <tbody>
          ${sch.schedules.map(s => `<tr>
            <td><strong>${esc(s.name)}</strong>${s.enabled ? '' : ' <span class="badge badge-neutral">paused</span>'}</td>
            <td>${esc(s.cadence)}</td>
            <td class="small">${esc(s.recipients)}</td>
            <td class="small">${s.next_run_at ? esc(s.next_run_at.slice(0, 16).replace('T', ' ')) : '—'}</td>
            <td class="small">${s.last_run_at ? esc(s.last_run_at.slice(0, 16).replace('T', ' ')) : 'never'}</td>
            ${isAdmin ? `<td>
              <button class="btn" data-run="${s.id}" type="button">Run now</button>
              <button class="btn" data-toggle="${s.id}" type="button">${s.enabled ? 'Pause' : 'Resume'}</button>
              <button class="btn" data-del="${s.id}" type="button">Delete</button>
            </td>` : ''}
          </tr>`).join('')}
        </tbody>
      </table></div>` : '<p class="small muted">No schedules yet.</p>'}
      ${isAdmin ? `
      <form id="sch-form" class="row" style="gap:10px;margin-top:12px;flex-wrap:wrap;align-items:flex-end">
        <div class="field" style="margin:0"><label for="sch-name">Name</label>
          <input id="sch-name" type="text" maxlength="80" placeholder="Weekly finance digest" required></div>
        <div class="field" style="margin:0"><label for="sch-cadence">Cadence</label>
          <select id="sch-cadence"><option value="daily">daily</option><option value="weekly" selected>weekly</option><option value="monthly">monthly</option></select></div>
        <div class="field" style="margin:0"><label for="sch-to">Recipients (comma-separated)</label>
          <input id="sch-to" type="text" placeholder="cfo@company.com, ops@company.com" required style="min-width:260px"></div>
        <button class="btn btn-primary" type="submit">Create schedule</button>
      </form>` : ''}
      ${sch.outbox.length ? `
      <div class="card-title" style="margin-top:16px"><h2>Outbox (recent)</h2><span class="badge badge-neutral">${sch.outbox.length} latest</span></div>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Subject</th><th>To</th><th>Status</th><th>Created</th></tr></thead>
        <tbody>
          ${sch.outbox.map(o => `<tr>
            <td>${esc(o.subject)}</td>
            <td class="small">${esc(o.recipients)}</td>
            <td><span class="badge badge-${o.status === 'sent' ? 'info' : 'sample'}">${esc(o.status)}</span></td>
            <td class="small">${esc(o.created_at.slice(0, 16).replace('T', ' '))}</td>
          </tr>`).join('')}
        </tbody>
      </table></div>` : ''}
    </div>`}`;

  // --- rule config (admin) ---
  el.querySelectorAll('[data-save]').forEach(btn => {
    btn.onclick = async () => {
      const code = btn.dataset.save;
      const en = el.querySelector(`[data-en="${code}"]`);
      const params = {};
      el.querySelectorAll(`[data-p^="${code}:"]`).forEach(inp => {
        params[inp.dataset.p.split(':')[1]] = Number(inp.value);
      });
      btn.disabled = true;
      try {
        const r = await api('/api/alerts/' + encodeURIComponent(code), { method: 'PUT', body: { enabled: en.checked, params } });
        toast('Rule updated.', 'ok');
        renderAlerts(r.live, sch);
      } catch (e) { toast(e.message, 'bad'); btn.disabled = false; }
    };
  });

  // --- schedules ---
  const reload = async () => {
    const fresh = await api('/api/schedules');
    const live = await api('/api/alerts');
    renderAlerts(live, fresh);
  };
  const sf = $('#sch-form');
  if (sf) {
    sf.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/api/schedules', { method: 'POST', body: {
          name: $('#sch-name').value, cadence: $('#sch-cadence').value, recipients: $('#sch-to').value,
        } });
        toast('Schedule created.', 'ok');
        await reload();
      } catch (err) { toast(err.message, 'bad'); }
    };
  }
  el.querySelectorAll('[data-run]').forEach(b => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const r = await api(`/api/schedules/${b.dataset.run}/run`, { method: 'POST', body: {} });
        toast(r.result.note || 'Digest written to outbox.', 'ok', 6000);
        await reload();
      } catch (e) { toast(e.message, 'bad'); b.disabled = false; }
    };
  });
  el.querySelectorAll('[data-toggle]').forEach(b => {
    b.onclick = async () => {
      try { await api(`/api/schedules/${b.dataset.toggle}`, { method: 'PUT', body: {} }); await reload(); }
      catch (e) { toast(e.message, 'bad'); }
    };
  });
  el.querySelectorAll('[data-del]').forEach(b => {
    b.onclick = async () => {
      if (!window.confirm('Delete this schedule?')) return;
      try { await api(`/api/schedules/${b.dataset.del}`, { method: 'DELETE' }); toast('Schedule deleted.', 'ok'); await reload(); }
      catch (e) { toast(e.message, 'bad'); }
    };
  });
}

/* ============================================================
   PHASE PLACEHOLDERS (honest - no invented numbers)
   ============================================================ */
function placeholder(title, phase, text, emoji) {
  setActiveNav(title.toLowerCase());
  $('#view').innerHTML = `
    <div class="placeholder-page">
      <div class="big" aria-hidden="true">${emoji}</div>
      <span class="badge badge-info">Phase ${phase}</span>
      <h2>${esc(title)} - coming in Phase ${phase}</h2>
      <p>${esc(text)}</p>
      <div class="row" style="justify-content:center">
        <a class="btn btn-primary" href="#/home">Back to Home</a>
        <a class="btn" href="#/dashboards/executive">Explore Phase 1 dashboards</a>
      </div>
      <p class="small muted" style="margin-top:18px">Phase 1 (live now): secure login, roles, data isolation, audit log, upload, cleaning, first dashboards.</p>
    </div>`;
}

/* ============================================================
   ADMIN
   ============================================================ */
/**
 * Admin -> Operations (TODO.md Phase 5).
 *
 * One screen that answers the questions an operator actually has: is this
 * instance fit to serve, what ran and when, where is the last backup, what will
 * retention delete, and how do I remove a person. Destructive buttons ask for
 * the password again - a session alone is not permission.
 */
function askPassword({ title, explain, confirmLabel = 'Confirm' }) {
  return new Promise((resolve) => {
    const m = openModal(`
      <h2 id="modal-title">${esc(title)}</h2>
      <p class="small muted">${explain}</p>
      <div class="field"><label for="stepup-pw">Your password</label>
        <input id="stepup-pw" type="password" autocomplete="current-password" required></div>
      <div id="stepup-msg"></div>
      <div class="spread" style="margin-top:14px;gap:8px">
        <button class="btn btn-sm" id="stepup-cancel" type="button">Cancel</button>
        <button class="btn btn-primary" id="stepup-go" type="button">${esc(confirmLabel)}</button>
      </div>`);
    let done = false;
    const finish = (value) => { if (done) return; done = true; closeModal(); resolve(value); };
    const input = m.querySelector('#stepup-pw');
    input.focus();
    m.querySelector('#stepup-cancel').onclick = () => finish(null);
    m.querySelector('#stepup-go').onclick = () => {
      const pw = input.value;
      if (!pw) { m.querySelector('#stepup-msg').innerHTML = '<div class="alert alert-error">Enter your password.</div>'; return; }
      finish(pw);
    };
    input.onkeydown = (e) => { if (e.key === 'Enter') m.querySelector('#stepup-go').click(); };
  });
}

function stepUpBody(password, extra = {}) {
  return { confirmPassword: password, ...extra };
}

async function viewAdminOps() {
  if (state.user.role !== 'admin') { location.hash = '#/home'; return; }
  const seq = ++viewSeq;
  setActiveNav('admin');
  const v = $('#view');
  v.innerHTML = '<h1>Operations</h1><div class="skeleton" style="height:260px"></div>';
  try {
    const [ready, cfg, jobsOut, backupOut, retentionOut] = await Promise.all([
      fetch('/api/ready').then(r => r.json()).catch(() => null),
      api('/api/admin/ops/config').catch(e => ({ error: e.message })),
      api('/api/admin/ops/jobs').catch(() => ({ jobs: [], recent: [] })),
      api('/api/admin/ops/backups').catch(() => ({ backups: [] })),
      api('/api/admin/ops/retention').catch(() => ({ plan: [] })),
    ]);
    if (seq !== viewSeq) return;
    const badge = (ok, yes, no) => ok
      ? `<span class="badge badge-good">${esc(yes)}</span>`
      : `<span class="badge badge-warn">${esc(no)}</span>`;
    const errs = (cfg.errors || []);
    const warns = (cfg.warnings || []);
    v.innerHTML = `
      <div class="spread">
        <div><h1>Operations</h1><p class="page-sub">Whether this instance is fit to serve, what ran, and what is protected. Read live from the server.</p></div>
        <div style="display:flex;gap:8px"><a class="btn btn-sm" href="#/admin/connections">Connections &amp; SSO</a>
        <a class="btn btn-sm" href="#/admin/security">Security &amp; retention</a></div>
      </div>

      <div class="card" id="ops-readiness" style="margin-bottom:14px">
        <div class="card-title"><h2 style="margin:0">Is this instance fit to serve?</h2>
          <span class="small muted">${ready ? (ready.ok ? 'answering' : 'database not answering') : 'probe unavailable'}</span></div>
        <div class="table-wrap"><table class="data">
          <thead><tr><th style="width:34px"></th><th>Check</th><th>State</th></tr></thead>
          <tbody>
            <tr><td>${ready && ready.ok ? '<span class="badge badge-good">✓</span>' : '<span class="badge badge-bad">✕</span>'}</td>
                <td><strong>Database answers</strong></td>
                <td class="small">${ready && ready.checks ? esc((ready.checks.find(c => c.check === 'database answers and the schema is applied') || {}).tables || '—') + ' tables' : '—'}</td></tr>
            <tr class="${cfg.storage && cfg.storage.durable ? '' : 'is-overdue'}"><td>${cfg.storage && cfg.storage.durable ? '<span class="badge badge-good">✓</span>' : '<span class="badge badge-warn">!</span>'}</td>
                <td><strong>Storage survives a restart</strong></td>
                <td class="small">${cfg.storage ? esc(cfg.storage.dataDir) + (cfg.storage.durable ? '' : ' — temporary filesystem') : '—'}</td></tr>
            <tr class="${cfg.mail && cfg.mail.delivers ? '' : 'is-overdue'}"><td>${cfg.mail && cfg.mail.delivers ? '<span class="badge badge-good">✓</span>' : '<span class="badge badge-warn">!</span>'}</td>
                <td><strong>Mail is actually delivered</strong></td>
                <td class="small">${cfg.mail ? esc(cfg.mail.transport) + (cfg.mail.delivers ? '' : ' — messages are stored, not sent (password resets cannot leave)') : '—'}</td></tr>
            <tr><td>${cfg.jobs && cfg.jobs.cronSecretSet ? '<span class="badge badge-good">✓</span>' : '<span class="badge badge-warn">!</span>'}</td>
                <td><strong>Scheduled jobs are authenticated</strong></td>
                <td class="small">${cfg.jobs && cfg.jobs.cronSecretSet ? 'CRON_SECRET is set' : 'CRON_SECRET is missing or short'}</td></tr>
            <tr><td>${errs.length ? '<span class="badge badge-bad">✕</span>' : '<span class="badge badge-good">✓</span>'}</td>
                <td><strong>Configuration is production-safe</strong></td>
                <td class="small">${errs.length ? esc(errs.length + ' blocking item(s) below') : 'no blocking items'}${warns.length ? ' · ' + esc(warns.length + ' warning(s)') : ''}</td></tr>
          </tbody>
        </table></div>
        ${errs.length ? `<div class="alert alert-warn" style="margin-top:10px" id="ops-errors"><strong>A production boot would refuse this configuration.</strong>
          <ul style="margin:6px 0 0 18px">${errs.map(e => `<li><span class="mono">${esc(e.code)}</span> — ${esc(e.message)}</li>`).join('')}</ul></div>` : ''}
        ${warns.length ? `<details style="margin-top:8px"><summary class="small muted">${warns.length} warning(s)</summary>
          <ul class="small muted" style="margin:6px 0 0 18px">${warns.map(w => `<li><span class="mono">${esc(w.code)}</span> — ${esc(w.message)}</li>`).join('')}</ul></details>` : ''}
      </div>

      <div class="card" id="ops-jobs" style="margin-bottom:14px">
        <div class="card-title"><h2 style="margin:0">Scheduled jobs</h2>
          <span class="small muted">claimed, recorded, idempotent</span></div>
        <p class="small muted">A platform cron calls <span class="mono">/api/jobs/&lt;name&gt;/run</span> with the
          <span class="mono">CRON_SECRET</span> bearer token. These buttons do exactly the same thing,
          for when you want it now.</p>
        <div class="table-wrap"><table class="data" id="ops-jobs-table">
          <thead><tr><th>Job</th><th>What it does</th><th>Last run</th><th></th></tr></thead>
          <tbody>${(jobsOut.jobs || []).map(j => `
            <tr>
              <td><strong>${esc(j.name)}</strong></td>
              <td class="small muted">${esc(j.description)}</td>
              <td class="small">${j.last
                ? `<span class="badge ${j.last.status === 'ok' ? 'badge-good' : j.last.status === 'failed' ? 'badge-bad' : 'badge-neutral'}">${esc(j.last.status)}</span>
                   ${esc(fmtDateTime(j.last.startedAt))}${j.last.durationMs != null ? ' · ' + j.last.durationMs + ' ms' : ''}
                   ${j.last.error ? `<div class="small" style="color:var(--bad)">${esc(j.last.error)}</div>` : ''}`
                : '<span class="muted">never</span>'}</td>
              <td><button class="btn btn-sm" data-job="${esc(j.name)}">Run now</button></td>
            </tr>`).join('')}</tbody>
        </table></div>
      </div>

      <div class="card" id="ops-backups" style="margin-bottom:14px">
        <div class="card-title"><h2 style="margin:0">Backups</h2>
          ${badge(!!backupOut.durable, 'directory is durable', 'directory is temporary')}</div>
        <p class="small muted">Encrypted with AES-256-GCM and given a SHA-256 manifest. "Verified" means the app decrypted it, checked the hash and opened it as a database — not that a file exists.
          ${backupOut.jobEnabled ? '' : '<strong>The nightly job is off</strong> (BACKUP_JOB_ENABLED). Take one by hand before any large change.'}</p>
        <div class="table-wrap"><table class="data" id="ops-backups-table">
          <thead><tr><th>File</th><th>Taken</th><th>Size</th><th>Encrypted</th><th>Verified</th><th></th></tr></thead>
          <tbody>${(backupOut.backups || []).length ? (backupOut.backups || []).map(b => `
            <tr>
              <td class="mono small">${esc(b.filename)}</td>
              <td class="small">${esc(fmtDateTime(b.createdAt))}</td>
              <td class="small">${fmtBytes(b.sizeBytes)}</td>
              <td>${b.encrypted ? '<span class="badge badge-good">AES-256-GCM</span>' : '<span class="badge badge-warn">plain</span>'}</td>
              <td>${b.verifiedAt ? `<span class="badge badge-good">checked</span> <span class="small muted">${esc(fmtDateTime(b.verifiedAt))}</span>` : '<span class="badge badge-neutral">not checked</span>'}</td>
              <td><button class="btn btn-sm" data-verify="${b.id}">Verify</button></td>
            </tr>`).join('') : '<tr><td colspan="6" class="muted small">No backups yet. A disk failure right now would lose everything.</td></tr>'}</tbody>
        </table></div>
        <div class="spread" style="margin-top:10px;gap:8px">
          <span class="small muted mono">${esc(backupOut.directory || '')}</span>
          <button class="btn btn-primary btn-sm" id="ops-backup-now">Create encrypted backup</button>
        </div>
      </div>

      <div class="card" id="ops-retention" style="margin-bottom:14px">
        <div class="card-title"><h2 style="margin:0">Retention</h2>
          <span class="small muted">operational window: ${esc(String(retentionOut.days || '—'))} days</span></div>
        <p class="small muted">This deletes <strong>operational records</strong> — sessions, used tokens, delivered mail, stale drafts, old job rows.
          Imported business data is <strong>never</strong> deleted by a timer: that is the erasure workflow below, or deleting a dataset on purpose.
          The audit log is never purged.</p>
        <div class="table-wrap"><table class="data" id="ops-retention-table">
          <thead><tr><th>Table</th><th>Would delete</th><th>What it is</th></tr></thead>
          <tbody>${(retentionOut.plan || []).map(r => `
            <tr><td class="mono small">${esc(r.table)}</td><td>${r.count}</td><td class="small muted">${esc(r.why)}</td></tr>`).join('')}</tbody>
        </table></div>
        <div class="spread" style="margin-top:10px;gap:8px">
          <button class="btn btn-sm" id="ops-retention-dry">Dry run</button>
          <button class="btn btn-sm" id="ops-retention-purge">Delete these records</button>
        </div>
      </div>

      <div class="card" id="ops-erasure" style="margin-bottom:14px">
        <div class="card-title"><h2 style="margin:0">Erase one person</h2>
          <span class="small muted">right to be forgotten</span></div>
        <p class="small muted">Removes their name, address, password, second factor, drafts and live invitations, and blocks the account.
          The audit log and the Decision Ledger keep their entries, attributed to “Erased person #id” — a company must still be able to show who approved what.</p>
        <div class="form-row">
          <div class="field"><label for="erase-id">Person id</label>
            <input id="erase-id" type="number" min="1" placeholder="from the Users table"></div>
          <div class="field"><label for="erase-email">Type their exact email to confirm</label>
            <input id="erase-email" type="email" placeholder="name@company.com" autocomplete="off"></div>
          <div class="field" style="align-self:flex-end"><button class="btn btn-sm" id="ops-erase">Erase</button></div>
        </div>
        <div id="ops-erase-msg"></div>
      </div>

      <div class="card" id="ops-audit">
        <div class="card-title"><h2 style="margin:0">Audit trail for a SIEM</h2></div>
        <p class="small muted">One JSON object per line, with the hash chain included, so a collector can verify it after ingest.</p>
        <a class="btn btn-sm" href="/api/admin/audit/export" download>Download NDJSON</a>
        <span class="small muted" style="margin-left:8px">Filter with <span class="mono">?from=2026-01-01&amp;to=2026-12-31</span></span>
      </div>`;

    // --- job buttons ---
    $$('#ops-jobs-table [data-job]').forEach(btn => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const r = await api(`/api/admin/ops/jobs/${btn.dataset.job}/run`, { method: 'POST', body: {} });
          toast(r.skipped ? r.message : `Job ${r.job}: ${r.status}${r.error ? ' — ' + r.error : ''}`, r.ok ? 'good' : 'error', 6000);
          viewAdminOps();
        } catch (e) {
          toast(e.message, 'error');
          btn.disabled = false;
        }
      };
    });

    // --- backup ---
    const backupBtn = $('#ops-backup-now');
    if (backupBtn) backupBtn.onclick = async () => {
      const pw = await askPassword({
        title: 'Create an encrypted backup',
        explain: 'This copies the whole database to an encrypted file. Confirm your password.',
        confirmLabel: 'Create backup',
      });
      if (!pw) return;
      try {
        const r = await api('/api/admin/ops/backups', { method: 'POST', body: stepUpBody(pw) });
        toast(r.message || 'Backup created.', 'good', 6000);
        viewAdminOps();
      } catch (e) { toast(e.message, 'error', 7000); }
    };
    $$('#ops-backups-table [data-verify]').forEach(btn => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const r = await api(`/api/admin/ops/backups/${btn.dataset.verify}/verify`, { method: 'POST', body: {} });
          toast(`Verified: ${r.tables} tables, ${r.users} people, ${r.ledger} ledger entries, hash matches.`, 'good', 8000);
          viewAdminOps();
        } catch (e) {
          toast(e.message || 'Verification failed - do not rely on that file.', 'error', 9000);
          btn.disabled = false;
        }
      };
    });

    // --- retention ---
    const dry = $('#ops-retention-dry');
    if (dry) dry.onclick = async () => {
      try {
        const r = await api('/api/admin/ops/retention/purge', { method: 'POST', body: { dryRun: true } });
        toast(`Dry run: ${r.deleted || 0} row(s) would be deleted. Nothing was changed.`, 'good', 6000);
        viewAdminOps();
      } catch (e) { toast(e.message, 'error'); }
    };
    const purgeBtn = $('#ops-retention-purge');
    if (purgeBtn) purgeBtn.onclick = async () => {
      const pw = await askPassword({
        title: 'Delete operational records',
        explain: 'Sessions, used tokens, delivered mail and stale drafts past the window. Business data and the audit log are not touched. Confirm your password.',
        confirmLabel: 'Delete',
      });
      if (!pw) return;
      try {
        const r = await api('/api/admin/ops/retention/purge', { method: 'POST', body: stepUpBody(pw) });
        toast(`Deleted ${r.deleted} row(s).`, 'good', 6000);
        viewAdminOps();
      } catch (e) { toast(e.message, 'error', 7000); }
    };

    // --- erasure ---
    const erase = $('#ops-erase');
    if (erase) erase.onclick = async () => {
      const id = Number($('#erase-id').value);
      const email = $('#erase-email').value.trim();
      if (!id || !email) { $('#ops-erase-msg').innerHTML = '<div class="alert alert-error">Enter the person id and their email.</div>'; return; }
      const pw = await askPassword({
        title: `Erase person #${id}`,
        explain: 'This cannot be undone. Their identity is removed and the account is blocked. Confirm your password.',
        confirmLabel: 'Erase',
      });
      if (!pw) return;
      try {
        const r = await api('/api/admin/ops/erasure', { method: 'POST', body: stepUpBody(pw, { userId: id, confirmEmail: email }) });
        $('#ops-erase-msg').innerHTML = `<div class="alert alert-good" role="status">${esc(r.message)}</div>`;
        toast('Person erased.', 'good');
      } catch (e) {
        $('#ops-erase-msg').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
      }
    };
  } catch (e) {
    v.innerHTML = `<h1>Operations</h1><div class="alert alert-error">${esc(e.message)}</div>`;
  }
}

/**
 * Admin -> Connections (TODO.md Phase 9).
 *
 * One screen for everything that leaves this building: single sign-on in,
 * webhooks out, backups off-site, audit to a SIEM, and the cadence of each
 * data pull. Every write here asks for the password again, because changing
 * where company data goes is exactly the kind of action a stolen session
 * should not be able to take.
 */
async function viewAdminConnections() {
  if (state.user.role !== 'admin' && state.user.role !== 'analyst') { location.hash = '#/home'; return; }
  const isAdmin = state.user.role === 'admin';
  const seq = ++viewSeq;
  setActiveNav('admin');
  const v = $('#view');
  v.innerHTML = '<h1>Connections</h1><div class="skeleton" style="height:300px"></div>';
  let data;
  try {
    data = await api('/api/integrations');
  } catch (e) {
    v.innerHTML = `<h1>Connections</h1><div class="alert alert-error">${esc(e.message)}</div>`;
    return;
  }
  if (seq !== viewSeq) return;
  const sso = data.sso;
  const off = data.offsite;
  const chip = (ok, text) => `<span class="badge ${ok ? 'badge-good' : 'badge-warn'}">${esc(text)}</span>`;
  const when = (iso) => iso ? new Date(iso).toLocaleString() : 'never';

  v.innerHTML = `
    <div class="spread">
      <div><h1>Connections</h1>
        <p class="page-sub">What signs people in, what hears from us, and where the data goes when it leaves. Each card is live server state.</p></div>
      <div style="display:flex;gap:8px">
        <a class="btn btn-sm" href="#/admin/ops">Operations</a>
        <a class="btn btn-sm" href="#/admin/users">People</a>
      </div>
    </div>

    <!-- ---------------- SSO ---------------- -->
    <div class="card" id="conn-sso" style="margin-bottom:14px">
      <div class="card-title"><h2 style="margin:0">Single sign-on (OIDC)</h2>
        ${sso && sso.enabled ? chip(true, 'enabled') : chip(false, 'not enabled')}</div>
      <p class="small muted">Works with Microsoft Entra ID, Okta, Google Workspace, Auth0, Keycloak, OneLogin, JumpCloud and Zitadel.
        Register this redirect URI with your identity provider: <span class="code-inline">${esc(location.origin)}/api/auth/sso/callback</span></p>
      ${sso ? `<div class="small" style="margin-bottom:10px">
          Last sign-in: <strong>${esc(when(sso.lastLoginAt))}</strong>
          ${sso.lastError ? ` · <span class="badge badge-bad">${esc(sso.lastError)}</span>` : ''}</div>` : ''}
      ${isAdmin ? `
      <div class="form-row">
        <div class="field" style="flex:2"><label for="sso-issuer">Issuer URL</label>
          <input id="sso-issuer" placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0" value="${esc(sso ? sso.issuer : '')}"></div>
        <div class="field" style="flex:2"><label for="sso-client">Client ID</label>
          <input id="sso-client" placeholder="application (client) id" value="${esc(sso ? sso.clientId : '')}"></div>
      </div>
      <div class="form-row">
        <div class="field" style="flex:2"><label for="sso-secret">Client secret ${sso && sso.secretSet ? '<span class="muted">(stored — leave blank to keep)</span>' : ''}</label>
          <input id="sso-secret" type="password" autocomplete="new-password" placeholder="${sso && sso.secretSet ? '••••••••' : 'client secret value'}"></div>
        <div class="field"><label for="sso-domain">Email domain</label>
          <input id="sso-domain" placeholder="company.com" value="${esc(sso ? sso.emailDomain : '')}"></div>
        <div class="field"><label for="sso-role">Role for new people</label>
          <select id="sso-role">${['executive', 'analyst', 'department', 'admin'].map(r => `<option value="${r}" ${sso && sso.defaultRole === r ? 'selected' : ''}>${r}</option>`).join('')}</select></div>
      </div>
      <label class="small" style="display:flex;gap:8px;align-items:center;margin:6px 0">
        <input type="checkbox" id="sso-auto" ${!sso || sso.autoProvision ? 'checked' : ''}> Create an account on first sign-in (otherwise an Admin must invite them first)
      </label>
      <label class="small" style="display:flex;gap:8px;align-items:center;margin:6px 0">
        <input type="checkbox" id="sso-enabled" ${sso && sso.enabled ? 'checked' : ''}> Offer "Continue with single sign-on" on the sign-in screen
      </label>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-primary btn-sm" id="sso-save">Save</button>
        <button class="btn btn-sm" id="sso-verify" ${sso ? '' : 'disabled'}>Check the provider answers</button>
      </div>
      <div id="sso-msg" style="margin-top:8px"></div>` : ''}
    </div>

    <!-- ---------------- Webhooks ---------------- -->
    <div class="card" id="conn-webhooks" style="margin-bottom:14px">
      <div class="card-title"><h2 style="margin:0">Outbound webhooks</h2>
        <span class="small muted">signed · retried · queued</span></div>
      <p class="small muted">Each request carries <span class="code-inline">X-DL-Signature: t=&lt;unix&gt;,v1=&lt;hmac-sha256(secret, "t.body")&gt;</span>.
        Receivers should reject a timestamp older than five minutes.</p>
      ${data.webhooks.length ? `
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Endpoint</th><th>Events</th><th>Last</th><th></th></tr></thead>
        <tbody>${data.webhooks.map(w => `<tr>
          <td class="small" style="word-break:break-all">${esc(w.url)}${w.description ? `<div class="muted">${esc(w.description)}</div>` : ''}</td>
          <td class="small">${esc(w.events)}</td>
          <td class="small">${w.lastStatus ? `<span class="badge ${w.lastStatus === 'delivered' ? 'badge-good' : 'badge-warn'}">${esc(w.lastStatus)}</span> ${esc(when(w.lastAt))}` : '<span class="muted">never</span>'}</td>
          <td style="white-space:nowrap">${isAdmin ? `<button class="btn btn-sm" data-wh-test="${w.id}">Test</button>
            <button class="btn btn-sm" data-wh-del="${w.id}">Delete</button>` : ''}</td>
        </tr>`).join('')}</tbody></table></div>` : '<p class="small muted">No endpoints yet. Your ERP, data warehouse or ticketing system can subscribe here.</p>'}
      ${data.webhookPending && data.webhookPending.length ? `<p class="small" style="margin-top:8px">
        <strong>${data.webhookPending.length}</strong> delivery(ies) waiting:
        ${data.webhookPending.slice(0, 5).map(d => `<span class="badge badge-warn">${esc(d.event)} · try ${d.attempts}</span>`).join(' ')}
        ${isAdmin ? '<button class="btn btn-sm" id="wh-flush" style="margin-left:8px">Retry now</button>' : ''}</p>` : ''}
      ${isAdmin ? `
      <div class="form-row" style="margin-top:12px">
        <div class="field" style="flex:3"><label for="wh-url">New endpoint URL</label>
          <input id="wh-url" placeholder="https://hooks.yourcompany.com/decision-layer"></div>
        <div class="field" style="flex:2"><label for="wh-events">Events</label>
          <select id="wh-events">
            <option value="*">all events</option>
            ${data.webhookEvents.map(e => `<option value="${esc(e)}">${esc(e)}</option>`).join('')}
            <option value="case.*">case.*</option>
            <option value="action.*">action.*</option>
          </select></div>
        <div class="field" style="align-self:flex-end"><button class="btn btn-primary btn-sm" id="wh-add">Add endpoint</button></div>
      </div>
      <div id="wh-msg"></div>` : ''}
    </div>

    <!-- ---------------- Offsite ---------------- -->
    <div class="card" id="conn-offsite" style="margin-bottom:14px">
      <div class="card-title"><h2 style="margin:0">Offsite backups</h2>
        ${off && off.enabled ? chip(true, `s3://${off.bucket}`) : chip(false, 'not configured')}</div>
      <p class="small muted">Any S3-compatible store: AWS S3, MinIO (AGPL, self-hosted), Cloudflare R2, Wasabi, Backblaze B2.
        Uploads are the same AES-256-GCM files the local backup job writes, so a downloaded object restores with the same drill.</p>
      ${off ? `<div class="small" style="margin-bottom:10px">Last upload: <strong>${esc(when(off.lastUploadAt))}</strong>
        ${off.lastStatus && off.lastStatus !== 'ok' ? ` · <span class="badge badge-bad">${esc(off.lastStatus)}</span>` : ''}
        · Key: <span class="code-inline">${esc(off.accessKeyHint || '—')}</span></div>` : ''}
      ${isAdmin ? `
      <div class="form-row">
        <div class="field" style="flex:2"><label for="off-endpoint">Endpoint</label>
          <input id="off-endpoint" placeholder="https://s3.eu-west-1.amazonaws.com" value="${esc(off ? off.endpoint : '')}"></div>
        <div class="field"><label for="off-bucket">Bucket</label>
          <input id="off-bucket" placeholder="company-backups" value="${esc(off ? off.bucket : '')}"></div>
        <div class="field"><label for="off-region">Region</label>
          <input id="off-region" placeholder="us-east-1" value="${esc(off ? off.region : '')}"></div>
        <div class="field"><label for="off-prefix">Prefix</label>
          <input id="off-prefix" placeholder="decision-layer" value="${esc(off ? off.prefix : '')}"></div>
      </div>
      <div class="form-row">
        <div class="field"><label for="off-key">Access key ${off ? '<span class="muted">(leave blank to keep)</span>' : ''}</label>
          <input id="off-key" autocomplete="off"></div>
        <div class="field"><label for="off-secret">Secret key ${off ? '<span class="muted">(leave blank to keep)</span>' : ''}</label>
          <input id="off-secret" type="password" autocomplete="new-password"></div>
        <div class="field" style="align-self:flex-end"><button class="btn btn-primary btn-sm" id="off-save">Save</button></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
        <button class="btn btn-sm" id="off-check" ${off ? '' : 'disabled'}>Test the bucket</button>
        <button class="btn btn-sm" id="off-upload" ${off ? '' : 'disabled'}>Upload the newest backup</button>
        <span class="small muted" style="align-self:center">Signature check: ${chip(true, 'AWS SigV4 example matches')}</span>
      </div>
      <div id="off-msg" style="margin-top:8px"></div>` : ''}
    </div>

    <!-- ---------------- Audit forwarding ---------------- -->
    <div class="card" id="conn-audit" style="margin-bottom:14px">
      <div class="card-title"><h2 style="margin:0">Audit trail to a SIEM</h2>
        <span class="small muted">NDJSON · resumable cursor</span></div>
      <p class="small muted">Sends audit rows (with the hash chain) to a collector as they are created. A collector outage means a backlog, not a gap: the cursor only moves on success.</p>
      ${data.auditForward.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>Collector</th><th>State</th><th>Last attempt</th><th></th></tr></thead>
        <tbody>${data.auditForward.map(t => `<tr>
          <td class="small" style="word-break:break-all">${esc(t.url)}</td>
          <td class="small">${t.enabled ? chip(true, 'on') : chip(false, 'off')} · last id ${t.last_id}</td>
          <td class="small">${esc(t.last_status || '—')} ${esc(when(t.last_at))}</td>
          <td>${isAdmin ? `<button class="btn btn-sm" data-af-test="${t.id}">Test</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="small muted">Nothing forwarded yet.</p>'}
      ${isAdmin ? `
      <div class="form-row" style="margin-top:10px">
        <div class="field" style="flex:3"><label for="af-url">Collector URL</label>
          <input id="af-url" placeholder="https://splunk.internal:8088/services/collector/raw"></div>
        <div class="field" style="flex:2"><label for="af-secret">Signing secret (optional)</label>
          <input id="af-secret" type="password" autocomplete="new-password" placeholder="blank = unsigned"></div>
        <div class="field" style="align-self:flex-end"><button class="btn btn-primary btn-sm" id="af-save">Save</button></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:6px">
        <button class="btn btn-sm" id="af-flush" ${data.auditForward.length ? '' : 'disabled'}>Send the backlog now</button>
      </div>
      <div id="af-msg"></div>` : ''}
    </div>

    <!-- ---------------- Connector cadence ---------------- -->
    <div class="card" id="conn-pulls">
      <div class="card-title"><h2 style="margin:0">Scheduled data pulls</h2>
        <span class="small muted">the <span class="code-inline">connectors</span> job</span></div>
      <p class="small muted">A pull puts rows in a <em>reviewable dataset</em> — it never imports a decision by itself.
        Leave the interval blank for manual-only. The scheduler reaches these through <span class="code-inline">POST /api/jobs/connectors/run</span>.</p>
      ${data.connectors.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>Connector</th><th>Source</th><th>Last run</th><th>Every</th><th></th></tr></thead>
        <tbody>${data.connectors.map(c => `<tr>
          <td class="small"><strong>${esc(c.name)}</strong></td>
          <td class="small muted">${esc(c.host || '—')}</td>
          <td class="small">${c.lastStatus ? `<span class="badge ${c.lastStatus === 'ok' ? 'badge-good' : 'badge-warn'}">${esc(c.lastStatus)}</span> ${esc(when(c.lastRunAt))}` : '<span class="muted">never</span>'}</td>
          <td class="small">${isAdmin ? `<input type="number" min="5" max="10080" style="width:90px" data-sync="${c.id}" value="${c.syncMinutes || ''}" placeholder="manual"> min` : (c.syncMinutes ? `${c.syncMinutes} min` : 'manual')}</td>
          <td style="white-space:nowrap">${isAdmin ? `<button class="btn btn-sm" data-sync-save="${c.id}">Save</button>` : ''}
            <button class="btn btn-sm" data-sync-run="${c.id}">Run now</button></td>
        </tr>`).join('')}</tbody></table></div>` : '<p class="small muted">No connectors yet. Add one under Data → Connectors.</p>'}
      <div id="sync-msg"></div>
    </div>`;

  /* ---- wiring ---- */
  const msg = (sel, ok, text) => {
    const el = $(sel);
    if (el) el.innerHTML = `<div class="alert ${ok ? 'alert-info' : 'alert-error'}">${esc(text)}</div>`;
  };

  if ($('#sso-save')) {
    $('#sso-save').onclick = async () => {
      const pw = await askPassword({ title: 'Change single sign-on', explain: 'Confirm your password — this decides who can sign in.', confirmLabel: 'Save' });
      if (!pw) return;
      try {
        await api('/api/integrations/sso', { method: 'PUT', body: stepUpBody(pw, {
          issuer: $('#sso-issuer').value.trim(),
          clientId: $('#sso-client').value.trim(),
          clientSecret: $('#sso-secret').value || undefined,
          emailDomain: $('#sso-domain').value.trim(),
          defaultRole: $('#sso-role').value,
          autoProvision: $('#sso-auto').checked,
          enabled: $('#sso-enabled').checked,
        }) });
        viewAdminConnections();
      } catch (e) { msg('#sso-msg', false, e.message); }
    };
    $('#sso-verify').onclick = async () => {
      try {
        const r = await api('/api/integrations/sso/verify', { method: 'POST', body: {} });
        msg('#sso-msg', true, `Provider answers. Authorization endpoint: ${r.authorizationEndpoint}${r.pkce ? ' · PKCE S256 supported' : ' · PKCE S256 not advertised (sign-in may be refused)'}`);
      } catch (e) { msg('#sso-msg', false, e.message); }
    };
  }

  if ($('#wh-add')) {
    $('#wh-add').onclick = async () => {
      const pw = await askPassword({ title: 'Add a webhook', explain: 'Confirm your password — this sends company events to another system.', confirmLabel: 'Add' });
      if (!pw) return;
      try {
        const r = await api('/api/integrations/webhooks', { method: 'POST', body: stepUpBody(pw, { url: $('#wh-url').value.trim(), events: $('#wh-events').value }) });
        openModal(`<h2 id="modal-title">Signing secret</h2>
          <div class="alert alert-warn">Shown once. Paste it into your receiver's configuration — it is what proves a request came from us.</div>
          <p class="mono" style="font-size:15px;background:var(--surface-2);padding:12px;border-radius:8px;user-select:all">${esc(r.secret)}</p>
          <div class="modal-actions"><button class="btn btn-primary" id="wh-secret-done">I have stored it</button></div>`);
        $('#wh-secret-done').onclick = () => { closeModal(); viewAdminConnections(); };
      } catch (e) { msg('#wh-msg', false, e.message); }
    };
    $$('[data-wh-del]').forEach(b => b.onclick = async () => {
      const pw = await askPassword({ title: 'Delete this endpoint', explain: 'Deliveries stop immediately. Confirm your password.', confirmLabel: 'Delete' });
      if (!pw) return;
      try { await api(`/api/integrations/webhooks/${b.dataset.whDel}`, { method: 'DELETE', body: stepUpBody(pw) }); viewAdminConnections(); }
      catch (e) { msg('#wh-msg', false, e.message); }
    });
  }
  $$('[data-wh-test]').forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = 'Sending…';
    try {
      const r = await api(`/api/integrations/webhooks/${b.dataset.whTest}/test`, { method: 'POST', body: {} });
      msg('#wh-msg', r.delivered === 1, r.delivered === 1 ? 'Delivered — your receiver accepted the signature.' : 'Queued but not delivered yet; it will retry. Check the endpoint URL.');
    } catch (e) { msg('#wh-msg', false, e.message); }
    b.disabled = false; b.textContent = 'Test';
  });
  if ($('#wh-flush')) $('#wh-flush').onclick = async () => {
    try { const r = await api('/api/integrations/webhooks/flush', { method: 'POST', body: {} }); msg('#wh-msg', r.failed === 0, `${r.delivered} delivered, ${r.failed} failed.`); }
    catch (e) { msg('#wh-msg', false, e.message); }
  };

  if ($('#off-save')) {
    $('#off-save').onclick = async () => {
      const pw = await askPassword({ title: 'Save the offsite destination', explain: 'Confirm your password — these credentials write to your bucket.', confirmLabel: 'Save' });
      if (!pw) return;
      const body = {
        endpoint: $('#off-endpoint').value.trim(), bucket: $('#off-bucket').value.trim(),
        region: $('#off-region').value.trim() || 'us-east-1', prefix: $('#off-prefix').value.trim(),
        enabled: true,
      };
      if ($('#off-key').value.trim()) body.accessKey = $('#off-key').value.trim();
      if ($('#off-secret').value) body.secretKey = $('#off-secret').value;
      if (!body.accessKey || !body.secretKey) { msg('#off-msg', false, off ? 'Enter the access key and secret again to change the destination.' : 'Access key and secret are required.'); return; }
      try { await api('/api/integrations/offsite', { method: 'PUT', body: stepUpBody(pw, body) }); viewAdminConnections(); }
      catch (e) { msg('#off-msg', false, e.message); }
    };
    $('#off-check').onclick = async () => {
      try { const r = await api('/api/integrations/offsite/check', { method: 'POST', body: {} }); msg('#off-msg', true, r.message); }
      catch (e) { msg('#off-msg', false, e.message); }
    };
    $('#off-upload').onclick = async () => {
      const pw = await askPassword({ title: 'Upload the newest backup', explain: 'Confirm your password to copy an encrypted backup to your bucket.', confirmLabel: 'Upload' });
      if (!pw) return;
      try { const r = await api('/api/integrations/offsite/upload-latest', { method: 'POST', body: stepUpBody(pw) }); msg('#off-msg', true, `Uploaded ${r.location} (${r.bytes} bytes).`); }
      catch (e) { msg('#off-msg', false, e.message); }
    };
  }

  if ($('#af-save')) {
    $('#af-save').onclick = async () => {
      const pw = await askPassword({ title: 'Forward the audit trail', explain: 'Confirm your password — audit rows will leave this instance.', confirmLabel: 'Save' });
      if (!pw) return;
      try {
        await api('/api/integrations/audit-forward', { method: 'PUT', body: stepUpBody(pw, { url: $('#af-url').value.trim(), secret: $('#af-secret').value || null, enabled: true }) });
        viewAdminConnections();
      } catch (e) { msg('#af-msg', false, e.message); }
    };
    $('#af-flush').onclick = async () => {
      try { const r = await api('/api/integrations/audit-forward/flush', { method: 'POST', body: {} }); msg('#af-msg', r.sent > 0 || r.targets === 0, `${r.sent} row(s) sent to ${r.targets} collector(s).`); }
      catch (e) { msg('#af-msg', false, e.message); }
    };
  }
  $$('[data-af-test]').forEach(b => b.onclick = async () => {
    try { const r = await api('/api/integrations/audit-forward/test', { method: 'POST', body: { id: Number(b.dataset.afTest) } }); msg('#af-msg', r.ok, r.message); }
    catch (e) { msg('#af-msg', false, e.message); }
  });

  $$('[data-sync-save]').forEach(b => b.onclick = async () => {
    const input = document.querySelector(`[data-sync="${b.dataset.syncSave}"]`);
    try {
      await api(`/api/integrations/connectors/${b.dataset.syncSave}/sync`, { method: 'PATCH', body: { syncMinutes: input.value === '' ? null : Number(input.value) } });
      msg('#sync-msg', true, 'Cadence saved.');
    } catch (e) { msg('#sync-msg', false, e.message); }
  });
  $$('[data-sync-run]').forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = 'Pulling…';
    try {
      const r = await api(`/api/integrations/connectors/${b.dataset.syncRun}/run`, { method: 'POST', body: {} });
      msg('#sync-msg', true, `${r.rows} row(s) fetched into a dataset for review.`);
      viewAdminConnections();
    } catch (e) { msg('#sync-msg', false, e.message); b.disabled = false; b.textContent = 'Run now'; }
  });
}

async function viewAdminUsers() {
  if (state.user.role !== 'admin') { location.hash = '#/home'; return; }
  const seq = ++viewSeq;
  setActiveNav('admin');
  const v = $('#view');
  v.innerHTML = `<h1>Users &amp; roles</h1><p class="page-sub">Role-based access down to business unit - enforced on the server.</p>
    <div class="skeleton" style="height:240px"></div>`;
  try {
    const data = await api('/api/admin/users');
    if (seq !== viewSeq) return;
    v.innerHTML = `
      <div class="spread">
        <div><h1>Users &amp; roles</h1><p class="page-sub">Role-based access down to business unit - enforced on the server. Every change is written to the audit log.</p></div>
        <div style="display:flex;gap:8px">
          <a class="btn btn-sm" href="#/admin/ops">Operations</a>
          <button class="btn btn-primary" id="add-user">+ Add user</button>
        </div>
      </div>
      <div class="card">
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Business unit</th><th>Status</th><th>2FA</th><th>Last sign-in</th><th></th></tr></thead>
          <tbody>${data.users.map(u => `
            <tr>
              <td><strong>${esc(u.name)}</strong></td>
              <td>${esc(u.email)}</td>
              <td><span class="chip">${esc(u.roleLabel)}</span></td>
              <td>${u.businessUnit ? esc(u.businessUnit) : '<span class="muted">all units</span>'}</td>
              <td>${u.status === 'active' ? '<span class="badge badge-good">active</span>' : '<span class="badge badge-bad">disabled</span>'}</td>
              <td>${u.mfaEnabled ? '<span class="badge badge-good">on</span>' : '<span class="badge badge-warn">off</span>'}</td>
              <td class="small muted">${u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : 'never'}</td>
              <td><button class="btn btn-sm" data-edit="${u.id}">Edit</button></td>
            </tr>`).join('')}</tbody>
        </table></div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="spread" style="margin-bottom:6px">
          <h2 style="margin:0">Invite someone</h2>
          <span class="badge badge-info">links expire in 7 days · work once</span>
        </div>
        <p class="small muted">Create a one-time invite link, copy it, and deliver it yourself through a channel you trust.
          On first open the person sets their own name and password. The link stops working after 7 days or as
          soon as it is used — whichever comes first. The link is shown once and stored only as a hash; it is
          deliberately not emailed, because the person who can read this screen should be the one who hands it over.</p>
        <div class="form-row">
          <div class="field"><label for="inv-email">Email</label>
            <input id="inv-email" type="email" placeholder="name@company.com" autocomplete="off"></div>
          <div class="field"><label for="inv-role">Role</label>
            <select id="inv-role">
              <option value="analyst">Analyst</option>
              <option value="executive">Executive</option>
              <option value="department">Department</option>
              <option value="admin">Admin</option>
            </select></div>
          <div class="field" id="inv-unit-wrap" hidden><label for="inv-unit">Business unit</label>
            <input id="inv-unit" placeholder="e.g. Lagos Operations"></div>
          <div class="field" style="align-self:flex-end">
            <button class="btn btn-primary" id="inv-create">Create invite link</button></div>
        </div>
        <div id="inv-msg"></div>
        <div id="inv-link" hidden style="margin-top:10px">
          <label class="small" for="inv-link-input"><strong>Copy this link now — it is shown once:</strong></label>
          <div class="row" style="gap:8px;margin-top:4px">
            <input id="inv-link-input" readonly style="flex:1;min-width:0;font-size:13px">
            <button class="btn btn-sm" id="inv-copy">Copy</button>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="spread" style="margin-bottom:8px">
          <h2 style="margin:0">Invites</h2>
          <span class="small muted">tokens stored hashed — never shown again</span>
        </div>
        <div id="inv-list"><div class="skeleton" style="height:64px"></div></div>
      </div>`;

    $('#add-user').onclick = () => userModal(data, null);
    $$('[data-edit]').forEach(b => b.onclick = () => {
      const u = data.users.find(x => x.id === Number(b.dataset.edit));
      userModal(data, u);
    });
    wireInviteUi();
    loadInviteList();
  } catch (e) { if (seq === viewSeq) v.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`; }
}

function wireInviteUi() {
  const roleSel = $('#inv-role');
  if (roleSel) roleSel.onchange = () => { $('#inv-unit-wrap').hidden = roleSel.value !== 'department'; };
  const btn = $('#inv-create');
  if (!btn) return;
  btn.onclick = async () => {
    const msg = $('#inv-msg');
    msg.innerHTML = '';
    const email = String($('#inv-email').value || '').trim();
    const role = $('#inv-role').value;
    const businessUnit = String($('#inv-unit').value || '').trim();
    btn.disabled = true;
    try {
      const r = await api('/api/admin/invites', {
        method: 'POST',
        body: { email, role, businessUnit: businessUnit || undefined },
      });
      $('#inv-email').value = '';
      $('#inv-unit').value = '';
      showInviteLinkOnce(r);
      msg.innerHTML = `<div class="alert alert-good" role="status">${esc(r.message || 'Invite created.')}</div>`;
      loadInviteList();
    } catch (e) {
      msg.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  };
}

function showInviteLinkOnce(r) {
  const box = $('#inv-link');
  if (!box) return;
  const link = `${location.origin}/#/invite/${r.token}`;
  box.hidden = false;
  $('#inv-link-input').value = link;
  $('#inv-copy').onclick = async () => {
    const input = $('#inv-link-input');
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(link);
        copied = true;
      }
    } catch (e) { copied = false; }
    if (!copied) {
      input.focus();
      input.select();
      try { copied = document.execCommand('copy'); } catch (e2) { copied = false; }
    }
    $('#inv-copy').textContent = copied ? 'Copied ✓' : 'Press Ctrl+C';
  };
}

async function loadInviteList() {
  const box = $('#inv-list');
  if (!box) return;
  try {
    const data = await api('/api/admin/invites');
    const invs = data.invites || [];
    if (!invs.length) {
      box.innerHTML = `<p class="small muted">No invites yet. Created links appear here with their
        status — the token itself is never shown again after creation.</p>`;
      return;
    }
    const badge = { pending: 'badge-warn', used: 'badge-good', expired: 'badge-neutral', revoked: 'badge-bad' };
    box.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr><th>Email</th><th>Role</th><th>Created</th><th>Expires</th><th>Status</th><th></th></tr></thead>
      <tbody>${invs.map(i => `
        <tr>
          <td>${esc(i.email)}</td>
          <td><span class="chip">${esc(i.roleLabel || i.role)}</span></td>
          <td class="small muted">${esc(String(i.createdAt || '').slice(0, 10))}</td>
          <td class="small muted">${esc(String(i.expiresAt || '').slice(0, 10))}</td>
          <td><span class="badge ${badge[i.status] || 'badge-neutral'}">${esc(i.status)}</span></td>
          <td>${i.status === 'pending'
            ? `<button class="btn btn-sm" data-revoke="${i.id}">Revoke</button>`
            : '<span class="small muted">—</span>'}</td>
        </tr>`).join('')}</tbody></table></div>`;
    $$('[data-revoke]').forEach(b => b.onclick = async () => {
      b.disabled = true;
      try {
        await api(`/api/admin/invites/${b.dataset.revoke}/revoke`, { method: 'POST', body: {} });
        loadInviteList();
      } catch (e) {
        b.disabled = false;
        box.insertAdjacentHTML('afterbegin',
          `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`);
      }
    });
  } catch (e) {
    box.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

function userModal(data, u) {
  const isNew = !u;
  const m = openModal(`
    <h2 id="modal-title">${isNew ? 'Add user' : 'Edit ' + esc(u.name)}</h2>
    <div class="form-row">
      <div class="field"><label for="u-name">Full name</label>
        <input id="u-name" type="text" value="${esc(u ? u.name : '')}" ${isNew ? '' : ''}></div>
      <div class="field"><label for="u-email">Email</label>
        <input id="u-email" type="email" value="${esc(u ? u.email : '')}" ${isNew ? '' : 'disabled'}></div>
    </div>
    <div class="form-row">
      <div class="field"><label for="u-role">Role</label>
        <select id="u-role">${data.roles.map(r => `<option value="${r.id}" ${u && u.role === r.id ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}</select></div>
      <div class="field" id="u-unit-field" ${u && u.role === 'department' && u.businessUnit ? '' : 'hidden'}>
        <label for="u-unit">Business unit</label>
        <input id="u-unit" type="text" list="unit-list" value="${esc(u && u.businessUnit ? u.businessUnit : '')}" placeholder="e.g. Lagos Operations">
        <datalist id="unit-list"><option>Lagos Operations</option><option>Abuja HQ</option><option>Port Harcourt Depot</option></datalist>
      </div>
    </div>
    ${isNew ? '' : `<div class="field"><label for="u-status">Status</label>
      <select id="u-status"><option value="active" ${u.status === 'active' ? 'selected' : ''}>Active</option>
      <option value="disabled" ${u.status === 'disabled' ? 'selected' : ''}>Disabled (blocks all access)</option></select></div>`}
    <div class="field"><label for="u-pw">${isNew ? 'Password (leave blank to generate a one-time password)' : 'Reset password (leave blank to keep current)'}</label>
      <input id="u-pw" type="text" autocomplete="new-password" placeholder="${isNew ? 'auto-generated' : 'unchanged'}">
      <div class="field-hint">10+ characters, upper &amp; lower, number, symbol. Resetting signs the user out everywhere.</div></div>
    ${isNew ? '' : `<div style="margin:2px 0 10px">
      <button class="btn btn-sm" id="u-temp">Generate a temporary password instead</button>
      <span class="small muted" style="margin-left:8px">Random, shown once, must be changed at next sign-in, signs them out everywhere.</span>
    </div>`}
    <div id="u-msg"></div>
    <div class="modal-actions">
      <button class="btn" id="u-cancel">Cancel</button>
      <button class="btn btn-primary" id="u-save">${isNew ? 'Create user' : 'Save changes'}</button>
    </div>`);
  const tempBtn = $('#u-temp', m);
  if (tempBtn) tempBtn.onclick = async () => {
    const pw = await askPassword({
      title: `Issue a temporary password for ${u.name}`,
      explain: 'Their current password stops working and every device is signed out. Confirm your own password to continue.',
      confirmLabel: 'Issue',
    });
    if (!pw) return;
    try {
      const r = await api(`/api/admin/users/${u.id}/temp-password`, { method: 'POST', body: { confirmPassword: pw } });
      closeModal();
      openModal(`<h2 id="modal-title">Temporary password for ${esc(u.name)}</h2>
        <div class="alert alert-warn">Shown once. Give it to them in person or over a channel you trust — not by email.</div>
        <p class="mono" style="font-size:18px;background:var(--surface-2);padding:12px;border-radius:8px;user-select:all" id="temp-pw">${esc(r.temporaryPassword)}</p>
        <p class="small muted">${esc(r.message)}</p>
        <div class="modal-actions"><button class="btn btn-primary" data-close-modal="1">Done</button></div>`);
      viewAdminUsers();
    } catch (e) {
      $('#u-msg', m).innerHTML = `<div class="field-error">${esc(e.message)}</div>`;
    }
  };
  $('#u-role', m).onchange = () => {
    $('#u-unit-field', m).hidden = $('#u-role', m).value !== 'department';
  };
  $('#u-cancel', m).onclick = closeModal;
  $('#u-save', m).onclick = async () => {
    const body = {
      name: $('#u-name', m).value.trim(),
      role: $('#u-role', m).value,
      businessUnit: $('#u-unit', m) ? $('#u-unit', m).value.trim() : undefined,
      password: $('#u-pw', m).value || undefined,
    };
    if (isNew) body.email = $('#u-email', m).value.trim();
    else body.status = $('#u-status', m).value;
    try {
      const r = isNew
        ? await api('/api/admin/users', { method: 'POST', body })
        : await api('/api/admin/users/' + u.id, { method: 'PUT', body });
      closeModal();
      if (r.temporaryPassword) {
        openModal(`<h2 id="modal-title">User created</h2>
          <div class="alert alert-warn">Share this one-time password securely. It is shown only once; the user must change it at first sign-in.</div>
          <p class="mono" style="font-size:18px;background:var(--surface-2);padding:12px;border-radius:8px;user-select:all">${esc(r.temporaryPassword)}</p>
          <div class="modal-actions"><button class="btn btn-primary" data-close-modal="1">Done</button></div>`);
      } else toast(r.message || 'Saved.', 'good');
      viewAdminUsers();
    } catch (e) {
      $('#u-msg', m).innerHTML = `<div class="field-error">${esc(e.message)}</div>`;
    }
  };
}

async function viewAdminMetrics() {
  if (state.user.role !== 'admin') { location.hash = '#/home'; return; }
  const seq = ++viewSeq;
  setActiveNav('admin');
  const v = $('#view');
  v.innerHTML = `<h1>Metric definitions</h1><p class="page-sub">One definition per metric - the whole company uses the same meaning.</p><div class="skeleton" style="height:200px"></div>`;
  try {
    const data = await api('/api/admin/metrics');
    if (seq !== viewSeq) return;
    v.innerHTML = `
      <div class="spread">
        <div><h1>Metric definitions</h1><p class="page-sub">One clear definition per metric. Dashboards calculate from code; these definitions document what each figure means.</p></div>
        <button class="btn btn-primary" id="add-metric">+ Define metric</button>
      </div>
      <div class="grid grid-2">
        ${data.metrics.length ? data.metrics.map(m => `
          <div class="card">
            <div class="card-title"><h3 style="margin:0">${esc(m.name)}</h3>
              <span class="row">
                <button class="btn btn-sm" data-edit="${m.id}">Edit</button>
                <button class="btn btn-sm btn-ghost" data-del="${m.id}" data-name="${esc(m.name)}">Delete</button>
              </span></div>
            <p class="small" style="color:var(--ink-2)">${esc(m.description)}</p>
            <p class="small"><strong>How it's calculated:</strong> <span class="mono">${esc(m.formulaNote)}</span></p>
            <p class="small muted">Owner: ${esc(m.owner || '—')} · updated ${fmtDateTime(m.updatedAt)}</p>
          </div>`).join('') : `<div class="card muted">No metric definitions yet. Create the first one.</div>`}
      </div>`;
    $('#add-metric').onclick = () => metricModal(null);
    $$('[data-edit]').forEach(b => b.onclick = () => metricModal(data.metrics.find(m => m.id === Number(b.dataset.edit))));
    $$('[data-del]').forEach(b => b.onclick = async () => {
      const ok = await confirmDialog({
        title: 'Delete definition?', danger: true, confirmLabel: 'Delete',
        message: `Remove the shared definition of <strong>${esc(b.dataset.name)}</strong>? Dashboards keep working; the documentation is lost.`,
      });
      if (!ok) return;
      await api('/api/admin/metrics/' + b.dataset.del, { method: 'DELETE' });
      toast('Definition removed.', 'good'); viewAdminMetrics();
    });
  } catch (e) { if (seq === viewSeq) v.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`; }
}

function metricModal(m) {
  const isNew = !m;
  const mm = openModal(`
    <h2 id="modal-title">${isNew ? 'Define a metric' : 'Edit ' + esc(m.name)}</h2>
    <div class="field"><label for="m-name">Metric name</label>
      <input id="m-name" type="text" value="${esc(m ? m.name : '')}" placeholder="e.g. Outstanding">
      <div class="field-hint">One definition per metric - duplicates are rejected.</div></div>
    <div class="field"><label for="m-desc">What it means (plain language)</label>
      <textarea id="m-desc">${esc(m ? m.description : '')}</textarea></div>
    <div class="field"><label for="m-formula">How it is calculated</label>
      <textarea id="m-formula" class="mono">${esc(m ? m.formulaNote : '')}</textarea>
      <div class="field-hint">Formulas are executed by code, never by a model.</div></div>
    <div class="field"><label for="m-owner">Owner (team)</label>
      <input id="m-owner" type="text" value="${esc(m && m.owner ? m.owner : '')}"></div>
    <div id="m-msg"></div>
    <div class="modal-actions">
      <button class="btn" data-close-modal="1">Cancel</button>
      <button class="btn btn-primary" id="m-save">${isNew ? 'Create' : 'Save'}</button>
    </div>`);
  $('#m-save', mm).onclick = async () => {
    const body = {
      name: $('#m-name', mm).value, description: $('#m-desc', mm).value,
      formulaNote: $('#m-formula', mm).value, owner: $('#m-owner', mm).value,
    };
    try {
      if (isNew) await api('/api/admin/metrics', { method: 'POST', body });
      else await api('/api/admin/metrics/' + m.id, { method: 'PUT', body });
      closeModal(); toast('Saved.', 'good'); viewAdminMetrics();
    } catch (e) { $('#m-msg', mm).innerHTML = `<div class="field-error">${esc(e.message)}</div>`; }
  };
}

async function viewAdminAudit() {
  if (state.user.role !== 'admin') { location.hash = '#/home'; return; }
  const seq = ++viewSeq;
  setActiveNav('admin');
  const v = $('#view');
  v.innerHTML = `<h1>History of who did what</h1><p class="page-sub">Tamper-evident record of sign-ins, views, exports and changes.</p><div class="skeleton" style="height:240px"></div>`;
  try {
    const data = await api('/api/admin/audit?limit=150');
    if (seq !== viewSeq) return;
    v.innerHTML = `
      <div class="spread">
        <div><h1>History of who did what</h1><p class="page-sub">Every entry is hash-chained. Altering or deleting any past entry breaks verification.</p></div>
        <button class="btn btn-primary" id="verify-chain">Verify chain integrity</button>
      </div>
      <div id="verify-result"></div>
      <div class="card">
        <div class="table-wrap"><table class="data">
          <thead><tr><th>When</th><th>User</th><th>Action</th><th>Entity</th><th>Detail</th></tr></thead>
          <tbody>${data.rows.map(r => `
            <tr>
              <td class="small muted">${fmtDateTime(r.ts)}</td>
              <td class="small">${r.user_name ? esc(r.user_name) : '<span class="muted">system</span>'}<br><span class="muted">${esc(r.user_email || '')}</span></td>
              <td><span class="chip">${esc(r.action)}</span></td>
              <td class="small muted">${esc(r.entity_type || '')} ${r.entity_id ? '#' + esc(r.entity_id) : ''}</td>
              <td><div class="audit-detail" title="${esc(JSON.stringify(r.detail))}">${esc(JSON.stringify(r.detail))}</div></td>
            </tr>`).join('')}</tbody>
        </table></div>
        <p class="small muted" style="margin-top:10px">Showing latest ${data.rows.length} of ${num(data.total)} entries for your company.</p>
      </div>`;
    $('#verify-chain').onclick = async () => {
      const btn = $('#verify-chain');
      btn.disabled = true; btn.textContent = 'Verifying…';
      try {
        const r = await api('/api/admin/audit/verify', { method: 'POST', body: {} });
        $('#verify-result').innerHTML = `
          <div class="alert ${r.ok ? 'alert-good' : 'alert-error'}" role="status">
            <strong class="${r.ok ? 'chain-ok' : 'chain-bad'}">${r.ok ? '✓ CHAIN INTACT' : '✗ TAMPER DETECTED'}</strong> - ${esc(r.message)}
          </div>`;
      } catch (e) { toast(e.message, 'bad'); }
      btn.disabled = false; btn.textContent = 'Verify chain integrity';
    };
  } catch (e) { if (seq === viewSeq) v.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`; }
}

async function viewAdminSecurity() {
  if (state.user.role !== 'admin') { location.hash = '#/home'; return; }
  const seq = ++viewSeq;
  setActiveNav('admin');
  const v = $('#view');
  v.innerHTML = `<h1>Security &amp; settings</h1><div class="skeleton" style="height:240px"></div>`;
  try {
    const [sec, fx, backups, sess, reg] = await Promise.all([
      api('/api/admin/security'), api('/api/admin/fx'), api('/api/admin/backups'),
      api('/api/admin/security/sessions').catch(() => null),
      api('/api/admin/region').catch(() => null),
    ]);
    if (seq !== viewSeq) return;
    v.innerHTML = `
      <h1>Security &amp; settings</h1>
      <p class="page-sub">Company-level controls. Secrets never reach the browser.</p>

      <div class="card" id="security-checkup" style="margin-bottom:14px">
        <div class="card-title"><h2 style="margin:0">Security check-up</h2>
          <span class="small muted">${sec.checkup.filter(c => c.status === 'ok').length} of ${sec.checkup.length} controls are fine</span></div>
        <div class="table-wrap"><table class="data" id="checkup-table">
          <thead><tr><th style="width:34px"></th><th>Control</th><th>Where it stands</th><th>What it means</th></tr></thead>
          <tbody>${(sec.checkup || []).map(c => `
            <tr class="${c.status === 'warn' || c.status === 'fail' ? 'is-overdue' : ''}">
              <td>${c.status === 'ok' ? '<span class="badge badge-good">✓</span>'
                : c.status === 'warn' ? '<span class="badge badge-warn">!</span>'
                : c.status === 'fail' ? '<span class="badge badge-bad">✕</span>'
                : '<span class="badge badge-neutral">i</span>'}</td>
              <td><strong>${esc(c.label)}</strong></td>
              <td class="small">${esc(c.value)}</td>
              <td class="small muted">${esc(c.detail)}
                ${c.href ? ` <a href="${esc(c.href)}">open</a>` : ''}</td>
            </tr>`).join('')}</tbody>
        </table></div>
      </div>

      ${sess ? `
      <div class="card" id="sessions-card" style="margin-bottom:14px">
        <div class="card-title"><h2 style="margin:0">Active sessions &amp; devices</h2>
          <span class="small muted">${sess.summary.active} session(s) · ${sess.summary.people} person(s) · ${sess.summary.devices} kind(s) of device</span></div>
        <div class="table-wrap"><table class="data" id="sessions-table">
          <thead><tr><th>Who</th><th>Device</th><th>Address</th><th>Signed in</th><th>Idle</th><th></th></tr></thead>
          <tbody>${sess.sessions.length ? sess.sessions.map(x => `
            <tr>
              <td><strong>${esc(x.name)}</strong> ${x.current ? '<span class="badge badge-info">this device</span>' : ''}
                <br><span class="small muted">${esc(x.email)} · ${esc(roleLabel(x.role))}</span>
                ${x.mfaEnabled ? '' : '<br><span class="badge badge-warn">no second check</span>'}</td>
              <td class="small">${esc(x.device)}</td>
              <td class="small mono">${esc(x.ip)}</td>
              <td class="small muted">${fmtDateTime(x.signedInAt)}</td>
              <td class="small">${x.idleMinutes < 1 ? 'just now' : x.idleMinutes + ' min'}</td>
              <td><button class="btn btn-sm" data-revoke="${x.id}">Sign out</button></td>
            </tr>`).join('')
            : '<tr><td colspan="6" class="small muted">Nobody else is signed in.</td></tr>'}</tbody>
        </table></div>
        <ul class="small muted" style="padding-left:18px;line-height:1.7;margin:10px 0 0">
          ${(sess.notes || []).map(n => `<li>${esc(n)}</li>`).join('')}
        </ul>
      </div>` : `<div class="alert alert-warn" role="status">The sessions list could not be loaded. Nothing was changed.</div>`}

      <div class="grid grid-2">
        <div class="card">
          <h3>Session &amp; login</h3>
          <div class="table-wrap"><table class="data" style="font-size:13.5px">
            <tr><td class="muted">Idle timeout</td><td>${Math.round(sec.sessionIdleTimeoutSeconds / 60)} minutes</td></tr>
            <tr><td class="muted">Absolute session limit</td><td>${Math.round(sec.sessionAbsoluteTimeoutSeconds / 3600)} hours</td></tr>
            <tr><td class="muted">Login attempt limit</td><td>${sec.maxLoginAttempts} per ${Math.round(sec.loginLockoutSeconds / 60)} minutes (email &amp; IP)</td></tr>
            <tr><td class="muted">Password policy</td><td>${esc(sec.passwordPolicy)}</td></tr>
            <tr><td class="muted">Multi-factor</td><td>${esc(sec.mfa)}</td></tr>
          </table></div>
        </div>
        <div class="card">
          <h3>Protection posture</h3>
          <ul class="small" style="color:var(--ink-2);padding-left:18px;line-height:1.9">
            <li>${esc(sec.encryption)}</li>
            <li>${esc(sec.training)}</li>
            <li>Uploaded files validated (type, size, row count); text treated as data only.</li>
            <li>Exports restricted by role; every export is audited.</li>
            <li>Backups: VACUUM INTO snapshots; restore tested via <span class="code-inline">npm run restore-test</span>.</li>
          </ul>
        </div>

        <div class="card">
          <h3>Data retention</h3>
          <p class="small muted">Deleted data is deleted. This setting documents how long imported rows are kept.</p>
          <div class="row">
            <div class="field" style="margin:0"><label for="ret-days">Retention (days)</label>
              <input id="ret-days" type="number" min="30" value="${esc(sec.retentionDays)}" style="width:130px"></div>
            <button class="btn btn-primary btn-sm" id="save-ret" style="margin-top:22px">Save</button>
          </div>
        </div>

        <div class="card">
          <h3>Backups</h3>
          <p class="small muted">Create an encrypted-volume snapshot of the database now.</p>
          <button class="btn btn-sm" id="do-backup">Create backup</button>
          <a class="btn btn-sm" id="export-db" href="/api/admin/export" download>Download a copy of everything</a>
          <p class="small muted" style="margin-top:8px">The download is the whole database in one file (SQLite), made while the app keeps running. If this deployment ever loses its storage — the demo keeps it in temporary space — that file is your copy. It contains every record, so treat it like the database itself.</p>
          <div style="margin-top:10px">
            ${backups.backups.length ? `<ul class="small mono" style="padding-left:18px">${backups.backups.slice(0, 5).map(b =>
              `<li>${esc(b.filename)} · ${(b.sizeBytes / 1024).toFixed(0)} KB · ${fmtDateTime(b.createdAt)}</li>`).join('')}</ul>`
              : '<span class="small muted">No backups yet.</span>'}
          </div>
        </div>

        ${reg ? `
        <div class="card" id="region-card" style="grid-column:1/-1">
          <div class="card-title"><h3 style="margin:0">Where this deployment runs</h3>
            <span class="badge badge-neutral">${esc(reg.hosting.regionLabel)}</span></div>
          <p class="small"><strong>${esc(reg.hosting.platform)}</strong> · database: <code class="small">${esc(reg.hosting.databasePath)}</code>
            ${reg.hosting.durable ? '' : '<span class="badge badge-warn">not durable</span>'}</p>
          <p class="small muted">${esc(reg.hosting.note)}</p>
          ${reg.hosting.durable ? '' : `
          <div class="card" style="border-color:var(--warn);margin:10px 0">
            <strong>On this deployment your records are temporary.</strong>
            <p class="small" style="margin:6px 0 0">Everything works — cases, uploads, connectors, comments — but the
              instance that holds them is recycled, and then it re-seeds itself with the sample data.
              Nothing you typed is "lost" by the app; it is held in storage that is not kept.
              Download a copy before you finish, or run this on a host with a real disk (see the options below).</p>
            <p class="small" style="margin:8px 0 0"><a class="btn btn-sm" href="/api/admin/export" download>Download a copy of everything</a></p>
          </div>`}
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Option</th><th>What it means</th><th>What it costs you</th></tr></thead>
            <tbody>${reg.options.map(o => `<tr>
              <td><strong>${esc(o.title)}</strong></td><td class="small">${esc(o.effect)}</td><td class="small muted">${esc(o.tradeOff)}</td>
            </tr>`).join('')}</tbody></table></div>
          <p class="small" style="margin-top:10px"><strong>Not offered:</strong></p>
          <ul class="small muted" style="margin:0 0 0 18px">${reg.notOffered.map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          <p class="small muted" style="margin-top:8px">${esc(reg.honesty)}</p>
        </div>` : ''}

        <div class="card" style="grid-column:1/-1">
          <div class="card-title"><h3 style="margin:0">FX rates <span class="badge badge-sample">sample reference data</span></h3>
            <span class="small muted">Base: ${esc(fx.base)} · used only to add multi-currency totals</span></div>
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Currency</th><th>Rate to ${esc(fx.base)}</th><th>As of</th><th></th></tr></thead>
            <tbody>${fx.rates.map(r => `
              <tr>
                <td><strong>${esc(r.currency)}</strong></td>
                <td><input data-ccy="${esc(r.currency)}" data-kind="rate" type="number" step="0.01" value="${r.rate_to_base}" aria-label="Rate to ${esc(fx.base)} for ${esc(r.currency)}" style="width:130px"></td>
                <td><input data-ccy="${esc(r.currency)}" data-kind="asOf" type="date" value="${esc(r.as_of)}" aria-label="Rate date for ${esc(r.currency)}" style="width:150px"></td>
                <td><button class="btn btn-sm" data-fx="${esc(r.currency)}">Update</button></td>
              </tr>`).join('')}</tbody>
          </table></div>
          <p class="small muted" style="margin-top:8px">These are SAMPLE rates with a date - not market quotes. Conversions on dashboards always show this note.</p>
        </div>
      </div>`;

    $$('[data-revoke]').forEach(b => b.onclick = async () => {
      b.disabled = true;
      try {
        const r = await api(`/api/admin/security/sessions/${b.dataset.revoke}/revoke`, { method: 'POST', body: {} });
        toast(r.message, 'ok', 6000);
        if (b.closest('tr').querySelector('.badge-info')) { setTimeout(() => location.reload(), 900); return; }
        viewAdminSecurity();
      } catch (e) { toast(e.message, 'bad'); b.disabled = false; }
    });
    $('#save-ret').onclick = async () => {
      try {
        const r = await api('/api/admin/security', { method: 'PUT', body: { retentionDays: $('#ret-days').value } });
        toast(r.message, 'good');
      } catch (e) { toast(e.message, 'bad'); }
    };
    $('#do-backup').onclick = async () => {
      try {
        const r = await api('/api/admin/backups', { method: 'POST', body: {} });
        toast(r.message, 'good', 7000); viewAdminSecurity();
      } catch (e) { toast(e.message, 'bad'); }
    };
    $$('[data-fx]').forEach(b => b.onclick = async () => {
      const ccy = b.dataset.fx;
      const rate = $(`input[data-ccy="${ccy}"][data-kind="rate"]`).value;
      const asOf = $(`input[data-ccy="${ccy}"][data-kind="asOf"]`).value;
      try {
        const r = await api('/api/admin/fx/' + ccy, { method: 'PUT', body: { rate: Number(rate), asOf } });
        toast(r.message, 'good');
      } catch (e) { toast(e.message, 'bad'); }
    });
  } catch (e) { if (seq === viewSeq) v.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`; }
}


/* ---------------- Admin: editable case access table ---------------- */
const MATRIX_LEVEL_WORDS = {
  none: '—', view: 'View', view_own: 'View (own unit)', edit: 'Edit', edit_own: 'Edit own tasks',
  propose: 'Propose', approve: 'Approve', expected: 'Enter expected values', sign: 'View + Sign',
  confirm_own: 'Confirm own (needs proof)', export: 'View / Export', owner: 'Owner', view_all: 'View all',
};
async function viewAdminMatrix() {
  if (state.user.role !== 'admin') { location.hash = '#/cases'; return; }
  const seq = ++viewSeq;
  setActiveNav('admin');
  const v = $('#view');
  v.innerHTML = `<h1>Who can see and do what</h1>
    <p class="page-sub">The access table for cases. Every cell is enforced on the server — changing it here changes what the server allows from the next request.</p>
    <div class="skeleton" style="height:300px"></div>`;
  try {
    const data = await api('/api/cases/matrix');
    if (seq !== viewSeq) return;
    const roles = ['admin', 'analyst', 'executive', 'department'];
    const levels = data.levels;
    v.innerHTML = `
      <div class="spread">
        <div><h1>Who can see and do what</h1>
        <p class="page-sub">Tabs down the side, case roles across the top. “None” hides the tab; the server refuses it either way.</p></div>
        <button class="btn btn-primary" id="mx-save">Save access table</button>
      </div>
      <div id="mx-msg"></div>
      <div class="card">
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Tab</th>${roles.map(r => `<th>${esc(roleLabel(r))}</th>`).join('')}</tr></thead>
          <tbody>${data.tabs.map(t => `
            <tr><td><strong>${esc({ overview: 'Overview', data: 'Data', findings: 'Findings', analysis: 'Analysis / Forecast', actions: 'Actions', ledger: 'Decision Ledger', team: 'Team / Settings', activity: 'Activity log', report: 'Report / Export' }[t] || t)}</strong></td>
              ${roles.map(r => `
                <td><select data-tab="${t}" data-role="${r}" aria-label="${esc(t)} for ${esc(r)}">
                  ${levels.map(l => `<option value="${l}" ${((data.effective[t] || {})[r] || 'none') === l ? 'selected' : ''}>${esc(MATRIX_LEVEL_WORDS[l] || l)}</option>`).join('')}
                </select></td>`).join('')}</tr>`).join('')}</tbody>
        </table></div>
        <p class="small muted" style="margin-top:10px">Notes: an Admin cannot approve money actions on a case unless also on that team as Executive. Analysts enter expected values only. Department users confirm money received with proof, and a second person verifies. Nobody approves their own proposal.</p>
      </div>`;
    $('#mx-save').onclick = async () => {
      const cells = {};
      $$('select[data-tab]').forEach(sel => {
        const t = sel.dataset.tab; const r = sel.dataset.role;
        cells[t] = cells[t] || {};
        cells[t][r] = sel.value;
      });
      try {
        const res = await api('/api/cases/matrix', { method: 'PUT', body: { cells } });
        $('#mx-msg').innerHTML = `<div class="alert alert-good" role="status">${esc(res.message)}</div>`;
        toast('Access table saved.', 'good');
      } catch (e) {
        $('#mx-msg').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
      }
    };
  } catch (e) {
    if (seq === viewSeq) v.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
  }
}

/* ---------------- Settings hub ---------------- */
function viewSettings() {
  const seq = ++viewSeq;
  setActiveNav('settings');
  const v = $('#view');
  const u = state.user || {};
  const theme = document.documentElement.getAttribute('data-theme') || 'light';
  v.innerHTML = `
    <h1>Settings</h1>
    <p class="page-sub">Profile, appearance, notifications, privacy and help — in one place.</p>
    <div class="grid grid-2 section">
      <div class="card"><h2>Profile &amp; security</h2>
        <p class="small muted">Password, extra sign-in check, active devices and sign-ins.</p>
        <a class="btn btn-primary btn-sm" href="#/profile">Open profile</a></div>
      <div class="card"><h2>Appearance and accessibility</h2>
        <div class="field"><label for="set-theme">Theme</label>
          <select id="set-theme"><option value="light">Light</option><option value="dark">Dark</option><option value="contrast">High contrast</option></select></div>
        <p class="small muted">Light, dark and high-contrast modes. Your system “reduce motion” setting is respected automatically. Stored on this device.</p></div>
      <div class="card"><h2>Notifications</h2>
        <label class="issue-check"><input type="checkbox" id="notif-inapp" checked> In-app alerts (handoffs, approvals waiting on me)</label><br>
        <label class="issue-check" style="margin-top:8px"><input type="checkbox" id="notif-email"> Email digests (sample mode logs emails, never sends them)</label>
        <p class="small muted">Stored on this device in sample mode.</p></div>
      <div class="card"><h2>Language and currency</h2>
        <div class="field" style="margin:0 0 10px"><label for="set-lang">Language</label>
          <select id="set-lang">
            <option value="en" ${(u.language || 'en') === 'en' ? 'selected' : ''}>English</option>
            <option value="fr" ${(u.language || 'en') === 'fr' ? 'selected' : ''}>Français (French)</option>
          </select></div>
        <p class="small muted" id="lang-note">The menu, buttons and the sign-in screens are translated. Long reports and findings are still English — the screen that matters (a figure and where it came from) is translated, the paragraphs around it are not yet. Your choice is saved to your account, so it follows you to another device.</p>
        <p class="small muted">Currency: ${esc(u.baseCurrency || 'NGN')} — set per company, every figure shows it.</p></div>
      <div class="card"><h2>Privacy and data</h2>
        <p class="small muted">Only the data the app needs is collected. Sample mode never uses real customer data. Ask your Admin to delete data on request — retention settings live under Admin → Security.</p>
        <a class="btn btn-sm" href="#/admin/security">Security &amp; retention (Admin)</a></div>
      <div class="card"><h2>Team and access</h2>
        <p class="small muted">Who can see and do what — users, case teams and the access table.</p>
        <a class="btn btn-sm" href="#/admin/users">Manage users</a>
        <a class="btn btn-sm" href="#/admin/matrix">Access table</a>
        ${u.role === 'admin' || u.role === 'analyst' ? '<a class="btn btn-sm" href="#/admin/connections">Connections &amp; SSO</a>' : ''}</div>
      <div class="card"><h2>Help and support</h2>
        <p class="small muted">A short guide, keyboard shortcuts and who to ask.</p>
        <button class="btn btn-sm" id="set-help">Open the guide</button></div>
      <div class="card"><h2>Security checkup</h2>
        <p class="small muted">Score and simple fixes for your account and workspace.</p>
        <a class="btn btn-sm" href="#/profile">My security</a>
        ${u.role === 'admin' ? '<a class="btn btn-sm" href="#/admin/security">Workspace security</a>' : ''}</div>
    </div>`;
  if (seq !== viewSeq) return;
  $('#set-theme').value = theme;
  $('#set-theme').onchange = (e) => {
    document.documentElement.setAttribute('data-theme', e.target.value);
    try { localStorage.setItem('dl-theme', e.target.value); } catch (err) { /* private mode */ }
  };
  // Language: saved to the account (PATCH /api/auth/preferences) and applied to
  // the chrome immediately. Body text stays English — the note says so.
  const langSel = $('#set-lang');
  if (langSel) {
    langSel.onchange = async (e) => {
      const lang = e.target.value;
      window.__I18N.setLang(lang);
      try {
        await api('/api/auth/preferences', { method: 'PATCH', body: { language: lang } });
        state.user.language = lang;
        toast(lang === 'fr' ? 'Langue enregistrée.' : 'Language saved.', 'ok');
      } catch (err) { toast(err.message, 'bad'); }
      applyI18nChrome();
    };
  }
  $('#set-help').onclick = openHelp;
  try {
    const prefs = JSON.parse(localStorage.getItem('dl-notif') || '{"inapp":true,"email":false}');
    $('#notif-inapp').checked = !!prefs.inapp;
    $('#notif-email').checked = !!prefs.email;
    const save = () => {
      try { localStorage.setItem('dl-notif', JSON.stringify({ inapp: $('#notif-inapp').checked, email: $('#notif-email').checked })); } catch (e) {}
    };
    $('#notif-inapp').onchange = save;
    $('#notif-email').onchange = save;
  } catch (e) { /* ignore */ }
}

/* ============================================================
   SEARCH
   ============================================================ */
function openSearch() {
  $('#search-overlay').hidden = false;
  $('#search-input').value = '';
  $('#search-results').innerHTML = recentHtml() + `<div class="search-hint">Type at least 2 characters. Try “dashboard”, “upload”, a dataset name…</div>`;
  wireRecent();
  $('#search-input').focus();
}
function closeSearch() { $('#search-overlay').hidden = true; }

let searchTimer = null;
function wireSearch() {
  $('#search-trigger').onclick = openSearch;
  $('#search-close').onclick = closeSearch;
  $('#search-overlay').onclick = (e) => { if (e.target.id === 'search-overlay') closeSearch(); };
  $('#search-input').oninput = () => {
    clearTimeout(searchTimer);
    const q = $('#search-input').value.trim();
    if (q.length < 2) {
      $('#search-results').innerHTML = recentHtml() + `<div class="search-hint">Type at least 2 characters.</div>`;
      wireRecent();
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const r = await api('/api/search?q=' + encodeURIComponent(q));
        $('#search-results').innerHTML = r.results.length
          ? r.results.map((x, i) => `<button class="search-item" data-i="${i}" role="option">
              <strong>${esc(x.title)}</strong><span>${esc(x.subtitle || x.type)}${x.type === 'page' ? '' : ' · ' + x.type}</span></button>`).join('')
          : `<div class="search-hint">No matches for “${esc(q)}”.</div>`;
        $$('.search-item').forEach(b => b.onclick = () => {
          const x = r.results[Number(b.dataset.i)];
          closeSearch();
          location.hash = x.href;
        });
      } catch (e) { /* silent */ }
    }, 220);
  };
}

/* ---------------- plain-language tips, theme, help, recently opened ---------------- */
const MEANING = {
  'revenue': 'Money coming in from sales before any costs.',
  'receivables': 'Money customers owe us — invoices sent but not yet paid.',
  'money customers owe us': 'Money customers owe us — invoices sent but not yet paid.',
  'money customers owe us (year on year)': 'How much more (or less) customers owe than last year.',
  'contract assets': 'Work done but not yet billed.',
  'work done but not yet billed': 'We have done the work but have not raised the invoice yet.',
  'money we may not get back': 'The part of what customers owe that we might never collect.',
  'impairment': 'Money we may not get back.',
  'expected credit loss': 'Money we may not get back.',
  'outstanding': 'Invoiced amount not yet matched to a payment.',
  'overdue': 'Past its due date and still unpaid.',
  'days sales outstanding': 'How many days of sales are stuck as money customers owe us.',
  'leverage': 'How much the company owes compared with what shareholders own.',
  'cash from operations': 'Cash actually generated by day-to-day business.',
  'operating cash flow': 'Cash actually generated by day-to-day business.',
  'money at risk': 'Money we may be losing — found from data, not proven, not recovered.',
  'money at risk (all entities)': 'Money we may be losing — found from data, not proven, not recovered.',
  'found': 'Money we may be losing. Identified from data — not proven, not recovered.',
  'approved': 'Money actions a manager has approved to pursue.',
  'received': 'Cash actually confirmed as received, with proof and a second check.',
  'expected value': 'What we expect to recover if the action works. Not cash yet.',
  'risk score': 'A 0–100 worry score from the uploaded figures. Higher = look sooner.',
  'collection rate': 'Share of invoiced money that has been paid.',
  'provision for bad debts': 'Money we may not get back, set aside as a cushion.',
  'something unusual': 'A pattern that differs from what we usually see.',
  'anomaly': 'Something unusual.',
  'decision ledger': 'The tamper-proof list of who decided what, and why.',
  'money we may be losing': 'Found from data — not proven and not recovered.',
  'days sales outstanding (dso)': 'How many days of sales are stuck as money customers owe us.',
};
function armTips() {
  $$('.kpi').forEach(k => {
    if (k.dataset.tipArmed) return;
    const lbl = k.querySelector('.kpi-label');
    const tip = lbl ? MEANING[lbl.textContent.trim().toLowerCase()] : null;
    if (tip) {
      k.dataset.tip = tip;
      k.setAttribute('aria-label', 'What does this mean? ' + tip);
      k.tabIndex = 0;
    }
    k.dataset.tipArmed = '1';
  });
}
const THEMES = ['light', 'dark', 'contrast'];
function cycleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') || 'light';
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('dl-theme', next); } catch (e) { /* private mode */ }
  toast('Theme: ' + (next === 'contrast' ? 'high contrast' : next), '', 1800);
}
function openHelp() {
  openModal(`<h2 id="modal-title">How this app works</h2>
    <div class="small" style="color:var(--ink-2);line-height:1.7">
      <p style="margin-top:0"><strong>Cases first.</strong> Every job starts from the case list. A case is one question — for example “Work done but not yet billed”. Open a case to see its data, findings, actions and history in one place.</p>
      <p><strong>Your view is built for your job.</strong> Same case, same numbers — only what you see changes with your role. A banner always says which role you are viewing as, and what is hidden.</p>
      <p><strong>Plain words.</strong> Hover or focus any headline figure for a one-line “What does this mean?” explanation. Money customers owe us = receivables. Work done but not yet billed = contract assets.</p>
      <p><strong>Three money numbers stay separate:</strong> “found” (money we may be losing), “approved” (a manager agreed to act) and “received” (cash confirmed with proof). Nothing is counted as received until a second person verifies it.</p>
      <p><strong>Keyboard:</strong> <span class="code-inline">/</span> search · <span class="code-inline">?</span> this help · <span class="code-inline">Esc</span> close.</p>
      <p><strong>Stuck?</strong> Ask your case Admin — in the sample team that is Ada. Sample mode uses public-report figures only, never real customer data.</p>
    </div>`, { wide: true });
}
function recentLabel(h) {
  const known = { '#/cases': 'Cases', '#/home': 'Overview', '#/findings': 'Findings', '#/actions': 'Actions',
    '#/reports': 'Reports', '#/settings': 'Settings', '#/profile': 'Profile & security',
    '#/screening': 'Company screening', '#/ask': 'Ask', '#/alerts': 'Alerts', '#/forecast': 'Forecast',
    '#/portfolio': 'Portfolio' };
  if (known[h]) return known[h];
  if (h.startsWith('#/cases/')) return 'Case workspace';
  if (h.startsWith('#/dashboards/')) return 'Dashboard';
  return h;
}
function recentList() {
  try { return JSON.parse(localStorage.getItem('dl-recent') || '[]').slice(0, 5); }
  catch (e) { return []; }
}
function recentHtml() {
  const list = recentList();
  if (!list.length) return '';
  return '<div class="search-hint">Recently opened</div>' + list.map((x, i) =>
    `<button class="search-item" data-recent="${i}" role="option"><strong>${esc(recentLabel(x.h))}</strong><span>${esc(x.h)}</span></button>`).join('');
}
function pushRecent() {
  const h = location.hash;
  if (!h || h.startsWith('#/login')) return;
  try {
    const list = JSON.parse(localStorage.getItem('dl-recent') || '[]').filter(x => x.h !== h);
    list.unshift({ h, t: Date.now() });
    localStorage.setItem('dl-recent', JSON.stringify(list.slice(0, 8)));
  } catch (e) { /* ignore */ }
}
function wireRecent() {
  $$('#search-results [data-recent]').forEach(b => b.onclick = () => {
    const x = recentList()[Number(b.dataset.recent)];
    closeSearch();
    if (x) location.hash = x.h;
  });
}

/* ============================================================
   GLOBAL CHROME
   ============================================================ */
function wireChrome() {
  $('#nav-toggle').onclick = () => {
    const sb = $('#sidebar');
    const open = sb.classList.toggle('open');
    $('#nav-toggle').setAttribute('aria-expanded', open);
  };
  $('#user-btn').onclick = (e) => {
    e.stopPropagation();
    const m = $('#user-menu');
    m.hidden = !m.hidden;
    $('#user-btn').setAttribute('aria-expanded', !m.hidden);
  };
  document.addEventListener('click', () => {
    $('#user-menu').hidden = true;
    $('#user-btn').setAttribute('aria-expanded', 'false');
  });
  $('#menu-logout').onclick = logout;
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = ['input', 'textarea', 'select'].includes(tag);
    if (e.key === '/' && !typing && $('#search-overlay').hidden) { e.preventDefault(); openSearch(); }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); }
  });
  $('#theme-toggle').onclick = cycleTheme;
  $('#help-btn').onclick = openHelp;
  $('#more-sheet-btn').onclick = (e) => {
    e.stopPropagation();
    const s = $('#more-sheet');
    s.hidden = !s.hidden;
    $('#more-sheet-btn').setAttribute('aria-expanded', !s.hidden);
  };
  document.addEventListener('click', () => {
    $('#more-sheet').hidden = true;
    $('#more-sheet-btn').setAttribute('aria-expanded', 'false');
  });
  $('#more-logout').onclick = logout;
  $('#menu-switch-user').onclick = () => window.CasesUI && CasesUI.switchUser();
  wireNavGroups();
  wireNotifications();
  try {
    if (localStorage.getItem('dl-nav-collapsed') === '1') {
      $('#app-root').classList.add('nav-collapsed');
      $('#sidebar-collapse').textContent = '»';
      $('#sidebar-collapse').setAttribute('aria-label', 'Expand sidebar');
    }
  } catch (e) { /* private mode */ }
  window.addEventListener('offline', () => { $('#offline-banner').hidden = false; });
  window.addEventListener('online', () => { $('#offline-banner').hidden = true; toast('Back online.', 'good'); });
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (e.key === '?' && !['input', 'textarea', 'select'].includes(tag)) { e.preventDefault(); openHelp(); }
  });
  // Plain-language tips on every headline figure, armed as views render.
  new MutationObserver(() => armTips()).observe($('#view'), { childList: true, subtree: true });
  wireSearch();
}

/* ============================================================
   BOOT
   ============================================================ */
async function boot() {
  wireChrome();
  const h = location.hash;
  // hash-driven auth screens first
  if (h.startsWith('#/forgot')) return showForgot();
  if (h.startsWith('#/reset')) {
    const token = (h.split('token=')[1] || '').split('&')[0];
    return showReset(token);
  }
  try {
    const me = await api('/api/auth/me', { silent401: true });
    enterApp(me.user, me);
  } catch (e) {
    // No session (or it ended): a first-time visitor lands on the public
    // welcome page — the app never opens straight onto the login screen.
    routeUnauth(h);
  }
}


/* ---------------- Public layer: welcome, guest sample, invites ---------- */
let authScreen = null; // last unauth screen shown (hashchange re-render guard)

function setAuthChrome() {
  const root = $('#auth-root');
  setAppChrome(false);
  root.hidden = false;
  $('#app-root').hidden = true;
  return root;
}

function welcomeControls(withSignIn) {
  const T = (k) => window.__I18N.t(k);
  const cur = document.documentElement.getAttribute('data-theme') || 'light';
  const langs = window.__I18N.languages().map(l =>
    `<option value="${l.id}" ${window.__I18N.lang === l.id ? 'selected' : ''}>${esc(l.label)}</option>`).join('');
  return `<div class="welcome-controls">
    <label class="wch-label" for="w-lang">${esc(T('welcome.langLabel'))}</label>
    <select id="w-lang" class="wch-select" aria-label="${esc(T('welcome.langLabel'))}">${langs}</select>
    <label class="wch-label" for="w-theme">${esc(T('welcome.themeLabel'))}</label>
    <select id="w-theme" class="wch-select" aria-label="${esc(T('welcome.themeLabel'))}">
      <option value="light" ${cur === 'light' ? 'selected' : ''}>${esc(T('welcome.themeLight'))}</option>
      <option value="dark" ${cur === 'dark' ? 'selected' : ''}>${esc(T('welcome.themeDark'))}</option>
      <option value="contrast" ${cur === 'contrast' ? 'selected' : ''}>${esc(T('welcome.themeContrast'))}</option>
    </select>
    <a class="btn btn-ghost-gold btn-sm" href="#/login">${esc(T('login.login'))}</a>
    <a class="btn btn-gold btn-sm" href="#/signup">${esc(T('login.signup'))}</a>
  </div>`;
}

function wireWelcomeChrome(rerender) {
  const th = $('#w-theme');
  if (th) th.onchange = (e) => {
    document.documentElement.setAttribute('data-theme', e.target.value);
    try { localStorage.setItem('dl-theme', e.target.value); } catch (err) { /* private mode */ }
  };
  const lg = $('#w-lang');
  if (lg) lg.onchange = (e) => { window.__I18N.setLang(e.target.value); rerender(); };
  document.querySelectorAll('[data-scroll]').forEach((a) => {
    a.onclick = (e) => {
      e.preventDefault();
      const el = document.getElementById(a.getAttribute('data-scroll'));
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };
  });
}

function welcomeFooter() {
  const T = (k) => window.__I18N.t(k);
  return `<footer class="welcome-foot">
    <button class="linkish" id="w-help">${esc(T('welcome.help'))}</button>
    <button class="linkish" id="w-contact">${esc(T('welcome.contact'))}</button>
    <button class="linkish" id="w-legal">${esc(T('welcome.legal'))}</button>
    <span class="small muted">© ${new Date().getFullYear()} Decision Layer — sample deployment</span>
  </footer>`;
}

function wireWelcomeFooter() {
  const T = (k) => window.__I18N.t(k);
  const help = $('#w-help');
  if (help) help.onclick = () => {
    const el = document.querySelector('#how');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
  };
  const contact = $('#w-contact');
  if (contact) contact.onclick = () => {
    const m = openModal(`<h2 id="modal-title">${esc(T('welcome.contact'))}</h2>
      <p class="small">In this sample deployment there is no support desk yet. The person who set up your
      workspace — your Admin — is your contact. A production deployment would list a real support address here.</p>
      <div class="modal-actions"><button class="btn btn-primary" id="wc-close">Close</button></div>`);
    $('#wc-close').onclick = closeModal;
  };
  const legal = $('#w-legal');
  if (legal) legal.onclick = () => {
    const m = openModal(`<h2 id="modal-title">${esc(T('welcome.legal'))}</h2>
      <p class="small">Sample deployment. The three cases are built from public annual reports and are
      labelled SAMPLE — they are not verified findings and accuse no one. No real customer data is stored
      here. Nothing in this app trains an AI model on your data. Every action is recorded in a history
      that cannot be quietly changed.</p>
      <div class="modal-actions"><button class="btn btn-primary" id="wl-close">Close</button></div>`);
    $('#wl-close').onclick = closeModal;
  };
}

const SEV_W = { critical: 'badge-bad', high: 'badge-bad', medium: 'badge-warn', low: 'badge-neutral' };

function sampleCardsHtml(cases, T, { withMoney = true } = {}) {
  return cases.map(c => `
    <a class="w-case" href="#/sample/${c.id}">
      <div class="w-case-top">
        <span class="badge badge-sample">SAMPLE</span>
        <span class="badge badge-neutral">${esc(c.stage)}</span>
        <span class="badge ${SEV_W[c.severity] || 'badge-neutral'}">${esc(c.severity)}</span>
      </div>
      <h3>${esc(c.name)}</h3>
      <p class="small">${esc(String(c.summary || '').slice(0, 180))}${String(c.summary || '').length > 180 ? '…' : ''}</p>
      ${withMoney ? `<p class="w-case-money">
        <strong>${money(c.found)}</strong>
        <span>${esc(T('sample.foundHint'))}</span></p>` : ''}
      <p class="small muted">${esc(T('sample.source'))} — ${esc(c.sampleLabel || '')}</p>
      <span class="w-case-more">View full case details →</span>
    </a>`).join('');
}

async function fetchSampleCases() {
  const data = await api('/api/sample-cases', { silent401: true });
  return data && Array.isArray(data.cases) ? data.cases : [];
}

async function showWelcome() {
  authScreen = 'welcome';
  const T = (k) => window.__I18N.t(k);
  const root = setAuthChrome();
  root.innerHTML = `
  <div class="welcome">
    <header class="welcome-head">
      <div class="brand">
        <span class="brand-mark"><svg width="24" height="24" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d7a5a"/><path d="M8 21h4v3H8zm6-6h4v9h-4zm6-6h4v15h-4z" fill="#fff"/></svg></span>
        <span class="brand-name">${esc(T('app.name'))}</span>
      </div>
      <nav class="welcome-nav" aria-label="Product">
        <a href="#how" data-scroll="how">${esc(T('welcome.navProduct'))}</a>
        <a href="#capabilities" data-scroll="capabilities">${esc(T('welcome.navSolutions'))}</a>
        <a href="#trust" data-scroll="trust">${esc(T('welcome.navAbout'))}</a>
      </nav>
      ${welcomeControls(false)}
    </header>
    <main class="welcome-main">
      <section class="welcome-hero">
        <div class="hero-grid">
          <div class="hero-copy">
            <h1>${esc(T('welcome.promise'))}</h1>
            <p class="welcome-sub">${esc(T('welcome.sub'))}</p>
            <div class="welcome-cta">
              <a class="btn btn-gold btn-lg" href="#/sample">${esc(T('welcome.sampleCta'))}</a>
              <a class="btn btn-ghost-gold btn-lg" href="#/login">${esc(T('welcome.signin'))}</a>
            </div>
            <a class="welcome-invite" href="#/invite">${esc(T('login.invite'))}</a>
          </div>
          <div class="hero-visual">
            <img src="/img/hero-gold.jpg" width="560" height="420" loading="eager"
              alt="Illustration: gold dashboard cards floating above an open hand">
            <span class="sparkle sp1" aria-hidden="true">✦</span>
            <span class="sparkle sp2" aria-hidden="true">✦</span>
            <div class="stat-pill"><strong id="w-stat-num">—</strong>
              <span>${esc(T('welcome.statLabel'))}</span></div>
          </div>
        </div>
      </section>

      <section class="welcome-section" id="how">
        <h2>${esc(T('welcome.how'))}</h2>
        <div class="welcome-steps">
          <div class="welcome-step"><span class="welcome-num" aria-hidden="true">01</span>
            <h3>${esc(T('welcome.step1t'))}</h3><p>${esc(T('welcome.step1d'))}</p></div>
          <div class="welcome-step"><span class="welcome-num" aria-hidden="true">02</span>
            <h3>${esc(T('welcome.step2t'))}</h3><p>${esc(T('welcome.step2d'))}</p></div>
          <div class="welcome-step"><span class="welcome-num" aria-hidden="true">03</span>
            <h3>${esc(T('welcome.step3t'))}</h3><p>${esc(T('welcome.step3d'))}</p></div>
        </div>
      </section>

      <section class="welcome-section" id="capabilities">
        <h2>${esc(T('welcome.capTitle'))}</h2>
        <div class="cap-grid">
          <div class="cap-card">
            <h3>${esc(T('welcome.cap1t'))}</h3><p>${esc(T('welcome.cap1d'))}</p></div>
          <div class="cap-card">
            <h3>${esc(T('welcome.cap2t'))}</h3><p>${esc(T('welcome.cap2d'))}</p></div>
          <div class="cap-card">
            <h3>${esc(T('welcome.cap3t'))}</h3><p>${esc(T('welcome.cap3d'))}</p></div>
          <div class="cap-card">
            <h3>${esc(T('welcome.cap4t'))}</h3><p>${esc(T('welcome.cap4d'))}</p></div>
        </div>
      </section>

      <section class="welcome-section">
        <h2>${esc(T('welcome.audience'))}</h2>
        <div class="welcome-audience">
          <span class="w-chip">💳 ${esc(T('welcome.audience finance'))}</span>
          <span class="w-chip">🧾 ${esc(T('welcome.audience sales'))}</span>
          <span class="w-chip">⚙️ ${esc(T('welcome.audience ops'))}</span>
          <span class="w-chip">📈 ${esc(T('welcome.audience exec'))}</span>
        </div>
      </section>

      <section class="welcome-section">
        <h2>${esc(T('welcome.samples'))}</h2>
        <p class="small muted" style="margin-top:-6px">${esc(T('welcome.samplesSub'))}</p>
        <div class="welcome-samples" id="w-samples">
          <div class="skeleton" style="height:170px;border-radius:12px"></div>
          <div class="skeleton" style="height:170px;border-radius:12px"></div>
          <div class="skeleton" style="height:170px;border-radius:12px"></div>
        </div>
      </section>

      <section class="welcome-trust" id="trust">
        <h2>${esc(T('welcome.trust'))}</h2>
        <ul>
          <li>🛡 ${esc(T('welcome.trust1'))}</li>
          <li>📜 ${esc(T('welcome.trust2'))}</li>
          <li>✅ ${esc(T('welcome.trust3'))}</li>
        </ul>
      </section>

      <section class="welcome-section welcome-close">
        <h2>${esc(T('welcome.closeTitle'))}</h2>
        <p class="welcome-sub">${esc(T('welcome.closeSub'))}</p>
        <div class="welcome-cta" style="justify-content:center">
          <a class="btn btn-gold btn-lg" href="#/signup">${esc(T('login.signup'))}</a>
          <a class="btn btn-ghost-gold btn-lg" href="#/login">${esc(T('login.login'))}</a>
        </div>
      </section>
    </main>
    ${welcomeFooter()}
  </div>`;
  wireWelcomeChrome(() => showWelcome());
  wireWelcomeFooter();
  try {
    const cases = await fetchSampleCases();
    if (authScreen !== 'welcome') return;
    const box = $('#w-samples');
    if (box) box.innerHTML = cases.length
      ? sampleCardsHtml(cases, T)
      : `<p class="small muted">${esc(T('welcome.samplesSub'))}</p>`;
    const stat = $('#w-stat-num');
    if (stat) stat.textContent = String(cases.length);
  } catch (e) {
    const box = $('#w-samples');
    if (box && authScreen === 'welcome') {
      box.innerHTML = `<div class="alert alert-warn" role="status">The sample preview is unavailable right now.
        Try again in a moment, or sign in if you have an account.</div>`;
    }
  }
}

async function showSamplePage() {
  authScreen = 'sample';
  const T = (k) => window.__I18N.t(k);
  const root = setAuthChrome();
  root.innerHTML = `
  <div class="welcome">
    <header class="welcome-head">
      <div class="brand">
        <span class="brand-mark"><svg width="24" height="24" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d7a5a"/><path d="M8 21h4v3H8zm6-6h4v9h-4zm6-6h4v15h-4z" fill="#fff"/></svg></span>
        <span class="brand-name">${esc(T('app.name'))}</span>
      </div>
      ${welcomeControls(true)}
    </header>
    <main class="welcome-main">
      <a class="small" href="#/">← ${esc(T('sample.back'))}</a>
      <h1 class="welcome-h1">${esc(T('sample.title'))}</h1>
      <p class="welcome-sub">${esc(T('sample.sub'))}</p>
      <div class="alert alert-warn" role="status">SAMPLE: based on public company reports, not verified findings.</div>
      <div class="welcome-samples" id="w-samples">
        <div class="skeleton" style="height:170px;border-radius:12px"></div>
        <div class="skeleton" style="height:170px;border-radius:12px"></div>
        <div class="skeleton" style="height:170px;border-radius:12px"></div>
      </div>
      <div class="welcome-cta" style="justify-content:center">
        <a class="btn btn-primary btn-lg" href="#/login">${esc(T('sample.signinCta'))}</a>
      </div>
    </main>
    ${welcomeFooter()}
  </div>`;
  wireWelcomeChrome(() => showSamplePage());
  wireWelcomeFooter();
  try {
    const cases = await fetchSampleCases();
    if (authScreen !== 'sample') return;
    const box = $('#w-samples');
    if (box) box.innerHTML = cases.length
      ? sampleCardsHtml(cases, T)
      : `<div class="alert alert-warn">No sample cases are loaded on this deployment. Run <code>npm run seed</code> first.</div>`;
  } catch (e) {
    const box = $('#w-samples');
    if (box && authScreen === 'sample') {
      box.innerHTML = `<div class="alert alert-warn" role="status">The sample preview is unavailable right now — try again in a moment.</div>`;
    }
  }
}

function showInvitePaste() {
  authScreen = 'invite-paste';
  const T = (k) => window.__I18N.t(k);
  const root = setAuthChrome();
  root.innerHTML = `
  <div class="welcome">
    <header class="welcome-head">
      <div class="brand"><span class="brand-name">${esc(T('app.name'))}</span></div>
      ${welcomeControls(true)}
    </header>
    <main class="welcome-main" style="max-width:560px">
      <a class="small" href="#/">← ${esc(T('sample.back'))}</a>
      <div class="card" style="margin-top:12px">
        <h1 class="welcome-h1" style="font-size:24px">${esc(T('invite.pasteTitle'))}</h1>
        <p class="small muted">${esc(T('invite.pasteSub'))}</p>
        <div class="field">
          <label for="iv-paste">${esc(T('invite.pasteLabel'))}</label>
          <input id="iv-paste" placeholder="https://…/#/invite/AbC…" autocomplete="off">
        </div>
        <div id="iv-msg"></div>
        <button class="btn btn-primary" id="iv-go">${esc(T('invite.open'))}</button>
      </div>
    </main>
    ${welcomeFooter()}
  </div>`;
  wireWelcomeChrome(() => showInvitePaste());
  wireWelcomeFooter();
  $('#iv-go').onclick = () => {
    let v = String($('#iv-paste').value || '').trim();
    const i = v.indexOf('#/invite/');
    if (i >= 0) v = v.slice(i + '#/invite/'.length);
    v = v.replace(/^\/+/, '').split(/[?#]/)[0];
    if (!v) { $('#iv-msg').innerHTML = `<div class="alert alert-error" role="alert">Paste the invite link or code you were given.</div>`; return; }
    location.hash = '#/invite/' + encodeURIComponent(v);
  };
  $('#iv-paste').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#iv-go').click(); });
}

function showInviteAccept(token) {
  authScreen = 'invite';
  const T = (k) => window.__I18N.t(k);
  const root = setAuthChrome();
  root.innerHTML = `
  <div class="welcome">
    <header class="welcome-head">
      <div class="brand"><span class="brand-name">${esc(T('app.name'))}</span></div>
      ${welcomeControls(true)}
    </header>
    <main class="welcome-main" style="max-width:560px">
      <a class="small" href="#/">← ${esc(T('sample.back'))}</a>
      <div class="card" style="margin-top:12px">
        <h1 class="welcome-h1" style="font-size:24px">${esc(T('invite.acceptTitle'))}</h1>
        <p class="small muted">${esc(T('invite.acceptSub'))}</p>
        <div class="field">
          <label for="iv-name">${esc(T('invite.name'))}</label>
          <input id="iv-name" autocomplete="name" maxlength="120" required>
        </div>
        <div class="field">
          <label for="iv-pw">${esc(T('invite.password'))}</label>
          <input id="iv-pw" type="password" autocomplete="new-password" required>
          <p class="small muted">${esc(T('invite.hint'))}</p>
        </div>
        <div id="iv-msg"></div>
        <button class="btn btn-primary" id="iv-submit">${esc(T('invite.submit'))}</button>
      </div>
    </main>
    ${welcomeFooter()}
  </div>`;
  wireWelcomeChrome(() => showInviteAccept(token));
  wireWelcomeFooter();
  $('#iv-submit').onclick = async () => {
    const msg = $('#iv-msg');
    msg.innerHTML = '';
    const name = String($('#iv-name').value || '').trim();
    const pw = $('#iv-pw').value;
    if (name.length < 2) { msg.innerHTML = `<div class="alert alert-error" role="alert">Enter your name.</div>`; return; }
    $('#iv-submit').disabled = true;
    try {
      const r = await api('/api/auth/invite-accept', { method: 'POST', body: { token, name, password: pw } });
      msg.innerHTML = `<div class="alert alert-good" role="status">${esc(r.message || 'Account created.')}</div>`;
      const me = await api('/api/auth/me');
      enterApp(me.user, me);
    } catch (e) {
      $('#iv-submit').disabled = false;
      msg.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
    }
  };
}

// Pages that only exist inside a signed-in workspace.
const SIGNED_IN_ONLY = /^#\/(home|cases|findings|ledger|dashboards|data|settings|profile|admin|alerts|reports|screening|portfolio|actions|forecast|ask)(\/|\?|$)/;

function routeUnauth(hash) {
  const h = String(hash || '#/');
  if (h.startsWith('#/forgot')) { authScreen = 'forgot'; return showForgot(); }
  if (h.startsWith('#/reset')) {
    const token = (h.split('token=')[1] || '').split('&')[0];
    authScreen = 'reset';
    return showReset(token);
  }
  if (h.startsWith('#/login')) { if (authScreen === 'login') return; authScreen = 'login'; return showLogin(); }
  if (h.startsWith('#/signup')) { if (authScreen === 'signup') return; return showSignup(); }
  let sm = h.match(/^#\/sample\/(\d+)\/report$/);
  if (sm) { authScreen = 'sample-report'; return showSampleReport(Number(sm[1])); }
  sm = h.match(/^#\/sample\/(\d+)$/);
  if (sm) { authScreen = 'sample-detail'; return showSampleDetail(Number(sm[1])); }
  if (h.startsWith('#/sample')) { if (authScreen === 'sample') return; return showSamplePage(); }
  if (h.startsWith('#/invite/')) {
    const token = decodeURIComponent(h.slice('#/invite/'.length)).split(/[?#]/)[0];
    authScreen = 'invite';
    return showInviteAccept(token);
  }
  if (h.startsWith('#/invite')) { if (authScreen === 'invite-paste') return; return showInvitePaste(); }
  // A deep link to a signed-in page while signed out: say why, and ask them to
  // sign in. The URL is rewritten so a refresh does not loop.
  if (SIGNED_IN_ONLY.test(h)) {
    try { window.history.replaceState(null, '', '#/login'); } catch (e) { location.hash = '#/login'; }
    if (authScreen === 'login') return;
    return showLogin('Sign in to open that page.');
  }
  if ((h === '#/' || h === '' || h === '#/welcome') && authScreen === 'welcome') return;
  return showWelcome();
}


/* ------- Sample detail, stakeholder reports (Phase 8: design refresh) ------- */

const REPORT_STAGES = ['Draft', 'Data ready', 'Findings', 'Action proposed',
  'Approval', 'In progress', 'Money received', 'Closed'];

function downloadReportCsv(o) {
  try {
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const rows = [['Title', 'Severity', 'Subject', 'Value', 'Currency', 'Status', 'Explanation']];
    for (const f of (o.findings || [])) {
      rows.push([f.title, f.severity, f.subject, f.value, f.currency, f.status, f.explanation]);
    }
    const csv = rows.map(r => r.map(q).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = o.csvName || 'decision-layer-report.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  } catch (e) { /* export is a convenience; the on-screen report is the source */ }
}

function wireReportActions(o) {
  const pr = $('#rep-print');
  if (pr) pr.onclick = () => { if (window.print) window.print(); };
  const cs = $('#rep-csv');
  if (cs) cs.onclick = () => downloadReportCsv(o);
}

/* Stakeholder-grade report shared by the public sample pages and the
 * signed-in workspace: KPI band (max 6), money/severity bar charts, stage
 * track, findings + actions tables, print + CSV exports, watermark. */
function buildReportHtml(o) {
  const findings = o.findings || [];
  const actions = o.actions || [];
  const sevCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  findings.forEach(f => { sevCounts[f.severity] = (sevCounts[f.severity] || 0) + 1; });
  const stats = o.stats || { found: 0, approved: 0, received: 0, openFindings: 0 };
  const moneyMax = Math.max(stats.found || 0, stats.approved || 0, stats.received || 0, 1);
  const sevMax = Math.max(sevCounts.critical, sevCounts.high, sevCounts.medium, sevCounts.low, 1);

  const moneyBar = (label, val, tone) => `
    <div class="rbar-row">
      <span class="rbar-label">${esc(label)}</span>
      <span class="rbar-track"><i class="rbar ${tone}" style="width:${Math.max(2, Math.round(((val || 0) / moneyMax) * 100))}%"></i></span>
      <span class="rbar-val">${money(val || 0)}</span>
    </div>`;
  const sevBar = (label, n, tone) => `
    <div class="rbar-row">
      <span class="rbar-label">${esc(label)}</span>
      <span class="rbar-track"><i class="rbar ${tone}" style="width:${Math.max(n ? 4 : 0, Math.round((n / sevMax) * 100))}%"></i></span>
      <span class="rbar-val">${n}</span>
    </div>`;
  const stageTrack = REPORT_STAGES.map((s, i) =>
    `<span class="rstage ${i === o.stageIndex ? 'on' : ''} ${i < o.stageIndex ? 'done' : ''}">${i + 1}. ${esc(s)}</span>`).join('');

  const kp = (label, val, hint, tone) => `
    <div class="kpi ${tone || ''}">
      <div class="kpi-label">${esc(label)}</div>
      <div class="kpi-value">${esc(val)}</div>
      ${hint ? `<div class="kpi-hint">${esc(hint)}</div>` : ''}
    </div>`;

  const today = new Date().toISOString().slice(0, 10);
  return `
  <div class="report ${o.sample ? 'sample' : ''}" id="report">
    <div class="report-toolbar no-print">
      <a class="btn btn-sm" href="${esc(o.backHref)}">← ${esc(o.backLabel)}</a>
      <span class="report-spacer"></span>
      <button class="btn btn-sm" id="rep-csv">Download findings CSV</button>
      <button class="btn btn-primary btn-sm" id="rep-print">Print / Save as PDF</button>
    </div>
    <header class="report-head">
      <div class="report-brand">
        <span class="brand-mark"><svg width="22" height="22" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d7a5a"/><path d="M8 21h4v3H8zm6-6h4v9h-4zm6-6h4v15h-4z" fill="#fff"/></svg></span>
        Decision Layer · Case Report
      </div>
      <span class="badge ${o.sample ? 'badge-sample' : 'badge-info'}">${o.sample ? 'SAMPLE — NOT VERIFIED FINDINGS' : 'INTERNAL'}</span>
      <h1>${esc(o.title)}</h1>
      ${o.subtitle ? `<p class="report-sub">${esc(o.subtitle)}</p>` : ''}
      <p class="small muted">Generated ${today} · ${esc(o.roleNote || '')}</p>
    </header>
    ${o.bannerNote ? `<div class="alert ${o.sample ? 'alert-warn' : 'alert-info'}" role="note">${esc(o.bannerNote)}</div>` : ''}

    ${o.slide ? `
    <section class="slide-summary report-section" id="slide-summary">
      <h2>Stakeholder summary — one page</h2>
      <div class="slide-grid">
        <div class="slide-cell"><span class="slide-label">Case</span>
          <strong>${esc(o.slide.title)}</strong>
          <span class="small muted">${esc(o.slide.stage || '')}${o.slide.dueDate ? ' · due ' + esc(fmtDate(o.slide.dueDate)) : ''}</span></div>
        <div class="slide-cell"><span class="slide-label">Identified</span>
          <strong>${money(o.slide.identified || 0)}</strong>
          <span class="small muted">rule-based, not cash</span></div>
        <div class="slide-cell"><span class="slide-label">Approved</span>
          <strong>${money(o.slide.approved || 0)}</strong>
          <span class="small muted">authorised by a second person</span></div>
        <div class="slide-cell"><span class="slide-label">Received</span>
          <strong>${money(o.slide.received || 0)}</strong>
          <span class="small muted">verified actual cash</span></div>
        <div class="slide-cell wide"><span class="slide-label">Last decision</span>
          <strong>${esc(o.slide.headline || 'None recorded yet')}</strong></div>
        <div class="slide-cell wide"><span class="slide-label">Next step</span>
          <strong>${esc(o.slide.nextStep || '')}</strong></div>
      </div>
    </section>` : ''}

    <section class="report-kpis kpis">
      ${kp('Identified', money(stats.found || 0), 'money we may be losing — not yet recovered', 'bad')}
      ${kp('Approved', money(stats.approved || 0), 'agreed to pursue — still not cash', 'warn')}
      ${kp('Received', money(stats.received || 0), 'cash actually recorded back', 'good')}
      ${kp('Open findings', String(stats.openFindings || 0), 'awaiting review', '')}
      ${kp('Stage', o.stage || '—', '', '')}
      ${kp('Severity', o.severity || '—', '', '')}
    </section>

    <section class="report-section">
      <h2>Money, kept separate</h2>
      ${moneyBar('Identified', stats.found, 'bad')}
      ${moneyBar('Approved', stats.approved, 'warn')}
      ${moneyBar('Received', stats.received, 'good')}
      <p class="small muted">The same three numbers as the KPI band, drawn to scale — identified, approved and received are never merged.</p>
    </section>

    <section class="report-section">
      <h2>Findings by severity</h2>
      ${sevBar('Critical', sevCounts.critical, 'bad')}
      ${sevBar('High', sevCounts.high, 'bad')}
      ${sevBar('Medium', sevCounts.medium, 'warn')}
      ${sevBar('Low', sevCounts.low, 'ok')}
    </section>

    <section class="report-section">
      <h2>Stage track</h2>
      <div class="rstage-track">${stageTrack}</div>
      ${o.stageResponsible ? `<p class="small muted">Next step is with the ${esc(o.stageResponsible)}.</p>` : ''}
    </section>

    <section class="report-section">
      <h2>Findings (${findings.length})</h2>
      ${findings.length ? `
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Finding</th><th>Severity</th><th>Subject</th><th>Value</th><th>Status</th></tr></thead>
        <tbody>${findings.map(f => `
          <tr>
            <td><strong>${esc(f.title)}</strong><br><span class="small muted">${esc(String(f.explanation || '').slice(0, 160))}</span></td>
            <td><span class="badge ${f.severity === 'critical' || f.severity === 'high' ? 'badge-bad' : f.severity === 'medium' ? 'badge-warn' : 'badge-neutral'}">${esc(f.severity)}</span></td>
            <td class="small">${esc(f.subject || '—')}</td>
            <td>${money(f.value || 0)}</td>
            <td class="small">${esc(f.status)}</td>
          </tr>`).join('')}</tbody>
      </table></div>` : `<p class="small muted">No open findings on this case.</p>`}
      <p class="small muted">Found amounts are identified, not proven, not recovered.</p>
    </section>

    ${actions.length ? `
    <section class="report-section">
      <h2>Actions (${actions.length})</h2>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Action</th><th>Status</th><th>Expected value</th></tr></thead>
        <tbody>${actions.map(a => `
          <tr><td>${esc(a.title)}</td>
            <td><span class="badge ${a.status === 'completed' ? 'badge-good' : a.status === 'rejected' || a.status === 'cancelled' ? 'badge-bad' : 'badge-warn'}">${esc(String(a.status).replace('_', ' '))}</span></td>
            <td>${money(a.expectedValue || 0)}</td></tr>`).join('')}</tbody>
      </table></div>
      <p class="small muted">Separation of duties: proposer ≠ approver; receiver ≠ verifier. Nothing executes without approval.</p>
    </section>` : ''}

    ${o.decisions && o.decisions.length ? `
    <section class="report-section" id="report-decisions">
      <h2>What was decided (${o.decisions.length})</h2>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>When</th><th>Who</th><th>Decision</th><th>Amount</th></tr></thead>
        <tbody>${o.decisions.map(x => `<tr>
          <td class="small muted">${esc(fmtDate(x.at))}</td>
          <td class="small">${esc(x.who || '')}</td>
          <td class="small">${esc(x.words || x.decision || '')}${x.summary ? `<br><span class="muted">${esc(x.summary)}</span>` : ''}</td>
          <td class="small">${x.amount != null ? money(x.amount, x.currency) : '—'}</td></tr>`).join('')}</tbody>
      </table></div>
    </section>` : ''}

    ${o.nextSteps && o.nextSteps.length ? `
    <section class="report-section" id="report-next-steps">
      <h2>Next steps</h2>
      <ol class="small" style="color:var(--ink-2);line-height:1.8;padding-left:20px">
        ${o.nextSteps.map(x => `<li>${esc(x)}</li>`).join('')}
      </ol>
    </section>` : ''}

    <footer class="report-foot">
      <p>${esc(o.footNote || 'Computed from source data by Decision Layer rules. No AI acted without approval — every approval is recorded in the Decision Ledger.')}</p>
      <p class="small muted">${o.sample
        ? 'Sample report: built from public annual-report figures — screening only, not verified findings.'
        : 'Internal report: figures are limited to what your role can see (server-enforced).'}</p>
      <p class="small muted">Decision Layer · generated ${today}</p>
    </footer>
  </div>`;
}

async function showSampleDetail(id) {
  authScreen = 'sample-detail';
  const T = (k) => window.__I18N.t(k);
  const root = setAuthChrome();
  root.innerHTML = `
  <div class="welcome">
    <header class="welcome-head">
      <div class="brand">
        <span class="brand-mark"><svg width="24" height="24" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d7a5a"/><path d="M8 21h4v3H8zm6-6h4v9h-4zm6-6h4v15h-4z" fill="#fff"/></svg></span>
        <span class="brand-name">${esc(T('app.name'))}</span>
      </div>
      ${welcomeControls()}
    </header>
    <main class="welcome-main" id="sd-main">
      <a class="small" href="#/sample">← ${esc(T('sample.back'))}</a>
      <div class="skeleton" style="height:300px;border-radius:14px;margin-top:12px"></div>
    </main>
    ${welcomeFooter()}
  </div>`;
  wireWelcomeChrome(() => showSampleDetail(id));
  wireWelcomeFooter();

  let data = null;
  try {
    data = await api(`/api/sample-cases/${id}`, { silent401: true });
  } catch (e) {
    if (authScreen !== 'sample-detail') return;
    $('#sd-main').innerHTML = `
      <a class="small" href="#/sample">← ${esc(T('sample.back'))}</a>
      <div class="alert alert-error" role="alert" style="margin-top:12px">${esc(e.message)}</div>`;
    return;
  }
  if (authScreen !== 'sample-detail') return;
  const c = data.case;
  const stageTrack = c.stages.map((s, i) =>
    `<span class="rstage ${i === c.stageIndex ? 'on' : ''} ${i < c.stageIndex ? 'done' : ''}">${i + 1}. ${esc(s)}</span>`).join('');
  $('#sd-main').innerHTML = `
    <a class="small" href="#/sample">← ${esc(T('sample.back'))}</a>
    <div class="sd-head">
      <div class="w-case-top" style="margin-top:8px">
        <span class="badge badge-sample">SAMPLE</span>
        <span class="badge badge-neutral">${esc(c.stage)}</span>
        <span class="badge ${SEV_W[c.severity] || 'badge-neutral'}">${esc(c.severity)}</span>
        ${c.dueDate ? `<span class="badge badge-neutral">due ${esc(String(c.dueDate).slice(0, 10))}</span>` : ''}
      </div>
      <h1 class="welcome-h1">${esc(c.name)}</h1>
      <p class="welcome-sub">${esc(c.summary)}</p>
    </div>

    <div class="kpis" style="margin-top:6px">
      <div class="kpi bad"><div class="kpi-label">Identified</div><div class="kpi-value">${money(c.found)}</div>
        <div class="kpi-hint">money we may be losing — not yet recovered</div></div>
      <div class="kpi warn"><div class="kpi-label">Approved</div><div class="kpi-value">${money(c.approved)}</div>
        <div class="kpi-hint">agreed to pursue — still not cash</div></div>
      <div class="kpi good"><div class="kpi-label">Received</div><div class="kpi-value">${money(c.received)}</div>
        <div class="kpi-hint">cash actually recorded back</div></div>
    </div>

    <section class="welcome-section">
      <h2>Where this case stands</h2>
      <div class="rstage-track">${stageTrack}</div>
      <p class="small muted">${c.stageResponsible
        ? `Next step is with the <strong>${esc(c.stageResponsible)}</strong>. ${c.openFindings} open finding(s).`
        : `Case closed. ${c.openFindings} open finding(s).`}</p>
    </section>

    <section class="welcome-section">
      <h2>What the rules found (${data.findings.length})</h2>
      <div class="welcome-samples">
        ${data.findings.map(f => `
          <article class="w-case">
            <div class="w-case-top">
              <span class="badge ${f.severity === 'critical' || f.severity === 'high' ? 'badge-bad' : f.severity === 'medium' ? 'badge-warn' : 'badge-neutral'}">${esc(f.severity)}</span>
              <span class="badge badge-neutral">${esc(f.rule)}</span>
            </div>
            <h3>${esc(f.title)}</h3>
            <p class="small">${esc(String(f.explanation || '').slice(0, 260))}</p>
            <p class="w-case-money"><strong>${money(f.value)}</strong>
              <span>${esc(f.subject || '')}${f.unit ? ' · ' + esc(f.unit) : ''} · ${esc(f.status)}</span></p>
          </article>`).join('') || '<p class="small muted">No open findings.</p>'}
      </div>
    </section>

    ${data.actions.length ? `
    <section class="welcome-section">
      <h2>Decisions taken (${data.actions.length})</h2>
      <div class="table-wrap"><table class="data">
        <thead><tr><th>Action</th><th>Status</th><th>Expected value</th></tr></thead>
        <tbody>${data.actions.map(a => `
          <tr><td>${esc(a.title)}</td>
            <td><span class="badge ${a.status === 'completed' ? 'badge-good' : a.status === 'rejected' || a.status === 'cancelled' ? 'badge-bad' : 'badge-warn'}">${esc(String(a.status).replace('_', ' '))}</span></td>
            <td>${money(a.expectedValue || 0)}</td></tr>`).join('')}</tbody>
      </table></div>
    </section>` : ''}

    <section class="welcome-trust">
      <h2>Report for stakeholders</h2>
      <p class="small">Same case, presentation-grade: KPI band, charts, stage track and tables — print-ready.</p>
      <div class="welcome-cta" style="margin-top:10px">
        <a class="btn btn-gold" href="#/sample/${c.id}/report">Open the full report</a>
        <a class="btn btn-ghost-gold" href="#/login">${esc(T('welcome.signin'))} to work real cases</a>
      </div>
      <p class="small muted" style="margin-top:12px">${esc(c.sampleLabel || '')}</p>
    </section>`;
}

async function showSampleReport(id) {
  authScreen = 'sample-report';
  const T = (k) => window.__I18N.t(k);
  const root = setAuthChrome();
  root.innerHTML = `
  <div class="welcome">
    <header class="welcome-head">
      <div class="brand">
        <span class="brand-mark"><svg width="24" height="24" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d7a5a"/><path d="M8 21h4v3H8zm6-6h4v9h-4zm6-6h4v15h-4z" fill="#fff"/></svg></span>
        <span class="brand-name">${esc(T('app.name'))}</span>
      </div>
      ${welcomeControls()}
    </header>
    <main class="welcome-main" id="sr-main">
      <div class="skeleton" style="height:320px;border-radius:14px"></div>
    </main>
    ${welcomeFooter()}
  </div>`;
  wireWelcomeChrome(() => showSampleReport(id));
  wireWelcomeFooter();

  let data = null;
  try {
    data = await api(`/api/sample-cases/${id}`, { silent401: true });
  } catch (e) {
    if (authScreen !== 'sample-report') return;
    $('#sr-main').innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
    return;
  }
  if (authScreen !== 'sample-report') return;
  const c = data.case;
  const opts = {
    sample: true,
    title: c.name,
    subtitle: 'Sample case report for stakeholders',
    bannerNote: c.sampleLabel,
    stats: { found: c.found, approved: c.approved, received: c.received, openFindings: c.openFindings },
    stage: c.stage,
    stageIndex: c.stageIndex,
    stageResponsible: c.stageResponsible,
    severity: c.severity,
    findings: data.findings,
    actions: data.actions,
    roleNote: 'public annual-report figures — screening only',
    backHref: `#/sample/${c.id}`,
    backLabel: 'Back to the case',
    csvName: `sample-case-${c.id}-findings.csv`,
  };
  $('#sr-main').innerHTML = buildReportHtml(opts);
  wireReportActions(opts);
}

async function viewCaseReport(id) {
  const seq = ++viewSeq;
  setActiveNav('cases');
  const v = $('#view');
  v.innerHTML = `<h1>Case report</h1>
    <div class="skeleton" style="height:320px;border-radius:14px"></div>`;
  try {
    const [d, f, a, rep] = await Promise.all([
      api(`/api/cases/${id}`),
      api(`/api/cases/${id}/findings`),
      api(`/api/cases/${id}/actions`),
      api(`/api/cases/${id}/report`).catch(() => null),
    ]);
    if (seq !== viewSeq) return;
    const stageIndex = Math.max(0, REPORT_STAGES.indexOf(d.case.stage));
    const opts = {
      sample: !!d.case.sample,
      title: d.case.name,
      subtitle: `Case report · ${d.myRolePlain} view`,
      bannerNote: d.case.sample
        ? d.case.sampleLabel
        : `${d.banner} Figures below are limited to what your role can see.`,
      stats: {
        found: d.stats.found, approved: d.stats.approved,
        received: d.stats.received, openFindings: d.stats.openFindings,
      },
      stage: d.case.stage,
      stageIndex,
      severity: d.case.severity,
      findings: f.findings,
      actions: (a.actions || []).map(x => ({
        title: x.title, status: x.status, expectedValue: x.expectedValue,
      })),
      decisions: rep ? rep.decisions || [] : [],
      nextSteps: rep ? rep.nextSteps || [] : [],
      slide: rep ? rep.slide || null : null,
      roleNote: `viewed as ${d.myRolePlain}`,
      backHref: `#/cases/${id}`,
      backLabel: 'Back to workspace',
      csvName: `case-${id}-findings.csv`,
    };
    v.innerHTML = `<div class="report-wrap">${buildReportHtml(opts)}</div>`;
    wireReportActions(opts);
  } catch (e) {
    if (seq !== viewSeq || e.message === 'Signed out.') return;
    v.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

/* Bridge for cases.js (loaded after this file): shared helpers only. */
window.__DL = {
  api, esc, num, money, state, setActiveNav, roleLabel, fmtDate, fmtDateTime,
  toast, openModal, closeModal, confirmDialog, nextSeq: () => ++viewSeq,
  getSeq: () => viewSeq, armTips, greeting,
  draftGet, draftPut, draftClear,
};

boot();

})();
