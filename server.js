'use strict';

require('dotenv').config();
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const compression = require('compression');
const { rateLimit } = require('express-rate-limit');

const { TuyaClient } = require('./src/tuya');
const { TTLockClient } = require('./src/ttlock');
const { LockService } = require('./src/lock');
const { LockGateway } = require('./src/lock-gateway');
const { PinCache } = require('./src/pin-cache');
const { Store } = require('./src/db');
const { buildRouter } = require('./src/routes');
const { createAuth, scryptHash } = require('./src/auth');
const { loadCredentials, toClientShape } = require('./src/settings');
const { createMailer } = require('./src/mail');
const { buildCustomerRouter } = require('./src/customer-routes');
const { SqliteSessionStore } = require('./src/session-store');
const { MidtransClient } = require('./src/midtrans');
const { syncAllAccessLogs, withAccessLogSyncLock } = require('./src/access-log');
const {
  MqttTransport,
  NobleMqttBridge,
  TTLockBleMqttClient,
} = require('./src/ttlock-ble');

const {
  TUYA_DEVICE_ID,
  PORT = 3000,
  DB_PATH,
  UPLOADS_DIR,
  ADMIN_USERNAME = 'admin',
  ADMIN_PASSWORD = 'admin1234',
  SESSION_SECRET,
  NODE_ENV,
} = process.env;

const isProd = NODE_ENV === 'production';
const cookieSecure =
  String(process.env.SESSION_COOKIE_SECURE || '').toLowerCase() === 'true' ||
  isProd;

if (isProd && ADMIN_PASSWORD === 'admin1234') {
  console.error(
    '[fatal] ADMIN_PASSWORD masih default (admin1234). Set password kuat di .env sebelum production.'
  );
  process.exit(1);
}
if (!isProd && ADMIN_PASSWORD === 'admin1234') {
  console.warn(
    '[security] ADMIN_PASSWORD masih default admin1234 — ganti segera (wajib di production).'
  );
}

