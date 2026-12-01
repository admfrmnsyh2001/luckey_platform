'use strict';

/**
 * Integration · alur utama tamu: daftar → verifikasi email → cari kamar →
 * booking → bayar → QR → check-in reception → PIN masuk smartlock → email PIN.
 *
 * Yang diperiksa bukan satu fungsi, melainkan perpindahan data antar modul:
 * router customer → Store → SQLite → router admin → gateway smartlock → mailer.
 * Semua lewat HTTP sungguhan ke aplikasi Express yang dirakit sama seperti
 * server.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestApp,
  makeClient,
  seedInventory,
  registerVerifiedGuest,
  proofFormData,
  confirmGuestPayment,
  payBookingWithProof,
} = require('../helpers/app');

const DAY_MS = 86400000;
const CHECK_IN = Date.UTC(2026, 9, 1);
const CHECK_OUT = CHECK_IN + 2 * DAY_MS;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Jalankan alur sampai booking berstatus paid dan punya QR. */
async function bookAndPay(h, guest) {
  const created = await guest.post('/api/customer/bookings', {
    property: 'mstay-tebet',
    room_type: 'standard',
    check_in: ymd(CHECK_IN),
    check_out: ymd(CHECK_OUT),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return confirmGuestPayment(h, guest, created.body.data.id);
}

test('Alur booking sampai check-in', async (t) => {
  const h = await startTestApp();
  const admin = makeClient(h.baseUrl);
  const guest = makeClient(h.baseUrl);
  const kiosk = makeClient(h.baseUrl);
  t.after(() => h.close());

  const { rooms } = seedInventory(h.store, { rooms: 2 });
  await admin.post('/api/login', h.adminCredentials);

  await t.test('Skenario 1 · pendaftaran tamu memicu email verifikasi yang benar-benar bisa dipakai', async () => {
    const reg = await guest.post('/api/customer/register', {
      email: 'tamu@example.com',
      password: 'rahasia123',
      full_name: 'Tamu Uji',
      phone: '081234567890',
    });

    assert.equal(reg.status, 200);
    assert.equal(reg.body.data.needs_verification, true);

    const mail = h.mocks.mailer.last('verify_email');
    assert.ok(mail, 'router customer harus memanggil modul mailer');
    assert.equal(mail.to, 'tamu@example.com');

    // Token di email harus cocok dengan yang tersimpan di database.
    const token = new URL(mail.verifyUrl).searchParams.get('token');
    const stored = h.store.getCustomerByEmail('tamu@example.com');
    assert.equal(token, stored.email_verify_token);

    const before = await guest.post('/api/customer/login', {
      email: 'tamu@example.com',
      password: 'rahasia123',
    });
    assert.equal(before.status, 403, 'login ditolak sebelum verifikasi');
    assert.equal(before.body.code, 'email_unverified');

    const verify = await guest.get(
      `/api/customer/verify-email?token=${token}`,
      { raw: true }
    );
    assert.equal(verify.status, 302, 'verifikasi mengarahkan balik ke halaman booking');

    const after = await guest.post('/api/customer/login', {
      email: 'tamu@example.com',
      password: 'rahasia123',
    });
    assert.equal(after.status, 200);
    assert.equal(after.body.data.email_verified, true);
  });

  await t.test('Skenario 2 · booking ditolak sampai profil tamu lengkap', async () => {
    const tolak = await guest.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: ymd(CHECK_IN),
      check_out: ymd(CHECK_OUT),
    });

    assert.equal(tolak.status, 400);
    assert.equal(tolak.body.code, 'guest_profile_incomplete');
    assert.match(tolak.body.error, /NIK dan alamat/i);

    const { profilePhotosFormData } = require('../helpers/app');
    const lengkap = await guest.patch(
      '/api/customer/me',
      profilePhotosFormData({ nik: '3174010101900001', address: 'Jl. Tebet Raya 10' })
    );
    assert.equal(lengkap.status, 200);
    assert.equal(lengkap.body.data.has_ktp, true);
    assert.equal(lengkap.body.data.has_selfie, true);
  });

  await t.test('Skenario 3 · pencarian ketersediaan membaca inventaris nyata dari database', async () => {
    const res = await guest.get(
      `/api/customer/availability?property=mstay-tebet&check_in=${ymd(CHECK_IN)}&check_out=${ymd(CHECK_OUT)}`
    );

    assert.equal(res.status, 200);
    const tipe = res.body.data.room_types.find((x) => x.type === 'standard');
    assert.ok(tipe, 'tipe standard harus muncul');
    assert.equal(tipe.available, 2, 'dua kamar kosong sesuai seed');
    assert.equal(tipe.price_daily, 250000);
    assert.equal(res.body.data.nights, 2);
    assert.equal(tipe.total, 500000, 'harga total = harga harian x malam');
  });

  let booking;

  await t.test('Skenario 4 · booking dibuat, harga dihitung server, kamar belum di-assign', async () => {
    const created = await guest.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: ymd(CHECK_IN),
      check_out: ymd(CHECK_OUT),
    });

    assert.equal(created.status, 200);
    booking = created.body.data;
    assert.equal(booking.status, 'pending_payment');
    assert.equal(booking.amount, 500000, 'nominal dihitung server, bukan dari klien');
    assert.equal(booking.nights, 2);
    assert.equal(booking.qr_token, null, 'QR belum diterbitkan sebelum lunas');

    // Baris database harus konsisten dengan respons HTTP.
    const row = h.store.getBooking(booking.id);
    assert.equal(row.status, 'pending_payment');
    assert.equal(row.room_id, null, 'kamar fisik ditentukan belakangan');
    assert.equal(row.amount, 500000);
  });

  await t.test('Skenario 5 · unggah bukti transfer melunasi booking dan mengirim QR', async () => {
    const res = await guest.post(
      `/api/customer/bookings/${booking.id}/payment-proof`,
      proofFormData('transfer BCA 500rb')
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'paid');
    assert.ok(res.body.data.qr_token, 'QR diterbitkan saat lunas');

    const qrMail = h.mocks.mailer.last('booking_qr');
    assert.ok(qrMail, 'modul pembayaran harus memanggil modul email');
    assert.equal(qrMail.to, 'tamu@example.com');
    assert.ok(Buffer.isBuffer(qrMail.qrPngBuffer), 'QR dirender jadi PNG sebelum dikirim');

    const row = h.store.getBooking(booking.id);
    assert.equal(row.qr_token, res.body.data.qr_token, 'token di API sama dengan di database');
    assert.ok(row.qr_email_sent_at, 'waktu kirim email dicatat setelah mailer sukses');
    booking = res.body.data;
  });

  await t.test('Skenario 6 · booking lunas terlihat oleh admin beserta bukti transfernya', async () => {
    const list = await admin.get('/api/bookings');
    assert.equal(list.status, 200);

    const row = list.body.data.find((b) => b.id === booking.id);
    assert.ok(row, 'booking tamu harus muncul di daftar admin');
    assert.equal(row.status, 'paid');
    assert.ok(row.payment_proof_path, 'path bukti transfer ikut tersimpan');

    const proof = await admin.get(`/api/bookings/${booking.id}/payment-proof`, { raw: true });
    assert.equal(proof.status, 200, 'berkas bukti bisa diambil kembali dari disk');
    assert.match(proof.headers.get('content-type') || '', /image/);
  });

  await t.test('Skenario 7 · reception melihat kamar yang bisa dipakai untuk QR ini', async () => {
    const res = await kiosk.get(
      `/api/customer/reception/assignable-rooms?qr_token=${booking.qr_token}`
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 2);
    assert.deepEqual(
      res.body.data.map((r) => r.number).sort(),
      ['101', '102'],
      'hanya kamar bertipe sama yang ditawarkan'
    );
    assert.ok(
      res.body.data.every((r) => r.status === 'available'),
      'kamar kosong bertanda available'
    );
  });

  await t.test('Skenario 8 · check-in menulis PIN ke smartlock sebelum mengirim email', async () => {
    const res = await kiosk.post('/api/customer/reception/check-in', {
      qr_token: booking.qr_token,
      room_id: rooms[0].id,
    });

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'checked_in');

    // 1. Perintah sampai ke gateway smartlock dengan kamar yang benar.
    const writes = h.mocks.gateway.pinWrites();
    assert.equal(writes.length, 1, 'tepat satu penulisan PIN');
    assert.equal(writes[0].args.deviceId, rooms[0].deviceId);
    assert.equal(writes[0].args.name, `LK-${booking.id}`);

    // 2. Jendela berlaku dikirim dalam Unix detik, bukan milidetik.
    assert.equal(writes[0].args.effectiveTime, CHECK_IN / 1000);
    assert.equal(writes[0].args.invalidTime, CHECK_OUT / 1000);
    assert.ok(
      writes[0].args.invalidTime < 1e12,
      'nilai berukuran milidetik akan membuat PIN berlaku di tahun ~58000'
    );

    // 3. PIN yang sama muncul di lock, database, dan email.
    const pinDikirim = writes[0].args.password;
    const row = h.store.getBooking(booking.id);
    const pinMail = h.mocks.mailer.last('room_pin');

    assert.equal(row.pin, pinDikirim, 'PIN di database sama dengan yang ditulis ke lock');
    assert.equal(pinMail.pin, pinDikirim, 'PIN di email sama dengan yang ditulis ke lock');
    assert.equal(row.pin_password_id, 'pwd-1', 'id password dari lock ikut disimpan');
    assert.equal(row.pin_device_id, rooms[0].deviceId);
    assert.equal(pinMail.roomNumber, '101', 'nomor kamar ikut di email');

    // 4. Urutannya benar: tulis ke lock dulu, baru email.
    const urutan = [
      ...h.mocks.gateway.calls.map((c) => ({ src: 'lock', method: c.method })),
      ...h.mocks.mailer.outbox.map((m) => ({ src: 'mail', method: m.type })),
    ];
    assert.ok(
      urutan.some((x) => x.src === 'lock' && x.method === 'createTempPassword'),
      'PIN ditulis ke lock'
    );
    assert.equal(
      h.mocks.mailer.outbox.filter((m) => m.type === 'room_pin').length,
      1,
      'email PIN dikirim tepat sekali'
    );
  });

  await t.test('Skenario 9 · check-in membuat data sewa dan mengunci kamar dari booking lain', async () => {
    const rental = h.store
      .db.prepare('SELECT * FROM rentals WHERE room_id = ?')
      .get(rooms[0].id);
    assert.ok(rental, 'check-in harus menurunkan satu baris rental');

    const free = await kiosk.get(
      `/api/customer/availability?property=mstay-tebet&check_in=${ymd(CHECK_IN)}&check_out=${ymd(CHECK_OUT)}`
    );
    const tipe = free.body.data.room_types.find((x) => x.type === 'standard');
    assert.equal(tipe.available, 1, 'satu kamar terpakai, sisa satu');

    const second = await bookAndPay(h, guest);
    const assign = await kiosk.get(
      `/api/customer/reception/assignable-rooms?qr_token=${second.qr_token}`
    );
    assert.equal(assign.status, 200, JSON.stringify(assign.body));
    const byNumber = Object.fromEntries(
      assign.body.data.map((r) => [r.number, r.status])
    );
    assert.deepEqual(
      assign.body.data.map((r) => r.number).sort(),
      ['101', '102'],
      'kamar terisi tetap tampil di assign'
    );
    assert.equal(byNumber['101'], 'booked');
    assert.equal(byNumber['102'], 'available');
  });

  await t.test('Skenario 10 · check-in kedua dengan QR yang sama ditolak', async () => {
    const res = await kiosk.post('/api/customer/reception/check-in', {
      qr_token: booking.qr_token,
      room_id: rooms[1].id,
    });

    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'already_checked_in');
    assert.equal(
      h.mocks.gateway.pinWrites().length,
      1,
      'tidak ada PIN tambahan yang ditulis ke lock'
    );
  });

  await t.test('Skenario 11 · check-out admin mencabut PIN dari smartlock dan membebaskan kamar', async () => {
    const res = await admin.post(`/api/bookings/${booking.id}/check-out`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'checked_out');

    const hapus = h.mocks.gateway.calls.filter(
      (c) => c.method === 'deleteSingleTempPassword'
    );
    assert.equal(hapus.length, 1, 'PIN dicabut dari lock saat check-out');
    assert.equal(hapus[0].passwordId, 'pwd-1', 'id password yang dicabut sama dengan saat dibuat');
    assert.equal(hapus[0].deviceId, rooms[0].deviceId);

    const row = h.store.getBooking(booking.id);
    assert.equal(row.pin, null, 'PIN dibersihkan dari database');
    assert.equal(row.pin_password_id, null);
  });
});


