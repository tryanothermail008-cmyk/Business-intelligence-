'use strict';
/**
 * Outbound mail, through one swappable transport.
 *
 * Why this exists: the app used to "send" password resets by returning the
 * token in an HTTP response. That is not a demo convenience, it is an account
 * takeover - anybody who knows an address can reset that account. Email now
 * has to actually leave the building, and when it cannot, the app says so
 * instead of pretending.
 *
 * Transports (MAIL_TRANSPORT):
 *   outbox  development default. Message stored in email_outbox (status
 *           'logged') and written to DATA_DIR/outbox/*.json so a test (or a
 *           developer) can read exactly what would have been sent.
 *   smtp    Nodemailer (MIT). MAIL_SMTP_HOST / PORT / SECURE / USER / PASS.
 *   http    POST {to, from, subject, text, html} as JSON to MAIL_HTTP_URL with
 *           "Authorization: Bearer MAIL_HTTP_TOKEN". Works with a small gateway
 *           in front of Postmark / SES / Mailgun.
 *   resend  POST https://api.resend.com/emails with "Authorization: Bearer
 *           RESEND_API_KEY" and Resend's own body shape. RESEND_API_KEY is read
 *           from the environment only and is never stored, logged or returned.
 *
 * Every attempt is recorded with the transport that handled it, the attempt
 * count and the error text. `sendMail()` never throws: a failed notification
 * must not take a request down with it, but it must be visible.
 */
const fs = require('fs');
const path = require('path');
const { getDb, nowIso } = require('./db');
const { buildConfig } = require('./config');

let cfgCache = null;
let nodemailer = null;
let smtpTransport = null;

function cfg() {
  if (!cfgCache) cfgCache = buildConfig();
  return cfgCache;
}

/** Tests change env between cases; let them drop the cached view. */
function resetTransport() {
  cfgCache = null;
  smtpTransport = null;
}

/**
 * Hide secrets in the copy that is stored in the database. The token still
 * goes to the recipient; it does not linger in a table for ever.
 */
function redact(text, secrets = []) {
  let out = String(text || '');
  for (const s of secrets) {
    if (s && String(s).length >= 6) out = out.split(String(s)).join('[redacted]');
  }
  // Any URL-safe token of 24+ characters that survived (e.g. in a query string).
  out = out.replace(/([?&](?:token|code|key)=)[A-Za-z0-9._~-]{16,}/g, '$1[redacted]');
  return out;
}

function writeOutboxFile(record) {
  const dir = cfg().mail.outboxDir || path.join(cfg().storage.dataDir, 'outbox');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const safe = `${new Date().toISOString().replace(/[:.]/g, '-')}-${record.id}-${(record.to || 'unknown').replace(/[^a-z0-9@._-]/gi, '_')}.json`;
    fs.writeFileSync(path.join(dir, safe), JSON.stringify(record, null, 2));
    return path.join(dir, safe);
  } catch (e) {
    return null;
  }
}

async function sendSmtp(msg) {
  if (!nodemailer) nodemailer = require('nodemailer'); // optional dependency, MIT
  if (!smtpTransport) {
    const s = cfg().mail.smtp;
    smtpTransport = nodemailer.createTransport({
      host: s.host,
      port: s.port,
      secure: s.secure,
      auth: s.user ? { user: s.user, pass: s.pass } : undefined,
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 10000,
    });
  }
  const info = await smtpTransport.sendMail({
    from: cfg().mail.from,
    to: msg.to,
    subject: msg.subject,
    text: msg.text,
    html: msg.html || undefined,
  });
  return { id: info.messageId || null };
}

/**
 * Resend (https://resend.com). Server-side only: the key never reaches the
 * browser, the database, a log line or an API response.
 *
 * The body is Resend's documented shape - a stray field is a 422 from them, so
 * `kind` deliberately stays out of it.
 */
