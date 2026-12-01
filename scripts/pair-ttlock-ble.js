#!/usr/bin/env node
'use strict';

/**
 * Pairing wizard untuk TTLock smartlock via ESP32 BLE bridge.
 *
 * Penggunaan:
 *
 *   node scripts/pair-ttlock-ble.js
 *
 * Apa yang dilakukan:
 *
 *   1. Connect ke MQTT broker pakai credentials dari DB
 *   2. Wait minimal 1 ESP32 gateway ONLINE
 *   3. Start ttlock-sdk-js scanner via in-process WebSocket bridge → MQTT
 *   4. Scan 20-30 detik, list semua TTLock device yang BLE-visible
 *   5. Pilih lock yang factory-reset (isInitialized=false)
 *   6. Run `lock.initLock()` flow (init → AES key → add admin → calibrate)
 *   7. Extract lockData, prompt device_id & alias, simpan ke DB
 *   8. Opsional: auto-register sebagai smartlock (platform=ttlock-ble-mqtt)
 *
 * Prasyarat:
 *
 *   ⚠️ Lock HARUS dalam pairing mode (factory reset)
 *      → press reset hole/button selama ~5 detik sampai LED kedip cepat.
 *      → LED biasanya kedip biru-merah bergantian = pairing mode aktif.
 *      → Window pairing biasanya cuma 30-60 detik, jangan keduluan.
 *
 *   ⚠️ Factory reset PERMANEN — lock terhapus dari akun TTLock app Anda.
 *      Lock hanya bisa di-control via Luckey setelah pairing ini selesai.
 *
 *   ⚠️ ESP32 harus dalam jangkauan BLE lock (max ~10-15m line-of-sight,
 *      5-8m kalau ada dinding).
 *
 * Kalau gagal di tengah jalan:
 *
 *   - Lock tidak rusak. Reset ulang dan coba lagi.
 *   - Cek serial monitor ESP32 (`pio device monitor`) untuk lihat BLE log.
 *   - Cek log MQTT broker — pastikan command/event lewat normal.
 *   - Pastikan tidak ada Luckey server lain yang lagi running & subscribe
 *     ke ESP32 yang sama (akan rebut session).
 */

const path = require('node:path');
const readline = require('node:readline');
const { Store } = require('../src/db');
const { loadCredentials, toClientShape } = require('../src/settings');
const {
  MqttTransport,
  NobleMqttBridge,
} = require('../src/ttlock-ble');
// Use safe loader (stubs native noble — see sdk-loader.js for rationale).
const { TTLockClient } = require('../src/ttlock-ble/sdk-loader');

// --- Constants ---
const SCAN_DURATION_MS = 25_000;
const GATEWAY_WAIT_MS = 60_000;
const PAIR_TIMEOUT_MS = 60_000;

// FORCE PAIR mode — bypass isInitialized guard. Berguna untuk lock yang
// sudah orphan (admin key di lock tapi sudah delete dari TTLock cloud) —
// some firmware tetap accept initLock() sequence walau sudah inited.
//   Enable via: FORCE_PAIR=1 node scripts/pair-ttlock-ble.js
//   Atau:       node scripts/pair-ttlock-ble.js --force
const FORCE_PAIR = process.env.FORCE_PAIR === '1' || process.argv.includes('--force');

function normalizeMac(input) {
  return String(input || '').toLowerCase().replace(/[^0-9a-f]/g, '');
}
function cliFlag(name) {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return null;
}
const CLI_MAC = normalizeMac(cliFlag('--mac') || process.env.PAIR_MAC || '');
const CLI_ALIAS = cliFlag('--alias') || process.env.PAIR_ALIAS || '';
const CLI_GATEWAY = cliFlag('--gateway') || process.env.PAIR_GATEWAY || '';
const NON_INTERACTIVE = !!(CLI_MAC || process.argv.includes('--yes'));

// --- Setup readline ---
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});
function ask(question) {
  return new Promise((resolve) => rl.question(question, (a) => resolve(a.trim())));
}
function pickFromList(items, label) {
  if (items.length === 0) {
    console.log(`(${label}) Tidak ada pilihan tersedia.`);
    return Promise.resolve(null);
  }
  console.log(`\nPilih ${label}:`);
  items.forEach((it, i) => console.log(`  [${i + 1}] ${it.label}`));
  console.log(`  [0] Batal\n`);
  return ask(`Pilih nomor [1-${items.length}, 0=batal]: `).then((ans) => {
    const n = parseInt(ans, 10);
    if (!n || n < 1 || n > items.length) return null;
    return items[n - 1].value;
  });
}

