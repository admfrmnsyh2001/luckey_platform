'use strict';

/**
 * Harness integration test.
 *
 * Merakit aplikasi Express yang sama dengan server.js — middleware sesi,
 * lapisan auth, router customer, dan router admin semuanya nyata — lalu
 * menjalankannya di port ephemeral. Yang diganti hanya batas sistem yang
 * benar-benar keluar dari proses: smartlock, SMTP, dan Midtrans.
 *
 * Lihat docs/testing-report/INTEGRATION_TESTS.md untuk daftar real vs mock
 * beserta alasannya.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const session = require('express-session');

const { Store } = require('../../src/db');
const { buildRouter } = require('../../src/routes');
const { buildCustomerRouter } = require('../../src/customer-routes');
const { createAuth, scryptHash } = require('../../src/auth');
const { SqliteSessionStore } = require('../../src/session-store');

const ADMIN_USERNAME = 'admin';
const ADMIN_PASSWORD = 'admin1234';

/**
 * Smartlock palsu. Merekam setiap panggilan supaya test bisa memeriksa PIN
 * mana yang benar-benar dikirim ke lock, dan bisa disetel gagal untuk
 * menguji penanganan error lintas modul.
 */
function mockGateway({ failCreate = false, pin = '246810' } = {}) {
  const calls = [];
  let seq = 0;
  return {
    calls,
    failCreate,
    generatePin() {
      calls.push({ method: 'generatePin' });
      return pin;
    },
    async createTempPassword(args) {
      calls.push({ method: 'createTempPassword', args });
      if (this.failCreate) {
        throw new Error(
          typeof this.failCreate === 'string' ? this.failCreate : 'lock offline'
        );
      }
      seq += 1;
      return { id: `pwd-${seq}` };
    },
    async deleteSingleTempPassword(passwordId, deviceId, opts) {
      calls.push({ method: 'deleteSingleTempPassword', passwordId, deviceId, opts });
      return { ok: true };
    },
    async deleteTempPassword(passwordId, deviceId) {
      calls.push({ method: 'deleteTempPassword', passwordId, deviceId });
      return { ok: true };
    },
    async listTempPasswords() {
      return [];
    },
    async getDeviceSnapshot(deviceId) {
      calls.push({ method: 'getDeviceSnapshot', deviceId });
      return { online: true, battery: 90, name: `Lock ${deviceId}` };
    },
    async diagnose(deviceId) {
      return { device_id: deviceId, ok: true };
    },
    resolvePlatform() {
      return 'ttlock-ble-mqtt';
    },
    getPinPolicy() {
      return { length: 6, min: 4, max: 6 };
    },
    /** Panggilan ke createTempPassword saja, urut. */
    pinWrites() {
      return calls.filter((c) => c.method === 'createTempPassword');
    },
  };
}

/** SMTP palsu. Menyimpan tiap email supaya isinya bisa diperiksa test. */
function mockMailer({ failSend = false } = {}) {
  const outbox = [];
  const send = (type) => async (args) => {
    outbox.push({ type, ...args });
    if (failSend) return { ok: false, error: 'SMTP timeout' };
    return { ok: true, messageId: `msg-${outbox.length}` };
  };
  return {
    outbox,
    isConfigured: () => true,
    getPublicBaseUrl: () => '',
    sendBookingQr: send('booking_qr'),
    sendRoomPin: send('room_pin'),
    sendRoomMove: send('room_move'),
    sendEmailVerification: send('verify_email'),
    /** Email terakhir bertipe tertentu. */
    last(type) {
      const hits = outbox.filter((m) => m.type === type);
      return hits[hits.length - 1] || null;
    },
  };
}

/** Midtrans palsu — belum dikonfigurasi, jadi alurnya pakai transfer bank. */
function mockMidtrans() {
  return {
    isConfigured: () => false,
    isProduction: false,
    async createQrisTransaction() {
      throw new Error('Midtrans tidak dikonfigurasi');
    },
    async getTransactionStatus() {
      throw new Error('Midtrans tidak dikonfigurasi');
    },
  };
}

/** Stub pasif untuk klien lock tingkat rendah yang tidak dipakai alur ini. */
function inertClient() {
  return {
    isConfigured: () => false,
    baseUrl: '',
    clientSecret: '',
  };
}

/**
 * Nyalakan aplikasi lengkap di port ephemeral.
 * @returns {Promise<object>} harness dengan baseUrl, store, mock, dan close()
 */
