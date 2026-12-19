'use strict';
/* ============================================================
   Case-first layer: case list (first screen), new-case wizard,
   test-user switcher (sample mode), case workspace shell.
   Steps 3-6 append the workspace tabs below.
   All figures come from the server — this file only renders.
   ============================================================ */
(() => {
const { api, esc, num, money, state, setActiveNav, roleLabel,
  fmtDate, fmtDateTime, toast, openModal, closeModal, nextSeq, armTips } = window.__DL;

const SAMPLE_TAG = 'SAMPLE';
const SEV_BADGE = { critical: 'badge-bad', high: 'badge-bad', medium: 'badge-warn', low: 'badge-neutral' };
const SEV_WORD = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const STAGE_ICON = { done: '✓', current: '●', todo: '○' };
const STAGES = ['Draft', 'Data ready', 'Findings', 'Action proposed', 'Approval', 'In progress', 'Money received', 'Closed'];

const TAB_LABELS = {
  overview: 'Overview', data: 'Data', findings: 'Findings', analysis: 'Analysis',
  actions: 'Actions', ledger: 'Decision Ledger', team: 'Team', activity: 'Activity', report: 'Report',
};

/* ---------------- shared bits ---------------- */
function stageBar(current, canAdvance, canBack) {
  const i = STAGES.indexOf(current);
  return `<div class="stage-bar" role="list" aria-label="Case progress">
    ${STAGES.map((s, n) => {
      const cls = n < i ? 'done' : n === i ? 'current' : 'todo';
      const label = `${s}${n < i ? ' (done)' : n === i ? ' (now)' : ''}`;
      return `${n > 0 ? '<span class="stage-arrow" aria-hidden="true">→</span>' : ''}
        <span class="stage-pill ${cls}" role="listitem" aria-label="${esc(label)}">
          <span aria-hidden="true">${STAGE_ICON[cls]}</span>${esc(s)}</span>`;
    }).join('')}
  </div>`;
}

function moneyTrio(stats) {
  return `<div class="case-money">
    <div><strong data-tip="Money we may be losing — found from data, not proven, not recovered.">${money(stats.found)}</strong>
      <span>Money we may be losing (found)</span></div>
    <div><strong data-tip="Money actions a manager has approved to pursue.">${money(stats.approved)}</strong>
      <span>Approved</span></div>
    <div><strong data-tip="Cash confirmed with proof and a second check.">${money(stats.received)}</strong>
      <span>Received</span></div>
  </div>`;
}

function emptyState(title, body, cta) {
  return `<div class="empty-state">
    <div class="big" aria-hidden="true">📋</div>
    <h3>${esc(title)}</h3><p>${esc(body)}</p>
    ${cta || ''}</div>`;
}

/* ============================================================
   CASE LIST — first screen for everyone
   ============================================================ */
async function list() {
  const seq = nextSeq();
  setActiveNav('cases');
  const v = document.querySelector('#view');
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const tab = ['waiting', 'mine', 'all'].includes(params.get('tab')) ? params.get('tab') : 'waiting';
  const sort = ['updated', 'due', 'severity', 'money'].includes(params.get('sort')) ? params.get('sort') : 'updated';
  const q = params.get('q') || '';

  v.innerHTML = `
    <div class="spread">
      <div>
        <h1>Cases</h1>
        <p class="page-sub">One case = one question. Open a case to see its data, findings, actions and history — your view is built for your role.</p>
      </div>
      <div class="row no-print">
        <a class="btn btn-sm" href="#/portfolio">Portfolio view</a>
        <button class="btn btn-primary" id="new-case-btn" hidden>+ New case</button>
      </div>
    </div>
    <div id="attention-slot"></div>
    <div class="case-tabs" role="tablist" aria-label="Case lists" id="case-tabs">
      <button role="tab" data-tab="waiting" aria-selected="${tab === 'waiting'}">Waiting on me</button>
      <button role="tab" data-tab="mine" aria-selected="${tab === 'mine'}">My cases</button>
      <button role="tab" data-tab="all" aria-selected="${tab === 'all'}">All I can see</button>
    </div>
    <div class="row no-print" style="gap:10px;margin-bottom:12px;flex-wrap:wrap">
      <input type="search" id="case-q" placeholder="Search cases…" value="${esc(q)}"
        aria-label="Search cases" style="flex:1;min-width:180px;max-width:320px">
      <label class="small muted" for="case-sort">Sort</label>
      <select id="case-sort" aria-label="Sort cases">
        <option value="updated" ${sort === 'updated' ? 'selected' : ''}>Last update</option>
        <option value="due" ${sort === 'due' ? 'selected' : ''}>Due date</option>
        <option value="severity" ${sort === 'severity' ? 'selected' : ''}>Severity</option>
        <option value="money" ${sort === 'money' ? 'selected' : ''}>Money we may be losing</option>
      </select>
    </div>
    <div class="case-list" id="case-list">
      <div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div>
    </div>`;

  try {
    const data = await api(`/api/cases?tab=${tab}&sort=${sort}&q=${encodeURIComponent(q)}`);
    if (seq !== window.__DL.getSeq()) return;

    const nb = document.querySelector('#new-case-btn');
    if (nb && data.canCreate) { nb.hidden = false; nb.onclick = () => { location.hash = '#/cases/new'; }; }

    // attention banner (top three things)
    const slot = document.querySelector('#attention-slot');
    if (slot) {
      slot.innerHTML = data.attention && data.attention.length ? `
        <div class="section" style="margin-bottom:6px">
          <div class="spread" style="margin-bottom:8px">
            <h2 style="margin:0;font-size:17px">What needs my attention today</h2>
            <span class="badge badge-warn">${data.attention.length} top item${data.attention.length === 1 ? '' : 's'}</span>
          </div>
          <div class="attention-list">
            ${data.attention.map(a => `
              <div class="attention ${a.severity === 'critical' || a.severity === 'high' ? 'high' : 'medium'}">
                <strong>${esc(a.name)}</strong>
                <span>${esc(a.reason)}</span>
                <a class="btn btn-sm" href="#/cases/${a.caseId}">Open case</a>
              </div>`).join('')}
          </div>
        </div>` : `
        <div class="alert alert-good" role="status" style="margin-bottom:6px">
          Nothing is waiting on you right now. Open <strong>All I can see</strong> to browse cases.
        </div>`;
    }

    document.querySelectorAll('#case-tabs button').forEach(b => {
      b.onclick = () => { location.hash = `#/cases?tab=${b.dataset.tab}&sort=${sort}`; };
    });
    const qi = document.querySelector('#case-q');
    let t = null;
    qi.oninput = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        location.hash = `#/cases?tab=${tab}&sort=${sort}&q=${encodeURIComponent(qi.value.trim())}`;
      }, 350);
    };
    document.querySelector('#case-sort').onchange = (e) => {
      location.hash = `#/cases?tab=${tab}&sort=${e.target.value}&q=${encodeURIComponent(q)}`;
    };

    const wrap = document.querySelector('#case-list');
    const rows = data.cases || [];
    if (!rows.length) {
      const why = data.emptyReason || (tab === 'waiting'
        ? 'Nothing is waiting on you. Try “All I can see”.'
        : tab === 'mine' ? 'You are not on any case teams yet — an Admin can add you.'
        : 'No cases match yet.');
      wrap.innerHTML = emptyState('No cases here yet', why,
        data.canCreate ? '<a class="btn btn-primary" href="#/cases/new">Create the first case</a>' : '');
      armTips();
      return;
    }
    wrap.innerHTML = rows.map(c => `
      <a class="case-card" href="#/cases/${c.id}" data-case="${c.id}">
        <div class="spread" style="align-items:flex-start">
          <div style="flex:1;min-width:0">
            <h3>${esc(c.name)} ${c.sample ? `<span class="badge badge-sample" title="${esc(c.sampleLabel)}">${SAMPLE_TAG}</span>` : ''}</h3>
            <div class="small muted" style="max-width:70ch">${esc((c.summary || '').slice(0, 160))}${(c.summary || '').length > 160 ? '…' : ''}</div>
          </div>
          ${c.waiting.waiting ? `<span class="waiting-badge" title="${esc(c.waiting.reason)}">⏳ Waiting on you</span>` : ''}
        </div>
        <div class="case-meta">
          <span class="badge badge-info">${esc(c.myRolePlain || '—')}</span>
          <span class="badge badge-neutral">Stage: ${esc(c.stage)}</span>
          <span class="badge ${SEV_BADGE[c.severity] || 'badge-neutral'}">${SEV_WORD[c.severity] || esc(c.severity)}</span>
          <span>Due ${c.dueDate ? esc(fmtDate(c.dueDate)) : '—'}</span>
          <span>Updated ${esc(fmtDateTime(c.updatedAt))}</span>
          ${c.waiting.waiting ? `<span class="muted" title="${esc(c.waiting.reason)}">${esc(c.waiting.reason.slice(0, 70))}</span>` : ''}
        </div>
        <div class="case-money">
          <div><strong data-tip="Money we may be losing — found, not proven, not recovered.">${money(c.moneyAtRisk)}</strong><span>Found</span></div>
          <div><strong data-tip="Money actions a manager has approved to pursue.">${money(c.moneyApproved)}</strong><span>Approved</span></div>
          <div><strong data-tip="Cash confirmed with proof and a second check.">${money(c.moneyReceived)}</strong><span>Received</span></div>
          <div><strong>${num(c.openFindings)}</strong><span>Open flags</span></div>
        </div>
      </a>`).join('');
    armTips();
  } catch (e) {
    if (e.message === 'Signed out.') return;
    document.querySelector('#case-list').innerHTML =
      `<div class="alert alert-error" role="alert">${esc(e.message)} <button class="btn btn-sm" onclick="location.reload()">Try again</button></div>`;
  }
}

