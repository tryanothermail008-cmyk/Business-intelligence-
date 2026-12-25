'use strict';
/**
 * Step 7 - "sessions and devices" for the security check-up.
 *
 * Honest limits, stated in the UI as well as here:
 *  - We store the browser's SELF-REPORTED User-Agent string and the IP address
 *    the request came from. Neither is proof of identity; both can be spoofed.
 *  - The label ("Chrome on Windows") is a best guess from that string. An
 *    unrecognised string is reported as unrecognised, never guessed.
 */

const BROWSERS = [
  [/Edg\//i, 'Edge'],
  [/OPR\/|Opera/i, 'Opera'],
  [/Chrome\//i, 'Chrome'],
  [/Firefox\//i, 'Firefox'],
  [/Safari\//i, 'Safari'],
  [/curl\//i, 'curl (command line)'],
  [/PostmanRuntime/i, 'Postman'],
  [/node-fetch|undici|node\//i, 'Node.js script'],
  [/python-requests|python\//i, 'Python script'],
];

const SYSTEMS = [
  [/iPhone/i, 'iPhone'],
  [/iPad/i, 'iPad'],
  [/Android/i, 'Android'],
  [/Windows/i, 'Windows'],
  [/Mac OS X|Macintosh/i, 'Mac'],
  [/CrOS/i, 'Chromebook'],
  [/Linux/i, 'Linux'],
];

/** "Chrome on Windows", "Safari on iPhone", or an honest "unrecognised". */
function deviceLabel(userAgent) {
  const ua = String(userAgent || '').trim();
  if (!ua) return 'Unknown device (no browser name sent)';
  const browser = BROWSERS.find(([re]) => re.test(ua));
  const system = SYSTEMS.find(([re]) => re.test(ua));
  if (browser && system) return `${browser[1]} on ${system[1]}`;
  if (browser) return browser[1];
  if (system) return `Unrecognised browser on ${system[1]}`;
  return 'Unrecognised device';
}

/** Loopback / private addresses are labelled plainly instead of shown as noise. */
function ipLabel(ip) {
  const raw = String(ip || '').replace(/^::ffff:/, '').trim();
  if (!raw) return 'address not recorded';
  if (raw === '::1' || raw === '127.0.0.1' || raw === 'localhost') return 'this machine (local)';
  if (/^10\./.test(raw) || /^192\.168\./.test(raw) || /^172\.(1[6-9]|2\d|3[01])\./.test(raw)) {
    return `${raw} (private network)`;
  }
  return raw;
}

/** Seconds between two ISO timestamps (never negative). */
function secondsBetween(fromIso, toIso) {
  const a = new Date(fromIso).getTime();
  const b = new Date(toIso).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 1000));
}

module.exports = { deviceLabel, ipLabel, secondsBetween };
