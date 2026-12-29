'use strict';
/* ============================================================
   Case-first layer: case list (first screen), new-case wizard,
   test-user switcher (sample mode), case workspace shell.
   Steps 3-6 append the workspace tabs below.
   All figures come from the server — this file only renders.
   ============================================================ */
(() => {
const { api, esc, num, money, state, setActiveNav, roleLabel,
  fmtDate, fmtDateTime, toast, openModal, closeModal, confirmDialog, nextSeq, armTips } = window.__DL;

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
  const stage = params.get('stage') || '';
  const sector = params.get('sector') || '';
  const owner = params.get('owner') || '';
  const waitingOnly = params.get('waiting') === '1';
  const qs = (over = {}) => {
    const p = new URLSearchParams({
      tab, sort, q,
      ...(stage ? { stage } : {}), ...(sector ? { sector } : {}),
      ...(owner ? { owner } : {}), ...(waitingOnly ? { waiting: '1' } : {}),
      ...over,
    });
    [...p.entries()].forEach(([k, v]) => { if (v === '' || v == null) p.delete(k); });
    return p.toString();
  };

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
    <div class="row no-print case-filters" style="gap:10px;margin-bottom:10px;flex-wrap:wrap">
      <input type="search" id="case-q" placeholder="Search cases…" value="${esc(q)}"
        aria-label="Search cases" style="flex:1;min-width:180px;max-width:320px">
      <label class="small muted" for="case-stage">Stage</label>
      <select id="case-stage" aria-label="Filter by stage">
        <option value="">All stages</option>
      </select>
      <label class="small muted" for="case-sector">Sector</label>
      <select id="case-sector" aria-label="Filter by sector">
        <option value="">All sectors</option>
      </select>
      <label class="small muted" for="case-owner">Owner</label>
      <select id="case-owner" aria-label="Filter by owner">
        <option value="">Anyone</option>
      </select>
      <label class="issue-check small" style="display:flex;gap:7px;align-items:center;margin:0">
        <input type="checkbox" id="case-waiting" ${waitingOnly ? 'checked' : ''}>
        Waiting on me only
      </label>
      <label class="small muted" for="case-sort">Sort</label>
      <select id="case-sort" aria-label="Sort cases">
        <option value="updated" ${sort === 'updated' ? 'selected' : ''}>Last update</option>
        <option value="due" ${sort === 'due' ? 'selected' : ''}>Due date</option>
        <option value="severity" ${sort === 'severity' ? 'selected' : ''}>Severity</option>
        <option value="money" ${sort === 'money' ? 'selected' : ''}>Money we may be losing</option>
      </select>
      <button class="btn btn-sm" id="case-clear" ${stage || sector || owner || waitingOnly || q ? '' : 'hidden'}>Clear filters</button>
    </div>
    <div class="small muted no-print" id="case-filter-note" style="margin-bottom:10px"></div>
    <div class="case-list" id="case-list">
      <div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div>
    </div>`;

  try {
    const data = await api(`/api/cases?${qs()}`);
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
      location.hash = `#/cases?${qs({ sort: e.target.value })}`;
    };
    // Filter dropdowns: values come from the server (only what you can see).
    const f = data.filters || { stages: [], sectors: [], owners: [] };
    const fill = (sel, options, current) => {
      const el = document.querySelector(sel);
      if (!el) return;
      const first = el.querySelector('option');
      el.innerHTML = (first ? first.outerHTML : '') + options.map(o =>
        `<option value="${esc(o.value)}" ${o.value === current ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
      el.onchange = () => { location.hash = `#/cases?${qs({ [el.dataset.key]: el.value })}`; };
    };
    const stageEl = document.querySelector('#case-stage');
    if (stageEl) stageEl.dataset.key = 'stage';
    const sectorEl = document.querySelector('#case-sector');
    if (sectorEl) sectorEl.dataset.key = 'sector';
    const ownerEl = document.querySelector('#case-owner');
    if (ownerEl) ownerEl.dataset.key = 'owner';
    fill('#case-stage', (f.stages || []).map(v => ({ value: v, label: v })), stage);
    fill('#case-sector', (f.sectors || []).map(v => ({ value: v, label: v })), sector);
    fill('#case-owner',
      [{ value: 'me', label: 'Me' }, ...(f.owners || []).map(o => ({ value: String(o.id), label: o.name }))],
      owner);
    const wEl = document.querySelector('#case-waiting');
    if (wEl) {
      wEl.onchange = () => {
        location.hash = `#/cases?${qs({ waiting: wEl.checked ? '1' : '' })}`;
      };
    }
    const clearEl = document.querySelector('#case-clear');
    if (clearEl) clearEl.onclick = () => { location.hash = '#/cases?tab=all'; };
    const noteEl = document.querySelector('#case-filter-note');
    if (noteEl) {
      const bits = [];
      if (q) bits.push(`search “${esc(q)}”`);
      if (stage) bits.push(`stage ${esc(stage)}`);
      if (sector) bits.push(`sector ${esc(sector)}`);
      if (owner) bits.push(`owner ${esc(owner === 'me' ? 'me' : ((f.owners || []).find(o => String(o.id) === owner) || {}).name || owner)}`);
      if (waitingOnly) bits.push('waiting on me');
      noteEl.innerHTML = bits.length
        ? `${bits.length} filter${bits.length === 1 ? '' : 's'} on: ${bits.join(' · ')} — showing ${(data.cases || []).length} of ${data.counts ? data.counts.all : 0} cases you can see.`
        : '';
    }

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
          ${c.sector ? `<span class="badge badge-neutral">${esc(c.sector)}</span>` : ''}
          <span>Owner: ${c.owner ? esc(c.owner.name) : '—'}</span>
          <span title="${esc((c.people || []).map(p => `${p.name} (${p.caseRolePlain})`).join(', ') || 'Nobody yet')}">
            ${num(c.peopleCount || 0)} ${(c.peopleCount || 0) === 1 ? 'person' : 'people'}${
              (c.people || []).length ? ': ' + esc((c.people || []).slice(0, 3).map(p => p.name.split(' ')[0]).join(', '))
                + ((c.people || []).length > 3 ? ` +${(c.people || []).length - 3}` : '') : ''}
          </span>
          <span>Due ${c.dueDate ? esc(fmtDate(c.dueDate)) : '—'}</span>
          <span title="${esc(c.lastActivity && c.lastActivity.by ? 'By ' + c.lastActivity.by : '')}">
            Last activity: ${esc((c.lastActivity && c.lastActivity.label) || 'None yet')}
            ${c.lastActivity && c.lastActivity.at ? '· ' + esc(fmtDateTime(c.lastActivity.at)) : ''}
          </span>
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
      `<div class="alert alert-error" role="alert">${esc(e.message)} <button class="btn btn-sm" data-reload="1">Try again</button></div>`;
  }
}

/* ============================================================
   NEW CASE — 4 steps, saved as a draft (on this device until created)
   ============================================================ */
/**
 * The wizard draft lives in TWO places, on purpose:
 *   - the account (`/api/drafts/case-wizard`), so a refresh, a sign-out, a
 *     different browser or a different machine all find it again;
 *   - this device's storage, so it still works if the network drops mid-sentence.
 * The account copy wins when it is newer; the device copy is never enough on
 * its own, and the key is per USER so a colleague on the same laptop cannot
 * open somebody else's half-written case.
 */
const DRAFT_NAME = 'case-wizard';
function accountDraftKey() {
  const u = (window.__DL && window.__DL.state && window.__DL.state.user) || {};
  return `dl-case-draft:${u.id || 'anon'}`;
}
function loadDeviceDraft() {
  try { return JSON.parse(localStorage.getItem(accountDraftKey()) || '{}'); } catch (e) { return {}; }
}
function saveDeviceDraft(d) {
  try { localStorage.setItem(accountDraftKey(), JSON.stringify(d)); } catch (e) { /* private mode */ }
}
function clearDeviceDraft() {
  try { localStorage.removeItem(accountDraftKey()); } catch (e) { /* private mode */ }
}

/** Newest of the two copies. Never throws: a draft is a convenience, not a gate. */
async function loadDraft() {
  const local = loadDeviceDraft();
  let server = {};
  try {
    const r = await api(`/api/drafts/${DRAFT_NAME}`);
    if (r && r.payload) server = { ...r.payload, savedAt: r.updatedAt };
  } catch (e) { /* offline: the device copy is still there */ }
  const newer = (a, b) => new Date(a || 0) > new Date(b || 0);
  if (server.savedAt && (!local.savedAt || newer(server.savedAt, local.savedAt))) {
    saveDeviceDraft(server);
    return { ...server, __restored: 'account' };
  }
  if (local.savedAt) return { ...local, __restored: 'device' };
  return local;
}

let draftSaveTimer = null;
function saveDraft(d) {
  d.savedAt = new Date().toISOString();
  saveDeviceDraft(d);
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    api(`/api/drafts/${DRAFT_NAME}`, { method: 'PUT', body: { payload: d } })
      .catch(() => { /* device copy already holds it */ });
  }, 400);
}

function clearDraft() {
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  clearDeviceDraft();
  api(`/api/drafts/${DRAFT_NAME}`, { method: 'DELETE' }).catch(() => { /* next save overwrites */ });
}

