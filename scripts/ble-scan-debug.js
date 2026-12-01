#!/usr/bin/env node
'use strict';

/**
 * BLE scan debug — list semua TTLock devices visible via ESP32 gateway,
 * tanpa side-effect (no pairing, no DB write).
 *
 * Output:
 *   - MAC, name, RSSI, battery, isInitialized
 *   - Recommendation per device (ready-to-pair / needs-reset / unknown)
 *
 * Useful untuk:
 *   - Verify BLE bridge round-trip works (ESP32 ↔ MQTT ↔ ttlock-sdk-js)
 *   - Check apakah lock di pairing mode (isInitialized=false)
 *   - Estimate BLE signal quality sebelum commit pairing
 *
 * Usage:
 *   node scripts/ble-scan-debug.js [duration_seconds]
 *
 *   duration_seconds: default 25, max 120
 */

const path = require('node:path');
const { Store } = require('../src/db');
const { loadCredentials, toClientShape } = require('../src/settings');
const {
  MqttTransport,
  NobleMqttBridge,
} = require('../src/ttlock-ble');
const { TTLockClient } = require('../src/ttlock-ble/sdk-loader');

const SCAN_SECS = Math.min(120, Math.max(5, parseInt(process.argv[2], 10) || 25));
const GATEWAY_WAIT_MS = 60_000;