// --- Helpers ---
function fmtRssi(rssi) {
  if (typeof rssi !== 'number') return '?';
  const s = `${rssi} dBm`;
  if (rssi >= -60) return `${s} (excellent)`;
  if (rssi >= -70) return `${s} (good)`;
  if (rssi >= -80) return `${s} (fair)`;
  return `${s} (poor)`;
}
function macToColon(mac12) {
  return mac12.match(/.{2}/g).join(':').toUpperCase();
}
async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** Reset SDK connect state setelah wizard timeout / gagal connect. */
async function resetLockConnectState(lock) {
  // Tunggu in-flight BLE ops settle — disconnect prematur → "connection canceled!"
  await sleep(3000);
  try { lock.connecting = false; } catch (_) {}
  try {
    const bt = lock.device;
    if (bt) {
      bt.connected = false;
      bt.connecting = false;
      const noble = bt.device;
      if (noble) {
        noble.connected = false;
        noble.connecting = false;
        if (typeof noble.resetBusy === 'function') noble.resetBusy();
      }
    }
  } catch (_) {}
  // Hanya disconnect kalau benar-benar connected — avoid cancelConnect race.
  try {
    if (typeof lock.isConnected === 'function' && lock.isConnected()) {
      await lock.disconnect();
    }
  } catch (_) {}
}

