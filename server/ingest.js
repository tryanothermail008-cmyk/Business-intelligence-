'use strict';
/**
 * File upload validation and parsing (CSV / Excel).
 * SECURITY: uploaded file content is treated strictly as DATA.
 *  - No formulas are evaluated; cells are read as display text only.
 *  - Exported cells starting with = + - @ are prefixed to block spreadsheet
 *    formula injection (CSV/Excel injection).
 *  - Binary / oversized / too-many-row files are rejected up front.
 */
const xlsx = require('xlsx');

const MAX_MB = parseInt(process.env.MAX_UPLOAD_MB || '25', 10);
const MAX_ROWS = parseInt(process.env.MAX_ROWS_PER_FILE || '200000', 10);
const ALLOWED_EXT = ['.csv', '.xlsx', '.xls', '.json'];

function extOf(filename) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(filename || ''));
  return m ? '.' + m[1].toLowerCase() : '';
}

function validateUpload({ filename, sizeBytes }) {
  const ext = extOf(filename);
  if (!ALLOWED_EXT.includes(ext)) {
    return { error: `Unsupported file type "${ext || 'unknown'}". Upload .csv, .xlsx, .xls or .json files.` };
  }
  if (sizeBytes > MAX_MB * 1024 * 1024) {
    return { error: `File is larger than ${MAX_MB} MB. Split it and upload in parts.` };
  }
  if (sizeBytes === 0) return { error: 'The file is empty.' };
  return { ok: true, ext };
}

/** Minimal, strict CSV parser (RFC 4180-ish): quotes, embedded commas/newlines. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const n = text.length;
  // strip UTF-8 BOM
  if (text.charCodeAt(0) === 0xfeff) { i = 1; }
  while (i < n) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') { inQuotes = true; i++; continue; }
    if (ch === ',') { row.push(field); field = ''; i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += ch; i++;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}

function looksBinary(buf) {
  const head = buf.subarray(0, 4096);
  for (const b of head) {
    if (b === 0) return true; // NUL byte
    if (b < 9) return true;
  }
  return false;
}

function normalizeHeader(h) {
  return String(h || '').replace(/\s+/g, ' ').trim();
}

/**
 * Parse an uploaded buffer into { headers, rows } where rows are
 * arrays of plain strings. No evaluation of any kind.
 */
function parseUpload(filename, buffer) {
  const v = validateUpload({ filename, sizeBytes: buffer.length });
  if (v.error) return { error: v.error };

  if (v.ext === '.csv') {
    if (looksBinary(buffer)) {
      return { error: 'This looks like a binary file, not a CSV. Re-save as CSV (UTF-8) and try again.' };
    }
    const text = buffer.toString('utf8');
    const grid = parseCsv(text);
    if (grid.length < 2) return { error: 'The CSV needs a header row and at least one data row.' };
    const headers = grid[0].map(normalizeHeader);
    if (headers.some(h => !h)) return { error: 'One of the header cells is empty. Name every column and re-upload.' };
    const rows = grid.slice(1).map(r => {
      const o = {};
      headers.forEach((h, idx) => { o[h] = r[idx] !== undefined ? String(r[idx]) : ''; });
      return o;
    });
    if (rows.length > MAX_ROWS) return { error: `File has ${rows.length.toLocaleString()} rows; the limit is ${MAX_ROWS.toLocaleString()}.` };
    return { headers, rows };
  }

  // JSON: an array of objects (or {data:[...]}/{records:[...]}/{rows:[...]}).
  if (v.ext === '.json') {
    let json;
    try { json = JSON.parse(buffer.toString('utf8')); } catch (e) {
      return { error: 'That file is not valid JSON. Send an array of objects, or an object with a data/records/rows array.' };
    }
    const list = Array.isArray(json)
      ? json
      : ['data', 'records', 'rows', 'items', 'values'].map((k) => json && json[k]).find((x) => Array.isArray(x));
    if (!Array.isArray(list) || !list.length) {
      return { error: 'No array of records found in the JSON. Expected a top-level array, or {data:[…]} / {records:[…]} / {rows:[…]}.'.replace('…', '...') };
    }
    if (list.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
      return { error: 'Every record in the JSON array has to be an object (a set of named fields).' };
    }
    const headers = [];
    for (const rec of list) for (const k of Object.keys(rec)) if (!headers.includes(normalizeHeader(k))) headers.push(normalizeHeader(k));
    if (headers.some((h) => !h)) return { error: 'One of the records has an empty field name. Name every field and try again.' };
    if (list.length > MAX_ROWS) return { error: `File has ${list.length.toLocaleString()} rows; the limit is ${MAX_ROWS.toLocaleString()}.` };
    const rows = list.map((rec) => {
      const o = {};
      for (const h of headers) {
        const v2 = rec[h] !== undefined ? rec[h] : rec[Object.keys(rec).find((k) => normalizeHeader(k) === h)];
        o[h] = v2 === null || v2 === undefined ? '' : (typeof v2 === 'object' ? JSON.stringify(v2) : String(v2));
      }
      return o;
    });
    return { headers, rows };
  }

  // Excel
  let wb;
  let polluted = false;
  try {
    wb = guardPrototype(() => xlsx.read(buffer, {
      type: 'buffer', cellDates: true, cellText: true, cellFormula: false, sheetStubs: false,
    }));
  } catch (e) {
    if (e && /PROTOTYPE_POLLUTION/.test(String(e.message))) polluted = true;
    else return { error: 'Could not read this Excel file. It may be corrupt or password-protected.' };
  }
  if (polluted) {
    return { error: 'This workbook tried to change how JavaScript objects behave in the server. It was refused and nothing was stored. Report it to whoever sent the file.' };
  }
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return { error: 'The workbook has no sheets.' };
  const ws = wb.Sheets[sheetName];
  // raw:false -> formatted display text; formulas are never evaluated here.
  let grid;
  try {
    grid = guardPrototype(() => xlsx.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }));
  } catch (e) {
    if (e && /PROTOTYPE_POLLUTION/.test(String(e.message))) {
      return { error: 'This workbook tried to change how JavaScript objects behave in the server. It was refused and nothing was stored. Report it to whoever sent the file.' };
    }
    return { error: 'Could not read the first sheet of this workbook.' };
  }
  const clean = grid.filter(r => Array.isArray(r) && r.some(c => String(c).trim() !== ''));
  if (clean.length < 2) return { error: 'The first sheet needs a header row and at least one data row.' };
  const headers = clean[0].map(normalizeHeader);
  if (headers.some(h => !h)) return { error: 'One of the header cells is empty. Name every column and re-upload.' };
  const rows = clean.slice(1).map(r => {
    const o = {};
    headers.forEach((h, idx) => { o[h] = r[idx] !== undefined ? String(r[idx]) : ''; });
    return o;
  });
  if (rows.length > MAX_ROWS) return { error: `File has ${rows.length.toLocaleString()} rows; the limit is ${MAX_ROWS.toLocaleString()}.` };
  return { headers, rows, sheet: sheetName, sheetCount: wb.SheetNames.length };
}