async function startTestApp({ gateway, mailer, midtrans, mqttTransport } = {}) {
  const store = new Store(':memory:');
  store.ensureOperatorsSeeded({
    defaultPasswordHash: scryptHash('luckey123'),
    defaultPasswordHint: 'luckey123',
  });

  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luckey-test-uploads-'));
  const mocks = {
    gateway: gateway || mockGateway(),
    mailer: mailer || mockMailer(),
    midtrans: midtrans || mockMidtrans(),
  };

  const app = express();
  app.use(
    session({
      name: 'luckey.sid',
      secret: 'integration-test-secret',
      store: new SqliteSessionStore({ db: store.db, pruneIntervalMs: 0 }),
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: { httpOnly: true, sameSite: 'lax', secure: false, maxAge: 3600_000 },
    })
  );
  app.use(express.json({ limit: '2mb' }));

  const auth = createAuth({
    store,
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
  });
  app.post('/api/login', auth.login);
  app.post('/api/logout', auth.logout);
  app.get('/api/me', auth.me);
  app.use(auth.requireAuth);
  app.use(
    buildCustomerRouter({
      store,
      midtrans: mocks.midtrans,
      gateway: mocks.gateway,
      mailer: mocks.mailer,
      publicBaseUrl: '',
      uploadsDir,
    })
  );
  app.use(
    buildRouter({
      store,
      lock: inertClient(),
      tuya: inertClient(),
      ttlock: inertClient(),
      ttlockBle: inertClient(),
      mqttTransport: mqttTransport || {
        isConfigured: () => false,
        connected: false,
        config: {},
        getStatus() {
          return { configured: false, connected: false, gateways: [] };
        },
      },
      midtrans: mocks.midtrans,
      gateway: mocks.gateway,
      mailer: mocks.mailer,
      uploadsDir,
      adminPassword: ADMIN_PASSWORD,
      env: { ...process.env, NODE_ENV: 'test', ADMIN_PASSWORD },
      onCredentialsUpdated: () => {},
    })
  );

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    app,
    store,
    mocks,
    baseUrl,
    uploadsDir,
    adminCredentials: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      try {
        fs.rmSync(uploadsDir, { recursive: true, force: true });
      } catch {
        /* direktori sementara, abaikan */
      }
      store.db.close();
    },
  };
}

/**
 * Klien HTTP dengan cookie jar sendiri. Satu instance mewakili satu
 * "pengguna" — admin, tamu, atau kiosk reception — sehingga isolasi sesi
 * antar peran ikut teruji.
 */
function makeClient(baseUrl) {
  let cookie = '';
  async function request(method, urlPath, body, { raw = false } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    let payload;
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: payload,
      redirect: 'manual',
    });

    const setCookie = res.headers.getSetCookie?.() || [];
    for (const c of setCookie) {
      const pair = c.split(';')[0];
      if (pair.startsWith('luckey.sid=')) cookie = pair;
    }

    if (raw) return res;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { ok: false, error: `non-JSON response: ${text.slice(0, 120)}` };
    }
    return { status: res.status, body: json };
  }

  return {
    get: (p, o) => request('GET', p, undefined, o),
    post: (p, b, o) => request('POST', p, b, o),
    put: (p, b, o) => request('PUT', p, b, o),
    patch: (p, b, o) => request('PATCH', p, b, o),
    del: (p, b, o) => request('DELETE', p, b, o),
    hasCookie: () => Boolean(cookie),
    clearCookie: () => {
      cookie = '';
    },
  };
}

/**
 * Daftar seluruh rute yang benar-benar terdaftar di Express.
 * Ini dipakai sebagai "API docs" yang otoritatif untuk sapuan otomatis,
 * supaya endpoint baru ikut teruji tanpa harus didaftarkan manual.
 */
function listRoutes(app) {
  const out = [];
  const walk = (stack) => {
    for (const layer of stack) {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods)
          .filter((m) => m !== '_all')
          .map((m) => m.toUpperCase());
        for (const method of methods) out.push({ method, path: layer.route.path });
      } else if (layer.handle && layer.handle.stack) {
        walk(layer.handle.stack);
      }
    }
  };
  walk(app._router.stack);
  return out.filter((r) => r.path.startsWith('/api'));
}

