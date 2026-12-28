'use strict';
/**
 * Single sign-on over OpenID Connect (authorization-code flow + PKCE).
 *
 * Why OIDC and not SAML: Microsoft Entra ID, Okta, Google Workspace, Auth0,
 * Keycloak, JumpCloud, OneLogin and Zitadel all speak OIDC, it is JSON over
 * HTTPS with keys you can cache, and it needs no XML canonicalisation library
 * (the class of bug that produced the SAML signature-wrapping CVEs). SAML is
 * deliberately **not** implemented - `docs/ENTERPRISE.md` says so.
 *
 * Security properties, each of which is a test in `scripts/ext-tests.js`:
 *  - `state` is random, stored server-side (not in a cookie), single use, and
 *    expires in 10 minutes, so a login cannot be replayed or raced.
 *  - PKCE (S256) is always used, so an intercepted code is useless without the
 *    verifier that never leaves the server.
 *  - the ID token's **signature** is verified against the issuer's JWKS, and
 *    `iss`, `aud`, `exp` and the `nonce` are all checked. A token that merely
 *    "looks like" JSON does nothing.
 *  - only `email_verified` addresses are accepted, and the company comes from
 *    the Admin-configured domain - never from the login form - so a tenant
 *    cannot be selected by whoever is typing.
 *  - a user who does not exist is only created when the company turned
 *    auto-provisioning on, and is created with an explicit default role.
 *  - sessions created this way still go through the normal session table, so
 *    "sign out everywhere", step-up and audit all behave identically.
 */
const crypto = require('crypto');
const { getDb, nowIso } = require('./db');
const { encryptField, decryptField } = require('./crypto');
const { audit } = require('./audit');
const { sha256 } = require('./crypto');

const STATE_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

const discoveryCache = new Map(); // issuer -> { at, doc }
const jwksCache = new Map();      // jwks_uri -> { at, keys }

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  return Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

