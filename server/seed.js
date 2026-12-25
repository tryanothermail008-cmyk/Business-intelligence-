'use strict';
/**
 * Seed script: creates two isolated demo companies with clearly-labelled
 * SAMPLE data, demo users, sample FX rates and starter metric definitions.
 *
 * Run: npm run seed   (idempotent - skips if companies already exist)
 *
 * The sample CSVs are also written to data/samples/ so the guided setup
 * wizard can be re-run from scratch.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { getDb, nowIso, tx } = require('./db');
const { hashPassword, encryptField } = require('./crypto');
const { audit } = require('./audit');
const { KINDS, autoMap, runCleaning, bulkExclude, importDataset } = require('./mapping');

const SEED_PASSWORD = process.env.SEED_PASSWORD || 'ChangeMe!2026';
const { SAMPLES_DIR, ensureDirs } = require('./paths');

/* ---------- deterministic PRNG ---------- */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261217);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const int = (min, max) => min + Math.floor(rnd() * (max - min + 1));

/* ---------- sample content ---------- */
const UNITS = ['Lagos Operations', 'Abuja HQ', 'Port Harcourt Depot'];
const REGIONS = { 'Lagos Operations': 'South West', 'Abuja HQ': 'North Central', 'Port Harcourt Depot': 'South South' };
const CUSTOMERS = [
  'Terna Mills Plc', 'Oando Logistics Ltd', 'Kano Agro Exports', 'Delta Marine Services',
  'BlueOcean Retail Ltd', 'Sahel Energy Partners', 'Ibadan Textile Group', 'Calabar Fisheries Co',
  'Lekki Property Holdings', 'Abuja Fintech Systems', 'Niger Delta Fertilizer', 'Kaduna Steel Works',
  'Abeokuta Agro Processing', 'Onne Port Services', 'Yola Solar Farms', 'Enugu Coal Logistics',
  'Ikeja Electronics', 'Warri Refinery Services', 'Uyo Telecom Supplies', 'Jos Highland Foods',
];
const METHODS = ['Bank transfer', 'Direct debit', 'Cheque', 'Card', 'RTGS'];
const TERMS = ['Net 30', 'Net 45', 'Net 60', 'Net 15', '2/10 Net 30'];