function normalizeMac(input) {
  return String(input || '').toLowerCase().replace(/[^0-9a-f]/g, '');
}
function macToColon(mac12) {
  return mac12.match(/.{2}/g).join(':').toUpperCase();
}
function fmtRssi(rssi) {
  if (typeof rssi !== 'number') return '?';
  if (rssi >= -60) return `${rssi} dBm (excellent)`;
  if (rssi >= -70) return `${rssi} dBm (good)`;
  if (rssi >= -80) return `${rssi} dBm (fair)`;
  return `${rssi} dBm (poor — pindahkan ESP32 lebih dekat)`;
}
function fmtBattery(b) {
  if (b === undefined || b === null) return '?';
  if (b >= 80) return `${b}% ✓`;
  if (b >= 30) return `${b}% (OK)`;
  return `${b}% ⚠️ low — ganti baterai sebelum pairing`;
}
async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  console.log('==================================================');
  console.log(' Luckey BLE Scan Debug (read-only, no side-effect)');
  console.log('==================================================\n');
  console.log(`Scan duration: ${SCAN_SECS} seconds\n`);

  // ----- Open DB & load MQTT credentials -----
  const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'luckey.db');
  const store = new Store(dbPath);
  const mqttCreds = loadCredentials(store, process.env, 'mqtt').values;
  if (!mqttCreds.url) {
    console.error('❌ MQTT credentials belum di-set di Pengaturan.\n');
    process.exit(1);
  }
  console.log(`MQTT broker: ${mqttCreds.url}\n`);

  // ----- Connect MQTT -----
  console.log('[1/4] Connecting MQTT broker...');
  const transport = new MqttTransport({
    logger: { log: () => {}, warn: console.warn, error: console.error },
  });
  transport.applyCredentials(toClientShape(mqttCreds));
  const t0 = Date.now();
  while (!transport.connected && Date.now() - t0 < 15_000) {
    if (transport.connectError) {
      console.error(`     ❌ MQTT connect FAILED: ${transport.connectError}\n`);
      process.exit(1);
    }
    await sleep(200);
  }
  if (!transport.connected) {
    console.error('     ❌ MQTT connect timeout setelah 15 detik.\n');
    process.exit(1);
  }
  console.log('     ✓ connected\n');

  // ----- Start NobleMqttBridge -----
  console.log('[2/4] Starting in-process noble↔MQTT bridge...');
  const bridge = new NobleMqttBridge({
    transport,
    gatewayId: 'auto',
    logger: { log: () => {}, warn: console.warn, error: console.error },
  });
  await bridge.start();
  const endpoint = bridge.getEndpoint();
  console.log(`     ✓ bound at ${endpoint.url}\n`);

  // ----- Wait for gateway -----
  console.log('[3/4] Menunggu ESP32 gateway online...');
  const waitStart = Date.now();
  let onlineGateways = [];
  while (Date.now() - waitStart < GATEWAY_WAIT_MS) {
    const status = transport.getStatus();
    onlineGateways = (status.gateways || []).filter((g) => g.status === 'online');
    if (onlineGateways.length > 0) break;
    process.stdout.write('.');
    await sleep(1500);
  }
  console.log('');
  if (onlineGateways.length === 0) {
    console.error('     ❌ Tidak ada ESP32 gateway online setelah 60 detik.\n');
    process.exit(1);
  }
  const chosenGw = onlineGateways[0];
  console.log(`     ✓ gateway "${chosenGw.gateway_id}" online\n`);
  bridge._pickGatewayId = () => chosenGw.gateway_id;

  // ----- Scan -----
  console.log(`[4/4] BLE scan ${SCAN_SECS}s via gateway "${chosenGw.gateway_id}"...`);
  const client = new TTLockClient({
    scannerType: 'noble-websocket',
    scannerOptions: {
      websocketHost: endpoint.host,
      websocketPort: endpoint.port,
      websocketAesKey: '',
      websocketUsername: '',
      websocketPassword: '',
    },
    lockData: [],
  });

  const ready = await client.prepareBTService();
  if (!ready) {
    console.error('     ❌ BLE service tidak ready (cek bridge log).\n');
    process.exit(1);
  }

  const discovered = new Map();
  client.on('foundLock', (lock) => {
    const mac = normalizeMac(lock.getAddress());
    const existing = discovered.get(mac);
    const entry = {
      lock,
      lastSeenAt: Date.now(),
      rssi: lock.getRssi(),
      battery: lock.getBattery(),
      name: lock.getName ? lock.getName() : null,
      isInited: lock.isInitialized(),
      seenCount: (existing?.seenCount || 0) + 1,
    };
    discovered.set(mac, entry);
    if (!existing) {
      console.log(`     [NEW] ${macToColon(mac)} name="${entry.name || '?'}" RSSI=${entry.rssi} inited=${entry.isInited}`);
    }
  });

  await client.startScanLock();
  for (let i = 0; i < SCAN_SECS; i++) {
    await sleep(1000);
    if (i % 5 === 4) {
      process.stdout.write(`  [${i + 1}s, ${discovered.size} unique]\n     `);
    } else {
      process.stdout.write('.');
    }
  }
  await client.stopScanLock();
  console.log('\n');

  // ----- Report -----
  console.log('==================================================');
  console.log(` SCAN RESULT: ${discovered.size} unique BLE device(s)`);
  console.log('==================================================\n');

  if (discovered.size === 0) {
    console.log('❌ No TTLock devices detected.\n');
    console.log('   Possible causes:');
    console.log('   - Lock terlalu jauh dari ESP32 (target: < 5m line-of-sight)');
    console.log('   - Lock dalam deep sleep — coba tap keypad untuk wake');
    console.log('   - Baterai lock habis — LED tidak nyala');
    console.log('   - Lock bukan model TTLock (cek brand/model)');
    console.log('   - ESP32 BLE adapter belum init — cek serial monitor\n');
  } else {
    const sorted = [...discovered.values()].sort((a, b) => {
      if (a.isInited !== b.isInited) return a.isInited ? 1 : -1;
      return (b.rssi || -200) - (a.rssi || -200);
    });
    sorted.forEach((entry, i) => {
      const mac = normalizeMac(entry.lock.getAddress());
      console.log(`[${i + 1}] ${macToColon(mac)}`);
      console.log(`    name:           ${entry.name || '(unknown)'}`);
      console.log(`    RSSI:           ${fmtRssi(entry.rssi)}`);
      console.log(`    battery:        ${fmtBattery(entry.battery)}`);
      console.log(`    isInitialized:  ${entry.isInited}`);
      console.log(`    seen count:     ${entry.seenCount}`);
      if (entry.isInited) {
        console.log(`    status:         ⚠️  ALREADY PAIRED (isInitialized=true).`);
        console.log(`                    Unpair via bridge (butuh lockData di DB):`);
        console.log(`                      node scripts/unpair-ttlock-ble.js ${mac}`);
        console.log(`                    Atau factory reset fisik / kunci mekanik (S8503: putar kunci 5×).`);
      } else {
        console.log(`    status:         ✓ READY TO PAIR (factory reset state).`);
        console.log(`                    Jalankan: node scripts/pair-ttlock-ble.js`);
      }
      console.log('');
    });
  }

  // ----- Cleanup -----
  await bridge.stop?.();
  await transport.disconnect?.();
  process.exit(0);
}

main().catch((e) => {
  console.error('\n❌ FATAL:', e.message);
  console.error(e.stack);
  process.exit(1);
});