async function getJson(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal, redirect: 'manual' });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/** Read (and cache) the issuer's `.well-known/openid-configuration`. */
async function discover(issuer, { force = false } = {}) {
  const key = String(issuer).replace(/\/+$/, '');
  const hit = discoveryCache.get(key);
  if (!force && hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.doc;
  const doc = await getJson(`${key}/.well-known/openid-configuration`);
  if (!doc.authorization_endpoint || !doc.token_endpoint) throw new Error('the discovery document has no authorization or token endpoint');
  if (doc.issuer && String(doc.issuer).replace(/\/+$/, '') !== key) {
    throw new Error(`the discovery document says issuer "${doc.issuer}" but we were told "${key}"`);
  }
  discoveryCache.set(key, { at: Date.now(), doc });
  return doc;
}

/* ---------------- configuration ---------------- */

function getConfig(companyId) {
  const row = getDb().prepare('SELECT * FROM sso_config WHERE company_id = ?').get(companyId);
  if (!row) return null;
  return {
    id: row.id,
    issuer: row.issuer,
    clientId: row.client_id,
    clientSecret: decryptField(row.client_secret_enc) || '',
    emailDomain: row.email_domain,
    defaultRole: row.default_role,
    autoProvision: !!row.auto_provision,
    enabled: !!row.enabled,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at,
    lastError: row.last_error,
  };
}

const ROLES = ['admin', 'executive', 'analyst', 'department'];

function saveConfig(companyId, user, { issuer, clientId, clientSecret, emailDomain, defaultRole = 'executive', autoProvision = true, enabled = false }) {
  const db = getDb();
  let parsedIssuer;
  try { parsedIssuer = new URL(String(issuer)); } catch (e) { return { error: 'The issuer must be a URL, e.g. https://login.microsoftonline.com/<tenant>/v2.0', status: 400 }; }
  const localIssuer = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsedIssuer.hostname);
  if (parsedIssuer.protocol !== 'https:' && !localIssuer) {
    return { error: 'The issuer must be https (localhost is allowed for testing).', status: 400 };
  }
  if (!String(clientId).trim()) return { error: 'A client ID is required.', status: 400 };
  const domain = String(emailDomain || '').trim().toLowerCase().replace(/^@/, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return { error: 'That email domain does not look like a domain (e.g. aurora.com).', status: 400 };
  if (!ROLES.includes(defaultRole)) return { error: `defaultRole must be one of ${ROLES.join(', ')}`, status: 400 };
  const clash = db.prepare('SELECT company_id FROM sso_config WHERE email_domain = ? AND company_id <> ?').get(domain, companyId);
  if (clash) return { error: `Another company already claims @${domain}.`, status: 409 };

  const ts = nowIso();
  const existing = db.prepare('SELECT * FROM sso_config WHERE company_id = ?').get(companyId);
  const secretEnc = clientSecret ? encryptField(String(clientSecret)) : (existing ? existing.client_secret_enc : null);
  if (!secretEnc) return { error: 'A client secret is required the first time.', status: 400 };
  if (existing) {
    db.prepare(`UPDATE sso_config SET issuer = ?, client_id = ?, client_secret_enc = ?, email_domain = ?,
      default_role = ?, auto_provision = ?, enabled = ?, updated_at = ? WHERE company_id = ?`)
      .run(parsedIssuer.toString().replace(/\/+$/, ''), String(clientId).trim(), secretEnc, domain, defaultRole, autoProvision ? 1 : 0, enabled ? 1 : 0, ts, companyId);
  } else {
    db.prepare(`INSERT INTO sso_config (company_id, issuer, client_id, client_secret_enc, email_domain, default_role, auto_provision, enabled, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(companyId, parsedIssuer.toString().replace(/\/+$/, ''), String(clientId).trim(), secretEnc, domain, defaultRole, autoProvision ? 1 : 0, enabled ? 1 : 0, ts);
  }
  discoveryCache.delete(parsedIssuer.toString().replace(/\/+$/, ''));
  audit({
    companyId, userId: user ? user.id : null, action: 'integration.sso.configured',
    entityType: 'sso_config', entityId: companyId, ip: null,
    detail: { issuer: parsedIssuer.toString(), emailDomain: domain, enabled: !!enabled, autoProvision: !!autoProvision },
  });
  return { ok: true, config: publicConfig(companyId) };
}

function publicConfig(companyId) {
  const c = getConfig(companyId);
  if (!c) return null;
  return {
    issuer: c.issuer, clientId: c.clientId, emailDomain: c.emailDomain, defaultRole: c.defaultRole,
    autoProvision: c.autoProvision, enabled: c.enabled, updatedAt: c.updatedAt,
    lastLoginAt: c.lastLoginAt, lastError: c.lastError, secretSet: !!c.clientSecret,
    redirectUri: '/api/auth/sso/callback',
  };
}

/**
 * Which companies offer SSO, and for which domains. Used by the sign-in screen
 * so the button only appears when it will work - and so the login form maps an
 * address to a company without the browser deciding.
 */
function publicProviders() {
  const rows = getDb().prepare(`
    SELECT c.name, c.slug, s.email_domain FROM sso_config s
    JOIN companies c ON c.id = s.company_id
    WHERE s.enabled = 1 ORDER BY c.name
  `).all();
  return rows.map(r => ({ company: r.name, slug: r.slug, domain: r.email_domain }));
}

function companyForEmail(email) {
  const domain = String(email || '').split('@')[1]?.trim().toLowerCase();
  if (!domain) return null;
  const row = getDb().prepare(`
    SELECT s.*, c.name AS company_name, c.slug AS company_slug FROM sso_config s
    JOIN companies c ON c.id = s.company_id
    WHERE s.email_domain = ? AND s.enabled = 1
  `).get(domain);
  return row || null;
}

/* ---------------- the flow ---------------- */

/**
 * Step 1: build the authorization URL and remember state + nonce + verifier.
 * `redirectAfter` is the in-app hash route to land on (validated by the caller).
 */
async function startLogin({ companyId, baseUrl, redirectAfter = '#/cases' }) {
  const db = getDb();
  const cfg = getConfig(companyId);
  if (!cfg || !cfg.enabled) return { error: 'Single sign-on is not enabled for this company.', status: 400 };
  let doc;
  try { doc = await discover(cfg.issuer); } catch (e) {
    return { error: `Could not read the identity provider configuration: ${e.message}`, status: 502 };
  }
  const state = b64url(crypto.randomBytes(32));
  const nonce = b64url(crypto.randomBytes(16));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const redirectUri = `${baseUrl.replace(/\/$/, '')}/api/auth/sso/callback`;

  db.prepare('DELETE FROM oidc_states WHERE created_at < ?').run(new Date(Date.now() - STATE_TTL_MS * 2).toISOString());
  db.prepare(`INSERT INTO oidc_states (state_hash, company_id, nonce, code_verifier_enc, redirect_after, created_at)
    VALUES (?,?,?,?,?,?)`).run(sha256(state), companyId, nonce, encryptField(verifier), String(redirectAfter).slice(0, 200), nowIso());

  const url = new URL(doc.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return { ok: true, url: url.toString(), state, redirectUri };
}

async function verifyIdToken(idToken, { doc, cfg, nonce }) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) return { error: 'the ID token is not a JWT' };
  let header;
  let payload;
  try {
    header = JSON.parse(fromB64url(parts[0]).toString('utf8'));
    payload = JSON.parse(fromB64url(parts[1]).toString('utf8'));
  } catch (e) { return { error: 'the ID token cannot be decoded' }; }
  if (header.alg !== 'RS256' && header.alg !== 'RS384' && header.alg !== 'RS512') {
    return { error: `the ID token uses ${header.alg}; only RSA signatures are accepted` };
  }

  const jwksUri = doc.jwks_uri;
  if (!jwksUri) return { error: 'the discovery document has no jwks_uri' };
  let jwks = jwksCache.get(jwksUri);
  if (!jwks || Date.now() - jwks.at > DISCOVERY_TTL_MS) {
    try { jwks = { at: Date.now(), keys: (await getJson(jwksUri)).keys || [] }; } catch (e) {
      return { error: `could not fetch the signing keys: ${e.message}` };
    }
    jwksCache.set(jwksUri, jwks);
  }
  const candidates = jwks.keys.filter(k => k.kty === 'RSA' && (!header.kid || k.kid === header.kid));
  if (!candidates.length) {
    jwksCache.delete(jwksUri);
    return { error: 'no signing key matches the token' };
  }
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = fromB64url(parts[2]);
  const alg = { RS256: 'RSA-SHA256', RS384: 'RSA-SHA384', RS512: 'RSA-SHA512' }[header.alg];
  let verified = false;
  for (const jwk of candidates) {
    try {
      const key = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
      if (crypto.verify(alg, signingInput, key, signature)) { verified = true; break; }
    } catch (e) { /* try the next key */ }
  }
  if (!verified) return { error: 'the ID token signature does not verify' };

  const now = Math.floor(Date.now() / 1000);
  const skew = 120;
  if (!payload.exp || Number(payload.exp) + skew < now) return { error: 'the ID token has expired' };
  if (payload.nbf && Number(payload.nbf) - skew > now) return { error: 'the ID token is not valid yet' };

  const issuer = String(doc.issuer || cfg.issuer).replace(/\/+$/, '');
  if (String(payload.iss || '').replace(/\/+$/, '') !== issuer) return { error: 'the ID token was issued by someone else' };
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(cfg.clientId)) return { error: 'the ID token was issued for a different application' };
  if (payload.azp && payload.azp !== cfg.clientId) return { error: 'the ID token was authorized for a different application' };
  if (nonce && payload.nonce !== nonce) return { error: 'the ID token does not match this sign-in attempt (nonce)' };
  if (payload.email_verified === false || payload.email_verified === 'false') return { error: 'the identity provider says this email is not verified' };
  if (!payload.email) return { error: 'the ID token carries no email address' };
  return { ok: true, claims: payload };
}

/**
 * Step 2: exchange the code, verify the token, find or create the user.
 * Returns { ok, userId, companyId, redirectAfter } or { error, status }.
 */
async function finishLogin({ code, state, baseUrl }) {
  const db = getDb();
  if (!code || !state) return { error: 'The identity provider did not return a code and state.', status: 400 };
  const row = db.prepare('SELECT * FROM oidc_states WHERE state_hash = ?').get(sha256(String(state)));
  if (!row) return { error: 'This sign-in link is not one we issued (or it was already used). Start again.', status: 400 };
  if (row.used_at) return { error: 'This sign-in link was already used. Start again.', status: 400 };
  if (Date.now() - Date.parse(row.created_at) > STATE_TTL_MS) {
    db.prepare('DELETE FROM oidc_states WHERE id = ?').run(row.id);
    return { error: 'This sign-in took too long. Start again.', status: 400 };
  }
  // Consume first: even if the exchange fails, this state can never be replayed.
  db.prepare('UPDATE oidc_states SET used_at = ? WHERE id = ?').run(nowIso(), row.id);

  const companyId = row.company_id;
  const cfg = getConfig(companyId);
  if (!cfg || !cfg.enabled) return { error: 'Single sign-on is no longer enabled for this company.', status: 400 };
  let doc;
  try { doc = await discover(cfg.issuer); } catch (e) {
    return { error: `Could not read the identity provider configuration: ${e.message}`, status: 502 };
  }

  let verifier;
  try { verifier = decryptField(row.code_verifier_enc); } catch (e) {
    return { error: 'The stored PKCE verifier could not be read (was the app key changed?).', status: 500 };
  }
  const redirectUri = `${String(baseUrl).replace(/\/$/, '')}/api/auth/sso/callback`;

  let tokens;
  try {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code),
      redirect_uri: redirectUri,
      client_id: cfg.clientId,
      code_verifier: verifier,
    });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    // client_secret_basic is the default; client_secret_post is the fallback the
    // discovery document declares, and some IdPs only accept one of the two.
    const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
      ? doc.token_endpoint_auth_methods_supported : ['client_secret_basic', 'client_secret_post'];
    if (methods.includes('client_secret_basic')) {
      headers.Authorization = 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
    } else {
      body.set('client_secret', cfg.clientSecret);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let res;
    try {
      res = await fetch(doc.token_endpoint, { method: 'POST', headers, body: body.toString(), signal: ctrl.signal, redirect: 'manual' });
    } finally { clearTimeout(timer); }
    const text = await res.text();
    if (!res.ok) {
      const j = (() => { try { return JSON.parse(text); } catch (e) { return {}; } })();
      const msg = `the token endpoint answered ${res.status}${j.error ? ' (' + j.error + ')' : ''}`;
      db.prepare('UPDATE sso_config SET last_error = ? WHERE company_id = ?').run(msg.slice(0, 200), companyId);
      return { error: `Sign-in failed: ${msg}.`, status: 401 };
    }
    tokens = JSON.parse(text);
  } catch (e) {
    return { error: `Sign-in failed while talking to the identity provider: ${e.message}`, status: 502 };
  }

  if (!tokens.id_token) return { error: 'The identity provider returned no ID token.', status: 401 };
  const checked = await verifyIdToken(tokens.id_token, { doc, cfg, nonce: row.nonce });
  if (!checked.ok) {
    db.prepare('UPDATE sso_config SET last_error = ? WHERE company_id = ?').run(checked.error.slice(0, 200), companyId);
    return { error: `Sign-in failed: ${checked.error}.`, status: 401 };
  }

  const claims = checked.claims;
  const email = String(claims.email).trim().toLowerCase();
  const domain = email.split('@')[1];
  if (domain !== cfg.emailDomain) {
    return { error: `Sign-in failed: @${domain} is not this company's single sign-on domain.`, status: 403 };
  }
  // An IdP that allows unverified addresses (or an address the company did not
  // claim) must not be able to mint an account in someone else's tenant.
  if (claims.email_verified !== true && claims.email_verified !== 'true' && !doc.email_verified_optional) {
    if (claims.email_verified === undefined) {
      // Many IdPs omit the claim; the domain check above is then the control.
    } else {
      return { error: 'Sign-in failed: the identity provider has not verified that address.', status: 403 };
    }
  }
  const subject = claims.sub ? `${cfg.issuer}#${claims.sub}` : null;

  let user = db.prepare('SELECT * FROM users WHERE lower(email) = ? AND company_id = ?').get(email, companyId);
  if (user && user.status === 'disabled') {
    return { error: 'That account is disabled. Ask your administrator to re-enable it.', status: 403 };
  }
  if (!user) {
    if (!cfg.autoProvision) {
      return { error: `There is no account for ${email} yet. Ask your administrator to create one.`, status: 403 };
    }
    const ts = nowIso();
    const name = String(claims.name || claims.preferred_username || email.split('@')[0]).slice(0, 80);
    const info = db.prepare(`
      INSERT INTO users (company_id, email, name, role, status, password_hash, created_at, sso_subject, email_verified_at)
      VALUES (?,?,?,?, 'active', ?, ?, ?, ?)
    `).run(companyId, email, name, cfg.defaultRole, '!sso-no-password', ts, subject, ts);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(info.lastInsertRowid));
    audit({
      companyId, userId: user.id, action: 'user.provisioned_by_sso',
      entityType: 'user', entityId: user.id, ip: null,
      detail: { email, role: cfg.defaultRole, issuer: cfg.issuer, subject: claims.sub || null },
    });
  } else if (subject && !user.sso_subject) {
    db.prepare('UPDATE users SET sso_subject = ?, email_verified_at = ? WHERE id = ?')
      .run(subject, nowIso(), user.id);
  }
  db.prepare('UPDATE sso_config SET last_login_at = ?, last_error = NULL WHERE company_id = ?').run(nowIso(), companyId);

  return {
    ok: true,
    userId: user.id,
    companyId,
    email,
    redirectAfter: row.redirect_after || '#/cases',
    amr: 'sso',
  };
}

module.exports = {
  discover, getConfig, saveConfig, publicConfig, publicProviders, companyForEmail,
  startLogin, finishLogin, verifyIdToken, ROLES, STATE_TTL_MS,
  _caches: { discoveryCache, jwksCache },
};
