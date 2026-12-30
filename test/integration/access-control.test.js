'use strict';

/**
 * Integration · sesi, isolasi antar-workspace, dan celah di lapisan rute.
 *
 * Dua kelompok test di sini. Yang pertama memastikan perilaku yang sudah
 * benar tidak rusak. Yang kedua ditandai `{ todo }` karena mendokumentasikan
 * cacat yang masih ada — test-nya menuliskan perilaku yang seharusnya, jadi
 * akan berubah hijau begitu kodenya diperbaiki.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { scryptHash } = require('../../src/auth');
const {
  startTestApp,
  makeClient,
  seedInventory,
  registerVerifiedGuest,
  proofFormData,
  confirmGuestPayment,
} = require('../helpers/app');

const DAY_MS = 86400000;
const CHECK_IN = Date.UTC(2026, 9, 1);
const CHECK_OUT = CHECK_IN + 2 * DAY_MS;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Dua workspace terpisah, masing-masing dengan operator owner sendiri. */
function seedTwoWorkspaces(store) {
  const alpha = store.createProperty({ name: 'Kos Alpha', slug: 'kos-alpha' });
  const beta = store.createProperty({ name: 'Kos Beta', slug: 'kos-beta' });
  store.createRoom({
    propertyId: beta.id,
    number: 'B1',
    priceDaily: 100000,
    roomType: 'standard',
  });
  store.registerSmartlock({
    deviceId: 'gate-beta',
    platform: 'ttlock-ble-mqtt',
    name: 'Gate Beta',
  });
  store.ensureOperatorsSeeded({ defaultPasswordHash: scryptHash('luckey123') });
  return { alpha, beta };
}