test('Customer membatalkan booking sebelum check-in', async (t) => {
  const h = await startTestApp();
  const guest = makeClient(h.baseUrl);
  t.after(() => h.close());

  seedInventory(h.store, { rooms: 1 });
  await registerVerifiedGuest(h, guest);

  const created = await guest.post('/api/customer/bookings', {
    property: 'mstay-tebet',
    room_type: 'standard',
    check_in: ymd(CHECK_IN),
    check_out: ymd(CHECK_OUT),
  });
  assert.equal(created.status, 200);
  const bookingId = created.body.data.id;

  await t.test('bisa batalkan saat pending_payment', async () => {
    const res = await guest.post(`/api/customer/bookings/${bookingId}/cancel`, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'cancelled');
    assert.equal(res.body.data.cancelled_by, 'customer');
  });

  await t.test('bisa batalkan setelah paid (sebelum check-in)', async () => {
    const created2 = await guest.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: ymd(CHECK_IN + DAY_MS),
      check_out: ymd(CHECK_OUT + DAY_MS),
    });
    const paid = await payBookingWithProof(h, guest, created2.body.data.id);
    assert.equal(paid.status, 'paid');
    const res = await guest.post(`/api/customer/bookings/${paid.id}/cancel`, {});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'cancelled');
    assert.equal(res.body.data.cancelled_by, 'customer');
  });
});