/**
 * Defence in depth around the spreadsheet parser.
 *
 * `xlsx` 0.18.5 (the last version SheetJS published to npm) carries a
 * prototype-pollution advisory with **no fix available from the registry** -
 * the patched build is distributed by SheetJS outside npm. We cannot fetch it
 * in this environment, so we contain the failure instead:
 *
 *   objectMode() snapshots Object.prototype, runs the parser, and restores the
 *   prototype if the parse added or changed anything, then reports it.
 *
 * The parser is synchronous, so no other code in this process can run between
 * the pollution and the restore: the blast radius is the parse itself, and the
 * file is rejected instead of being stored.
 */
const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'];

function snapshotPrototype() {
  const proto = Object.prototype;
  return {
    names: Object.getOwnPropertyNames(proto),
    symbols: Object.getOwnPropertySymbols(proto),
    descs: new Map(Object.getOwnPropertyNames(proto).map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)])),
  };
}

/** Restore Object.prototype to exactly the snapshot. Returns true when it had to. */
function restorePrototype(snap) {
  const proto = Object.prototype;
  let dirty = false;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (!snap.names.includes(name)) { delete proto[name]; dirty = true; }
  }
  for (const [name, desc] of snap.descs) {
    const now = Object.getOwnPropertyDescriptor(proto, name);
    if (!now || now.value !== desc.value || now.get !== desc.get || now.set !== desc.set
      || now.writable !== desc.writable || now.enumerable !== desc.enumerable || now.configurable !== desc.configurable) {
      try { Object.defineProperty(proto, name, desc); dirty = true; } catch (e) { dirty = true; }
    }
  }
  for (const sym of Object.getOwnPropertySymbols(proto)) {
    if (!snap.symbols.includes(sym)) { delete proto[sym]; dirty = true; }
  }
  return dirty;
}

/** Run `fn` with Object.prototype protected. Throws ...PROTOTYPE_POLLUTION on a dirty parse. */
function guardPrototype(fn) {
  const snap = snapshotPrototype();
  let result;
  try {
    result = fn();
  } catch (e) {
    restorePrototype(snap);
    throw e;
  }
  if (restorePrototype(snap)) {
    const err = new Error('PROTOTYPE_POLLUTION: the workbook modified Object.prototype.');
    err.code = 'PROTOTYPE_POLLUTION';
    throw err;
  }
  return result;
}

/** Neutralise spreadsheet formula injection when writing exported cells. */
function safeCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) return "'" + s;
  return s;
}

module.exports = { parseUpload, validateUpload, safeCell, extOf, guardPrototype, MAX_MB, MAX_ROWS, PROTOTYPE_KEYS };
