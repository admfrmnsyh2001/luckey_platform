'use strict';

const { loadCredentials } = require('./settings');

/**
 * Instruksi transfer bank M-STAY (pengganti Midtrans sementara).
 * Sumber: SQLite Pengaturan (bank_transfer.*) lalu .env.
 */
function getBankTransferConfig(store, env = process.env) {
  let values = {};
  try {
    values = loadCredentials(store, env, 'bank_transfer').values || {};
  } catch {
    values = {
      bank_name: env.MSTAY_BANK_NAME || '',
      account_number: env.MSTAY_BANK_ACCOUNT || '',
      account_holder: env.MSTAY_BANK_HOLDER || '',
      enabled: env.PAYMENT_BANK_TRANSFER || 'true',
    };
  }

  const enabledRaw = String(
    values.enabled != null && values.enabled !== ''
      ? values.enabled
      : env.PAYMENT_BANK_TRANSFER || 'true'
  ).toLowerCase();
  const enabled = enabledRaw !== 'false' && enabledRaw !== '0' && enabledRaw !== 'off';

  return {
    enabled,
    method: enabled ? 'bank_transfer' : 'midtrans',
    bank_name: String(values.bank_name || env.MSTAY_BANK_NAME || 'BCA').trim() || 'BCA',
    account_number: String(
      values.account_number || env.MSTAY_BANK_ACCOUNT || ''
    ).trim(),
    account_holder: String(
      values.account_holder || env.MSTAY_BANK_HOLDER || 'M-STAY'
    ).trim() || 'M-STAY',
  };
}

function isBankTransferConfigured(cfg) {
  return Boolean(cfg && cfg.enabled && cfg.account_number);
}

function paymentInstructionsForBooking(cfg, booking) {
  const amount = Number(booking.amount) || 0;
  const bookingId = booking.id;
  return {
    method: 'bank_transfer',
    amount,
    booking_id: bookingId,
    bank_name: cfg.bank_name,
    account_number: cfg.account_number,
    account_holder: cfg.account_holder,
    transfer_note: `MSTAY-${bookingId}`,
    instructions:
      'Transfer sesuai nominal tepat, lalu isi berita transfer dengan kode di atas. Admin akan konfirmasi pembayaran Anda.',
  };
}

async function sendBookingPaidQrEmail(mailer, booking) {
  if (!mailer || typeof mailer.sendBookingQr !== 'function') {
    return { ok: false, error: 'mailer tidak tersedia' };
  }
  if (!booking || !booking.qr_token) {
    return { ok: false, error: 'booking tanpa qr_token' };
  }
  const to = booking.guest_email;
  if (!to) return { ok: false, error: 'booking tanpa email tamu' };
  const QRCode = require('qrcode');
  const png = await QRCode.toBuffer(booking.qr_token, {
    type: 'png',
    width: 320,
    margin: 2,
  });
  return mailer.sendBookingQr({
    to,
    guestName: booking.guest_name,
    propertyName: booking.property_name,
    booking,
    qrPngBuffer: png,
  });
}

module.exports = {
  getBankTransferConfig,
  isBankTransferConfigured,
  paymentInstructionsForBooking,
  sendBookingPaidQrEmail,
};
