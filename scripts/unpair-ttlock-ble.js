#!/usr/bin/env node
'use strict';

/**
 * Unpair TTLock smartlock via Simplo Bridge (BLE `resetLock` command).
 *
 * Catatan: untuk operator sehari-hari, cukup klik "Reset & lepaskan" di
 * Luckey UI → Smartlock (otomatis reset + unbind).
 *
 * Mengembalikan lock ke factory state (isInitialized=false) tanpa tombol
 * reset fisik — asalkan Luckey masih punya lockData dari pairing sebelumnya.
 *
 * Penggunaan:
 *
 *   node scripts/unpair-ttlock-ble.js <device_id_atau_mac>
 *   node scripts/unpair-ttlock-ble.js --yes f99a6d3b17c5
 *   node scripts/unpair-ttlock-ble.js --lock-data ./backup-lockData.json f99a6d3b17c5
 *   node scripts/unpair-ttlock-ble.js --skip-db f99a6d3b17c5   # reset lock saja, DB tidak diubah
 *
 * Prasyarat:
 *   - lock_data_json tersimpan di DB (hasil pairing wizard), ATAU file --lock-data
 *   - ESP32 gateway online di MQTT
 *   - Luckey server lain TIDAK sedang memakai bridge ke gateway yang sama
 *
 * Setelah sukses, verifikasi:
 *   node scripts/ble-scan-debug.js   → isInitialized: false
 *   node scripts/pair-ttlock-ble.js  → pair ulang
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { Store } = require('../src/db');
const { loadCredentials, toClientShape } = require('../src/settings');
const {
  MqttTransport,
  NobleMqttBridge,
} = require('../src/ttlock-ble');
const {
  TTLockClient,
  ensurePairedLock,
  registerKnownLockMacs,
} = require('../src/ttlock-ble/sdk-loader');

const GATEWAY_WAIT_MS = 60_000;
const RESET_TIMEOUT_MS = 60_000;
const MAX_CONNECT_ATTEMPTS = 3;
const CONNECT_TIMEOUT_PER_ATTEMPT = 60_000;

const args = process.argv.slice(2);
const SKIP_DB = args.includes('--skip-db');
const AUTO_YES = args.includes('--yes') || process.env.UNPAIR_YES === '1';
const lockDataIdx = args.indexOf('--lock-data');
const lockDataFile = lockDataIdx >= 0 ? args[lockDataIdx + 1] : null;
const positional = args.filter((a, i) => {
  if (a.startsWith('--')) return false;
  if (lockDataIdx >= 0 && i === lockDataIdx + 1) return false;
  return true;
});
const deviceArg = positional[0] || null;

function normalizeMac(input) {
  return String(input || '').toLowerCase().replace(/[^0-9a-f]/g, '');
}
function macToColon(mac12) {
  return mac12.match(/.{2}/g).join(':').toUpperCase();
}
async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (a) => {
      rl.close();
      resolve(a.trim());
    });
  });
}

function hydrateLockData(lock, lockDataObj) {
  if (!lockDataObj?.privateData?.aesKey) {
    throw new Error('lockData tidak punya privateData.aesKey — tidak bisa reset via BLE');
  }
  if (typeof lock.updateLockData !== 'function') {
    throw new Error('SDK lock tidak support updateLockData');
  }
  lock.updateLockData(lockDataObj);
  if (
    Array.isArray(lockDataObj.featureList) &&
    lockDataObj.featureList.length > 0 &&
    (!lock.featureList || typeof lock.featureList.size !== 'number' || lock.featureList.size === 0)
  ) {
    lock.featureList = new Set(lockDataObj.featureList);
  }
  return lock;
}

async function resetLockConnectState(lock) {
  await sleep(3000);
  try { lock.connecting = false; } catch (_) {}
  try {
    const bt = lock.device;
    if (bt) {
      bt.connecting = false;
      const noble = bt.device;
      if (noble) {
        noble.connecting = false;
        if (typeof noble.resetBusy === 'function') noble.resetBusy();
      }
    }
  } catch (_) {}
  try {
    if (typeof lock.isConnected === 'function' && lock.isConnected()) {
      await lock.disconnect();
    }
  } catch (_) {}
}

async function setupBridge() {
  const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'luckey.db');
  const store = new Store(dbPath);
  const mqttCreds = loadCredentials(store, process.env, 'mqtt').values;
  if (!mqttCreds.url) {
    throw new Error('MQTT credentials belum di-set. Isi di Luckey UI → Pengaturan → MQTT Broker.');
  }

  console.log(`MQTT broker: ${mqttCreds.url}`);
  console.log('[1/5] Connecting MQTT broker...');
  const transport = new MqttTransport({
    logger: { log: () => {}, warn: console.warn, error: console.error },
  });
  transport.applyCredentials(toClientShape(mqttCreds));

  const t0 = Date.now();
  while (!transport.connected && Date.now() - t0 < 15_000) {
    if (transport.connectError) {
      throw new Error(`MQTT connect FAILED: ${transport.connectError}`);
    }
    await sleep(200);
  }
  if (!transport.connected) throw new Error('MQTT connect timeout (15s)');
  console.log('     ✓ connected\n');

  console.log('[2/5] Starting in-process noble↔MQTT bridge...');
  const bridge = new NobleMqttBridge({
    transport,
    gatewayId: 'auto',
    logger: { log: () => {}, warn: console.warn, error: console.error },
  });
  await bridge.start();
  const endpoint = bridge.getEndpoint();
  console.log(`     ✓ bound at ${endpoint.url}\n`);

  console.log('[3/5] Menunggu ESP32 gateway online...');
  const waitStart = Date.now();
  let onlineGateways = [];
  while (Date.now() - waitStart < GATEWAY_WAIT_MS) {
    onlineGateways = (transport.getStatus().gateways || []).filter((g) => g.status === 'online');
    if (onlineGateways.length > 0) break;
    process.stdout.write('.');
    await sleep(1500);
  }
  console.log('');
  if (onlineGateways.length === 0) {
    throw new Error('Tidak ada ESP32 gateway online setelah 60 detik.');
  }
  const chosenGw = onlineGateways[0];
  console.log(`     ✓ gateway "${chosenGw.gateway_id}" online\n`);
  bridge._pickGatewayId = () => chosenGw.gateway_id;

  return { store, transport, bridge, endpoint, chosenGw };
}

async function main() {
  console.log('==================================================');
  console.log(' Luckey TTLock BLE Unpair (resetLock via bridge)');
  console.log('==================================================\n');

  if (!deviceArg) {
    console.error('Usage: node scripts/unpair-ttlock-ble.js <device_id_atau_mac>');
    console.error('       node scripts/unpair-ttlock-ble.js --yes f99a6d3b17c5');
    console.error('       node scripts/unpair-ttlock-ble.js --lock-data ./backup.json <mac>');
    process.exit(1);
  }

  const targetMac = normalizeMac(deviceArg);
  if (targetMac.length !== 12) {
    console.error(`❌ MAC/device_id tidak valid: ${deviceArg}`);
    process.exit(1);
  }

  const { store, transport, bridge, endpoint, chosenGw } = await setupBridge();

  let row = store.getTtlockBleLock(targetMac);
  let lockDataObj = null;

  if (lockDataFile) {
    console.log(`[4/5] Memuat lockData dari file: ${lockDataFile}`);
    try {
      lockDataObj = JSON.parse(fs.readFileSync(lockDataFile, 'utf8'));
    } catch (e) {
      throw new Error(`Gagal baca --lock-data: ${e.message}`);
    }
    if (!row) {
      row = {
        device_id: targetMac,
        lock_mac: targetMac,
        lock_alias: lockDataObj.name || null,
        lock_data_json: JSON.stringify(lockDataObj),
        gateway_id: chosenGw.gateway_id,
      };
      console.log('     (tidak ada row di DB — pakai MAC dari argumen + file lockData)\n');
    }
  } else if (row) {
    try {
      lockDataObj = JSON.parse(row.lock_data_json);
    } catch (e) {
      throw new Error(`lock_data_json di DB corrupt untuk ${targetMac}: ${e.message}`);
    }
  } else {
    console.error(`❌ Lock ${macToColon(targetMac)} tidak punya lockData di DB.`);
    console.error('');
    console.error('   Reset via Simplo Bridge butuh credential pairing (AES key + admin).');
    console.error('   Tanpa lockData, BLE reset tidak bisa dilakukan dari server.');
    console.error('');
    console.error('   Opsi:');
    console.error('   1. Kalau punya backup lockData dari pairing wizard:');
    console.error(`      node scripts/unpair-ttlock-ble.js --lock-data ./lockData.json ${targetMac}`);
    console.error('   2. S8503 tanpa lubang reset: pakai kunci mekanik — putar arah buka,');
    console.error('      tahan sampai 3 beep, ulangi 5×, lalu masukkan 000# di keypad.');
    console.error('   3. Cek lubang reset kecil di dalam baterai (jarum/paperclip).');
    process.exit(1);
  }

  if (!lockDataObj?.privateData?.aesKey) {
    throw new Error('lockData tidak lengkap (missing aesKey) — tidak bisa authenticate ke lock');
  }

  const alias = row.lock_alias || store.getSmartlock(targetMac)?.name || macToColon(targetMac);
  console.log(`[4/5] Target lock: ${alias}`);
  console.log(`      MAC: ${macToColon(targetMac)}`);
  console.log(`      Gateway: ${row.gateway_id || chosenGw.gateway_id}`);
  console.log(`      AES key: ${lockDataObj.privateData.aesKey.slice(0, 8)}... (ok)\n`);

  if (!AUTO_YES) {
    console.log('⚠️  PERMANEN: lock akan di-reset ke factory state.');
    console.log('   Semua PIN/fingerprint/card di lock terhapus.');
    console.log('   Credential pairing lama di Luckey juga akan dihapus dari DB.\n');
    const confirm = await ask('Lanjutkan unpair? [y/N]: ');
    if (confirm.toLowerCase() !== 'y' && confirm.toLowerCase() !== 'yes') {
      console.log('Dibatalkan.');
      process.exit(0);
    }
  }

  registerKnownLockMacs([targetMac]);

  const client = new TTLockClient({
    scannerType: 'noble-websocket',
    scannerOptions: {
      websocketHost: endpoint.host,
      websocketPort: endpoint.port,
      websocketAesKey: '',
      websocketUsername: '',
      websocketPassword: '',
    },
    lockData: [lockDataObj],
  });

  const ready = await client.prepareBTService();
  if (!ready) throw new Error('BLE service tidak ready via bridge');

  console.log(`[5/5] Connect & resetLock via gateway "${chosenGw.gateway_id}"...`);
  console.log('      🔔 TAP KEYPAD LOCK sekarang (wake BLE advertising)\n');

  const lock = await ensurePairedLock(client, row);
  hydrateLockData(lock, lockDataObj);

  let connected = false;
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS && !connected; attempt++) {
    console.log(`      [connect ${attempt}/${MAX_CONNECT_ATTEMPTS}]${
      attempt > 1 ? ' — TAP KEYPAD LAGI!' : ''}`);
    try {
      connected = await Promise.race([
        lock.connect(),
        sleep(CONNECT_TIMEOUT_PER_ATTEMPT).then(() => false),
      ]);
    } catch (e) {
      console.log(`      connect error: ${e.message}`);
      connected = false;
    }
    if (!connected) await resetLockConnectState(lock);
    if (!connected && attempt < MAX_CONNECT_ATTEMPTS) {
      console.log('      Connect gagal, tunggu 8 detik...');
      await sleep(8000);
    }
  }

  if (!connected) {
    throw new Error(
      'Connect gagal setelah 3 attempts. Tap keypad lock lalu jalankan ulang.'
    );
  }
  console.log('      ✓ BLE connected, mengirim resetLock...');

  let resetOk = false;
  try {
    resetOk = await Promise.race([
      lock.resetLock(),
      sleep(RESET_TIMEOUT_MS).then(() => {
        throw new Error('resetLock timeout');
      }),
    ]);
  } catch (e) {
    try { await lock.disconnect(); } catch (_) {}
    throw new Error(`resetLock gagal: ${e.message}`);
  }

  if (!resetOk) {
    throw new Error('resetLock returned false — admin login atau command ditolak lock');
  }
  console.log('      ✓ resetLock OK — lock kembali ke factory state\n');

  if (!SKIP_DB) {
    const hadSmartlock = !!store.getSmartlock(targetMac);
    const deletedSmartlock = store.unregisterSmartlock(targetMac);
    const deletedBle = store.deleteTtlockBleLock(targetMac);
    if (deletedSmartlock || deletedBle || hadSmartlock) {
      console.log('     ✓ Credential dihapus dari Luckey DB');
    } else {
      console.log('     (tidak ada row di DB — hanya reset fisik lock)');
    }
  } else {
    console.log('     (--skip-db: credential di DB tidak diubah)');
  }

  console.log('\n==================================================');
  console.log(' UNPAIR SELESAI');
  console.log('==================================================');
  console.log('Verifikasi:  node scripts/ble-scan-debug.js');
  console.log('             → isInitialized harus false');
  console.log('Pair ulang:  node scripts/pair-ttlock-ble.js\n');

  try { await bridge.stop(); } catch (_) {}
  try { transport.client && transport.client.end(true); } catch (_) {}
  process.exit(0);
}

main().catch((e) => {
  console.error(`\n❌ FATAL: ${e.message}\n`);
  process.exit(1);
});