const dataDir = path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const dbPath = DB_PATH || path.join(dataDir, 'luckey.db');
const uploadsDir = UPLOADS_DIR || path.join(dataDir, 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

const store = new Store(dbPath);
const DEFAULT_OPERATOR_PASSWORD = process.env.OPERATOR_DEFAULT_PASSWORD || 'luckey123';
const operatorSeed = store.ensureOperatorsSeeded({
  defaultPasswordHash: scryptHash(DEFAULT_OPERATOR_PASSWORD),
  defaultPasswordHint: DEFAULT_OPERATOR_PASSWORD,
});
if (operatorSeed.created.length) {
  console.log(
    `[operators] seeded ${operatorSeed.created.length} item(s); default password=${DEFAULT_OPERATOR_PASSWORD}`
  );
}

// Credentials are loaded from SQLite first (set via Pengaturan UI), then
// from environment variables as fallback. The server boots even if both
// are empty — operator can fill them in via the UI and the change takes
// effect immediately without restart.
const tuyaCreds = loadCredentials(store, process.env, 'tuya').values;
const ttlockCreds = loadCredentials(store, process.env, 'ttlock').values;
const midtransCreds = loadCredentials(store, process.env, 'midtrans').values;
const smtpCreds = loadCredentials(store, process.env, 'smtp').values;
const mailer = createMailer(toClientShape(smtpCreds));

const tuya = new TuyaClient(toClientShape(tuyaCreds));
// TTLockClient juga butuh ref ke store supaya bisa persist access_token
// (90-day TTL) — tanpa ini setiap restart server harus re-auth.
const ttlock = new TTLockClient({ ...toClientShape(ttlockCreds), store });
const midtrans = new MidtransClient(toClientShape(midtransCreds));

// TTLock BLE path: connect ke MQTT broker (HiveMQ etc), bridge ke
// ttlock-sdk-js via in-process WebSocket. Operasi sebenarnya
// dieksekusi oleh ESP32-S3 firmware yang subscribe ke topic yang
// sama (lihat docs/ESP32_FIRMWARE.md).
const mqttCreds = loadCredentials(store, process.env, 'mqtt').values;
const mqttTransport = new MqttTransport({ logger: console });
mqttTransport.applyCredentials(toClientShape(mqttCreds));
try {
  const rawHidden = store.getSetting('mqtt.hidden_gateways');
  const hidden = rawHidden ? JSON.parse(rawHidden) : [];
  if (Array.isArray(hidden) && hidden.length) {
    mqttTransport.setHiddenGateways(hidden);
  }
} catch (e) {
  console.warn(`[server] mqtt.hidden_gateways invalid: ${e.message}`);
}
mqttTransport.on('gateway:health', ({ gateway_id, ...body }) => {
  try {
    store.upsertBridgeHealth(gateway_id, body);
  } catch (e) {
    console.warn(`[bridge-log] health ${gateway_id}: ${e.message}`);
  }
});
mqttTransport.on('gateway:status', ({ gateway_id, ...body }) => {
  try {
    store.recordBridgeStatus(gateway_id, body);
  } catch (e) {
    console.warn(`[bridge-log] status ${gateway_id}: ${e.message}`);
  }
});

// Bridge di-start eagerly meskipun MQTT belum terhubung — WS server
// di-bind, tapi command yang masuk akan dikirim ke topic. Saat MQTT
// connect, sub & pub langsung jalan. Saat disconnect, sub paused.
const bleBridge = new NobleMqttBridge({
  transport: mqttTransport,
  gatewayId: process.env.TTLOCK_BLE_GATEWAY_ID || 'auto',
  logger: console,
});
bleBridge.start().catch((e) => {
  console.error(`[server] BLE bridge failed to start: ${e.message}`);
});

const ttlockBle = new TTLockBleMqttClient({
  store,
  transport: mqttTransport,
  bridge: bleBridge,
  logger: console,
});

const pinCache = new PinCache(path.join(__dirname, 'pin-cache.json'));
const lock = new LockService(
  tuya,
  TUYA_DEVICE_ID || null,
  // Used by Tuya's AES password-ticket flow. Falls back to '' when Tuya
  // isn't configured yet; LockService only needs it for createTempPassword.
  tuya.clientSecret,
  pinCache
);

// Multi-platform dispatcher — routes uses this instead of `lock` directly
// so it doesn't need to branch per platform.
const gateway = new LockGateway({
  store,
  tuyaLock: lock,
  ttlock,
  ttlockBle,
});

// Keep `lock.clientSecret` in sync after the operator updates Tuya creds
// via the Pengaturan UI (the routes layer triggers this).
function syncLockSecret() {
  lock.clientSecret = tuya.clientSecret;
}

// If a legacy default device is configured, auto-register it in the new
// store so it shows up in the smartlock list out of the box.
if (TUYA_DEVICE_ID) {
  try {
    store.registerSmartlock({
      deviceId: TUYA_DEVICE_ID,
      platform: 'tuya',
      name: 'Smartlock (default)',
      notes: 'Auto-registered from TUYA_DEVICE_ID env',
    });
  } catch (e) {
    console.warn(`[server] failed to auto-register default lock: ${e.message}`);
  }
}

const app = express();
if (isProd || process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression({ threshold: 1024 }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'"
  );
  next();
});

// Secret harus stabil lintas restart; kalau random tiap boot semua sesi
// langsung invalid dan pengguna ter-logout tiap deploy.
const sessionSecret = SESSION_SECRET || store.getOrCreateSessionSecret();
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_DAYS || 30) * 24 * 60 * 60 * 1000;

app.use(session({
  name: 'luckey.sid',
  secret: sessionSecret,
  store: new SqliteSessionStore({ db: store.db }),
  resave: false,
  saveUninitialized: false,
  // Setiap request memperpanjang cookie → aktif = tetap login.
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    maxAge: SESSION_TTL_MS,
  },
}));
app.use(express.json({ limit: '2mb' }));
const auth = createAuth({
  store,
  username: ADMIN_USERNAME,
  password: ADMIN_PASSWORD,
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Terlalu banyak percobaan login. Coba lagi nanti.' },
});
const customerLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Terlalu banyak percobaan login. Coba lagi nanti.' },
});

app.post('/api/login', loginLimiter, auth.login);
app.post('/api/logout', auth.logout);
app.get('/api/me', auth.me);

