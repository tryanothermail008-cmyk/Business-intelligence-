'use strict';
/**
 * Load test (Phase 8.1 of TODO.md).
 *
 * 20 signed-in "people" hammer a mix of endpoints for a few seconds and the
 * script reports what actually happened: throughput, p50/p95/p99, error rate.
 * It exists so that "it handles a team" becomes a number instead of a feeling -
 * and so the single-process SQLite ceiling is visible before a customer finds
 * it.
 *
 * What this does NOT prove: behaviour on a multi-instance deployment, or
 * anything above a few dozen concurrent users. See docs/TESTING.md.
 *
 * Run: npm run load-test            (defaults: 20 concurrent, 8 seconds)
 *      LOAD_CONCURRENCY=50 LOAD_SECONDS=15 npm run load-test
 */
const BASE = `http://localhost:${process.env.PORT || 4100}`;
const CONCURRENCY = parseInt(process.env.LOAD_CONCURRENCY || '20', 10);
const SECONDS = parseInt(process.env.LOAD_SECONDS || '8', 10);
const PASSWORD = process.env.LOAD_PASSWORD || 'ChangeMe!2026';
const EMAILS = [
  'admin@aurora-demo.com', 'tunde@aurora-demo.com', 'ngozi@aurora-demo.com',
  'emeka@aurora-demo.com', 'dayo@aurora-demo.com', 'bisi@aurora-demo.com', 'yusuf@aurora-demo.com',
];

const ENDPOINTS = [
  ['GET', '/api/health', 0],
  ['GET', '/api/cases', 5],
  ['GET', '/api/dashboards/executive', 3],
  ['GET', '/api/findings', 4],
  ['GET', '/api/alerts', 2],
  ['GET', '/api/cases?tab=mine', 3],
];

function makeClient() {
  let cookie = '';
  async function call(method, url) {
    const t0 = process.hrtime.bigint();
    let status = 0;
    let ok = false;
    try {
      const res = await fetch(BASE + url, { method, headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' });
      status = res.status;
      ok = res.ok;
      const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of set) { const kv = c.split(';')[0]; if (kv.startsWith('dl_session=')) cookie = kv; }
      await res.arrayBuffer();
    } catch (e) { status = -1; ok = false; }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { status, ok, ms };
  }
  return { call, login: (email) => fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  }).then(async (r) => {
    const set = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    for (const c of set) { const kv = c.split(';')[0]; if (kv.startsWith('dl_session=')) cookie = kv; }
    await r.arrayBuffer();
    return { status: r.status };
  }) };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  console.log(`Load test: ${CONCURRENCY} concurrent, ${SECONDS}s, against ${BASE}`);

  // Sign-in is deliberately slow (bcrypt cost 12) and rate-limited: log in once
  // per client up front so the measurement is of the product, not of bcrypt.
  const clients = [];
  for (let i = 0; i < CONCURRENCY; i++) {
    const c = makeClient();
    const r = await c.login(EMAILS[i % EMAILS.length]);
    if (r.status !== 200) {
      console.error(`  ! could not sign in client ${i}: ${r.status} (rate limit? wait 15 minutes or reseed)`);
      process.exit(2);
    }
    clients.push(c);
  }
  console.log(`  ${clients.length} sessions signed in`);

  const latencies = [];
  const statuses = new Map();
  let requests = 0;
  const deadline = Date.now() + SECONDS * 1000;

  async function worker(client, index) {
    let n = index;
    while (Date.now() < deadline) {
      const [method, url] = ENDPOINTS[n % ENDPOINTS.length];
      // eslint-disable-next-line no-await-in-loop
      const r = await client.call(method, url);
      latencies.push(r.ms);
      requests++;
      statuses.set(r.status, (statuses.get(r.status) || 0) + 1);
      n += 1;
    }
  }

  const t0 = Date.now();
  await Promise.all(clients.map((c, i) => worker(c, i)));
  const elapsed = (Date.now() - t0) / 1000;

  const sorted = latencies.slice().sort((a, b) => a - b);
  const errors = (statuses.get(-1) || 0) + Array.from(statuses.entries())
    .filter(([s]) => s >= 500).reduce((a, [, v]) => a + v, 0);
  const errorRate = requests ? (errors / requests) * 100 : 100;
  const p50 = percentile(sorted, 50), p95 = percentile(sorted, 95), p99 = percentile(sorted, 99);

  console.log('');
  console.log(`  requests      ${requests} in ${elapsed.toFixed(1)}s  (${(requests / elapsed).toFixed(0)} req/s)`);
  console.log(`  latency       p50 ${p50.toFixed(1)} ms · p95 ${p95.toFixed(1)} ms · p99 ${p99.toFixed(1)} ms · max ${sorted[sorted.length - 1].toFixed(1)} ms`);
  console.log(`  status spread ${Array.from(statuses.entries()).map(([s, v]) => `${s}×${v}`).join('  ')}`);
  console.log(`  error rate    ${errorRate.toFixed(2)}%`);
  console.log('');
  console.log('  Note: one Node process, one SQLite file, on this machine - not a');
  console.log('  multi-instance deployment. Numbers are indicative, not a capacity plan.');

  const pass = p95 < 2000 && errorRate < 2 && requests > CONCURRENCY;
  console.log(`\n${pass ? 'PASS' : 'FAIL'}: p95 < 2000 ms and error rate < 2%`);
  if (!pass) process.exit(1);
}

main().catch((e) => { console.error('LOAD TEST CRASHED:', e); process.exit(2); });