function dateStr(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function addDays(iso, n) {
  const t = Date.parse(String(iso) + 'T00:00:00Z');
  if (Number.isNaN(t)) return iso; // keep invalid sample values as-is (they are test data)
  const d = new Date(t);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function addMonths(iso, n) {
  const t = Date.parse(String(iso) + 'T00:00:00Z');
  if (Number.isNaN(t)) return iso;
  const d = new Date(t);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}
function termsDays(t) {
  const m = /Net\s*(\d+)/i.exec(String(t || ''));
  return m ? Number(m[1]) : 30;
}

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(headers, rows) {
  return '﻿' + [headers.join(','), ...rows.map(r => headers.map(h => csvEscape(r[h])).join(','))].join('\r\n');
}

/* ============================================================
   Coherent sample world (Phase 2):
   customers have stable units, base prices and contract terms;
   violations are DELIBERATE and rare so findings tell a real story
   instead of flagging everything.
   ============================================================ */
function buildWorld() {
  const customers = CUSTOMERS.map((name, i) => ({
    name,
    unit: UNITS[i % UNITS.length],
    baseNgn: (180 + i * 145) * 10000,   // typical invoice value ₦1.8M – ₦4.55M
    baseUsd: 6000 + i * 1600,           // USD invoices $6k – $36k
    terms: TERMS[i % TERMS.length],
  }));

  const contracts = [];
  let cseq = 300;
  for (const c of customers) {
    cseq++;
    // Start Sep–Nov 2025 so the billing window matches the invoice window
    const start = dateStr(2025, 9 + (cseq % 3), 1 + ((cseq * 7) % 20));
    const months = cseq % 10 === 0 ? 12 : 24;   // ~15% end in 2026 (expired)
    const end = addMonths(start, months);
    const value = Math.round(c.baseNgn * months * (0.85 + rnd() * 0.3) / 10000) * 10000;
    const row = {
      contract_no: `CTR-${cseq}`, customer: c.name, start_date: start, end_date: end,
      value, currency: 'NGN', billing_terms: c.terms, unit: c.unit,
      region: REGIONS[c.unit], auto_renew: rnd() < 0.4 ? 'Yes' : 'No',
    };
    contracts.push(row);
    c.contract = row;
  }
  // Active contracts with NO invoices at all -> CONTRACT_NOT_BILLED findings
  for (const name of ['Brass Agro Mills', 'Sokoto Cotton Co', 'Aba Electronics Hub']) {
    cseq++;
    const unit = pick(UNITS);
    contracts.push({
      contract_no: `CTR-${cseq}`, customer: name, start_date: '2026-09-10', end_date: '2027-09-09',
      value: int(25000, 40000) * 10000, currency: 'NGN', billing_terms: pick(TERMS),
      unit, region: REGIONS[unit], auto_renew: 'No',
    });
  }
  // Brand-new contracts still inside the rule's grace period (no finding)
  for (const name of ['Yankari Agro Mills', 'Owerri Tech Park']) {
    cseq++;
    const unit = pick(UNITS);
    contracts.push({
      contract_no: `CTR-${cseq}`, customer: name, start_date: '2026-11-25', end_date: '2027-11-24',
      value: int(8000, 15000) * 10000, currency: 'NGN', billing_terms: pick(TERMS),
      unit, region: REGIONS[unit], auto_renew: 'Yes',
    });
  }
  // duplicate contract row for the cleaning demo
  contracts.push({ ...contracts[5] });
  return { customers, contracts };
}

/* ---------- generate invoices (terms & amounts follow the contract) ---------- */
function genInvoices(world) {
  const rows = [];
  let seq = 1000;
  const months = [];
  for (let y = 2025; y <= 2026; y++) {
    for (let m = 1; m <= 12; m++) {
      if (y === 2025 && m < 11) continue;
      months.push([y, m]);
    }
  }
  for (const [y, m] of months) {
    const n = int(15, 22);
    for (let i = 0; i < n; i++) {
      seq++;
      const c = pick(world.customers);
      const contract = c.contract;
      let issue = dateStr(y, m, int(1, 28));
      // 5%: issue BEFORE the contract starts -> NO_ACTIVE_CONTRACT finding
      if (rnd() < 0.05) issue = addDays(contract.start_date, -int(1, 40));
      const usd = rnd() < 0.15;
      const base = usd ? c.baseUsd : c.baseNgn;
      let amount = base * (0.9 + rnd() * 0.2);
      if (rnd() < 0.04) amount = base * (0.4 + rnd() * 0.2); // deliberate deep discount
      amount = usd ? Math.round(amount * 100) / 100 : Math.round(amount / 1000) * 1000;
      // 92% of invoices enforce the contract's terms; the rest violate them
      const terms = rnd() < 0.92
        ? contract.billing_terms
        : pick(TERMS.filter(t => t !== contract.billing_terms));
      rows.push({
        invoice_no: `INV-${seq}`,
        customer: c.name,
        amount: String(amount),
        currency: usd ? 'USD' : 'NGN',
        issue_date: issue,
        due_date: addDays(issue, termsDays(terms)),
        unit: c.unit,
        region: REGIONS[c.unit],
        payment_terms: terms,
        contact_email: `ap@${c.name.toLowerCase().replace(/[^a-z]+/g, '').slice(0, 10)}.com`,
        notes: rnd() < 0.12 ? 'Milestone billing' : '',
      });
    }
  }
  // --- deliberate quality issues for the cleaning step (sample data) ---
  for (const idx of [9, 54, 119, 179]) {
    if (rows[idx]) rows.push({ ...rows[idx], notes: 'DUPLICATE row (sample)' });
  }
  if (rows[21]) rows[21].amount = '';
  if (rows[98]) rows[98].amount = '';
  if (rows[39]) rows[39].issue_date = '31-13-2026';
  if (rows[65]) rows[65].invoice_no = '';
  if (rows[30]) rows[30].contact_email = '';
  return rows;
}

/* ---------- generate payments ---------- */
function genPayments(invoices) {
  const rows = [];
  let seq = 5000;
  for (const inv of invoices) {
    if (!inv.invoice_no || !inv.amount || !inv.issue_date) continue;
    if (rnd() < 0.22) continue;               // ~22% stay unpaid -> outstanding/overdue
    seq++;
    const paidDate = addDays(inv.issue_date, int(5, 55));
    if (paidDate > '2026-12-17') continue;
    rows.push({
      payment_no: `PMT-${seq}`,
      invoice_no: inv.invoice_no,
      amount: inv.amount,
      currency: inv.currency,
      paid_date: paidDate,
      method: pick(METHODS),
      unit: inv.unit,
      region: inv.region,
    });
  }
  // Deliberate leakage cases for the rule catalogue:
  // 1) duplicate payment on one invoice -> OVERPAYMENT finding
  const paid = rows.filter(r => r.currency === 'NGN');
  if (paid[15]) {
    seq++;
    rows.push({ ...paid[15], payment_no: `PMT-${seq}` }); // same invoice, different ref
  }
  // 2) payments referencing an invoice that does not exist -> PAYMENT_WITHOUT_INVOICE
  for (const ref of ['INV-9001', 'INV-9002']) {
    seq++;
    rows.push({
      payment_no: `PMT-${seq}`, invoice_no: ref, amount: String(int(150, 900) * 10000),
      currency: 'NGN', paid_date: addDays('2026-11-10', int(0, 20)), method: pick(METHODS),
      unit: pick(UNITS), region: null,
    });
  }
  rows[rows.length - 1].region = REGIONS[rows[rows.length - 1].unit];
  rows[rows.length - 2].region = REGIONS[rows[rows.length - 2].unit];
  // duplicate payment_no row (cleaning demo - excluded before import)
  if (rows[40]) rows.push({ ...rows[40] });
  // payment missing amount (cleaning demo)
  if (rows[70]) rows[70].amount = '';
  return rows;
}

/* ---------- contracts are generated from the world ---------- */
function genContracts(world) {
  return world.contracts;
}

/* ---------- load a CSV into the full pipeline ---------- */
function loadSampleDataset(companyId, userId, kind, filename, csvText, { excludeDuplicates = true } = {}) {
  const db = getDb();
  // parse with the same parser the app uses
  const { parseUpload } = require('./ingest');
  const parsed = parseUpload(filename, Buffer.from(csvText, 'utf8'));
  if (parsed.error) throw new Error(filename + ': ' + parsed.error);

  const ts = nowIso();
  const name = filename.replace(/^SAMPLE_/, '').replace(/\.[^.]+$/, '');
  const info = db.prepare(`
    INSERT INTO datasets (company_id, name, kind, filename, size_bytes, status, row_count,
      is_sample, uploaded_by, created_at, updated_at)
    VALUES (?,?,?,?,?,'uploaded',?,1,?,?,?)
  `).run(companyId, name, kind, filename, Buffer.byteLength(csvText),
    parsed.rows.length, userId, ts, ts);
  const datasetId = Number(info.lastInsertRowid);

  const insert = db.prepare('INSERT INTO raw_rows (dataset_id, company_id, row_no, data_json) VALUES (?,?,?,?)');
  db.exec('BEGIN');
  try {
    parsed.rows.forEach((r, i) => insert.run(datasetId, companyId, i + 1, JSON.stringify(r)));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }

  const mapping = autoMap(parsed.headers, kind);
  db.prepare('UPDATE datasets SET mapping_json = ?, status = ? WHERE id = ?')
    .run(JSON.stringify(mapping), 'mapped', datasetId);
  runCleaning(datasetId);
  if (excludeDuplicates) {
    bulkExclude(datasetId, ['duplicate'], true, null);
  }
  const result = importDataset(datasetId, { id: userId });
  audit({
    companyId, userId, action: 'dataset.imported',
    entityType: 'dataset', entityId: datasetId, ip: null,
    detail: { ...result, kind, sample: true, source: 'seed' },
  });
  return { datasetId, ...result };
}

/* ---------- main ---------- */
function main() {
  const db = getDb();

  const existing = db.prepare('SELECT id FROM companies WHERE slug = ?').get('aurora-demo');
  if (existing) {
    console.log('Seed already applied (aurora-demo exists). Nothing to do.');
    return;
  }

  ensureDirs();

  /* ===== Company 1: Aurora Industrial Group (main demo) ===== */
  const ts = nowIso();
  const auroraId = Number(db.prepare(`
    INSERT INTO companies (name, slug, base_currency, is_sample, created_at) VALUES (?,?,?,?,?)
  `).run('Aurora Industrial Group', 'aurora-demo', 'NGN', 1, ts).lastInsertRowid);

  const users = [
    { email: 'admin@aurora-demo.com', name: 'Ada Nwosu', role: 'admin', unit: null },
    { email: 'analyst@aurora-demo.com', name: 'Chidi Okeke', role: 'analyst', unit: null },
    { email: 'exec@aurora-demo.com', name: 'Funmilayo Adeyemi', role: 'executive', unit: null },
    { email: 'ops@aurora-demo.com', name: 'Tunde Bakare', role: 'department', unit: 'Lagos Operations' },
  ];
  const userIds = {};
  for (const u of users) {
    const id = Number(db.prepare(`
      INSERT INTO users (company_id, email, name, role, business_unit, password_hash, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(auroraId, u.email, u.name, u.role, u.unit, hashPassword(SEED_PASSWORD), ts).lastInsertRowid);
    userIds[u.email] = id;
    audit({
      companyId: auroraId, userId: id, action: 'admin.user.created',
      entityType: 'user', entityId: id, ip: null,
      detail: { email: u.email, role: u.role, seeded: true },
    });
  }

  /* ===== Company 2: Zenith Trading Ltd (isolation proof) ===== */
  const zenId = Number(db.prepare(`
    INSERT INTO companies (name, slug, base_currency, is_sample, created_at) VALUES (?,?,?,?,?)
  `).run('Zenith Trading Ltd', 'zenith-demo', 'NGN', 1, ts).lastInsertRowid);
  const zenAdmin = Number(db.prepare(`
    INSERT INTO users (company_id, email, name, role, password_hash, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(zenId, 'admin@zenith-demo.com', 'Zainab Yusuf', 'admin', hashPassword(SEED_PASSWORD), ts).lastInsertRowid);
  audit({
    companyId: zenId, userId: zenAdmin, action: 'admin.user.created',
    entityType: 'user', entityId: zenAdmin, ip: null,
    detail: { email: 'admin@zenith-demo.com', role: 'admin', seeded: true },
  });

  /* ===== FX rates (sample reference data) ===== */
  const fx = [
    ['USD', 1548.5, '2026-12-15'],
    ['GBP', 1972.3, '2026-12-15'],
    ['EUR', 1684.1, '2026-12-15'],
    ['AED', 421.7, '2026-12-15'],
  ];
  const fxIns = db.prepare('INSERT INTO fx_rates (currency, rate_to_base, as_of, is_sample) VALUES (?,?,?,1)');
  for (const f of fx) fxIns.run(...f);

  /* ===== metric definitions (one per metric) ===== */
  const metrics = [
    ['Outstanding', 'Invoiced value not yet matched to a payment.', 'Sum(invoice.amount) - sum(matched payments) for open invoices, in base currency at sample FX rates.', 'Finance'],
    ['Overdue', 'Open invoices whose due date is before today.', 'Sum(open amount) where due_date < server today.', 'Finance'],
    ['Collection rate', 'Share of invoiced value collected in the period.', 'Collected / Invoiced x 100 for the selected date range.', 'Finance'],
    ['Average days to pay', 'Mean days from invoice issue to payment.', 'Mean(paid_date - issue_date) over matched invoices.', 'Operations'],
    ['Health score', 'How trustworthy the imported data is today.', '100 - 3x(issue rate) - 30x(1 - active dataset share), clamped 0-100.', 'Data team'],
  ];
  const mIns = db.prepare(`
    INSERT INTO metric_definitions (company_id, name, description, formula_note, owner, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  for (const m of metrics) mIns.run(auroraId, ...m, 'seed', ts, ts);

  /* ===== sample CSVs (also saved to data/samples/ for re-runs) ===== */
  const world = buildWorld();
  const conRows = genContracts(world);
  const invRows = genInvoices(world);
  const payRows = genPayments(invRows);

  const invHeaders = ['invoice_no', 'customer', 'amount', 'currency', 'issue_date', 'due_date', 'unit', 'region', 'payment_terms', 'contact_email', 'notes'];
  const payHeaders = ['payment_no', 'invoice_no', 'amount', 'currency', 'paid_date', 'method', 'unit', 'region'];
  const conHeaders = ['contract_no', 'customer', 'start_date', 'end_date', 'value', 'currency', 'billing_terms', 'unit', 'region', 'auto_renew'];

  const invCsv = toCsv(invHeaders, invRows);
  const payCsv = toCsv(payHeaders, payRows);
  const conCsv = toCsv(conHeaders, conRows);

  const files = {
    'SAMPLE_invoices.csv': invCsv,
    'SAMPLE_payments.csv': payCsv,
    'SAMPLE_contracts.csv': conCsv,
  };
  for (const [fn, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(SAMPLES_DIR, fn), content, 'utf8');
  }

  /* ===== load through the real pipeline (map -> clean -> import) ===== */
  const r1 = loadSampleDataset(auroraId, userIds['admin@aurora-demo.com'], 'invoices', 'SAMPLE_invoices.csv', invCsv);
  const r2 = loadSampleDataset(auroraId, userIds['admin@aurora-demo.com'], 'payments', 'SAMPLE_payments.csv', payCsv);
  const r3 = loadSampleDataset(auroraId, userIds['admin@aurora-demo.com'], 'contracts', 'SAMPLE_contracts.csv', conCsv);

  /* ===== Zenith: one small dataset so isolation is visible ===== */
  const zInv = invRows.slice(0, 30).map((r, i) => ({
    ...r,
    invoice_no: `ZEN-${9000 + i}`,
    customer: 'Zenith ' + r.customer,
  }));
  const zCsv = toCsv(invHeaders, zInv);
  fs.writeFileSync(path.join(SAMPLES_DIR, 'SAMPLE_zenith_invoices.csv'), zCsv, 'utf8');
  loadSampleDataset(zenId, zenAdmin, 'invoices', 'SAMPLE_zenith_invoices.csv', zCsv, { excludeDuplicates: false });

  /* ===== Company screening: the three reported scenarios, loaded from the
   * actual published figures (each row names its source). Loaded through the
   * same map -> clean -> import pipeline as any upload, then screened by
   * screen.js (pure code - same rules the "Run screening" button uses). ===== */
  const screeningFiles = {
    'SCREENING_CWG.csv': `entity,period,metric,value,currency,source,audited,note
CWG Plc,FY2025,revenue,65600000000,NGN,Technext24 (audited accounts),yes,audited FY2025 +41% YoY
CWG Plc,FY2024,revenue,46400000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,profit_after_tax,4975000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2024,profit_after_tax,3044000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,operating_cash_flow,-2168000000,NGN,Technext24 (audited accounts),yes,turnaround from +5.805bn
CWG Plc,FY2024,operating_cash_flow,5805000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,contract_assets,11600000000,NGN,Technext24 (audited accounts),yes,unbilled contract assets +623% YoY
CWG Plc,FY2024,contract_assets,1600000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,trade_receivables,8300000000,NGN,Technext24 (audited accounts),yes,net of ECL
CWG Plc,FY2024,trade_receivables,5400000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,contract_asset_credit_loss_provision,102300000,NGN,Technext24 (audited accounts),yes,0.9% of contract assets
CWG Plc,FY2024,contract_asset_credit_loss_provision,16200000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,trade_receivable_credit_loss_provision,127300000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2024,trade_receivable_credit_loss_provision,61300000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,cash_and_equivalents,5200000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2024,cash_and_equivalents,6000000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,borrowings,4600000000,NGN,Technext24 (audited accounts),yes,short-term debt up from 2.0bn
CWG Plc,FY2024,borrowings,2000000000,NGN,Technext24 (audited accounts),yes,
CWG Plc,FY2025,dividend_total,1767000000,NGN,Technext24 (audited accounts),yes,proposed despite negative operating cash flow
`,
    'SCREENING_SCOA.csv': `entity,period,metric,value,currency,source,audited,note
SCOA Nigeria,FY2025,revenue,8360000000,NGN,Nairametrics (NGX audited filing),yes,-38.4% YoY
SCOA Nigeria,FY2024,revenue,13530000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,profit_after_tax,553750000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2024,profit_after_tax,228810000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,profit_before_tax,804700000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,borrowings,12017000000,NGN,Nairametrics (NGX audited filing),yes,borrowings +115.2% YoY
SCOA Nigeria,FY2024,borrowings,5580000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,total_liabilities,19870000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2024,total_liabilities,9560000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,total_equity,1730000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2024,total_equity,1140000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,total_assets,22990000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2024,total_assets,12010000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,trade_and_other_receivables,11490000000,NGN,Nairametrics (NGX audited filing),yes,up from 904m - trade/other breakdown requested
SCOA Nigeria,FY2024,trade_and_other_receivables,904000000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,finance_costs,0,NGN,Nairametrics (NGX audited filing),yes,zero on 12.017bn debt vs 4.01m in 2024
SCOA Nigeria,FY2024,finance_costs,4010000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,finance_income,42480000,NGN,Nairametrics (NGX audited filing),yes,
SCOA Nigeria,FY2025,cash_and_equivalents,1050000000,NGN,Nairametrics (NGX audited filing),yes,cash -74% YoY
SCOA Nigeria,FY2024,revenue,5930000000,NGN,AfricanFinancials (abridged),no,abridged PDF implies +41% growth - conflicts with NGX filing
SCOA Nigeria,FY2025,revenue,8360000000,NGN,AfricanFinancials (abridged),no,agrees with primary figure
SCOA Nigeria,FY2025,profit_after_tax,477900000,NGN,AfricanFinancials (abridged),no,equity statement figure - conflicts with primary
SCOA Nigeria,FY2025,total_assets,23910000000,NGN,AfricanFinancials (abridged),no,conflicts with primary
SCOA Nigeria,FY2025,operating_cash_flow,-8687259430,NGN,AfricanFinancials (abridged),no,unaudited cash flow statement - net cash used in operations
`,
    'SCREENING_TPOWER.csv': `entity,period,metric,value,currency,source,audited,note
Transcorp Group,FY2025,revenue,544100000000,NGN,AfricanFinancials (abridged),yes,+33% YoY
Transcorp Group,FY2024,revenue,407900000000,NGN,AfricanFinancials (abridged),yes,
Transcorp Group,FY2025,profit_after_tax,135900000000,NGN,AfricanFinancials (abridged),yes,+45% YoY
Transcorp Group,FY2024,profit_after_tax,94100000000,NGN,AfricanFinancials (abridged),yes,
Transcorp Group,FY2025,operating_profit,197300000000,NGN,AfricanFinancials (abridged),yes,
Transcorp Group,FY2024,operating_profit,149000000000,NGN,AfricanFinancials (abridged),yes,
Transcorp Group,FY2025,profit_before_tax,179500000000,NGN,Leadership (AllAfrica),yes,group PBT at settlement announcement
Transcorp Group,FY2025,dividend_per_share,2,NGN,AfricanFinancials (abridged),yes,doubled from 1.00
Transcorp Group,FY2024,dividend_per_share,1,NGN,AfricanFinancials (abridged),yes,
Transcorp Power,FY2025,revenue,398270000000,NGN,Nairametrics (annual report),yes,+30.02% YoY
Transcorp Power,FY2024,revenue,305940000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2025,profit_before_tax,120000000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2024,profit_before_tax,113290000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2025,profit_after_tax,91420000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2025,finance_costs,10710000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2024,finance_costs,9860000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2025,total_assets,563480000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2024,total_assets,396780000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2025,total_equity,183400000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2024,total_equity,126630000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2025,total_liabilities,380080000000,NGN,AfricanFinancials (H1-2026),yes,comparative balance sheet
Transcorp Power,FY2025,trade_and_other_receivables,468390000000,NGN,Nairametrics (annual report),yes,gross receivables +170bn (+57%) YoY
Transcorp Power,FY2024,trade_and_other_receivables,298390000000,NGN,Nairametrics (annual report),yes,
Transcorp Power,FY2025,trade_receivables,419680000000,NGN,TheSun (annual report),yes,trade-only breakdown
Transcorp Power,FY2025,borrowings,30690000000,NGN,TheSun (annual report),yes,interest-bearing loans
Transcorp Power,FY2024,cash_and_equivalents,8340000000,NGN,MetroBusinessNews (FY2024),yes,end-2024
Transcorp Power,FY2025,cash_and_equivalents,2220000000,NGN,TheSun (annual report),yes,
Transcorp Power,FY2025,provisions_doubtful_debts,23160000000,NGN,BusinessDay (9M-2025),no,provisions at Oct2025 up from 15.47bn
Transcorp Power,FY2024,provisions_doubtful_debts,15470000000,NGN,BusinessDay (FY2024),no,prior-year provisions
Transcorp Power,FY2025,provisions_doubtful_debts,27600000000,NGN,HiAltitude Capital,no,6.2% of 447.3bn gross receivables
Transcorp Power,9M2025,receivables_from_top_counterparty,418500000000,NGN,BusinessDay (9M-2025),no,unpaid invoices primarily NBET
Transcorp Power,9M2025,total_receivables_and_related,432150000000,NGN,BusinessDay (9M-2025),no,invoice book at Sep2025
Transcorp Power,FY2025,unrecognised_interest_income,72200000000,NGN,TheSun (H1-2026),no,company calculation for 2025 - outside receivables
Transcorp Power,9M2025,unrecognised_interest_income,126000000000,NGN,BusinessDay (9M-2025),no,as of Sep2025
Transcorp Power,FY2025,settlement_reconciled_signed,1,NGN,Leadership (AllAfrica),no,reconciled and signed by Transcorp and NBET in Mar2026
Transcorp Power,FY2025,settlement_cash_received,0,NGN,Leadership (AllAfrica),no,no settlement cash in reported figures yet
Transcorp Power,HY2026,trade_and_other_receivables,529420000000,NGN,AfricanFinancials (H1-2026),no,gross receivables - net 501.62bn
Transcorp Power,HY2026,revenue,181970000000,NGN,AfricanFinancials (H1-2026),no,interim revenue
Transcorp Power,HY2026,profit_after_tax,38500000000,NGN,AfricanFinancials (H1-2026),no,unaudited interim
Transcorp Power,HY2026,cash_and_equivalents,667930000,NGN,AfricanFinancials (H1-2026),no,
Transcorp Power,HY2026,borrowings,6363000000,NGN,TheSun (H1-2026),no,total interest-bearing
Transcorp Power,HY2026,total_equity,189340000000,NGN,AfricanFinancials (H1-2026),no,
Transcorp Power,HY2026,operating_cash_flow,-4220000000,NGN,AfricanFinancials (H1-2026),no,net cash used in operations
Transcorp Power,HY2026,operating_cash_flow,-5570000000,NGN,TheSun (H1-2026),no,conflicts with AfricanFinancials figure
`,
  };
  for (const [fn, content] of Object.entries(screeningFiles)) {
    fs.writeFileSync(path.join(SAMPLES_DIR, fn), content, 'utf8');
    const up = loadSampleDataset(auroraId, userIds['admin@aurora-demo.com'], 'financials', fn, content);
    console.log(`  screening dataset ${fn}: ${up.imported} rows imported`);
  }
  const { runScreening } = require('./screen');
  const scr = runScreening(auroraId, { id: userIds['admin@aurora-demo.com'] });
  console.log(`  screening: ${scr.findings} open flags across ${scr.entities} entities`);

  /* ===== Phase 2: run leakage detection (findings + baseline for outcomes) ===== */
  const { runDetection } = require('./detect');
  const det1 = runDetection(auroraId, { id: userIds['admin@aurora-demo.com'] });
  const det2 = runDetection(zenId, { id: zenAdmin });

  /* ===== Phase 3: demo actions driven through the REAL workflow service =====
   * States covered: completed (partial recovery), in progress, awaiting
   * approval, approved, rejected. The analyst proposes and the admin approves,
   * so the two-person rule is satisfied by construction. */
  const anyAction = db.prepare('SELECT 1 AS x FROM actions WHERE company_id = ?').get(auroraId);
  if (!anyAction) {
    const { round2 } = require('./metrics');
    const { createAction, transition } = require('./actionflow');
    const pickFinding = (rule, needValue = true) => db.prepare(`
      SELECT * FROM findings WHERE company_id = ? AND rule_code = ? AND status = 'new'
        ${needValue ? 'AND value > 0' : ''}
      ORDER BY COALESCE(value_base, 0) DESC, id ASC LIMIT 1
    `).get(auroraId, rule);
    const actors = {
      analyst: { id: userIds['analyst@aurora-demo.com'], role: 'analyst', companyId: auroraId, name: 'Chidi Okeke', email: 'analyst@aurora-demo.com', businessUnit: null },
      admin: { id: userIds['admin@aurora-demo.com'], role: 'admin', companyId: auroraId, name: 'Ada Nwosu', email: 'admin@aurora-demo.com', businessUnit: null },
      dept: { id: userIds['ops@aurora-demo.com'], role: 'department', companyId: auroraId, name: 'Tunde Bakare', email: 'ops@aurora-demo.com', businessUnit: 'Lagos Operations' },
    };
    const mk = (actor, title, description, finding) => createAction({
      companyId: auroraId, actor, title, description,
      findingId: finding ? finding.id : null,
    });

    // 1) completed: overdue balance recovered at 60% (propose->approve->start->complete)
    const fOd = pickFinding('OVERDUE_INVOICE');
    if (fOd) {
      const a1 = mk(actors.analyst,
        `Recover overdue balance - ${fOd.subject_label || fOd.id}`,
        'Formal demand notice issued; customer engaged on a payment plan.', fOd);
      transition(auroraId, a1.id, 'approve', actors.admin,
        { note: 'Approved - proceed with formal demand notice and payment plan.' });
      transition(auroraId, a1.id, 'start', actors.analyst, {});
      transition(auroraId, a1.id, 'complete', actors.analyst, {
        recoveredAmount: round2((fOd.value || 0) * 0.6),
        note: 'Part payment received (60% of the flagged balance); remainder on an agreed payment plan.',
      });
    }
    // 2) in progress: unapproved discount being recovered
    const fDsc = pickFinding('UNAPPROVED_DISCOUNT');
    if (fDsc) {
      const a2 = mk(actors.analyst,
        `Recover unapproved discount - ${fDsc.subject_label || fDsc.id}`,
        'Customer success to confirm authorisation; credit note or repricing to follow.', fDsc);
      transition(auroraId, a2.id, 'approve', actors.admin,
        { note: 'Approved - confirm whether a discount was authorised before issuing credit.' });
      transition(auroraId, a2.id, 'start', actors.analyst, {});
    }
    // 3) awaiting approval (feeds the Home attention item)
    const fTrm = pickFinding('TERMS_NOT_ENFORCED', false);
    if (fTrm) {
      mk(actors.analyst,
        `Enforce contract terms - ${fTrm.subject_label || fTrm.id}`,
        'Reconcile invoiced amounts against signed contract rates; bill the delta or fix master data.', fTrm);
    }
    // 4) rejected: contract gap covered by group MSA (false positive)
    const fNc = pickFinding('NO_ACTIVE_CONTRACT', false);
    if (fNc) {
      const a4 = mk(actors.analyst,
        `Secure active contract - ${fNc.subject_label || fNc.id}`,
        'Procurement to confirm coverage and attach the agreement.', fNc);
      transition(auroraId, a4.id, 'reject', actors.admin, {
        reason: 'Covered by the group master services agreement - false positive. Finding will be dismissed separately.',
      });
    }
    // 5) department proposal, approved and awaiting start (unit-scoped)
    const a5 = mk(actors.dept,
      'Lagos Operations: chase open balances with AP teams',
      'Weekly follow-up on overdue accounts owned by this unit.', null);
    transition(auroraId, a5.id, 'approve', actors.admin,
      { note: 'Approved - weekly cadence for four weeks, report back to finance.' });

    /* Sample history: give the demo workflow realistic past dates so the
     * Stakeholder Report shows real durations instead of 0 hours. Relative
     * order is preserved and detection stays BEFORE every proposal. */
    const daysAgo = (n, h = 0) =>
      new Date(Date.now() - n * 864e5 - h * 36e5).toISOString();
    // first seen 7 days ago (so detection -> proposal durations are real);
    // last confirmed stays at run time so it matches "last run"
    db.prepare('UPDATE findings SET first_detected_at = ? WHERE company_id = ?')
      .all(daysAgo(7), auroraId);
    const setTimes = db.prepare(`
      UPDATE actions SET proposed_at = ?, approved_at = ?, started_at = ?,
        completed_at = ?, rejected_at = ? WHERE id = ?
    `);
    const allA = db.prepare('SELECT id, title FROM actions WHERE company_id = ?').all(auroraId);
    for (const a of allA) {
      if (a.title.startsWith('Recover overdue balance')) {
        setTimes.run(daysAgo(6), daysAgo(5), daysAgo(5), daysAgo(2), null, a.id);
      } else if (a.title.startsWith('Recover unapproved discount')) {
        setTimes.run(daysAgo(4), daysAgo(3), daysAgo(3), null, null, a.id);
      } else if (a.title.startsWith('Enforce contract terms')) {
        setTimes.run(daysAgo(5), null, null, null, null, a.id);
      } else if (a.title.startsWith('Secure active contract')) {
        setTimes.run(daysAgo(6), null, null, null, daysAgo(5), a.id);
      } else if (a.title.startsWith('Lagos Operations:')) {
        setTimes.run(daysAgo(3), daysAgo(2), null, null, null, a.id);
      }
    }
  }

  /* ===== Phase 6: case-first sample cases, teams, collaboration =====
   * Three ready-made cases from the public-report figures already loaded
   * by company screening. Found / approved / received stay separate;
   * sample cases carry expected values only (no proven recoveries). */
  db.prepare('INSERT OR REPLACE INTO settings (company_id, key, value) VALUES (?,?,?)')
    .run(auroraId, 'sample_mode', '1');

  const caseTeam = [
    { email: 'tunde@aurora-demo.com', name: 'Tunde Adebayo', role: 'analyst', unit: null },
    { email: 'ngozi@aurora-demo.com', name: 'Ngozi Eze', role: 'executive', unit: null },
    { email: 'emeka@aurora-demo.com', name: 'Emeka Obi', role: 'department', unit: 'Billing' },
    { email: 'bisi@aurora-demo.com', name: 'Bisi Okonkwo', role: 'analyst', unit: null },
    { email: 'yusuf@aurora-demo.com', name: 'Yusuf Abubakar', role: 'executive', unit: null },
    { email: 'chika@aurora-demo.com', name: 'Chika Eze', role: 'department', unit: 'Credit Control' },
    { email: 'dayo@aurora-demo.com', name: 'Dayo Adeleke', role: 'department', unit: 'Sales' },
    { email: 'femi@aurora-demo.com', name: 'Femi Balogun', role: 'department', unit: 'Revenue Collections' },
  ];
  for (const u of caseTeam) {
    const id = Number(db.prepare(`
      INSERT INTO users (company_id, email, name, role, business_unit, password_hash, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(auroraId, u.email, u.name, u.role, u.unit, hashPassword(SEED_PASSWORD), ts).lastInsertRowid);
    userIds[u.email] = id;
    audit({
      companyId: auroraId, userId: id, action: 'admin.user.created',
      entityType: 'user', entityId: id, ip: null,
      detail: { email: u.email, role: u.role, seeded: true, forCases: true },
    });
  }

  const findEntity = (like) => {
    const r = db.prepare(
      'SELECT DISTINCT entity FROM financial_metrics WHERE company_id = ? AND entity LIKE ? LIMIT 1'
    ).get(auroraId, like);
    return r ? r.entity : null;
  };
  const entCwg = findEntity('CWG%');
  const entScoa = findEntity('SCOA%');
  const entTp = findEntity('Transcorp Power%');

  const SAMPLE_LABEL = 'SAMPLE: based on public company reports, not verified findings';
  const mkCase = (name, summary, entity, stage, severity, due, ownerEmail, sector) => {
    const now = nowIso();
    const id = Number(db.prepare(`
      INSERT INTO cases (company_id, name, summary, kind, sample_label, entity_code, sector,
        stage, severity, due_date, owner_user_id, created_by, created_at, updated_at)
      VALUES (?,?,?,'sample',?,?,?,?,?,?,?,?,?,?)
    `).run(auroraId, name, summary, SAMPLE_LABEL, entity, sector, stage, severity, due,
      userIds[ownerEmail], userIds['admin@aurora-demo.com'], now, now).lastInsertRowid);
    audit({ companyId: auroraId, userId: userIds['admin@aurora-demo.com'], ip: null,
      action: 'case.created', entityType: 'case', entityId: id, detail: { name, seeded: true } });
    logEv(id, 'case_created', null, name, 'Seeded sample case', userIds['admin@aurora-demo.com']);
    if (stage !== 'Draft') logEv(id, 'stage_change', 'Draft', stage, 'Sample scenario starts here', userIds[ownerEmail]);
    return id;
  };
  const logEv = (caseId, kind, fromV, toV, reason, userId) => db.prepare(`
    INSERT INTO case_events (case_id, kind, from_value, to_value, reason, user_id, at)
    VALUES (?,?,?,?,?,?,?)
  `).run(caseId, kind, fromV, toV, reason, userId, nowIso());
  const addMember = (caseId, email, caseRole, unit) => db.prepare(`
    INSERT OR IGNORE INTO case_members (case_id, user_id, case_role, business_unit, added_by, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(caseId, userIds[email], caseRole, unit || null, userIds['admin@aurora-demo.com'], nowIso());
  const linkFindings = (caseId, entity) => {
    if (!entity) return 0;
    return db.prepare(
      `UPDATE findings SET case_id = ? WHERE company_id = ? AND subject_type = 'screening' AND subject_key LIKE ?`
    ).run(caseId, auroraId, entity + '|%').changes;
  };
  const mkAction = (caseId, title, description, expected, proposer, opts = {}) => Number(db.prepare(`
    INSERT INTO actions (company_id, finding_id, title, description, status, expected_value,
      currency, proposed_by, proposed_at, approved_by, approved_at, approval_note,
      unit, case_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(auroraId, null, title, description, opts.status || 'proposed', expected, 'NGN',
    userIds[proposer], opts.proposedAt || nowIso(),
    opts.approvedBy ? userIds[opts.approvedBy] : null,
    opts.approvedAt || null, opts.approvalNote || null,
    opts.unit || null, caseId, nowIso(), nowIso()).lastInsertRowid);

  const case1 = mkCase('Work done but not yet billed',
    'Technology services company: revenue grew 41% to ₦65.6bn, yet cash from operations swung from +₦5.805bn to −₦2.168bn and work done but not yet billed jumped from ₦1.6bn to ₦11.6bn. Dividend of ₦1.767bn proposed. Public annual-report figures — not a verified finding.',
    entCwg, 'Action proposed', 'high', '2026-12-26', 'tunde@aurora-demo.com',
    'Technology services');
  addMember(case1, 'admin@aurora-demo.com', 'admin');
  addMember(case1, 'tunde@aurora-demo.com', 'analyst');
  addMember(case1, 'ngozi@aurora-demo.com', 'executive');
  addMember(case1, 'emeka@aurora-demo.com', 'department', 'Billing');
  const c1Linked = linkFindings(case1, entCwg);

  const case2 = mkCase('Customers owe more than a year of sales',
    'Vehicles and equipment company: revenue fell 38.4% to ₦8.36bn while money customers owe us jumped from ₦0.904bn to ₦11.49bn (about 500 days of sales). Borrowings up 115% to ₦12.017bn with zero finance costs reported, cash down 74% to ₦1.05bn. Data check: sources disagree on whether the figures are audited — ask for the NGX filing. Public reports — not a verified finding.',
    entScoa, 'Findings', 'critical', '2027-01-09', 'bisi@aurora-demo.com',
    'Vehicles and equipment');
  addMember(case2, 'admin@aurora-demo.com', 'admin');
  addMember(case2, 'bisi@aurora-demo.com', 'analyst');
  addMember(case2, 'yusuf@aurora-demo.com', 'executive');
  addMember(case2, 'chika@aurora-demo.com', 'department', 'Credit Control');
  addMember(case2, 'dayo@aurora-demo.com', 'department', 'Sales');
  const c2Linked = linkFindings(case2, entScoa);

  const case3 = mkCase('One large customer pays slowly',
    'Power generation company: money customers owe us rose from ₦298.39bn to ₦468.39bn (+57%), mostly one government buyer. Provision for bad debts grew from ₦15.47bn to ₦23.16bn (about 5% cover). Settlement talks later reported — signed balances are not cash. Public reports — not a verified finding.',
    entTp, 'In progress', 'critical', '2026-12-31', 'tunde@aurora-demo.com',
    'Power generation');
  addMember(case3, 'admin@aurora-demo.com', 'admin');
  addMember(case3, 'tunde@aurora-demo.com', 'analyst');
  addMember(case3, 'ngozi@aurora-demo.com', 'executive');
  addMember(case3, 'femi@aurora-demo.com', 'department', 'Revenue Collections');
  const c3Linked = linkFindings(case3, entTp);

  // Proposed / approved actions (expected values only — no recovered amounts)
  const a1 = mkAction(case1, 'Ask for the billing schedule behind ₦11.6bn of work done but not yet billed',
    'Finance to confirm which completed work is awaiting invoices, and when each will be billed.',
    8070400000, 'tunde@aurora-demo.com');
  const a2 = mkAction(case2, 'Request the trade-only breakdown of the ₦11.49bn customers owe us',
    'Credit control needs the split inside “trade and other receivables” before we judge how old the balances are.',
    0, 'bisi@aurora-demo.com', { unit: 'Credit Control' });
  const a3 = mkAction(case2, 'Confirm the audited status of these figures with the NGX filing',
    'Two sources disagree on whether the numbers are audited. Get the filing copy and settle it.',
    0, 'bisi@aurora-demo.com');
  const a4 = mkAction(case3, 'Chase settlement of the signed reconciliation with the buyer',
    'Reconciliations were signed by both sides. Follow up until the cash lands; the uncovered 10% is the target.',
    23679000000, 'tunde@aurora-demo.com', {
      status: 'approved', approvedBy: 'ngozi@aurora-demo.com', approvedAt: nowIso(),
      approvalNote: 'Approved — chase the amount the provisions do not cover. Report back weekly.',
      unit: 'Revenue Collections',
    });

  // Decision Ledger: expected values only for sample cases (nothing proven received)
  const { appendEntry } = require('./ledger');
  appendEntry({ companyId: auroraId, actorId: userIds['tunde@aurora-demo.com'],
    actorLabel: 'Tunde Adebayo', decision: 'expected', entityType: 'case', entityId: case1,
    summary: 'Expected value in case “Work done but not yet billed”: up to ₦8.07bn that provisions do not cover — expected, not received.',
    amount: 8070400000, currency: 'NGN', amountBase: null, caseId: case1 });
  appendEntry({ companyId: auroraId, actorId: userIds['bisi@aurora-demo.com'],
    actorLabel: 'Bisi Okonkwo', decision: 'expected', entityType: 'case', entityId: case2,
    summary: 'Expected value in case “Customers owe more than a year of sales”: up to ₦11.49bn under review pending the NGX filing — expected, not received.',
    amount: 11490000000, currency: 'NGN', amountBase: null, caseId: case2 });
  appendEntry({ companyId: auroraId, actorId: userIds['tunde@aurora-demo.com'],
    actorLabel: 'Tunde Adebayo', decision: 'expected', entityType: 'case', entityId: case3,
    summary: 'Expected value in case “One large customer pays slowly”: ₦23.679bn uncovered by provisions (10% never-paid scenario) — expected, not received.',
    amount: 23679000000, currency: 'NGN', amountBase: null, caseId: case3 });
  appendEntry({ companyId: auroraId, actorId: userIds['ngozi@aurora-demo.com'],
    actorLabel: 'Ngozi Eze', decision: 'case_action_approved', entityType: 'case_action', entityId: a4,
    summary: 'Approved in case “One large customer pays slowly”: Chase settlement of the signed reconciliation with the buyer — chase weekly.',
    amount: 23679000000, currency: 'NGN', amountBase: null, caseId: case3 });
  for (const [cid, who, label] of [
    [case1, 'tunde@aurora-demo.com', 'billing schedule'],
    [case2, 'bisi@aurora-demo.com', 'NGX filing'],
    [case3, 'tunde@aurora-demo.com', 'settlement chase'],
  ]) logEv(cid, 'expected_entered', null, label, 'Expected value entered by analyst', userIds[who]);

  // Collaboration: comments (@mentions among members) + an open handoff
  db.prepare(`
    INSERT INTO case_comments (case_id, tab, body, mentions, user_id, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(case1, 'overview',
    'Billing schedule requested from finance. @Ngozi this is the approval waiting for you — the gap is work we have done but not yet billed.',
    JSON.stringify([userIds['ngozi@aurora-demo.com']]), userIds['tunde@aurora-demo.com'], nowIso());
  db.prepare(`
    INSERT INTO case_comments (case_id, tab, body, mentions, user_id, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(case2, 'findings',
    'Sources disagree on whether these figures are audited. I have asked for the NGX filing copy — nothing here is confirmed until we see it.',
    '[]', userIds['bisi@aurora-demo.com'], nowIso());
  db.prepare(`
    INSERT INTO case_comments (case_id, tab, body, mentions, user_id, created_at)
    VALUES (?,?,?,?,?,?)
  `).run(case3, 'overview',
    'Follow-up done with the buyer’s team. Proof of payment requested for the signed reconciliation amounts.',
    '[]', userIds['femi@aurora-demo.com'], nowIso());
  db.prepare(`
    INSERT INTO case_handoffs (case_id, kind, note, from_user, to_user, to_role, status, created_at)
    VALUES (?,?,?,?,?,?,'open',?)
  `).run(case3, 'assign_department',
    'Gather proof of payment for the signed reconciliation amounts and update the case by Friday.',
    userIds['tunde@aurora-demo.com'], userIds['femi@aurora-demo.com'], 'department', nowIso());
  db.prepare(`
    INSERT INTO case_handoffs (case_id, kind, note, from_user, to_user, to_role, status, created_at)
    VALUES (?,?,?,?,?,?,'open',?)
  `).run(case1, 'send_for_approval',
    'Please review the proposed action on unbilled work — expected value only, no cash claimed.',
    userIds['tunde@aurora-demo.com'], userIds['ngozi@aurora-demo.com'], 'executive', nowIso());

  const caseCount = db.prepare('SELECT COUNT(*) AS n FROM cases WHERE company_id = ?').get(auroraId).n;
  const memberCount = db.prepare('SELECT COUNT(*) AS n FROM case_members').get().n;
  const actionCount = db.prepare('SELECT COUNT(*) AS n FROM actions WHERE case_id IS NOT NULL').get().n;
  console.log(`  Cases: ${caseCount} sample cases, ${memberCount} team memberships, ${actionCount} case actions`);
  console.log(`  Case findings linked: CWG=${c1Linked}, SCOA=${c2Linked}, Transcorp Power=${c3Linked}`);

  console.log('Seed complete.');
  console.log('  Company A: Aurora Industrial Group (demo tenants)');
  console.log('  Company B: Zenith Trading Ltd (isolation check)');
  console.log(`  Password for all demo accounts: ${SEED_PASSWORD}`);
  console.log('  Samples written to data/samples/');
  console.log(`  Aurora import: invoices=${r1.imported}, payments=${r2.imported}, contracts=${r3.imported}`);
  console.log(`  Detection: Aurora ${det1.new} new findings (identified ${det1.identified}), Zenith ${det2.new}`);
  const aCount = db.prepare("SELECT COUNT(*) AS n FROM actions WHERE company_id = ?").get(auroraId).n;
  const lCount = db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE company_id = ?").get(auroraId).n;
  console.log(`  Workflow: ${aCount} actions (all states), ${lCount} Decision Ledger entries`);
}

main();