/* ============================================================
   NEW CASE — 4 steps, saved as a draft (on this device until created)
   ============================================================ */
const DRAFT_KEY = 'dl-case-draft';
function loadDraft() { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}'); } catch (e) { return {}; } }
function saveDraft(d) { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(d)); } catch (e) {} }
function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); } catch (e) {} }

async function wizard() {
  const seq = nextSeq();
  setActiveNav('cases');
  const v = document.querySelector('#view');
  let step = 1;
  let draft = loadDraft();
  if (!draft.name && !draft.summary) draft = { name: '', summary: '', dueDate: '', team: [], checks: true };
  let teamOptions = [];

  const render = () => {
    if (seq !== window.__DL.getSeq()) return;
    const stepTitle = ['Describe it', 'Choose the team', 'Add data and checks', 'Review and create'][step - 1];
    v.innerHTML = `
      <a class="small" href="#/cases">← Cases</a>
      <h1>New case</h1>
      <p class="page-sub">Step ${step} of 4 — ${esc(stepTitle)}. Your draft is saved on this device as you go.</p>
      <div class="stage-bar" aria-label="Wizard progress">
        ${[1, 2, 3, 4].map(n => `<span class="stage-pill ${n < step ? 'done' : n === step ? 'current' : 'todo'}">
          <span aria-hidden="true">${n < step ? '✓' : n === step ? '●' : '○'}</span>${['Describe it', 'Team', 'Data & checks', 'Review'][n - 1]}</span>
          ${n < 4 ? '<span class="stage-arrow" aria-hidden="true">→</span>' : ''}`).join('')}
      </div>
      <div class="card section" id="wiz-body">${stepBody()}</div>
      <div class="row" style="gap:10px">
        ${step > 1 ? '<button class="btn" id="wiz-back">Back</button>' : ''}
        <button class="btn btn-primary" id="wiz-next">${step === 4 ? 'Create case (draft)' : 'Continue'}</button>
        <span class="small muted" id="wiz-draft-note">Draft saved ${new Date().toLocaleTimeString()}</span>
      </div>`;
    wire();
  };

  const stepBody = () => {
    if (step === 1) return `
      <div class="field"><label for="w-name">Case name</label>
        <input id="w-name" maxlength="140" required placeholder="e.g. Work done but not yet billed"
          value="${esc(draft.name || '')}">
        <p class="small muted">Short and plain — one question this case will answer.</p></div>
      <div class="field"><label for="w-summary">What is this about?</label>
        <textarea id="w-summary" rows="4" maxlength="600"
          placeholder="A few sentences in plain words. What happened, which figures matter, what we want to find out.">${esc(draft.summary || '')}</textarea></div>
      <div class="field"><label for="w-due">Due date (optional)</label>
        <input id="w-due" type="date" value="${esc(draft.dueDate || '')}"></div>`;
    if (step === 2) return `
      <p class="small" style="color:var(--ink-2)">Pick who works on this case. Each person gets a role <strong>on this case</strong> — it can differ from their normal role. You join automatically as ${esc(roleLabel(state.user.role))}.</p>
      <div id="w-team">${teamOptions.length ? teamOptions.map(u => {
        const picked = (draft.team || []).find(t => t.userId === u.id);
        return `<div class="row" style="gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)">
          <span style="flex:1"><strong>${esc(u.name)}</strong><br><span class="small muted">${esc(u.email)} · ${esc(roleLabel(u.role))}${u.unit ? ' · ' + esc(u.unit) : ''}</span></span>
          <select data-user="${u.id}" aria-label="Case role for ${esc(u.name)}">
            <option value="">Not on this case</option>
            <option value="admin" ${picked && picked.caseRole === 'admin' ? 'selected' : ''}>Admin</option>
            <option value="analyst" ${picked && picked.caseRole === 'analyst' ? 'selected' : ''}>Analyst</option>
            <option value="executive" ${picked && picked.caseRole === 'executive' ? 'selected' : ''}>Executive</option>
            <option value="department" ${picked && picked.caseRole === 'department' ? 'selected' : ''}>Department user</option>
          </select>
          <input data-unit="${u.id}" placeholder="Unit (department)" maxlength="60"
            value="${picked && picked.unit ? esc(picked.unit) : esc(u.unit || '')}" ${picked && picked.caseRole === 'department' ? '' : 'hidden'}>
        </div>`;
      }).join('') : '<div class="skeleton skeleton-row"></div>'}</div>`;
    if (step === 3) return `
      <div class="field"><label><input type="checkbox" id="w-checks" ${draft.checks !== false ? 'checked' : ''}>
        Run the standard checks as soon as data arrives</label>
        <p class="small muted">Checks look for money customers owe us growing faster than sales, work done but not yet billed, cash moving away from profit, and more — in plain words, with the source row for every flag.</p></div>
      <div class="alert alert-info" role="status">
        <strong>Sample mode:</strong> the three ready-made cases already carry public annual-report figures (clearly labelled SAMPLE).
        A brand-new case starts with no figures until someone uploads data from <a href="#/data">Data &amp; uploads</a> — nothing is invented.
      </div>`;
    return `
      <div class="section" style="margin-top:0">
        <h2 style="margin:0 0 6px;font-size:18px">${esc(draft.name || 'Untitled case')}</h2>
        <p class="small" style="color:var(--ink-2)">${esc(draft.summary || 'No description yet.')}</p>
        <div class="case-meta">
          <span class="badge badge-neutral">Stage: Draft</span>
          ${draft.dueDate ? `<span>Due ${esc(fmtDate(draft.dueDate))}</span>` : '<span>No due date</span>'}
          ${state.user.companyIsSample ? `<span class="badge badge-sample">${SAMPLE_TAG}</span>` : ''}
        </div>
        <p class="small muted" style="margin-top:10px">
          ${(draft.team || []).length ? `Team: ${(draft.team || []).map(t => `${esc(t.name || 'teammate')} (${esc(roleLabel(t.caseRole))})`).join(', ')}` : 'Team: just you for now.'}
          · Checks: ${draft.checks !== false ? 'standard set' : 'off until turned on'}
        </p>
      </div>`;
  };

  const wire = () => {
    const back = document.querySelector('#wiz-back');
    if (back) back.onclick = () => { collect(); step--; render(); };
    wireUnits();
    document.querySelector('#wiz-next').onclick = async () => {
      collect();
      if (step === 1) {
        if ((draft.name || '').trim().length < 3) { toast('Give the case a short name first (3+ characters).', 'bad'); return; }
      }
      if (step < 4) { step++; if (step === 2 && !teamOptions.length) await loadTeam(); render(); return; }
      // create
      try {
        const r = await api('/api/cases', { method: 'POST', body: {
          name: draft.name, summary: draft.summary, dueDate: draft.dueDate || null,
          team: (draft.team || []).filter(t => t.caseRole).map(t => ({ userId: t.userId, caseRole: t.caseRole, unit: t.unit })),
        } });
        clearDraft();
        toast(r.message || 'Case created as a draft.', 'good');
        location.hash = '#/cases/' + r.id;
      } catch (e) { toast(e.message, 'bad', 6000); }
    };
  };

  const collect = () => {
    const g = (s) => { const el = document.querySelector(s); return el ? el.value : undefined; };
    if (step === 1) {
      draft.name = g('#w-name') != null ? g('#w-name') : draft.name;
      draft.summary = g('#w-summary') != null ? g('#w-summary') : draft.summary;
      draft.dueDate = g('#w-due') != null ? g('#w-due') : draft.dueDate;
    } else if (step === 2) {
      const team = [];
      document.querySelectorAll('#w-team select[data-user]').forEach(sel => {
        const uid = Number(sel.dataset.userId || sel.getAttribute('data-user'));
        if (!sel.value) return;
        const unitEl = document.querySelector(`#w-team input[data-unit="${uid}"]`);
        team.push({ userId: uid, caseRole: sel.value, unit: unitEl && sel.value === 'department' ? unitEl.value : '' });
      });
      draft.team = team;
    } else if (step === 3) {
      const c = document.querySelector('#w-checks');
      if (c) draft.checks = c.checked;
    }
    saveDraft(draft);
  };

  // show/hide unit box when role changes
  const wireUnits = () => {
    document.querySelectorAll('#w-team select[data-user]').forEach(sel => {
      sel.onchange = () => {
        const uid = sel.getAttribute('data-user');
        const unitEl = document.querySelector(`#w-team input[data-unit="${uid}"]`);
        if (unitEl) unitEl.hidden = sel.value !== 'department';
        collect();
      };
    });
    document.querySelectorAll('#w-team input[data-unit]').forEach(inp => { inp.oninput = collect; });
    const n = document.querySelector('#w-name'); if (n) n.oninput = collect;
    const s = document.querySelector('#w-summary'); if (s) s.oninput = collect;
    const d = document.querySelector('#w-due'); if (d) d.onchange = collect;
  };

  const loadTeam = async () => {
    try {
      const r = await api('/api/cases/team-options');
      teamOptions = r.users.filter(u => u.email !== state.user.email);
    } catch (e) { teamOptions = []; }
  };

  render();
}