async function wizard() {
  const seq = nextSeq();
  setActiveNav('cases');
  const v = document.querySelector('#view');
  let draft = await loadDraft();
  let step = Number(draft.step) >= 1 && Number(draft.step) <= 4 ? Number(draft.step) : 1;
  if (draft.__restored && draft.savedAt) {
    const when = new Date(draft.savedAt).toLocaleString();
    toast(draft.__restored === 'account'
      ? `Picked up where you left off — your draft from ${when} came back from your account.`
      : `Picked up where you left off — draft from ${when} on this device.`, 'ok', 6000);
  }
  if (!draft.name && !draft.summary) draft = { name: '', summary: '', sector: '', ownerUserId: '', dueDate: '', team: [], checks: true };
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
        <span class="small muted" id="wiz-draft-note">${draft.savedAt
          ? `Draft saved ${esc(new Date(draft.savedAt).toLocaleString())} — kept on your account, so a refresh or a sign-out will not lose it.`
          : 'Your draft is kept on your account as you type.'}</span>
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
      <div class="field"><label for="w-sector">Sector (optional)</label>
        <input id="w-sector" maxlength="60" list="w-sector-list"
          placeholder="e.g. Technology services" value="${esc(draft.sector || '')}">
        <datalist id="w-sector-list">
          ${['Technology services', 'Vehicles and equipment', 'Power generation', 'Oil and gas', 'Banking',
            'Insurance', 'Telecoms', 'FMCG', 'Construction', 'Logistics', 'Healthcare', 'Public sector']
            .map(v => `<option value="${esc(v)}"></option>`).join('')}
        </datalist>
        <p class="small muted">The industry this case is about. Shown on the case list and used for filtering.</p></div>
      <div class="field"><label for="w-due">Due date (optional)</label>
        <input id="w-due" type="date" value="${esc(draft.dueDate || '')}"></div>`;
    if (step === 2) return `
      <div class="field"><label for="w-owner">Case owner</label>
        <select id="w-owner">
          <option value="">Me (${esc(state.user.name)})</option>
          ${teamOptions.map(u => `<option value="${u.id}" ${String(draft.ownerUserId) === String(u.id) ? 'selected' : ''}>${esc(u.name)} — ${esc(roleLabel(u.role))}</option>`).join('')}
        </select>
        <p class="small muted">The person answerable for this case. Defaults to you.</p></div>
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
          ${draft.sector ? `<span class="badge badge-neutral">${esc(draft.sector)}</span>` : ''}
          <span>Owner: ${esc((teamOptions.find(u => String(u.id) === String(draft.ownerUserId)) || {}).name || state.user.name)}</span>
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
    if (back) back.onclick = () => { collect(); step--; draft.step = step; saveDraft(draft); render(); };
    wireUnits();
    document.querySelector('#wiz-next').onclick = async () => {
      collect();
      if (step === 1) {
        if ((draft.name || '').trim().length < 3) { toast('Give the case a short name first (3+ characters).', 'bad'); return; }
      }
      if (step < 4) {
        step++;
        draft.step = step;
        saveDraft(draft);
        if (step === 2 && !teamOptions.length) await loadTeam();
        render();
        return;
      }
      // create
      try {
        const r = await api('/api/cases', { method: 'POST', body: {
          name: draft.name, summary: draft.summary, sector: draft.sector || null,
          ownerUserId: draft.ownerUserId ? Number(draft.ownerUserId) : null,
          dueDate: draft.dueDate || null,
          team: (draft.team || []).filter(t => t.caseRole).map(t => ({ userId: t.userId, caseRole: t.caseRole, unit: t.unit })),
        } });
        clearDraft();
        toast(r.message || 'Case created as a draft.', 'good');
        location.hash = '#/cases/' + r.id;
      } catch (e) { toast(e.message, 'bad', 6000); }
    };
  };

  const collect = () => {
    draft.step = step; // refreshing on step 3 comes back to step 3
    const g = (s) => { const el = document.querySelector(s); return el ? el.value : undefined; };
    if (step === 1) {
      draft.name = g('#w-name') != null ? g('#w-name') : draft.name;
      draft.summary = g('#w-summary') != null ? g('#w-summary') : draft.summary;
      draft.sector = g('#w-sector') != null ? g('#w-sector') : draft.sector;
      draft.dueDate = g('#w-due') != null ? g('#w-due') : draft.dueDate;
    } else if (step === 2) {
      const ownerEl = document.querySelector('#w-owner');
      if (ownerEl) draft.ownerUserId = ownerEl.value || '';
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
    const sec = document.querySelector('#w-sector'); if (sec) sec.oninput = collect;
    const own = document.querySelector('#w-owner'); if (own) own.onchange = collect;
  };

  const loadTeam = async () => {
    try {
      const r = await api('/api/cases/team-options');
      teamOptions = r.users.filter(u => u.email !== state.user.email);
    } catch (e) { teamOptions = []; }
  };

  // Coming back on step 2/3 needs the team list before the step can draw.
  if (step >= 2 && !teamOptions.length) await loadTeam();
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


/* ============================================================
   CASE WORKSPACE — same case, same numbers, role-built views
   ============================================================ */
const DECISION_WORD = {
  expected: 'Expected value (not cash)', case_action_approved: 'Action approved',
  case_action_rejected: 'Action rejected',
  received: 'Money received — needs second check', received_verified: 'Money received ✓ verified',
  case_signed_off: 'Signed off by Executive', proposed: 'Proposed', approved: 'Approved',
  rejected: 'Rejected', started: 'Started', completed: 'Completed',
};
const EVENT_WORD = {
  case_created: 'Case created', stage_change: 'Stage changed', team_added: 'Teammate added',
  team_removed: 'Teammate removed', action_proposed: 'Action proposed', action_approved: 'Action approved',
  action_rejected: 'Action rejected', action_started: 'Action started', action_completed: 'Action completed',
  expected_entered: 'Expected value entered', money_received: 'Money received (needs second check)',
  money_verified: 'Second check done', signed_off: 'Signed off', commented: 'Comment',
  handoff: 'Handoff', handoff_closed: 'Handoff closed', exported: 'Export',
};
const HANDOFF_WORD = {
  send_for_approval: 'Send for approval', assign_department: 'Assign to department',
  ask_for_proof: 'Ask for more proof', return_to_analyst: 'Return to analyst',
};

async function workspace(id, tab) {
  const seq = nextSeq();
  setActiveNav('cases');
  const v = document.querySelector('#view');
  tab = TAB_LABELS[tab] ? tab : 'overview';
  v.innerHTML = `<a class="small" href="#/cases">← Cases</a>
    <div class="skeleton" style="height:34px;width:55%;margin-top:8px"></div>
    <div class="skeleton" style="height:110px;margin-top:12px"></div>
    <div class="skeleton" style="height:240px;margin-top:12px"></div>`;

  let H;
  try {
    H = await api('/api/cases/' + id);
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== window.__DL.getSeq()) return;
    v.innerHTML = `<a class="small" href="#/cases">← Cases</a>
      <div class="alert alert-error" role="alert" style="margin-top:10px">${esc(e.message)}</div>
      ${e.status === 404 ? '<p class="small muted">If you expected to see this case, ask a case Admin to add you to the team.</p>' : ''}`;
    return;
  }
  if (seq !== window.__DL.getSeq()) return;

  const c = H.case;
  const role = H.myRole;
  const level = H.levels[tab] || 'none';
  const canSee = level !== 'none';

  const renderHeader = () => {
    const si = H.stageInfo;
    const stageActions = [];
    if (si.canAdvance) stageActions.push(`<button class="btn btn-primary btn-sm" id="stage-advance">Move to “${esc(si.next)}” →</button>`);
    if (si.canBack) stageActions.push(`<button class="btn btn-sm" id="stage-back">← Move back…</button>`);
    return `
      <a class="small" href="#/cases">← Cases</a>
      <div class="spread" style="margin-top:6px;align-items:flex-start">
        <div style="min-width:0">
          <h1 style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            ${esc(c.name)}
            ${c.sample ? `<span class="badge badge-sample" title="${esc(c.sampleLabel)}">SAMPLE</span>` : ''}
            <span class="badge badge-neutral">${esc(c.stage)}</span>
            <span class="badge ${SEV_BADGE[c.severity] || 'badge-neutral'}">${SEV_WORD[c.severity] || esc(c.severity)}</span>
          </h1>
          <p class="page-sub" style="max-width:80ch">${esc(c.summary || '')}</p>
          <p class="case-meta" style="margin-top:-4px">
            ${c.sector ? `<span class="badge badge-neutral">${esc(c.sector)}</span>` : ''}
            <span>Owner: <strong>${esc((c.owner && c.owner.name) || '—')}</strong></span>
            <span>Opened ${esc(fmtDate(c.createdAt))}</span>
            <span>Last activity: ${esc((c.lastActivity && c.lastActivity.label) || 'none yet')}${c.lastActivity && c.lastActivity.by ? ` — ${esc(c.lastActivity.by)}` : ''}${c.lastActivity && c.lastActivity.at ? ' · ' + esc(fmtDateTime(c.lastActivity.at)) : ''}</span>
          </p>
          ${c.sample ? `<p class="small muted" style="margin-top:-6px">${esc(c.sampleLabel)} — public annual-report figures, not verified findings.</p>` : ''}
        </div>
        <div class="row no-print" style="gap:8px;flex-wrap:wrap">${stageActions.join('')}</div>
      </div>
      ${stageBar(c.stage)}
      <p class="stage-responsible">${si.responsibleRole
        ? `Next step is with the <strong>${esc(si.responsibleRolePlain)}</strong>${si.responsibleName ? ` — ${esc(si.responsibleName)}` : ''}. Due ${c.dueDate ? esc(fmtDate(c.dueDate)) : 'not set'}.`
        : `Case closed.${c.dueDate ? ' Was due ' + esc(fmtDate(c.dueDate)) + '.' : ''}`}</p>
      <div class="viewing-banner" style="position:static;border:1px solid var(--line);border-radius:10px;margin-bottom:12px">
        <span>${esc(H.banner)}</span>
      </div>
      <div class="row no-print" style="gap:8px;flex-wrap:wrap;margin-bottom:6px">
        ${H.openHandoffs.length ? H.openHandoffs.map(h => `
          <span class="waiting-badge" title="${esc(h.note)}">⏳ ${esc(HANDOFF_WORD[h.kind] || 'Handoff')}: ${esc(h.note.slice(0, 60))}</span>
          <button class="btn btn-sm" data-close-handoff="${h.id}">Mark done</button>`).join('') : ''}
        ${H.waiting.waiting ? `<span class="waiting-badge">⏳ ${esc(H.waiting.reason)}</span>` : ''}
        <a class="btn btn-sm" href="#/cases/${id}/report" title="Stakeholder report — print or save as PDF">Report ↗</a>
      </div>
      ${moneyTrio(H.stats)}
      <div class="tab-strip no-print" role="tablist" aria-label="Case sections">
        ${H.tabs.filter(t => (H.levels[t] || 'none') !== 'none').map(t => `
          <button role="tab" data-goto="${t}" aria-selected="${t === tab}">${esc(TAB_LABELS[t])}</button>`).join('')}
      </div>
      <div id="tab-body"></div>`;
  };

  const wireHeader = () => {
    document.querySelectorAll('[data-goto]').forEach(b => {
      b.onclick = () => { location.hash = `#/cases/${id}/${b.dataset.goto}`; };
    });
    document.querySelectorAll('[data-close-handoff]').forEach(b => {
      b.onclick = async () => {
        try {
          const r = await api(`/api/cases/${id}/handoffs/${b.dataset.closeHandoff}/close`, { method: 'POST', body: {} });
          toast(r.message, 'good'); workspace(id, tab);
        } catch (e) { toast(e.message, 'bad'); }
      };
    });
    const adv = document.querySelector('#stage-advance');
    if (adv) adv.onclick = async () => {
      const to = H.stageInfo.next;
      let reason = '';
      if (to === 'Closed') {
        const m = openModal(`<h2 id="modal-title">Close this case</h2>
          <p class="small">Closing is a sign-off. What was decided and why? (Required.)</p>
          <div class="field"><label for="cl-note">Sign-off note</label><textarea id="cl-note" rows="3" maxlength="400"></textarea></div>
          <div class="modal-actions"><button class="btn" id="cl-cancel">Cancel</button>
          <button class="btn btn-primary" id="cl-ok">Close case</button></div>`);
        document.querySelector('#cl-cancel', m).onclick = closeModal;
        const okb = document.querySelector('#cl-ok', m);
        okb.disabled = true;
        document.querySelector('#cl-note', m).oninput = (e) => { okb.disabled = e.target.value.trim().length < 5; };
        const proceed = await new Promise(res => {
          okb.onclick = () => { reason = document.querySelector('#cl-note', m).value.trim(); closeModal(); res(true); };
          document.querySelector('#cl-cancel', m).onclick = () => { closeModal(); res(false); };
        });
        if (!proceed) return;
      } else {
        const yes = await confirmDialog({ title: 'Move this case forward?',
          message: `“${esc(c.stage)}” → “${esc(to)}”. The person responsible for the next step will see it in their waiting list.`,
          confirmLabel: 'Move forward' });
        if (!yes) return;
      }
      try {
        const r = await api(`/api/cases/${id}/stage`, { method: 'POST', body: { to, reason } });
        toast(r.message, 'good'); workspace(id, tab);
      } catch (e) { toast(e.message, 'bad', 6000); }
    };
    const back = document.querySelector('#stage-back');
    if (back) back.onclick = async () => {
      const to = H.stageInfo.back;
      const m = openModal(`<h2 id="modal-title">Move back a step?</h2>
        <p class="small">“${esc(c.stage)}” → “${esc(to)}”. A reason is required — it goes into the case history.</p>
        <div class="field"><label for="bk-reason">Reason</label><textarea id="bk-reason" rows="3" maxlength="400"></textarea></div>
        <div class="modal-actions"><button class="btn" id="bk-cancel">Cancel</button>
        <button class="btn btn-primary" id="bk-ok" disabled>Move back</button></div>`);
      document.querySelector('#bk-cancel', m).onclick = closeModal;
      const okb = document.querySelector('#bk-ok', m);
      document.querySelector('#bk-reason', m).oninput = (e) => { okb.disabled = e.target.value.trim().length < 5; };
      okb.onclick = async () => {
        const reason = document.querySelector('#bk-reason', m).value.trim();
        closeModal();
        try {
          const r = await api(`/api/cases/${id}/stage`, { method: 'POST', body: { to, reason } });
          toast(r.message, 'good'); workspace(id, tab);
        } catch (e) { toast(e.message, 'bad', 6000); }
      };
    };
  };

  let body = null;
  const load = async (path, renderer) => {
    body.innerHTML = '<div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div>';
    try {
      const data = await api(path);
      if (seq !== window.__DL.getSeq()) return;
      renderer(data);
      armTips();
    } catch (e) {
      if (e.message === 'Signed out.' || seq !== window.__DL.getSeq()) return;
      const msg = e.status === 403
        ? esc(e.error || e.message)
        : esc(e.message);
      body.innerHTML = `<div class="alert alert-error" role="alert">${msg}</div>`;
    }
  };

  v.innerHTML = renderHeader();
  body = document.querySelector('#tab-body');
  wireHeader();

  if (!canSee) {
    body.innerHTML = `<div class="empty-state"><div class="big" aria-hidden="true">🔒</div>
      <h3>This section is hidden for your role</h3>
      <p>${esc(H.myRolePlain)}s do not open the ${esc(TAB_LABELS[tab])} tab on a case. The server refuses it too — hiding is only the polite part.</p>
      <a class="btn btn-primary" href="#/cases/${id}">Back to Overview</a></div>`;
    return;
  }

  /* ---------------- tab renderers ---------------- */
  const renderers = {
    async overview() {
      await load(`/api/cases/${id}/findings`, (fdata) => {
        const top = fdata.findings.slice(0, 3);
        let roleBlock = '';
        if (role === 'executive') {
          roleBlock = `
            <div class="card section" style="margin-top:0">
              <div class="card-title"><h2 style="margin:0">Your decision view</h2><span class="badge badge-info">plain words</span></div>
              <ul class="small" style="color:var(--ink-2);line-height:1.8;padding-left:18px;margin:0">
                <li><strong>Money we may be losing:</strong> ${money(H.stats.found)} (found — not proven, not recovered)</li>
                <li><strong>Stage:</strong> ${esc(c.stage)} — next with ${esc(H.stageInfo.responsibleRolePlain || 'nobody')}</li>
                <li><strong>Waiting for you:</strong> ${H.stats.proposed} action${H.stats.proposed === 1 ? '' : 's'} to approve${H.waiting.waiting ? ` · ${esc(H.waiting.reason)}` : ''}</li>
                <li><strong>Deadline:</strong> ${c.dueDate ? esc(fmtDate(c.dueDate)) : 'no due date set'}</li>
                <li><strong>Top points:</strong> ${top.length ? top.map(f => esc(f.title)).join(' · ') : 'no flags yet'}</li>
              </ul>
              <p class="small muted" style="margin:8px 0 0">Raw data stays hidden on the Data tab — open a finding’s evidence when you need the rows.</p>
            </div>`;
        } else if (role === 'department') {
          roleBlock = `
            <div class="card section" style="margin-top:0">
              <div class="card-title"><h2 style="margin:0">My part</h2><span class="badge badge-info">your unit only</span></div>
              <ul class="small" style="color:var(--ink-2);line-height:1.8;padding-left:18px;margin:0">
                <li><strong>Your unit:</strong> ${esc((H.members.find(m => m.userId === state.user.id) || {}).unit || state.user.businessUnit || '—')}</li>
                <li><strong>Due:</strong> ${c.dueDate ? esc(fmtDate(c.dueDate)) : 'not set'}</li>
                <li><strong>Proof needed:</strong> ${H.openHandoffs.length ? esc(H.openHandoffs.map(h => h.note).join(' · ')) : 'nothing asked of you right now'}</li>
                <li><strong>Tasks for you:</strong> see the Actions tab — other units’ names and amounts are hidden.</li>
              </ul>
            </div>`;
        } else if (role === 'admin') {
          roleBlock = `
            <div class="card section" style="margin-top:0">
              <div class="card-title"><h2 style="margin:0">Admin quick links</h2></div>
              <div class="row" style="gap:8px;flex-wrap:wrap">
                <a class="btn btn-sm" href="#/cases/${id}/team">Team &amp; access</a>
                <a class="btn btn-sm" href="#/cases/${id}/data">Data sources</a>
                <a class="btn btn-sm" href="#/admin/matrix">Access table</a>
                <a class="btn btn-sm" href="#/cases/${id}/activity">History of who did what</a>
                <a class="btn btn-sm" href="#/admin/security">Security log</a>
              </div>
              <p class="small muted" style="margin:8px 0 0">Money approvals still need an Executive on this case — you cannot approve them yourself unless you are also on the team as Executive.</p>
            </div>`;
        } else {
          roleBlock = `
            <div class="card section" style="margin-top:0">
              <div class="card-title"><h2 style="margin:0">Analyst workspace</h2><span class="badge badge-neutral">full detail</span></div>
              <p class="small" style="color:var(--ink-2);margin:0">Source rows on the Data tab, what-if runs on Analysis, drafts and proposals under Actions, and every comment in Activity. ${H.stageInfo.canAdvance ? `<strong>You can move this case to “${esc(H.stageInfo.next)}”.</strong>` : ''}</p>
            </div>`;
        }
        const wait = H.waitingOn || [];
        body.innerHTML = `
          ${roleBlock}
          <div class="grid grid-2 section">
            <div class="card" style="margin-top:0">
              <div class="card-title"><h2 style="margin:0">Next step</h2>
                <span class="badge badge-neutral">${esc(c.stage)}</span></div>
              <p class="small" style="color:var(--ink-2);margin:0">
                ${H.stageInfo.next
                  ? `Move to <strong>${esc(H.stageInfo.next)}</strong> — with the <strong>${esc(H.stageInfo.responsibleRolePlain || 'team')}</strong>${H.stageInfo.responsibleName ? ` (${esc(H.stageInfo.responsibleName)})` : ''}.`
                  : 'This case is closed. Nothing is waiting on anyone.'}
                ${c.dueDate ? ` Due ${esc(fmtDate(c.dueDate))}.` : ' No due date set.'}
              </p>
              ${H.stageInfo.canAdvance ? `<p class="small muted" style="margin:8px 0 0">You can move it forward from the button at the top of this page.</p>` : ''}
            </div>
            <div class="card" style="margin-top:0">
              <div class="card-title"><h2 style="margin:0">Who is waiting on whom</h2>
                <span class="small muted">${wait.length ? wait.length + ' item' + (wait.length === 1 ? '' : 's') : 'nobody'}</span></div>
              ${wait.length ? `<ul class="small" style="color:var(--ink-2);line-height:1.7;padding-left:18px;margin:0">
                ${wait.map(w => `<li><strong>${esc(w.who)}</strong>${w.whoRole ? ` <span class="muted">(${esc(w.whoRole)})</span>` : ''} — ${esc(w.what)}
                  <span class="muted">· since ${esc(fmtDateTime(w.since))}</span></li>`).join('')}
              </ul>` : '<p class="small muted" style="margin:0">Nobody is waiting on anyone right now.</p>'}
            </div>
          </div>
          <div class="grid grid-3 section">
            <div class="kpi"><div class="kpi-label">Open flags</div><div class="kpi-value">${num(H.stats.openFindings)}</div>
              <div class="kpi-hint">found by the checks — linked to source rows</div></div>
            <div class="kpi"><div class="kpi-label">Actions waiting</div><div class="kpi-value">${num(H.stats.proposed)}</div>
              <div class="kpi-hint">proposed, not yet approved</div></div>
            <div class="kpi"><div class="kpi-label">Due date</div>
              <div class="kpi-value" style="font-size:18px">${c.dueDate ? esc(fmtDate(c.dueDate)) : '—'}</div>
              <div class="kpi-hint">${c.dueDate ? 'when this case should be finished' : 'no due date set'}</div></div>
          </div>
          <div class="card section">
            <div class="card-title"><h2 style="margin:0">Top flags on this case</h2>
              <a class="small" href="#/cases/${id}/findings">All findings →</a></div>
            ${top.length ? `<ul class="small" style="color:var(--ink-2);line-height:1.9;padding-left:18px;margin:0">
              ${top.map(f => `<li><span class="badge ${SEV_BADGE[f.severity] || 'badge-neutral'}">${esc(f.severity)}</span>
                <a href="#/findings/${f.id}">${esc(f.title)}</a>
                ${f.value > 0 ? ` — <strong>${money(f.value, f.currency)}</strong> found` : ''}</li>`).join('')}
            </ul>` : '<p class="small muted" style="margin:0">No flags yet. Once data arrives, the standard checks run and anything unusual appears here with its source.</p>'}
          </div>
          ${H.sample ? `<p class="small muted">Sample case — every figure comes from public annual reports and is labelled with its source. Not a verified finding.</p>` : ''}`;
      });
    },

    async data() {
      await load(`/api/cases/${id}/data`, (d) => {
        if (!d.figures.length) {
          body.innerHTML = `<div class="empty-state"><div class="big" aria-hidden="true">📁</div>
            <h3>No figures linked yet</h3><p>${esc(d.note)}</p>
            ${['admin', 'analyst'].includes(role) ? '<a class="btn btn-primary" href="#/data">Go to Data &amp; uploads</a>' : ''}</div>`;
          return;
        }
        body.innerHTML = `
          <div class="alert alert-info" role="status">${esc(d.note)}</div>
          <div class="card section" style="margin-top:0">
            <div class="card-title"><h2 style="margin:0">Figures from the public reports</h2>
              <span class="small muted">source shown next to every figure</span></div>
            <div class="table-wrap"><table class="data cards">
              <thead><tr><th>Period</th><th>Figure</th><th>Amount</th><th>Source</th><th>Audited?</th></tr></thead>
              <tbody>${d.figures.map(f => `
                <tr>
                  <td data-label="Period">${esc(f.period)}</td>
                  <td data-label="Figure">${esc(plainMetric(f.metric))}</td>
                  <td data-label="Amount"><strong>${money(f.value, f.currency)}</strong>${f.note ? `<br><span class="small muted">${esc(f.note)}</span>` : ''}</td>
                  <td data-label="Source">${esc(f.source)}</td>
                  <td data-label="Audited?">${f.audited === 'yes' ? 'Yes' : f.audited === 'no' ? 'No — sources disagree' : 'Not stated'}</td>
                </tr>`).join('')}</tbody>
            </table></div>
            <p class="small muted" style="margin-top:8px">Datasets on this company: ${d.datasets.length ? d.datasets.map(x => esc(x.name)).join(' · ') : 'none yet'}.
            ${d.riskScore != null ? ` Worry score from these figures: <strong>${d.riskScore}</strong>/100.` : ''}</p>
          </div>`;
      });
    },

    async findings() {
      await load(`/api/cases/${id}/findings`, (f) => {
        if (!f.findings.length) {
          body.innerHTML = `<div class="empty-state"><div class="big" aria-hidden="true">🔍</div>
            <h3>Nothing unusual found yet</h3><p>${esc(f.note)}</p></div>`;
          return;
        }
        body.innerHTML = `
          <div class="card" style="margin-top:0">
            <div class="card-title"><h2 style="margin:0">Findings</h2>
              <span class="small muted">${esc(f.note)}</span></div>
            <div class="table-wrap"><table class="data cards">
              <thead><tr><th>Severity</th><th>What we found</th><th>Amount (found)</th><th>Status</th></tr></thead>
              <tbody>${f.findings.map(x => `
                <tr>
                  <td data-label="Severity"><span class="badge ${SEV_BADGE[x.severity] || 'badge-neutral'}">${esc(x.severity)}</span></td>
                  <td data-label="What we found"><a href="#/findings/${x.id}">${esc(x.title)}</a>
                    ${x.unit ? `<br><span class="small muted">${esc(x.unit)}</span>` : ''}</td>
                  <td data-label="Amount (found)">${x.value > 0 ? `<strong>${money(x.value, x.currency)}</strong><br><span class="small muted">found, not recovered</span>` : '—'}</td>
                  <td data-label="Status">${x.status === 'resolved' ? 'Resolved' : x.status === 'dismissed' ? 'Dismissed' : 'Open'}</td>
                </tr>`).join('')}</tbody>
            </table></div>
          </div>`;
      });
    },
    async analysis() {
      await load(`/api/cases/${id}/analysis${location.hash.includes('slip') ? '' : ''}`, (a) => {
        if (!a.available) {
          body.innerHTML = `<div class="empty-state"><div class="big" aria-hidden="true">📈</div>
            <h3>Not enough figures to analyse yet</h3><p>${esc(a.note)}</p></div>`;
          return;
        }
        const D = a.derived || {};
        const S = a.scenarios || {};
        const canRun = ['edit'].includes(level);
        const kpi = (label, value, hint) => `<div class="kpi"><div class="kpi-label">${esc(label)}</div>
          <div class="kpi-value">${value}</div><div class="kpi-hint">${esc(hint)}</div></div>`;
        body.innerHTML = `
          <div class="grid grid-3 section" style="margin-top:0">
            ${kpi('Worry score', D.riskScore != null ? `${D.riskScore}/100` : '—', D.riskScore != null ? 'higher = look sooner' : 'not enough components to score')}
            ${kpi('Money we may be losing', D.moneyAtRisk != null ? money(D.moneyAtRisk) : '—', 'money customers owe us + work not yet billed')}
            ${kpi('Days sales outstanding', D.dsoDays != null ? Math.round(D.dsoDays) : '—', 'days of sales stuck as money customers owe us')}
            ${kpi('Owed vs what shareholders own', D.leverage != null ? `${D.leverage}×` : '—', 'how far borrowings exceed equity')}
            ${kpi('Money we may not get back', D.provisionCoverage != null ? `${D.provisionCoverage}% covered` : '—', 'provisions as a share of money customers owe us')}
            ${kpi('Months of sales owed', D.monthsRevenueInArrears != null ? D.monthsRevenueInArrears : '—', 'how much of a year of sales is unpaid')}
          </div>
          ${S && S.slip ? `
          <div class="card section">
            <div class="card-title"><h2 style="margin:0">What-if runs</h2>
              <span class="badge badge-neutral">server-computed</span></div>
            <div class="grid grid-2">
              <div style="padding:10px;border:1px solid var(--line);border-radius:10px">
                <strong>Payment delayed ${S.slip.slipMonths} months</strong>
                <p class="small" style="color:var(--ink-2);margin:6px 0">${esc(S.slip.formula || S.slip.note || '')}</p>
                <p class="small"><strong>${S.slip.carryCost != null ? money(S.slip.carryCost) : '—'}</strong> extra cost of waiting</p>
                ${canRun ? `<div class="row" style="gap:8px;margin-top:6px">
                  <label class="small" for="sc-slip">Months</label>
                  <input id="sc-slip" type="number" min="0" max="60" value="${S.slip.slipMonths}" style="width:80px">
                  <button class="btn btn-sm" id="sc-slip-run">Run again</button></div>` : ''}
              </div>
              <div style="padding:10px;border:1px solid var(--line);border-radius:10px">
                <strong>${S.loss.lossPct}% never paid</strong>
                <p class="small" style="color:var(--ink-2);margin:6px 0">${esc(S.loss.formula || S.loss.note || '')}</p>
                <p class="small"><strong>${S.loss.expectedLoss != null ? money(S.loss.expectedLoss) : '—'}</strong> expected loss
                · uncovered ${S.loss.uncovered != null ? money(S.loss.uncovered) : '—'}</p>
                ${canRun ? `<div class="row" style="gap:8px;margin-top:6px">
                  <label class="small" for="sc-loss">Percent</label>
                  <input id="sc-loss" type="number" min="0" max="100" value="${S.loss.lossPct}" style="width:80px">
                  <button class="btn btn-sm" id="sc-loss-run">Run again</button></div>` : ''}
              </div>
            </div>
            <p class="small muted" style="margin-top:8px">Expected loss and carry cost are estimates from the uploaded figures — not proven losses, not cash.</p>
          </div>` : ''}
          ${a.metricTable && a.metricTable.length ? `
          <div class="card section">
            <div class="card-title"><h2 style="margin:0">Every figure and its source</h2></div>
            <div class="table-wrap"><table class="data cards">
              <thead><tr><th>Figure</th><th>Period</th><th>Amount</th><th>Source</th></tr></thead>
              <tbody>${a.metricTable.map(row => {
                const cells = Array.isArray(row) ? row : [row.period, row.metric, row.value, row.source];
                return `<tr>${[0, 1, 2, 3].map(i => `<td data-label="${['Period', 'Figure', 'Amount', 'Source'][i]}">${esc(String(cells[i] == null ? '—' : cells[i]))}</td>`).join('')}</tr>`;
              }).join('')}</tbody>
            </table></div>
          </div>` : ''}`;
        const rerun = async (which) => {
          const slip = document.querySelector('#sc-slip');
          const loss = document.querySelector('#sc-loss');
          try {
            const d2 = await api(`/api/cases/${id}/analysis/run`, { method: 'POST', body: {
              slipMonths: slip ? Number(slip.value) : undefined,
              lossPct: loss ? Number(loss.value) : undefined,
            } });
            toast('What-if re-run with your numbers.', 'good');
            renderers.analysis();
          } catch (e) { toast(e.message, 'bad'); }
        };
        const b1 = document.querySelector('#sc-slip-run'); if (b1) b1.onclick = () => rerun('slip');
        const b2 = document.querySelector('#sc-loss-run'); if (b2) b2.onclick = () => rerun('loss');
      });
    },

    async actions() {
      await load(`/api/cases/${id}/actions`, (d) => {
        const canPropose = d.canPropose;
        const badge = (s) => ({ proposed: 'badge-warn', approved: 'badge-info', in_progress: 'badge-info',
          completed: 'badge-good', rejected: 'badge-bad', cancelled: 'badge-neutral' }[s] || 'badge-neutral');
        const word = (s) => ({ proposed: 'Waiting for approval', approved: 'Approved', in_progress: 'In progress',
          completed: 'Done', rejected: 'Rejected', cancelled: 'Cancelled' }[s] || s);
        body.innerHTML = `
          <div class="card" style="margin-top:0">
            <div class="card-title"><h2 style="margin:0">Actions</h2><span class="small muted">${esc(d.sod)}</span></div>
            ${d.actions.length ? d.actions.map(a => `
              <div style="padding:12px 0;border-bottom:1px solid var(--line)">
                <div class="spread">
                  <div style="flex:1;min-width:0">
                    <strong>${esc(a.title)}</strong>
                    <span class="badge ${badge(a.status)}">${esc(word(a.status))}</span>
                    ${a.iProposed ? '<span class="badge badge-neutral">You proposed this</span>' : ''}
                    ${a.unit ? `<span class="badge badge-neutral">${esc(a.unit)}</span>` : ''}
                    <p class="small muted" style="margin:4px 0">${esc(a.description || '')}</p>
                    <p class="small" style="margin:0">
                      Proposed by <strong>${esc(a.proposedByName || 'unknown')}</strong>
                      <span class="muted">· ${esc(fmtDateTime(a.proposedAt))}</span>
                      <span class="muted"> · </span>Status: <strong>${esc(word(a.status))}</strong>
                    </p>
                    <p class="small" style="margin:2px 0 0">
                      ${a.approvedByName
                        ? `Approved by <strong>${esc(a.approvedByName)}</strong>${a.approvalNote ? `: “${esc(a.approvalNote)}”` : ''}`
                        : a.status === 'proposed'
                          ? '<span class="muted">Approver: not yet decided — an Executive on this case must approve it.</span>'
                          : a.rejectionReason
                            ? `Rejected: “${esc(a.rejectionReason)}”`
                            : '<span class="muted">Approver: —</span>'}
                    </p>
                    <p class="small" style="margin:2px 0 0">Expected value: <strong>${a.expectedValue > 0 ? money(a.expectedValue, a.currency) : '—'}</strong>
                      <span class="muted"> · expected, not received</span>
                      ${a.rejectionReason && a.approvedByName ? `<br>Rejected: “${esc(a.rejectionReason)}”` : ''}
                      ${a.startedAt ? `<br><span class="muted">Work started ${esc(fmtDateTime(a.startedAt))}</span>` : ''}
                      ${a.completedAt ? `<br><span class="muted">Marked done ${esc(fmtDateTime(a.completedAt))}</span>` : ''}</p>
                  </div>
                  <div class="row no-print" style="gap:6px;flex-wrap:wrap;align-items:flex-start">
                    ${a.canApprove ? `<button class="btn btn-primary btn-sm" data-approve="${a.id}">Approve…</button>
                      <button class="btn btn-sm" data-reject="${a.id}">Reject…</button>` : ''}
                    ${a.canStart ? `<button class="btn btn-primary btn-sm" data-start="${a.id}">Start work</button>` : ''}
                    ${a.canComplete ? `<button class="btn btn-primary btn-sm" data-complete="${a.id}">Mark done…</button>` : ''}
                    ${a.status === 'proposed' && a.iProposed ? '<span class="small muted">Waiting for an Executive — you cannot approve your own proposal.</span>' : ''}
                    ${a.status === 'proposed' && role === 'executive' && a.iApproved ? '' : ''}
                  </div>
                </div>
              </div>`).join('') : '<p class="small muted">No actions on this case yet.</p>'}
            ${canPropose ? `
            <div class="section" style="margin-bottom:0">
              <h2 style="font-size:16px;margin-bottom:8px">Propose an action</h2>
              <div class="field"><label for="pa-title">Title</label>
                <input id="pa-title" maxlength="200" placeholder="What should happen, in one line"></div>
              <div class="field"><label for="pa-desc">Details</label>
                <textarea id="pa-desc" rows="2" maxlength="1000" placeholder="Who does what, and how we will know it worked"></textarea></div>
              <div class="field"><label for="pa-exp">Expected value (₦, optional)</label>
                <input id="pa-exp" type="number" min="0" step="1" placeholder="0">
                <p class="small muted">Expected only — nothing counts as received until cash is proven and double-checked.</p></div>
              <button class="btn btn-primary" id="pa-go">Propose action</button>
            </div>` : ''}
          </div>
          <p class="small muted">${esc(d.note)}</p>`;
        const pb = document.querySelector('#pa-go');
        if (pb) pb.onclick = async () => {
          try {
            const r = await api(`/api/cases/${id}/actions`, { method: 'POST', body: {
              title: document.querySelector('#pa-title').value,
              description: document.querySelector('#pa-desc').value,
              expectedValue: Number(document.querySelector('#pa-exp').value || 0),
            } });
            toast(r.message, 'good', 6000); renderers.actions();
          } catch (e) { toast(e.message, 'bad', 6000); }
        };
        const noteModal = (title, label, placeholder, min) => new Promise((resolve) => {
          const m = openModal(`<h2 id="modal-title">${esc(title)}</h2>
            <div class="field"><label for="nt-x">${esc(label)}</label>
            <textarea id="nt-x" rows="3" maxlength="500" placeholder="${esc(placeholder)}"></textarea></div>
            <div class="modal-actions"><button class="btn" id="nt-cancel">Cancel</button>
            <button class="btn btn-primary" id="nt-ok" disabled>Confirm</button></div>`);
          const ta = document.querySelector('#nt-x', m); const okb = document.querySelector('#nt-ok', m);
          ta.oninput = () => { okb.disabled = ta.value.trim().length < min; };
          document.querySelector('#nt-cancel', m).onclick = () => { closeModal(); resolve(null); };
          okb.onclick = () => { const val = ta.value.trim(); closeModal(); resolve(val); };
          ta.focus();
        });
        document.querySelectorAll('[data-approve]').forEach(b => b.onclick = async () => {
          const note = await noteModal('Approve this action', 'Approval note (why)', 'e.g. Approved — request the evidence pack this week.', 3);
          if (!note) return;
          try { const r = await api(`/api/cases/${id}/actions/${b.dataset.approve}/approve`, { method: 'POST', body: { note } });
            toast(r.message, 'good', 6000); renderers.actions(); } catch (e) { toast(e.message, 'bad', 6000); }
        });
        document.querySelectorAll('[data-reject]').forEach(b => b.onclick = async () => {
          const reason = await noteModal('Reject this action', 'Reason (required)', 'Why not — the analyst sees this.', 5);
          if (!reason) return;
          try { const r = await api(`/api/cases/${id}/actions/${b.dataset.reject}/reject`, { method: 'POST', body: { reason } });
            toast(r.message, 'good', 6000); renderers.actions(); } catch (e) { toast(e.message, 'bad', 6000); }
        });
        document.querySelectorAll('[data-start]').forEach(b => b.onclick = async () => {
          try { const r = await api(`/api/cases/${id}/actions/${b.dataset.start}/start`, { method: 'POST', body: {} });
            toast(r.message, 'good'); renderers.actions(); } catch (e) { toast(e.message, 'bad'); }
        });
        document.querySelectorAll('[data-complete]').forEach(b => b.onclick = async () => {
          const note = await noteModal('Mark this work done', 'What was done', 'Short note on the outcome.', 3);
          if (!note) return;
          try { const r = await api(`/api/cases/${id}/actions/${b.dataset.complete}/complete`, { method: 'POST', body: { note } });
            toast(r.message, 'good', 6000); renderers.actions(); } catch (e) { toast(e.message, 'bad', 6000); }
        });
      });
    },

    async ledger() {
      await load(`/api/cases/${id}/ledger`, (d) => {
        const can = d.can || {};
        body.innerHTML = `
          <div class="grid grid-3 section" style="margin-top:0">
            <div class="kpi"><div class="kpi-label">Found</div><div class="kpi-value">${money(d.totals.found)}</div>
              <div class="kpi-hint">money we may be losing — identified, not proven</div></div>
            <div class="kpi"><div class="kpi-label">Approved</div><div class="kpi-value">${money(d.totals.approved)}</div>
              <div class="kpi-hint">a manager agreed to pursue this</div></div>
            <div class="kpi"><div class="kpi-label">Received</div><div class="kpi-value">${money(d.totals.received)}</div>
              <div class="kpi-hint">cash with proof and a second check</div></div>
          </div>
          ${d.counts && d.counts.receivedPending > 0 ? `<p class="small" style="margin:-8px 0 8px">
            <span class="badge badge-warn">Pending second check</span>
            ${money(d.counts.receivedPending)} was recorded as received but is <strong>not</strong> in the received total until a different person verifies the proof.</p>` : ''}
          <div class="card section">
            <div class="card-title"><h2 style="margin:0">Decision Ledger</h2>
              <span class="small muted">append-only, tamper-evident</span></div>
            <p class="small" style="margin:0 0 8px">
              <span class="badge ${d.chain && d.chain.ok ? 'badge-good' : 'badge-bad'}">${d.chain && d.chain.ok ? 'Hash chain verified' : 'Chain BROKEN'}</span>
              <span class="muted">${d.chain ? `${d.chain.checked} entries in this company’s chain, each one sealed with the hash of the entry before it.` : ''}</span>
              ${d.chain && !d.chain.ok ? `<br><strong>Entry #${esc(String(d.chain.brokenAt))} does not match — treat this record as tampered with and follow the incident plan.</strong>` : ''}
            </p>
            <div class="table-wrap"><table class="data cards">
              <thead><tr><th>When</th><th>Who</th><th>Decision</th><th>Details</th><th>Amount</th><th>Chain</th></tr></thead>
              <tbody>${d.entries.length ? d.entries.map(e => `
                <tr>
                  <td data-label="When" class="small muted">${esc(fmtDateTime(e.ts))}</td>
                  <td data-label="Who">${esc(e.actor)}</td>
                  <td data-label="Decision"><span class="badge ${e.decision === 'received_verified' ? 'badge-good' : e.decision === 'received' ? 'badge-warn' : 'badge-info'}">${esc(DECISION_WORD[e.decision] || e.decision)}</span></td>
                  <td data-label="Details" class="small">${esc(e.summary)}</td>
                  <td data-label="Amount">${e.amount != null ? `<strong>${money(e.amount, e.currency)}</strong>` : '—'}</td>
                  <td data-label="Chain" class="small"><code title="${esc(e.hash || '')}
linked to ${esc(e.prevHash || '')}">${esc(e.hashShort || '—')}</code></td>
                </tr>`).join('') : '<tr><td colspan="6" class="muted small">No entries yet for this case.</td></tr>'}</tbody>
            </table></div>
            <p class="small muted" style="margin-top:8px">${esc(d.note)}</p>
            <p class="small muted" style="margin-top:4px">Entries can be added, never edited or deleted. Changing one character of any entry breaks the chain for every entry after it — that is how tampering gets caught.</p>
          </div>
          <div class="grid grid-2 section">
            ${can.enterExpected ? `
            <div class="card"><h2 style="font-size:16px;margin-top:0">Enter an expected value</h2>
              <div class="field"><label for="le-label">What is it for?</label>
                <input id="le-label" maxlength="160" placeholder="e.g. unbilled work we expect to invoice"></div>
              <div class="field"><label for="le-amt">Expected amount (₦)</label>
                <input id="le-amt" type="number" min="1" step="1"></div>
              <button class="btn btn-primary btn-sm" id="le-go">Record expected value</button>
              <p class="small muted" style="margin-top:6px">Expected ≠ received. This never counts as cash.</p>
            </div>` : ''}
            ${can.sign ? `
            <div class="card"><h2 style="font-size:16px;margin-top:0">Executive sign-off</h2>
              <div class="field"><label for="sg-note">Sign-off note</label>
                <textarea id="sg-note" rows="2" maxlength="400" placeholder="What you are signing off and why"></textarea></div>
              <button class="btn btn-primary btn-sm" id="sg-go">Sign off</button>
            </div>` : ''}
            ${can.confirm && !can.iConfirmedLast ? `
            <div class="card"><h2 style="font-size:16px;margin-top:0">Confirm money received</h2>
              <div class="field"><label for="cf-amt">Amount received (₦)</label>
                <input id="cf-amt" type="number" min="1" step="1"></div>
              <div class="field"><label for="cf-ev">Proof (required)</label>
                <textarea id="cf-ev" rows="2" maxlength="400" placeholder="Bank reference, receipt number, statement line…"></textarea></div>
              <button class="btn btn-primary btn-sm" id="cf-go">Confirm received (needs second check)</button>
            </div>` : ''}
            ${can.canVerify ? `
            <div class="card"><h2 style="font-size:16px;margin-top:0">Second check</h2>
              <p class="small" style="color:var(--ink-2)">Someone already confirmed money received. You are a different person — verify it so it counts.</p>
              <button class="btn btn-primary btn-sm" id="vf-go">I verified the proof</button>
            </div>` : ''}
            ${can.iConfirmedLast && !can.canVerify ? `
            <div class="card"><h2 style="font-size:16px;margin-top:0">Second check</h2>
              <p class="small muted">You confirmed this receipt — a different person must verify it. It does not count as received yet.</p>
            </div>` : ''}
          </div>`;
        const le = document.querySelector('#le-go');
        if (le) le.onclick = async () => {
          try { const r = await api(`/api/cases/${id}/ledger`, { method: 'POST', body: {
            decision: 'expected', amount: Number(document.querySelector('#le-amt').value),
            label: document.querySelector('#le-label').value } });
            toast(r.message, 'good', 6000); renderers.ledger(); } catch (e) { toast(e.message, 'bad', 6000); }
        };
        const sg = document.querySelector('#sg-go');
        if (sg) sg.onclick = async () => {
          try { const r = await api(`/api/cases/${id}/ledger`, { method: 'POST', body: {
            decision: 'sign', note: document.querySelector('#sg-note').value } });
            toast(r.message, 'good', 6000); renderers.ledger(); } catch (e) { toast(e.message, 'bad', 6000); }
        };
        const cf = document.querySelector('#cf-go');
        if (cf) cf.onclick = async () => {
          try { const r = await api(`/api/cases/${id}/ledger`, { method: 'POST', body: {
            decision: 'received', amount: Number(document.querySelector('#cf-amt').value),
            evidence: document.querySelector('#cf-ev').value } });
            toast(r.message, 'good', 7000); renderers.ledger(); } catch (e) { toast(e.message, 'bad', 7000); }
        };
        const vf = document.querySelector('#vf-go');
        if (vf) vf.onclick = async () => {
          try { const r = await api(`/api/cases/${id}/ledger`, { method: 'POST', body: { decision: 'received_verified' } });
            toast(r.message, 'good', 6000); renderers.ledger(); } catch (e) { toast(e.message, 'bad', 6000); }
        };
      });
    },

    async team() {
      await load(`/api/cases/${id}/team`, (d) => {
        body.innerHTML = `
          <div class="card" style="margin-top:0">
            <div class="card-title"><h2 style="margin:0">Case team</h2>
              <span class="small muted">${esc(d.note)}</span></div>
            <div class="table-wrap"><table class="data cards">
              <thead><tr><th>Person</th><th>Role on this case</th><th>Access level</th><th>Unit</th><th>Normal role</th><th></th></tr></thead>
              <tbody>${d.members.map(m => `
                <tr>
                  <td data-label="Person"><strong>${esc(m.name)}</strong>${m.userId === state.user.id ? ' <span class="small muted">(you)</span>' : ''}<br><span class="small muted">${esc(m.email)}</span></td>
                  <td data-label="Role on this case"><span class="badge badge-info">${esc(m.caseRolePlain)}</span></td>
                  <td data-label="Access level">
                    <span class="badge ${({ None: 'badge-neutral', View: 'badge-neutral', Edit: 'badge-info', Approve: 'badge-good' })[m.access.accessLevel] || 'badge-neutral'}"
                      title="${esc((m.access.can || []).join(', '))}">${esc(m.access.accessLevel)}</span>
                    <br><span class="small muted" title="${esc((m.access.accessTabs || []).join(', '))}">${(m.access.accessTabs || []).length} tab${(m.access.accessTabs || []).length === 1 ? '' : 's'}: ${esc((m.access.can || []).slice(0, 2).join(', '))}</span>
                  </td>
                  <td data-label="Unit">${esc(m.unit || '—')}</td>
                  <td data-label="Normal role" class="small muted">${esc(roleLabel(m.globalRole))}</td>
                  <td data-label="">${d.canEdit && m.userId !== state.user.id ? `<button class="btn btn-sm" data-rm="${m.id}">Remove</button>` : ''}</td>
                </tr>`).join('')}</tbody>
            </table></div>
            ${d.canEdit ? `
            <div class="section" style="margin-bottom:0">
              <h2 style="font-size:16px;margin-bottom:8px">Add someone</h2>
              <div class="row" style="gap:8px;flex-wrap:wrap">
                <select id="tm-user" aria-label="Person" style="flex:1;min-width:180px">
                  ${d.available.map(u => `<option value="${u.id}">${esc(u.name)} — ${esc(roleLabel(u.role))}</option>`).join('') || '<option value="">Everyone is already on this case</option>'}
                </select>
                <select id="tm-role" aria-label="Case role">
                  <option value="admin">Admin</option><option value="analyst">Analyst</option>
                  <option value="executive">Executive</option><option value="department">Department user</option>
                </select>
                <input id="tm-unit" placeholder="Unit (for department users)" maxlength="60" hidden style="width:190px">
                <button class="btn btn-primary" id="tm-add" ${d.available.length ? '' : 'disabled'}>Add to case</button>
              </div>
            </div>` : ''}
          </div>
          <div class="card section">
            <div class="card-title"><h2 style="margin:0">Who can see and do what on this case</h2>
              <a class="small" href="#/admin/matrix">${d.canEdit ? 'Edit the access table →' : 'View the access table →'}</a></div>
            <div class="table-wrap"><table class="data cards">
              <thead><tr><th>Tab</th><th>Admin</th><th>Analyst</th><th>Executive</th><th>Department</th></tr></thead>
              <tbody>${d.tabs.map(t => `
                <tr><td data-label="Tab"><strong>${esc(TAB_LABELS[t])}</strong></td>
                ${['admin', 'analyst', 'executive', 'department'].map(rr => {
                  const lvl = (d.matrix[t] || {})[rr] || 'none';
                  const word = { none: '—', view: 'View', view_own: 'View (own unit)', edit: 'Edit',
                    edit_own: 'Edit own tasks', propose: 'Propose', approve: 'Approve', expected: 'Enter expected',
                    sign: 'View + Sign', confirm_own: 'Confirm own', export: 'View / Export', owner: 'Owner',
                    view_all: 'View all' }[lvl] || lvl;
                  const me = rr === role ? ' style="background:var(--accent-soft)"' : '';
                  return `<td data-label="${esc(roleLabel(rr))}"${me}>${esc(word)}</td>`;
                }).join('')}</tr>`).join('')}</tbody>
            </table></div>
            <p class="small muted" style="margin-top:8px">Access levels are None, View, Comment, Edit or Approve, worked out from the access table for each person’s role on this case — a person can have a different level on a different case. Enforced on the server for every page, file, export, comment and search result — not just hidden in the browser.</p>
          </div>`;
        const sel = document.querySelector('#tm-role');
        if (sel) sel.onchange = () => { document.querySelector('#tm-unit').hidden = sel.value !== 'department'; };
        const add = document.querySelector('#tm-add');
        if (add) add.onclick = async () => {
          try {
            const r = await api(`/api/cases/${id}/members`, { method: 'POST', body: {
              userId: Number(document.querySelector('#tm-user').value),
              caseRole: document.querySelector('#tm-role').value,
              unit: document.querySelector('#tm-unit').value } });
            toast(r.message, 'good'); renderers.team();
          } catch (e) { toast(e.message, 'bad', 6000); }
        };
        document.querySelectorAll('[data-rm]').forEach(b => b.onclick = async () => {
          const yes = await confirmDialog({ title: 'Remove from this case?',
            message: 'They lose all access to this case straight away. The removal is recorded in the history.',
            confirmLabel: 'Remove', danger: true });
          if (!yes) return;
          try { const r = await api(`/api/cases/${id}/members/${b.dataset.rm}`, { method: 'DELETE' });
            toast(r.message, 'good'); renderers.team(); } catch (e) { toast(e.message, 'bad'); }
        });
      });
    },

    async activity() {
      await load(`/api/cases/${id}/activity`, (d) => {
        const items = [
          ...d.events.map(e => ({ at: e.at, kind: 'event', e })),
          ...d.comments.map(c => ({ at: c.at, kind: 'comment', c })),
          ...d.handoffs.map(h => ({ at: h.createdAt, kind: 'handoff', h })),
        ].sort((a, b) => String(b.at).localeCompare(String(a.at)));
        body.innerHTML = `
          <div class="card" style="margin-top:0">
            <div class="card-title"><h2 style="margin:0">Add a comment</h2>
              <span class="small muted">visible only to this case team · @mention teammates</span></div>
            <div class="field"><label class="small" for="cm-body">Comment</label>
              <textarea id="cm-body" rows="2" maxlength="2000" placeholder="Write an update… use @Name to notify a teammate"></textarea></div>
            <button class="btn btn-primary btn-sm" id="cm-go">Post comment</button>
            <div id="cm-msg" class="small muted" style="margin-top:6px"></div>
          </div>
          <div class="card section">
            <div class="card-title"><h2 style="margin:0">Handoffs</h2><span class="small muted">each needs a note</span></div>
            <div class="row" style="gap:8px;flex-wrap:wrap">
              ${Object.entries(HANDOFF_WORD).map(([k, label]) => `<button class="btn btn-sm" data-handoff="${k}">${esc(label)}…</button>`).join('')}
            </div>
            <div id="handoff-list" style="margin-top:10px">
              ${d.handoffs.filter(h => h.status === 'open').map(h => `
                <div class="small" style="padding:6px 0;border-top:1px solid var(--line)">
                  <span class="badge badge-warn">Open</span> <strong>${esc(HANDOFF_WORD[h.kind] || h.kind)}</strong>
                  from ${esc(h.from)} to ${esc(h.to)}: ${esc(h.note)}</div>`).join('') || '<p class="small muted" style="margin:6px 0 0">No open handoffs.</p>'}
            </div>
          </div>
          <div class="card section">
            <div class="card-title"><h2 style="margin:0">History</h2>
              <span class="small muted">${esc(d.note)}</span></div>
            <div>${items.map(it => {
              if (it.kind === 'event') {
                const e = it.e;
                return `<div class="small" style="padding:8px 0;border-bottom:1px solid var(--line)">
                  <span class="badge badge-neutral">${esc(EVENT_WORD[e.kind] || e.kind)}</span>
                  <strong>${esc(e.user)}</strong>
                  ${e.from ? ` ${esc(e.from)} → ` : ' '}${e.to ? `<strong>${esc(e.to)}</strong>` : ''}
                  ${e.reason ? `<br><span class="muted">“${esc(e.reason)}”</span>` : ''}
                  <span class="muted" style="float:right">${esc(fmtDateTime(e.at))}</span></div>`;
              }
              if (it.kind === 'comment') {
                const c = it.c;
                return `<div class="small" style="padding:8px 0;border-bottom:1px solid var(--line)">
                  <span class="badge badge-info">Comment</span> <strong>${esc(c.user)}</strong>
                  <span class="muted" style="float:right">${esc(fmtDateTime(c.at))}</span>
                  <div style="margin-top:4px;color:var(--ink-2)">${esc(c.body)}
                  ${c.editedAt ? '<span class="muted"> (edited)</span>' : ''}
                  ${c.mentions && c.mentions.length ? `<br><span class="muted">Notified: ${c.mentions.length} teammate${c.mentions.length === 1 ? '' : 's'}</span>` : ''}</div></div>`;
              }
              const h = it.h;
              return `<div class="small" style="padding:8px 0;border-bottom:1px solid var(--line)">
                <span class="badge ${h.status === 'open' ? 'badge-warn' : 'badge-good'}">${h.status === 'open' ? 'Open' : 'Done'}</span>
                <strong>${esc(HANDOFF_WORD[h.kind] || h.kind)}</strong>: ${esc(h.note)}
                <span class="muted"> — ${esc(h.from)} → ${esc(h.to)}</span>
                <span class="muted" style="float:right">${esc(fmtDateTime(h.createdAt))}</span></div>`;
            }).join('') || '<p class="small muted">Nothing yet.</p>'}</div>
          </div>`;
        const cm = document.querySelector('#cm-go');
        if (cm) cm.onclick = async () => {
          try {
            const r = await api(`/api/cases/${id}/comments`, { method: 'POST', body: {
              tab, body: document.querySelector('#cm-body').value } });
            document.querySelector('#cm-msg').textContent = r.message;
            document.querySelector('#cm-body').value = '';
            renderers.activity();
          } catch (e) { document.querySelector('#cm-msg').textContent = e.message; }
        };
        document.querySelectorAll('[data-handoff]').forEach(b => b.onclick = () => {
          const kind = b.dataset.handoff;
          const m = openModal(`<h2 id="modal-title">${esc(HANDOFF_WORD[kind])}</h2>
            <p class="small">Required note — say what the next person needs to do. It appears in their “Waiting on me”.</p>
            <div class="field"><label for="ho-note">Note</label>
              <textarea id="ho-note" rows="3" maxlength="500"></textarea></div>
            <div class="modal-actions"><button class="btn" id="ho-cancel">Cancel</button>
            <button class="btn btn-primary" id="ho-ok" disabled>Hand over</button></div>`);
          const ta = document.querySelector('#ho-note', m); const okb = document.querySelector('#ho-ok', m);
          ta.oninput = () => { okb.disabled = ta.value.trim().length < 5; };
          document.querySelector('#ho-cancel', m).onclick = closeModal;
          okb.onclick = async () => {
            const note = ta.value.trim(); closeModal();
            try { const r = await api(`/api/cases/${id}/handoffs`, { method: 'POST', body: { kind, note } });
              toast(r.message, 'good', 7000); renderers.activity(); } catch (e) { toast(e.message, 'bad', 7000); }
          };
        });
      });
    },

    async report() {
      await load(`/api/cases/${id}/report`, (d) => {
        body.innerHTML = `
          <div class="watermark-print">Exported by ${esc(d.generatedBy)} at ${esc(fmtDateTime(d.generatedAt))} — sample case data, not verified findings</div>
          <div class="row no-print" style="gap:8px;margin-bottom:10px">
            <button class="btn btn-primary" id="rp-print">Print / Save as PDF</button>
            <button class="btn" id="rp-csv">Download CSV</button>
            <a class="btn btn-ghost" href="#/cases/${id}">Back to case</a>
          </div>
          <div class="card slide-summary" id="slide-summary">
            <div class="card-title"><h2 style="margin:0">Stakeholder summary</h2>
              <span class="badge badge-neutral">One page</span></div>
            <div class="slide-grid">
              <div class="slide-cell"><span class="slide-label">Case</span>
                <strong>${esc(d.slide.title)}</strong>
                <span class="small muted">Stage: ${esc(d.slide.stage)} · Severity: ${esc(d.slide.severity)}${d.slide.dueDate ? ' · Due ' + esc(fmtDate(d.slide.dueDate)) : ''}</span></div>
              <div class="slide-cell"><span class="slide-label">Identified</span>
                <strong>${money(d.slide.identified, d.slide.baseCurrency)}</strong>
                <span class="small muted">Rule-based, not cash</span></div>
              <div class="slide-cell"><span class="slide-label">Approved</span>
                <strong>${money(d.slide.approved, d.slide.baseCurrency)}</strong>
                <span class="small muted">Authorised by a second person</span></div>
              <div class="slide-cell"><span class="slide-label">Received</span>
                <strong>${money(d.slide.received, d.slide.baseCurrency)}</strong>
                <span class="small muted">Verified actual cash</span></div>
              <div class="slide-cell wide"><span class="slide-label">Last decision</span>
                <strong>${esc(d.slide.headline)}</strong></div>
              <div class="slide-cell wide"><span class="slide-label">Next step</span>
                <strong>${esc(d.slide.nextStep)}</strong></div>
            </div>
          </div>
          <div class="card" style="margin-top:0">
            <div class="card-title"><h2 style="margin:0">Case report — ${esc(d.case.name)}</h2>
              ${d.case.sampleLabel ? `<span class="badge badge-sample">SAMPLE</span>` : ''}</div>
            <p class="small" style="color:var(--ink-2)">${esc(d.case.summary || '')}</p>
            <div class="case-meta"><span class="badge badge-neutral">Stage: ${esc(d.case.stage)}</span>
              <span>Due ${d.case.dueDate ? esc(fmtDate(d.case.dueDate)) : '—'}</span></div>
            ${moneyTrio(d.stats)}
            <h3 style="font-size:15px;margin:14px 0 6px">Money we may be losing (found)</h3>
            <ul class="small" style="color:var(--ink-2);line-height:1.8;padding-left:18px">
              ${d.findings.length ? d.findings.map(f => `<li>${esc(f.title)} — <strong>${f.value > 0 ? money(f.value, f.currency) : 'no direct value'}</strong></li>`).join('') : '<li>None yet.</li>'}
            </ul>
            <h3 style="font-size:15px;margin:14px 0 6px">Actions</h3>
            <ul class="small" style="color:var(--ink-2);line-height:1.8;padding-left:18px">
              ${d.actions.length ? d.actions.map(a => `<li>${esc(a.title)} — ${esc(a.status.replace('_', ' '))} (expected ${a.expected_value > 0 ? money(a.expected_value, a.currency) : '—'})</li>`).join('') : '<li>None yet.</li>'}
            </ul>
            <h3 style="font-size:15px;margin:14px 0 6px">Decision Ledger (latest first)</h3>
            <ul class="small" style="color:var(--ink-2);line-height:1.8;padding-left:18px">
              ${d.ledger.length ? d.ledger.map(e => `<li>${esc(fmtDateTime(e.ts))} · ${esc(e.actor_label)} · ${esc(DECISION_WORD[e.decision] || e.decision)}${e.amount != null ? ' · ' + money(e.amount, e.currency) : ''}</li>`).join('') : '<li>None yet.</li>'}
            </ul>
            <h3 style="font-size:15px;margin:14px 0 6px">What was decided</h3>
            <ul class="small" style="color:var(--ink-2);line-height:1.8;padding-left:18px" id="report-decisions">
              ${d.decisions && d.decisions.length
                ? d.decisions.map(x => `<li>${esc(fmtDate(x.at))} · <strong>${esc(x.who)}</strong> — ${esc(x.words)}${x.amount != null ? ' · ' + money(x.amount, x.currency) : ''}${x.summary ? `<br><span class="muted">${esc(x.summary)}</span>` : ''}</li>`).join('')
                : '<li>No decision has been recorded yet.</li>'}
            </ul>
            <h3 style="font-size:15px;margin:14px 0 6px">Next steps</h3>
            <ol class="small" style="color:var(--ink-2);line-height:1.8;padding-left:18px" id="report-next-steps">
              ${(d.nextSteps || []).map(x => `<li>${esc(x)}</li>`).join('')}
            </ol>
            <p class="small muted" style="margin-top:12px">${esc(d.note)}</p>
          </div>`;
        document.querySelector('#rp-print').onclick = () => window.print();
        document.querySelector('#rp-csv').onclick = () => {
          const which = ['findings', 'actions', 'ledger'];
          const pick = which.find(t => document.querySelector('#csv-' + t)) || 'findings';
          location.href = `/api/cases/${id}/export?tab=${pick}`;
        };
        // offer all three as a small chooser
        const chooser = document.createElement('div');
        chooser.className = 'row no-print'; chooser.style.gap = '6px'; chooser.style.marginTop = '8px';
        chooser.innerHTML = '<span class="small muted">CSV of:</span>' +
          ['findings', 'actions', 'ledger'].map(t => `<button class="btn btn-sm" id="csv-${t}">${t}</button>`).join('');
        body.querySelector('.card').after(chooser);
        ['findings', 'actions', 'ledger'].forEach(t => {
          document.querySelector('#csv-' + t).onclick = () => { location.href = `/api/cases/${id}/export?tab=${t}`; };
        });
      });
    },
  };

  const r = renderers[tab];
  if (r) r();
  else body.innerHTML = '<div class="skeleton skeleton-row"></div>';
}

const PLAIN_METRIC = {
  revenue: 'Revenue (money coming in)', profit_after_tax: 'Profit after tax',
  operating_cash_flow: 'Cash from operations', contract_assets: 'Work done but not yet billed',
  trade_receivables: 'Money customers owe us', contract_asset_credit_loss_provision: 'Money we may not get back (provision)',
  borrowings: 'Borrowings', finance_costs: 'Finance costs (interest)',
  total_equity: 'Shareholders’ equity', total_liabilities: 'Total liabilities',
  total_assets: 'Total assets', cash: 'Cash in the bank',
  unrecognised_interest: 'Interest signed off but not yet recognised (not cash)',
  receivables_provision: 'Provision for money we may not get back',
};
function plainMetric(m) { return PLAIN_METRIC[m] || String(m || '').replace(/_/g, ' '); }


/* ============================================================
   PORTFOLIO — every case you can see, side by side
   ============================================================ */
/**
 * Portfolio report - the one-page, printable/PDF view across every case, for
 * executives. Same server numbers as inside each case (found / approved /
 * received stay three separate columns, never added together).
 */
async function portfolioReport() {
  const seq = nextSeq();
  setActiveNav('cases');
  const v = document.querySelector('#view');
  v.innerHTML = `<h1>Portfolio report</h1>
    <p class="page-sub">Across every case: what was found, what was approved, what was received.</p>
    <div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div>`;
  try {
    const data = await api('/api/cases?tab=all&sort=money');
    if (seq !== window.__DL.getSeq()) return;
    const rows = data.cases || [];
    const base = (window.__DL && window.__DL.baseCurrency) || 'NGN';
    const sum = (k) => rows.reduce((t, r) => t + (Number(r[k]) || 0), 0);
    const open = rows.filter(r => r.stage !== 'Closed');
    const late = rows.filter(r => r.dueDate && new Date(r.dueDate) < Date.now() && r.stage !== 'Closed');
    v.innerHTML = `
      <div class="row no-print" style="gap:8px;margin-bottom:10px">
        <button class="btn btn-primary" id="pf-print">Print / Save as PDF</button>
        <a class="btn btn-ghost" href="#/portfolio">Back to portfolio</a>
      </div>
      <div class="watermark-print">Portfolio report · ${esc(state.user ? state.user.name : '')} · ${esc(fmtDateTime(new Date().toISOString()))} · SAMPLE data</div>
      <div class="card" id="portfolio-report">
        <div class="card-title"><h2 style="margin:0">Portfolio report — ${esc(state.user && state.user.companyName || 'Company')}</h2>
          <span class="badge badge-neutral">${esc(String(rows.length))} cases</span></div>
        <p class="small muted">Generated ${esc(fmtDateTime(new Date().toISOString()))} by ${esc(state.user ? state.user.name : '')}.
          Every figure is computed from stored rows. "Found" is a rule-based flag, not cash.</p>
        <div class="trio section">
          <div class="trio-grid">
            <div class="trio-item identified"><div class="trio-label">Identified</div>
              <div class="trio-value">${money(sum('moneyAtRisk'), base)}</div>
              <div class="trio-hint">Rule-based, across all cases</div></div>
            <div class="trio-item approved"><div class="trio-label">Approved</div>
              <div class="trio-value">${money(sum('moneyApproved'), base)}</div>
              <div class="trio-hint">Authorised by a second person</div></div>
            <div class="trio-item received"><div class="trio-label">Received</div>
              <div class="trio-value">${money(sum('moneyReceived'), base)}</div>
              <div class="trio-hint">Verified actual cash</div></div>
          </div>
        </div>
        <p class="small">Open cases: <strong>${num(open.length)}</strong> · past their due date: <strong>${num(late.length)}</strong>.</p>
        <div class="table-wrap"><table class="data" id="portfolio-report-table">
          <thead><tr><th>Case</th><th>Stage</th><th>Severity</th><th class="num">Identified</th>
            <th class="num">Approved</th><th class="num">Received</th><th>Due</th></tr></thead>
          <tbody>${rows.map(r => `<tr>
            <td>${esc(r.name)}${r.sample ? ' <span class="badge badge-sample">SAMPLE</span>' : ''}</td>
            <td>${esc(r.stage)}</td><td>${esc(SEV_WORD[r.severity] || r.severity || '—')}</td>
            <td class="num">${money(r.moneyAtRisk, base)}</td>
            <td class="num">${money(r.moneyApproved, base)}</td>
            <td class="num">${money(r.moneyReceived, base)}</td>
            <td>${r.dueDate ? esc(fmtDate(r.dueDate)) : '—'}</td></tr>`).join('')}
            <tr class="totals"><td colspan="3"><strong>Total</strong></td>
              <td class="num"><strong>${money(sum('moneyAtRisk'), base)}</strong></td>
              <td class="num"><strong>${money(sum('moneyApproved'), base)}</strong></td>
              <td class="num"><strong>${money(sum('moneyReceived'), base)}</strong></td>
              <td></td></tr>
          </tbody></table></div>
        <p class="small muted" style="margin-top:10px">Identified, approved and received are kept as three separate numbers and are never added together. Sample deployments show clearly-labelled sample cases.</p>
      </div>`;
    const pb = document.querySelector('#pf-print');
    if (pb) pb.onclick = () => window.print();
  } catch (e) {
    if (e.message === 'Signed out.' || seq !== window.__DL.getSeq()) return;
    v.innerHTML = `<div class="alert alert-error">${esc(e.message)}</div>`;
  }
}

async function portfolio() {
  const seq = nextSeq();
  setActiveNav('cases');
  const v = document.querySelector('#view');
  v.innerHTML = `<h1>Portfolio</h1>
    <p class="page-sub">Every case you can see, side by side — the group view. Figures are the same server numbers as inside each case.</p>
    <div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div>`;
  try {
    const data = await api('/api/cases?tab=all&sort=money');
    if (seq !== window.__DL.getSeq()) return;
    const rows = data.cases || [];
    const sum = (k) => rows.reduce((t, r) => t + (Number(r[k]) || 0), 0);
    const waiting = rows.filter(r => r.waiting && r.waiting.waiting).length;
    const soon = rows.filter(r => {
      if (!r.dueDate) return false;
      const d = (new Date(r.dueDate) - Date.now()) / 86400000;
      return d <= 14;
    }).length;
    const critical = rows.filter(r => r.severity === 'critical' || r.severity === 'high').length;

    v.innerHTML = `
      <div class="spread">
        <div><h1>Portfolio</h1>
          <p class="page-sub">One page for the whole group: what is open, what is waiting, what may be lost.</p></div>
        <div class="row no-print" style="gap:8px">
          <a class="btn btn-sm" href="#/cases">Case list</a>
          <a class="btn btn-sm" href="#/portfolio/report">Portfolio report (print / PDF)</a>
          <a class="btn btn-sm" href="#/reports">Reports</a>
        </div>
      </div>
      ${rows.length ? `
      <div class="grid grid-3 section">
        <div class="kpi"><div class="kpi-label">Cases you can see</div><div class="kpi-value">${num(rows.length)}</div>
          <div class="kpi-hint">${critical} high or critical severity</div></div>
        <div class="kpi"><div class="kpi-label">Money we may be losing</div><div class="kpi-value">${money(sum('moneyAtRisk'))}</div>
          <div class="kpi-hint">found across cases — not proven, not recovered</div></div>
        <div class="kpi"><div class="kpi-label">Approved to pursue</div><div class="kpi-value">${money(sum('moneyApproved'))}</div>
          <div class="kpi-hint">a manager agreed on each of these</div></div>
        <div class="kpi"><div class="kpi-label">Received (verified)</div><div class="kpi-value">${money(sum('moneyReceived'))}</div>
          <div class="kpi-hint">cash with proof and a second check</div></div>
        <div class="kpi"><div class="kpi-label">Waiting on me</div><div class="kpi-value">${num(waiting)}</div>
          <div class="kpi-hint">cases where the next step is yours</div></div>
        <div class="kpi"><div class="kpi-label">Due within 14 days</div><div class="kpi-value">${num(soon)}</div>
          <div class="kpi-hint">deadline watch</div></div>
      </div>
      <div class="card section" style="margin-top:0">
        <div class="card-title"><h2 style="margin:0">All visible cases</h2>
          <span class="small muted">sorted by money we may be losing</span></div>
        <div class="table-wrap"><table class="data cards">
          <thead><tr><th>Case</th><th>My role</th><th>Stage</th><th>Severity</th>
            <th>Found</th><th>Approved</th><th>Received</th><th>Due</th><th>Waiting</th></tr></thead>
          <tbody>${rows.map(r => {
            const overdue = r.dueDate && (new Date(r.dueDate) < Date.now()) && r.stage !== 'Closed';
            return `<tr${overdue || r.severity === 'critical' ? ' class="attention high"' : ''}>
              <td data-label="Case"><a href="#/cases/${r.id}">${esc(r.name)}</a>
                ${r.sample ? ' <span class="badge badge-sample">SAMPLE</span>' : ''}</td>
              <td data-label="My role">${esc(r.myRolePlain || '—')}</td>
              <td data-label="Stage">${esc(r.stage)}</td>
              <td data-label="Severity"><span class="badge ${SEV_BADGE[r.severity] || 'badge-neutral'}">${SEV_WORD[r.severity] || esc(r.severity)}</span></td>
              <td data-label="Found">${money(r.moneyAtRisk)}</td>
              <td data-label="Approved">${money(r.moneyApproved)}</td>
              <td data-label="Received">${money(r.moneyReceived)}</td>
              <td data-label="Due">${r.dueDate ? esc(fmtDate(r.dueDate)) + (overdue ? ' ⚠ overdue' : '') : '—'}</td>
              <td data-label="Waiting">${r.waiting && r.waiting.waiting ? `<span class="waiting-badge" title="${esc(r.waiting.reason)}">⏳ you</span>` : '<span class="muted">—</span>'}</td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>
        <p class="small muted" style="margin-top:8px">Rows highlight when a case is overdue or critical. Nothing here is a proven loss — “found” means the checks flagged it.</p>
      </div>` : emptyState('No cases to show yet',
        'You are not on any case teams. An Admin can add you from the case’s Team tab.',
        '<a class="btn btn-primary" href="#/cases">Back to cases</a>')}
      ${rows.length && rows.some(r => r.waiting && r.waiting.waiting) ? `
      <div class="section">
        <h2 style="font-size:17px;margin-bottom:8px">What needs my attention today</h2>
        <div class="attention-list">
          ${rows.filter(r => r.waiting && r.waiting.waiting).slice(0, 3).map(r => `
            <div class="attention ${r.severity === 'critical' || r.severity === 'high' ? 'high' : 'medium'}">
              <strong>${esc(r.name)}</strong><span>${esc(r.waiting.reason)}</span>
              <a class="btn btn-sm" href="#/cases/${r.id}">Open case</a>
            </div>`).join('')}
        </div>
      </div>` : ''}`;
    armTips();
  } catch (e) {
    if (e.message === 'Signed out.') return;
    v.innerHTML = `<div class="alert alert-error" role="alert">${esc(e.message)}</div>`;
  }
}

window.CasesUI = { list, wizard, switchUser, workspace, portfolio, portfolioReport,
  stageBar, moneyTrio, emptyState, TAB_LABELS, SEV_BADGE, SEV_WORD, STAGES };
})();

/* Delegated, because the CSP refuses inline handlers (script-src-attr 'none'). */
document.addEventListener('click', (e) => {
  const again = e.target.closest && e.target.closest('[data-reload]');
  if (again) { e.preventDefault(); location.reload(); }
});