/** Ganti parameter path dengan nilai yang masuk akal untuk data uji. */
function fillParams(routePath, values = {}) {
  const defaults = {
    ':id': '1',
    ':device_id': 'lock-101',
    ':gateway_id': 'gw-1',
    ':platform': 'smtp',
    ':orderId': 'ORDER-1',
    ':ref': 'mstay-tebet',
    ':kind': 'ktp',
  };
  const table = { ...defaults, ...values };
  return routePath.replace(/:[A-Za-z_]+/g, (m) => table[m] ?? '1');
}

/** PNG 1x1 valid, dipakai sebagai bukti transfer pada upload multipart. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function proofFormData(note = 'sudah transfer') {
  const fd = new FormData();
  fd.set('proof', new Blob([TINY_PNG], { type: 'image/png' }), 'bukti.png');
  fd.set('note', note);
  return fd;
}

/** Foto KTP + selfie, syarat wajib sebelum tamu boleh booking. */
function profilePhotosFormData(fields = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, String(v));
  fd.set('ktp', new Blob([TINY_PNG], { type: 'image/png' }), 'ktp.png');
  fd.set('selfie', new Blob([TINY_PNG], { type: 'image/png' }), 'selfie.png');
  return fd;
}

/**
 * Siapkan properti, kamar, dan smartlock lewat store.
 *
 * `roomType` sengaja diisi langsung di sini karena tidak ada endpoint yang
 * bisa menuliskannya — lihat temuan I1 di
 * docs/testing-report/INTEGRATION_TESTS.md.
 */
function seedInventory(store, { rooms = 1, roomType = 'standard', priceDaily = 250000 } = {}) {
  const property = store.createProperty({ name: 'M-STAY Tebet', slug: 'mstay-tebet' });
  const created = [];
  for (let i = 0; i < rooms; i += 1) {
    const room = store.createRoom({
      propertyId: property.id,
      number: String(101 + i),
      priceDaily,
      roomType,
    });
    const deviceId = `lock-${room.number}`;
    store.registerSmartlock({
      deviceId,
      platform: 'ttlock-ble-mqtt',
      name: `Lock ${room.number}`,
    });
    store.assignSmartlock(deviceId, room.id);
    created.push({ ...room, deviceId });
  }
  return { property, rooms: created };
}

/**
 * Daftarkan tamu, verifikasi emailnya lewat link asli dari outbox mailer,
 * login, lalu lengkapi profil sampai memenuhi syarat booking.
 */
async function registerVerifiedGuest(harness, client, {
  email = 'tamu@example.com',
  password = 'rahasia123',
  fullName = 'Tamu Uji',
  phone = '081234567890',
  nik = '3174010101900001',
  address = 'Jl. Tebet Raya 10',
} = {}) {
  await client.post('/api/customer/register', {
    email,
    password,
    full_name: fullName,
    phone,
  });

  const mail = harness.mocks.mailer.last('verify_email');
  if (!mail) throw new Error('email verifikasi tidak terkirim');
  const token = new URL(mail.verifyUrl).searchParams.get('token');
  await client.get(`/api/customer/verify-email?token=${token}`, { raw: true });

  await client.post('/api/customer/login', { email, password });
  const profile = await client.patch(
    '/api/customer/me',
    profilePhotosFormData({ nik, address })
  );
  if (profile.status !== 200) {
    throw new Error(`gagal melengkapi profil tamu: ${JSON.stringify(profile.body)}`);
  }

  return { email, password, verifyUrl: mail.verifyUrl };
}

/** Unggah bukti transfer → paid + QR email (tanpa tahap awaiting_confirmation). */
async function payBookingWithProof(h, guest, bookingId, note) {
  const paid = await guest.post(
    `/api/customer/bookings/${bookingId}/payment-proof`,
    proofFormData(note)
  );
  if (paid.status !== 200) {
    throw new Error(`unggah bukti gagal: ${JSON.stringify(paid.body)}`);
  }
  return paid.body.data;
}

/** @deprecated alias — pakai payBookingWithProof */
async function confirmGuestPayment(h, guest, bookingId, note) {
  return payBookingWithProof(h, guest, bookingId, note);
}

module.exports = {
  startTestApp,
  makeClient,
  mockGateway,
  mockMailer,
  mockMidtrans,
  proofFormData,
  profilePhotosFormData,
  seedInventory,
  registerVerifiedGuest,
  payBookingWithProof,
  confirmGuestPayment,
  listRoutes,
  fillParams,
  TINY_PNG,
};
