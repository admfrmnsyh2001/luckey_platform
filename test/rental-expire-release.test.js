'use strict';

/**
 * Regression: expire/vacate satu sewa tidak boleh checkout booking lain
 * milik tenant yang sama kalau masa inapnya masih jalan.
 *
 * Bug 15 Nov 2026: auto-expire #191/#192 ikut menutup #178–#181.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { seedProperty, seedCustomer, DAY_MS } = require('./helpers/fixtures');

function ymdMs(y, m, d) {
  return Date.UTC(y, m - 1, d);
}

function withFakeNow(ms, fn) {
  const realNow = Date.now;
  Date.now = () => ms;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

test('expirePastDueRentals tidak menyapu booking tenant yang masih aktif', () => {
  const { store, propertyId, rooms } = seedProperty({
    rooms: 2,
    roomType: 'standard',
  });
  const customer = seedCustomer(store, { email: 'mstay-test@example.com' });
  const tenant = store.ensureTenantFromCustomer(customer.id);

  const shortIn = ymdMs(2026, 11, 14);
  const shortOut = ymdMs(2026, 11, 15);
  const longIn = ymdMs(2026, 11, 12);
  const longOut = ymdMs(2026, 11, 16);

  // Setup saat short stay masih berjalan (14 Nov siang).
  const duringShort = shortIn + 12 * 3600 * 1000;
  let short;
  let longStay;
  let shortRentalId;

  withFakeNow(duringShort, () => {
    short = store.createBooking({
      propertyId,
      customerId: customer.id,
      roomId: rooms[0].id,
      roomType: 'standard',
      checkInAt: shortIn,
      checkOutAt: shortOut,
      nights: 1,
      amount: 100000,
      qrToken: crypto.randomBytes(12).toString('hex'),
    });
    store.updateBooking(short.id, {
      status: 'checked_in',
      tenantId: tenant.id,
      paidAt: shortIn,
      checkedInAt: shortIn,
    });

    longStay = store.createBooking({
      propertyId,
      customerId: customer.id,
      roomId: rooms[1].id,
      roomType: 'standard',
      checkInAt: longIn,
      checkOutAt: longOut,
      nights: 4,
      amount: 400000,
      qrToken: crypto.randomBytes(12).toString('hex'),
    });
    store.updateBooking(longStay.id, {
      status: 'checked_in',
      tenantId: tenant.id,
      paidAt: longIn,
      checkedInAt: longIn,
    });

    shortRentalId = store.createRental({
      tenantId: tenant.id,
      roomId: rooms[0].id,
      startAt: Math.floor(shortIn / 1000),
      endAt: Math.floor(shortOut / 1000),
      notes: `Booking Luckey #${short.id}`,
      billingScheme: 'daily',
      allowMultipleRooms: true,
    }).id;

    store.createRental({
      tenantId: tenant.id,
      roomId: rooms[1].id,
      startAt: Math.floor(longIn / 1000),
      endAt: Math.floor(longOut / 1000),
      notes: `Booking Luckey #${longStay.id}`,
      billingScheme: 'daily',
      allowMultipleRooms: true,
    });
  });

  // Tepat setelah short stay berakhir — long stay masih jalan.
  withFakeNow(shortOut + 47_000, () => {
    const closed = store.expirePastDueRentals();
    assert.ok(closed.includes(shortRentalId), 'sewa pendek harus expired');
  });

  assert.equal(store.getBooking(short.id).status, 'checked_out');
  assert.equal(
    store.getBooking(longStay.id).status,
    'checked_in',
    'booking panjang milik tenant sama tidak boleh ikut checkout'
  );

  const longRental = store.db
    .prepare(`SELECT status FROM rentals WHERE notes = ?`)
    .get(`Booking Luckey #${longStay.id}`);
  assert.equal(longRental.status, 'active');
});

test('releaseBookingsForVacatedRental masih menutup booking yang check_out-nya sudah lewat', () => {
  const { store, propertyId, rooms } = seedProperty({ rooms: 2 });
  const customer = seedCustomer(store, { email: 'due@example.com' });
  const tenant = store.ensureTenantFromCustomer(customer.id);

  const endA = ymdMs(2026, 11, 15);
  const endB = ymdMs(2026, 11, 15);

  const a = store.createBooking({
    propertyId,
    customerId: customer.id,
    roomId: rooms[0].id,
    roomType: 'standard',
    checkInAt: endA - DAY_MS,
    checkOutAt: endA,
    nights: 1,
    amount: 100000,
    qrToken: crypto.randomBytes(12).toString('hex'),
  });
  store.updateBooking(a.id, {
    status: 'checked_in',
    tenantId: tenant.id,
    paidAt: endA - DAY_MS,
    checkedInAt: endA - DAY_MS,
  });

  const b = store.createBooking({
    propertyId,
    customerId: customer.id,
    roomId: rooms[1].id,
    roomType: 'standard',
    checkInAt: endB - DAY_MS,
    checkOutAt: endB,
    nights: 1,
    amount: 100000,
    qrToken: crypto.randomBytes(12).toString('hex'),
  });
  store.updateBooking(b.id, {
    status: 'checked_in',
    tenantId: tenant.id,
    paidAt: endB - DAY_MS,
    checkedInAt: endB - DAY_MS,
  });

  store.releaseBookingsForVacatedRental({
    id: 99,
    room_id: rooms[0].id,
    tenant_id: tenant.id,
    end_at: Math.floor(endA / 1000),
    notes: `Booking Luckey #${a.id}`,
  });

  assert.equal(store.getBooking(a.id).status, 'checked_out');
  assert.equal(store.getBooking(b.id).status, 'checked_out');
});
