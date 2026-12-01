'use strict';

/**
 * Konfigurasi pembayaran dan notifikasi email.
 *
 * Seluruh dependensi eksternal diganti stub: `store` diwakili objek pengaturan
 * palsu (tanpa SQLite), `env` diberikan eksplisit sehingga tidak bergantung
 * pada .env mesin yang menjalankan test, dan `mailer` merekam panggilan tanpa
 * menyentuh SMTP.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getBankTransferConfig,
  isBankTransferConfigured,
  paymentInstructionsForBooking,
  sendBookingPaidQrEmail,
} = require('../src/bank-transfer');
const { stubSettingsStore, stubMailer } = require('./helpers/fixtures');

const EMPTY_ENV = {};

test('getBankTransferConfig · happy path', async (t) => {
  await t.test('membaca rekening dari pengaturan database', () => {
    const store = stubSettingsStore({
      'bank_transfer.bank_name': 'BNI',
      'bank_transfer.account_number': '123456',
      'bank_transfer.account_holder': 'PT M-STAY',
    });

    const cfg = getBankTransferConfig(store, EMPTY_ENV);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.method, 'bank_transfer');
    assert.equal(cfg.bank_name, 'BNI');
    assert.equal(cfg.account_number, '123456');
    assert.equal(cfg.account_holder, 'PT M-STAY');
  });

  await t.test('jatuh ke environment saat database belum diisi', () => {
    const cfg = getBankTransferConfig(stubSettingsStore({}), {
      MSTAY_BANK_NAME: 'Mandiri',
      MSTAY_BANK_ACCOUNT: '999',
    });

    assert.equal(cfg.bank_name, 'Mandiri');
    assert.equal(cfg.account_number, '999');
    assert.equal(cfg.account_holder, 'M-STAY', 'default pemegang rekening');
  });

  await t.test('database menang atas environment', () => {
    const store = stubSettingsStore({ 'bank_transfer.bank_name': 'BNI' });
    const cfg = getBankTransferConfig(store, { MSTAY_BANK_NAME: 'Mandiri' });
    assert.equal(cfg.bank_name, 'BNI');
  });
});

test('getBankTransferConfig · edge case', async (t) => {
  await t.test('beberapa ejaan nilai "mati" semuanya menonaktifkan', () => {
    for (const nilai of ['false', 'FALSE', '0', 'off', 'Off']) {
      const cfg = getBankTransferConfig(
        stubSettingsStore({ 'bank_transfer.enabled': nilai }),
        EMPTY_ENV
      );
      assert.equal(cfg.enabled, false, `"${nilai}" seharusnya menonaktifkan`);
      assert.equal(cfg.method, 'midtrans', 'metode beralih ke Midtrans');
    }
  });

  await t.test('string kosong pada enabled dianggap aktif', () => {
    const cfg = getBankTransferConfig(
      stubSettingsStore({ 'bank_transfer.enabled': '' }),
      EMPTY_ENV
    );
    assert.equal(cfg.enabled, true);
  });

  await t.test('nama bank kosong jatuh ke default BCA', () => {
    const cfg = getBankTransferConfig(
      stubSettingsStore({ 'bank_transfer.bank_name': '   ' }),
      EMPTY_ENV
    );
    assert.equal(cfg.bank_name, 'BCA');
  });

  await t.test('spasi di sekitar nomor rekening dipangkas', () => {
    const cfg = getBankTransferConfig(
      stubSettingsStore({ 'bank_transfer.account_number': '  123456  ' }),
      EMPTY_ENV
    );
    assert.equal(cfg.account_number, '123456');
  });
});

test('getBankTransferConfig · error case', async (t) => {
  await t.test('store null tidak melempar, hanya jatuh ke environment', () => {
    assert.doesNotThrow(() => getBankTransferConfig(null, { MSTAY_BANK_NAME: 'BRI' }));
    assert.equal(getBankTransferConfig(null, { MSTAY_BANK_NAME: 'BRI' }).bank_name, 'BRI');
  });

  await t.test('store yang melempar saat dibaca tidak menjatuhkan konfigurasi', () => {
    const storeRusak = {
      getSetting() {
        throw new Error('database terkunci');
      },
      getSettingsByPrefix() {
        throw new Error('database terkunci');
      },
    };

    assert.doesNotThrow(() => getBankTransferConfig(storeRusak, EMPTY_ENV));
    assert.equal(getBankTransferConfig(storeRusak, EMPTY_ENV).bank_name, 'BCA');
  });

  await t.test('konfigurasi tanpa nomor rekening dianggap belum siap', () => {
    assert.equal(isBankTransferConfigured(getBankTransferConfig(stubSettingsStore({}), EMPTY_ENV)), false);
    assert.equal(isBankTransferConfigured(null), false);
    assert.equal(isBankTransferConfigured(undefined), false);
  });
});

test('paymentInstructionsForBooking', async (t) => {
  const cfg = getBankTransferConfig(
    stubSettingsStore({
      'bank_transfer.bank_name': 'BNI',
      'bank_transfer.account_number': '123456',
    }),
    EMPTY_ENV
  );

  await t.test('berita transfer memakai pola MSTAY-<id booking>', () => {
    const out = paymentInstructionsForBooking(cfg, { id: 42, amount: 500000 });
    assert.equal(out.transfer_note, 'MSTAY-42');
    assert.equal(out.amount, 500000);
    assert.equal(out.bank_name, 'BNI');
  });

  await t.test('nominal non-numerik jatuh ke nol, bukan NaN', () => {
    const out = paymentInstructionsForBooking(cfg, { id: 43, amount: 'gratis' });
    assert.equal(out.amount, 0);
  });

  await t.test('booking tanpa amount tetap menghasilkan instruksi lengkap', () => {
    const out = paymentInstructionsForBooking(cfg, { id: 44 });
    assert.equal(out.amount, 0);
    assert.equal(out.account_number, '123456');
    assert.equal(typeof out.instructions, 'string');
  });
});

test('sendBookingPaidQrEmail · mailer di-mock', async (t) => {
  const booking = {
    id: 7,
    qr_token: 'token-abc',
    guest_email: 'tamu@example.com',
    guest_name: 'Tamu Uji',
    property_name: 'M-STAY Test',
  };

  await t.test('mengirim QR ke email tamu lewat mailer', async () => {
    const mailer = stubMailer();
    const res = await sendBookingPaidQrEmail(mailer, booking);

    assert.equal(res.ok, true);
    assert.equal(mailer.calls.length, 1);
    assert.equal(mailer.calls[0].method, 'sendBookingQr');
    assert.equal(mailer.calls[0].args.to, 'tamu@example.com');
    assert.equal(Buffer.isBuffer(mailer.calls[0].args.qrPngBuffer), true, 'QR dirender jadi PNG');
  });

  await t.test('kegagalan SMTP diteruskan sebagai hasil, bukan lemparan', async () => {
    const mailer = stubMailer({ fail: true });
    const res = await sendBookingPaidQrEmail(mailer, booking);

    assert.equal(res.ok, false);
    assert.equal(res.error, 'SMTP ditolak');
  });

  await t.test('booking tanpa email tamu tidak memanggil mailer sama sekali', async () => {
    const mailer = stubMailer();
    const res = await sendBookingPaidQrEmail(mailer, { ...booking, guest_email: null });

    assert.equal(res.ok, false);
    assert.match(res.error, /email/i);
    assert.equal(mailer.calls.length, 0, 'tidak boleh ada percobaan kirim');
  });

  await t.test('booking tanpa qr_token ditolak sebelum render QR', async () => {
    const mailer = stubMailer();
    const res = await sendBookingPaidQrEmail(mailer, { ...booking, qr_token: null });

    assert.equal(res.ok, false);
    assert.match(res.error, /qr_token/i);
    assert.equal(mailer.calls.length, 0);
  });

  await t.test('mailer tidak tersedia ditangani tanpa melempar', async () => {
    assert.deepEqual(await sendBookingPaidQrEmail(null, booking), {
      ok: false,
      error: 'mailer tidak tersedia',
    });
    assert.deepEqual(await sendBookingPaidQrEmail({}, booking), {
      ok: false,
      error: 'mailer tidak tersedia',
    });
  });
});
