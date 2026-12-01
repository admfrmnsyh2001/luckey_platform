'use strict';

require('dotenv').config();
const path = require('node:path');
const Database = require('better-sqlite3');
const QRCode = require('qrcode');
const { createMailer } = require('../src/mail');
const { loadCredentials, toClientShape } = require('../../luckey/src/settings');

async function main() {
  const bookingId = Number(process.argv[2] || 10);
  const db = new Database(path.join(__dirname, '..', 'data', 'luckey.db'));
  const storeStub = {
    getSettingsByPrefix(prefix) {
      const rows = db
        .prepare('SELECT key, value, updated_at FROM app_settings WHERE key LIKE ?')
        .all(prefix + '%');
      const values = {};
      let updated_at = null;
      for (const r of rows) {
        values[r.key.slice(prefix.length)] = r.value;
        if (!updated_at || r.updated_at > updated_at) updated_at = r.updated_at;
      }
      return { values, updated_at };
    },
  };

  const smtp = loadCredentials(storeStub, process.env, 'smtp').values;
  const mailer = createMailer(toClientShape(smtp));

  const booking = db
    .prepare(
      `SELECT b.*, p.name AS property_name,
              c.full_name AS guest_name, c.email AS guest_email
         FROM bookings b
         JOIN properties p ON p.id = b.property_id
         JOIN customers c ON c.id = b.customer_id
        WHERE b.id = ?`
    )
    .get(bookingId);

  if (!booking) throw new Error(`Booking #${bookingId} tidak ditemukan`);
  if (!booking.qr_token) throw new Error(`Booking #${bookingId} belum punya qr_token`);
  if (!booking.guest_email) throw new Error(`Booking #${bookingId} tanpa email tamu`);

  console.log({
    id: booking.id,
    status: booking.status,
    email: booking.guest_email,
    property: booking.property_name,
  });

  const png = await QRCode.toBuffer(booking.qr_token, {
    type: 'png',
    width: 320,
    margin: 2,
  });
  const result = await mailer.sendBookingQr({
    to: booking.guest_email,
    guestName: booking.guest_name,
    propertyName: booking.property_name,
    booking,
    qrPngBuffer: png,
  });
  console.log(result);
  if (!result.ok) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
