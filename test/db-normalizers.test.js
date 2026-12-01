'use strict';

/**
 * Normalizer murni di src/db.js — dipakai di batas input sebelum data masuk
 * database, jadi perilakunya menentukan apa yang tersimpan permanen.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeSlug, normalizeEmail, parseDateOnly, roomTypeLabel } = require('../src/db');

test('normalizeSlug · happy path', async (t) => {
  await t.test('mengubah nama properti jadi slug URL', () => {
    assert.equal(normalizeSlug('M-STAY Tebet'), 'm-stay-tebet');
  });

  await t.test('memangkas spasi di ujung', () => {
    assert.equal(normalizeSlug('  Halo Dunia  '), 'halo-dunia');
  });

  await t.test('menggabungkan pemisah beruntun jadi satu tanda hubung', () => {
    assert.equal(normalizeSlug('Kos   Putra // Lantai 2'), 'kos-putra-lantai-2');
  });
});

test('normalizeSlug · edge case', async (t) => {
  await t.test('input yang seluruhnya pemisah menghasilkan null', () => {
    assert.equal(normalizeSlug('---'), null);
    assert.equal(normalizeSlug('   '), null);
    assert.equal(normalizeSlug('!!!'), null);
  });

  await t.test('tanda hubung di awal dan akhir dibuang', () => {
    assert.equal(normalizeSlug('-kos-'), 'kos');
  });

  await t.test('karakter non-ASCII dibuang, bukan ditransliterasi', () => {
    // Konsekuensi: "Café Kos" dan "Caf Kos" menghasilkan slug yang sama.
    assert.equal(normalizeSlug('Ünïcodé'), 'n-cod');
  });
});

test('normalizeSlug · error case', async (t) => {
  await t.test('nilai kosong menghasilkan null tanpa melempar', () => {
    assert.equal(normalizeSlug(''), null);
    assert.equal(normalizeSlug(null), null);
    assert.equal(normalizeSlug(undefined), null);
  });

  await t.test('angka diterima lewat koersi string', () => {
    assert.equal(normalizeSlug(2026), '2026');
  });
});

test('normalizeEmail · happy path', async (t) => {
  await t.test('huruf besar dinormalkan ke huruf kecil', () => {
    assert.equal(normalizeEmail('A@B.Com'), 'a@b.com');
  });

  await t.test('spasi di ujung dipangkas', () => {
    assert.equal(normalizeEmail('  x@y.co  '), 'x@y.co');
  });

  await t.test('alamat dengan subdomain diterima', () => {
    assert.equal(normalizeEmail('tamu@mail.mstay.co.id'), 'tamu@mail.mstay.co.id');
  });
});

test('normalizeEmail · error case', async (t) => {
  await t.test('alamat tanpa domain bertitik ditolak', () => {
    assert.equal(normalizeEmail('a@b'), null);
  });

  await t.test('string tanpa @ ditolak', () => {
    assert.equal(normalizeEmail('bukan-email'), null);
  });

  await t.test('alamat mengandung spasi ditolak', () => {
    assert.equal(normalizeEmail('a b@c.com'), null);
  });

  await t.test('nilai kosong menghasilkan null', () => {
    assert.equal(normalizeEmail(''), null);
    assert.equal(normalizeEmail(null), null);
    assert.equal(normalizeEmail(undefined), null);
  });
});

test('parseDateOnly · happy path', async (t) => {
  await t.test('YYYY-MM-DD dipetakan ke tengah malam UTC', () => {
    assert.equal(parseDateOnly('2026-09-21'), Date.UTC(2026, 8, 21));
  });

  await t.test('hasilnya stabil sebagai kunci hari', () => {
    assert.equal(parseDateOnly('2026-01-01'), parseDateOnly(' 2026-01-01 '));
  });

  await t.test('tanggal kabisat 29 Februari diterima', () => {
    assert.equal(parseDateOnly('2028-02-29'), Date.UTC(2028, 1, 29));
  });
});

test('parseDateOnly · error case', async (t) => {
  await t.test('format tanpa nol di depan ditolak', () => {
    assert.equal(parseDateOnly('2026-9-21'), null);
  });

  await t.test('format hari-bulan-tahun ditolak', () => {
    assert.equal(parseDateOnly('21-09-2026'), null);
  });

  await t.test('nilai kosong menghasilkan null', () => {
    assert.equal(parseDateOnly(''), null);
    assert.equal(parseDateOnly(null), null);
    assert.equal(parseDateOnly(undefined), null);
  });

  await t.test(
    'bulan dan hari di luar rentang seharusnya ditolak',
    { todo: 'Date.UTC menggulung nilai berlebih, perlu validasi rentang eksplisit' },
    () => {
      // Saat ini "2026-13-45" diam-diam menjadi 14 Februari 2027 dan
      // "2026-02-30" menjadi 2 Maret 2026.
      assert.equal(parseDateOnly('2026-13-45'), null);
      assert.equal(parseDateOnly('2026-02-30'), null);
      assert.equal(parseDateOnly('2026-00-00'), null);
    }
  );
});

test('roomTypeLabel', async (t) => {
  await t.test('tipe yang dikenal punya label khusus', () => {
    assert.equal(roomTypeLabel('standard'), 'Standar Room');
    assert.equal(roomTypeLabel('deluxe'), 'Deluxe Room');
    assert.equal(roomTypeLabel('family'), 'Family Room');
    assert.equal(roomTypeLabel('superior'), 'Superior Room');
    assert.equal(roomTypeLabel('single'), 'Single Room');
    assert.equal(roomTypeLabel('double_bed'), 'Double bed');
  });

  await t.test('tipe tidak dikenal dikapitalisasi apa adanya', () => {
    assert.equal(roomTypeLabel('ngawur'), 'Ngawur');
  });

  await t.test('nilai kosong jatuh ke label generik', () => {
    assert.equal(roomTypeLabel(''), 'Kamar');
    assert.equal(roomTypeLabel(null), 'Kamar');
    assert.equal(roomTypeLabel(undefined), 'Kamar');
  });
});
