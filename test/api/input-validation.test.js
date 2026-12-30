'use strict';

/**
 * API · badan request kosong, null, dan bertipe salah.
 *
 * Aturan yang dipegang: kesalahan input klien harus dijawab 4xx. Status 500
 * berarti pengecualian tak tertangani bocor ke pemanggil — klien jadi tidak
 * bisa membedakan "input Anda salah" dari "server rusak", dan pemantauan akan
 * berbunyi gara-gara salah ketik pengguna.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestApp,
  makeClient,
  listRoutes,
  fillParams,
  seedInventory,
} = require('../helpers/app');

/** Rute yang butuh perangkat keras nyata atau layanan pihak ketiga. */
const BUTUH_PERANGKAT =
  /ttlock-ble|simplo|\/unlock|discover|midtrans|access-logs\/sync|gate-reader\/sync|qris|resend-qr|credentials\/[^/]+\/test|\/api\/pins|\/api\/device/;

async function loginAdmin(h) {
  const c = makeClient(h.baseUrl);
  await c.post('/api/login', h.adminCredentials);
  return c;
}

test('Validasi · badan kosong pada seluruh endpoint mutasi', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });
  const admin = await loginAdmin(h);

  const mutasi = listRoutes(h.app).filter(
    (r) =>
      ['POST', 'PATCH', 'PUT'].includes(r.method) &&
      !BUTUH_PERANGKAT.test(r.path) &&
      !r.path.startsWith('/api/customer') &&
      r.path !== '/api/logout' &&
      r.path !== '/api/login'
  );

  const hasil = [];
  for (const r of mutasi) {
    const url = fillParams(r.path);
    const res = await admin[r.method.toLowerCase()](url, {});
    hasil.push({ method: r.method, url, status: res.status, error: res.body?.error });
  }

  await t.test('cakupan sapuan memadai', () => {
    assert.ok(hasil.length >= 25, `hanya ${hasil.length} endpoint tersapu`);
  });

  await t.test('tidak ada yang mengembalikan 5xx selain yang sudah diketahui', () => {
    const limaRatus = hasil.filter((x) => x.status >= 500);
    const diketahui = new Set([
      'POST /api/properties',
      'POST /api/smartlocks',
      'POST /api/tenants',
    ]);
    const baru = limaRatus.filter((x) => !diketahui.has(`${x.method} ${x.url}`));

    assert.deepEqual(
      baru.map((x) => `${x.method} ${x.url} → ${x.status} ${x.error}`),
      [],
      'ada endpoint baru yang melempar 5xx untuk badan kosong'
    );
  });

  await t.test(
    'validasi field wajib seharusnya 400, bukan 500',
    { todo: 'src/db.js — throw Error tanpa .status, wrap() menjadikannya 500' },
    () => {
      const limaRatus = hasil
        .filter((x) => x.status >= 500)
        .map((x) => `${x.method} ${x.url}`);
      assert.deepEqual(limaRatus, []);
    }
  );

  await t.test('pesan galat tetap informatif meski statusnya salah', () => {
    const properti = hasil.find((x) => x.url === '/api/properties' && x.method === 'POST');
    assert.match(properti.error, /Nama properti wajib diisi/);

    const tenant = hasil.find((x) => x.url === '/api/tenants' && x.method === 'POST');
    assert.match(tenant.error, /Nama lengkap wajib diisi/);
  });
});

test('Validasi · PATCH dengan badan kosong bersifat idempoten', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  const { rooms } = seedInventory(h.store, { rooms: 1 });
  const admin = await loginAdmin(h);

  await t.test('PATCH kamar tanpa field tidak menghapus harga', async () => {
    const sebelum = h.store.getRoom(rooms[0].id);
    const res = await admin.patch(`/api/rooms/${rooms[0].id}`, {});

    assert.equal(res.status, 200);
    const sesudah = h.store.getRoom(rooms[0].id);
    assert.equal(sesudah.price_daily, sebelum.price_daily);
    assert.equal(sesudah.number, sebelum.number);
  });

  await t.test('PATCH properti tanpa field tidak menghapus nama', async () => {
    const res = await admin.patch('/api/properties/1', {});
    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, 'M-STAY Tebet');
  });

  await t.test('assign smartlock dengan badan kosong ditolak 400 dan tidak melepas kamar', async () => {
    const sebelum = h.store.getSmartlock(rooms[0].deviceId);
    assert.equal(sebelum.room_id, rooms[0].id, 'prasyarat: lock terpasang');

    const res = await admin.post(`/api/smartlocks/${rooms[0].deviceId}/assign`, {});
    assert.equal(res.status, 400);

    const sesudah = h.store.getSmartlock(rooms[0].deviceId);
    assert.equal(sesudah.room_id, rooms[0].id, 'assign tanpa room_id tidak mengubah binding');
  });
});

test('Validasi · tipe data salah pada field teks', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });
  const admin = await loginAdmin(h);

  const tipeSalah = [
    ['array', ['a', 'b']],
    ['objek', { a: 1 }],
    ['angka', 12345],
    ['boolean', true],
  ];

  await t.test('tidak ada tipe salah yang menyebabkan data tersimpan', async () => {
    const sebelum = h.store.listProperties().length;
    for (const [, nilai] of tipeSalah) {
      await admin.post('/api/properties', { name: nilai });
    }
    assert.equal(h.store.listProperties().length, sebelum, 'tidak ada baris baru');
  });

  await t.test('tipe salah dijawab 400, bukan 500', async () => {
    for (const [label, nilai] of tipeSalah) {
      const res = await admin.post('/api/properties', { name: nilai });
      assert.equal(res.status, 400, `name sebagai ${label}`);
    }
  });

  await t.test('pesan internal tidak bocor ke klien', async () => {
    const res = await admin.post('/api/properties', { name: ['a'] });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /wajib diisi/i);
    assert.doesNotMatch(res.body.error, /trim is not a function/i);
  });

  await t.test('field teks null diperlakukan sebagai kosong, bukan crash tak terduga', async () => {
    const res = await admin.post('/api/properties', { name: null });
    assert.match(res.body.error, /wajib diisi/i);
    assert.equal(res.body.ok, false);
  });
});

test('Validasi · tipe dan rentang angka pada harga kamar', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });
  const admin = await loginAdmin(h);

  const buatKamar = (number, priceDaily) =>
    admin.post('/api/rooms', {
      property_id: 1,
      number,
      price_daily: priceDaily,
      room_type: 'standard',
    });

  await t.test('harga teks/negatif/ekstrem ditolak 400', async () => {
    for (const [label, nilai] of [['teks', 'mahal'], ['negatif', -1], ['tak hingga', 1e308]]) {
      const res = await buatKamar(`V-${label}`, nilai);
      assert.equal(res.status, 400, `harga ${label}`);
    }
  });

  await t.test('harga valid tetap diterima', async () => {
    const res = await buatKamar('T-ok', 250000);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.price_daily, 250000);
  });
});
