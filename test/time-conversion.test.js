'use strict';

/**
 * toLockUnixSeconds — konversi timestamp booking (ms) ke Unix detik yang
 * dipakai API smartlock.
 *
 * Regresi: mengirim milidetik apa adanya ke createTempPassword membuat PIN
 * ditulis dengan jendela berlaku di tahun ~58000, sehingga PIN terkirim ke
 * email tapi ditolak lock.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { toLockUnixSeconds } = require('../src/customer-routes');
const {
  isValidLockEventMs,
  normalizeLockEventMs,
  MIN_LOCK_EVENT_MS,
} = require('../src/lock-event-time');

test('toLockUnixSeconds · happy path', async (t) => {
  await t.test('milidetik dikonversi ke detik', () => {
    const ms = Date.UTC(2026, 8, 21, 12, 0, 0); // 1789992000000
    assert.equal(toLockUnixSeconds(ms), Math.floor(ms / 1000));
  });

  await t.test('detik diteruskan apa adanya', () => {
    const sec = Math.floor(Date.UTC(2026, 8, 21, 12, 0, 0) / 1000);
    assert.equal(toLockUnixSeconds(sec), sec);
  });

  await t.test('string angka ikut diterima', () => {
    const ms = Date.UTC(2026, 8, 21);
    assert.equal(toLockUnixSeconds(String(ms)), Math.floor(ms / 1000));
  });
});

test('toLockUnixSeconds · edge case', async (t) => {
  await t.test('tepat di ambang 1e12 diperlakukan sebagai detik', () => {
    assert.equal(toLockUnixSeconds(1e12), 1e12);
  });

  await t.test('satu di atas ambang diperlakukan sebagai milidetik', () => {
    assert.equal(toLockUnixSeconds(1e12 + 1), Math.floor((1e12 + 1) / 1000));
  });

  await t.test('pecahan detik dibulatkan ke bawah', () => {
    assert.equal(toLockUnixSeconds(1789992000999), 1789992000);
  });

  await t.test('hasil konversi selalu bilangan bulat', () => {
    assert.equal(Number.isInteger(toLockUnixSeconds(Date.now())), true);
  });
});

test('toLockUnixSeconds · error case', async (t) => {
  await t.test('nol dan negatif ditolak', () => {
    assert.equal(toLockUnixSeconds(0), null);
    assert.equal(toLockUnixSeconds(-1), null);
  });

  await t.test('null, undefined, dan string kosong ditolak', () => {
    assert.equal(toLockUnixSeconds(null), null);
    assert.equal(toLockUnixSeconds(undefined), null);
    assert.equal(toLockUnixSeconds(''), null);
  });

  await t.test('nilai non-numerik dan NaN/Infinity ditolak', () => {
    assert.equal(toLockUnixSeconds('besok'), null);
    assert.equal(toLockUnixSeconds(NaN), null);
    assert.equal(toLockUnixSeconds(Infinity), null);
    assert.equal(toLockUnixSeconds({}), null);
  });
});

test('lock-event-time · happy path', async (t) => {
  await t.test('timestamp masa kini dianggap valid', () => {
    assert.equal(isValidLockEventMs(Date.now()), true);
  });

  await t.test('tepat di batas bawah 2020-01-01 masih valid', () => {
    assert.equal(isValidLockEventMs(MIN_LOCK_EVENT_MS), true);
  });

  await t.test('normalizeLockEventMs membulatkan pecahan milidetik', () => {
    assert.equal(normalizeLockEventMs(MIN_LOCK_EVENT_MS + 0.6), MIN_LOCK_EVENT_MS + 1);
  });
});

test('lock-event-time · edge case', async (t) => {
  await t.test('satu milidetik sebelum batas bawah ditolak', () => {
    assert.equal(isValidLockEventMs(MIN_LOCK_EVENT_MS - 1), false);
  });

  await t.test('toleransi clock skew ke depan adalah 24 jam', () => {
    assert.equal(isValidLockEventMs(Date.now() + 23 * 3600_000), true);
    assert.equal(isValidLockEventMs(Date.now() + 25 * 3600_000), false);
  });

  await t.test('timestamp dari RTC lock yang ngaco tidak ikut tersimpan', () => {
    // Kasus nyata: RTC lock kamar 104 tertinggal ke April dan sempat
    // melaporkan tanggal 1970 saat baterai lemah.
    assert.equal(normalizeLockEventMs(0), undefined);
  });
});

test('lock-event-time · error case', async (t) => {
  await t.test('input non-numerik ditolak', () => {
    assert.equal(isValidLockEventMs('2026-09-21'), false);
    assert.equal(isValidLockEventMs(null), false);
    assert.equal(isValidLockEventMs(undefined), false);
    assert.equal(isValidLockEventMs(NaN), false);
  });

  await t.test('normalizeLockEventMs mengembalikan undefined, bukan melempar', () => {
    assert.doesNotThrow(() => normalizeLockEventMs('bukan angka'));
    assert.equal(normalizeLockEventMs('bukan angka'), undefined);
    assert.equal(normalizeLockEventMs(Infinity), undefined);
  });
});
