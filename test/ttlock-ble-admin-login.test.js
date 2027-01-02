'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Harus paling dulu: mengganti driver Bluetooth native yang tidak ada di server.
require('../src/ttlock-ble/sdk-loader');
const { TTLock } = require('ttlock-sdk-js/dist/device/TTLock');
const { TTBluetoothDevice } = require('ttlock-sdk-js/dist/device/TTBluetoothDevice');
const { CommandEnvelope } = require('ttlock-sdk-js/dist/api/CommandEnvelope');
const { CommandType } = require('ttlock-sdk-js/dist/constant/CommandType');
const { LockType } = require('ttlock-sdk-js/dist/constant/Lock');
const { AESUtil } = require('ttlock-sdk-js/dist/util/AESUtil');
const { CodecUtils } = require('ttlock-sdk-js/dist/util/CodecUtils');

const AES_KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const ADMIN_PS = 12345678;
const UNLOCK_KEY = 87654321;
const BATTERY = 93;

function responseFrame(payload, { badCrc = false } = {}) {
  const data = AESUtil.aesEncrypt(Buffer.from(payload), AES_KEY);
  const body = Buffer.concat([
    Buffer.from([0x7f, 0x5a, 5, 3, 2, 0, 1, 0, 1, CommandType.COMM_RESPONSE, 0xaa, data.length]),
    data,
  ]);
  const crc = CodecUtils.crccompute(body);
  return CommandEnvelope.createFromRawData(
    Buffer.concat([body, Buffer.from([badCrc ? crc ^ 0x19 : crc])])
  );
}

/** Lock tiruan: angka acak dari checkAdmin hanya berlaku untuk satu checkRandom. */
function fakeLock({ unlockKey = UNLOCK_KEY, badCrcFor = [] } = {}) {
  const sent = [];
  let challenge = null;
  let nextChallenge = 1000;
  let incoming = Buffer.from([]);

  const device = Object.create(TTBluetoothDevice.prototype);
  Object.assign(device, {
    connected: true,
    waitingForResponse: false,
    responses: [],
    incomingDataBuffer: Buffer.from([]),
    lockType: LockType.LOCK_TYPE_V3,
  });

  const handle = (raw) => {
    const type = raw.readUInt8(9);
    const data = AESUtil.aesDecrypt(raw.subarray(12, 12 + raw.readUInt8(11)), AES_KEY);
    sent.push(type);
    const badCrc = badCrcFor.includes(type);
    if (type === CommandType.COMM_CHECK_ADMIN) {
      challenge = nextChallenge++;
      const ps = Buffer.alloc(4);
      ps.writeUInt32BE(challenge);
      device.responses.push(responseFrame([type, 1, ...ps], { badCrc }));
      return;
    }
    const ok = challenge !== null && data.readUInt32BE(0) === challenge + unlockKey;
    challenge = null;
    device.responses.push(ok
      ? responseFrame([type, 1, BATTERY], { badCrc })
      : responseFrame([type, 0, 1]));
  };

  const characteristic = {
    write: async (chunk) => {
      incoming = Buffer.concat([incoming, chunk]);
      if (incoming.subarray(-2).toString('hex') === '0d0a') {
        const raw = incoming.subarray(0, -2);
        incoming = Buffer.from([]);
        handle(raw);
      }
      return true;
    },
  };
  device.device = {
    connected: true,
    services: new Map([['1910', { characteristics: new Map([['fff2', characteristic]]) }]]),
  };

  const lock = Object.create(TTLock.prototype);
  Object.assign(lock, {
    device,
    adminAuth: false,
    privateData: { aesKey: AES_KEY, admin: { adminPs: ADMIN_PS, unlockKey: UNLOCK_KEY } },
  });
  return { lock, sent };
}

const { COMM_CHECK_ADMIN: ADMIN, COMM_CHECK_RANDOM: RANDOM } = CommandType;

test('login admin lock', async (t) => {
  await t.test('balasan normal → login berhasil', async () => {
    const { lock, sent } = fakeLock();
    assert.equal(await lock.macro_adminLogin(), true);
    assert.deepEqual(sent, [ADMIN, RANDOM]);
  });

  await t.test('balasan SUKSES dengan CRC salah → berhasil, tidak dikirim ulang', async () => {
    const { lock, sent } = fakeLock({ badCrcFor: [RANDOM] });
    assert.equal(await lock.macro_adminLogin(), true);
    assert.equal(lock.adminAuth, true);
    assert.deepEqual(sent, [ADMIN, RANDOM]);
  });

  await t.test('kunci memang salah → login tetap gagal', async () => {
    const { lock } = fakeLock({ unlockKey: UNLOCK_KEY + 1 });
    assert.equal(await lock.macro_adminLogin(), false);
    assert.equal(lock.adminAuth, false);
  });

  await t.test('perintah lain dengan CRC salah tetap dikirim ulang', async () => {
    const { lock, sent } = fakeLock({ badCrcFor: [ADMIN] });
    await lock.macro_adminLogin().catch(() => {});
    assert.ok(sent.filter((c) => c === ADMIN).length > 1);
  });
});
