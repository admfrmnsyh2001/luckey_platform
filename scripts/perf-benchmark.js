'use strict';

/**
 * Benchmark performa API: response time, concurrent load, timing kueri Store.
 * Dijalankan terhadap harness in-process (bukan production) supaya aman
 * dan hasilnya deterministik.
 */

const {
  startTestApp,
  makeClient,
  seedInventory,
  registerVerifiedGuest,
  proofFormData,
} = require('../test/helpers/app');

function pct(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[i];
}

function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b);
  return {
    n: s.length,
    min: s[0],
    p50: pct(s, 50),
    p95: pct(s, 95),
    p99: pct(s, 99),
    max: s[s.length - 1],
    mean: Math.round(s.reduce((a, b) => a + b, 0) / s.length),
  };
}

async function timeOnce(fn) {
  const t0 = process.hrtime.bigint();
  const out = await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, out };
}

async function bench(label, fn, { warmup = 3, iters = 40 } = {}) {
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples = [];
  let lastStatus = null;
  for (let i = 0; i < iters; i += 1) {
    const { ms, out } = await timeOnce(fn);
    samples.push(ms);
    lastStatus = out && out.status;
  }
  const stats = summarize(samples);
  return { label, status: lastStatus, ...stats };
}

async function concurrent(label, fn, { concurrency, total }) {
  const samples = [];
  let errors = 0;
  let i = 0;
  async function worker() {
    while (i < total) {
      const n = i;
      i += 1;
      try {
        const { ms, out } = await timeOnce(fn);
        samples.push(ms);
        if (out && out.status >= 500) errors += 1;
      } catch {
        errors += 1;
      }
      void n;
    }
  }
  const t0 = process.hrtime.bigint();
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const stats = summarize(samples);
  return {
    label,
    concurrency,
    total,
    errors,
    rps: Math.round((total / wallMs) * 1000),
    wall_ms: Math.round(wallMs),
    ...stats,
  };
}

function instrumentStore(store) {
  const timings = [];
  const proto = Object.getPrototypeOf(store);
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue;
    const orig = store[name];
    if (typeof orig !== 'function') continue;
    store[name] = function (...args) {
      const t0 = process.hrtime.bigint();
      try {
        return orig.apply(this, args);
      } finally {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        timings.push({ method: name, ms });
      }
    };
  }
  return timings;
}

function topSlow(timings, n = 15) {
  const by = new Map();
  for (const t of timings) {
    const cur = by.get(t.method) || { method: t.method, n: 0, total: 0, max: 0 };
    cur.n += 1;
    cur.total += t.ms;
    cur.max = Math.max(cur.max, t.ms);
    by.set(t.method, cur);
  }
  return [...by.values()]
    .map((x) => ({ ...x, mean: x.total / x.n }))
    .sort((a, b) => b.max - a.max)
    .slice(0, n);
}

