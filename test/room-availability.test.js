'use strict';

/**
 * Ketersediaan kamar — aturan yang menentukan kamar mana boleh dibooking.
 *
 * Database memakai SQLite `:memory:` lewat helper fixtures, jadi tidak ada
 * I/O disk dan tiap test mulai dari skema kosong.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { seedProperty, seedCustomer, DAY_MS } = require('./helpers/fixtures');

const CHECK_IN = Date.UTC(2026, 9, 1);
const CHECK_OUT = CHECK_IN + 2 * DAY_MS;

function bookRoom(store, propertyId, customerId, roomId, qrToken, range = {}) {
  return store.createBooking({
    propertyId,
    customerId,
    roomId,
    roomType: 'standard',
    checkInAt: range.checkInAt ?? CHECK_IN,
    checkOutAt: range.checkOutAt ?? CHECK_OUT,
    nights: 2,
    amount: 500000,
    qrToken,
  });
}

/** Bukti transfer diterima → QR terbit. Baru ini yang mengunci kamar. */
function holdRoom(store, propertyId, customerId, roomId, qrToken, range = {}) {
  const booking = bookRoom(store, propertyId, customerId, roomId, qrToken, range);
  return store.markBookingPaid(booking.id);
}

test('listAvailableRooms · happy path', async (t) => {
  await t.test('semua kamar kosong saat belum ada booking', () => {
    const { store, propertyId } = seedProperty({ rooms: 3 });
    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.deepEqual(free.map((r) => r.number).sort(), ['101', '102', '103']);
  });

  await t.test('kamar yang sudah dibooking tidak lagi muncul', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 2 });
    const cust = seedCustomer(store);
    holdRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.deepEqual(free.map((r) => r.number), ['102']);
  });

  await t.test('kamar kembali kosong untuk rentang tanggal yang berbeda', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const cust = seedCustomer(store);
    bookRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_OUT + DAY_MS,
      checkOutAt: CHECK_OUT + 3 * DAY_MS,
    });
    assert.deepEqual(free.map((r) => r.number), ['101']);
  });
});

test('listAvailableRooms · edge case', async (t) => {
  await t.test('booking back-to-back diizinkan (check-in tepat saat check-out)', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const cust = seedCustomer(store);
    bookRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_OUT,
      checkOutAt: CHECK_OUT + DAY_MS,
    });
    assert.deepEqual(
      free.map((r) => r.number),
      ['101'],
      'batas rentang bersifat setengah terbuka, jadi tidak dihitung bentrok'
    );
  });

  await t.test('overlap sebagian tetap memblokir kamar', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const cust = seedCustomer(store);
    holdRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN + DAY_MS,
      checkOutAt: CHECK_OUT + DAY_MS,
    });
    assert.deepEqual(free, []);
  });

  await t.test('kamar tanpa harga harian tidak pernah ditawarkan', () => {
    const { store, propertyId } = seedProperty({ rooms: 1 });
    store.createRoom({ propertyId, number: '999', roomType: 'standard' });

    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.deepEqual(free.map((r) => r.number), ['101']);
  });

  await t.test('booking yang dibatalkan membebaskan kembali kamarnya', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const cust = seedCustomer(store);
    const booking = bookRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    store.updateBooking(booking.id, {
      status: 'cancelled',
      cancelledBy: 'admin',
      cancelledAt: Date.now(),
    });

    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.deepEqual(free.map((r) => r.number), ['101']);
  });

  await t.test('filter roomType hanya mengembalikan tipe yang diminta', () => {
    const { store, propertyId } = seedProperty({ rooms: 1 });
    store.createRoom({
      propertyId,
      number: '201',
      priceDaily: 400000,
      roomType: 'deluxe',
    });

    const deluxe = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
      roomType: 'deluxe',
    });
    assert.deepEqual(deluxe.map((r) => r.number), ['201']);
  });
});