async function main() {
  console.log('==================================================');
  console.log(' Luckey TTLock BLE Pairing Wizard');
  console.log('==================================================\n');

  // ----- 1. Open DB & load MQTT credentials -----
  const dbPath = process.env.DB_PATH
    || path.join(__dirname, '..', 'data', 'luckey.db');
  console.log(`[1/8] Buka DB: ${dbPath}`);
  const store = new Store(dbPath);
  const mqttCreds = loadCredentials(store, process.env, 'mqtt').values;
  if (!mqttCreds.url) {
    console.error('\n❌ MQTT credentials belum di-set di Pengaturan.');
    console.error('   Buka Luckey UI → Pengaturan → MQTT Broker, isi dulu, baru jalankan wizard.\n');
    process.exit(1);
  }
  console.log(`     MQTT broker: ${mqttCreds.url}`);

  // ----- 2. Connect MQTT + start bridge -----
  console.log('\n[2/8] Connecting MQTT broker...');
  const transport = new MqttTransport({ logger: { log: () => {}, warn: console.warn, error: console.error } });
  transport.applyCredentials(toClientShape(mqttCreds));
  // Wait for connect
  const t0 = Date.now();
  while (!transport.connected && Date.now() - t0 < 15_000) {
    if (transport.connectError) {
      console.error(`     ❌ MQTT connect FAILED: ${transport.connectError}`);
      process.exit(1);
    }
    await sleep(200);
  }
  if (!transport.connected) {
    console.error('     ❌ MQTT connect timeout setelah 15 detik.');
    process.exit(1);
  }
  console.log('     ✓ MQTT connected\n');

  console.log('[3/8] Starting in-process noble↔MQTT bridge...');
  const bridge = new NobleMqttBridge({
    transport,
    gatewayId: 'auto',
    logger: { log: () => {}, warn: console.warn, error: console.error },
  });
  await bridge.start();
  const endpoint = bridge.getEndpoint();
  console.log(`     ✓ Bridge bound at ${endpoint.url}\n`);

  // ----- 3. Wait for at least 1 gateway ONLINE -----
  console.log('[4/8] Menunggu ESP32 gateway online di MQTT broker...');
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
    console.error('\n❌ Tidak ada ESP32 gateway online setelah 60 detik.');
    console.error('   Cek: ESP32 powered on? WiFi connect? MQTT credentials di firmware sama dengan server?');
    console.error('   Lihat serial log ESP32: pio device monitor (di folder firmware).\n');
    process.exit(1);
  }
  console.log(`     ✓ ${onlineGateways.length} gateway online: ${onlineGateways.map((g) => g.gateway_id).join(', ')}\n`);

  // ----- 4. Pick gateway -----
  let chosenGw;
  if (CLI_GATEWAY) {
    chosenGw = onlineGateways.find((g) => g.gateway_id === CLI_GATEWAY);
    if (!chosenGw) {
      console.error(`❌ Gateway "${CLI_GATEWAY}" tidak online. Tersedia: ${onlineGateways.map((g) => g.gateway_id).join(', ')}`);
      process.exit(1);
    }
    console.log(`[5/8] Gateway "${chosenGw.gateway_id}" (--gateway).\n`);
  } else if (onlineGateways.length === 1) {
    chosenGw = onlineGateways[0];
    console.log(`[5/8] Hanya 1 gateway tersedia: "${chosenGw.gateway_id}" — auto-pilih.\n`);
  } else {
    console.log('[5/8] Pilih gateway untuk pairing:');
    const picked = await pickFromList(
      onlineGateways.map((g) => ({
        label: `${g.gateway_id} (last health ${g.last_health_at ? new Date(g.last_health_at).toLocaleString() : 'unknown'})`,
        value: g,
      })),
      'gateway'
    );
    if (!picked) { console.log('Dibatalkan.'); process.exit(0); }
    chosenGw = picked;
  }

  // Override bridge picker untuk session ini supaya forced ke gateway terpilih.
  bridge._pickGatewayId = () => chosenGw.gateway_id;

  // ----- 5. Init TTLockClient & scan -----
  console.log(`[6/8] Scanning BLE locks via gateway "${chosenGw.gateway_id}"...`);
  console.log('      ⚠️  PASTIKAN LOCK SUDAH FACTORY-RESET & DALAM PAIRING MODE.');
  console.log('         (tekan reset 5 detik → LED kedip cepat biru-merah)\n');

  const client = new TTLockClient({
    scannerType: 'noble-websocket',
    scannerOptions: {
      websocketHost: endpoint.host,
      websocketPort: endpoint.port,
      websocketAesKey: '',     // Phase 1: auth bypass di bridge
      websocketUsername: '',
      websocketPassword: '',
    },
    lockData: [],
  });

  const ready = await client.prepareBTService();
  if (!ready) {
    console.error('     ❌ BLE service tidak ready (cek bridge log).');
    process.exit(1);
  }

  const discovered = new Map(); // MAC -> { lock, lastSeenAt }
  client.on('foundLock', (lock) => {
    const mac = normalizeMac(lock.getAddress());
    const existing = discovered.get(mac);
    // Lock → TTBluetoothDevice (lock.device) → NobleDevice (lock.device.device)
    // → connectable. Inilah yang TTBluetoothDevice.connect() check.
    // Setelah sdk-loader patch, ini selalu true; tapi log raw value kalau
    // suatu hari kita revert/relax patch, biar tetap visible ke operator.
    const nobleDev = lock.device && lock.device.device;
    const connectable = nobleDev && nobleDev.connectable !== undefined
      ? nobleDev.connectable
      : 'unknown';
    discovered.set(mac, {
      lock,
      lastSeenAt: Date.now(),
      rssi: lock.getRssi(),
      battery: lock.getBattery(),
      connectable,
    });
    if (!existing) {
      const name = lock.getName ? lock.getName() : '(unknown)';
      const connFlag = connectable === true
        ? '✓ CONNECTABLE'
        : connectable === false
          ? '✗ NOT-connectable (lock di deep sleep — tap keypad!)'
          : '? connectable=unknown';
      console.log(`      + ${macToColon(mac)}  name="${name}"  RSSI=${fmtRssi(lock.getRssi())}  isInited=${lock.isInitialized()}  ${connFlag}`);
    }
  });

  await client.startScanLock();
  console.log(`      Scanning selama ${SCAN_DURATION_MS / 1000} detik...`);
  for (let i = 0; i < SCAN_DURATION_MS / 1000; i++) {
    await sleep(1000);
    process.stdout.write('.');
  }
  await client.stopScanLock();
  console.log('\n');

  if (discovered.size === 0) {
    console.error('❌ Tidak ada BLE device TTLock terdeteksi.');
    console.error('   Kemungkinan: lock belum dalam pairing mode, atau ESP32 terlalu jauh,');
    console.error('   atau BLE adapter belum ready (cek serial ESP32).');
    process.exit(1);
  }

  // ----- 6. List & pick lock to pair -----
  const candidates = [...discovered.values()];
  // Sort: not-yet-initialized (pairing-mode) first, by RSSI desc
  candidates.sort((a, b) => {
    const ai = a.lock.isInitialized() ? 1 : 0;
    const bi = b.lock.isInitialized() ? 1 : 0;
    if (ai !== bi) return ai - bi;
    return (b.rssi || -200) - (a.rssi || -200);
  });

  console.log('[7/8] Pilih lock untuk di-pair:');
  if (FORCE_PAIR) {
    console.log('      ⚠️  FORCE_PAIR mode ON — bypass isInitialized guard');
    console.log('      ⚠️  Wizard akan attempt initLock() walau lock sudah inited.');
    console.log('      ⚠️  Kemungkinan fail kalau admin key di lock masih valid.\n');
  }
  candidates.forEach((c, i) => {
    const mac = normalizeMac(c.lock.getAddress());
    const isInit = c.lock.isInitialized();
    const flag = isInit
      ? (FORCE_PAIR
          ? '⚠️  sudah inited (force-pair attempt)'
          : '⚠️  sudah inited (skip — atau factory reset dulu, atau --force)')
      : '✓ pairing-mode (siap di-pair)';
    const connHint = c.connectable === false
      ? ' [⚠️ NOT-connectable: tap keypad lock SEKARANG]'
      : '';
    console.log(`  [${i + 1}] ${macToColon(mac)} RSSI=${fmtRssi(c.rssi)} batt=${c.battery}% ${flag}${connHint}`);
  });
  let picked;
  if (NON_INTERACTIVE && CLI_MAC) {
    picked = candidates.find((c) => normalizeMac(c.lock.getAddress()) === CLI_MAC);
    if (!picked) {
      console.error(`\n❌ Lock ${macToColon(CLI_MAC)} tidak terdeteksi saat scan. Tap keypad lalu coba lagi.`);
      process.exit(1);
    }
    console.log(`\n      Auto-pilih ${macToColon(CLI_MAC)} (--mac)\n`);
  } else {
    console.log('  [0] Batal\n');
    const pickIdx = parseInt(await ask(`Pilih nomor [1-${candidates.length}, 0=batal]: `), 10);
    if (!pickIdx || pickIdx < 1 || pickIdx > candidates.length) {
      console.log('Dibatalkan.'); process.exit(0);
    }
    picked = candidates[pickIdx - 1];
  }
  if (picked.lock.isInitialized() && !FORCE_PAIR) {
    console.log('\n⚠️  Lock ini sudah inited (sudah pernah di-pair sebelumnya).');
    console.log('   Untuk pair ulang, factory reset lock dulu (lihat manual lock), lalu jalankan wizard lagi.');
    console.log('   Atau pakai --force untuk attempt re-init via BLE: node scripts/pair-ttlock-ble.js --force');
    process.exit(1);
  }
  if (picked.lock.isInitialized() && FORCE_PAIR) {
    console.log('\n⚠️  Lock isInitialized=true, attempting FORCE re-init via initLock() sequence...');
    console.log('   Kalau lock firmware allow re-init dari BLE (uncommon tapi possible untuk orphan locks):');
    console.log('     - initLock() akan generate AES key baru di lock');
    console.log('     - Admin key lama di lock di-overwrite');
    console.log('     - Lock bisa di-control sepenuhnya via Luckey setelahnya');
    console.log('   Kalau gagal:');
    console.log('     - Error akan jelas (Auth failed / Lock rejected / Timeout)');
    console.log('     - Lock state tidak berubah (BLE op gagal = no side-effect)');
    console.log('     - Perlu hardware reset (lihat manual / forum lock model Anda)\n');
    const confirm = await ask('Lanjutkan force-pair? [y/N]: ');
    if (confirm.toLowerCase() !== 'y' && confirm.toLowerCase() !== 'yes') {
      console.log('Dibatalkan.'); process.exit(0);
    }
  }

  // ----- 7. Pair! -----
  console.log(`\n[8/8] Pairing dengan ${macToColon(normalizeMac(picked.lock.getAddress()))}...`);
  console.log('      Ini bisa makan waktu 30-60 detik. Jangan matikan ESP32.');
  console.log('');
  console.log('      🔔 TAP KEYPAD LOCK SEKARANG untuk wake (boost BLE advertising)');
  console.log('      🔔 Kalau perlu, tap berulang setiap 5 detik selama wizard connect.');
  console.log('');
  const lock = picked.lock;

  // Connect dengan retry — TTLock fast-advertising window cuma 30-60 detik
  // setelah keypad tap. Kalau scan/prompt user butuh waktu, advertising
  // sudah balik ke deep sleep saat connect dipanggil. Retry 3× dengan
  // delay 8s antara attempts; user diminta tap keypad lagi setiap retry.
  const MAX_CONNECT_ATTEMPTS = 3;
  // 60s: readBasicInfo (~12s timeouts) + discoverCharacteristics + subscribe.
  const CONNECT_TIMEOUT_PER_ATTEMPT = 60_000;
  let connected = false;
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS && !connected; attempt++) {
    console.log(`      [connect attempt ${attempt}/${MAX_CONNECT_ATTEMPTS}] ${
      attempt === 1 ? '' : '— TAP KEYPAD LAGI sekarang!'}`);
    try {
      connected = await Promise.race([
        lock.connect(),
        sleep(CONNECT_TIMEOUT_PER_ATTEMPT).then(() => false),
      ]);
    } catch (e) {
      console.log(`      [connect attempt ${attempt}] error: ${e.message}`);
      connected = false;
    }
    if (!connected) {
      await resetLockConnectState(lock);
    }
    if (!connected && attempt < MAX_CONNECT_ATTEMPTS) {
      console.log(`      Connect attempt ${attempt} gagal. Tunggu 8 detik, tap keypad lock untuk wake...`);
      await sleep(8000);
    }
  }
  if (!connected) {
    console.error(`      ❌ Connect gagal setelah ${MAX_CONNECT_ATTEMPTS} attempts.`);
    console.error('      Kemungkinan: lock tidak dalam fast-advertising mode (deep sleep),');
    console.error('      atau ESP32 terlalu jauh. Coba:');
    console.error('        - Dekatkan ESP32 ke lock (target RSSI > -60 dBm)');
    console.error('        - Tap keypad lock RIGHT BEFORE jalankan wizard');
    console.error('        - Pastikan lock tidak ada client BLE lain (TTLock app close, dst)');
    process.exit(1);
  }
  console.log('      ✓ BLE connect OK, initialize...');
  if (!lock.isConnected?.() && !lock.device?.connected) {
    console.error('      ❌ Link dropped sebelum initLock — coba wizard ulang, tap keypad saat connect.');
    process.exit(1);
  }
  console.log('');
  console.log('      🔔 TAP KEYPAD LOCK SEKARANG (initLock butuh lock awake!)');
  console.log('         Tap berulang setiap 3-5 detik sampai pairing selesai.');
  console.log('');

  let inited;
  try {
    inited = await Promise.race([
      lock.initLock(),
      sleep(PAIR_TIMEOUT_MS).then(() => { throw new Error('initLock timeout'); }),
    ]);
  } catch (e) {
    console.error(`      ❌ initLock FAILED: ${e.message}`);
    try { await lock.disconnect(); } catch (_) {}
    process.exit(1);
  }
  if (!inited) {
    console.error('      ❌ initLock returned false');
    process.exit(1);
  }
  console.log('      ✓ Lock initialized & paired\n');

  // ----- 8. Extract lockData -----
  const allLockData = client.getLockData();
  const macTarget = normalizeMac(lock.getAddress());
  const myLockData = allLockData.find((d) => normalizeMac(d.address) === macTarget);
  if (!myLockData) {
    console.error('❌ lockData tidak ketemu di client setelah pairing — anomali SDK.');
    console.error('   Coba run wizard ulang. Lock mungkin perlu factory reset lagi.');
    process.exit(1);
  }

  console.log('--------------------------------------------------');
  console.log(' Pairing SUKSES! Detail lock:');
  console.log('--------------------------------------------------');
  console.log(`   MAC         : ${macToColon(macTarget)}`);
  console.log(`   Battery     : ${myLockData.battery}%`);
  console.log(`   RSSI        : ${fmtRssi(myLockData.rssi)}`);
  console.log(`   AES Key     : ${myLockData.privateData.aesKey ? myLockData.privateData.aesKey.slice(0, 8) + '... (truncated)' : '(missing!)'}`);
  console.log(`   Admin PIN   : ${myLockData.privateData.admin && myLockData.privateData.admin.adminPs ? '✓ set (' + String(myLockData.privateData.admin.adminPs).length + ' chars)' : '(missing!)'}`);
  console.log('');

  // ----- 9. Prompt for device_id & alias, save to DB -----
  const defaultDeviceId = macTarget;
  const deviceId = NON_INTERACTIVE
    ? (CLI_MAC || defaultDeviceId)
    : ((await ask(`Device ID untuk lock ini [default: ${defaultDeviceId}]: `)) || defaultDeviceId);

  const lockAlias = NON_INTERACTIVE
    ? CLI_ALIAS
    : await ask('Alias / nama lock (opsional, mis. "Kamar 101"): ');

  // Note: ttlock_ble_locks punya FK ke smartlocks(device_id), jadi
  // smartlock entry WAJIB ada dulu sebelum upsert ke ttlock_ble_locks.
  // Wizard selalu auto-register smartlock (no prompt) — kalau operator
  // mau ganti room assignment, bisa via UI Smartlocks page nanti.
  try {
    const existing = store.getSmartlock(deviceId);
    if (existing && existing.platform !== 'ttlock-ble-mqtt') {
      throw new Error(
        `device_id "${deviceId}" sudah terdaftar dengan platform "${existing.platform}". ` +
        `Hapus dulu di Luckey UI → Smartlocks, atau pakai device_id berbeda.`
      );
    }
    if (!existing) {
      store.registerSmartlock({
        deviceId,
        platform: 'ttlock-ble-mqtt',
        name: lockAlias || `Simplo Bridge ${macToColon(macTarget).slice(-8)}`,
        notes: `Auto-registered by pairing wizard at ${new Date().toISOString()}`,
      });
      console.log(`\n   ✓ Smartlock terdaftar di tabel smartlocks (platform=ttlock-ble-mqtt)`);
    } else {
      console.log(`\n   ✓ Smartlock sudah ada di tabel smartlocks (re-use)`);
    }

    store.upsertTtlockBleLock({
      deviceId,
      lockMac: macTarget,
      lockAlias: lockAlias || null,
      lockDataJson: JSON.stringify(myLockData),
      gatewayId: chosenGw.gateway_id,
    });
    console.log(`   ✓ lockData tersimpan di tabel ttlock_ble_locks (device_id=${deviceId})`);
    console.log(`   ✓ Buka Luckey UI → Smartlocks untuk assign ke kamar.`);
  } catch (e) {
    console.error(`\n❌ Gagal save ke DB: ${e.message}`);
    console.error('   lockData TIDAK tersimpan. Lock sudah pernah inited (perlu reset ulang kalau mau coba lagi).');
    console.error(`   Untuk import manual nanti, simpan JSON ini di tempat aman:\n${JSON.stringify(myLockData, null, 2)}\n`);
    process.exit(1);
  }

  // Disconnect lock
  try { await lock.disconnect(); } catch (_) {}

  console.log('\n==================================================');
  console.log(' SELESAI. Lock siap dipakai via Luckey.');
  console.log('==================================================\n');
  console.log('Langkah selanjutnya:');
  console.log('  1. Buka Luckey UI → Smartlocks');
  console.log(`  2. Cari device_id "${deviceId}" → Assign ke kamar`);
  console.log('  3. Buat rental untuk kamar tsb → Generate PIN');
  console.log('  4. (Phase 2) PIN ops via BLE akan jalan otomatis lewat ESP32');
  console.log('');
  console.log('Untuk pair lock berikutnya, jalankan wizard lagi (reset lock dulu).\n');

  // Cleanup — best effort; process.exit() akan close TCP socket sisanya.
  try { await bridge.stop(); } catch (_) {}
  try { transport.client && transport.client.end(true); } catch (_) {}
  rl.close();
  process.exit(0);
}

// --- Graceful shutdown ---
process.on('SIGINT', () => {
  console.log('\n^C — dibatalkan.');
  process.exit(130);
});
process.on('unhandledRejection', (err) => {
  console.error('\n❌ Unhandled error:', err);
  process.exit(1);
});

main().catch((err) => {
  console.error('\n❌ Fatal:', err.stack || err);
  process.exit(1);
});
