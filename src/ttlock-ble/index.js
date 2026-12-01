'use strict';

/**
 * TTLock BLE bridge entrypoint.
 *
 * Re-exports the public surface untuk modul ini:
 *   - MqttTransport: shared broker connection (singleton per server)
 *   - NobleMqttBridge: ws ↔ MQTT translator (in-process)
 *   - TTLockBleMqttClient: client yang implements interface LockGateway
 *
 * Composition flow di server.js:
 *
 *   const transport = new MqttTransport({ logger });
 *   applyCredentials → transport.applyCredentials(mqtt creds)
 *
 *   const bridge = new NobleMqttBridge({ transport, logger });
 *   await bridge.start();   // starts local WS server
 *
 *   const ttlockBle = new TTLockBleMqttClient({ store, transport, bridge, logger });
 *
 *   const gateway = new LockGateway({ store, tuyaLock, ttlock, ttlockBle });
 */

const { MqttTransport } = require('./mqtt-transport');
const { NobleMqttBridge } = require('./noble-mqtt-bridge');
const {
  TTLockBleMqttClient,
  TTLOCK_BLE_PLATFORM,
  PIN_POLICY,
} = require('./client');

module.exports = {
  MqttTransport,
  NobleMqttBridge,
  TTLockBleMqttClient,
  TTLOCK_BLE_PLATFORM,
  PIN_POLICY,
};