(async () => {
  const h = await startTestApp();
  const dbTimings = instrumentStore(h.store);
  const { rooms } = seedInventory(h.store, { rooms: 20 });

  // Seed lebih banyak booking supaya kueri availability realistis.
  const guest = makeClient(h.baseUrl);
  await registerVerifiedGuest(h, guest, { email: 'perf@example.com' });
  for (let i = 0; i < 8; i += 1) {
    const month = String((i % 9) + 1).padStart(2, '0');
    const b = await guest.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: `2027-${month}-01`,
      check_out: `2027-${month}-03`,
    });
    if (b.status === 200) {
      await guest.post(
        `/api/customer/bookings/${b.body.data.id}/payment-proof`,
        proofFormData()
      );
    }
  }

  const admin = makeClient(h.baseUrl);
  await admin.post('/api/login', h.adminCredentials);

  const anon = makeClient(h.baseUrl);
  const paid = h.store.db
    .prepare("SELECT qr_token FROM bookings WHERE status='paid' LIMIT 1")
    .get();

  const endpoints = [
    ['GET /api/customer/properties', () => anon.get('/api/customer/properties')],
    [
      'GET /api/customer/availability',
      () =>
        anon.get(
          '/api/customer/availability?property=mstay-tebet&check_in=2026-10-01&check_out=2026-10-03'
        ),
    ],
    ['GET /api/me (admin)', () => admin.get('/api/me')],
    ['GET /api/properties', () => admin.get('/api/properties')],
    ['GET /api/rooms', () => admin.get('/api/rooms')],
    ['GET /api/bookings', () => admin.get('/api/bookings')],
    ['GET /api/rentals', () => admin.get('/api/rentals')],
    ['GET /api/smartlocks', () => admin.get('/api/smartlocks')],
    ['GET /api/dashboard', () => admin.get('/api/dashboard')],
    ['GET /api/access-logs', () => admin.get('/api/access-logs')],
    [
      'GET /api/customer/reception/lookup',
      () =>
        anon.get(
          `/api/customer/reception/lookup?qr_token=${paid?.qr_token || 'x'}`
        ),
    ],
  ];

  console.log('=== RESPONSE TIME (warmup 3, iters 40) ===');
  const results = [];
  for (const [label, fn] of endpoints) {
    const r = await bench(label, fn);
    results.push(r);
    const flag = r.p95 > 200 ? ' SLOW' : r.p95 > 100 ? ' WARN' : ' OK';
    console.log(
      `${flag} ${label.padEnd(42)} p50=${r.p50.toFixed(1)}ms p95=${r.p95.toFixed(1)}ms max=${r.max.toFixed(1)}ms status=${r.status}`
    );
  }

  console.log('\n=== CONCURRENT LOAD · GET /api/customer/availability ===');
  const loadLevels = [1, 10, 25, 50, 100, 200];
  const loadResults = [];
  for (const c of loadLevels) {
    const r = await concurrent(
      'availability',
      () =>
        anon.get(
          '/api/customer/availability?property=mstay-tebet&check_in=2026-10-01&check_out=2026-10-03'
        ),
      { concurrency: c, total: c * 4 }
    );
    loadResults.push(r);
    console.log(
      `c=${String(c).padStart(3)}  rps=${String(r.rps).padStart(5)}  p50=${r.p50.toFixed(1)}ms  p95=${r.p95.toFixed(1)}ms  err=${r.errors}`
    );
  }

  console.log('\n=== CONCURRENT · GET /api/bookings (admin, session) ===');
  for (const c of [1, 25, 50, 100]) {
    const r = await concurrent('bookings', () => admin.get('/api/bookings'), {
      concurrency: c,
      total: c * 3,
    });
    console.log(
      `c=${String(c).padStart(3)}  rps=${String(r.rps).padStart(5)}  p50=${r.p50.toFixed(1)}ms  p95=${r.p95.toFixed(1)}ms  err=${r.errors}`
    );
  }

  console.log('\n=== STORE METHOD TIMINGS (max) ===');
  for (const t of topSlow(dbTimings, 20)) {
    const flag = t.max > 100 ? 'SLOW' : t.max > 20 ? 'WARN' : 'ok  ';
    console.log(
      `${flag} ${t.method.padEnd(36)} n=${String(t.n).padStart(4)}  mean=${t.mean.toFixed(2)}ms  max=${t.max.toFixed(2)}ms`
    );
  }

  // Memory snapshot during a burst
  console.log('\n=== MEMORY BEFORE/AFTER 2000 requests ===');
  if (global.gc) global.gc();
  const before = process.memoryUsage();
  for (let i = 0; i < 2000; i += 1) {
    await anon.get(
      '/api/customer/availability?property=mstay-tebet&check_in=2026-10-01&check_out=2026-10-03'
    );
  }
  if (global.gc) global.gc();
  const after = process.memoryUsage();
  console.log(
    JSON.stringify(
      {
        before_rss_mb: +(before.rss / 1e6).toFixed(1),
        after_rss_mb: +(after.rss / 1e6).toFixed(1),
        before_heap_mb: +(before.heapUsed / 1e6).toFixed(1),
        after_heap_mb: +(after.heapUsed / 1e6).toFixed(1),
        delta_heap_mb: +((after.heapUsed - before.heapUsed) / 1e6).toFixed(1),
        rooms_seeded: rooms.length,
      },
      null,
      2
    )
  );

  // Static asset headers from production if up
  console.log('\n=== PRODUCTION STATIC (port 7010) ===');
  try {
    for (const path of ['/', '/book/app.js', '/book/style.css', '/book/stay-hero.jpg', '/app.js', '/reception/jsQR.min.js']) {
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:7010${path}`);
      const buf = await res.arrayBuffer();
      const ms = Date.now() - t0;
      console.log(
        `${path.padEnd(32)} ${res.status}  ${(buf.byteLength / 1024).toFixed(1)}KB  ${ms}ms  cache=${res.headers.get('cache-control') || '-'}  enc=${res.headers.get('content-encoding') || '-'}`
      );
    }
  } catch (e) {
    console.log('prod unreachable:', e.message);
  }

  await h.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
