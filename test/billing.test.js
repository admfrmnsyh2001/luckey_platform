'use strict';

/**
 * computeBilling — penagihan sewa berbasis periode.
 *
 * Fungsi ini membaca Date.now() untuk menentukan periode berjalan, jadi
 * seluruh test membekukan jam ke 15 Januari 2026 lewat mock timer bawaan
 * node:test. Tanpa itu hasilnya berubah setiap hari.
 *
 * Sewa acuan: mulai 1 Januari 2026, durasi 365 hari, harga bulanan
 * Rp1.500.000. Jam beku jatuh di dalam periode pertama (1 Jan - 1 Feb).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { computeBilling } = require('../src/routes');
const { rentalRow, DAY_SEC } = require('./helpers/fixtures');

const FROZEN_NOW = Date.UTC(2026, 0, 15);
const MONTHLY = 1500000;

function freeze(t) {
  t.mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
}

test('computeBilling · happy path', async (t) => {
  await t.test('memilih skema bulanan dan menghitung tagihan periode berjalan', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), 0);

    assert.equal(out.active_scheme, 'monthly');
    assert.equal(out.payment_status, 'unpaid');
    assert.equal(out.current_period_index, 0);
    assert.equal(
      out.periods.length,
      2,
      'UI selalu menampilkan periode berjalan plus satu periode ke depan'
    );
    assert.equal(out.total, 2 * MONTHLY);
    assert.equal(out.outstanding, 2 * MONTHLY);
  });

  await t.test('pembayaran satu periode melunasi periode berjalan', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), MONTHLY);

    assert.equal(out.payment_status, 'paid');
    assert.equal(out.current_period_paid, true);
    assert.equal(out.paid_through_index, 0);
    assert.equal(out.outstanding, MONTHLY, 'periode berikutnya masih terutang');
  });

  await t.test('pembayaran dialokasikan berurutan ke periode selanjutnya', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), 2 * MONTHLY);

    assert.equal(out.paid_through_index, 1);
    assert.equal(out.outstanding, 0);
    assert.equal(out.periods[0].status, 'paid');
    assert.equal(out.periods[1].status, 'paid');
  });

  await t.test('menerima array pembayaran, bukan hanya total', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), [
      { id: 1, amount: MONTHLY, paid_at: Date.UTC(2026, 0, 5) },
      { id: 2, amount: MONTHLY, paid_at: Date.UTC(2026, 0, 6) },
    ]);

    assert.equal(out.total_paid, 2 * MONTHLY);
    assert.equal(out.paid_through_index, 1);
    assert.equal(out.payments.length, 2);
  });
});

test('computeBilling · pemilihan skema', async (t) => {
  await t.test('skema terbesar yang memenuhi syarat menang', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow({ room_price_daily: 100000 }), 0);
    assert.equal(out.active_scheme, 'monthly', 'bulanan mengalahkan harian untuk sewa 365 hari');
  });

  await t.test('sewa lebih pendek dari 30 hari hanya memenuhi syarat harian', (tt) => {
    freeze(tt);
    const base = rentalRow();
    const out = computeBilling(
      { ...base, end_at: base.start_at + 10 * DAY_SEC, room_price_daily: 100000 },
      0
    );

    assert.equal(out.active_scheme, 'daily');
    assert.deepEqual(
      out.schemes.filter((s) => s.eligible).map((s) => s.period),
      ['daily']
    );
  });

  await t.test('override eksplisit mengalahkan pilihan otomatis', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow({ room_price_daily: 100000 }), 0, 'daily');
    assert.equal(out.active_scheme, 'daily');
  });

  await t.test('billing_scheme tersimpan dipakai saat tidak ada override', (tt) => {
    freeze(tt);
    const out = computeBilling(
      rentalRow({ room_price_daily: 100000, billing_scheme: 'daily' }),
      0
    );
    assert.equal(out.active_scheme, 'daily');
  });

  await t.test('override ke skema tanpa harga diabaikan', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), 0, 'yearly');
    assert.equal(out.active_scheme, 'monthly', 'harga tahunan null, jadi override tidak berlaku');
  });
});

test('computeBilling · edge case', async (t) => {
  await t.test('harga harian setelah diskon sama dengan nominal booking yang sudah dibayar', (tt) => {
    freeze(tt);
    const start = Math.floor(FROZEN_NOW / 1000);
    const paid = 422500;
    const out = computeBilling(
      rentalRow({
        room_price_monthly: null,
        room_price_daily: 650000,
        room_discount_percent: 35,
        billing_scheme: 'daily',
        start_at: start,
        end_at: start + DAY_SEC,
      }),
      paid
    );

    assert.equal(out.active_scheme, 'daily');
    assert.equal(out.room_prices.daily, paid);
    assert.equal(out.periods[0].amount, paid);
    assert.equal(out.periods[0].status, 'paid');
    assert.equal(out.current_period_paid, true);
    assert.equal(out.payment_status, 'paid');
  });

  await t.test('tanpa diskon, pembayaran di bawah harga harian tetap partial', (tt) => {
    freeze(tt);
    const start = Math.floor(FROZEN_NOW / 1000);
    const out = computeBilling(
      rentalRow({
        room_price_monthly: null,
        room_price_daily: 650000,
        room_discount_percent: 0,
        billing_scheme: 'daily',
        start_at: start,
        end_at: start + DAY_SEC,
      }),
      422500
    );

    assert.equal(out.periods[0].amount, 650000);
    assert.equal(out.periods[0].status, 'partial');
    assert.equal(out.current_period_paid, false);
  });

  await t.test('pembayaran separuh menandai periode sebagai partial', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), MONTHLY / 2);

    assert.equal(out.payment_status, 'partial');
    assert.equal(out.periods[0].paid, MONTHLY / 2);
    assert.equal(out.periods[0].outstanding, MONTHLY / 2);
    assert.equal(out.current_period_paid, false);
  });

  await t.test('billing_extra_periods menambah periode ke depan', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow({ billing_extra_periods: 2 }), 0);
    assert.equal(out.periods.length, 4, 'berjalan + berikutnya + 2 tambahan');
  });

  await t.test('durasi nol tetap dihitung minimal satu hari', (tt) => {
    freeze(tt);
    const base = rentalRow();
    const out = computeBilling({ ...base, end_at: base.start_at }, 0);
    assert.equal(out.duration.days, 1);
  });

  await t.test('pembayaran melebihi periode terlihat tidak membuat outstanding negatif', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), 10 * MONTHLY);
    assert.equal(out.outstanding >= 0, true);
    assert.equal(
      out.periods.every((p) => p.outstanding >= 0),
      true
    );
  });
});

test('computeBilling · error case', async (t) => {
  await t.test('kamar tanpa harga sama sekali menghasilkan status no_price', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow({ room_price_monthly: null }), 0);

    assert.equal(out.payment_status, 'no_price');
    assert.equal(out.active_scheme, null);
    assert.deepEqual(out.periods, []);
    assert.equal(out.total, 0);
  });

  await t.test('harga nol diperlakukan sebagai no_price, bukan lunas', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow({ room_price_monthly: 0 }), 0);

    assert.equal(out.payment_status, 'no_price');
    assert.deepEqual(out.periods, []);
    assert.equal(out.outstanding, 0);
  });

  await t.test('total dibayar negatif tidak membuat periode terhitung lunas', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), -500000);

    assert.equal(out.periods[0].paid, 0);
    assert.equal(out.periods[0].status, 'unpaid');
    assert.equal(out.paid_through_index, -1);
  });

  await t.test('amount pembayaran non-numerik tidak merusak perhitungan', (tt) => {
    freeze(tt);
    const out = computeBilling(rentalRow(), [
      { id: 1, amount: 'bukan angka', paid_at: Date.UTC(2026, 0, 5) },
    ]);

    assert.equal(out.total_paid, 0);
    assert.equal(Number.isNaN(out.outstanding), false);
    assert.equal(out.payment_status, 'unpaid');
  });
});
