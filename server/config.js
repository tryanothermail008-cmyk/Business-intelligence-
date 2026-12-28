'use strict';
/**
 * One place where the environment is read, validated and (in production)
 * refused.
 *
 * The rule this file enforces: a misconfigured deployment must fail **at boot**,
 * loudly, with an actionable message - never run quietly in a state where
 * password resets cannot be delivered, the disk is wiped on restart, or the
 * encryption key is the placeholder from .env.example.
 *
 * validate() is pure: it takes an env object and returns {errors, warnings}.
 * That is what makes the guards testable without booting a broken process.
 */
const os = require('os');
const path = require('path');

const DEFAULT_SEED_PASSWORD = 'ChangeMe!2026';
const TRUE = new Set(['1', 'true', 'yes', 'on']);

function bool(v, dflt = false) {
  if (v === undefined || v === null || v === '') return dflt;
  return TRUE.has(String(v).toLowerCase());
}

function int(v, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : dflt;
}

function isEphemeralPath(p) {
  if (!p) return true;
  const abs = path.resolve(p);
  const tmp = path.resolve(os.tmpdir());
  return abs === tmp || abs.startsWith(tmp + path.sep) || abs.startsWith('/tmp' + path.sep) || abs === '/tmp';
}

function splitList(v) {
  return String(v || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Build the effective configuration. Nothing here throws - that is validate()'s
 * job, so callers (and tests) can inspect a bad config instead of catching it.
 */
function buildConfig(env = process.env, deps = {}) {
  const isProd = String(env.NODE_ENV || '').toLowerCase() === 'production';
  const isVercel = !!env.VERCEL;
  const paths = deps.paths || null; // injected in tests; required lazily otherwise

  let dataDir = env.DATA_DIR;
  let backupDir = env.BACKUP_DIR;
  if (!dataDir || !backupDir) {
    if (paths) {
      dataDir = dataDir || paths.DATA_DIR;
      backupDir = backupDir || paths.BACKUP_DIR;
    } else {
      // eslint-disable-next-line global-require
      const p = require('./paths');
      dataDir = dataDir || p.DATA_DIR;
      backupDir = backupDir || p.BACKUP_DIR;
    }
  }

  const idle = int(env.SESSION_IDLE_TIMEOUT, 1800);
  const absolute = int(env.SESSION_ABSOLUTE_TIMEOUT, 43200);
  const mailTransport = String(env.MAIL_TRANSPORT || 'outbox').toLowerCase();

  return {
    env: String(env.NODE_ENV || 'development'),
    isProd,
    isVercel,
    storage: {
      dataDir,
      backupDir,
      ephemeral: isEphemeralPath(dataDir),
      backupsEphemeral: isEphemeralPath(backupDir),
      allowEphemeral: bool(env.ALLOW_EPHEMERAL_STORAGE, false),
    },
    crypto: {
      appKey: env.APP_ENCRYPTION_KEY || '',
      backupKey: env.BACKUP_KEY || '',
    },
    session: {
      idleSeconds: idle,
      absoluteSeconds: absolute,
      cookieSecure: bool(env.COOKIE_SECURE, false),
      trustProxy: int(env.TRUST_PROXY, 1),
    },
    login: {
      maxAttempts: int(env.MAX_LOGIN_ATTEMPTS, 5),
      lockoutSeconds: int(env.LOGIN_LOCKOUT_SECONDS, 900),
      seedPassword: env.SEED_PASSWORD || DEFAULT_SEED_PASSWORD,
    },
    mail: {
      transport: mailTransport,
      from: env.MAIL_FROM || 'Decision Layer <no-reply@decisionlayer.local>',
      outboxDir: env.MAIL_OUTBOX_DIR || '',
      smtp: {
        host: env.MAIL_SMTP_HOST || '',
        port: int(env.MAIL_SMTP_PORT, 587),
        secure: bool(env.MAIL_SMTP_SECURE, false),
        user: env.MAIL_SMTP_USER || '',
        pass: env.MAIL_SMTP_PASS || '',
      },
      http: {
        url: env.MAIL_HTTP_URL || '',
        token: env.MAIL_HTTP_TOKEN || '',
      },
      // Resend (https://resend.com). The key is read from the environment only:
      // it is never written to a table, a log line or an API response.
      // MAIL_RESEND_URL exists for the test suite; production leaves it unset.
      resend: {
        apiKey: env.RESEND_API_KEY || '',
        url: env.MAIL_RESEND_URL || 'https://api.resend.com/emails',
      },
      maxAttempts: int(env.MAIL_MAX_ATTEMPTS, 5),
      /** True when mail can actually leave the building. */
      delivers: mailTransport === 'smtp' || mailTransport === 'http' || mailTransport === 'resend',
    },
    jobs: {
      cronSecret: env.CRON_SECRET || '',
      enabled: bool(env.JOBS_ENABLED, true),
      backupEnabled: bool(env.BACKUP_JOB_ENABLED, false),
      retentionDays: int(env.RETENTION_DAYS, 365),
      operationalRetentionDays: int(env.OPERATIONAL_RETENTION_DAYS, 90),
    },
    observability: {
      metricsToken: env.METRICS_TOKEN || '',
      errorWebhook: env.ERROR_WEBHOOK_URL || '',
      logLevel: String(env.LOG_LEVEL || 'info').toLowerCase(),
      accessLog: bool(env.ACCESS_LOG, true),
    },
    security: {
      mfaRequiredRoles: splitList(env.MFA_REQUIRED_ROLES),
      stepUpActions: splitList(env.STEP_UP_ACTIONS) || [],
      auditForwardUrl: env.AUDIT_FORWARD_URL || '',
      publicBaseUrl: String(env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    },
    limits: {
      uploadMb: int(env.MAX_UPLOAD_MB, 25),
      rowsPerFile: int(env.MAX_ROWS_PER_FILE, 200000),
    },
  };
}

function keyLooksReal(key) {
  if (!key) return false;
  if (/CHANGE_ME/i.test(key)) return false;
  try {
    return Buffer.from(key, 'base64').length === 32;
  } catch (e) {
    return false;
  }
}

/**
 * Pure validation. `strict` defaults to production; a developer machine gets
 * warnings where production gets hard errors, so nobody is blocked from running
 * the demo but nobody can ship the mistakes either.
 */
function validate(cfg) {
  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });
  const strict = cfg.isProd;

  /* --- encryption ------------------------------------------------------ */
  if (!keyLooksReal(cfg.crypto.appKey)) {
    const msg = 'APP_ENCRYPTION_KEY is missing, is still the placeholder, or is not 32 bytes of base64. ' +
      'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"';
    if (strict) err('APP_KEY', msg); else warn('APP_KEY', msg);
  }

  /* --- storage --------------------------------------------------------- */
  if (cfg.storage.ephemeral && !cfg.storage.allowEphemeral) {
    const msg = `DATA_DIR (${cfg.storage.dataDir}) is on a temporary filesystem, so every restart destroys the database. ` +
      'Point DATA_DIR at a persistent volume, or set ALLOW_EPHEMERAL_STORAGE=true to accept a demo-only deployment.';
    if (strict) err('EPHEMERAL_STORAGE', msg); else warn('EPHEMERAL_STORAGE', msg);
  } else if (cfg.storage.ephemeral && cfg.storage.allowEphemeral) {
    warn('EPHEMERAL_STORAGE_ACCEPTED', 'Running on temporary storage by explicit configuration. Data does not survive a restart.');
  }
  if (cfg.storage.backupsEphemeral) {
    const msg = 'BACKUP_DIR is on a temporary filesystem (or inside DATA_DIR on one): backups die with the data they protect.';
    if (strict) err('EPHEMERAL_BACKUPS', msg); else warn('EPHEMERAL_BACKUPS', msg);
  }

  /* --- cookies & sessions ---------------------------------------------- */
  if (strict && !cfg.session.cookieSecure) {
    err('COOKIE_INSECURE', 'COOKIE_SECURE is not true. Session cookies would travel over plain HTTP. Set COOKIE_SECURE=true behind TLS.');
  }
  if (cfg.session.absoluteSeconds < cfg.session.idleSeconds) {
    err('SESSION_WINDOW', 'SESSION_ABSOLUTE_TIMEOUT is shorter than SESSION_IDLE_TIMEOUT, so the idle window can never be reached.');
  }
  if (cfg.session.idleSeconds > 8 * 3600) {
    warn('SESSION_LONG_IDLE', 'SESSION_IDLE_TIMEOUT is longer than 8 hours; idle sessions stay open a long time on a shared device.');
  }

  /* --- demo material ---------------------------------------------------- */
  if (strict && cfg.login.seedPassword === DEFAULT_SEED_PASSWORD) {
    err('SEED_PASSWORD', `SEED_PASSWORD is still the published default (${DEFAULT_SEED_PASSWORD}). Demo accounts would ship with a known password.`);
  }

  /* --- email ------------------------------------------------------------ */
  if (!cfg.mail.delivers) {
    const msg = 'MAIL_TRANSPORT is "outbox": messages are stored, never delivered. Password resets would not reach anybody. ' +
      'Configure MAIL_TRANSPORT=smtp (MAIL_SMTP_HOST/PORT/USER/PASS) or MAIL_TRANSPORT=http (MAIL_HTTP_URL/TOKEN).';
    if (strict) err('MAIL_NOT_CONFIGURED', msg); else warn('MAIL_NOT_CONFIGURED', msg);
  }
  if (cfg.mail.transport === 'smtp' && !cfg.mail.smtp.host) {
    err('MAIL_SMTP_HOST', 'MAIL_TRANSPORT=smtp but MAIL_SMTP_HOST is empty.');
  }
  if (cfg.mail.transport === 'resend') {
    if (!cfg.mail.resend.apiKey) {
      err('MAIL_RESEND_KEY', 'MAIL_TRANSPORT=resend but RESEND_API_KEY is empty. Set it as a server-side variable (never in the browser, never in git).');
    } else if (!/^re_[A-Za-z0-9_-]{16,}$/.test(cfg.mail.resend.apiKey)) {
      err('MAIL_RESEND_KEY', 'RESEND_API_KEY does not look like a Resend key (expected re_...). Refusing to start rather than fail silently at the first password reset.');
    }
    const u = (() => { try { return new URL(cfg.mail.resend.url); } catch (e) { return null; } })();
    if (!u || !/^https?:$/.test(u.protocol)) err('MAIL_RESEND_URL', 'MAIL_RESEND_URL is not a URL.');
    else if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname)) {
      err('MAIL_RESEND_URL', 'MAIL_RESEND_URL must be https (http is allowed only for a loopback test peer).');
    }
  }
  if (cfg.mail.transport === 'http' && !cfg.mail.http.url) {
    err('MAIL_HTTP_URL', 'MAIL_TRANSPORT=http but MAIL_HTTP_URL is empty.');
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+/.test(cfg.mail.from) && !/@/.test(cfg.mail.from)) {
    warn('MAIL_FROM', 'MAIL_FROM does not look like an address; some providers will reject the message.');
  }

  /* --- scheduled jobs --------------------------------------------------- */
  if (!cfg.jobs.enabled) {
    warn('JOBS_DISABLED', 'JOBS_ENABLED is off: digests, retention, backups and mail retries will not run from this process.');
  } else if (cfg.jobs.cronSecret.length < 32) {
    const msg = 'CRON_SECRET is missing or shorter than 32 characters, so the scheduled-job endpoints are either unusable or guessable. ' +
      'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"';
    if (strict) err('CRON_SECRET', msg); else warn('CRON_SECRET', msg);
  }
  if (cfg.jobs.backupEnabled && cfg.storage.backupsEphemeral) {
    err('BACKUP_JOB_EPHEMERAL', 'BACKUP_JOB_ENABLED=true but BACKUP_DIR is temporary: the nightly backup would be deleted with the data.');
  }

  /* --- observability ---------------------------------------------------- */
  if (!cfg.observability.errorWebhook) {
    warn('NO_ERROR_SINK', 'ERROR_WEBHOOK_URL is empty: unhandled errors are logged to stdout only and nobody is paged.');
  }
  if (!cfg.observability.metricsToken) {
    warn('NO_METRICS_TOKEN', 'METRICS_TOKEN is empty: /api/metrics is limited to signed-in admins only.');
  }
  if (strict && !cfg.security.publicBaseUrl) {
    warn('NO_PUBLIC_URL', 'PUBLIC_BASE_URL is empty: reset links fall back to the request origin, which is wrong behind a proxy.');
  }
  if (strict && !cfg.security.publicBaseUrl.startsWith('https://')) {
    warn('PUBLIC_URL_INSECURE', 'PUBLIC_BASE_URL is not https, so reset links would be sent over plain HTTP.');
  }

  /* --- identity --------------------------------------------------------- */
  const roles = ['admin', 'analyst', 'executive', 'department'];
  for (const r of cfg.security.mfaRequiredRoles) {
    if (!roles.includes(r)) errors.push({ code: 'MFA_ROLE', message: `MFA_REQUIRED_ROLES contains "${r}", which is not a role. Use: ${roles.join(', ')}.` });
  }
  if (!cfg.security.mfaRequiredRoles.length) {
    warn('MFA_SOFT', 'MFA_REQUIRED_ROLES is empty: two-factor is offered but not required for any role.');
  } else if (!cfg.security.mfaRequiredRoles.includes('admin')) {
    warn('MFA_ADMIN', 'MFA_REQUIRED_ROLES does not include admin, the role that can export the whole database.');
  }

  return { errors, warnings, strict };
}

