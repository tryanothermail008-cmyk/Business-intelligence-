'use strict';
/**
 * Cryptographic helpers.
 * - Passwords: bcrypt
 * - Sensitive fields at rest: AES-256-GCM (key from env, never sent to browser)
 * - Session/reset tokens: random, stored only as SHA-256 hashes
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { DATA_DIR, ensureDirs } = require('./paths');

function loadKey() {
  let keyB64 = process.env.APP_ENCRYPTION_KEY || '';
  const placeholder = !keyB64 || keyB64.startsWith('CHANGE_ME');
  if (placeholder) {
    // Dev convenience: persist an auto-generated key so restarts can decrypt data.
    const keyFile = path.join(DATA_DIR, '.app_key');
    if (fs.existsSync(keyFile)) {
      keyB64 = fs.readFileSync(keyFile, 'utf8').trim();
    } else {
      keyB64 = crypto.randomBytes(32).toString('base64');
      ensureDirs();
      fs.writeFileSync(keyFile, keyB64, { mode: 0o600 });
      console.warn('[crypto] APP_ENCRYPTION_KEY not set - generated a key at data/.app_key. Set APP_ENCRYPTION_KEY in .env for production.');
    }
  }
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) throw new Error('APP_ENCRYPTION_KEY must decode to 32 bytes');
  return key;
}
const KEY = loadKey();

/** Encrypt a string for storage (AES-256-GCM). Returns compact tagged string. */
function encryptField(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'enc:v1:' + Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptField(stored) {
  if (!stored) return null;
  if (!String(stored).startsWith('enc:v1:')) return String(stored);
  try {
    const buf = Buffer.from(String(stored).slice('enc:v1:'.length), 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch (e) {
    return null;
  }
}

function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('hex'); }

/* ---- session-token signatures ------------------------------------------
 * The session cookie is signed with a key derived from APP_ENCRYPTION_KEY
 * (documented, never sent to a browser). That makes the cookie verifiable on
 * its own, which is what lets a cold serverless instance honour a session
 * whose database row it has never seen.
 */
const SESSION_MAC_KEY = crypto.createHmac('sha256', KEY)
  .update('decision-layer/session-token/v2').digest();

function signSessionPayload(payload) {
  return crypto.createHmac('sha256', SESSION_MAC_KEY)
    .update(String(payload)).digest('base64url');
}
function verifySessionPayload(payload, sig) {
  const want = Buffer.from(signSessionPayload(payload));
  const got = Buffer.from(String(sig || ''));
  if (want.length !== got.length) return false;
  return crypto.timingSafeEqual(want, got);
}
function sha256(str) { return crypto.createHash('sha256').update(String(str)).digest('hex'); }
function hashPassword(plain) { return bcrypt.hashSync(plain, 12); }
function verifyPassword(plain, hash) {
  try { return bcrypt.compareSync(plain, hash); } catch (e) { return false; }
}
function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = {
  encryptField, decryptField, randomToken, sha256,
  hashPassword, verifyPassword, timingSafeEqual,
  signSessionPayload, verifySessionPayload,
};
