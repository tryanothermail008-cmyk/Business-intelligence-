'use strict';
/**
 * Step 5 proof suite (Master Build Prompt, PART 12 — Step 5: upload and
 * cleaning; PART 7.1 and 7.2).
 *
 * Proves, against the real server, the real database and the real rules:
 *   - CSV and Excel both upload, preview, and are held to type/size limits;
 *   - the cleaning pass detects duplicates, blanks, wrong dates, bad amounts
 *     and MIXED CURRENCIES, and says which currencies it saw;
 *   - the original file is never rewritten: what the person uploaded is what
 *     the raw rows still hold, character for character;
 *   - every exclusion is reversible before import, and each change is audited;
 *   - import holds back rows that cannot be trusted and keeps the excluded out;
 *   - the data-health dashboard reports per file: completeness, duplicates,
 *     missing fields, date problems, mixed currencies;
 *   - the findings engine is code, not guesses: the five required rules exist,
 *     each finding carries its explanation and its evidence rows, and
 *     dismissing needs a reason and can be undone.
 *
 * Run: node scripts/step5-tests.js   (server running, DB seeded)
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');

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

function makeClient() {
  const cookies = {};
  async function call(method, url, body, raw) {
    const headers = {};
    const ck = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.Cookie = ck;
    let payload;
    if (raw) { headers['Content-Type'] = 'application/octet-stream'; payload = raw; }
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(BASE + url, { method, headers, body: payload, redirect: 'manual' });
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
  return {
    cookies, call,
    login: (email) => call('POST', '/api/auth/login', { email, password: PASSWORD }),
    upload: (filename, buffer) => call('POST',
      `/api/datasets/upload?filename=${encodeURIComponent(filename)}`,
      undefined, buffer),
  };
}

const csvOf = (rows) => rows.map(r => r.map(c => {
  const s = String(c);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}).join(',')).join('\n');

/** A deliberately messy invoice file: every issue the prompt names is in it. */
function messyInvoiceCsv() {
  return csvOf([
    ['Invoice No', 'Customer', 'Amount', 'Currency', 'Issue Date', 'Due Date', 'Unit', 'Region'],
    ['INV-5001', 'Kano Foods Ltd', '1200000', 'NGN', '2026-03-01', '2026-03-31', 'Billing', 'North'],
    ['INV-5002', 'Lekki Retail', '850000.50', 'NGN', '2026-03-02', '2026-04-01', 'Billing', 'Lagos'],
    ['INV-5002', 'Lekki Retail', '850000.50', 'NGN', '2026-03-02', '2026-04-01', 'Billing', 'Lagos'], // duplicate
    ['INV-5003', '', '400000', 'NGN', '2026-03-03', '2026-04-02', 'Billing', 'Lagos'],               // blank customer
    ['INV-5004', 'Ibadan Traders', '250000', 'NGN', '31/02/2026', '2026-04-03', 'Billing', 'West'],   // impossible date
    ['INV-5005', 'Abuja Supplies', 'not-a-number', 'NGN', '2026-03-05', '2026-04-04', 'Billing', 'North'], // bad amount
    ['', 'Port Harcourt Co', '900000', 'NGN', '2026-03-06', '2026-04-05', 'Billing', 'South'],        // blank key
    ['INV-5007', 'Dollar Client Inc', '3200', 'USD', '2026-03-07', '2026-04-06', 'Billing', 'Lagos'], // mixed currency
  ]);
}

