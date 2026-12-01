'use strict';

/**
 * API · sapuan autentikasi ke seluruh permukaan endpoint.
 *
 * Daftar endpoint diambil langsung dari router Express yang terdaftar, bukan
 * dari daftar manual, supaya endpoint baru otomatis ikut teruji dan tidak ada
 * rute yang lolos karena lupa didaftarkan di test.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestApp,
  makeClient,
  listRoutes,
  fillParams,
  seedInventory,
  registerVerifiedGuest,
} = require('../helpers/app');

/** Rute yang memang dirancang publik dan karena itu dikecualikan. */
const PUBLIC_BY_DESIGN = [
  '/api/login',
  '/api/logout',
  '/api/me',
  '/api/midtrans/notification',
];

const isCustomerRoute = (p) => p.startsWith('/api/customer');
const methodOf = (client, method) =>
  method === 'DELETE' ? client.del : client[method.toLowerCase()];

test('Auth · endpoint admin tanpa sesi', async (t) => {
  const h = await startTestApp();
  const anon = makeClient(h.baseUrl);
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });

  const adminRoutes = listRoutes(h.app).filter(
    (r) => !isCustomerRoute(r.path) && !PUBLIC_BY_DESIGN.includes(r.path)
  );

  await t.test('daftar endpoint yang disapu tidak kosong', () => {
    assert.ok(adminRoutes.length > 90, `hanya ${adminRoutes.length} rute terdeteksi`);
  });

  await t.test('semuanya menolak dengan 401, tanpa kecuali', async () => {
    const bocor = [];
    for (const r of adminRoutes) {
      const url = fillParams(r.path);
      const res = await methodOf(anon, r.method).call(
        anon,
        url,
        r.method === 'GET' ? undefined : {}
      );
      if (res.status !== 401) bocor.push(`${r.method} ${url} → ${res.status}`);
    }
    assert.deepEqual(bocor, [], 'endpoint berikut bisa diakses tanpa login');
  });

  await t.test('badan respons 401 konsisten dan tidak membocorkan detail', async () => {
    const res = await anon.get('/api/properties');
    assert.equal(res.status, 401);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error, 'Sesi login diperlukan.');
    assert.equal(res.body.data, undefined, 'tidak ada data yang ikut terkirim');
  });
});

test('Auth · sesi salah, kedaluwarsa, dan dicabut', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());

  await t.test('kredensial salah ditolak 401 tanpa menerbitkan sesi', async () => {
    const c = makeClient(h.baseUrl);
    const res = await c.post('/api/login', {
      username: 'admin',
      password: 'salah-total',
    });

    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'Username atau password salah.');
    assert.equal((await c.get('/api/me')).status, 401);
  });

  await t.test('username benar password kosong tetap ditolak', async () => {
    const c = makeClient(h.baseUrl);
    assert.equal(
      (await c.post('/api/login', { username: 'admin', password: '' })).status,
      401
    );
  });

  await t.test('tipe data salah pada kredensial ditolak 401, bukan 500', async () => {
    const c = makeClient(h.baseUrl);
    for (const payload of [
      { username: 123, password: 456 },
      { username: ['admin'], password: ['admin1234'] },
      { username: { $ne: null }, password: { $ne: null } },
      { username: true, password: true },
      {},
    ]) {
      const res = await c.post('/api/login', payload);
      assert.equal(res.status, 401, `payload ${JSON.stringify(payload)}`);
    }
  });

  await t.test('badan JSON yang tidak berbentuk objek ditolak parser dengan 400', async () => {
    const c = makeClient(h.baseUrl);
    const res = await c.post('/api/login', null);
    assert.equal(res.status, 400, 'express.json menolak sebelum handler jalan');
  });

  await t.test('cookie sesi palsu diperlakukan sebagai tidak login', async () => {
    const res = await fetch(`${h.baseUrl}/api/properties`, {
      headers: { cookie: 'luckey.sid=s%3Apalsu-tidak-ditandatangani.xxx' },
    });
    assert.equal(res.status, 401);
  });

  await t.test('sesi yang sudah logout tidak bisa dipakai lagi', async () => {
    const c = makeClient(h.baseUrl);
    await c.post('/api/login', h.adminCredentials);
    assert.equal((await c.get('/api/properties')).status, 200);

    await c.post('/api/logout');
    assert.equal((await c.get('/api/properties')).status, 401);
    assert.equal((await c.get('/api/me')).status, 401);
  });

  await t.test('sesi yang dihapus dari penyimpanan langsung tidak berlaku', async () => {
    const c = makeClient(h.baseUrl);
    await c.post('/api/login', h.adminCredentials);
    assert.equal((await c.get('/api/properties')).status, 200);

    // Setara dengan sesi kedaluwarsa atau server yang mencabut sesi.
    h.store.db.prepare('DELETE FROM sessions').run();
    assert.equal((await c.get('/api/properties')).status, 401);
  });
});

