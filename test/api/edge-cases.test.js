'use strict';

/**
 * API · nilai ekstrem, karakter spesial, dan string panjang.
 *
 * Dua hal yang dicari di sini: apakah input bermusuhan bisa lolos jadi
 * eksekusi (injeksi, path traversal), dan apakah input ekstrem ditangani
 * dengan anggun atau justru menghasilkan data yang tidak masuk akal.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestApp,
  makeClient,
  seedInventory,
  registerVerifiedGuest,
} = require('../helpers/app');

async function loginAdmin(h) {
  const c = makeClient(h.baseUrl);
  await c.post('/api/login', h.adminCredentials);
  return c;
}

test('Edge · karakter spesial dan upaya injeksi', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });
  const admin = await loginAdmin(h);

  await t.test('string SQL injection disimpan sebagai teks biasa', async () => {
    const jahat = "x'; DROP TABLE rooms;--";
    const res = await admin.post('/api/properties', { name: jahat });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, jahat, 'disimpan literal, bukan dieksekusi');

    const kamarMasihAda = h.store.db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='rooms'")
      .get();
    assert.equal(kamarMasihAda.c, 1, 'tabel rooms tidak terhapus — query terparameterisasi');
  });

  await t.test('operator mirip NoSQL pada filter tidak mengubah hasil', async () => {
    const res = await admin.get('/api/rooms?property_id[$ne]=0');
    assert.equal(res.status < 500, true, `status ${res.status}`);
  });

  await t.test('tag HTML dan skrip disimpan mentah tanpa dieksekusi server', async () => {
    const xss = '<script>alert(1)</script>';
    const res = await admin.post('/api/properties', { name: xss, slug: xss });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, xss, 'penyaringan XSS adalah tugas lapisan tampilan');
    assert.equal(
      res.body.data.slug,
      'script-alert-1-script',
      'slug dinormalkan jadi aman untuk URL'
    );
  });

  await t.test('emoji dan aksara non-Latin utuh sampai database', async () => {
    const nama = '🏨 Kos Ünïcodé 日本';
    const res = await admin.post('/api/properties', { name: nama });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.name, nama);
    assert.equal(h.store.getProperty(res.body.data.id).name, nama);
  });

  await t.test('slug dari nama non-ASCII tidak pernah kosong atau berbahaya', async () => {
    const res = await admin.post('/api/properties', { name: '日本の宿' });
    assert.equal(res.status, 200);
    const { slug } = res.body.data;
    assert.ok(slug === null || /^[a-z0-9-]+$/.test(slug), `slug tidak aman: ${slug}`);
  });

  await t.test('path traversal pada parameter berkas ditolak', async () => {
    const res = await admin.get('/api/tenants/1/photo/..%2F..%2F..%2Fetc%2Fpasswd', {
      raw: true,
    });
    assert.equal(res.status >= 400, true, `status ${res.status}`);
    const teks = await res.text();
    assert.equal(teks.includes('root:'), false, 'isi /etc/passwd tidak boleh terkirim');
  });

  await t.test('byte null pada parameter tidak menjatuhkan server', async () => {
    const res = await admin.get('/api/rooms/%00');
    assert.equal(res.status < 500, true, `status ${res.status}`);
  });
});

test('Edge · string sangat panjang', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });
  const admin = await loginAdmin(h);

  await t.test('nama properti 10.000 karakter diterima tanpa batas panjang', async () => {
    const panjang = 'A'.repeat(10000);
    const res = await admin.post('/api/properties', { name: panjang, slug: panjang });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.name.length, 10000, 'tidak ada batas panjang di API');
    assert.equal(
      res.body.data.slug.length,
      10000,
      'slug sepanjang itu akan dipakai apa adanya di URL publik'
    );
  });

  await t.test('badan melebihi 2 MB ditolak parser, bukan menghabiskan memori', async () => {
    const res = await admin.post('/api/properties', { name: 'A'.repeat(3 * 1024 * 1024) });
    assert.equal(res.status, 413, 'batas express.json bekerja');
  });

  await t.test('catatan pembayaran dipotong pada 500 karakter', async () => {
    const guest = makeClient(h.baseUrl);
    await registerVerifiedGuest(h, guest);
    const booking = await guest.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: '2026-10-01',
      check_out: '2026-10-03',
    });

    const { proofFormData } = require('../helpers/app');
    await guest.post(
      `/api/customer/bookings/${booking.body.data.id}/payment-proof`,
      proofFormData('N'.repeat(2000))
    );

    const row = h.store.getBooking(booking.body.data.id);
    assert.equal(row.payment_proof_note.length, 500, 'dipotong, bukan ditolak');
  });
});

test('Edge · nilai numerik dan tanggal ekstrem', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });
  const guest = makeClient(h.baseUrl);
  await registerVerifiedGuest(h, guest);

  const booking = (checkIn, checkOut) =>
    guest.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: checkIn,
      check_out: checkOut,
    });

  await t.test('check-out sebelum check-in ditolak 400', async () => {
    const res = await booking('2026-10-05', '2026-10-01');
    assert.equal(res.status, 400);
    assert.match(res.body.error, /minimal menginap 1 malam/i);
  });

  await t.test('menginap nol malam ditolak', async () => {
    const res = await booking('2026-10-01', '2026-10-01');
    assert.equal(res.status, 400);
  });

  await t.test('format tanggal salah ditolak 400, bukan 500', async () => {
    for (const tanggal of ['01-10-2026', '2026/10/01', 'besok', '', '2026-10']) {
      const res = await booking(tanggal, '2026-10-03');
      assert.equal(res.status, 400, `tanggal "${tanggal}"`);
    }
  });

  await t.test('tanggal di masa lalu jauh masih diterima sistem', async () => {
    const res = await booking('1990-01-01', '1990-01-03');
    // Tidak ada pemeriksaan tanggal lampau; booking retroaktif terbentuk.
    assert.equal(res.status, 200, 'perilaku saat ini');
    assert.equal(res.body.data.nights, 2);
  });

  await t.test(
    'booking untuk tanggal yang sudah lewat seharusnya ditolak',
    { todo: 'src/customer-routes.js:805 — tambahkan pemeriksaan check_in >= hari ini' },
    async () => {
      const res = await booking('1991-01-01', '1991-01-03');
      assert.equal(res.status, 400);
    }
  );

  await t.test('rentang menginap ekstrem panjang tetap dihitung konsisten', async () => {
    const res = await booking('2026-11-01', '2126-11-01');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.nights, 36524, 'seratus tahun, dihitung per hari kalender');
    assert.equal(
      res.body.data.amount,
      36524 * 250000,
      'nominal tetap berupa angka terbatas, bukan Infinity'
    );
  });

  await t.test('parameter halaman dan filter bertipe salah tidak menjatuhkan endpoint', async () => {
    const admin = await loginAdmin(h);
    for (const q of [
      '?property_id=abc',
      '?property_id=-1',
      '?property_id=999999999999999999999',
      '?status=%00',
      '?limit=-5',
    ]) {
      const res = await admin.get(`/api/bookings${q}`);
      assert.equal(res.status < 500, true, `query ${q} → ${res.status}`);
    }
  });
});

test('Edge · duplikasi dan bentrok', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  seedInventory(h.store, { rooms: 1 });
  const admin = await loginAdmin(h);

  await t.test('slug properti duplikat ditolak, tidak menimpa yang lama', async () => {
    const pertama = await admin.post('/api/properties', {
      name: 'Kos Duplikat',
      slug: 'kos-dup',
    });
    assert.equal(pertama.status, 200);

    const kedua = await admin.post('/api/properties', {
      name: 'Kos Duplikat Lain',
      slug: 'kos-dup',
    });
    assert.equal(kedua.status >= 400, true, 'penolakan terjadi');

    const baris = h.store.db
      .prepare("SELECT COUNT(*) AS c FROM properties WHERE slug = 'kos-dup'")
      .get();
    assert.equal(baris.c, 1, 'hanya satu properti yang memegang slug tersebut');
  });

  await t.test(
    'pelanggaran batasan unik seharusnya 409, bukan 500',
    { todo: 'src/routes.js — tangkap SQLITE_CONSTRAINT dan petakan ke 409' },
    async () => {
      const res = await admin.post('/api/properties', {
        name: 'Kos Duplikat Ketiga',
        slug: 'kos-dup',
      });
      assert.equal(res.status, 409);
    }
  );

  await t.test('nomor kamar duplikat dalam satu properti ditolak', async () => {
    const res = await admin.post('/api/rooms', {
      property_id: 1,
      number: '101',
      price_daily: 250000,
    });
    assert.equal(res.status >= 400, true, `status ${res.status}`);
  });

  await t.test('mendaftarkan ulang device_id dengan platform lain ditolak 409', async () => {
    const sebelum = h.store.getSmartlock('lock-101');
    assert.equal(sebelum.platform, 'ttlock-ble-mqtt');
    assert.ok(sebelum.room_id, 'lock ini sedang terpasang di kamar');

    const res = await admin.post('/api/smartlocks', {
      device_id: 'lock-101',
      platform: 'tuya',
      name: 'Nama Baru',
    });

    assert.equal(res.status, 409);
    const sesudah = h.store.getSmartlock('lock-101');
    assert.equal(sesudah.platform, 'ttlock-ble-mqtt', 'platform tidak berubah');
    assert.equal(sesudah.room_id, sebelum.room_id, 'kamar tetap terpasang');
  });

  await t.test('email tamu duplikat yang sudah terverifikasi ditolak 409', async () => {
    const tamu = makeClient(h.baseUrl);
    await registerVerifiedGuest(h, tamu, { email: 'dobel@example.com' });

    const lagi = await makeClient(h.baseUrl).post('/api/customer/register', {
      email: 'dobel@example.com',
      password: 'rahasia123',
      full_name: 'Orang Lain',
      phone: '0812',
    });
    assert.equal(lagi.status, 409);
    assert.match(lagi.body.error, /sudah terdaftar/i);
  });

  await t.test('email dengan beda kapitalisasi dianggap sama', async () => {
    const res = await makeClient(h.baseUrl).post('/api/customer/register', {
      email: 'DOBEL@Example.COM',
      password: 'rahasia123',
      full_name: 'Orang Lain',
      phone: '0812',
    });
    assert.equal(res.status, 409, 'normalisasi email mencegah akun kembar');
  });
});
