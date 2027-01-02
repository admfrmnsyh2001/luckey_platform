'use strict';

/**
 * Simplo Bridge · tulis & cabut PIN di lock kamar.
 *
 * Regresi lapangan: firmware lock kamar membalas SUCCESS pada addPassCode /
 * deletePassCode padahal PIN tidak tersimpan / tidak terhapus. Akibatnya PIN
 * check-in pertama ditolak keypad, dan PIN penyewa yang dihapus masih bisa
 * membuka pintu.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { TTLockBleMqttClient } = require('../src/ttlock-ble/client');

const KeyboardPwdType = {
  PWD_TYPE_PERMANENT: 1,
  PWD_TYPE_COUNT: 2,
  PWD_TYPE_PERIOD: 3,
  PWD_TYPE_CIRCLE: 4,
};

function fakeRoomLock({ dropAdds = 0, fakeDeletes = false, pins = [] } = {}) {
  let dropsLeft = dropAdds;
  const lock = {
    pins: new Set(pins),
    adminAuth: true,
    calls: [],
    async addPassCode(_type, pin) {
      lock.calls.push(`add:${pin}`);
      if (dropsLeft > 0) {
        dropsLeft -= 1;
        return true;
      }
      lock.pins.add(pin);
      return true;
    },
    async clearPassCodes() {
      lock.calls.push('clear');
      lock.pins.clear();
      return true;
    },
    async deletePassCode(_type, pin) {
      lock.calls.push(`delete:${pin}`);
      if (!fakeDeletes) lock.pins.delete(pin);
      return true;
    },
    async updatePassCode(_type, pin) {
      return lock.pins.has(pin);
    },
  };
  return lock;
}

function makeClient(lock) {
  const logger = { log() {}, warn() {}, error() {} };
  const client = new TTLockBleMqttClient({ store: {}, transport: {}, logger });
  client._sdk = { KeyboardPwdType };
  client._resolveLock = () => ({ device_id: 'dev1', lock_mac: 'dev1' });
  client._assertReady = () => {};
  client._getSdkClient = async () => ({});
  client._pinOpsSkipFeatures = () => true;
  client._withBleMutex = (_id, fn) => fn();
  client._connectAndRun = (_id, fn) => fn(lock);
  client._adminLogin = async () => true;
  client._settleBleAfterAdd = async () => {};
  client._readGuestPassCodesFromLock = async (l) =>
    [...l.pins].map((password) => ({ password }));
  return client;
}

const addArgs = {
  type: KeyboardPwdType.PWD_TYPE_PERIOD,
  pin: '123456',
  startStr: '202609280000',
  endStr: '202609292359',
};

test('addPassCode kamar · PIN wajib terbaca di lock', async (t) => {
  await t.test('add pertama diam-diam gagal → clear lalu tulis ulang', async () => {
    const lock = fakeRoomLock({ dropAdds: 1 });
    await makeClient(lock)._addGuestPassCodeDirect(lock, 'dev1', addArgs);
    assert.ok(lock.pins.has('123456'));
    assert.deepEqual(lock.calls, ['add:123456', 'clear', 'add:123456']);
  });

  await t.test('retry tidak menghapus PIN penghuni lain yang terbaca', async () => {
    const lock = fakeRoomLock({ dropAdds: 1, pins: ['999999'] });
    await makeClient(lock)._addGuestPassCodeDirect(lock, 'dev1', addArgs);
    assert.ok(lock.pins.has('999999'));
    assert.ok(!lock.calls.includes('clear'));
  });

  await t.test('lock terus menolak → error, bukan sukses palsu', async () => {
    const lock = fakeRoomLock({ dropAdds: 5 });
    await assert.rejects(
      makeClient(lock)._addGuestPassCodeDirect(lock, 'dev1', addArgs),
      /tidak tersimpan di lock/
    );
  });
});

test('lock 3206 · check-in tidak membaca daftar PIN', async (t) => {
  const lockId = 'be3ac62a9dfb';

  await t.test('ganti PIN 3206 langsung clear, tanpa baca daftar', async () => {
    const lock = fakeRoomLock({ pins: ['111111'] });
    const client = makeClient(lock);
    let reads = 0;
    client._readGuestPassCodesFromLock = async (l) => {
      reads += 1;
      return [...l.pins].map((password) => ({ password }));
    };
    client._settleBleAfterClear = async () => {};
    await client._replaceGuestPassCode(lock, lockId, {
      pin: '123456',
      type: KeyboardPwdType.PWD_TYPE_PERIOD,
      startStr: addArgs.startStr,
      endStr: addArgs.endStr,
      priority: 'room',
    });
    assert.equal(reads, 0);
    assert.deepEqual(lock.calls, ['clear', 'add:123456']);
    assert.ok(lock.pins.has('123456'));
  });

  await t.test('kamar lain tetap membaca daftar PIN sebelum clear', async () => {
    const lock = fakeRoomLock({ pins: ['111111'] });
    const client = makeClient(lock);
    let reads = 0;
    client._readGuestPassCodesFromLock = async (l) => {
      reads += 1;
      return [...l.pins].map((password) => ({ password }));
    };
    client._settleBleAfterClear = async () => {};
    await client._replaceGuestPassCode(lock, 'e330194e63ea', {
      pin: '123456',
      type: KeyboardPwdType.PWD_TYPE_PERIOD,
      startStr: addArgs.startStr,
      endStr: addArgs.endStr,
      priority: 'room',
    });
    assert.equal(reads, 2);
    assert.deepEqual(lock.calls, ['clear', 'add:123456']);
  });

  await t.test('verifikasi 3206 memakai updatePassCode, tanpa baca daftar', async () => {
    const lock = fakeRoomLock();
    const client = makeClient(lock);
    let reads = 0;
    client._readGuestPassCodesFromLock = async () => {
      reads += 1;
      throw new Error('daftar PIN tidak boleh dibaca');
    };
    await client._addGuestPassCodeDirect(lock, lockId, addArgs);
    assert.equal(reads, 0);
    assert.ok(lock.pins.has('123456'));
  });
});

test('cabut PIN kamar · PIN lama tidak boleh tetap aktif', async (t) => {
  await t.test('deletePassCode bohong SUCCESS → tetap tercabut via clear', async () => {
    const lock = fakeRoomLock({ fakeDeletes: true, pins: ['123456'] });
    await makeClient(lock).deleteSingleTempPassword('ble:123456', 'dev1');
    assert.equal(lock.pins.size, 0);
  });

  await t.test('ada PIN lain di lock → hanya PIN target yang dihapus', async () => {
    const lock = fakeRoomLock({ pins: ['123456', '999999'] });
    await makeClient(lock).deleteSingleTempPassword('ble:123456', 'dev1');
    assert.deepEqual([...lock.pins], ['999999']);
  });

  await t.test('ada PIN lain & delete bohong → error, bukan sukses palsu', async () => {
    const lock = fakeRoomLock({ fakeDeletes: true, pins: ['123456', '999999'] });
    await assert.rejects(
      makeClient(lock).deleteSingleTempPassword('ble:123456', 'dev1'),
      /masih aktif di lock kamar|tidak bisa dihapus/
    );
  });
});