test('listAvailableRooms · error case', async (t) => {
  await t.test('parameter wajib yang hilang ditolak dengan status 400', () => {
    const { store, propertyId } = seedProperty({ rooms: 1 });
    assert.throws(
      () => store.listAvailableRooms({ propertyId }),
      (err) => err.status === 400 && /wajib/i.test(err.message)
    );
  });

  await t.test('check-out sebelum atau sama dengan check-in ditolak', () => {
    const { store, propertyId } = seedProperty({ rooms: 1 });
    assert.throws(
      () => store.listAvailableRooms({
        propertyId,
        checkInAt: CHECK_OUT,
        checkOutAt: CHECK_IN,
      }),
      (err) => err.status === 400
    );
    assert.throws(
      () => store.listAvailableRooms({
        propertyId,
        checkInAt: CHECK_IN,
        checkOutAt: CHECK_IN,
      }),
      (err) => err.status === 400
    );
  });

  await t.test('properti yang tidak ada menghasilkan daftar kosong, bukan error', () => {
    const { store } = seedProperty({ rooms: 1 });
    const free = store.listAvailableRooms({
      propertyId: 9999,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.deepEqual(free, []);
  });
});

test('listAvailableRoomTypes · diskon persen', async (t) => {
  const typesOf = (store, propertyId) =>
    store.listAvailableRoomTypes({ propertyId, checkInAt: CHECK_IN, checkOutAt: CHECK_OUT });

  await t.test('harga tipe = harga harian dipotong persen diskon', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1, priceDaily: 250000 });
    store.updateRoom(rooms[0].id, { discountPercent: 20 });

    const [tipe] = typesOf(store, propertyId);
    assert.equal(tipe.price_daily, 200000);
    assert.equal(tipe.price_normal, 250000);
    assert.equal(tipe.discount_percent, 20);
  });

  await t.test('hasil potongan dibulatkan ke rupiah terdekat', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1, priceDaily: 654545 });
    store.updateRoom(rooms[0].id, { discountPercent: 15 });

    const [tipe] = typesOf(store, propertyId);
    assert.equal(tipe.price_daily, 556363);
  });

  await t.test('tanpa diskon harga tetap sama dengan harga harian', () => {
    const { store, propertyId } = seedProperty({ rooms: 2, priceDaily: 250000 });
    const [tipe] = typesOf(store, propertyId);
    assert.equal(tipe.price_daily, 250000);
    assert.equal(tipe.discount_percent, 0);
    assert.equal(tipe.total_units, 2);
  });

  await t.test('kamar dengan harga setelah diskon termurah jadi harga tipe', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 2, priceDaily: 300000 });
    store.updateRoom(rooms[1].id, { priceDaily: 320000, discountPercent: 25 });

    const [tipe] = typesOf(store, propertyId);
    assert.equal(tipe.price_daily, 240000);
    assert.equal(tipe.price_normal, 320000);
  });

  await t.test('diskon 100%, negatif, atau pecahan ditolak', () => {
    const { store, rooms } = seedProperty({ rooms: 1, priceDaily: 250000 });
    for (const bad of [100, -5, 12.5, 'abc']) {
      assert.throws(
        () => store.updateRoom(rooms[0].id, { discountPercent: bad }),
        (err) => err.status === 400 && /diskon/i.test(err.message),
        `nilai ${bad} harus ditolak`
      );
    }
  });

  await t.test('pesanan yang belum unggah bukti tidak mengurangi kuota', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const cust = seedCustomer(store);
    bookRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    const [tipe] = typesOf(store, propertyId);
    assert.equal(tipe.available, 1);
    assert.equal(tipe.status, 'available');
  });

  await t.test('tipe yang kuotanya habis tetap muncul dengan status booked', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const cust = seedCustomer(store);
    holdRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    const [tipe] = typesOf(store, propertyId);
    assert.equal(tipe.type, 'standard');
    assert.equal(tipe.available, 0);
    assert.equal(tipe.total_units, 1);
    assert.equal(tipe.status, 'booked');
  });

  await t.test('tipe yang masih ada kuota berstatus available dan diurutkan di atas yang booked', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1, priceDaily: 200000 });
    store.createRoom({
      propertyId,
      number: '201',
      priceDaily: 400000,
      roomType: 'deluxe',
    });
    const cust = seedCustomer(store);
    holdRoom(store, propertyId, cust.id, rooms[0].id, 'tok-1');

    const types = typesOf(store, propertyId);
    assert.deepEqual(types.map((t) => t.type), ['deluxe', 'standard']);
    assert.equal(types[0].status, 'available');
    assert.equal(types[0].available, 1);
    assert.equal(types[1].status, 'booked');
    assert.equal(types[1].available, 0);
  });

  await t.test('mengosongkan diskon mengembalikan harga normal', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1, priceDaily: 250000 });
    store.updateRoom(rooms[0].id, { discountPercent: 30 });
    store.updateRoom(rooms[0].id, { discountPercent: '' });

    const [tipe] = typesOf(store, propertyId);
    assert.equal(tipe.price_daily, 250000);
  });
});

