'use strict';

/**
 * Pindah kamar setelah check-in: PIN baru ditulis ke lock tujuan dulu,
 * baru booking, sewa, dan email ikut pindah. Gagal tulis PIN tidak memindahkan tamu.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestApp,
  makeClient,
  seedInventory,
  registerVerifiedGuest,
  payBookingWithProof,
} = require('../helpers/app');

const DAY_MS = 86400000;
const CHECK_IN = Date.UTC(2026, 10, 2);
const CHECK_OUT = CHECK_IN + 2 * DAY_MS;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

async function checkedInStay(h) {
  const guest = makeClient(h.baseUrl);
  const kiosk = makeClient(h.baseUrl);
  const { rooms, property } = seedInventory(h.store, { rooms: 2 });
  await registerVerifiedGuest(h, guest);
  const created = await guest.post('/api/customer/bookings', {
    property: 'mstay-tebet',
    room_type: 'standard',
    check_in: ymd(CHECK_IN),
    check_out: ymd(CHECK_OUT),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const paid = await payBookingWithProof(h, guest, created.body.data.id, 'lunas');
  const checkin = await kiosk.post('/api/customer/reception/check-in', {
    qr_token: paid.qr_token,
    room_id: rooms[0].id,
  });
  assert.equal(checkin.status, 200, JSON.stringify(checkin.body));
  return { guest, kiosk, rooms, property, booking: checkin.body.data, qr: paid.qr_token };
}

test('pindah kamar setelah check-in', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  const stay = await checkedInStay(h);

  await t.test('menulis PIN ke kamar baru, memindahkan sewa, dan mengirim email', async () => {
    const res = await stay.kiosk.post('/api/customer/reception/move-room', {
      qr_token: stay.qr,
      room_id: stay.rooms[1].id,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.room_number, '102');
    assert.equal(res.body.data.status, 'checked_in');

    const row = h.store.getBooking(stay.booking.id);
    assert.equal(row.room_id, stay.rooms[1].id);
    assert.equal(row.pin, '246810');
    assert.equal(row.pin_device_id, 'lock-102');

    const rental = h.store.db
      .prepare('SELECT * FROM rentals WHERE notes = ?')
      .get(`Booking Luckey #${stay.booking.id}`);
    assert.equal(rental.room_id, stay.rooms[1].id);
    assert.equal(rental.pin, '246810');
    assert.equal(rental.pin_device_id, 'lock-102');

    const writes = h.mocks.gateway.pinWrites();
    assert.equal(writes.length, 2);
    assert.equal(writes[1].args.deviceId, 'lock-102');
    assert.equal(writes[1].args.password, '246810');

    const revoked = h.mocks.gateway.calls.filter((c) => c.method === 'deleteSingleTempPassword');
    assert.equal(revoked.length, 1);
    assert.equal(revoked[0].deviceId, 'lock-101');

    const mail = h.mocks.mailer.last('room_move');
    assert.ok(mail);
    assert.equal(mail.to, 'tamu@example.com');
    assert.equal(mail.previousRoomNumber, '101');
    assert.equal(mail.roomNumber, '102');
    assert.equal(mail.pin, '246810');
    assert.equal(mail.booking.room_number, '102');
  });

  await t.test('menolak kamar dengan tipe berbeda', async () => {
    const deluxe = h.store.createRoom({
      propertyId: stay.property.id,
      number: '201',
      priceDaily: 400000,
      roomType: 'deluxe',
    });
    h.store.registerSmartlock({
      deviceId: 'lock-201',
      platform: 'ttlock-ble-mqtt',
      name: 'Lock 201',
    });
    h.store.assignSmartlock('lock-201', deluxe.id);

    const res = await stay.kiosk.post('/api/customer/reception/move-room', {
      qr_token: stay.qr,
      room_id: deluxe.id,
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'room_type_mismatch');
    assert.equal(h.store.getBooking(stay.booking.id).room_id, stay.rooms[1].id);
  });
});

test('gagal tulis PIN tidak memindahkan tamu', async (t) => {
  const h = await startTestApp();
  t.after(() => h.close());
  const stay = await checkedInStay(h);
  h.mocks.gateway.failCreate = 'lock offline';

  const res = await stay.kiosk.post('/api/customer/reception/move-room', {
    qr_token: stay.qr,
    room_id: stay.rooms[1].id,
  });
  assert.equal(res.status, 502);
  assert.equal(res.body.code, 'lock_pin_failed');

  const row = h.store.getBooking(stay.booking.id);
  assert.equal(row.room_id, stay.rooms[0].id);
  assert.equal(row.pin_device_id, 'lock-101');
  assert.equal(h.mocks.mailer.last('room_move'), null);

  const rental = h.store.db
    .prepare('SELECT room_id FROM rentals WHERE notes = ?')
    .get(`Booking Luckey #${stay.booking.id}`);
  assert.equal(rental.room_id, stay.rooms[0].id);
});