test('Skenario 17 · siklus sesi admin lintas request', async (t) => {
  const h = await startTestApp();
  const admin = makeClient(h.baseUrl);
  t.after(() => h.close());

  await t.test('endpoint API ditolak sebelum login', async () => {
    const res = await admin.get('/api/properties');
    assert.equal(res.status, 401);
    assert.match(res.body.error, /Sesi login diperlukan/i);
  });

  await t.test('login menerbitkan cookie sesi yang tersimpan di SQLite', async () => {
    const res = await admin.post('/api/login', h.adminCredentials);
    assert.equal(res.status, 200);
    assert.equal(admin.hasCookie(), true);

    const rows = h.store.db.prepare('SELECT COUNT(*) AS c FROM sessions').get();
    assert.equal(rows.c >= 1, true, 'sesi dipersistensi, bukan hanya di memori');
  });

  await t.test('sesi dipakai ulang oleh request berikutnya', async () => {
    const me = await admin.get('/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.data.scope, 'platform');

    const props = await admin.get('/api/properties');
    assert.equal(props.status, 200);
  });

  await t.test('logout mematikan sesi untuk semua request selanjutnya', async () => {
    const out = await admin.post('/api/logout');
    assert.equal(out.status, 200);

    const me = await admin.get('/api/me');
    assert.equal(me.status, 401);

    const props = await admin.get('/api/properties');
    assert.equal(props.status, 401);
  });

  await t.test('kredensial salah tidak menerbitkan sesi', async () => {
    const res = await admin.post('/api/login', {
      username: 'admin',
      password: 'password-salah',
    });
    assert.equal(res.status, 401);
    assert.equal((await admin.get('/api/me')).status, 401);
  });
});

test('Skenario 18 · isolasi antar-workspace operator', async (t) => {
  const h = await startTestApp();
  const alphaClient = makeClient(h.baseUrl);
  t.after(() => h.close());

  const { beta } = seedTwoWorkspaces(h.store);
  const login = await alphaClient.post('/api/login', {
    username: 'kos-alpha',
    password: 'luckey123',
    mode: 'property',
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.data.property_role, 'owner');

  await t.test('daftar properti hanya berisi workspace sendiri', async () => {
    const res = await alphaClient.get('/api/properties');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.map((p) => p.slug), ['kos-alpha']);
  });

  await t.test('membaca properti workspace lain ditolak 403', async () => {
    const res = await alphaClient.get(`/api/properties/${beta.id}`);
    assert.equal(res.status, 403);
    assert.match(res.body.error, /di luar workspace/i);
  });

  await t.test('menambah kamar ke properti workspace lain ditolak', async () => {
    const res = await alphaClient.post('/api/rooms', {
      property_id: beta.id,
      number: 'X1',
      price_daily: 100000,
    });
    assert.equal(res.status, 403);
  });

  await t.test('owner properti tidak boleh mendaftarkan smartlock baru', async () => {
    const res = await alphaClient.post('/api/smartlocks', {
      device_id: 'lock-baru',
      platform: 'ttlock-ble-mqtt',
    });
    assert.equal(res.status, 403, 'lock:write khusus platform admin');
  });
});

test('Skenario 19 · endpoint gate-reader bocor antar-workspace (temuan C1)', async (t) => {
  const h = await startTestApp();
  const alphaClient = makeClient(h.baseUrl);
  t.after(() => h.close());

  const { beta } = seedTwoWorkspaces(h.store);
  await alphaClient.post('/api/login', {
    username: 'kos-alpha',
    password: 'luckey123',
    mode: 'property',
  });

  await t.test('kontrol · rute properti biasa memang sudah menolak', async () => {
    const res = await alphaClient.get(`/api/properties/${beta.id}`);
    assert.equal(res.status, 403, 'pembanding: assertPropertyAccess bekerja di sini');
  });

  await t.test(
    'membaca konfigurasi gate-reader properti lain seharusnya ditolak',
    async () => {
      const res = await alphaClient.get(`/api/properties/${beta.id}/gate-reader`);
      assert.equal(res.status, 403);
    }
  );

  await t.test(
    'memasang gate-reader ke properti lain seharusnya ditolak',
    async () => {
      const res = await alphaClient.put(`/api/properties/${beta.id}/gate-reader`, {
        device_id: 'gate-beta',
      });
      assert.equal(res.status, 403, 'ini penulisan data lintas penyewa, bukan sekadar baca');
    }
  );

  await t.test(
    'membaca PIN gerbang properti lain seharusnya ditolak',
    async () => {
      const res = await alphaClient.get(`/api/properties/${beta.id}/gate-reader/pins`);
      assert.equal(res.status, 403);
    }
  );
});

test('Skenario 20 · endpoint reception berjalan tanpa autentikasi', async (t) => {
  const h = await startTestApp();
  const guest = makeClient(h.baseUrl);
  const anonim = makeClient(h.baseUrl);
  t.after(() => h.close());

  const { rooms } = seedInventory(h.store, { rooms: 1 });
  await registerVerifiedGuest(h, guest);
  const created = await guest.post('/api/customer/bookings', {
    property: 'mstay-tebet',
    room_type: 'standard',
    check_in: ymd(CHECK_IN),
    check_out: ymd(CHECK_OUT),
  });
  const paid = await confirmGuestPayment(h, guest, created.body.data.id);
  const qrToken = paid.qr_token;

  await t.test('kiosk tanpa cookie apa pun bisa mencari booking', async () => {
    assert.equal(anonim.hasCookie(), false);
    const res = await anonim.get(`/api/customer/reception/lookup?qr_token=${qrToken}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'paid');
  });

  await t.test('kiosk tanpa cookie bisa memicu penulisan PIN ke pintu', async () => {
    const res = await anonim.post('/api/customer/reception/check-in', {
      qr_token: qrToken,
      room_id: rooms[0].id,
    });

    assert.equal(res.status, 200);
    assert.equal(h.mocks.gateway.pinWrites().length, 1);
    // Konsekuensinya: qr_token adalah satu-satunya rahasia yang melindungi
    // pembuatan PIN pintu. Siapa pun yang memegangnya bisa check-in dari mana
    // saja, tidak harus berada di lokasi. Lihat catatan I4 pada laporan.
  });

  await t.test('token acak tetap ditolak', async () => {
    const res = await anonim.post('/api/customer/reception/check-in', {
      qr_token: 'a'.repeat(48),
      room_id: rooms[0].id,
    });
    assert.equal(res.status, 404);
  });
});

test('Skenario 21 · API rooms menyimpan room_type untuk pencarian tamu', async (t) => {
  const h = await startTestApp();
  const admin = makeClient(h.baseUrl);
  t.after(() => h.close());

  await admin.post('/api/login', h.adminCredentials);
  const prop = await admin.post('/api/properties', {
    name: 'M-STAY Tebet',
    slug: 'mstay-tebet',
  });

  await t.test('POST /api/rooms tanpa tipe ditolak', async () => {
    const res = await admin.post('/api/rooms', {
      property_id: prop.body.data.id,
      number: '100',
      price_daily: 250000,
    });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Tipe kamar wajib/i);
  });

  await t.test('POST /api/rooms menyimpan room_type yang dikirim', async () => {
    const res = await admin.post('/api/rooms', {
      property_id: prop.body.data.id,
      number: '101',
      price_daily: 250000,
      room_type: 'standard',
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.room_type, 'standard');
  });

  await t.test('PATCH /api/rooms/:id bisa mengubah room_type', async () => {
    const room = h.store.listRooms({ propertyId: prop.body.data.id })[0];
    const res = await admin.patch(`/api/rooms/${room.id}`, { room_type: 'deluxe' });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.room_type, 'deluxe');
  });

  await t.test('kamar dengan room_type muncul di pencarian tamu', async () => {
    const room = h.store.listRooms({ propertyId: prop.body.data.id })[0];
    await admin.patch(`/api/rooms/${room.id}`, {
      room_type: 'standard',
      price_daily: 250000,
    });
    const res = await makeClient(h.baseUrl).get(
      `/api/customer/availability?property=mstay-tebet&check_in=${ymd(CHECK_IN)}&check_out=${ymd(CHECK_OUT)}`
    );

    assert.equal(res.status, 200);
    assert.ok(
      res.body.data.room_types.some((t) => t.type === 'standard'),
      'room_type tersimpan lewat API dan ikut listing'
    );
  });
});

test('Skenario 22 · unggah bukti langsung lunas + QR; verifikasi di reception', async (t) => {
  const h = await startTestApp();
  const admin = makeClient(h.baseUrl);
  const guest = makeClient(h.baseUrl);
  t.after(() => h.close());

  seedInventory(h.store, { rooms: 1 });
  await admin.post('/api/login', h.adminCredentials);
  await registerVerifiedGuest(h, guest);

  const created = await guest.post('/api/customer/bookings', {
    property: 'mstay-tebet',
    room_type: 'standard',
    check_in: ymd(CHECK_IN),
    check_out: ymd(CHECK_OUT),
  });
  const bookingId = created.body.data.id;

  await t.test('unggah bukti langsung paid dan mengirim QR email', async () => {
    const res = await guest.post(
      `/api/customer/bookings/${bookingId}/payment-proof`,
      proofFormData('transfer')
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'paid');
    assert.ok(res.body.data.qr_token);
    assert.ok(h.mocks.mailer.last('booking_qr'));
  });

  await t.test('confirm-payment tidak relevan setelah sudah lunas', async () => {
    const res = await admin.post(`/api/bookings/${bookingId}/confirm-payment`);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /tidak menunggu pembayaran/i);
  });

  await t.test('admin masih bisa batalkan booking berstatus paid', async () => {
    const res = await admin.post(`/api/bookings/${bookingId}/cancel`, {
      reason: 'uji batal',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'cancelled');
  });
});