// ---- M-STAY frontend (HARUS sebelum requireAuth) ----
// Domain mstay.* → static dari sibling /root/mstay_web
// Admin/reception di domain yang sama → UI Luckey (proxy path),
// supaya staff bisa pakai mstay.luckey.id/admin tanpa bentrok /app.js booking.
const MSTAY_WEB_DIR = process.env.MSTAY_WEB_DIR || path.join(__dirname, '..', 'mstay_web');
const MSTAY_HOSTS = new Set(
  String(process.env.MSTAY_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);
const MSTAY_ADMIN_HOSTS = new Set(
  String(process.env.MSTAY_ADMIN_HOSTS || 'admin.mstay.luckey.id')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);
const MSTAY_RECEPTION_HOSTS = new Set(
  String(process.env.MSTAY_RECEPTION_HOSTS || 'reception.mstay.luckey.id')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);
/** Platform Luckey superadmin — hanya 1 host (default svt.luckey.id). */
const SUPERADMIN_HOSTS = new Set(
  String(process.env.SUPERADMIN_HOSTS || 'svt.luckey.id')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);
const SUPERADMIN_PUBLIC_ORIGIN = String(
  process.env.SUPERADMIN_PUBLIC_URL ||
    (SUPERADMIN_HOSTS.size ? `https://${[...SUPERADMIN_HOSTS][0]}` : 'https://svt.luckey.id')
)
  .trim()
  .replace(/\/$/, '');
const mstayWebReady = fs.existsSync(path.join(MSTAY_WEB_DIR, 'index.html'));
const luckeyPublicDir = path.join(__dirname, 'public');
/** Marketplace FE di svt.luckey.id (/ dan /book). false = pause, API/admin/M-STAY tetap. */
const LUCKEY_PUBLIC_FE =
  String(process.env.LUCKEY_PUBLIC_FE || 'true').toLowerCase() !== 'false';
const MSTAY_PUBLIC_ORIGIN = String(
  process.env.MSTAY_PUBLIC_URL ||
    (MSTAY_HOSTS.size ? `https://${[...MSTAY_HOSTS][0]}` : '') ||
    process.env.PUBLIC_BASE_URL ||
    ''
)
  .trim()
  .replace(/\/$/, '');

function hostnameOf(req) {
  return String(req.hostname || '').toLowerCase();
}

function isMstayHost(req) {
  return MSTAY_HOSTS.has(hostnameOf(req));
}

function isMstayAdminHost(req) {
  return MSTAY_ADMIN_HOSTS.has(hostnameOf(req));
}

function isMstayReceptionHost(req) {
  return MSTAY_RECEPTION_HOSTS.has(hostnameOf(req));
}

function isSuperadminHost(req) {
  return SUPERADMIN_HOSTS.has(hostnameOf(req));
}

function isSuperadminPath(p) {
  return p === '/superadmin' || p.startsWith('/superadmin/');
}

function isLuckeyOpsPath(p) {
  return (
    p === '/admin' ||
    p.startsWith('/admin/') ||
    p === '/reception' ||
    p.startsWith('/reception/') ||
    p === '/login.html' ||
    p.startsWith('/login')
  );
}

function getRequestCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  const m = raw.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : '';
}

function refererIsLuckeyOps(req) {
  const ref = req.get('referer') || '';
  if (!ref) return false;
  try {
    const p = new URL(ref).pathname || '';
    return isLuckeyOpsPath(p) || p.includes('login.html');
  } catch {
    return false;
  }
}