test('assignBookingRoom · penjaga double-booking', async (t) => {
  await t.test('menolak kamar yang sudah terisi pada rentang yang sama', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const tamuA = seedCustomer(store, { email: 'a@example.com' });
    const tamuB = seedCustomer(store, { email: 'b@example.com' });

    holdRoom(store, propertyId, tamuA.id, rooms[0].id, 'tok-a');
    const pending = bookRoom(store, propertyId, tamuB.id, null, 'tok-b');

    assert.throws(
      () => store.assignBookingRoom(pending.id, rooms[0].id),
      (err) => err.status === 409 && /tidak tersedia/i.test(err.message)
    );
  });

  await t.test('menerima kamar yang benar-benar kosong', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 2 });
    const tamuA = seedCustomer(store, { email: 'a@example.com' });
    const tamuB = seedCustomer(store, { email: 'b@example.com' });

    bookRoom(store, propertyId, tamuA.id, rooms[0].id, 'tok-a');
    const pending = bookRoom(store, propertyId, tamuB.id, null, 'tok-b');

    const assigned = store.assignBookingRoom(pending.id, rooms[1].id);
    assert.equal(assigned.room_id, rooms[1].id);
  });

  await t.test('menetapkan ulang kamar yang sama ke booking itu sendiri tidak ditolak', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
    const cust = seedCustomer(store);
    const booking = bookRoom(store, propertyId, cust.id, rooms[0].id, 'tok-a');

    const again = store.assignBookingRoom(booking.id, rooms[0].id);
    assert.equal(again.room_id, rooms[0].id);
  });

  await t.test('kamar nonaktif tidak bisa dipesan customer dan tidak bisa disewa baru', () => {
    const { store, propertyId, rooms } = seedProperty({ rooms: 2, priceDaily: 250000 });
    store.updateRoom(rooms[0].id, { bookable: 0 });

    const free = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.deepEqual(free.map((r) => r.number), ['102']);

    const [tipe] = store.listAvailableRoomTypes({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.equal(tipe.total_units, 2);
    assert.equal(tipe.available, 1);
    assert.equal(tipe.maintenance, 1);
    assert.equal(tipe.status, 'available');

    store.updateRoom(rooms[1].id, { bookable: 0 });
    const allOff = store.listAvailableRoomTypes({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.equal(allOff.length, 1);
    assert.equal(allOff[0].status, 'maintenance');
    assert.equal(allOff[0].available, 0);
    assert.equal(allOff[0].maintenance, 2);
    store.updateRoom(rooms[1].id, { bookable: 1 });

    const cust = seedCustomer(store);
    const pending = bookRoom(store, propertyId, cust.id, null, 'tok-off');
    assert.throws(
      () => store.assignBookingRoom(pending.id, rooms[0].id),
      (err) => err.status === 409
    );

    const tenant = store.createTenant({ fullName: 'Penyewa Uji' });
    const start = Math.floor(CHECK_IN / 1000);
    const end = Math.floor(CHECK_OUT / 1000);
    assert.throws(
      () => store.createRental({
        tenantId: tenant.id,
        roomId: rooms[0].id,
        startAt: start,
        endAt: end,
      }),
      (err) => err.status === 409 && err.code === 'room_inactive'
    );

    store.updateRoom(rooms[0].id, { bookable: 1 });
    const back = store.listAvailableRooms({
      propertyId,
      checkInAt: CHECK_IN,
      checkOutAt: CHECK_OUT,
    });
    assert.deepEqual(back.map((r) => r.number).sort(), ['101', '102']);
  });

  await t.test(
    'createBooking sendiri belum punya penjaga ketersediaan (temuan H1)',
    { todo: 'Tambahkan cek + transaksi di createBooking sebagai defense-in-depth' },
    () => {
      const { store, propertyId, rooms } = seedProperty({ rooms: 1 });
      const tamuA = seedCustomer(store, { email: 'a@example.com' });
      const tamuB = seedCustomer(store, { email: 'b@example.com' });

      bookRoom(store, propertyId, tamuA.id, rooms[0].id, 'tok-a');
      assert.throws(() => bookRoom(store, propertyId, tamuB.id, rooms[0].id, 'tok-b'));
    }
  );
});
