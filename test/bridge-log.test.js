'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../src/db');
const { explainBridgeEvent } = require('../src/routes');

test('bridge log menyimpan health terakhir saat offline', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-log-'));
  const store = new Store(path.join(dir, 't.db'));
  store.upsertBridgeHealth('mstay-2-01', {
    wifi_rssi: -82,
    wifi_ip: '192.168.1.20',
    free_heap: 180000,
    uptime_s: 5400,
    fw_version: 'v11',
  });
  store.upsertBridgeHealth('mstay-2-01', {
    wifi_rssi: -60,
    wifi_ip: '192.168.1.20',
    free_heap: 190000,
    min_free_heap: 150000,
    uptime_s: 5460,
    fw_version: 'v11',
    firmware_build: 'Nov 5 2026',
    config_source: 'ffat',
    mqtt_state: 'connected',
  });
  const first = store.recordBridgeStatus('mstay-2-01', { state: 'online', gateway_id: 'mstay-2-01' });
  const again = store.recordBridgeStatus('mstay-2-01', { state: 'online' });
  const off = store.recordBridgeStatus('mstay-2-01', { state: 'offline', reason: 'lwt' });

  assert.equal(first.changed, true);
  assert.equal(again.changed, false);
  assert.equal(off.changed, true);

  const events = store.listBridgeEvents('mstay-2-01', 10);
  const offline = events.find((e) => e.state === 'offline');
  const health = events.find((e) => e.state === 'health' && e.payload.min_free_heap);
  assert.equal(offline.reason, 'lwt');
  assert.equal(offline.payload.reason, 'lwt');
  assert.equal(offline.health.wifi_rssi, -60);
  assert.equal(offline.health.min_free_heap, 150000);
  assert.equal(events.filter((e) => e.state === 'health').length, 2);
  assert.match(explainBridgeEvent(offline), /LWT/);
  assert.match(explainBridgeEvent(offline), /-60 dBm/);
  assert.match(explainBridgeEvent(offline), /min heap/);
  assert.match(explainBridgeEvent(health), /ffat/);
});