/**
 * Boot-time gate. In production any error stops the process with a checklist
 * instead of a stack trace; elsewhere errors become warnings on the console so
 * `npm start` still works out of the box.
 */
function assertStartup(cfg = buildConfig()) {
  const result = validate(cfg);
  if (cfg.isProd && result.errors.length) {
    const lines = result.errors.map(e => `  x [${e.code}] ${e.message}`).join('\n');
    const error = new Error(
      'Refusing to start: this configuration would run unsafely.\n' + lines +
      '\nFix the items above, or run with NODE_ENV=development for a local demo.'
    );
    error.code = 'CONFIG_INVALID';
    error.details = result.errors;
    throw error;
  }
  return result;
}

/** Config for humans, with every secret replaced by whether it is set. */
function publicView(cfg = buildConfig()) {
  const v = validate(cfg);
  return {
    env: cfg.env,
    production: cfg.isProd,
    ready: v.errors.length === 0,
    storage: {
      dataDir: cfg.storage.dataDir,
      backupDir: cfg.storage.backupDir,
      durable: !cfg.storage.ephemeral || cfg.storage.allowEphemeral,
      ephemeral: cfg.storage.ephemeral,
    },
    session: cfg.session,
    mail: {
      transport: cfg.mail.transport,
      delivers: cfg.mail.delivers,
      from: cfg.mail.from,
      smtpHost: cfg.mail.smtp.host || null,
      httpUrlSet: !!cfg.mail.http.url,
      resendKeySet: !!cfg.mail.resend.apiKey, // "set", never the value
      maxAttempts: cfg.mail.maxAttempts,
    },
    jobs: {
      enabled: cfg.jobs.enabled,
      cronSecretSet: cfg.jobs.cronSecret.length >= 32,
      backupEnabled: cfg.jobs.backupEnabled,
      retentionDays: cfg.jobs.retentionDays,
      operationalRetentionDays: cfg.jobs.operationalRetentionDays,
    },
    observability: {
      metricsTokenSet: !!cfg.observability.metricsToken,
      errorWebhookSet: !!cfg.observability.errorWebhook,
      accessLog: cfg.observability.accessLog,
    },
    security: {
      mfaRequiredRoles: cfg.security.mfaRequiredRoles,
      stepUpActions: cfg.security.stepUpActions,
      auditForwardUrlSet: !!cfg.security.auditForwardUrl,
      publicBaseUrl: cfg.security.publicBaseUrl || null,
      appKeySet: keyLooksReal(cfg.crypto.appKey),
      backupKeySet: !!cfg.crypto.backupKey,
    },
    errors: v.errors,
    warnings: v.warnings,
  };
}

module.exports = {
  buildConfig, validate, assertStartup, publicView, isEphemeralPath,
  keyLooksReal, DEFAULT_SEED_PASSWORD, bool, int, splitList,
};