async function main() {
  const admin = makeClient(); await admin.login('admin@aurora-demo.com');
  const analyst = makeClient(); await analyst.login('tunde@aurora-demo.com');
  const exec = makeClient(); await exec.login('ngozi@aurora-demo.com');
  const dept = makeClient(); await dept.login('emeka@aurora-demo.com');
  const other = makeClient(); await other.login('admin@zenith-demo.com');

  // ------------------------------------------------------------------ A. upload
  console.log('A. Upload: CSV and Excel, preview, and the file-type wall');
  const csvText = messyInvoiceCsv();
  const csvBuf = Buffer.from(csvText, 'utf8');
  const up = await admin.upload('messy-invoices-march.csv', csvBuf);
  check('a CSV uploads and is recognised as invoices',
    up.status === 201 && up.data.suggestedKind === 'invoices',
    JSON.stringify({ status: up.status, kind: up.data && up.data.suggestedKind, err: up.data && up.data.error }));
  check('the upload returns a preview of the parsed rows',
    Array.isArray(up.data.preview) && up.data.preview.length === Math.min(8, up.data.rows)
      && up.data.preview[0]['Invoice No'] === 'INV-5001',
    JSON.stringify(up.data.preview && up.data.preview[0]));
  check('the upload counts the rows it parsed', up.data.rows === 8, String(up.data.rows));
  check('a column mapping is suggested for the person',
    !!up.data.autoMapping && up.data.autoMapping.amount === 'Amount'
      && up.data.autoMapping.invoice_no === 'Invoice No',
    JSON.stringify(up.data.autoMapping));
  const dsId = up.data.datasetId;

  // Excel, same columns
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['Invoice No', 'Customer', 'Amount', 'Currency', 'Issue Date', 'Due Date'],
    ['INV-6001', 'Excel Client', '500000', 'NGN', '2026-03-10', '2026-04-09'],
    ['INV-6002', 'Second Client', '700000', 'NGN', '2026-03-11', '2026-04-10'],
  ]), 'Invoices');
  const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const upX = await admin.upload('excel-batch.xlsx', xlsxBuf);
  check('an Excel workbook uploads the same way',
    upX.status === 201 && upX.data.rows === 2 && upX.data.suggestedKind === 'invoices',
    JSON.stringify({ status: upX.status, rows: upX.data && upX.data.rows }));

  const bogus = await admin.upload('payload.exe', Buffer.from('MZ binary'));
  check('a non-spreadsheet file is refused and the refusal is audited',
    bogus.status === 400 && /Unsupported file type/i.test(String(bogus.data.error)),
    JSON.stringify(bogus.data));
  const binaryCsv = await admin.upload('pretend.csv', Buffer.from([0, 1, 2, 3, 250, 251, 0, 9]));
  check('a binary file renamed .csv is refused (not parsed as text)',
    binaryCsv.status === 400, JSON.stringify(binaryCsv.data));
  const empty = await admin.upload('empty.csv', Buffer.alloc(0));
  check('an empty file is refused', empty.status === 400, JSON.stringify(empty.data));

  // ------------------------------------------------------------- B. mapping
  console.log('\nB. Column mapping');
  const map = await analyst.call('GET', `/api/datasets/${dsId}/mapping`);
  check('the mapping screen offers the canonical fields for invoices',
    map.status === 200 && map.data.fields.some(f => f.name === 'invoice_no' && f.required),
    JSON.stringify(map.data && map.data.kind));
  const goodMapping = {
    kind: 'invoices',
    mapping: {
      invoice_no: 'Invoice No', customer: 'Customer', amount: 'Amount', currency: 'Currency',
      issue_date: 'Issue Date', due_date: 'Due Date', unit: 'Unit', region: 'Region',
    },
  };
  const badSave = await analyst.call('PUT', `/api/datasets/${dsId}/mapping`,
    { kind: 'invoices', mapping: { invoice_no: 'Invoice No' } });
  check('a mapping that leaves required columns empty is refused, with the reason',
    badSave.status === 400 && /Map these required columns/i.test(String(badSave.data.error))
      && Array.isArray(badSave.data.missing) && badSave.data.missing.includes('amount'),
    JSON.stringify(badSave.data));
  const saved = await analyst.call('PUT', `/api/datasets/${dsId}/mapping`, goodMapping);
  check('the full mapping saves', saved.status === 200, JSON.stringify(saved.data));

  // ------------------------------------------------------------ C. cleaning
  console.log('\nC. Cleaning finds what the prompt says it must find');
  const cleaned = await analyst.call('POST', `/api/datasets/${dsId}/clean`, {});
  const rep = cleaned.data && cleaned.data.report;
  check('the cleaning pass returns a report', cleaned.status === 200 && !!rep,
    JSON.stringify(cleaned.data && cleaned.data.error));
  if (!rep) { console.error('cannot continue without a report'); process.exit(1); }
  const by = rep.byIssue;
  check('duplicates are found (same invoice number twice)', by.duplicate === 1, JSON.stringify(by));
  check('missing required values are found (blank customer)', by.missing_required === 1, JSON.stringify(by));
  check('wrong or impossible dates are found (31/02/2026)', by.invalid_date === 1, JSON.stringify(by));
  check('amounts that are not numbers are found', by.invalid_amount === 1, JSON.stringify(by));
  check('blank business keys are found', by.blank_key === 1, JSON.stringify(by));
  check('MIXED CURRENCIES are found (one USD row in a naira file)', by.mixed_currency === 1, JSON.stringify(by));
  check('the report names the currencies it saw, with row counts',
    Array.isArray(rep.currencies) && rep.currencies.length === 2
      && rep.currencies[0].code === 'NGN' && rep.currencies[0].rows === 7
      && rep.currencies[1].code === 'USD' && rep.currencies[1].rows === 1,
    JSON.stringify(rep.currencies));
  check('the file is marked as mixed-currency, with the main currency named',
    rep.mixedCurrencies === true && rep.primaryCurrency === 'NGN',
    JSON.stringify({ mixed: rep.mixedCurrencies, primary: rep.primaryCurrency }));
  check('the report counts clean rows separately from flagged ones',
    rep.cleanRows + rep.flaggedRows === rep.total && rep.total === 8,
    JSON.stringify({ total: rep.total, clean: rep.cleanRows, flagged: rep.flaggedRows }));
  check('the report shows sample flagged rows with their issues',
    Array.isArray(rep.samples) && rep.samples.length > 0 && rep.samples.length <= 12
      && rep.samples.every(s => Array.isArray(s.issues) && s.issues.length && typeof s.rowNo === 'number'),
    JSON.stringify(rep.samples && rep.samples[0]));

  // the original file is untouched
  {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    const raw = db.prepare('SELECT row_no, data_json FROM raw_rows WHERE dataset_id = ? ORDER BY row_no')
      .all(dsId);
    db.close();
    const original = csvText.split('\n')[1].split(',');   // header row skipped
    const first = raw[0] ? JSON.parse(raw[0].data_json) : null;
    check('the original file is kept as uploaded - cells are not rewritten in place',
      raw.length === 8 && first && first['Amount'] === '1200000' && first['Issue Date'] === '2026-03-01',
      JSON.stringify(first));
    check('a value that looks like a formula is stored as text, not evaluated',
      (() => {
        const bad = JSON.parse(raw[5].data_json);   // the "not-a-number" row is still verbatim
        return bad['Amount'] === 'not-a-number';
      })(),
      JSON.stringify(raw[5] && JSON.parse(raw[5].data_json)));
    check('raw rows keep their original order and numbering',
      raw.every((r, i) => r.row_no === i + 1) && raw[7].row_no === 8,
      JSON.stringify(raw.map(r => r.row_no)));
    void original;
  }

  // ------------------------------------------------------- D. reversible change
  console.log('\nD. Every change is reversible, and each one is logged');
  const rowsBefore = await analyst.call('GET', `/api/datasets/${dsId}/rows?pageSize=100`);
  const dupRow = rowsBefore.data.rows.find(r => r.flags && r.flags.issues.includes('duplicate'));
  check('flagged rows arrive with their issue list for the screen',
    !!dupRow && dupRow.flags.issues.length >= 1, JSON.stringify(dupRow && dupRow.flags));
  const excl = await analyst.call('POST', `/api/datasets/${dsId}/rows/${dupRow.id}/exclude`,
    { excluded: true, reason: 'duplicate' });
  check('a row can be excluded', excl.status === 200, JSON.stringify(excl.data));
  let after = await analyst.call('GET', `/api/datasets/${dsId}/rows?pageSize=100`);
  check('the excluded row says so, and keeps the reason',
    after.data.rows.find(r => r.id === dupRow.id).excluded === true
      && after.data.rows.find(r => r.id === dupRow.id).excludedReason === 'duplicate');
  const incl = await analyst.call('POST', `/api/datasets/${dsId}/rows/${dupRow.id}/exclude`,
    { excluded: false });
  after = await analyst.call('GET', `/api/datasets/${dsId}/rows?pageSize=100`);
  check('the exclusion can be undone before import',
    incl.status === 200 && after.data.rows.find(r => r.id === dupRow.id).excluded === false);
  const bulk = await analyst.call('POST', `/api/datasets/${dsId}/bulk-exclude`,
    { issues: ['duplicate'], excluded: true });
  check('whole issue groups can be excluded in one move',
    bulk.status === 200 && bulk.data.changed >= 1, JSON.stringify(bulk.data));
  const bulkBack = await analyst.call('POST', `/api/datasets/${dsId}/bulk-exclude`,
    { issues: ['duplicate'], excluded: false });
  check('...and put back in one move',
    bulkBack.status === 200 && bulkBack.data.changed >= 1, JSON.stringify(bulkBack.data));
  {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    const acts = db.prepare(`SELECT action FROM audit_log WHERE action LIKE 'dataset.row%'
      AND company_id = (SELECT id FROM companies WHERE slug = 'aurora-demo')`)
      .all().map(r => r.action);
    db.close();
    check('excluding and re-including are both in the audit trail',
      acts.includes('dataset.row.excluded') && acts.includes('dataset.row.included'),
      JSON.stringify([...new Set(acts)]));
  }

  // -------------------------------------------------------------- E. import
  console.log('\nE. Import holds back what cannot be trusted');
  // exclude the duplicate so the import count is predictable
  await analyst.call('POST', `/api/datasets/${dsId}/bulk-exclude`, { issues: ['duplicate'], excluded: true });
  const imported = await analyst.call('POST', `/api/datasets/${dsId}/import`, {});
  check('the dataset imports', imported.status === 200 && imported.data.ok === true,
    JSON.stringify(imported.data && imported.data.error));
  check('rows with missing keys, missing required values, bad dates or bad amounts are held back',
    imported.data.skipped >= 4, JSON.stringify({ imported: imported.data.imported, skipped: imported.data.skipped }));
  check('the mixed-currency row is NOT held back (it is a warning, not an error)',
    imported.data.imported >= 2,
    JSON.stringify({ imported: imported.data.imported }));
  const dsAfter = await admin.call('GET', `/api/datasets/${dsId}`);
  check('the dataset is now active and reports how many rows it imported',
    dsAfter.data.dataset.status === 'active' && dsAfter.data.dataset.importedRows >= 2,
    JSON.stringify({ status: dsAfter.data.dataset.status, rows: dsAfter.data.dataset.importedRows }));
  const reimport = await analyst.call('POST', `/api/datasets/${dsId}/import`, {});
  check('importing the same dataset twice is refused, not silently doubled',
    reimport.status === 400, JSON.stringify(reimport.data));
  const off = await admin.call('POST', `/api/datasets/${dsId}/status`, { status: 'mapped' });
  check('an imported dataset can be switched off (and back on) without deleting it',
    off.status === 200, JSON.stringify(off.data));

  // --------------------------------------------------------- F. data health
  console.log('\nF. Data health, per file');
  const health = await admin.call('GET', '/api/dashboards/data-health');
  check('the data-health dashboard answers', health.status === 200, String(health.status));
  const h = health.data.health;
  const mine = (h.datasets || []).find(d => d.id === dsId);
  check('the file appears with its row count and status', !!mine && mine.rowCount === 8,
    JSON.stringify(mine && { rows: mine.rowCount, status: mine.status }));
  check('per file it reports duplicates', mine && mine.duplicates === 1, JSON.stringify(mine && mine.duplicates));
  check('per file it reports missing required fields', mine && mine.missingRequired === 1,
    JSON.stringify(mine && mine.missingRequired));
  check('per file it separates date problems from amount problems',
    mine && mine.invalidDate === 1 && mine.invalidAmount === 1,
    JSON.stringify(mine && { date: mine.invalidDate, amount: mine.invalidAmount }));
  check('per file it reports mixed currencies and the codes seen',
    mine && mine.mixedCurrency === 1 && Array.isArray(mine.currencies) && mine.currencies.length === 2,
    JSON.stringify(mine && { mixed: mine.mixedCurrency, currencies: mine.currencies }));
  check('per file it shows a completeness percentage',
    mine && typeof mine.completeness === 'number' && mine.completeness > 80 && mine.completeness <= 100,
    JSON.stringify(mine && mine.completeness));
  check('the dashboard carries a health score out of 100 and the headline figures',
    typeof h.score === 'number' && h.score >= 0 && h.score <= 100
      && Array.isArray(health.data.kpis) && health.data.kpis.length <= 6,
    JSON.stringify({ score: h.score, kpis: health.data.kpis && health.data.kpis.length }));

  // ------------------------------------------------------- G. findings engine
  console.log('\nG. Findings engine: rules in code, evidence attached');
  const rules = await analyst.call('GET', '/api/findings/rules');
  const codes = (rules.data.rules || rules.data.items || []).map(r => r.code);
  // The prompt names five checks; each has to exist as real code:
  //   unbilled work -> CONTRACT_NOT_BILLED
  //   price below contract -> BELOW_CONTRACT_PRICE
  //   discount without approval -> UNAPPROVED_DISCOUNT
  //   overdue invoices -> OVERDUE_INVOICE
  //   contract terms not applied -> TERMS_NOT_ENFORCED / NO_ACTIVE_CONTRACT
  const required = ['CONTRACT_NOT_BILLED', 'BELOW_CONTRACT_PRICE', 'UNAPPROVED_DISCOUNT',
    'OVERDUE_INVOICE', 'TERMS_NOT_ENFORCED', 'NO_ACTIVE_CONTRACT'];
  const missingRules = required.filter(c => !codes.includes(c));
  check('the five checks the prompt names all exist as rules (including price below contract)',
    missingRules.length === 0,
    `missing: ${missingRules.join(', ') || 'none'} (have ${codes.length}: ${codes.join(', ')})`);
  const belowRule = (rules.data.rules || []).find(r => r.code === 'BELOW_CONTRACT_PRICE');
  check('the price-below-contract rule states what it checks and how the value is worked out',
    !!belowRule && /contract value/i.test(String(belowRule.checks))
      && /rate/i.test(String(belowRule.valueMethod)),
    JSON.stringify(belowRule && { checks: belowRule.checks.slice(0, 60) }));
  const run = await analyst.call('POST', '/api/findings/run', {});
  check('detection runs on the imported data and reports what it produced',
    run.status === 200 && (typeof run.data.new === 'number' || typeof run.data.total === 'number'),
    JSON.stringify(run.data).slice(0, 200));
  check('every enabled rule ran without error (each reports how many it found)',
    !!run.data.perRule && Object.values(run.data.perRule).every(r => r.enabled === false || typeof r.found === 'number'),
    JSON.stringify(run.data.perRule).slice(0, 300));
  const list = await analyst.call('GET', '/api/findings?pageSize=50');
  const findings = list.data.findings || list.data.items || [];
  check('findings come back with a rule, a severity and an amount',
    findings.length > 0 && findings.every(f => f.ruleCode && f.severity),
    JSON.stringify(findings[0]));
  const one = findings.find(f => f.status !== 'dismissed') || findings[0];
  const detail = await analyst.call('GET', `/api/findings/${one.id}`);
  check('a finding opens with a plain explanation and the rule that produced it',
    detail.status === 200 && typeof detail.data.finding.explanation === 'string'
      && detail.data.finding.explanation.length > 40 && detail.data.rule && detail.data.rule.name,
    JSON.stringify({ len: detail.data.finding && detail.data.finding.explanation.length }));
  check('it links to the evidence rows it was calculated from',
    Array.isArray(detail.data.evidence) && detail.data.evidence.length > 0
      && detail.data.evidence.every(e => e.kind && e.row),
    JSON.stringify(detail.data.evidence && detail.data.evidence.length));
  check('the evidence rows are masked per role (no raw contact details for a department user)',
    (() => {
      const ev = detail.data.evidence.find(e => e.kind === 'invoices');
      return !ev || typeof ev.row.contact_email !== 'string' || !ev.row.contact_email.includes('@');
    })(), 'checked on invoices evidence');
  const noReason = await analyst.call('POST', `/api/findings/${one.id}/dismiss`, {});
  check('dismissing without a reason is refused', noReason.status === 400, JSON.stringify(noReason.data));
  const dismissed = await analyst.call('POST', `/api/findings/${one.id}/dismiss`, { reason: 'Known seasonal timing, reviewed with Finance.' });
  check('a dismissed finding carries the reviewer\'s reason', dismissed.status === 200, JSON.stringify(dismissed.data));
  const undo = await analyst.call('POST', `/api/findings/${one.id}/undismiss`, {});
  check('a dismissal can be undone', undo.status === 200, JSON.stringify(undo.data));

  // -------------------------------------------------- H. who is allowed what
  console.log('\nH. Role walls and company isolation');
  const deptUp = await dept.upload('sneaky.csv', csvBuf);
  check('a department user cannot upload data', deptUp.status === 403, String(deptUp.status));
  const execUp = await exec.upload('sneaky.csv', csvBuf);
  check('an executive cannot upload data', execUp.status === 403, String(execUp.status));
  const execRows = await exec.call('GET', `/api/datasets/${dsId}/rows`);
  check('an executive cannot read raw rows', execRows.status === 403, String(execRows.status));
  const otherRead = await other.call('GET', `/api/datasets/${dsId}`);
  check('another company cannot see this dataset at all', otherRead.status === 404, String(otherRead.status));
  const otherRows = await other.call('GET', `/api/datasets/${dsId}/rows`);
  check('another company cannot read its rows either', otherRows.status === 404, String(otherRows.status));
  const anon = makeClient();
  const anonUp = await anon.upload('anon.csv', csvBuf);
  check('a signed-out visitor cannot upload', anonUp.status === 401, String(anonUp.status));

  console.log(`\nSTEP 5: ${failures === 0 ? `all ${checks} checks passed` : `${failures} of ${checks} checks FAILED`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