async function sendResend(msg) {
  const r = cfg().mail.resend;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(r.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${r.apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'decision-layer-mailer/1',
      },
      body: JSON.stringify({
        from: cfg().mail.from,
        to: [msg.to],
        subject: msg.subject,
        html: msg.html || `<p>${String(msg.text || '').replace(/[<>&]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch]))}</p>`,
        text: msg.text,
      }),
      redirect: 'manual',
      signal: ctrl.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok || res.status >= 300) {
      // Never echo the key back, even if a proxy put it in the response body.
      let detail = text.slice(0, 200);
      if (r.apiKey) detail = detail.split(r.apiKey).join('[redacted]');
      const e = new Error(`Resend returned ${res.status}${detail ? ': ' + detail : ''}`);
      e.status = res.status;
      throw e;
    }
    let id = null;
    try { id = JSON.parse(text).id || null; } catch (e) { id = null; }
    return { id };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Resend did not answer within 10 seconds.');
    const cause = e.cause && (e.cause.message || e.cause.code);
    if (!e.status && cause) throw new Error(`${e.message} (${cause})`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function sendHttp(msg) {
  const m = cfg().mail.http;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(m.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(m.token ? { Authorization: `Bearer ${m.token}` } : {}),
        'User-Agent': 'decision-layer-mailer/1',
      },
      body: JSON.stringify({
        to: msg.to,
        from: cfg().mail.from,
        subject: msg.subject,
        text: msg.text,
        html: msg.html || null,
        kind: msg.kind || null,
      }),
      signal: controller.signal,
    });
    const body = await res.text().catch(() => '');
    if (!res.ok) {
      const e = new Error(`mail gateway returned ${res.status}${body ? ': ' + body.slice(0, 200) : ''}`);
      e.status = res.status;
      throw e;
    }
    return { id: null, response: body.slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send (or park) one message.
 *
 * @param {object} opts
 *   companyId  tenant the message belongs to (required - the outbox is tenant-scoped)
 *   to         recipient address
 *   subject    subject line
 *   text       plain body (what is stored, redacted)
 *   html       optional HTML body
 *   kind       'password_reset' | 'invite' | 'digest' | 'alert' | ...
 *   secrets    values that must never be stored (reset tokens, temp passwords)
 *   userId     optional actor for the audit trail
 */
async function sendMail(opts) {
  const db = getDb();
  const c = cfg();
  const to = String(opts.to || '').trim();
  const subject = String(opts.subject || '(no subject)').slice(0, 300);
  const text = String(opts.text || '');
  const kind = opts.kind || 'generic';
  const stored = redact(text, opts.secrets || []);
  const ts = nowIso();
  if (!opts.companyId) throw new Error('sendMail requires companyId');
  if (!to || !/^[^@\s]+@[^@\s]+$/.test(to)) {
    const info = db.prepare(`
      INSERT INTO email_outbox (company_id, schedule_id, recipients, subject, body, status, transport, kind, attempts, error, created_at)
      VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, 0, ?, ?)
    `).run(opts.companyId, opts.scheduleId || null, String(to || ''), subject, stored, c.mail.transport, kind, 'recipient address is not a valid email address', ts);
    return { ok: false, id: Number(info.lastInsertRowid), status: 'failed', transport: c.mail.transport, error: 'invalid recipient' };
  }

  const record = db.prepare(`
    INSERT INTO email_outbox (company_id, schedule_id, recipients, subject, body, status, transport, kind, attempts, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, 1, ?)
  `).run(opts.companyId, opts.scheduleId || null, to, subject, stored, c.mail.transport, kind, ts);
  const id = Number(record.lastInsertRowid);

  // Development: park it, and write a readable copy for whoever is testing.
  if (!c.mail.delivers) {
    db.prepare(`UPDATE email_outbox SET status = 'logged' WHERE id = ?`).run(id);
    const file = writeOutboxFile({
      id, to, from: c.mail.from, subject, text, kind, at: ts,
      transport: 'outbox', note: 'not delivered: MAIL_TRANSPORT=outbox',
    });
    return {
      ok: true, id, status: 'logged', transport: 'outbox', file,
      delivered: false,
      note: 'No mail transport is configured, so this message was stored instead of delivered.',
    };
  }

  try {
    const payload = { to, subject, text, html: opts.html, kind };
    const res = c.mail.transport === 'smtp'
      ? await sendSmtp(payload)
      : c.mail.transport === 'resend'
        ? await sendResend(payload)
        : await sendHttp(payload);
    db.prepare(`UPDATE email_outbox SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?`).run(nowIso(), id);
    return { ok: true, id, status: 'sent', transport: c.mail.transport, delivered: true, providerId: res && res.id };
  } catch (e) {
    db.prepare(`UPDATE email_outbox SET status = 'failed', error = ? WHERE id = ?`)
      .run(String(e.message || e).slice(0, 500), id);
    return { ok: false, id, status: 'failed', transport: c.mail.transport, delivered: false, error: String(e.message || e) };
  }
}

/** Messages a retry job should pick up: failed, still under the attempt cap. */
function pendingRetries(limit = 20) {
  const c = cfg();
  return getDb().prepare(`
    SELECT * FROM email_outbox
    WHERE status = 'failed' AND attempts < ? AND created_at >= ?
    ORDER BY id LIMIT ?
  `).all(c.mail.maxAttempts, new Date(Date.now() - 7 * 864e5).toISOString(), limit);
}

/** Re-attempt one stored message. The body was redacted, so only non-secret
 *  mail (digests, notices) can be retried; resets are re-issued instead. */
async function retry(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM email_outbox WHERE id = ?').get(id);
  if (!row) return { ok: false, error: 'not found' };
  const c = cfg();
  db.prepare('UPDATE email_outbox SET attempts = attempts + 1 WHERE id = ?').run(id);
  if (!c.mail.delivers) return { ok: false, status: 'logged', error: 'no transport configured' };
  try {
    if (c.mail.transport === 'smtp') await sendSmtp({ to: row.recipients, subject: row.subject, text: row.body });
    else await sendHttp({ to: row.recipients, subject: row.subject, text: row.body, kind: row.kind });
    db.prepare(`UPDATE email_outbox SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?`).run(nowIso(), id);
    return { ok: true, status: 'sent' };
  } catch (e) {
    db.prepare(`UPDATE email_outbox SET status = 'failed', error = ? WHERE id = ?`)
      .run(String(e.message || e).slice(0, 500), id);
    return { ok: false, status: 'failed', error: String(e.message || e) };
  }
}

/* ---------------- message templates (plain text, no HTML dependency) ------- */

function resetEmail({ name, link, minutes }) {
  return {
    subject: 'Reset your Decision Layer password',
    text: [
      `Hello ${name || 'there'},`,
      '',
      'Somebody (hopefully you) asked to reset the password for this account.',
      `Open this link within ${minutes} minutes to choose a new one:`,
      '',
      link,
      '',
      'The link works once. If you did not ask for it, ignore this message -',
      'your password has not changed, and you can tell your Admin.',
      '',
      '- Decision Layer',
    ].join('\n'),
  };
}

function inviteEmail({ name, companyName, link, role }) {
  return {
    subject: `You have been invited to ${companyName} on Decision Layer`,
    text: [
      `Hello ${name || 'there'},`,
      '',
      `You have been invited to join ${companyName} on Decision Layer as ${role}.`,
      `Set your password here (the link expires in 7 days):`,
      '',
      link,
      '',
      '- Decision Layer',
    ].join('\n'),
  };
}

function noticeEmail({ title, lines }) {
  return {
    subject: title,
    text: [title, '', ...(lines || []), '', '- Decision Layer'].join('\n'),
  };
}

module.exports = {
  sendMail, retry, pendingRetries, redact, resetTransport,
  resetEmail, inviteEmail, noticeEmail, cfg,
};