/* ============================================================
   SWITCH TEST USER (sample mode, admin only, server-enforced)
   ============================================================ */
async function switchUser() {
  try {
    const r = await api('/api/cases/switchable');
    const rows = r.users.map(u => `
      <button class="search-item" data-id="${u.id}" style="width:100%;text-align:left;margin-bottom:6px">
        <strong>${esc(u.name)} — ${esc(roleLabel(u.role))}${u.unit ? ' · ' + esc(u.unit) : ''}</strong>
        <span>${esc(u.email)}</span>
      </button>`).join('');
    const m = openModal(`
      <h2 id="modal-title">Switch test user</h2>
      <p class="small" style="color:var(--ink-2)">Sample mode only. You will really be signed in as the person you pick —
      every rule is enforced as if they logged in themselves. Your own session is restored with “Switch back”.</p>
      <div class="small" style="max-height:320px;overflow:auto">${rows}</div>
      <div class="modal-actions"><button class="btn" id="sw-cancel">Cancel</button></div>`, { wide: true });
    document.querySelectorAll('.search-item[data-id]', m).forEach(b => {
      b.onclick = async () => {
        try {
          await api('/api/cases/switch-user', { method: 'POST', body: { userId: Number(b.dataset.id) } });
          closeModal();
          location.reload();
        } catch (e) { toast(e.message, 'bad', 6000); }
      };
    });
    document.querySelector('#sw-cancel', m).onclick = closeModal;
  } catch (e) { toast(e.message, 'bad'); }
}

window.CasesUI = { list, wizard, switchUser, workspace: null, portfolio: null,
  stageBar, moneyTrio, emptyState, TAB_LABELS, SEV_BADGE, SEV_WORD, STAGES };
})();
