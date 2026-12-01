'use strict';

/**
 * Fixture bersama untuk unit test.
 *
 * Store dibuka dengan SQLite `:memory:` sehingga setiap test punya database
 * bersih yang hilang begitu proses selesai — tidak ada I/O ke disk dan tidak
 * ada kebocoran state antar test. Dependensi yang benar-benar eksternal
 * (SMTP, gateway smartlock, HTTP) diganti stub di bawah.
 */

const { Store } = require('../../src/db');

const DAY_SEC = 86400;
const DAY_MS = 86400000;

/** Store in-memory berisi satu properti tanpa kamar. */
function freshStore() {
  return new Store(':memory:');
}

/**
 * Properti + sejumlah kamar harian siap-booking.
 * @returns {{ store: import('../../src/db').Store, propertyId: number, rooms: any[] }}
 */
function seedProperty({ rooms = 1, priceDaily = 250000, roomType = 'standard' } = {}) {
  const store = freshStore();
  const property = store.createProperty({ name: 'M-STAY Test', address: 'Jl. Test 1' });
  const created = [];
  for (let i = 0; i < rooms; i += 1) {
    created.push(
      store.createRoom({
        propertyId: property.id,
        number: String(101 + i),
        priceDaily,
        roomType,
      })
    );
  }
  return { store, propertyId: property.id, rooms: created };
}

/** Customer minimal supaya createBooking punya pemilik yang valid. */
function seedCustomer(store, { email = 'tamu@example.com' } = {}) {
  return store.createCustomer({
    email,
    passwordHash: 'salt:hash',
    fullName: 'Tamu Uji',
  });
}

/**
 * Objek rental berbentuk baris hasil join (seperti yang dikembalikan
 * store.getRental) — dipakai computeBilling yang menerima plain object.
 */
function rentalRow(overrides = {}) {
  const startAt = Math.floor(Date.UTC(2026, 0, 1) / 1000);
  return {
    id: 1,
    tenant_id: 10,
    tenant_name: 'Penyewa Uji',
    tenant_phone: '08123456789',
    room_id: 20,
    room_number: '101',
    room_name: null,
    property_name: 'M-STAY Test',
    start_at: startAt,
    end_at: startAt + 365 * DAY_SEC,
    status: 'active',
    billing_scheme: null,
    billing_extra_periods: 0,
    room_price_daily: null,
    room_price_monthly: 1500000,
    room_price_yearly: null,
    ...overrides,
  };
}

/** Mailer palsu yang merekam panggilan, tanpa menyentuh SMTP. */
function stubMailer({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async sendBookingQr(args) {
      calls.push({ method: 'sendBookingQr', args });
      if (fail) return { ok: false, error: 'SMTP ditolak' };
      return { ok: true, messageId: 'stub-1' };
    },
    async sendRoomPin(args) {
      calls.push({ method: 'sendRoomPin', args });
      if (fail) return { ok: false, error: 'SMTP ditolak' };
      return { ok: true, messageId: 'stub-2' };
    },
  };
}

/** Store palsu untuk modul yang hanya butuh getSetting / getSettingsByPrefix. */
function stubSettingsStore(values = {}) {
  return {
    getSetting(key) {
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
    },
    getSettingsByPrefix(prefix) {
      const out = {};
      for (const [k, v] of Object.entries(values)) {
        if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
      }
      return { values: out, updated_at: null };
    },
  };
}

module.exports = {
  DAY_SEC,
  DAY_MS,
  freshStore,
  seedProperty,
  seedCustomer,
  rentalRow,
  stubMailer,
  stubSettingsStore,
};
