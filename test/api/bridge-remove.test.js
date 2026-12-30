'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { startTestApp, makeClient } = require('../helpers/app');
const { MqttTransport } = require('../../src/ttlock-ble/mqtt-transport');

function memoryMqtt(initial) {
  const gateways = initial.map((g) => ({ ...g }));
  return {
    forgotten: [],
    isConfigured: () => true,
    connected: true,
    getStatus() {
      return {
        configured: true,
        connected: true,
        gateways: gateways.map((g) => ({ ...g })),
      };
    },
    async forgetGateway(id) {
      const idx = gateways.findIndex((g) => g.gateway_id === id);
      if (idx < 0) throw new Error('missing');
      gateways.splice(idx, 1);
      this.forgotten.push(id);
    },
  };
}

async function loginAdmin(h) {
  const c = makeClient(h.baseUrl);
  const res = await c.post('/api/login', h.adminCredentials);
  assert.equal(res.status, 200);
  return c;
}

test('hapus bridge offline butuh password dan menolak yang online', async (t) => {
  const mqtt = memoryMqtt([
    { gateway_id: 'coba-offline', status: 'offline' },
    { gateway_id: 'mstay-2-01', status: 'online' },
  ]);
  const h = await startTestApp({ mqttTransport: mqtt });
  t.after(() => h.close());
  h.store.recordBridgeStatus('coba-offline', { state: 'offline', reason: 'lwt' });
  h.store.upsertBridgeHealth('coba-offline', { fw_version: 'test' });
  h.store.recordBridgeStatus('mstay-2-01', { state: 'online' });
  const admin = await loginAdmin(h);

  await t.test('tanpa password ditolak dan bridge tetap ada', async () => {
    const res = await admin.del('/api/mqtt/gateways/coba-offline', {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'Password wajib diisi');
    assert.deepEqual(mqtt.forgotten, []);
    assert.ok(h.store.getBridgeSnapshot('coba-offline'));
  });

  await t.test('password salah tidak menghapus apa pun', async () => {
    const res = await admin.del('/api/mqtt/gateways/coba-offline', {
      password: 'bukan-password',
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'Password salah');
    assert.deepEqual(mqtt.forgotten, []);
    const masih = (await admin.get('/api/mqtt/status')).body.data.gateways
      .map((g) => g.gateway_id);
    assert.ok(masih.includes('coba-offline'));
  });

  await t.test('bridge online ditolak meski password benar', async () => {
    const res = await admin.del('/api/mqtt/gateways/mstay-2-01', {
      password: h.adminCredentials.password,
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /offline/);
    assert.deepEqual(mqtt.forgotten, []);
    assert.ok(h.store.getBridgeSnapshot('mstay-2-01'));
  });

  await t.test('bridge offline terhapus dari daftar dan dari log', async () => {
    const res = await admin.del('/api/mqtt/gateways/coba-offline', {
      password: h.adminCredentials.password,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.deleted, true);
    assert.deepEqual(mqtt.forgotten, ['coba-offline']);
    assert.equal(h.store.getBridgeSnapshot('coba-offline'), null);
    assert.equal(h.store.listBridgeEvents('coba-offline', 10).length, 0);
    const ids = (await admin.get('/api/mqtt/status')).body.data.gateways
      .map((g) => g.gateway_id);
    assert.deepEqual(ids, ['mstay-2-01']);
  });
});

test('alias bridge tampil di status dan tidak hilang saat status berubah', async (t) => {
  const mqtt = memoryMqtt([
    { gateway_id: 'mstay-2-01', status: 'online' },
    { gateway_id: 'coba-offline', status: 'offline' },
  ]);
  const h = await startTestApp({ mqttTransport: mqtt });
  t.after(() => h.close());
  const admin = await loginAdmin(h);

  await t.test('alias tersimpan dan ikut di kedua daftar', async () => {
    const saved = await admin.patch('/api/mqtt/gateways/mstay-2-01/alias', {
      alias: '  Lantai   2  ',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.data.alias, 'Lantai 2');

    const smartlock = await admin.get('/api/smartlocks/bridge-status');
    const mqttStatus = await admin.get('/api/mqtt/status');
    const fromSmartlock = smartlock.body.data.gateways.find((g) => g.gateway_id === 'mstay-2-01');
    const fromSettings = mqttStatus.body.data.gateways.find((g) => g.gateway_id === 'mstay-2-01');
    assert.equal(fromSmartlock.alias, 'Lantai 2');
    assert.equal(fromSettings.alias, 'Lantai 2');
    assert.equal(
      mqttStatus.body.data.gateways.find((g) => g.gateway_id === 'coba-offline').alias,
      null
    );
  });

  await t.test('status MQTT berikutnya tidak menimpa alias', async () => {
    h.store.recordBridgeStatus('mstay-2-01', { state: 'offline', reason: 'lwt' });
    assert.equal(h.store.bridgeAliasMap().get('mstay-2-01'), 'Lantai 2');
  });

  await t.test('alias kosong menghapus nama tampilan', async () => {
    const cleared = await admin.patch('/api/mqtt/gateways/mstay-2-01/alias', { alias: '   ' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.data.alias, null);
    assert.equal(h.store.bridgeAliasMap().has('mstay-2-01'), false);
  });

  await t.test('alias terlalu panjang ditolak', async () => {
    const res = await admin.patch('/api/mqtt/gateways/mstay-2-01/alias', {
      alias: 'x'.repeat(41),
    });
    assert.equal(res.status, 400);
  });

  await t.test('bridge yang tidak ada ditolak', async () => {
    const res = await admin.patch('/api/mqtt/gateways/tidak-ada/alias', { alias: 'X' });
    assert.equal(res.status, 404);
  });
});

test('forgetGateway mengosongkan retained status di broker', async () => {
  const transport = new MqttTransport({ logger: { log() {}, warn() {}, error() {} } });
  transport.config = {
    topicPrefix: 'luckey',
    url: 'mqtts://example:8883',
    username: 'u',
    password: 'p',
    clientIdPrefix: 'x',
  };
  transport.connected = true;
  const published = [];
  transport.client = {
    publish(topic, body, opts, cb) {
      published.push({ topic, body, opts });
      cb(null);
    },
  };
  transport.gateways.set('coba-1', { status: 'offline' });

  await transport.forgetGateway('coba-1');

  assert.equal(transport.gateways.has('coba-1'), false);
  assert.equal(published.length, 1);
  assert.equal(published[0].topic, 'luckey/gw/coba-1/status');
  assert.equal(published[0].opts.retain, true);
  assert.equal(published[0].opts.qos, 1);
  assert.equal(published[0].body.length, 0);

  transport.connected = false;
  await assert.rejects(
    () => transport.forgetGateway('coba-1'),
    /belum terhubung/
  );
});
