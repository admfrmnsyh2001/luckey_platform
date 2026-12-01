'use strict';

/**
 * Integration · bagaimana kegagalan satu modul ditangani modul lain.
 *
 * Fokusnya pada batas sistem yang bisa mati di lapangan: smartlock tidak
 * menjawab, SMTP menolak, kamar belum punya lock. Aturan yang diuji adalah
 * aturan yang lahir dari bug PIN kemarin — PIN tidak boleh pernah dikirim ke
 * tamu kalau belum benar-benar masuk lock.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestApp,
  makeClient,
  mockGateway,
  mockMailer,
  seedInventory,
  registerVerifiedGuest,
  confirmGuestPayment,
} = require('../helpers/app');

const DAY_MS = 86400000;
const CHECK_IN = Date.UTC(2026, 9, 1);
const CHECK_OUT = CHECK_IN + 2 * DAY_MS;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Bangun lingkungan lengkap sampai satu booking siap check-in. */
async function setupPaidBooking(opts = {}) {
  const h = await startTestApp(opts);
  const guest = makeClient(h.baseUrl);
  const kiosk = makeClient(h.baseUrl);
  const admin = makeClient(h.baseUrl);
  await admin.post('/api/login', h.adminCredentials);

  const { rooms } = seedInventory(h.store, { rooms: opts.rooms ?? 1 });
  await registerVerifiedGuest(h, guest);

  const created = await guest.post('/api/customer/bookings', {
    property: 'mstay-tebet',
    room_type: 'standard',
    check_in: ymd(CHECK_IN),
    check_out: ymd(CHECK_OUT),
  });
  const booking = await confirmGuestPayment(h, guest, created.body.data.id);

  return { h, guest, kiosk, admin, rooms, booking };
}

test('Skenario 12 · smartlock menolak PIN — check-in dibatalkan dan email tidak dikirim', async (t) => {
  const { h, kiosk, rooms, booking } = await setupPaidBooking({
    gateway: mockGateway({ failCreate: 'gateway offline' }),
  });
  t.after(() => h.close());

  const res = await kiosk.post('/api/customer/reception/check-in', {
    qr_token: booking.qr_token,
    room_id: rooms[0].id,
  });

  await t.test('kegagalan gateway dirambatkan sebagai 502, bukan 500', () => {
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'lock_pin_failed');
    assert.match(res.body.error, /gateway offline/);
    assert.match(res.body.error, /email PIN tidak dikirim/i);
  });

  await t.test('tidak ada email PIN yang lolos ke tamu', () => {
    const pinMails = h.mocks.mailer.outbox.filter((m) => m.type === 'room_pin');
    assert.deepEqual(pinMails, [], 'ini regresi utama dari bug PIN sebelumnya');
  });

  await t.test('database tidak menyimpan PIN yatim', () => {
    const row = h.store.getBooking(booking.id);
    assert.equal(row.pin, null);
    assert.equal(row.pin_password_id, null);
    assert.equal(row.pin_device_id, null);
    assert.equal(row.status, 'paid', 'status tetap paid, bukan checked_in');
    assert.equal(row.checked_in_at, null);
  });

  await t.test('tamu bisa mengulang check-in setelah lock pulih', async () => {
    h.mocks.gateway.failCreate = false;

    const ulang = await kiosk.post('/api/customer/reception/check-in', {
      qr_token: booking.qr_token,
      room_id: rooms[0].id,
    });

    assert.equal(ulang.status, 200, JSON.stringify(ulang.body));
    assert.equal(ulang.body.data.status, 'checked_in');

    const pinMail = h.mocks.mailer.last('room_pin');
    const row = h.store.getBooking(booking.id);
    assert.equal(pinMail.pin, row.pin, 'PIN email cocok dengan PIN di database');
    assert.equal(
      h.mocks.gateway.pinWrites().length,
      2,
      'satu percobaan gagal, satu berhasil'
    );
  });
});

