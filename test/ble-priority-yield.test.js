'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TTLockBleMqttClient } = require('../src/ttlock-ble/client');

function client() {
  return new TTLockBleMqttClient({
    store: {},
    transport: { isConfigured() { return true; } },
    logger: { log() {}, warn() {}, error() {} },
  });
}

test('log BLE minggir saat ada PIN yang menunggu', () => {
  const ble = client();
  ble._yieldBleToPriority('getOperationLog');
  ble._noteBlePriority(1);
  assert.equal(ble.hasPriorityBleWaiter(), true);
  assert.throws(
    () => ble._yieldBleToPriority('getOperationLog'),
    (e) => e.code === 'ble_yield_to_pin'
  );
  ble._noteBlePriority(-1);
  assert.equal(ble.hasPriorityBleWaiter(), false);
  ble._yieldBleToPriority('getOperationLog');
});
