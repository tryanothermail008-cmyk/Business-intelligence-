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
const SAMPLES_DIR = path.join(__dirname, '..', 'data', 'samples');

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

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(headers, rows) {
  return '﻿' + [headers.join(','), ...rows.map(r => headers.map(h => csvEscape(r[h])).join(','))].join('\r\n');
}

/* ---------- generate invoices ---------- */
function genInvoices() {
  const rows = [];
  let seq = 1000;
  // 2025-11 .. 2026-12
  const months = [];
  for (let y = 2025; y <= 2026; y++) {
    for (let m = 1; m <= 12; m++) {
      if (y === 2025 && m < 11) continue;
      months.push([y, m]);
    }
  }
  for (const [y, m] of months) {
    const n = int(14, 24);
    for (let i = 0; i < n; i++) {
      seq++;
      const unit = pick(UNITS);
      const usd = rnd() < 0.18;
      const amount = usd ? (int(8, 60) * 1000).toFixed(2) : int(45, 980) * 10000;
      const issue = dateStr(y, m, int(1, 28));
      const termsDays = [15, 30, 45, 60][int(0, 3)];
      rows.push({
        invoice_no: `INV-${seq}`,
        customer: pick(CUSTOMERS),
        amount: typeof amount === 'number' ? amount.toLocaleString('en-US') : amount,
        currency: usd ? 'USD' : 'NGN',
        issue_date: issue,
        due_date: addDays(issue, termsDays),
        unit,
        region: REGIONS[unit],
        payment_terms: `Net ${termsDays}`,
        contact_email: `ap@${pick(CUSTOMERS).toLowerCase().replace(/[^a-z]+/g, '').slice(0, 10)}.com`,
        notes: rnd() < 0.15 ? 'Partial milestone billing' : '',
      });
    }
  }
  // --- deliberate quality issues for the cleaning step (sample data) ---
  // duplicates (same invoice_no again)
  for (const idx of [9, 54, 119, 179]) {
    if (rows[idx]) rows.push({ ...rows[idx], notes: 'DUPLICATE row (sample)' });
  }
  // missing amount
  if (rows[21]) rows[21].amount = '';
  if (rows[98]) rows[98].amount = '';
  // invalid date
  if (rows[39]) rows[39].issue_date = '31-13-2026';
  // missing key
  if (rows[65]) rows[65].invoice_no = '';
  // missing optional email (non-blocking)
  if (rows[30]) rows[30].contact_email = '';
  return rows;
}

/* ---------- generate payments ---------- */
function genPayments(invoices) {
  const rows = [];
  let seq = 5000;
  for (const inv of invoices) {
    if (!inv.invoice_no || !inv.amount || !inv.issue_date) continue;
    if (rnd() < 0.28) continue; // ~28% stay unpaid -> outstanding/overdue
    seq++;
    const paidDate = addDays(inv.issue_date, int(5, 75));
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
    // ~8% get a second partial payment later? keep simple: single payment
  }
  // one duplicate payment row (sample issue)
  if (rows[40]) rows.push({ ...rows[40], payment_no: rows[40].payment_no, notes: undefined });
  // one payment missing amount
  if (rows[70]) rows[70].amount = '';
  return rows;
}

/* ---------- generate contracts ---------- */
function genContracts() {
  const rows = [];
  let seq = 300;
  for (let i = 0; i < 46; i++) {
    seq++;
    const unit = pick(UNITS);
    const usd = rnd() < 0.22;
    const startYear = pick([2025, 2026]);
    const startMonth = int(1, 12);
    const start = dateStr(startYear, startMonth, int(1, 28));
    const monthsLen = pick([6, 12, 12, 24, 36]);
    const end = addDays(start, monthsLen * 30);
    rows.push({
      contract_no: `CTR-${seq}`,
      customer: pick(CUSTOMERS),
      start_date: start,
      end_date: end,
      value: usd ? (int(20, 250) * 1000).toFixed(2) : int(120, 4500) * 10000,
      currency: usd ? 'USD' : 'NGN',
      billing_terms: pick(TERMS),
      unit,
      region: REGIONS[unit],
      auto_renew: rnd() < 0.4 ? 'Yes' : 'No',
    });
  }
  // one duplicate contract number (sample issue)
  if (rows[12]) rows.push({ ...rows[12] });
  return rows;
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

  fs.mkdirSync(SAMPLES_DIR, { recursive: true });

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
  const invRows = genInvoices();
  const payRows = genPayments(invRows);
  const conRows = genContracts();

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

  console.log('Seed complete.');
  console.log('  Company A: Aurora Industrial Group (demo tenants)');
  console.log('  Company B: Zenith Trading Ltd (isolation check)');
  console.log(`  Password for all demo accounts: ${SEED_PASSWORD}`);
  console.log('  Samples written to data/samples/');
  console.log(`  Aurora import: invoices=${r1.imported}, payments=${r2.imported}, contracts=${r3.imported}`);
}

main();