test('Skenario 13 · kamar tanpa smartlock ditolak sebelum menyentuh gateway', async (t) => {
  const { h, kiosk, booking } = await setupPaidBooking();
  t.after(() => h.close());

  // Kamar baru bertipe sama, tapi sengaja tanpa smartlock.
  const tanpaLock = h.store.createRoom({
    propertyId: h.store.getProperty(1).id,
    number: '199',
    priceDaily: 250000,
    roomType: 'standard',
  });

  const res = await kiosk.post('/api/customer/reception/check-in', {
    qr_token: booking.qr_token,
    room_id: tanpaLock.id,
  });

  await t.test('ditolak dengan pesan yang bisa ditindaklanjuti resepsionis', () => {
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'room_lock_missing');
    assert.match(res.body.error, /assign smartlock/i);
  });

  await t.test('gateway dan mailer tidak dipanggil sama sekali', () => {
    assert.deepEqual(h.mocks.gateway.pinWrites(), []);
    assert.deepEqual(
      h.mocks.mailer.outbox.filter((m) => m.type === 'room_pin'),
      []
    );
  });

  await t.test('booking tetap bisa check-in di kamar yang benar', async () => {
    const rooms = h.store.listRooms({ propertyId: 1 });
    const berlock = rooms.find((r) => r.number === '101');

    const ok = await kiosk.post('/api/customer/reception/check-in', {
      qr_token: booking.qr_token,
      room_id: berlock.id,
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});

test('Skenario 14 · SMTP mati tidak membatalkan check-in yang sudah masuk lock', async (t) => {
  const { h, kiosk, rooms, booking } = await setupPaidBooking();
  t.after(() => h.close());

  // Lock sudah menerima PIN; kalau email gagal setelahnya, membatalkan
  // check-in justru meninggalkan PIN aktif di pintu tanpa catatan.
  h.mocks.mailer.sendRoomPin = async () => {
    throw new Error('SMTP connection refused');
  };

  const res = await kiosk.post('/api/customer/reception/check-in', {
    qr_token: booking.qr_token,
    room_id: rooms[0].id,
  });

  await t.test('check-in tetap berhasil', () => {
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'checked_in');
  });

  await t.test('PIN tetap tercatat dan cocok dengan yang ada di lock', () => {
    const row = h.store.getBooking(booking.id);
    const write = h.mocks.gateway.pinWrites()[0];
    assert.equal(row.pin, write.args.password);
    assert.equal(row.status, 'checked_in');
  });

  await t.test('tamu tetap bisa mengambil PIN lewat kanal lain', async () => {
    const lookup = await kiosk.get(
      `/api/customer/reception/lookup?qr_token=${booking.qr_token}`
    );
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.data.status, 'checked_in');
  });
});

test('Skenario 15 · kegagalan SMTP saat pendaftaran dirambatkan ke tamu', async (t) => {
  const h = await startTestApp({ mailer: mockMailer({ failSend: true }) });
  const guest = makeClient(h.baseUrl);
  t.after(() => h.close());

  const res = await guest.post('/api/customer/register', {
    email: 'gagal@example.com',
    password: 'rahasia123',
    full_name: 'Tamu Gagal',
    phone: '0812',
  });

  await t.test('status 502 dengan kode yang menjelaskan sumber masalah', () => {
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'smtp_send_failed');
    assert.match(res.body.error, /SMTP timeout/);
  });

  await t.test('akun tetap dibuat sehingga kirim ulang bisa dilakukan', () => {
    const customer = h.store.getCustomerByEmail('gagal@example.com');
    assert.ok(customer, 'akun tersimpan meski email gagal');
    assert.ok(customer.email_verify_token, 'token verifikasi sudah diterbitkan');
    assert.equal(h.store.isCustomerEmailVerified(customer), false);
  });

  await t.test('kirim ulang berhasil begitu SMTP pulih', async () => {
    h.mocks.mailer.sendEmailVerification = async (args) => {
      h.mocks.mailer.outbox.push({ type: 'verify_email', ...args });
      return { ok: true, messageId: 'pulih-1' };
    };

    const ulang = await guest.post('/api/customer/resend-verification', {
      email: 'gagal@example.com',
    });
    assert.equal(ulang.status, 200, JSON.stringify(ulang.body));
    assert.ok(h.mocks.mailer.last('verify_email'));
  });
});

test('Skenario 16 · QR dan status booking divalidasi sebelum apa pun dieksekusi', async (t) => {
  const { h, kiosk, guest, rooms } = await setupPaidBooking();
  t.after(() => h.close());

  await t.test('QR tidak dikenal menghasilkan 404', async () => {
    const res = await kiosk.post('/api/customer/reception/check-in', {
      qr_token: 'token-palsu-123',
      room_id: rooms[0].id,
    });
    assert.equal(res.status, 404);
    assert.match(res.body.error, /QR booking tidak valid/i);
  });

  await t.test('qr_token kosong menghasilkan 400', async () => {
    const res = await kiosk.post('/api/customer/reception/check-in', {
      qr_token: '',
      room_id: rooms[0].id,
    });
    assert.equal(res.status, 400);
  });

  await t.test('token QR booking belum lunas disembunyikan dari respons API', async () => {
    const baru = await guest.post('/api/customer/bookings', {
      property: 'mstay-tebet',
      room_type: 'standard',
      check_in: ymd(CHECK_OUT + DAY_MS),
      check_out: ymd(CHECK_OUT + 3 * DAY_MS),
    });
    assert.equal(baru.status, 200, JSON.stringify(baru.body));
    assert.equal(baru.body.data.qr_token, null, 'tamu belum diberi token sebelum lunas');

    // Barisnya sudah punya token sejak dibuat; yang menahan adalah statusnya.
    const row = h.store.getBooking(baru.body.data.id);
    assert.ok(row.qr_token, 'token dibuat saat booking dibuat, hanya dimasker di respons');
    assert.equal(row.status, 'pending_payment');
  });

  await t.test('check-in dengan token booking belum lunas ditolak karena status', async () => {
    const pending = h.store
      .db.prepare("SELECT * FROM bookings WHERE status = 'pending_payment' LIMIT 1")
      .get();
    assert.ok(pending, 'ada booking pending untuk diuji');

    const res = await kiosk.post('/api/customer/reception/check-in', {
      qr_token: pending.qr_token,
      room_id: rooms[0].id,
    });

    assert.equal(res.status, 400);
    assert.match(res.body.error, /status booking harus paid/i);
    assert.match(res.body.error, /pending_payment/);
  });

  await t.test('gateway tidak tersentuh oleh semua percobaan gagal di atas', () => {
    assert.deepEqual(h.mocks.gateway.pinWrites(), []);
  });
});