function setLuckeyOpsCookie(res, on) {
  const secure =
    cookieSecure || String(process.env.SESSION_COOKIE_SECURE || '').toLowerCase() === 'true';
  if (on) {
    res.append(
      'Set-Cookie',
      `luckey_ops=1; Path=/; SameSite=Lax; Max-Age=86400${secure ? '; Secure' : ''}`
    );
  } else {
    res.append(
      'Set-Cookie',
      `luckey_ops=; Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
    );
  }
}

function sendMstayIndex(res, baseHref) {
  const indexPath = path.join(MSTAY_WEB_DIR, 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');
  if (/<base\s/i.test(html)) {
    html = html.replace(/<base\s+[^>]*>/i, `<base href="${baseHref}" />`);
  } else {
    html = html.replace(/<head>/i, `<head>\n  <base href="${baseHref}" />`);
  }
  setLuckeyOpsCookie(res, false);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}

const staticOpts = {
  maxAge: isProd ? '1d' : 0,
  etag: true,
  index: false,
  setHeaders(res, filePath) {
    if (/\.(?:js|css|woff2?|png|jpe?g|webp|svg)$/i.test(filePath)) {
      res.setHeader('Cache-Control', isProd ? 'public, max-age=86400' : 'no-cache');
    }
  },
};

const mstayStatic = mstayWebReady
  ? express.static(MSTAY_WEB_DIR, staticOpts)
  : null;
const luckeyPublicStatic = express.static(luckeyPublicDir, staticOpts);

// Superadmin Luckey: hanya 1 jalur host (svt.luckey.id)
app.use((req, res, next) => {
  if (!isSuperadminPath(req.path)) return next();
  if (isSuperadminHost(req)) return next();
  const dest = `${SUPERADMIN_PUBLIC_ORIGIN}${req.originalUrl || '/superadmin'}`;
  return res.redirect(302, dest);
});

// Subdomain ops: admin.mstay.* / reception.mstay.* → UI Luckey (bukan booking FE)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (isMstayAdminHost(req) && (req.path === '/' || req.path === '')) {
    return res.redirect(302, '/admin');
  }
  if (isMstayReceptionHost(req) && (req.path === '/' || req.path === '')) {
    return res.redirect(302, '/reception');
  }
  return next();
});

if (mstayStatic) {
  app.use((req, res, next) => {
    if (!isMstayHost(req)) return next();
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api')) return next();

    // Path admin / reception / login → biarkan handler Luckey (HTML)
    if (isLuckeyOpsPath(req.path)) {
      setLuckeyOpsCookie(res, true);
      return next();
    }

    // Aset Luckey saat sedang di permukaan admin/reception
    // (hindari /app.js & /style.css ketabrak FE booking M-STAY).
    // Jangan pakai opsMode untuk dokumen / (home booking) — cookie luckey_ops
    // sisa dari /admin bikin express.static Luckey → "Cannot GET /".
    const opsMode =
      getRequestCookie(req, 'luckey_ops') === '1' || refererIsLuckeyOps(req);
    const isBookingHome = req.path === '/' || req.path === '';
    if (opsMode && !isBookingHome) {
      return luckeyPublicStatic(req, res, () =>
        mstayStatic(req, res, () => sendMstayIndex(res, '/'))
      );
    }

    if (isBookingHome) {
      setLuckeyOpsCookie(res, false);
    }
    return mstayStatic(req, res, () => sendMstayIndex(res, '/'));
  });

  app.get(['/mstay', '/mstay/'], (_req, res) => sendMstayIndex(res, '/mstay/'));
  app.use('/mstay', mstayStatic);
}

app.use(auth.requireAuth);
app.use(
  buildCustomerRouter({
    store,
    midtrans,
    gateway,
    mailer,
    publicBaseUrl:
      mailer.getPublicBaseUrl() ||
      process.env.PUBLIC_BASE_URL ||
      process.env.APP_URL ||
      '',
    uploadsDir,
    loginRateLimit: customerLoginLimiter,
  })
);
app.use(
  buildRouter({
    store,
    lock,
    tuya,
    ttlock,
    ttlockBle,
    mqttTransport,
    midtrans,
    gateway,
    mailer,
    uploadsDir,
    env: process.env,
    adminPassword: ADMIN_PASSWORD,
    onCredentialsUpdated: syncLockSecret,
  })
);

app.get(['/', '/book', '/book/'], (req, res, next) => {
  if (isMstayHost(req) && mstayStatic) {
    // Fallback kalau middleware M-STAY tidak mengirim (jangan next → Cannot GET /)
    return sendMstayIndex(res, '/');
  }
  if (!LUCKEY_PUBLIC_FE) {
    const dest = MSTAY_PUBLIC_ORIGIN || 'https://mstay.luckey.id';
    return res.redirect(302, `${dest}/`);
  }
  res.sendFile(path.join(__dirname, 'public', 'book', 'index.html'));
});
app.get(['/admin', '/admin/'], (req, res) => {
  if (isMstayHost(req)) setLuckeyOpsCookie(res, true);
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get(['/superadmin/login'], (req, res) => {
  if (!isSuperadminHost(req)) {
    return res.redirect(302, `${SUPERADMIN_PUBLIC_ORIGIN}/superadmin/login`);
  }
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get(['/superadmin', '/superadmin/'], (req, res) => {
  if (!isSuperadminHost(req)) {
    return res.redirect(302, `${SUPERADMIN_PUBLIC_ORIGIN}/superadmin`);
  }
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get(['/reception', '/reception/'], (req, res) => {
  if (isMstayHost(req)) setLuckeyOpsCookie(res, true);
  res.sendFile(path.join(__dirname, 'public', 'reception', 'index.html'));
});
app.use(express.static(luckeyPublicDir, staticOpts));

const server = app.listen(PORT, () => {
  console.log(`Luckey PMS running on http://localhost:${PORT}`);
  console.log(`Database:      ${dbPath}`);
  console.log(`Uploads:       ${uploadsDir}`);
  if (LUCKEY_PUBLIC_FE) {
    console.log(`Customer:      /  (Luckey marketplace · /book alias)`);
  } else {
    console.log(
      `Customer FE:   PAUSED → redirect ${MSTAY_PUBLIC_ORIGIN || 'https://mstay.luckey.id'}/`
    );
  }
  if (mstayWebReady) {
    console.log(`M-STAY FE:     ${MSTAY_WEB_DIR}`);
    console.log(`M-STAY preview:/mstay`);
    if (MSTAY_HOSTS.size) {
      console.log(`M-STAY hosts:  ${[...MSTAY_HOSTS].join(', ')}`);
    }
    if (MSTAY_ADMIN_HOSTS.size) {
      console.log(`M-STAY admin:  ${[...MSTAY_ADMIN_HOSTS].join(', ')} → /admin`);
    }
    if (MSTAY_RECEPTION_HOSTS.size) {
      console.log(
        `M-STAY reception: ${[...MSTAY_RECEPTION_HOSTS].join(', ')} → /reception`
      );
    }
    console.log(`M-STAY ops:    /admin · /reception (proxy UI Luckey di host M-STAY)`);
  }
  console.log(`Workspace:     /admin  (login /login.html)`);
  console.log(
    `Superadmin:    ${SUPERADMIN_PUBLIC_ORIGIN}/superadmin  (host: ${[...SUPERADMIN_HOSTS].join(', ') || '—'})`
  );
  console.log(
    `Operators:     ${store.listOperators().length} workspace(s) · platform admin still via ADMIN_*`
  );
  console.log(
    `Mail:          ${mailer.isConfigured() ? 'SMTP configured' : 'dev/log only — set SMTP_* atau Pengaturan → Email'}`
  );
  console.log(
    `Tuya:          ${tuya.isConfigured() ? `configured (${tuya.baseUrl})` : 'NOT configured — buka menu Pengaturan'}`
  );
  console.log(
    `TTLock:        ${ttlock.isConfigured() ? `configured (${ttlock.baseUrl})` : 'NOT configured — buka menu Pengaturan'}`
  );
  console.log(
    `Midtrans:      ${midtrans.isConfigured() ? `configured (${midtrans.isProduction ? 'production' : 'sandbox'})` : 'NOT configured — set MIDTRANS_SERVER_KEY atau Pengaturan'}`
  );
  const mqttStatus = mqttTransport.isConfigured()
    ? `configured (${mqttTransport.config.url})${mqttTransport.connected ? ' [connected]' : ' [connecting…]'}`
    : 'NOT configured — buka menu Pengaturan → Simplo Bridge';
  console.log(`MQTT broker:   ${mqttStatus}`);
  const bridgeEndpoint = bleBridge.getEndpoint();
  if (bridgeEndpoint) {
    console.log(`BLE bridge:    ${bridgeEndpoint.url}`);
  }
  if (TUYA_DEVICE_ID) {
    console.log(`Default lock:  ${TUYA_DEVICE_ID}`);
  }
});

// Background: tarik log unlock PIN dari lock kamar + gerbang (Simplo/TTLock).
// Tanpa ini Access Log hanya terisi remote unlock admin.
async function runAccessLogSync(reason) {
  try {
    const r = await withAccessLogSyncLock(
      () =>
        syncAllAccessLogs({
          store,
          gateway,
          days: 7,
          manual: false,
        }),
      { skipIfBusy: true }
    );
    if (!r) {
      console.log(`[access-log] sync (${reason}) dilewati — sync lain sedang jalan`);
      return;
    }
    const detail = (r.results || [])
      .map((x) =>
        x.ok
          ? `${x.device_id}:+${x.inserted}/${x.fetched || 0}`
          : `${x.device_id}:err`
      )
      .join(', ');
    console.log(
      `[access-log] sync (${reason}): +${r.inserted} baru · skip ${r.skipped} · err ${r.errors}` +
        (detail ? ` · ${detail}` : '')
    );
  } catch (e) {
    console.warn(`[access-log] sync (${reason}) gagal: ${e.message}`);
  }
}
setTimeout(() => runAccessLogSync('boot'), 180_000).unref();
// Jangan terlalu sering: sync BLE panjang bikin ESP skip MQTT keepalive
// (k30) → broker putus gateway → "bridge offline" di UI.
setInterval(() => runAccessLogSync('interval'), 15 * 60 * 1000).unref();

// Tutup sewa yang end_at-nya sudah lewat (status active → expired, PIN DB dibersihkan).
function runExpirePastDueRentals(reason) {
  try {
    const ids = store.expirePastDueRentals();
    if (ids.length) {
      console.log(
        `[rentals] auto-expire (${reason}): ${ids.length} sewa ditutup → ${ids.join(',')}`
      );
    }
  } catch (e) {
    console.warn(`[rentals] auto-expire (${reason}) gagal: ${e.message}`);
  }
}
runExpirePastDueRentals('boot');
setInterval(() => runExpirePastDueRentals('interval'), 60 * 1000).unref();

async function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down…`);
  try { await bleBridge.stop(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
