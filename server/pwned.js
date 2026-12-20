'use strict';
/**
 * Known-breached / commonly-guessed passwords — embedded, zero network calls.
 *
 * Why embedded instead of the Have-I-Been-Pwned API or an npm package:
 *  - checking a candidate password must never send it anywhere: the app
 *    must not phone home with what the user just typed;
 *  - the obvious npm packages (common-passwords, pwned-passwords) are
 *    unpublished / unavailable on the registry;
 *  - a customer deployment stays fully offline-capable.
 *
 * Scope, stated honestly: this is a CURATED subset of the most common
 * passwords seen in public breach dumps (HIBP top-passwords lists and
 * NCSC/CISA common-password guidance). It catches lazy, dictionary and
 * recycled passwords. It is NOT a full multi-billion-row breach lookup —
 * docs/SECURITY.md says so plainly. Matching is case-insensitive on
 * purpose: re-casing a common password does not make it safe.
 */

const COMMON = [
  // classic dictionary passwords
  'password', 'passwort', 'senha', 'contrasena', 'motdepasse',
  '123456', '1234567', '12345678', '123456789', '1234567890',
  '111111', '000000', '654321', '121212', '131313', '696969',
  'qwerty', 'qwerty123', 'qwertyuiop', 'qwer1234', 'asdfghjkl',
  '1q2w3e4r', '1qaz2wsx', 'qazwsx', 'zxcvbnm', 'asdfgh',
  'iloveyou', 'iloveyou1', 'princess', 'sunshine', 'football',
  'baseball', 'superman', 'batman', 'starwars', 'pokemon',
  'monkey', 'dragon', 'master', 'shadow', 'trustno1',
  'letmein', 'letmein1', 'welcome', 'welcome1', 'welcome123',
  'admin', 'admin123', 'administrator', 'root', 'toor',
  'abc123', 'abcd1234', 'abcdefg', 'abcdefg123', 'aaaaaa',
  'monkey123', 'dragon123', 'master123', 'shadow123',
  'sunshine1', 'princess1', 'football1', 'baseball1',
  'superman1', 'batman1', 'iloveyou2', 'freedom', 'whatever',
  'chocolate', 'cookie', 'flower', 'hottie', 'loveme',
  'zaq12wsx', 'q1w2e3r4', 'asd123', 'qwe123', 'poiuytrewq',
  'passw0rd', 'p@ssw0rd', 'p@ssword', 'pa$$word', 'passw0rd1',
  'password1', 'password12', 'password123', 'password1234',
  'passwort1', 'passive', 'passion', 'pass123',
  // l33t / common substitutions seen in dumps
  'p4ssw0rd', 'p@ssw0rd1', 'passw0rd!', '123456a', '123456q',
  'qwerty1', 'qwertz', 'qwertz123', 'azerty', 'azerty123',
  // seasons / years (as full strings, exact match only)
  'summer2024', 'summer2025', 'winter2024', 'winter2025',
  'spring2024', 'spring2025', 'autumn2024', 'autumn2025',
  'january', 'february', 'december', 'november',
  // names & pop-culture that dominate breach lists
  'michael', 'jennifer', 'jessica', 'charlie', 'thomas',
  'robert', 'george', 'andrew', 'michelle', 'nicole',
  'jordan', 'harley', 'ranger', 'buster', 'tigger',
  'ginger', 'pepper', 'sophie', 'daniel', 'hunter',
  'soccer', 'liverpool', 'arsenal', 'chelsea', 'barcelona',
  'manchester', 'juventus', 'milan', 'realmadrid',
  'nigeria', 'lagos', 'abuja', 'ghana', 'africa',
  // workplace favourites
  'changeme', 'changeit', 'temporary', 'temppassword',
  'company', 'corporate', 'secret', 'secret123', 'topsecret',
  'default', 'default123', 'guest', 'guest123', 'test1234',
  'demo', 'demo1234', 'sample', 'sample123',
  'summer', 'winter', 'spring', 'autumn', 'january1',
  'love', 'lovers', 'hello', 'hello123', 'hello world',
  'access', 'access123', 'login', 'login123',
  'internet', 'computer', 'samsung', 'google', 'facebook',
  // full strings that pass the strength rules yet are still breached
  'Password1!', 'Password123!', 'Qwerty123!', 'Welcome123!',
  'Letmein123!', 'Admin12345!', 'Abc123456!', 'Summer2025!',
  'Winter2025!', 'Football1!', 'Monkey123!', 'Dragon123!',
  'Trustno1!x', 'P@ssw0rd123!', 'Passw0rd123!',
];

// Normalise to lowercase so lookups (which lowercase the candidate) match
// regardless of how the entry was typed in the list above.
const BREACHED = new Set(COMMON.map((s) => s.toLowerCase()));

/** True when the candidate password is a known-common/breached password. */
function isBreachedPassword(pw) {
  if (!pw) return false;
  return BREACHED.has(String(pw).toLowerCase());
}

module.exports = { isBreachedPassword, BREACHED };
