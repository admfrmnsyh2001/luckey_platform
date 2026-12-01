'use strict';

/**
 * permissions.can — matriks peran yang seharusnya dipakai setiap rute mutasi.
 *
 * Test ini mengunci matriks PERMS sebagai kontrak. Temuan H2 sampai H4 pada
 * audit statis muncul karena sejumlah rute tidak pernah memanggil can(),
 * bukan karena matriksnya salah. Begitu rute-rute itu diperbaiki, test ini
 * yang menjaga agar matriksnya tidak diam-diam dilonggarkan.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  can,
  PERMS,
  normalizePropertyRole,
  sessionPropertyRole,
  isPlatformSession,
  publicSession,
} = require('../src/permissions');

const platform = { scope: 'platform', role: 'platform' };
const owner = { scope: 'property', propertyRole: 'owner', operatorId: 1 };
const operator = { scope: 'property', propertyRole: 'operator', operatorId: 1 };
const receptionist = { scope: 'property', propertyRole: 'receptionist', operatorId: 1 };

test('can · happy path', async (t) => {
  await t.test('platform admin boleh melakukan semua izin yang terdaftar', () => {
    for (const perm of Object.keys(PERMS)) {
      assert.equal(can(platform, perm), true, `platform seharusnya boleh ${perm}`);
    }
  });

  await t.test('owner boleh mengelola penyewa, sewa, dan pendapatan', () => {
    assert.equal(can(owner, 'tenant:write'), true);
    assert.equal(can(owner, 'tenant:delete'), true);
    assert.equal(can(owner, 'rental:write'), true);
    assert.equal(can(owner, 'revenue:write'), true);
    assert.equal(can(owner, 'users:manage'), true);
  });

  await t.test('operator boleh mengubah kamar dan membaca pendapatan', () => {
    assert.equal(can(operator, 'room:write'), true);
    assert.equal(can(operator, 'property:write'), true);
    assert.equal(can(operator, 'revenue:read'), true);
  });
});

test('can · batas peran resepsionis', async (t) => {
  await t.test('resepsionis boleh membuka kunci dan melayani penyewa', () => {
    assert.equal(can(receptionist, 'lock:unlock'), true);
    assert.equal(can(receptionist, 'tenant:write'), true);
    assert.equal(can(receptionist, 'rental:write'), true);
  });

  await t.test('resepsionis tidak boleh mengubah kamar (dasar temuan H2)', () => {
    assert.equal(can(receptionist, 'room:write'), false);
  });

  await t.test('resepsionis tidak boleh menghapus penyewa atau menyentuh uang (temuan H3)', () => {
    assert.equal(can(receptionist, 'tenant:delete'), false);
    assert.equal(can(receptionist, 'revenue:write'), false);
    assert.equal(can(receptionist, 'revenue:read'), false);
  });

  await t.test('hanya platform yang boleh mendaftarkan atau menghapus smartlock (temuan H4)', () => {
    assert.equal(can(platform, 'lock:write'), true);
    for (const session of [owner, operator, receptionist]) {
      assert.equal(can(session, 'lock:write'), false);
    }
  });
});

test('can · edge case', async (t) => {
  await t.test('izin kosong dianggap tidak memerlukan pemeriksaan', () => {
    assert.equal(can(receptionist, null), true);
    assert.equal(can(receptionist, undefined), true);
    assert.equal(can(receptionist, ''), true);
  });

  await t.test('peran properti yang tidak dikenal jatuh ke operator', () => {
    assert.equal(normalizePropertyRole('tukang-parkir'), 'operator');
    const aneh = { scope: 'property', propertyRole: 'tukang-parkir' };
    assert.equal(can(aneh, 'room:write'), true, 'operator boleh room:write');
    assert.equal(can(aneh, 'tenant:delete'), false, 'tapi tetap bukan owner');
  });

  await t.test('alias admin dan property_admin dipetakan ke owner', () => {
    assert.equal(normalizePropertyRole('admin'), 'owner');
    assert.equal(normalizePropertyRole('property_admin'), 'owner');
    assert.equal(normalizePropertyRole('OWNER'), 'owner');
  });

  await t.test('sesi tanpa scope fail-closed (bukan platform)', () => {
    assert.equal(isPlatformSession({}), false);
    assert.equal(sessionPropertyRole({}), 'operator');
  });
});

test('can · error case', async (t) => {
  await t.test('izin yang tidak terdaftar selalu ditolak', () => {
    assert.equal(can(platform, 'izin:ngawur'), false);
    assert.equal(can(owner, 'billing:delete-everything'), false);
  });

  await t.test('sesi properti tanpa peran tidak naik jadi platform', () => {
    const tanpaPeran = { scope: 'property' };
    assert.equal(isPlatformSession(tanpaPeran), false);
    assert.equal(can(tanpaPeran, 'lock:write'), false);
    assert.equal(can(tanpaPeran, 'settings:platform'), false);
  });

  await t.test('sesi kosong gagal terbuka menjadi platform admin', () => {
    assert.equal(can({}, 'lock:write'), false);
    assert.equal(can({}, 'settings:platform'), false);
  });
});

test('publicSession · serializer sesi untuk /api/me', async (t) => {
  await t.test('sesi properti diserialkan dengan peran dan operator-nya', () => {
    const out = publicSession({
      scope: 'property',
      propertyRole: 'receptionist',
      operatorId: 7,
      operatorName: 'M-STAY',
      username: 'resepsionis1',
    });

    assert.equal(out.scope, 'property');
    assert.equal(out.property_role, 'receptionist');
    assert.equal(out.operator_id, 7);
    assert.equal(out.operator_name, 'M-STAY');
    assert.equal(out.username, 'resepsionis1');
  });

  await t.test('sesi platform tidak membocorkan operator_id', () => {
    const out = publicSession({ scope: 'platform', role: 'platform', username: 'admin' });

    assert.equal(out.scope, 'platform');
    assert.equal(out.property_role, null);
    assert.equal(out.operator_id, null);
    assert.equal(out.operator_name, 'Luckey Platform');
  });

  await t.test('nav resepsionis lebih sempit daripada nav platform', () => {
    const resepsionis = publicSession({ scope: 'property', propertyRole: 'receptionist' });
    const platformOut = publicSession({ scope: 'platform', role: 'platform' });

    assert.equal(resepsionis.nav.includes('settings'), false);
    assert.equal(resepsionis.nav.includes('revenue'), false);
    assert.equal(platformOut.nav.includes('settings'), true);
    assert.equal(resepsionis.nav.length < platformOut.nav.length, true);
  });
});