test('Auth · endpoint tamu tanpa sesi tamu', async (t) => {
  const h = await startTestApp();
  const anon = makeClient(h.baseUrl);
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });

  await t.test('semua endpoint booking milik tamu menolak 401', async () => {
    const dilindungi = [
      ['GET', '/api/customer/me'],
      ['PATCH', '/api/customer/me'],
      ['GET', '/api/customer/me/photo/ktp'],
      ['GET', '/api/customer/bookings'],
      ['POST', '/api/customer/bookings'],
      ['GET', '/api/customer/bookings/1'],
      ['POST', '/api/customer/bookings/1/cancel'],
      ['POST', '/api/customer/bookings/1/payment-proof'],
      ['GET', '/api/customer/bookings/1/payment-proof'],
      ['GET', '/api/customer/bookings/1/qr.png'],
      ['GET', '/api/customer/bookings/1/payment'],
      ['POST', '/api/customer/bookings/1/pay/qris'],
    ];

    for (const [method, url] of dilindungi) {
      const res = await methodOf(anon, method).call(
        anon,
        url,
        method === 'GET' ? undefined : {}
      );
      assert.equal(res.status, 401, `${method} ${url}`);
    }
  });

  await t.test('katalog properti memang publik dan hanya membuka data non-sensitif', async () => {
    const res = await anon.get('/api/customer/properties');
    assert.equal(res.status, 200);

    const first = res.body.data[0];
    assert.ok(first, 'ada properti yang dipublikasikan');
    for (const bocor of ['operator_id', 'created_at', 'gate_reader', 'notes_internal']) {
      assert.equal(bocor in first, false, `${bocor} tidak boleh ikut terekspos`);
    }
    assert.ok(first.name && first.slug, 'field yang memang publik tetap ada');
  });

  await t.test('tamu tidak bisa membaca booking tamu lain', async () => {
    const tamuA = makeClient(h.baseUrl);
    const tamuB = makeClient(h.baseUrl);
    await registerVerifiedGuest(h, tamuA, { email: 'a@example.com' });
    await registerVerifiedGuest(h, tamuB, { email: 'b@example.com' });

    const milikA = await tamuA.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: '2026-10-01',
      check_out: '2026-10-03',
    });
    assert.equal(milikA.status, 200);

    const curi = await tamuB.get(`/api/customer/bookings/${milikA.body.data.id}`);
    assert.equal(curi.status, 404, 'booking orang lain tidak boleh terbaca');
  });

  await t.test('resend-verification tidak membocorkan email mana yang terdaftar', async () => {
    const ada = await anon.post('/api/customer/resend-verification', {
      email: 'a@example.com',
    });
    const tidakAda = await anon.post('/api/customer/resend-verification', {
      email: 'tidak-pernah-ada@example.com',
    });

    assert.equal(ada.status, tidakAda.status, 'status harus sama untuk keduanya');
    assert.equal(tidakAda.status, 200);
  });
});

test('Auth · batas peran pada endpoint yang sama', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());

  const { scryptHash } = require('../../src/auth');
  const prop = h.store.createProperty({ name: 'Kos Alpha', slug: 'kos-alpha' });
  const room = h.store.createRoom({
    propertyId: prop.id,
    number: 'A1',
    priceDaily: 250000,
    roomType: 'standard',
  });
  h.store.registerSmartlock({ deviceId: 'lock-a1', platform: 'ttlock-ble-mqtt' });
  h.store.assignSmartlock('lock-a1', room.id);
  h.store.ensureOperatorsSeeded({ defaultPasswordHash: scryptHash('luckey123') });
  h.store.createOperatorUser({
    operatorId: h.store.getOperatorBySlug('kos-alpha').id,
    username: 'resepsionis',
    passwordHash: scryptHash('luckey123'),
    fullName: 'Resepsionis',
    role: 'receptionist',
  });

  const resepsionis = makeClient(h.baseUrl);
  const login = await resepsionis.post('/api/login', {
    username: 'resepsionis',
    password: 'luckey123',
    mode: 'property',
  });
  assert.equal(login.body.data.property_role, 'receptionist');

  await t.test('resepsionis ditolak pada endpoint ber-izin lock:write', async () => {
    assert.equal((await resepsionis.del('/api/smartlocks/lock-a1')).status, 403);
    assert.equal(
      (await resepsionis.post('/api/smartlocks', {
        device_id: 'lock-baru',
        platform: 'ttlock-ble-mqtt',
      })).status,
      403
    );
  });

  await t.test('resepsionis ditolak pada pengaturan platform', async () => {
    assert.equal((await resepsionis.get('/api/settings/credentials')).status, 403);
    assert.equal((await resepsionis.get('/api/users')).status, 403);
  });

  await t.test(
    'resepsionis seharusnya tidak bisa melepas smartlock dari kamar',
    { todo: 'src/routes.js:1229 — assign tidak memanggil assertCan(lock:write)' },
    async () => {
      const res = await resepsionis.post('/api/smartlocks/lock-a1/assign', {});
      assert.equal(res.status, 403, 'melepas lock setara lock:write');
    }
  );
});
