'use strict';

const crypto = require('node:crypto');

/**
 * TTLockBleMqttClient — same interface as src/ttlock.js (cloud client)
 * tapi semua BLE op dilakukan via ESP32-S3 gateway lewat MQTT broker
 * instead of TTLock cloud + G2/G3 gateway.
 *
 * Arsitektur:
 *
 *   [Luckey routes/lock-gateway]
 *           │
 *           ▼
 *   [TTLockBleMqttClient]  ←  this file
 *           │ high-level ops (addPin, deletePin, …)
 *           ▼
 *   [ttlock-sdk-js scanner+device]
 *           │ Noble BLE API
 *           ▼
 *   [NobleScannerWebsocket] (built-in di SDK)
 *           │ ws://127.0.0.1:<bridgePort>/noble
 *           ▼
 *   [NobleMqttBridge] (in-process, see noble-mqtt-bridge.js)
 *           │ MQTT pub/sub
 *           ▼
 *   [MQTT Broker (HiveMQ)]
 *           │
 *           ▼
 *   [ESP32-S3 firmware]
 *           │ BLE direct
 *           ▼
 *   [TTLock smartlock]
 *
 * Operasi yang didukung (mirror dari TTLockClient cloud):
 *
 *   - getDeviceSnapshot(deviceId)
 *   - createTempPassword({ deviceId, name, password, effectiveTime, invalidTime })
 *   - deleteTempPassword(passwordId, deviceId)
 *   - listTempPasswords({ deviceId, valid })
 *   - diagnose(deviceId)
 *   - get pinPolicy()
 *
 * deviceId convention: lock MAC normalized (lowercase, no separators).
 * Mapping ke lockData / lockAlias diambil dari DB tabel ttlock_ble_locks.
 *
 * NOTE STATUS IMPLEMENTASI:
 * Modul ini adalah Phase 1 scaffold. Operasi yang touch BLE actual
 * (createTempPassword dst) di-stub dengan error message yang jelas
 * sampai ESP32-S3 firmware + noble-mqtt-bridge selesai diintegrasikan
 * di Fase 2. Interface tetap lengkap supaya UI bisa dipakai untuk
 * test routing + setting.
 */

const TTLOCK_BLE_PLATFORM = 'ttlock-ble-mqtt';
const { isValidLockEventMs } = require('../lock-event-time');

// PIN policy sama dengan TTLock cloud — protocol BLE-nya identik,
// constraint juga sama (4-6 digit angka, gen 6).
const PIN_POLICY = Object.freeze({ min: 4, max: 6, generated: 6 });
// Start efektif jauh di masa lalu (konvensi TTLock SDK / firmware V3: S8503, S503).
// Masa berlaku aktual = endStr (akhir sewa). Tanpa ini PIN tercatat di lock
// tapi tidak bisa dipakai buka pintu.
const GATE_PASSCODE_START = '200001010000';
// Lock TTLock di lapangan memakai waktu lokal Indonesia (WIB, UTC+7).
const LOCK_PIN_TZ_OFFSET_MIN = 7 * 60;

// Timeout untuk berbagai BLE ops. Lock BLE sleep → connect butuh 5-15s
// wake. addPassCode butuh round-trip 5-10s setelah connected.
const CONNECT_TIMEOUT_MS = 25_000;
const OP_TIMEOUT_MS = 35_000;
const BLE_CONNECT_RETRY_MS = 800;
const BLE_OP_RETRY_MS = 800;
const PIN_OP_ATTEMPTS_ROOM = 3;
const PIN_OP_ATTEMPTS_GATE = 3;
const UNLOCK_OP_ATTEMPTS = 3;
const UNLOCK_RETRY_MS = 6_000; // ESP32 phase-2 wake scan ~5s + settle
const WAKE_SCAN_BEFORE_CONNECT_MS = 5_500; // lock ADV burst ~4–5s
const WAKE_SCAN_ROUNDS = 2; // legacy fixed scan (pairing helpers)
const WAKE_SCAN_MAX_MS = 25_000; // unlock: tunggu sampai lock benar-benar terlihat
const WAKE_SCAN_POLL_MS = 200;
const WARM_LINK_MAX_AGE_MS = 4_000; // lock advertise ~5s; link >4s likely stale
const SCAN_TIMEOUT_MS = 45_000;
const BATTERY_SCAN_TIMEOUT_MS = 20_000;
const FOUND_LOCK_CACHE_TTL_MS = 60_000;
const PAIR_SCAN_DEFAULT_SEC = 15;
const PAIR_SCAN_MAX_SEC = 60;
const PAIR_INIT_TIMEOUT_MS = 90_000;
const PAIR_CONNECT_TIMEOUT_MS = 60_000;
// TTLock V3 (S8503, S503, dll): BLE advertising window ~4–5s setelah keypad tap.
// Scan penuh 12s lalu connect → lock sudah sleep walau jarak 10cm.
const PAIR_LOCK_SCAN_MAX_MS = 12_000;
const PAIR_LOCK_FOUND_SETTLE_MS = 250;
const PAIR_LOCK_WAKE_SCAN_MS = 4_000;
const PAIR_CONNECT_ATTEMPTS = 5;
const PAIR_RETRY_GAP_MS = 1_500;
const PAIR_RESET_STATE_MS = 1_500;
// Hold the BLE link open this long after an op so back-to-back operations
// (generate-PIN = delete+add, repeated unlock, operator testing) reuse the
// warm connection and skip the ~4-5s scan+connect cold path entirely.
const KEEP_ALIVE_MS = 12_000;
// Advertising bisa masuk beberapa kali per detik per lock; simpan baterai
// paling sering sekali per menit supaya tidak menghajar SQLite.
const BATTERY_PERSIST_THROTTLE_MS = 60_000;
// ESP32 bisa lepas sesaat dari broker saat GAP connect memblokir loop MQTT-nya;
// LWT langsung menandai gateway "offline" padahal device sehat dan balik dalam
// hitungan detik. Tunggu rejoin sebentar sebelum menggagalkan op (PIN/unlock).
const GATEWAY_REJOIN_WAIT_MS = 45_000;
const GATEWAY_REJOIN_RETRY_WAIT_MS = 8_000;
const GATEWAY_REJOIN_POLL_MS = 500;

class TTLockBleMqttClient {
  constructor({ store, transport, bridge, logger = console } = {}) {
    if (!store) throw new Error('TTLockBleMqttClient: store is required');
    if (!transport) throw new Error('TTLockBleMqttClient: transport is required');
    this.store = store;
    this.transport = transport;
    this.bridge = bridge || null;          // NobleMqttBridge (optional di Phase 1)
    this.logger = logger;

    // Lazy-init SDK client (require-it triggers @abandonware/noble load
    // which can crash on systems without BLE; sdk-loader.js stubs it).
    this._sdk = null;             // { TTLockClient, TTLock, KeyboardPwdType }
    this._sdkClient = null;       // TTLockClient instance
    this._sdkReady = false;
    this._sdkPreparePromise = null;
    this._foundLockCache = new Map();  // mac (12 hex) → { lock, ts }
    this._batteryPersistAt = new Map(); // mac (12 hex) → ts persist terakhir
    this._macToDeviceId = null;         // cache lookup mac → device_id
    this._deviceMutex = new Map();     // deviceId → Promise (serialize ops per lock)
    this._gatewayMutex = new Map();    // gatewayId → Promise (satu ESP32 = satu BLE link)
    this._sdkBleMutex = new Map();     // satu SDK WS session — serialize semua BLE ops
    this._idleDisconnect = new Map();  // deviceId → { lock, timer } (keep-alive)
    this._pairingBusy = false;
    // Kirim/cabut PIN yang sedang menunggu giliran BLE. Sync log harus
    // berhenti di sela pembacaan supaya tidak menahan check-in.
    this._blePriorityWaiters = 0;
  }

  get pinPolicy() { return PIN_POLICY; }

  isConfigured() {
    return this.transport.isConfigured();
  }

  // -------- credential refresh hook (called by settings.applyToClient)
  applyCredentials(/* creds */) {
    // No-op: TTLockBleMqttClient mengambil credentials via shared
    // MqttTransport, yang punya applyCredentials sendiri. Routes
    // server.js akan panggil transport.applyCredentials() langsung.
  }

  // -------- SDK lifecycle ---------------------------------------------

  /**
   * Lazy-init SDK client. Loads ttlock-sdk-js via sdk-loader (which stubs
   * native noble), then instantiates TTLockClient pointed at the
   * in-process MQTT-WebSocket bridge.
   *
   * Re-hydrates lockData dari DB tiap kali pertama kali dipanggil setelah
   * boot — sesudah itu in-memory state SDK ditambah dynamic (pairing baru
   * add ke client.lockData secara otomatis).
   */
  async _getSdkClient() {
    if (this._sdkReady && this._sdkClient) return this._sdkClient;
    if (this._sdkPreparePromise) return this._sdkPreparePromise;

    this._sdkPreparePromise = (async () => {
      this._assertReady();
      const endpoint = this.bridge.getEndpoint();
      if (!endpoint) {
        throw new Error('BLE bridge endpoint belum siap (NobleMqttBridge.start() belum jalan)');
      }

      if (!this._sdk) {
        // Lazy require — kalau gagal load, error muncul saat OP pertama
        // (bukan saat server boot), supaya server lain tetap bisa jalan
        // tanpa TTLock BLE configured.
        this._sdk = require('./sdk-loader');
      }

      // Hydrate lockData dari semua lock yang sudah di-pair
      const rows = this.store.listTtlockBleLocks();
      const lockData = [];
      for (const r of rows) {
        try { lockData.push(JSON.parse(r.lock_data_json)); }
        catch (e) {
          this.logger.warn(
            `[ttlock-ble] gagal parse lock_data_json untuk ${r.device_id}: ${e.message}. Skip.`
          );
        }
      }

      if (typeof this._sdk.registerKnownLockMacs === 'function') {
        this._sdk.registerKnownLockMacs(rows.map((r) => r.lock_mac));
      }

      const client = new this._sdk.TTLockClient({
        scannerType: 'noble-websocket',
        scannerOptions: {
          websocketHost: endpoint.host,
          websocketPort: endpoint.port,
          // Phase 1: auth bypass di NobleMqttBridge (single-tenant lokal).
          websocketAesKey: '',
          websocketUsername: '',
          websocketPassword: '',
        },
        lockData,
      });

      // Cache locks yang terdeteksi via scan untuk fast re-use.
      client.on('foundLock', (lock) => {
        const mac = String(lock.getAddress()).toLowerCase().replace(/[^0-9a-f]/g, '');
        this._foundLockCache.set(mac, { lock, ts: Date.now() });
        this._persistBatteryFromAdvertising(mac, lock);
      });

      const ok = await client.prepareBTService();
      if (!ok) {
        throw new Error(
          'BLE service tidak ready via bridge. Cek MQTT broker & ESP32 gateway status.'
        );
      }
      this.logger.log(`[ttlock-ble] SDK ready (${rows.length} paired locks hydrated)`);

      this._sdkClient = client;
      this._sdkReady = true;
      return client;
    })().catch((e) => {
      this._sdkPreparePromise = null;
      throw e;
    });

    try {
      return await this._sdkPreparePromise;
    } finally {
      this._sdkPreparePromise = null;
    }
  }

  /**
   * Find lock by deviceId (= MAC). Uses cache jika fresh (<60s), else
   * trigger scan singkat sampai lock yang dimaksud muncul.
   *
   * Throws kalau lock tidak ke-discover dalam SCAN_TIMEOUT_MS — biasanya
   * karena lock sleep (sentuh keypad), gateway terlalu jauh, atau lock
   * di-pair ke gateway berbeda yang lagi offline.
   */
  _normalizeMac(mac) {
    return String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  }

  _getLockFromClient(client, targetMac) {
    for (const lock of client.lockDevices.values()) {
      if (this._normalizeMac(lock.getAddress()) === targetMac) return lock;
    }
    return null;
  }

  /**
   * Resolve paired lock for BLE ops. Uses stored MAC + lock_data and
   * connects directly (native TTLock / G2 gateway style) — no scan needed
   * even when lock is asleep. Scan is fallback only.
   */
  async _findLock(deviceId, { afterWakeScan = false } = {}) {
    const row = this._resolveLock(deviceId);
    const targetMac = row.lock_mac;
    const client = await this._getSdkClient();

    if (typeof this._sdk?.registerKnownLockMacs === 'function') {
      this._sdk.registerKnownLockMacs(this.store.listTtlockBleLocks().map((r) => r.lock_mac));
    }

    const cached = this._foundLockCache.get(targetMac);
    if (cached && Date.now() - cached.ts < FOUND_LOCK_CACHE_TTL_MS) {
      return this._hydrateLockData(cached.lock, row);
    }

    const existing = this._getLockFromClient(client, targetMac);
    if (existing && !afterWakeScan) {
      this._foundLockCache.set(targetMac, { lock: existing, ts: Date.now() });
      return this._hydrateLockData(existing, row);
    }

    if (afterWakeScan) {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const fromScan = this._getLockFromClient(client, targetMac);
        if (fromScan) {
          this._foundLockCache.set(targetMac, { lock: fromScan, ts: Date.now() });
          this.logger.log(`[ttlock-ble] lock ${targetMac} materialized from live scan`);
          return this._hydrateLockData(fromScan, row);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    // Primary FAST path: direct connect-by-MAC (skip setelah wake-scan — pakai live materialize).
    if (typeof this._sdk.ensurePairedLock === 'function' && !afterWakeScan) {
      try {
        const lock = await this._sdk.ensurePairedLock(client, row);
        this._foundLockCache.set(targetMac, { lock, ts: Date.now() });
        this.logger.log(`[ttlock-ble] paired lock ${targetMac} ready (direct, no scan)`);
        return this._hydrateLockData(lock, row);
      } catch (e) {
        this.logger.warn(`[ttlock-ble] direct materialize failed: ${e.message} — fallback scan`);
      }
    }

    if (afterWakeScan && typeof this._sdk.ensurePairedLock === 'function') {
      try {
        const lock = await this._sdk.ensurePairedLock(client, row);
        this._foundLockCache.set(targetMac, { lock, ts: Date.now() });
        this.logger.log(`[ttlock-ble] lock ${targetMac} ready via live peripheral wait`);
        return this._hydrateLockData(lock, row);
      } catch (e) {
        this.logger.warn(`[ttlock-ble] live peripheral materialize failed: ${e.message}`);
      }
    }

    const scanned = await this._scanForLock(
      client, row, targetMac, deviceId,
      afterWakeScan ? 15_000 : SCAN_TIMEOUT_MS
    );
    return this._hydrateLockData(scanned, row);
  }

  /**
   * The SDK keys stored lockData by device.address (UPPERCASE colon MAC) and
   * only attaches it to a TTLock at scan-result time if the address matches
   * exactly. Re-paired/imported locks frequently miss this match → the lock
   * object ends up WITHOUT privateData.aesKey/admin → "No AES key for lock"
   * and "No PassCode support". Force-attach the stored lock_data here so every
   * resolved lock has its credentials, regardless of address-format quirks.
   */
  _hydrateLockData(lock, row) {
    try {
      if (!row?.lock_data_json) return lock;
      if (typeof lock.updateLockData !== 'function') return lock;

      const data = JSON.parse(row.lock_data_json);
      if (!data?.privateData?.aesKey) {
        this.logger.warn(`[ttlock-ble] stored lock_data for ${row.lock_mac} has no aesKey — cannot hydrate`);
        return lock;
      }
      // Always re-apply DB credentials — jangan skip hanya karena lock sudah
      // punya aesKey in-memory (bisa stale / incomplete admin object).
      lock.updateLockData(data);
      // Restore featureList (SDK updateLockData doesn't) so _ensureFeatures
      // can skip the searchDeviceFeature round-trip.
      if (
        Array.isArray(data.featureList) &&
        data.featureList.length > 0 &&
        (!lock.featureList || typeof lock.featureList.size !== 'number' || lock.featureList.size === 0)
      ) {
        lock.featureList = new Set(data.featureList);
      }
      this.logger.log(`[ttlock-ble] lock ${row.lock_mac} credentials hydrated from DB (aesKey+admin)`);
    } catch (e) {
      this.logger.warn(`[ttlock-ble] _hydrateLockData failed: ${e.message}`);
    }
    return lock;
  }

  /**
   * Fallback: BLE scan until lock advertises (pairing-mode / awake only).
   */
  _scanForLock(client, row, targetMac, deviceId, timeoutMs = SCAN_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, lock) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        client.removeListener('foundLock', onFound);
        client.stopScanLock().catch(() => {}).finally(() => {
          if (err) reject(err); else resolve(lock);
        });
      };
      const onFound = (lock) => {
        const mac = this._normalizeMac(lock.getAddress());
        if (mac === targetMac) finish(null, lock);
      };
      // 'foundLock' only fires the FIRST time a device is discovered. If the
      // lock is already in client.lockDevices (e.g. materialized by a late
      // ensurePairedLock inject), onScanResult only emits 'updated' — never
      // 'foundLock' again. Poll lockDevices so we catch that case too.
      const poll = setInterval(() => {
        const lock = this._getLockFromClient(client, targetMac);
        if (lock) finish(null, lock);
      }, 500);
      const timer = setTimeout(() => {
        finish(new Error(
          `Lock ${targetMac} (device_id=${deviceId}) tidak ke-discover dalam ${timeoutMs / 1000}s. ` +
          `Lock kemungkinan sleep — sentuh keypad lock sekali untuk wake, tunggu 2-3 detik, lalu coba lagi. ` +
          `Atau cek ESP32 gateway "${row.gateway_id || '(any)'}" sedang online & dekat lock.`
        ));
      }, timeoutMs);

      client.on('foundLock', onFound);
      (async () => {
        await client.stopScanLock().catch(() => {});
        await client.stopMonitor().catch(() => {});
        let started = await client.startScanLock().catch((e) => {
          finish(e);
          return false;
        });
        if (!started && !settled) {
          await client.stopScanLock().catch(() => {});
          started = await client.startScanLock().catch((e) => {
            finish(e);
            return false;
          });
        }
        if (!started && !settled) {
          finish(new Error(
            'BLE scan gagal start via gateway. Cek ESP32 gateway online & restart server.'
          ));
        }
      })();
    });
  }

  _gatewayKeyForDevice(deviceId) {
    const row = this.store.getTtlockBleLock(deviceId);
    return row && row.gateway_id ? row.gateway_id : `device:${deviceId}`;
  }

  _isWarmConnection(deviceId, lock) {
    if (!deviceId || !lock) return false;
    const entry = this._idleDisconnect.get(deviceId);
    if (!entry || entry.lock !== lock) return false;
    if (!lock.isConnected()) return false;
    // Lock sleep cepat — SDK isConnected() bisa true walau link fisik sudah putus.
    if (entry.scheduledAt && Date.now() - entry.scheduledAt > WARM_LINK_MAX_AGE_MS) {
      return false;
    }
    return true;
  }

  /** Lepaskan keep-alive link lain di gateway yang sama sebelum connect lock baru. */
  _releaseOtherGatewaySessions(gatewayKey, exceptDeviceId) {
    for (const [devId, entry] of this._idleDisconnect.entries()) {
      if (devId === exceptDeviceId) continue;
      if (this._gatewayKeyForDevice(devId) !== gatewayKey) continue;
      this._cancelIdleDisconnect(devId);
      const held = entry.lock;
      if (held && held.isConnected()) {
        try { held.disconnect(); } catch (_) {}
      }
    }
  }

  _cancelIdleDisconnect(deviceId) {
    if (!deviceId) return;
    const entry = this._idleDisconnect.get(deviceId);
    if (entry) {
      clearTimeout(entry.timer);
      this._idleDisconnect.delete(deviceId);
    }
  }

  _scheduleIdleDisconnect(deviceId, lock) {
    if (!deviceId) return;
    this._cancelIdleDisconnect(deviceId);
    const timer = setTimeout(() => {
      this._idleDisconnect.delete(deviceId);
      this._withDeviceMutex(deviceId, async () => {
        try {
          if (lock.isConnected()) {
            await this._withTimeout(lock.disconnect(), 5000, 'BLE idle disconnect');
            this.logger.log(`[ttlock-ble] keep-alive expired — disconnected ${deviceId}`);
          }
        } catch (e) {
          this.logger.warn(`[ttlock-ble] idle disconnect warning: ${e.message}`);
        }
      }).catch(() => {});
    }, KEEP_ALIVE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this._idleDisconnect.set(deviceId, { lock, timer, scheduledAt: Date.now() });
  }

  /**
   * Connect with retries — sleeping lock may need 2-3 GAP connect attempts
   * (same as native TTLock app waking lock in background).
   * Reuses a warm link only for back-to-back PIN ops (holdConnection).
   * Unlock / remote open always uses forceColdConnect (GAP wake + ESP32 wake-scan).
   */
  async _withConnection(lock, fn, deviceId = null, {
    skipFeatures = false,
    skipPersist = false,
    holdConnection = true,
    forceColdConnect = false,
  } = {}) {
    this._cancelIdleDisconnect(deviceId);

    const reusedWarm = !forceColdConnect && this._isWarmConnection(deviceId, lock);
    let connected = reusedWarm;
    // Satu connect per attempt — biarkan ESP32 selesai wake-scan (4–5s) tanpa gangguan.
    // Unlock: satu connect — ESP32 phase-2 wake scan butuh ~5–7s tanpa gangguan.
    const connectAttempts = forceColdConnect ? 1 : 2;
    // ESP32 connect window 30s (wake deep-sleep) + latency MQTT/settle →
    // beri budget 45s supaya satu connect window penuh tidak terpotong.
    const connectTimeoutMs = forceColdConnect ? 45_000 : CONNECT_TIMEOUT_MS;

    if (!connected && deviceId) {
      this._releaseOtherGatewaySessions(this._gatewayKeyForDevice(deviceId), deviceId);
    }

    if (!connected) {
      // Stale isConnected()===true makes ops stall — always start from clean state.
      if (lock.isConnected()) {
        try { await this._withTimeout(lock.disconnect(), 5000, 'BLE pre-disconnect'); } catch (_) {}
      }
      let lastErr;
      for (let attempt = 1; attempt <= connectAttempts; attempt++) {
        try {
          if (forceColdConnect && this._sdk?.setKeepScanForConnect) {
            this._sdk.setKeepScanForConnect(true);
          }
          const result = await this._withTimeout(
            lock.connect(true),
            connectTimeoutMs,
            `BLE connect (attempt ${attempt}/${connectAttempts})`
          );
          if (result) {
            connected = true;
            break;
          }
          lastErr = new Error('BLE connect returned false');
        } catch (e) {
          lastErr = e;
        }
        if (attempt < connectAttempts) {
          this.logger.log(`[ttlock-ble] connect attempt ${attempt} failed, retry in ${BLE_CONNECT_RETRY_MS}ms…`);
          await new Promise((r) => setTimeout(r, BLE_CONNECT_RETRY_MS));
        }
      }
      if (!connected) {
        throw lastErr || new Error(
          `BLE connect FAILED setelah ${connectAttempts} percobaan. Lock mungkin sleep — ` +
          'gateway akan scan broadcast ~5s; coba lagi dalam beberapa detik atau sentuh keypad.'
        );
      }
    } else {
      this.logger.log(`[ttlock-ble] reuse warm BLE link device=${deviceId}`);
    }
    try {
      if (reusedWarm) {
        this._clearBleResponses(lock);
      } else {
        await this._prepareBleSession(lock);
      }
      if (!skipFeatures) await this._ensureFeatures(lock);
      const result = await fn(lock);
      if (deviceId && !skipPersist) {
        this._persistBattery(deviceId, lock);
        this._persistLockData(deviceId, lock);
      }
      return result;
    } finally {
      if (forceColdConnect) {
        try {
          const client = await this._getSdkClient();
          // WAJIB timeout: stopScanLock tanpa batas pernah menahan global BLE
          // mutex berhari-hari → reception check-in stuck di "Memproses…".
          await this._withTimeout(
            client.stopScanLock(),
            8_000,
            'stopScanLock'
          );
        } catch (e) {
          this.logger.warn(`[ttlock-ble] stopScanLock: ${e.message}`);
        }
      }
      if (deviceId && holdConnection) {
        this._scheduleIdleDisconnect(deviceId, lock);
      } else {
        try {
          await this._withTimeout(lock.disconnect(), 5000, 'BLE disconnect');
        } catch (e) {
          this.logger.warn(`[ttlock-ble] disconnect warning (op tetap sukses): ${e.message}`);
        }
      }
    }
  }

  /**
   * Re-hydrated paired locks lose their in-memory `featureList` because the SDK's
   * updateLockData() does NOT restore it. Without it, hasPassCode() returns false
   * → "No PassCode support". Re-query device features (using the stored AES key)
   * once per connection so passcode operations work on already-paired locks.
   */
  async _ensureFeatures(lock) {
    try {
      const hasFeatures =
        typeof lock.featureList !== 'undefined' &&
        typeof lock.featureList.has === 'function' &&
        lock.featureList.size > 0;
      if (hasFeatures) return;

      if (typeof lock.searchDeviceFeatureCommand !== 'function') {
        this.logger.warn('[ttlock-ble] searchDeviceFeatureCommand unavailable; skip feature refresh');
        return;
      }

      const featureList = await this._withTimeout(
        lock.searchDeviceFeatureCommand(),
        CONNECT_TIMEOUT_MS,
        'searchDeviceFeature'
      );
      if (featureList && featureList.size > 0) {
        lock.featureList = featureList;
        this.logger.log(
          `[ttlock-ble] feature list refreshed (${featureList.size ?? '?'} features)`
        );
        return;
      }
      throw new Error('searchDeviceFeature returned empty feature set');
    } catch (e) {
      const fallback =
        typeof this._sdk?.defaultV3FeatureSet === 'function'
          ? this._sdk.defaultV3FeatureSet()
          : null;
      if (fallback && fallback.size > 0) {
        lock.featureList = fallback;
        this.logger.warn(
          `[ttlock-ble] feature refresh failed (${e.message}) — pakai default V3 features (S503/S8503)`
        );
        return;
      }
      this.logger.warn(`[ttlock-ble] feature refresh failed: ${e.message}`);
    }
  }

  async _withKeyedMutex(map, key, fn) {
    const prev = map.get(key);
    let release;
    const myTurn = new Promise((r) => { release = r; });
    map.set(key, prev ? prev.then(() => myTurn) : myTurn);
    if (prev) { try { await prev; } catch (_) {} }
    try {
      return await fn();
    } finally {
      release();
      if (map.get(key) === myTurn) map.delete(key);
    }
  }

  /**
   * Per-device mutex agar paralel call ke lock yang sama (mis. delete PIN
   * lama + add PIN baru di /generate-pin) tidak racing BLE connection.
   */
  async _withDeviceMutex(deviceId, fn) {
    return this._withKeyedMutex(this._deviceMutex, deviceId, fn);
  }

  /** Satu ESP32 gateway hanya boleh satu sesi BLE aktif. */
  async _withGatewayMutex(deviceId, fn) {
    const row = this.store.getTtlockBleLock(deviceId);
    const gwKey = row && row.gateway_id ? row.gateway_id : `device:${deviceId}`;
    return this._withKeyedMutex(this._gatewayMutex, gwKey, fn);
  }

  async _withBleMutex(deviceId, fn) {
    return this._withSdkBleMutex(() =>
      this._withGatewayMutex(deviceId, () => this._withDeviceMutex(deviceId, fn))
    );
  }

  _noteBlePriority(delta) {
    this._blePriorityWaiters = Math.max(0, (this._blePriorityWaiters || 0) + delta);
  }

  /** Ada kirim/cabut PIN yang sudah mengantri atau sedang jalan. */
  hasPriorityBleWaiter() {
    return (this._blePriorityWaiters || 0) > 0;
  }

  _yieldBleToPriority(where) {
    if (!this.hasPriorityBleWaiter()) return;
    const e = new Error(
      `${where} dihentikan — ada kirim/cabut PIN yang menunggu giliran BLE`
    );
    e.code = 'ble_yield_to_pin';
    e.status = 503;
    throw e;
  }

  /**
   * Sama seperti _withBleMutex, tapi dihitung sebagai pekerjaan prioritas
   * SEBELUM mengantri. Sync log yang sedang memegang BLE melihat ini dan
   * melepas giliran di pembacaan berikutnya.
   */
  async _withPriorityBleMutex(deviceId, fn) {
    this._noteBlePriority(1);
    try {
      return await this._withBleMutex(deviceId, fn);
    } finally {
      this._noteBlePriority(-1);
    }
  }

  /** Satu ttlock-sdk-js WS session — hindari connect cancel race antar gateway/lock. */
  async _withSdkBleMutex(fn) {
    return this._withKeyedMutex(this._sdkBleMutex, 'global', fn);
  }

  _resetNoblePeripheralState(lockMac) {
    try {
      const client = this._sdkClient;
      const binding = client?.bleService?.scanner?.noble?._bindings;
      const p = binding?.peripherals?.get(lockMac);
      if (p) {
        p.connecting = false;
        p.connected = false;
      }
    } catch (_) {}
  }

  /**
   * Promise.race wrapper dengan label error yang informatif.
   */
  async _withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
      promise.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} (timeout ${ms / 1000}s)`)), ms);
      }),
    ]);
  }

  _hasCachedFeatures(row) {
    try {
      const data = JSON.parse(row?.lock_data_json || '{}');
      return Array.isArray(data.featureList) && data.featureList.length > 0;
    } catch {
      return false;
    }
  }

  _pinOpsSkipFeatures(deviceId) {
    const row = this.store.getTtlockBleLock(deviceId);
    return row ? this._hasCachedFeatures(row) : false;
  }

  _pinOpProfile(priority = 'room') {
    const gate = priority === 'gate';
    return {
      attempts: gate ? PIN_OP_ATTEMPTS_GATE : PIN_OP_ATTEMPTS_ROOM,
      skipPersist: gate,
      labelSuffix: gate ? ' (gate)' : ' (room)',
    };
  }

  _parseBlePin(passwordId) {
    if (!passwordId) return null;
    const pin = String(passwordId).replace(/^ble:/, '');
    return /^\d{4,6}$/.test(pin) ? pin : null;
  }

  _unixToLockWallParts(unixSec) {
    const shifted = Number(unixSec) * 1000 + LOCK_PIN_TZ_OFFSET_MIN * 60 * 1000;
    const d = new Date(shifted);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
    };
  }

  /** Unix detik → YYYYMMDDHHmm waktu dinding WIB (untuk SDK addPassCode). */
  _formatLockDateFromUnix(unixSec) {
    const p = this._unixToLockWallParts(unixSec);
    const pad = (n) => String(n).padStart(2, '0');
    return `${p.year}${pad(p.month)}${pad(p.day)}${pad(p.hour)}${pad(p.minute)}`;
  }

  _lockWallPartsToUnix({ year, month, day, hour, minute }) {
    const utcMs = Date.UTC(year, month - 1, day, hour, minute);
    return Math.floor((utcMs - LOCK_PIN_TZ_OFFSET_MIN * 60 * 1000) / 1000);
  }

  _snapStartOfDayWib(unixSec) {
    const p = this._unixToLockWallParts(unixSec);
    return this._lockWallPartsToUnix({
      year: p.year,
      month: p.month,
      day: p.day,
      hour: 0,
      minute: 0,
    });
  }

  _snapEndOfDayWib(unixSec) {
    const p = this._unixToLockWallParts(unixSec);
    return this._lockWallPartsToUnix({
      year: p.year,
      month: p.month,
      day: p.day,
      hour: 23,
      minute: 59,
    });
  }

  /**
   * Tanggal efektif PIN tamu di lock (WIB).
   * Gerbang: start 2000-01-01 (firmware gerbang). Kamar: mulai/akhir periode sewa.
   */
  _guestPassCodeDateStrings(effectiveTime, invalidTime, priority = 'room') {
    const endSec = Number(invalidTime);
    const endStr = this._formatLockDateFromUnix(this._snapEndOfDayWib(endSec));
    if (priority === 'gate') {
      return { startStr: GATE_PASSCODE_START, endStr };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const effSec = Number(effectiveTime);
    let startSec = effSec <= nowSec ? this._snapStartOfDayWib(effSec) : effSec;
    if (startSec > nowSec) startSec = effSec;
    const startStr = this._formatLockDateFromUnix(startSec);
    return { startStr, endStr };
  }

  /** Parse YYYYMMDDHHmm dari lock sebagai waktu WIB → Unix seconds. */
  _parseLockDateString(s) {
    const raw = String(s || '').trim();
    if (!/^\d{12}$/.test(raw)) return null;
    const unix = this._lockWallPartsToUnix({
      year: Number(raw.slice(0, 4)),
      month: Number(raw.slice(4, 6)),
      day: Number(raw.slice(6, 8)),
      hour: Number(raw.slice(8, 10)),
      minute: Number(raw.slice(10, 12)),
    });
    return Number.isFinite(unix) ? unix : null;
  }

  _keyboardPwdTypeLabel(type) {
    if (!this._sdk?.KeyboardPwdType) return 'unknown';
    const { KeyboardPwdType } = this._sdk;
    switch (type) {
      case KeyboardPwdType.PWD_TYPE_PERMANENT:
        return 'permanent';
      case KeyboardPwdType.PWD_TYPE_COUNT:
        return 'one_time';
      case KeyboardPwdType.PWD_TYPE_PERIOD:
        return 'period';
      case KeyboardPwdType.PWD_TYPE_CIRCLE:
        return 'cyclic';
      default:
        return 'unknown';
    }
  }

  /**
   * Read battery % from a TTLock SDK object (advertising or post-connect).
   *
   * SDK returns -1 when unknown. 0 is treated as unknown too: the synthetic
   * advertising we inject for a sleeping lock carries battery=0, and a lock
   * genuinely at 0% would not answer BLE at all — so a 0 here always means
   * "belum terbaca", never a real reading.
   */
  _readBatteryFromLock(lock) {
    if (!lock || typeof lock.getBattery !== 'function') return null;
    const v = Number(lock.getBattery());
    if (!Number.isFinite(v) || v <= 0 || v > 100) return null;
    return Math.round(v);
  }

  _persistBattery(deviceId, lockOrPercent) {
    const battery = typeof lockOrPercent === 'number'
      ? lockOrPercent
      : this._readBatteryFromLock(lockOrPercent);
    if (!Number.isFinite(battery) || battery <= 0 || battery > 100) return;
    try {
      this.store.updateSmartlockStatus(deviceId, { battery });
    } catch (e) {
      this.logger.warn(`[ttlock-ble] persist battery failed: ${e.message}`);
    }
  }

  /**
   * Advertising asli adalah sumber baterai paling andal: sesi setelah GAP
   * connect sering melaporkan -1, dan iklan sintetis untuk lock tidur selalu
   * 0. Jadi setiap kali lock benar-benar terlihat di udara, ambil angkanya.
   */
  _persistBatteryFromAdvertising(mac, lock) {
    const battery = this._readBatteryFromLock(lock);
    if (battery == null) return;
    const last = this._batteryPersistAt.get(mac) || 0;
    if (Date.now() - last < BATTERY_PERSIST_THROTTLE_MS) return;
    const deviceId = this._deviceIdForMac(mac);
    if (!deviceId) return;
    this._batteryPersistAt.set(mac, Date.now());
    this._persistBattery(deviceId, battery);
  }

  /** Cache mac → device_id; dibangun ulang saat ada MAC yang belum dikenal. */
  _deviceIdForMac(mac) {
    if (!this._macToDeviceId || !this._macToDeviceId.has(mac)) {
      try {
        this._macToDeviceId = new Map(
          this.store.listTtlockBleLocks().map((r) => [r.lock_mac, r.device_id])
        );
      } catch (e) {
        this.logger.warn(`[ttlock-ble] lookup mac→device gagal: ${e.message}`);
        return null;
      }
    }
    return this._macToDeviceId.get(mac) || null;
  }

  _cachedLockEventMs(deviceId) {
    const reg = this.store.getSmartlock(deviceId);
    if (!reg || !isValidLockEventMs(reg.last_seen_ms)) return null;
    return reg.last_seen_ms;
  }

  _recordLockActivity(deviceId) {
    try {
      this.store.updateSmartlockStatus(deviceId, { lastSeenMs: Date.now() });
    } catch (e) {
      this.logger.warn(`[ttlock-ble] record lock activity failed: ${e.message}`);
    }
  }

  _parseLockDataJson(json) {
    try {
      const data = typeof json === 'string' ? JSON.parse(json) : json;
      if (!data || typeof data !== 'object') return {};
      return {
        adminPasscode: data.privateData?.adminPasscode || null,
        remoteUnlock: data.remoteUnlock ?? null,
      };
    } catch {
      return {};
    }
  }

  _persistLockData(deviceId, lock) {
    try {
      if (!lock || typeof lock.getLockData !== 'function' || !lock.isPaired()) return;
      const data = lock.getLockData();
      if (!data) return;
      // SDK getLockData() omits featureList. Persist it ourselves so future
      // ops can skip the searchDeviceFeature round-trip (one less BLE
      // exchange on a freshly-woken / fragile link → more reliable).
      if (lock.featureList && typeof lock.featureList.values === 'function') {
        data.featureList = Array.from(lock.featureList);
      }
      const row = this.store.getTtlockBleLock(deviceId);
      if (!row) return;
      this.store.upsertTtlockBleLock({
        deviceId,
        lockMac: row.lock_mac,
        lockAlias: row.lock_alias,
        lockDataJson: JSON.stringify(data),
        gatewayId: row.gateway_id,
      });
    } catch (e) {
      this.logger.warn(`[ttlock-ble] persist lock_data failed: ${e.message}`);
    }
  }

  async _runLockOp(deviceId, fn, opts = {}) {
    return this._withSdkBleMutex(() =>
      this._withGatewayMutex(deviceId, () =>
        this._withDeviceMutex(deviceId, () =>
          this._connectAndRun(deviceId, fn, {
            attempts: UNLOCK_OP_ATTEMPTS,
            label: 'lockOp',
            holdConnection: false,
            forceColdConnect: true,
            ...opts,
          })
        )
      )
    );
  }

  /**
   * Resolve + connect + run `fn(lock)` with whole-operation retries.
   *
   * A sleeping lock often wakes on the first GAP connect but the just-woken
   * BLE link is fragile — a multi-step op (feature search → admin login →
   * write) can drop mid-sequence. Short single-shot ops (unlock) survive;
   * longer ones (addPassCode) sometimes don't. Retrying the ENTIRE
   * connect+op sequence (fresh link each time) mirrors what the native
   * TTLock app does and makes sleep-state ops reliable.
   *
   * NOTE: caller must already hold the per-device mutex (we don't re-acquire
   * it here — the mutex is non-reentrant and would deadlock).
   */
  /**
   * Buang TTLock instance yang di-hydrate dari DB saat boot — supaya wake-scan
   * live mem-materialize ulang dengan peripheral & addressType dari broadcast.
   */
  async _evictLockFromSdkClient(deviceId) {
    const row = this.store.getTtlockBleLock(deviceId);
    if (!row) return;
    const targetMac = row.lock_mac;
    this._foundLockCache.delete(targetMac);
    try {
      const client = await this._getSdkClient();
      if (!client?.lockDevices) return;
      let evicted = false;
      for (const [id, lock] of client.lockDevices) {
        const m = String(lock.getAddress()).replace(/[^0-9a-f]/gi, '').toLowerCase();
        if (m === targetMac) {
          client.lockDevices.delete(id);
          evicted = true;
        }
      }
      const scanner = client.bleService?.scanner;
      if (scanner?.devices) scanner.devices.delete(targetMac);
      // KRITIS: BluetoothLeService.btDevices adalah dedupe layer — discover
      // untuk id yang sudah ada TIDAK diteruskan ke onScanResult (emit-nya
      // di-comment di SDK). Tanpa hapus entri ini, lock yang pernah
      // ter-materialize lalu di-evict TIDAK PERNAH bisa materialize ulang
      // (gejala: sukses 1× setelah restart, lalu "not materialized after
      // inject" selamanya).
      const bleService = client.bleService;
      if (bleService?.btDevices) {
        for (const [id, dev] of bleService.btDevices) {
          const m = String(dev?.address || dev?.id || id).replace(/[^0-9a-f]/gi, '').toLowerCase();
          if (m === targetMac || String(id).replace(/[^0-9a-f]/gi, '').toLowerCase() === targetMac) {
            bleService.btDevices.delete(id);
          }
        }
      }
      const noble = client.bleService?.scanner?.noble;
      const binding = noble?._bindings;
      if (binding?.peripherals) binding.peripherals.delete(targetMac);
      // Noble dedupe: tanpa ini discover dari inject/scan tidak sampai ke
      // onScanResult. PENTING: _peripherals & _discoveredPeripheralUUids
      // adalah PLAIN OBJECT (bukan Map) — pakai delete, BUKAN .delete()!
      // .delete() melempar TypeError yang tertelan catch → semua cleanup
      // di bawahnya ikut ter-skip → direct connect selalu gagal materialize
      // (gejala: "not materialized after inject" + fallback scan lambat).
      if (noble?._peripherals) delete noble._peripherals[targetMac];
      if (noble?._discoveredPeripheralUUids) {
        delete noble._discoveredPeripheralUUids[targetMac];
      }
      if (evicted) {
        this.logger.log(`[ttlock-ble] evicted stale SDK lock ${targetMac} before live scan connect`);
      }
    } catch (_) {}
  }

  /**
   * Scan via gateway sampai lock target benar-benar terlihat di BLE, lalu
   * KEMBALIKAN objek TTLock-nya langsung (bukan boolean). Ini penting:
   * objek lock dari event `foundLock` adalah instance yang sudah ter-materialize
   * dan ter-attach peripheral live — dipakai langsung untuk connect supaya tidak
   * bergantung pada re-lookup `lockDevices` yang bisa di-evict op lain.
   * Return: TTLock | null.
   */
  async _preflightWakeLock(deviceId, { resetGateway = false } = {}) {
    const row = this._resolveLock(deviceId);
    const targetMac = row.lock_mac;
    const gwId = row.gateway_id;
    if (!gwId) return null;

    return this._withGatewayPicker(gwId, async () => {
      if (resetGateway) await this._bleResetGateway(gwId);
      try {
        const client = await this._getSdkClient();

        const existing = this._getLockFromClient(client, targetMac);
        if (existing) {
          this.logger.log(`[ttlock-ble] preflight: lock ${targetMac} sudah live di cache`);
          return existing;
        }

        this.logger.log(
          `[ttlock-ble] preflight scan sampai lock ${targetMac} terlihat ` +
          `(max ${WAKE_SCAN_MAX_MS / 1000}s) gateway=${gwId}`
        );

        let foundLockObj = null;
        const onFound = (lock) => {
          if (this._normalizeMac(lock.getAddress()) === targetMac) foundLockObj = lock;
        };
        client.on('foundLock', onFound);

        await client.stopScanLock().catch(() => {});
        await client.startScanLock();

        const deadline = Date.now() + WAKE_SCAN_MAX_MS;
        while (Date.now() < deadline) {
          if (!foundLockObj) foundLockObj = this._getLockFromClient(client, targetMac);
          if (foundLockObj) break;
          await new Promise((r) => setTimeout(r, WAKE_SCAN_POLL_MS));
        }
        client.removeListener('foundLock', onFound);
        // WAJIB stop scan di kedua jalur (ketemu / tidak). Tanpa ini scan
        // continuous jalan selamanya di gateway → spam discover via TLS MQTT
        // membebani radio bersama WiFi+BLE → connect berikutnya tidak andal.
        await client.stopScanLock().catch(() => {});

        if (foundLockObj) {
          this._foundLockCache.set(targetMac, { lock: foundLockObj, ts: Date.now() });
          this.logger.log(`[ttlock-ble] preflight: lock ${targetMac} terdeteksi live (ESP32+server)`);
        } else {
          this.logger.warn(
            `[ttlock-ble] preflight: lock ${targetMac} tidak terlihat dalam ` +
            `${WAKE_SCAN_MAX_MS / 1000}s — sentuh keypad lock untuk wake BLE`
          );
        }
        return foundLockObj;
      } catch (e) {
        this.logger.warn(`[ttlock-ble] preflight wake scan: ${e.message}`);
        return null;
      }
    });
  }

  async _connectAndRun(deviceId, fn, {
    attempts = 3,
    label = 'op',
    skipFeatures = false,
    skipPersist = false,
    holdConnection = true,
    forceColdConnect = false,
    deadlineAt = null,
  } = {}) {
    const row = this._resolveLock(deviceId);
    const gwId = row.gateway_id;
    const retryMs = forceColdConnect ? UNLOCK_RETRY_MS : BLE_OP_RETRY_MS;
    if (gwId) await this._awaitGatewayOnline(gwId);

    const expired = () => deadlineAt != null && Date.now() >= deadlineAt;
    const budgetError = () => {
      const e = new Error(
        `${label} device=${deviceId} melewati batas waktu — dihentikan agar ` +
        'tidak menahan BLE untuk operasi lain.'
      );
      e.status = 504;
      return e;
    };

    const runInner = async () => {
      let lastErr;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (label === 'getOperationLog') this._yieldBleToPriority(label);
        if (expired()) throw lastErr || budgetError();
        try {
          let lock = null;
          if (forceColdConnect) {
            await this._evictLockFromSdkClient(deviceId);
            // Jalur tarball (proven 100% wake deep-sleep): LANGSUNG GAP
            // connect by MAC. Controller ESP32 (window connect 30s)
            // mendengarkan advertisement lock secara langsung — jauh lebih
            // sensitif daripada pipeline scan→MQTT→match yang bisa miss
            // advertisement tipis lock sleep. JANGAN gate dengan preflight.
            //
            // Wake-scan dicoba di attempt genap sebagai variasi, tapi TIDAK
            // boleh menghentikan retry: ada lock (reader gerbang) yang tidak
            // pernah terlihat di scan padahal direct connect-nya jalan.
            if (attempt % 2 === 0) {
              const scanned = await this._preflightWakeLock(deviceId, {
                resetGateway: false,
              });
              if (scanned) lock = this._hydrateLockData(scanned, row);
              else {
                this.logger.warn(
                  `[ttlock-ble] ${label}: lock ${row.lock_mac} tidak terlihat di scan ` +
                  `gateway "${gwId}" — lanjut coba direct connect`
                );
              }
            }
            if (!lock) lock = await this._findLock(deviceId, { afterWakeScan: false });
          } else {
            lock = await this._findLock(deviceId, { afterWakeScan: false });
          }
          return await this._withConnection(lock, fn, deviceId, {
            skipFeatures,
            skipPersist,
            holdConnection,
            forceColdConnect,
          });
        } catch (e) {
          lastErr = e;
          if (e && e.code === 'ble_yield_to_pin') break;
          this._cancelIdleDisconnect(deviceId);
          this._foundLockCache.delete(row.lock_mac);
          try {
            const client = await this._getSdkClient();
            // Safety net: jangan tinggalkan scan jalan di gateway antar attempt.
            await client.stopScanLock().catch(() => {});
            const stale = this._getLockFromClient(client, row.lock_mac);
            if (stale && stale.isConnected()) await stale.disconnect();
          } catch (_) {}
          this._resetNoblePeripheralState(row.lock_mac);
          await new Promise((r) => setTimeout(r, 800));
          if (attempt < attempts) {
            // Percuma retry kalau budget sudah habis sebelum attempt
            // berikutnya sempat selesai, atau gateway lepas di tengah op.
            if (deadlineAt != null && Date.now() + retryMs >= deadlineAt) {
              this.logger.warn(
                `[ttlock-ble] ${label} attempt ${attempt}/${attempts} gagal: ${e.message} — ` +
                'sisa budget habis, berhenti retry'
              );
              break;
            }
            try {
              if (gwId) await this._awaitGatewayOnline(gwId, GATEWAY_REJOIN_RETRY_WAIT_MS);
            } catch (gwErr) {
              lastErr = gwErr;
              this.logger.warn(`[ttlock-ble] ${label} berhenti retry: ${gwErr.message}`);
              break;
            }
            this.logger.warn(
              `[ttlock-ble] ${label} attempt ${attempt}/${attempts} gagal: ${e.message} — ` +
              `retry dalam ${retryMs}ms`
            );
            await new Promise((r) => setTimeout(r, retryMs));
          }
        }
      }
      if (lastErr && /connect returned false/i.test(lastErr.message || '')) {
        throw new Error(
          `Lock ${row.lock_mac} tidak merespons connect BLE lewat gateway "${gwId}" ` +
          `setelah ${attempts} percobaan. Sentuh keypad lock sekali untuk wake, ` +
          'tunggu 2–3 detik, lalu coba lagi.'
        );
      }
      throw lastErr;
    };

    if (gwId) {
      return this._withGatewayPicker(gwId, runInner);
    }
    return runInner();
  }

  _clearBleResponses(lock) {
    const dev = lock && lock.device;
    if (!dev) return;
    if (Array.isArray(dev.responses) && dev.responses.length > 0) {
      this.logger.warn(
        `[ttlock-ble] clearing ${dev.responses.length} stale BLE response packet(s)`
      );
      dev.responses = [];
    }
    if (dev.waitingForResponse) dev.waitingForResponse = false;
  }

  async _prepareBleSession(lock) {
    this._clearBleResponses(lock);
    lock.adminAuth = false;
    // Let initial fff4 notifications settle before the first command.
    await new Promise((r) => setTimeout(r, 15));
    this._clearBleResponses(lock);
  }

  /** Setelah clearPassCodes lock sering kirim NOTIFY telat — buang dulu sebelum add. */
  async _settleBleAfterClear(lock) {
    this._clearBleResponses(lock);
    await new Promise((r) => setTimeout(r, 80));
    this._clearBleResponses(lock);
  }

  async _settleBleAfterDelete(lock) {
    this._clearBleResponses(lock);
    await new Promise((r) => setTimeout(r, 50));
    this._clearBleResponses(lock);
  }

  async _settleBleAfterAdd(lock) {
    this._clearBleResponses(lock);
    await new Promise((r) => setTimeout(r, 800));
    this._clearBleResponses(lock);
  }

  _normalizePassCodesFromLock(codes) {
    return (Array.isArray(codes) ? codes : []).map((row) => {
      const password = String(row.passCode || row.newPassCode || '').trim();
      const effective_time = this._parseLockDateString(row.startDate);
      const invalid_time = this._parseLockDateString(row.endDate);
      return {
        id: password ? `ble:${password}` : null,
        name: null,
        password,
        pwd_type_raw: row.type,
        pin_type: this._keyboardPwdTypeLabel(row.type),
        effective_time,
        invalid_time,
        source: 'lock',
      };
    }).filter((p) => p.password && /^\d{4,6}$/.test(p.password));
  }

  /**
   * Lock kamar 3206 (`be3ac62a9dfb`) membalas daftar PIN dengan paket BLE
   * yang tidak lengkap, lalu sesi putus sebelum PIN check-in ditulis.
   * Untuk lock ini, baca daftar PIN dilewati. Kamar lain tetap membaca daftar.
   */
  _skipRoomPasscodeList(deviceId) {
    return String(deviceId || '').toLowerCase() === 'be3ac62a9dfb';
  }

  async _readGuestPassCodesFromLock(lock, { attempts = 3 } = {}) {
    if (
      typeof lock.getCustomPasscodesCommand !== 'function' &&
      typeof lock.getPassCodes !== 'function'
    ) {
      return [];
    }
    let last = [];
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        if (attempt > 1) {
          this._clearBleResponses(lock);
          await new Promise((r) => setTimeout(r, 350));
        }
        let raw = [];
        if (typeof lock.getCustomPasscodesCommand === 'function') {
          if (!lock.adminAuth && typeof lock.macro_adminLogin === 'function') {
            await this._adminLogin(lock, { optional: true, attempts: 1 });
          }
          let sequence = 0;
          let guard = 0;
          do {
            const response = await this._withTimeout(
              lock.getCustomPasscodesCommand(sequence),
              OP_TIMEOUT_MS,
              `getCustomPasscodes seq=${sequence}`
            );
            if (response?.data?.length) raw.push(...response.data);
            sequence = response?.sequence;
            guard += 1;
          } while (sequence != -1 && guard < 24);
        } else {
          raw = await this._withTimeout(
            lock.getPassCodes(),
            OP_TIMEOUT_MS * 4,
            `getPassCodes (attempt ${attempt})`
          );
        }
        last = this._normalizePassCodesFromLock(raw);
        if (last.length > 0 || attempt === attempts) return last;
      } catch (e) {
        this.logger.warn(`[ttlock-ble] readGuestPassCodes attempt ${attempt}: ${e.message}`);
      }
    }
    return last;
  }

  async _guestPassCodeExistsOnLock(lock, pin, { type, startStr, endStr, deviceId } = {}) {
    const target = String(pin);
    if (!this._skipRoomPasscodeList(deviceId)) {
      const codes = await this._readGuestPassCodesFromLock(lock);
      if (codes.some((p) => p.password === target)) return true;
    }

    if (
      type != null &&
      startStr &&
      endStr &&
      typeof lock.updatePassCode === 'function'
    ) {
      try {
        const ok = await this._withTimeout(
          lock.updatePassCode(type, target, target, startStr, endStr),
          OP_TIMEOUT_MS,
          'verifyPassCodeUpdate'
        );
        if (ok) {
          this.logger.log(
            `[ttlock-ble] PIN *****${target.slice(-2)} verified via updatePassCode`
          );
          return true;
        }
      } catch (e) {
        this.logger.warn(`[ttlock-ble] verifyPassCodeUpdate: ${e.message}`);
      }
    }
    return false;
  }

  /**
   * Hapus PIN tamu saat ganti PIN (replace). Reader gerbang: retry + gagal keras
   * supaya PIN lama tidak tetap aktif bersama PIN baru.
   */
  async _deletePassCodeForReplace(lock, type, oldPin, deviceId, priority = 'room') {
    const label = 'Simplo Bridge deletePassCode (replace)';
    let delOk = await this._withTimeout(
      lock.deletePassCode(type, oldPin),
      OP_TIMEOUT_MS,
      label
    );
    if (!delOk) {
      this.logger.warn(
        `[ttlock-ble] deletePassCode replace miss device=${deviceId} ` +
        `pin=*****${oldPin.slice(-2)} — retry sekali`
      );
      await this._settleBleAfterDelete(lock);
      delOk = await this._withTimeout(
        lock.deletePassCode(type, oldPin),
        OP_TIMEOUT_MS,
        `${label} retry`
      );
    }
    if (!delOk && priority !== 'gate') {
      this.logger.warn(
        `[ttlock-ble] deletePassCode replace miss device=${deviceId} ` +
        `pin=*****${oldPin.slice(-2)} — lanjut add PIN baru (lock kamar)`
      );
    }
    return delOk;
  }

  async _noOtherGuestPassCodesOnLock(lock, pin, deviceId) {
    if (this._skipRoomPasscodeList(deviceId)) return false;
    const target = String(pin);
    const codes = await this._readGuestPassCodesFromLock(lock, { attempts: 2 });
    return !codes.some((p) => p.password && p.password !== target);
  }

  async _guestPassCodeOnLock(lock, pin) {
    const target = String(pin);
    const codes = await this._readGuestPassCodesFromLock(lock, { attempts: 2 });
    if (codes.length === 0) return false;
    return codes.some((p) => p.password === target);
  }

  /** PIN tidak ada di daftar lock — false jika baca gagal/kosong (ambiguous). */
  async _guestPassCodeDefinitelyNotOnLock(lock, pin, { trustEmpty = false } = {}) {
    const target = String(pin);
    const codes = await this._readGuestPassCodesFromLock(lock, { attempts: 2 });
    if (codes.length === 0) {
      // List kosong: untuk lock kamar setelah delete SUCCESS biasanya = sudah hilang.
      // Untuk gerbang jangan percaya (firmware sering balas list kosong palsu).
      return Boolean(trustEmpty);
    }
    return !codes.some((p) => p.password === target);
  }

  /**
   * Hapus PIN tamu + verifikasi baca lock.
   * Firmware sering balas SUCCESS pada deletePassCode meski PIN tidak hilang —
   * untuk gerbang jangan percaya list kosong; untuk kamar boleh.
   */
  async _deleteGuestPassCodeVerified(
    lock,
    pin,
    KeyboardPwdType,
    { knownType = null, label = 'deletePassCode', trustEmptyList = false } = {}
  ) {
    const types = [];
    if (knownType != null) types.push(knownType);
    for (const t of [
      KeyboardPwdType.PWD_TYPE_PERIOD,
      KeyboardPwdType.PWD_TYPE_PERMANENT,
      KeyboardPwdType.PWD_TYPE_COUNT,
      KeyboardPwdType.PWD_TYPE_CIRCLE,
    ]) {
      if (!types.includes(t)) types.push(t);
    }

    let anyDeleteOk = false;
    for (const type of types) {
      let delOk = await this._withTimeout(
        lock.deletePassCode(type, pin),
        OP_TIMEOUT_MS,
        label
      );
      if (!delOk) {
        await this._settleBleAfterDelete(lock);
        delOk = await this._withTimeout(
          lock.deletePassCode(type, pin),
          OP_TIMEOUT_MS,
          `${label} retry`
        );
      }
      if (!delOk) continue;
      anyDeleteOk = true;

      await this._settleBleAfterDelete(lock);
      // Beri waktu firmware commit hapus sebelum re-list
      await new Promise((r) => setTimeout(r, trustEmptyList ? 700 : 400));
      if (await this._guestPassCodeDefinitelyNotOnLock(lock, pin, {
        trustEmpty: trustEmptyList,
      })) {
        return true;
      }
      this.logger.warn(
        `[ttlock-ble] deletePassCode SUCCESS tapi PIN *****${pin.slice(-2)} ` +
        `masih di lock (type=${type}) — coba tipe lain`
      );
    }

    // Lock kamar: kalau minimal satu tipe balas SUCCESS tapi list tidak bisa
    // diverifikasi (masih "ada" / ambiguous), coba expire via updatePassCode
    // (end date di masa lalu) lalu anggap cabut berhasil jika delete pernah OK.
    if (trustEmptyList && anyDeleteOk) {
      try {
        const type = KeyboardPwdType.PWD_TYPE_PERIOD;
        const past = this._formatLockDateFromUnix(Math.floor(Date.now() / 1000) - 3600);
        const farPast = this._formatLockDateFromUnix(Math.floor(Date.now() / 1000) - 7200);
        if (typeof lock.updatePassCode === 'function') {
          await this._withTimeout(
            lock.updatePassCode(type, pin, pin, farPast, past),
            OP_TIMEOUT_MS,
            'expirePassCode after delete'
          );
          await this._settleBleAfterDelete(lock);
        }
      } catch (e) {
        this.logger.warn(`[ttlock-ble] expirePassCode fallback: ${e.message}`);
      }
      this.logger.log(
        `[ttlock-ble] deletePassCode room: terima SUCCESS tanpa konfirmasi list ` +
        `(pin=*****${pin.slice(-2)}) — sama seperti replace PIN`
      );
      return true;
    }
    return false;
  }

  /** Hapus PIN gerbang tanpa verifikasi getPassCodes (firmware sering tidak bisa list). */
  async _deleteGuestPassCodeLight(lock, pin, KeyboardPwdType, { label = 'gate deletePassCode' } = {}) {
    const type = KeyboardPwdType.PWD_TYPE_PERIOD;
    let delOk = await this._withTimeout(
      lock.deletePassCode(type, pin),
      OP_TIMEOUT_MS,
      label
    );
    if (!delOk) {
      await this._settleBleAfterDelete(lock);
      delOk = await this._withTimeout(
        lock.deletePassCode(type, pin),
        OP_TIMEOUT_MS,
        `${label} retry`
      );
    }
    await this._settleBleAfterDelete(lock);
    return delOk;
  }

  /**
   * Hapus PIN gerbang: coba semua tipe keyboard, tanpa verifikasi list
   * (firmware gerbang sering tidak bisa getPassCodes).
   */
  async _deleteGuestPassCodeGateForce(
    lock,
    pin,
    KeyboardPwdType,
    { label = 'gate deletePassCode' } = {}
  ) {
    const types = [];
    for (const t of [
      KeyboardPwdType.PWD_TYPE_PERIOD,
      KeyboardPwdType.PWD_TYPE_PERMANENT,
      KeyboardPwdType.PWD_TYPE_COUNT,
      KeyboardPwdType.PWD_TYPE_CIRCLE,
    ]) {
      if (!types.includes(t)) types.push(t);
    }
    for (const type of types) {
      let delOk = await this._withTimeout(
        lock.deletePassCode(type, pin),
        OP_TIMEOUT_MS,
        label
      );
      if (!delOk) {
        await this._settleBleAfterDelete(lock);
        delOk = await this._withTimeout(
          lock.deletePassCode(type, pin),
          OP_TIMEOUT_MS,
          `${label} retry`
        );
      }
      if (delOk) {
        await this._settleBleAfterDelete(lock);
        return true;
      }
    }
    return false;
  }

  /**
   * Ganti PIN tamu: hapus semua PIN selain yang baru (termasuk orphan di lock),
   * verifikasi hapus, fallback clearPassCodes + tulis ulang.
   */
  async _replaceGuestPassCode(
    lock,
    deviceId,
    { revokePasswordId, extraPinsToPurge = [], pin, type, startStr, endStr, priority = 'room' } = {}
  ) {
    const { KeyboardPwdType } = this._sdk;
    const gateMode = priority === 'gate';
    const pinsToRemove = new Set();
    const fromId = this._pinFromPasswordId(revokePasswordId);
    if (fromId) pinsToRemove.add(fromId);
    for (const raw of extraPinsToPurge || []) {
      const p = String(raw || '').trim();
      if (p && p !== pin) pinsToRemove.add(p);
    }
    pinsToRemove.delete(pin);

    const lockTypeByPin = new Map();
    if (priority === 'room' && this._skipRoomPasscodeList(deviceId)) {
      this.logger.log(
        `[ttlock-ble] skip baca daftar PIN device=${deviceId} — langsung clearPassCodes`
      );
    } else if (priority === 'room') {
      const onLock = await this._readGuestPassCodesFromLock(lock);
      for (const row of onLock) {
        if (!row.password) continue;
        lockTypeByPin.set(row.password, row.pwd_type_raw);
        if (row.password !== pin) pinsToRemove.add(row.password);
      }
    }

    const addNew = async () => {
      await this._addGuestPassCodeDirect(lock, deviceId, {
        type, pin, startStr, endStr, gateMode,
      });
    };

    // Lock kamar: satu PIN sewa — clear semua tamu lalu tulis baru (paling andal).
    if (priority === 'room') {
      this.logger.log(
        `[ttlock-ble] replace room PIN device=${deviceId} ` +
        `clearPassCodes → add pin=*****${pin.slice(-2)}`
      );
      await this._clearGuestPassCodes(lock, deviceId);
      await this._settleBleAfterClear(lock);
      await addNew();
      return {};
    }

    // Reader gerbang: hapus ringan PIN lama lalu add baru (satu sesi, tanpa getPassCodes).
    if (priority === 'gate') {
      this.logger.log(
        `[ttlock-ble] replace gate PIN device=${deviceId} pin=*****${pin.slice(-2)} ` +
        `(purge ${pinsToRemove.size} lama)`
      );
      for (const oldPin of pinsToRemove) {
        await this._deleteGuestPassCodeLight(lock, oldPin, KeyboardPwdType, {
          label: 'replace gate deletePassCode',
        });
      }
      lock.adminAuth = false;
      this._clearBleResponses(lock);
      await new Promise((r) => setTimeout(r, 400));
      if (!await this._adminLogin(lock, { attempts: 3 })) {
        throw new Error(
          'Admin login gagal setelah hapus PIN lama di gerbang. Sentuh keypad lalu coba lagi.'
        );
      }
      await addNew();
      return {};
    }

    let allRemoved = true;
    for (const oldPin of pinsToRemove) {
      const removed = await this._deleteGuestPassCodeVerified(
        lock,
        oldPin,
        KeyboardPwdType,
        {
          knownType: lockTypeByPin.get(oldPin),
          label: 'replace deletePassCode',
          trustEmptyList: true,
        }
      );
      if (!removed) allRemoved = false;
    }

    const hasStaleOnLock = async () => {
      if (!allRemoved) return true;
      const still = await this._readGuestPassCodesFromLock(lock, { attempts: 2 });
      if (still.length === 0 && pinsToRemove.size > 0) return true;
      return still.some((p) => p.password && p.password !== pin);
    };

    if (await hasStaleOnLock()) {
      await this._clearGuestPassCodes(lock, deviceId);
      await this._settleBleAfterClear(lock);
    }

    await addNew();

    const staleAfterAdd = [];
    for (const oldPin of pinsToRemove) {
      if (await this._guestPassCodeOnLock(lock, oldPin)) staleAfterAdd.push(oldPin);
    }
    if (staleAfterAdd.length > 0) {
      this.logger.warn(
        `[ttlock-ble] replace: PIN lama masih di lock device=${deviceId} ` +
        `(${staleAfterAdd.join(',')}) — clearPassCodes + tulis ulang`
      );
      await this._clearGuestPassCodes(lock, deviceId);
      await this._settleBleAfterClear(lock);
      await addNew();
      for (const oldPin of pinsToRemove) {
        if (await this._guestPassCodeOnLock(lock, oldPin)) {
          throw new Error(
            `PIN lama *****${oldPin.slice(-2)} masih aktif di lock setelah ganti PIN. ` +
            'Sentuh keypad lalu coba lagi.'
          );
        }
      }
      return {
        warning:
          `PIN baru berhasil dibuat; PIN lama dihapus via clearPassCodes ` +
          `(${staleAfterAdd.join(',')}).`,
      };
    }
    return {};
  }

  async _adminLogin(lock, { optional = false, attempts = 2 } = {}) {
    if (typeof lock.macro_adminLogin !== 'function') {
      if (optional) return false;
      throw new Error('SDK lock tidak support admin login');
    }
    if (lock.adminAuth) return true;

    let lastErr = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      this._clearBleResponses(lock);
      try {
        const ok = await this._withTimeout(
          lock.macro_adminLogin(),
          OP_TIMEOUT_MS,
          'adminLogin'
        );
        if (ok) return true;
        lastErr = new Error('macro_adminLogin returned false');
      } catch (e) {
        lastErr = e;
      }
      if (attempt < attempts) await new Promise((r) => setTimeout(r, 200));
    }

    if (optional) return false;
    throw new Error(
      `Admin login gagal: ${lastErr?.message || 'unknown'}. ` +
      'Sentuh keypad lock untuk wake, atau re-pair via wizard kalau credentials expired.'
    );
  }

  /**
   * Probe lock battery via passive BLE advertising (no GATT connect).
   * Falls back gracefully — returns null kalau lock sleep / gateway offline.
   */
  async _probeBattery(deviceId, row = null) {
    row = row || this._resolveLock(deviceId);
    const targetMac = row.lock_mac;

    try {
      this._assertReady();
    } catch {
      return null;
    }

    const cached = this._foundLockCache.get(targetMac);
    if (cached) {
      const b = this._readBatteryFromLock(cached.lock);
      if (b != null) return b;
    }

    // Scan lewat gateway mati hanya membuang 20s sambil menahan BLE.
    if (row.gateway_id) {
      try {
        this._assertGatewayOnline(row.gateway_id);
      } catch {
        return null;
      }
    }

    try {
      const client = await this._getSdkClient();
      if (typeof this._sdk?.registerKnownLockMacs === 'function') {
        this._sdk.registerKnownLockMacs(
          this.store.listTtlockBleLocks().map((r) => r.lock_mac)
        );
      }

      const existing = this._getLockFromClient(client, targetMac);
      if (existing) {
        const b = this._readBatteryFromLock(existing);
        if (b != null) {
          this._foundLockCache.set(targetMac, { lock: existing, ts: Date.now() });
          this._persistBattery(deviceId, b);
          return b;
        }
      }

      const lock = await this._scanForLock(
        client,
        row,
        targetMac,
        deviceId,
        BATTERY_SCAN_TIMEOUT_MS
      );
      const battery = this._readBatteryFromLock(lock);
      if (battery != null) {
        this._foundLockCache.set(targetMac, { lock, ts: Date.now() });
        this._persistBattery(deviceId, battery);
      }
      return battery;
    } catch (e) {
      this.logger.warn(`[ttlock-ble] battery probe device=${deviceId}: ${e.message}`);
      return null;
    }
  }

  // -------- internal helpers ------------------------------------------

  /**
   * Resolve deviceId → entry di ttlock_ble_locks. Throw kalau lock
   * belum di-pair (operator harus jalankan pairing CLI dulu).
   */
  _resolveLock(deviceId) {
    const row = this.store.getTtlockBleLock(deviceId);
    if (!row) {
      const e = new Error(
        `Lock Simplo Bridge belum di-pair: device_id=${deviceId}. ` +
        `Pair lock dulu via Pengaturan → Simplo Bridge → Tambahkan Smartlock.`
      );
      e.status = 404;
      throw e;
    }
    return row;
  }

  _assertReady() {
    if (!this.transport.isConfigured()) {
      const e = new Error(
        'MQTT broker belum dikonfigurasi. Buka Settings → Simplo Bridge ' +
        'dan isi URL/username/password.'
      );
      e.status = 412;
      throw e;
    }
    if (!this.transport.connected) {
      const e = new Error(
        `MQTT broker tidak terhubung (${this.transport.connectError || 'belum connect'}). ` +
        `Cek koneksi internet & credentials.`
      );
      e.status = 503;
      throw e;
    }
    if (!this.bridge) {
      const e = new Error(
        'NobleMqttBridge belum di-init. Ini bug konfigurasi server, ' +
        'silakan restart server. Kalau persisten, periksa server log.'
      );
      e.status = 500;
      throw e;
    }
  }

  /**
   * Pilih gateway online terdekat dengan lock. Strategi:
   *   1. Kalau ada gateway_id yang ke-bind ke lock di DB, prefer itu.
   *   2. Else pakai gateway online pertama yang sudah pernah scan MAC ini.
   *   3. Else throw "tidak ada gateway online untuk lock ini".
   */
  _pickGatewayFor(lockRow) {
    const gwStatus = this.transport.getStatus();
    const online = (gwStatus.gateways || []).filter((g) => g.status === 'online');
    if (online.length === 0) {
      const e = new Error(
        `Tidak ada ESP32 gateway online di MQTT broker. ` +
        `Periksa: (1) ESP32 powered on, (2) ESP32 WiFi connected, ` +
        `(3) ESP32 credentials MQTT benar. Cek Settings → Simplo Bridge ` +
        `untuk daftar gateway aktif.`
      );
      e.status = 503;
      throw e;
    }
    if (lockRow.gateway_id) {
      const preferred = online.find((g) => g.gateway_id === lockRow.gateway_id);
      if (preferred) return preferred;
    }
    return online[0];
  }

  // -------- public API (uniform with TTLockClient cloud) --------------

  async discoverDevices() {
    this._assertReady();
    // Untuk BLE bridge, discovery = scan BLE advertising lewat ESP32.
    // Phase 1: return locks yang sudah di-pair di DB (operator sudah
    // pair via wizard). Fase 2 akan tambah live scan via bridge.
    const locks = this.store.listTtlockBleLocks();
    return {
      platform: TTLOCK_BLE_PLATFORM,
      devices: locks.map((l) => ({
        id: l.device_id,
        name: l.lock_alias || `Lock ${l.lock_mac.slice(-6)}`,
        platform: TTLOCK_BLE_PLATFORM,
        mac: l.lock_mac,
        gateway_id: l.gateway_id,
        paired_at: l.paired_at,
      })),
      successful_endpoint: 'ttlock-ble-mqtt:store',
      attempts: 1,
    };
  }

  async getDeviceSnapshot(deviceId, { probeBattery = false } = {}) {
    const lock = this._resolveLock(deviceId);
    const gwStatus = this.transport.getStatus();
    const gateway = (gwStatus.gateways || []).find((g) => g.gateway_id === lock.gateway_id);

    const reg = this.store.getSmartlock(deviceId);
    let battery = reg && Number.isFinite(reg.last_battery) ? reg.last_battery : null;
    if (probeBattery) {
      const probed = await this._probeBattery(deviceId, lock);
      if (probed != null) battery = probed;
    }

    return {
      device_id: deviceId,
      platform: TTLOCK_BLE_PLATFORM,
      info: {
        product_name: lock.lock_alias || 'TTLock (BLE)',
        product_id: 'ttlock-ble',
        category: 'smartlock',
        active_time: Math.floor(lock.paired_at / 1000),
        update_time: Math.floor(lock.updated_at / 1000),
      },
      status: {
        mac: lock.lock_mac,
        gateway_id: lock.gateway_id,
        gateway_online: gateway ? gateway.status === 'online' : false,
        gateway_last_seen: gateway ? gateway.last_health_at : null,
      },
      // Hanya event lock/unlock nyata — bukan health ping ESP32 gateway.
      last_seen_ms: this._cachedLockEventMs(deviceId),
      battery,
      error: null,
    };
  }

  /**
   * Add temporary PIN via BLE.
   *
   * passwordId convention: untuk BLE, "id" yang dipakai server adalah
   * `ble:<pin>` (PIN itu sendiri di-encode). Alasannya: TTLock SDK
   * `deletePassCode(type, passCode)` butuh PIN string, bukan ID. Dengan
   * encode PIN ke id, server tidak perlu query lock untuk mapping
   * id↔password (lock BLE memang tidak expose API listPasswords).
   *
   * @param {object} args
   * @param {string} args.deviceId
   * @param {string} args.password - 4-6 digit angka
   * @param {number} args.effectiveTime - Unix seconds
   * @param {number} args.invalidTime - Unix seconds
   * @param {string} [args.revokePasswordId] - Ada PIN lama di rental → kosongkan
   *   semua PIN tamu dulu (clearPassCodes), lalu add PIN baru.
   * @param {boolean} [args.replaceExisting] - Lock kamar: kosongkan semua PIN
   *   tamu dulu walau tidak ada PIN lama tercatat (penghuni baru).
   * @returns {Promise<{id, device_id, platform, warning?}>}
   */
  async createTempPassword({
    deviceId,
    name,
    password,
    effectiveTime,
    invalidTime,
    revokePasswordId,
    extraPinsToPurge = [],
    priority = 'room',
    replaceExisting = false,
  } = {}) {
    // Input validation FIRST (cheap, no I/O) — surface fastest feedback
    // ke operator. MQTT/lock readiness checked after, di _withDeviceMutex
    // → _findLock → _getSdkClient → _assertReady.
    if (!deviceId) throw new Error('deviceId wajib diisi');
    const pin = String(password);
    if (!/^\d{4,6}$/.test(pin)) {
      const e = new Error('Simplo Bridge PIN harus 4-6 digit angka');
      e.status = 400;
      throw e;
    }
    const start = new Date(Number(effectiveTime) * 1000);
    const end = new Date(Number(invalidTime) * 1000);
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
      const e = new Error('effectiveTime / invalidTime tidak valid (must Unix seconds, end > start)');
      e.status = 400;
      throw e;
    }
    const { startStr, endStr } = this._guestPassCodeDateStrings(
      effectiveTime,
      invalidTime,
      priority
    );
    // resolveLock juga cheap (just DB lookup), fail fast kalau device unknown.
    this._resolveLock(deviceId);
    this._assertReady();
    await this._getSdkClient();
    const skipFeatures = this._pinOpsSkipFeatures(deviceId);
    const replacing = Boolean(revokePasswordId)
      || (priority === 'room' && replaceExisting)
      || (priority === 'gate' && extraPinsToPurge.length > 0);
    const profile = this._pinOpProfile(priority);

    // Hard ceiling: jangan biarkan reception "Memproses…" tanpa batas kalau
    // mutex/BLE hang. Timeout di sini melepaskan caller; op di dalam tetap
    // dilindungi timeout per-perintah + stopScanLock ber-timeout.
    return this._withTimeout(
      this._withPriorityBleMutex(deviceId, () =>
        this._connectAndRun(deviceId, async (lock) => {
          const { KeyboardPwdType } = this._sdk;
          const type = KeyboardPwdType.PWD_TYPE_PERIOD;
          let warning;

          await this._ensureLockClockForPin(lock, deviceId);

          if (replacing) {
            if (!await this._adminLogin(lock)) {
              throw new Error(
                'Admin login gagal sebelum ganti PIN. Sentuh keypad lock lalu coba lagi.'
              );
            }
            const replaceResult = await this._replaceGuestPassCode(lock, deviceId, {
              revokePasswordId,
              extraPinsToPurge,
              pin,
              type,
              startStr,
              endStr,
              priority,
            });
            warning = replaceResult.warning;
          } else {
            if (!await this._adminLogin(lock, { attempts: priority === 'gate' ? 3 : 2 })) {
              throw new Error(
                'Admin login gagal sebelum tambah PIN. Sentuh keypad lock lalu coba lagi.'
              );
            }
            await this._addGuestPassCodeDirect(lock, deviceId, {
              type, pin, startStr, endStr, gateMode: priority === 'gate',
            });
          }
          return {
            id: `ble:${pin}`,
            device_id: String(deviceId),
            platform: TTLOCK_BLE_PLATFORM,
            warning,
          };
        }, {
          attempts: profile.attempts,
          label: `createTempPassword${profile.labelSuffix}`,
          skipFeatures,
          skipPersist: profile.skipPersist,
          deadlineAt: Date.now() + 95_000,
        })
      ),
      100_000,
      'createTempPassword'
    );
  }

  /**
   * Push banyak PIN ke satu lock dalam satu sesi BLE (satu admin login + satu connect).
   * Dipakai sinkronisasi bulk reader gerbang.
   */
  async batchCreateTempPasswords({
    deviceId,
    passwords = [],
    priority = 'gate',
  } = {}) {
    if (!deviceId) throw new Error('deviceId wajib diisi');
    if (!passwords.length) return [];
    this._resolveLock(deviceId);
    const skipFeatures = this._pinOpsSkipFeatures(deviceId);
    const profile = this._pinOpProfile(priority);

    return this._withPriorityBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        const { KeyboardPwdType } = this._sdk;
        const type = KeyboardPwdType.PWD_TYPE_PERIOD;

        await this._ensureLockClockForPin(lock, deviceId);

        if (!await this._adminLogin(lock)) {
          throw new Error(
            'Admin login gagal sebelum batch PIN. Sentuh keypad lock lalu coba lagi.'
          );
        }

        const results = [];
        for (const item of passwords) {
          const pin = String(item.password);
          if (!/^\d{4,6}$/.test(pin)) {
            throw new Error(`PIN tidak valid dalam batch: ${pin.length} digit`);
          }
          const { startStr, endStr } = this._guestPassCodeDateStrings(
            item.effectiveTime,
            item.invalidTime,
            priority
          );

          if (item.revokePasswordId) {
            const oldPin = this._pinFromPasswordId(item.revokePasswordId);
            if (oldPin) {
              const delOk = await this._deletePassCodeForReplace(
                lock, type, oldPin, deviceId, priority
              );
              await this._settleBleAfterDelete(lock);
            }
          }

          await this._addGuestPassCodeDirect(lock, deviceId, {
            type, pin, startStr, endStr, gateMode: priority === 'gate',
          });
          results.push({
            rental_id: item.rental_id,
            id: `ble:${pin}`,
            device_id: String(deviceId),
            platform: TTLOCK_BLE_PLATFORM,
          });
        }
        return results;
      }, {
        attempts: profile.attempts,
        label: `batchCreateTempPasswords${profile.labelSuffix}`,
        skipFeatures,
        skipPersist: profile.skipPersist,
      })
    );
  }

  /**
   * Kosongkan semua keyboard PIN tamu di lock (permanent/period/one-time).
   * Admin PIN (keypad operator) tidak ikut terhapus — disimpan terpisah di firmware.
   */
  async _clearGuestPassCodesDirect(lock, deviceId) {
    const fn = typeof lock.clearCustomPasscodesCommand === 'function'
      ? () => lock.clearCustomPasscodesCommand()
      : () => lock.clearPassCodes();
    const ok = await this._withTimeout(fn(), OP_TIMEOUT_MS, 'Simplo Bridge clearPassCodes');
    if (!ok) {
      throw new Error(
        'Simplo Bridge clearPassCodes FAILED. Kemungkinan: admin login expired ' +
        '(re-pair lock), lock sleep, atau link BLE putus — sentuh keypad lalu coba lagi.'
      );
    }
    this.logger.log(
      `[ttlock-ble] clearPassCodes OK device=${deviceId} (semua PIN tamu dihapus, admin PIN aman)`
    );
  }

  async _clearGuestPassCodes(lock, deviceId) {
    if (!lock.adminAuth && typeof lock.macro_adminLogin === 'function') {
      if (!await this._adminLogin(lock)) {
        throw new Error('Admin login gagal sebelum clearPassCodes.');
      }
    }
    await this._clearGuestPassCodesDirect(lock, deviceId);
  }

  async _addGuestPassCodeDirect(lock, deviceId, {
    type,
    pin,
    startStr,
    endStr,
    gateMode = false,
    allowClearOnDuplicate = true,
  }) {
    const isGate = gateMode;

    const runAdd = async (label = 'add') => {
      if (!lock.adminAuth) {
        await this._adminLogin(lock);
      }
      this.logger.log(
        `[ttlock-ble] addPassCode ${label} device=${deviceId} ` +
        `pin=*****${pin.slice(-2)} start=${startStr} end=${endStr}`
      );
      const ok = await this._withTimeout(
        lock.addPassCode(type, pin, startStr, endStr),
        OP_TIMEOUT_MS,
        `Simplo Bridge addPassCode ${label}`
      );
      if (!ok) {
        throw new Error('addPassCode returned false');
      }
    };

    const verifyRoomOrThrow = async (label) => {
      await this._settleBleAfterAdd(lock);
      await new Promise((r) => setTimeout(r, 600));
      if (await this._guestPassCodeExistsOnLock(lock, pin, { type, startStr, endStr, deviceId })) {
        this.logger.log(
          `[ttlock-ble] addPassCode OK+verified (${label}) device=${deviceId} ` +
          `pin=*****${pin.slice(-2)}`
        );
        return;
      }
      // addPassCode bisa balas SUCCESS tanpa menyimpan PIN (keypad menolak).
      // Kalau list maupun updatePassCode tidak menemukan PIN, anggap gagal.
      throw new Error(
        `Lock kamar membalas sukses tapi PIN *****${pin.slice(-2)} tidak ` +
        'tersimpan di lock. Sentuh keypad lock lalu coba lagi.'
      );
    };

    /**
     * Reader gerbang bisa membalas addPassCode SUCCESS tapi diam-diam tidak
     * menyimpan PIN-nya — firmware menolak sebagian nomor tanpa memberi error.
     * Hasil add di gerbang karena itu harus dibaca ulang dari lock; kalau tidak,
     * sistem melaporkan PIN aktif sementara keypad menolaknya.
     */
    const verifyGateOrThrow = async (label) => {
      await this._settleBleAfterAdd(lock);
      await new Promise((r) => setTimeout(r, 400));
      const codes = await this._readGuestPassCodesFromLock(lock, { attempts: 2 });
      if (codes.some((p) => p.password === pin)) {
        this.logger.log(
          `[ttlock-ble] addPassCode OK+verified (${label}) device=${deviceId} ` +
          `pin=*****${pin.slice(-2)}`
        );
        return;
      }
      throw new Error(
        `Reader gerbang membalas sukses tapi PIN *****${pin.slice(-2)} tidak ada ` +
        'di daftar PIN lock — firmware menolak nomor ini. Pakai nomor PIN lain.'
      );
    };

    const verifyOrThrow = isGate ? verifyGateOrThrow : verifyRoomOrThrow;

    // Firmware reader gerbang (S8503) memasukkan PIN yang dihapus ke blacklist:
    // PIN itu tetap ditolak di keypad (log type 13 PASSCODE_IN_BLACK_LIST) walau
    // sudah ditulis ulang dan addPassCode balas SUCCESS. Jadi PIN yang mau
    // ditulis tidak boleh dihapus lebih dulu. Kalau add ditolak karena PIN-nya
    // sudah ada, clearPassCodes dulu — clear mereset tabel PIN + blacklist.
    const addOrClearThenAdd = async (label) => {
      try {
        await runAdd(label);
      } catch (e) {
        if (!isGate || !allowClearOnDuplicate) throw e;
        if (!/create passcode response|returned false/i.test(e.message)) throw e;
        this.logger.warn(
          `[ttlock-ble] addPassCode ditolak device=${deviceId} ` +
          `pin=*****${pin.slice(-2)} (${e.message}) — clearPassCodes lalu tulis ulang`
        );
        await this._clearGuestPassCodes(lock, deviceId);
        await this._settleBleAfterClear(lock);
        await runAdd(`${label}+clear`);
      }
    };

    try {
      await addOrClearThenAdd('1st');
      await this._settleBleAfterAdd(lock);
      try {
        await verifyOrThrow('1st');
      } catch (firstVerifyErr) {
        this.logger.warn(
          `[ttlock-ble] add verify gagal, retry sekali device=${deviceId} ` +
          `pin=*****${pin.slice(-2)}: ${firstVerifyErr.message}`
        );
        let retryLabel = 'retry';
        if (!isGate && await this._noOtherGuestPassCodesOnLock(lock, pin, deviceId)) {
          await this._clearGuestPassCodes(lock, deviceId);
          await this._settleBleAfterClear(lock);
          retryLabel = 'retry+clear';
        }
        await addOrClearThenAdd(retryLabel);
        await this._settleBleAfterAdd(lock);
        await verifyOrThrow(retryLabel);
      }
    } catch (e) {
      if (e.message === 'Failed create passcode response') {
        throw new Error(
          'Lock menolak PIN baru (response FAILED). Coba generate PIN lagi — ' +
          'sentuh keypad lock dulu. Admin PIN tidak terpengaruh.'
        );
      }
      throw e;
    }
  }

  /**
   * Hapus satu PIN tamu (untuk reader gerbang / multi-PIN).
   * passwordId format: `ble:<pin>` (sama seperti createTempPassword).
   */
  async deleteSingleTempPassword(passwordId, deviceId, { priority = 'room' } = {}) {
    if (!deviceId) throw new Error('deviceId wajib diisi');
    const pin = this._pinFromPasswordId(passwordId);
    if (!pin) {
      throw new Error(
        'passwordId Simplo Bridge tidak valid untuk hapus satu PIN (harus ble:<pin>)'
      );
    }
    this._resolveLock(deviceId);
    const skipFeatures = this._pinOpsSkipFeatures(deviceId);
    const profile = this._pinOpProfile(priority);

    this._assertReady();
    await this._getSdkClient();

    return this._withPriorityBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        const { KeyboardPwdType } = this._sdk;
        if (!await this._adminLogin(lock, { attempts: profile.attempts })) {
          throw new Error('Admin login gagal sebelum hapus PIN. Sentuh keypad lock lalu coba lagi.');
        }
        if (priority === 'gate') {
          const ok = await this._deleteGuestPassCodeGateForce(
            lock,
            pin,
            KeyboardPwdType,
            { label: 'Simplo Bridge deletePassCode (gate)' }
          );
          if (!ok) {
            throw new Error(
              `PIN *****${pin.slice(-2)} tidak bisa dihapus dari lock gerbang. ` +
              'Gunakan Sinkron PIN untuk bersihkan orphan.'
            );
          }
          this.logger.log(
            `[ttlock-ble] deletePassCode OK (gate) device=${deviceId} pin=*****${pin.slice(-2)}`
          );
          return true;
        }
        const stillOnLockError = () => new Error(
          `PIN *****${pin.slice(-2)} masih aktif di lock kamar setelah dihapus. ` +
          'Sentuh keypad lock, tunggu 2–3 detik, lalu coba lagi.'
        );
        // deletePassCode tunggal sering balas SUCCESS padahal PIN tetap bisa
        // dipakai. Lock kamar hanya untuk satu penghuni, jadi kalau tidak ada
        // PIN tamu lain, kosongkan semua PIN tamu (admin PIN tidak ikut).
        const codes = await this._readGuestPassCodesFromLock(lock, { attempts: 2 });
        const hasOtherGuestPins = codes.some((p) => p.password && p.password !== pin);
        if (!hasOtherGuestPins) {
          await this._clearGuestPassCodesDirect(lock, deviceId);
          await this._settleBleAfterClear(lock);
          if (await this._guestPassCodeOnLock(lock, pin)) throw stillOnLockError();
          this.logger.log(
            `[ttlock-ble] deletePassCode OK via clearPassCodes device=${deviceId} ` +
            `pin=*****${pin.slice(-2)}`
          );
          return true;
        }
        if (!codes.some((p) => p.password === pin)) {
          this.logger.log(
            `[ttlock-ble] deletePassCode skip device=${deviceId} pin=*****${pin.slice(-2)} ` +
            '(sudah tidak ada di lock)'
          );
          return true;
        }
        let ok = await this._deleteGuestPassCodeVerified(
          lock,
          pin,
          KeyboardPwdType,
          {
            knownType: KeyboardPwdType.PWD_TYPE_PERIOD,
            label: 'Simplo Bridge deletePassCode (room)',
            trustEmptyList: true,
          }
        );
        if (!ok) {
          // Fallback sama seperti ganti PIN: hapus semua tipe tanpa re-list ketat
          ok = await this._deleteGuestPassCodeGateForce(
            lock,
            pin,
            KeyboardPwdType,
            { label: 'Simplo Bridge deletePassCode (room force)' }
          );
        }
        if (!ok) {
          throw new Error(
            `PIN *****${pin.slice(-2)} tidak bisa dihapus dari lock kamar. ` +
            'Sentuh keypad lock, tunggu 2–3 detik, lalu coba Cabut PIN lagi.'
          );
        }
        if (await this._guestPassCodeOnLock(lock, pin)) throw stillOnLockError();
        this.logger.log(`[ttlock-ble] deletePassCode OK device=${deviceId} pin=*****${pin.slice(-2)}`);
        return true;
      }, {
        attempts: profile.attempts,
        label: `deleteSingleTempPassword${profile.labelSuffix}`,
        skipFeatures: priority === 'gate' ? false : skipFeatures,
        skipPersist: profile.skipPersist,
      })
    );
  }

  _pinFromPasswordId(passwordId) {
    if (!passwordId) return null;
    const raw = String(passwordId);
    if (raw.startsWith('ble:')) {
      const pin = raw.slice(4);
      return /^\d{4,6}$/.test(pin) ? pin : null;
    }
    return /^\d{4,6}$/.test(raw) ? raw : null;
  }

  /**
   * Hapus beberapa PIN tamu dari reader gerbang dalam satu sesi BLE.
   */
  async purgeGuestPassCodes(deviceId, { pins = [], priority = 'gate' } = {}) {
    if (!deviceId) throw new Error('deviceId wajib diisi');
    const toDelete = [...new Set(
      (pins || []).map((p) => String(p || '').trim()).filter((p) => /^\d{4,6}$/.test(p))
    )];
    if (toDelete.length === 0) {
      return { device_id: String(deviceId), purged: [], failed: [] };
    }
    this._resolveLock(deviceId);
    this._assertReady();
    await this._getSdkClient();
    const profile = this._pinOpProfile(priority);

    return this._withPriorityBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        const { KeyboardPwdType } = this._sdk;
        if (!await this._adminLogin(lock, { attempts: 3 })) {
          throw new Error(
            'Admin login gagal sebelum hapus PIN gerbang. Sentuh keypad lalu coba lagi.'
          );
        }
        const purged = [];
        const failed = [];
        for (const pin of toDelete) {
          const ok = await this._deleteGuestPassCodeGateForce(
            lock,
            pin,
            KeyboardPwdType,
            { label: `purgeGatePin pin=*****${pin.slice(-2)}` }
          );
          if (ok) {
            purged.push(pin);
            this.logger.log(
              `[ttlock-ble] purgeGatePin OK device=${deviceId} pin=*****${pin.slice(-2)}`
            );
          } else {
            failed.push({ pin, error: 'deletePassCode gagal semua tipe' });
            this.logger.warn(
              `[ttlock-ble] purgeGatePin GAGAL device=${deviceId} pin=*****${pin.slice(-2)}`
            );
          }
        }
        return {
          device_id: String(deviceId),
          purged,
          failed,
        };
      }, {
        attempts: profile.attempts,
        label: `purgeGuestPassCodes${profile.labelSuffix}`,
        skipFeatures: false,
        skipPersist: profile.skipPersist,
      })
    );
  }

  /**
   * Cabut semua PIN tamu dari lock via BLE (bukan satu PIN saja).
   *
   * Menggunakan SDK `clearPassCodes()` — admin PIN keypad operator tidak
   * ikut terhapus. `passwordId` hanya untuk kompatibilitas API (DB/rental);
   * isinya tidak dipakai untuk lookup di lock.
   */
  async deleteTempPassword(passwordId, deviceId) {
    if (!deviceId) throw new Error('deviceId wajib diisi');
    this._resolveLock(deviceId);

    return this._withPriorityBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        await this._clearGuestPassCodes(lock, deviceId);
        return true;
      }, {
        attempts: PIN_OP_ATTEMPTS_ROOM,
        label: 'clearPassCodes',
        skipFeatures: this._pinOpsSkipFeatures(deviceId),
      })
    );
  }

  /**
   * Rekonsiliasi PIN tamu di satu sesi BLE: baca lock → hapus orphan → add missing
   * → verifikasi tiap add via getPassCodes (sumber kebenaran = memori lock).
   */
  /**
   * @param forceClear Kosongkan seluruh PIN tamu dulu sebelum menulis ulang
   *   daftar expected. Dipakai untuk memulihkan PIN yang masuk blacklist
   *   firmware gerbang (keypad menolak walau addPassCode balas SUCCESS).
   */
  async reconcileGuestPassCodes(
    deviceId,
    { expected = [], extraPinsToDelete = [], priority = 'gate', forceClear = false } = {}
  ) {
    if (!deviceId) throw new Error('deviceId wajib diisi');
    this._resolveLock(deviceId);
    this._assertReady();
    await this._getSdkClient();
    if (!this._sdk?.KeyboardPwdType) {
      throw new Error('SDK Simplo Bridge belum siap. Coba lagi dalam beberapa detik.');
    }
    const { KeyboardPwdType } = this._sdk;
    const type = KeyboardPwdType.PWD_TYPE_PERIOD;
    const profile = this._pinOpProfile(priority);

    return this._withPriorityBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        await this._ensureFeatures(lock);
        if (!await this._adminLogin(lock, { attempts: 3 })) {
          throw new Error(
            'Admin login gagal sebelum rekonsiliasi PIN gerbang. Sentuh keypad lock lalu coba lagi.'
          );
        }

        let lockPins = await this._readGuestPassCodesFromLock(lock);
        const lockPinTypeByPassword = new Map();
        for (const p of lockPins) {
          if (p.password) {
            lockPinTypeByPassword.set(p.password, p.pwd_type_raw);
          }
        }
        const lockPinSet = new Set(lockPins.map((p) => p.password));
        const verifiedPinSet = new Set(lockPinSet);
        const expectedPinSet = new Set(
          expected.map((e) => String(e.pin)).filter((p) => /^\d{4,6}$/.test(p))
        );

        const buildOrphanDeleteSet = () => {
          const orphansToDelete = new Set();
          for (const pin of lockPinSet) {
            if (!expectedPinSet.has(pin)) orphansToDelete.add(pin);
          }
          for (const raw of extraPinsToDelete) {
            const pin = String(raw || '').trim();
            if (pin && /^\d{4,6}$/.test(pin) && !expectedPinSet.has(pin)) {
              orphansToDelete.add(pin);
            }
          }
          return orphansToDelete;
        };

        const orphansRemoved = [];
        const deleteOrphanPins = async (label) => {
          for (const pin of buildOrphanDeleteSet()) {
            let removed = false;
            try {
              removed = await this._deleteGuestPassCodeGateForce(
                lock,
                pin,
                KeyboardPwdType,
                { label: `reconcile ${label} deletePassCode` }
              );
            } catch (e) {
              orphansRemoved.push({ pin, removed: false, error: e.message });
              continue;
            }
            orphansRemoved.push({ pin, removed });
            if (removed) {
              lockPinSet.delete(pin);
              verifiedPinSet.delete(pin);
              lockPinTypeByPassword.delete(pin);
            }
          }
        };

        const addExpectedPins = async (targetAdded, targetUnchanged, targetFailed) => {
          for (const exp of expected) {
            const pin = String(exp.pin);
            if (!/^\d{4,6}$/.test(pin)) continue;
            if (lockPinSet.has(pin)) {
              targetUnchanged.push({ rental_id: exp.rental_id, pin });
              verifiedPinSet.add(pin);
              continue;
            }
            const { startStr, endStr } = this._guestPassCodeDateStrings(
              exp.start_at,
              exp.end_at,
              priority
            );
            try {
              await this._addGuestPassCodeDirect(lock, deviceId, {
                type, pin, startStr, endStr, gateMode: true,
                // clearPassCodes di tengah loop akan menghapus PIN kamar lain
                // yang baru ditulis — hanya aman kalau cuma satu PIN expected.
                allowClearOnDuplicate: expected.length <= 1,
              });
              lockPinSet.add(pin);
              verifiedPinSet.add(pin);
              targetAdded.push({ rental_id: exp.rental_id, pin });
            } catch (e) {
              targetFailed.push({ rental_id: exp.rental_id, pin, error: e.message });
            }
          }
        };

        if (forceClear) {
          this.logger.log(
            `[ttlock-ble] gate reconcile: clearPassCodes device=${deviceId} ` +
            `(reset tabel PIN + blacklist firmware)`
          );
          await this._clearGuestPassCodes(lock, deviceId);
          await this._settleBleAfterClear(lock);
          lockPinSet.clear();
          verifiedPinSet.clear();
          lockPinTypeByPassword.clear();
        } else {
          await deleteOrphanPins('pre-add');
        }

        lock.adminAuth = false;
        this._clearBleResponses(lock);
        await new Promise((r) => setTimeout(r, 400));
        if (!await this._adminLogin(lock, { attempts: 3 })) {
          throw new Error(
            'Admin login gagal setelah hapus PIN lama di gerbang. Sentuh keypad lalu coba lagi.'
          );
        }

        const added = [];
        const unchanged = [];
        const failed = [];

        await addExpectedPins(added, unchanged, failed);

        lockPins = await this._readGuestPassCodesFromLock(lock);
        for (const p of lockPins) {
          if (p.password) {
            lockPinSet.add(String(p.password));
            lockPinTypeByPassword.set(p.password, p.pwd_type_raw);
          }
        }
        await deleteOrphanPins('post-add');

        lockPins = await this._readGuestPassCodesFromLock(lock);
        const orphansStillOnLock = lockPins.filter(
          (p) => p.password && !expectedPinSet.has(p.password)
        );
        if (orphansStillOnLock.length > 0) {
          this.logger.warn(
            `[ttlock-ble] gate reconcile: ${orphansStillOnLock.length} orphan(s) tetap di lock ` +
            `(${orphansStillOnLock.map((p) => p.password).join(', ')}) — clearPassCodes + rebuild`
          );
          for (const o of orphansStillOnLock) {
            orphansRemoved.push({
              pin: o.password,
              removed: false,
              pending_clear: true,
            });
          }
          await this._clearGuestPassCodes(lock, deviceId);
          await this._settleBleAfterClear(lock);
          lockPinSet.clear();
          verifiedPinSet.clear();
          lockPinTypeByPassword.clear();
          for (const o of orphansStillOnLock) {
            const idx = orphansRemoved.findIndex((r) => r.pin === o.password && r.pending_clear);
            if (idx >= 0) {
              orphansRemoved[idx] = { pin: o.password, removed: true, method: 'clear_rebuild' };
            }
          }
          await addExpectedPins(added, unchanged, failed);
          lockPins = await this._readGuestPassCodesFromLock(lock);
        }

        lockPins = await this._readGuestPassCodesFromLock(lock);
        if (lockPins.length === 0 && verifiedPinSet.size > 0) {
          lockPins = [...verifiedPinSet].map((password) => ({
            id: `ble:${password}`,
            password,
            pin_type: 'period',
            effective_time: null,
            invalid_time: null,
            source: 'verified',
          }));
        }

        return {
          device_id: String(deviceId),
          platform: TTLOCK_BLE_PLATFORM,
          lock_pins: lockPins,
          verified_pins: [...verifiedPinSet],
          orphans_removed: orphansRemoved,
          added,
          unchanged,
          failed,
        };
      }, {
        attempts: profile.attempts,
        label: `reconcileGuestPassCodes${profile.labelSuffix}`,
        skipFeatures: this._pinOpsSkipFeatures(deviceId),
        skipPersist: profile.skipPersist,
      })
    );
  }

  /**
   * Daftar PIN tamu di lock. refresh=false → kosong (tidak ada cache server).
   * refresh=true → baca langsung dari lock via getPassCodes() (admin login + BLE).
   */
  async listTempPasswords({ deviceId, valid = true, refresh = false, priority = 'gate' } = {}) {
    this._resolveLock(deviceId);
    if (!refresh) return [];

    this._assertReady();
    await this._getSdkClient();

    const profile = this._pinOpProfile(priority);
    const skipFeatures = this._pinOpsSkipFeatures(deviceId);

    return this._withBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        await this._ensureFeatures(lock);
        if (!await this._adminLogin(lock)) {
          throw new Error(
            'Admin login gagal sebelum baca PIN. Sentuh keypad lock lalu coba lagi.'
          );
        }
        if (
          typeof lock.getPassCodes !== 'function' &&
          typeof lock.getCustomPasscodesCommand !== 'function'
        ) {
          throw new Error('Firmware lock tidak support baca daftar PIN tamu');
        }
        const now = Math.floor(Date.now() / 1000);
        const norm = await this._readGuestPassCodesFromLock(lock);

        if (!valid) return norm;
        return norm.filter(
          (p) => !p.invalid_time || p.invalid_time >= now
        );
      }, {
        attempts: profile.attempts,
        label: `listTempPasswords${profile.labelSuffix}`,
        skipFeatures: priority === 'gate' ? false : skipFeatures,
        skipPersist: profile.skipPersist,
      })
    );
  }

  /**
   * Admin keyboard PIN yang dipakai operator di keypad lock (bukan temp PIN
   * sewa). Default di-read dari lock_data di DB; pass refresh=true untuk
   * tarik langsung dari lock via BLE.
   */
  async getAdminPasscodeInfo(deviceId, { refresh = false } = {}) {
    const row = this._resolveLock(deviceId);
    const cached = this._parseLockDataJson(row.lock_data_json);

    if (!refresh) {
      return {
        device_id: deviceId,
        admin_passcode: cached.adminPasscode,
        remote_unlock: cached.remoteUnlock,
        source: 'db',
      };
    }

    return this._runLockOp(deviceId, async (lock) => {
      // getAdminCode / controlRemoteUnlock cukup AES key — tidak perlu
      // macro_adminLogin (unlock() juga pakai checkUserTime, bukan admin login).
      let adminPasscode = cached.adminPasscode;
      if (typeof lock.getAdminCodeCommand === 'function') {
        const live = await this._readAdminPasscodeFromLock(lock);
        if (live) {
          adminPasscode = live;
          lock.privateData.adminPasscode = live;
        }
      }

      let remoteUnlock = lock.remoteUnlock;
      if (typeof lock.controlRemoteUnlockCommand === 'function') {
        try {
          remoteUnlock = await this._withTimeout(
            lock.controlRemoteUnlockCommand(),
            OP_TIMEOUT_MS,
            'getRemoteUnlock'
          );
          lock.remoteUnlock = remoteUnlock;
        } catch (e) {
          this.logger.warn(`[ttlock-ble] read remote unlock setting: ${e.message}`);
        }
      }

      return {
        device_id: deviceId,
        admin_passcode: adminPasscode || lock.privateData?.adminPasscode || null,
        remote_unlock: remoteUnlock,
        source: 'lock',
      };
    });
  }

  async _readAdminPasscodeFromLock(lock) {
    if (typeof lock.getAdminCodeCommand !== 'function') return null;
    try {
      const code = await this._withTimeout(
        lock.getAdminCodeCommand(),
        OP_TIMEOUT_MS,
        'getAdminCode'
      );
      const s = code ? String(code) : '';
      if (!/^\d{4,9}$/.test(s)) return null;
      return s;
    } catch (e) {
      this.logger.warn(`[ttlock-ble] getAdminCode failed: ${e.message}`);
      return null;
    }
  }

  async _setAdminKeyboardPwd(lock, pin) {
    if (typeof lock.setAdminKeyboardPwdCommand !== 'function') {
      throw new Error('SDK lock tidak support set admin PIN');
    }
    await this._adminLogin(lock);
    const set = await this._withTimeout(
      lock.setAdminKeyboardPwdCommand(pin),
      OP_TIMEOUT_MS,
      'setAdminPasscode'
    );
    lock.privateData.adminPasscode = set;
    await this._operateFinished(lock);
    return set;
  }

  async _setRemoteUnlock(lock, enabled) {
    const value = enabled ? 1 : 0;
    if (typeof lock.controlRemoteUnlockCommand !== 'function') {
      throw new Error('Lock tidak support pengaturan remote unlock');
    }
    const { FeatureValue } = require('ttlock-sdk-js/dist/constant/FeatureValue');
    if (
      lock.featureList &&
      typeof lock.featureList.has === 'function' &&
      !lock.featureList.has(FeatureValue.CONFIG_GATEWAY_UNLOCK)
    ) {
      throw new Error(
        'Firmware lock tidak support remote unlock (feature CONFIG_GATEWAY_UNLOCK tidak ada).'
      );
    }
    await this._adminLogin(lock);
    await this._withTimeout(
      lock.controlRemoteUnlockCommand(value),
      OP_TIMEOUT_MS,
      'setRemoteUnlock'
    );
    const readBack = await this._withTimeout(
      lock.controlRemoteUnlockCommand(),
      OP_TIMEOUT_MS,
      'verifyRemoteUnlock'
    );
    if (Number(readBack) !== value) {
      throw new Error(
        `Remote unlock tidak terverifikasi di lock (harus ${value}, lock=${readBack}).`
      );
    }
    lock.remoteUnlock = readBack;
    await this._operateFinished(lock);
    return readBack;
  }

  async _operateFinished(lock) {
    if (typeof lock.operateFinishedCommand !== 'function') return;
    try {
      await this._withTimeout(
        lock.operateFinishedCommand(),
        OP_TIMEOUT_MS,
        'operateFinished'
      );
    } catch (e) {
      this.logger.warn(`[ttlock-ble] operateFinished skipped: ${e.message}`);
    }
  }

  /**
   * Set / ganti admin keyboard PIN di lock fisik.
   */
  async setAdminPasscode(deviceId, passcode) {
    const pin = String(passcode || '');
    if (!/^\d{4,9}$/.test(pin)) {
      const e = new Error('Admin PIN harus 4-9 digit angka');
      e.status = 400;
      throw e;
    }

    return this._runLockOp(deviceId, async (lock) => {
      const set = await this._setAdminKeyboardPwd(lock, pin);
      return { device_id: deviceId, admin_passcode: set };
    });
  }

  /**
   * Aktifkan / nonaktifkan fitur remote unlock di firmware lock.
   */
  async setRemoteUnlockEnabled(deviceId, enabled) {
    return this._runLockOp(deviceId, async (lock) => {
      const remoteUnlock = await this._setRemoteUnlock(lock, enabled);
      return { device_id: deviceId, remote_unlock: remoteUnlock };
    });
  }

  /**
   * Factory-reset lock fisik via BLE (COMM_RESET_LOCK).
   * Dipakai saat operator melepas lock Simplo Bridge dari Luckey —
   * lock kembali ke pairing mode tanpa reset fisik di mainboard.
   */
  async resetLock(deviceId) {
    const row = this._resolveLock(deviceId);

    return this._withBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        if (!lock.isInitialized()) {
          this.logger.log(`[ttlock-ble] resetLock skip — ${deviceId} sudah factory state`);
          return { device_id: deviceId, reset: true, already_reset: true };
        }
        if (typeof lock.resetLock !== 'function') {
          throw new Error('SDK lock tidak support resetLock');
        }
        const ok = await this._withTimeout(
          lock.resetLock(),
          OP_TIMEOUT_MS * 2,
          'resetLock'
        );
        if (!ok) {
          throw new Error(
            'resetLock ditolak lock. Sentuh keypad untuk wake, lalu coba lagi.'
          );
        }
        this._foundLockCache.delete(row.lock_mac);
        this.logger.log(`[ttlock-ble] resetLock OK device=${deviceId}`);
        return { device_id: deviceId, reset: true };
      }, {
        attempts: 3,
        label: 'resetLock',
        skipFeatures: true,
        skipPersist: true,
        forceColdConnect: true,
      })
    );
  }

  /**
   * Bangunkan lock (sama seperti remoteUnlock) lalu tarik histori operasi.
   *
   * SDK:
   *   - COMM_GET_OPERATE_LOG via getOperationLogCommand(seq)
   *   - 0xFFFF = unread; N = satu record (backfill)
   *   - Jangan pakai getOperationLog(all=true) — hang di MQTT
   *   - Open by PIN = type 4, field `password`
   */
  async getOperationLog(deviceId, {
    maxPages = 6,
    backfill = 24,
    readTimeoutMs = 12_000,
    timeoutMs = null,
  } = {}) {
    // Budget dibawa masuk ke dalam mutex. Kalau pemanggil hanya membungkus
    // panggilan ini dengan Promise.race, promise yang kalah tetap jalan dan
    // terus memegang mutex BLE global walau hasilnya sudah tidak dipakai.
    const deadlineAt = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Date.now() + timeoutMs
      : null;
    const pages = Math.min(Math.max(Number(maxPages) || 6, 1), 12);
    const backfillN = Math.min(Math.max(Number(backfill) || 0, 0), 60);
    const readMs = Math.min(Math.max(Number(readTimeoutMs) || 12_000, 5_000), 35_000);
    const seqKey = `access_log.max_seq.${deviceId}`;
    let hintMax = 0;
    try {
      hintMax = Number(this.store.getSetting(seqKey) || 0) || 0;
    } catch (_) {
      hintMax = 0;
    }

    this.logger.log(
      `[ttlock-ble] getOperationLog: wake + fetch PIN history device=${deviceId}`
    );

    return this._runLockOp(deviceId, async (lock) => {
      if (typeof lock.getOperationLogCommand !== 'function') {
        throw new Error('Firmware/SDK lock tidak support getOperationLogCommand');
      }
      this._yieldBleToPriority('getOperationLog');

      // Setelah cold wake, buang NOTIFY awal lalu beri jeda singkat.
      // JANGAN calibrate di sini — COMM_TIME_CALIBRATE sering gagal dan
      // merusak sesi BLE sehingga getOperationLog ikut gagal.
      this._clearBleResponses(lock);
      await new Promise((r) => setTimeout(r, 300));
      this._clearBleResponses(lock);

      const out = [];
      const seen = new Set();
      let cursorHint = 0;
      let linkErrors = 0;

      const pushLog = (log) => {
        if (!log) return false;
        const key = `${log.recordNumber}:${log.recordType}:${log.operateDate}:${log.password || ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        out.push(log);
        try {
          if (Array.isArray(lock.operationLog) && log.recordNumber != null) {
            lock.operationLog[log.recordNumber] = log;
          }
        } catch (_) {
          /* ignore */
        }
        return true;
      };

      const readSeq = async (sequence) => {
        this._yieldBleToPriority('getOperationLog');
        const response = await this._withTimeout(
          lock.getOperationLogCommand(sequence),
          readMs,
          `getOperationLog-${sequence}`
        );
        const batch = (response && response.data) || [];
        let got = 0;
        let maxRn = null;
        for (const log of batch) {
          if (pushLog(log)) got += 1;
          const rn = Number(log && log.recordNumber);
          if (Number.isFinite(rn) && (maxRn === null || rn > maxRn)) maxRn = rn;
        }
        return { got, maxRn, next: response && Number(response.sequence) };
      };

      /**
       * Cari nomor record tertinggi yang benar-benar ada.
       *
       * Cursor dari pembacaan unread TIDAK bisa dipakai sebagai plafon: pada
       * lock ini cursor berhenti di 350 padahal log berlanjut sampai 460+.
       * Kalau plafon salah, semua transaksi terbaru tidak pernah terbaca.
       *
       * Sequence di luar jangkauan dijawab kosong atau di-wrap ke record 0,
       * jadi sebuah probe dianggap kena kalau nomor record yang kembali
       * memang mendekati sequence yang diminta. Log punya lubang, sehingga
       * tiap langkah mencoba beberapa sequence berurutan sebelum menyerah.
       */
      const findTopRecord = async (from) => {
        const MAX_PROBES = 80;
        const NEAR = 8;
        let top = from;
        let step = 32;
        let probes = 0;
        while (step >= 1 && probes < MAX_PROBES) {
          let advanced = false;
          for (let k = 0; k < 4 && probes < MAX_PROBES; k += 1) {
            const seq = top + step + k;
            if (seq > 0xfffe) break;
            probes += 1;
            let res;
            try {
              res = await readSeq(seq);
            } catch (e) {
              linkErrors += 1;
              this._clearBleResponses(lock);
              await new Promise((r) => setTimeout(r, 150));
              continue;
            }
            if (Number.isFinite(res.maxRn) && res.maxRn >= seq - NEAR) {
              top = Math.max(top, res.maxRn);
              advanced = true;
              break;
            }
          }
          if (!advanced) step = Math.floor(step / 2);
        }
        if (top > from) {
          this.logger.log(
            `[ttlock-ble] operationLog top device=${deviceId} ${from} → ${top}` +
            ` (${probes} probe)`
          );
        }
        return top;
      };

      // 1) Unread — retry 1× di page pertama setelah wake
      let sequence = 0xffff;
      for (let page = 0; page < pages; page += 1) {
        let pageOk = false;
        for (let tryN = 1; tryN <= (page === 0 ? 2 : 1); tryN += 1) {
          try {
            const { got, next } = await readSeq(sequence);
            this.logger.log(
              `[ttlock-ble] operationLog device=${deviceId} seq=${sequence} → next=${next} got=${got} total=${out.length}`
            );
            if (Number.isFinite(next) && next > 0 && next < 0xffff) {
              cursorHint = Math.max(cursorHint, next);
            }
            pageOk = true;
            if (!Number.isFinite(next) || next <= 0 || next === sequence) {
              sequence = 0;
            } else {
              sequence = next;
            }
            if (got === 0 && page > 0) sequence = 0;
            break;
          } catch (e) {
            linkErrors += 1;
            this.logger.warn(
              `[ttlock-ble] getOperationLog unread seq=${sequence}` +
                ` try=${tryN}: ${e.message}`
            );
            this._clearBleResponses(lock);
            await new Promise((r) => setTimeout(r, 400));
          }
        }
        if (!pageOk || sequence <= 0) break;
      }

      // 2) Langit-langit recordNumber untuk backfill PIN
      let maxNum = 0;
      for (const log of out) {
        const n = Number(log.recordNumber);
        if (Number.isFinite(n) && n > maxNum) maxNum = n;
      }
      if (cursorHint > 0) {
        const fromCursor = Math.max(0, cursorHint - 1);
        if (fromCursor > maxNum) maxNum = fromCursor;
      }
      // Watermark tidak pernah diturunkan ke cursor: cursor bisa tertinggal
      // jauh di belakang ujung log yang sebenarnya.
      if (hintMax > maxNum) maxNum = hintMax;
      // Tanpa cursor unread & tanpa watermark, titik awal tidak diketahui.
      if (!maxNum) {
        for (const probe of [2000, 1200, 800, 600, 450, 360, 240, 120, 60]) {
          try {
            const { got } = await readSeq(probe);
            this.logger.log(
              `[ttlock-ble] operationLog probe device=${deviceId} seq=${probe} got=${got}`
            );
            if (got) {
              maxNum = probe;
              break;
            }
          } catch (e) {
            linkErrors += 1;
            this.logger.warn(
              `[ttlock-ble] operationLog probe seq=${probe}: ${e.message}`
            );
          }
        }
        if (!maxNum) {
          for (const log of out) {
            const n = Number(log.recordNumber);
            if (Number.isFinite(n) && n > maxNum) maxNum = n;
          }
        }
      }

      // Naik dulu ke ujung log yang sebenarnya, baru sapu ke bawah.
      if (maxNum > 0) maxNum = await findTopRecord(maxNum);

      // 3) Backfill mundur — walk penuh jendela (PIN sering di seq lebih rendah)
      let backfillHits = 0;
      // Batas terbawah yang benar-benar tersapu run ini — dipakai sebagai
      // low-water supaya sapuan berikutnya melanjutkan tepat di bawahnya.
      let sweptFloor = 0;
      if (backfillN > 0 && maxNum > 0) {
        const startNum = Math.max(0, maxNum - backfillN + 1);
        sweptFloor = startNum;
        let consecutiveLinkErr = 0;
        for (let seq = maxNum; seq >= startNum; seq -= 1) {
          if (out.some((l) => Number(l.recordNumber) === seq)) continue;
          try {
            const { got } = await readSeq(seq);
            consecutiveLinkErr = 0;
            if (got) {
              backfillHits += 1;
              this.logger.log(
                `[ttlock-ble] operationLog backfill device=${deviceId} seq=${seq} got=${got}` +
                  (got ? ` type=${(out[out.length-1]||{}).recordType}` : '')
              );
            }
          } catch (e) {
            linkErrors += 1;
            consecutiveLinkErr += 1;
            // Link mati di awal backfill → reconnect (jangan habiskan 50 seq)
            if (out.length === 0 && consecutiveLinkErr >= 3) {
              throw new Error(
                'Gagal baca operation log setelah wake (link BLE tidak respons)'
              );
            }
            // Link putus di tengah setelah ada data → kembalikan partial
            if (out.length > 0 && consecutiveLinkErr >= 5) {
              this.logger.warn(
                `[ttlock-ble] operationLog backfill stop (link errors), keep ${out.length}`
              );
              sweptFloor = seq;
              break;
            }
          }
        }
      }

      // 4) Lanjut mundur dari low-water (histori lebih lama yang belum tersentuh)
      const lowKey = `access_log.low_seq.${deviceId}`;
      let lowHint = 0;
      try {
        lowHint = Number(this.store.getSetting(lowKey) || 0) || 0;
      } catch (_) {
        lowHint = 0;
      }
      // Lanjutkan dari batas sapuan run ini; low-water lama hanya dipakai
      // kalau memang berada di bawahnya (belum ada sapuan baru dari atas).
      let continueFrom = sweptFloor > 0 ? sweptFloor - 1 : 0;
      if (lowHint > 0 && (continueFrom === 0 || lowHint - 1 < continueFrom)) {
        continueFrom = lowHint - 1;
      }
      if (backfillN > 0 && continueFrom > 0) {
        const floor = Math.max(0, continueFrom - backfillN + 1);
        sweptFloor = floor;
        let miss = 0;
        let hits = 0;
        for (let seq = continueFrom; seq >= floor; seq -= 1) {
          if (out.some((l) => Number(l.recordNumber) === seq)) continue;
          try {
            const { got } = await readSeq(seq);
            if (got) {
              hits += 1;
              miss = 0;
              this.logger.log(
                `[ttlock-ble] operationLog deep device=${deviceId} seq=${seq} got=${got}`
              );
            } else {
              miss += 1;
            }
          } catch (_) {
            linkErrors += 1;
            miss += 1;
          }
        }
      }
      // Low-water = batas sapuan, bukan nomor record terendah yang terlihat.
      // Record terendah bisa berasal dari sequence di luar jangkauan yang
      // di-wrap lock ke record 0, dan itu akan mengunci sapuan berikutnya.
      let newLow = sweptFloor > 0 ? sweptFloor : 0;
      if (lowHint > 0 && (newLow === 0 || lowHint < newLow)) newLow = lowHint;
      if (newLow > 0) {
        try {
          this.store.setSetting(lowKey, String(newLow));
        } catch (_) {
          /* ignore */
        }
      }

      // Link mati total → throw agar attempts=2 reconnect cold
      if (out.length === 0 && linkErrors > 0 && backfillHits === 0) {
        throw new Error(
          'Gagal baca operation log setelah wake (link BLE tidak respons)'
        );
      }

      let newMax = hintMax;
      for (const log of out) {
        const n = Number(log.recordNumber);
        if (Number.isFinite(n) && n > newMax) newMax = n;
      }
      if (cursorHint > 0) {
        const fromCursor = Math.max(0, cursorHint - 1);
        if (fromCursor > newMax) newMax = fromCursor;
      }
      if (newMax > 0) {
        try {
          const prev = Number(this.store.getSetting(seqKey) || 0) || 0;
          if (newMax !== prev) this.store.setSetting(seqKey, String(newMax));
        } catch (_) {
          /* ignore */
        }
      }

      try {
        lock.newEvents = false;
      } catch (_) {
        /* ignore */
      }

      out.sort((a, b) => {
        const ta = String(a.operateDate || '');
        const tb = String(b.operateDate || '');
        if (ta !== tb) return tb.localeCompare(ta);
        return (Number(b.recordNumber) || 0) - (Number(a.recordNumber) || 0);
      });

      const pinCount = out.filter((l) => Number(l.recordType) === 4).length;
      this.logger.log(
        `[ttlock-ble] operationLog done device=${deviceId} total=${out.length} pin=${pinCount}`
      );

      for (const entry of out) {
        const t = this._parseOperateDateMs(entry && entry.operateDate);
        if (t) {
          try {
            this.store.updateSmartlockStatus(deviceId, { lastSeenMs: t });
          } catch (_) {
            /* ignore */
          }
          break;
        }
      }

      return out;
    }, {
      skipFeatures: true,
      attempts: 3,
      forceColdConnect: true,
      holdConnection: false,
      label: 'getOperationLog',
      deadlineAt,
    });
  }

  /**
   * Diagnostik: baca sequence operation log tertentu apa adanya.
   *
   * getOperationLog() hanya menyapu ke bawah dari cursor, jadi tidak pernah
   * membuktikan apakah ada record di atas cursor tersebut.
   */
  async probeOperationLogSeq(deviceId, sequences) {
    const seqs = (Array.isArray(sequences) ? sequences : [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 0xffff);
    if (seqs.length === 0) throw new Error('Daftar sequence kosong');

    return this._runLockOp(deviceId, async (lock) => {
      if (typeof lock.getOperationLogCommand !== 'function') {
        throw new Error('Firmware/SDK lock tidak support getOperationLogCommand');
      }
      this._clearBleResponses(lock);
      await new Promise((r) => setTimeout(r, 300));

      const results = [];
      for (const seq of seqs) {
        try {
          const response = await this._withTimeout(
            lock.getOperationLogCommand(seq),
            12_000,
            `probeSeq-${seq}`
          );
          results.push({
            seq,
            next: response && Number(response.sequence),
            logs: ((response && response.data) || []).map((l) => ({
              record_number: l.recordNumber,
              record_type: l.recordType,
              operate_date: l.operateDate,
              password: l.password ?? null,
            })),
          });
        } catch (e) {
          results.push({ seq, error: e.message });
          this._clearBleResponses(lock);
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      return results;
    }, {
      skipFeatures: true,
      attempts: 3,
      forceColdConnect: true,
      holdConnection: false,
      label: 'probeOperationLogSeq',
    });
  }

  /** YYMMDDHHmmss waktu dinding WIB sekarang (untuk COMM_TIME_CALIBRATE). */
  _formatWibNowYyMmDdHhMmSs() {
    const shifted = new Date(Date.now() + LOCK_PIN_TZ_OFFSET_MIN * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return (
      String(shifted.getUTCFullYear()).slice(-2) +
      pad(shifted.getUTCMonth() + 1) +
      pad(shifted.getUTCDate()) +
      pad(shifted.getUTCHours()) +
      pad(shifted.getUTCMinutes()) +
      pad(shifted.getUTCSeconds())
    );
  }

  /**
   * Kirim COMM_TIME_CALIBRATE dengan payload custom.
   *
   * SDK bawaan pakai moment() = timezone server (UTC di host ini) — salah
   * untuk Luckey yang membaca operateDate sebagai jam dinding WIB. Envelope
   * dibangun manual supaya payload bisa divariasikan: firmware lama menerima
   * 6 byte YYMMDDHHmmss, firmware V3 baru menuntut 8 byte offset timezone
   * (int64 milidetik) di belakangnya.
   */
  async _sendCalibrateTime(lock, wib, { withTimezone = false } = {}) {
    const { CommandEnvelope } = require('ttlock-sdk-js');
    const { CommandType } = require('ttlock-sdk-js/dist/constant/CommandType');
    const { CommandResponse } = require('ttlock-sdk-js/dist/constant/CommandResponse');
    const timeUtil = require('ttlock-sdk-js/dist/util/timeUtil');

    const aesKey = lock.privateData && lock.privateData.aesKey;
    if (!aesKey) throw new Error('AES key lock tidak tersedia');

    const envelope = CommandEnvelope.createFromLockType(lock.device.lockType, aesKey);
    envelope.setCommandType(CommandType.COMM_TIME_CALIBRATE);
    const cmd = envelope.getCommand();
    cmd.time = wib;
    if (withTimezone) {
      const tz = Buffer.alloc(8);
      tz.writeBigInt64BE(BigInt(LOCK_PIN_TZ_OFFSET_MIN * 60 * 1000));
      cmd.build = () => Buffer.concat([timeUtil.dateTimeToBuffer(wib), tz]);
    }

    this._clearBleResponses(lock);
    const resp = await this._withTimeout(
      lock.device.sendCommand(envelope, true, true),
      OP_TIMEOUT_MS,
      'calibrateTime'
    );
    if (!resp) throw new Error('Tidak ada respons kalibrasi waktu');
    resp.setAesKey(aesKey);
    const code = resp.getCommand().getResponse();
    if (code !== CommandResponse.SUCCESS) {
      throw new Error(`lock menolak kalibrasi (response=${code})`);
    }
  }

  /**
   * Reset seluruh sistem keyboard password lock (COMM_RESET_KEYBOARD_PWD, 51).
   * Berbeda dengan clearPassCodes yang hanya mengosongkan PIN aktif, perintah
   * ini juga membuang tabel internal PIN-terhapus — satu-satunya cara memakai
   * ulang nomor PIN yang sudah ditolak diam-diam oleh firmware. Admin PIN
   * keypad ikut hilang, jadi harus ditulis ulang setelahnya.
   */
  async resetKeyboardPasswords(deviceId) {
    this._resolveLock(deviceId);
    this._assertReady();
    await this._getSdkClient();

    return this._withPriorityBleMutex(deviceId, () =>
      this._connectAndRun(deviceId, async (lock) => {
        if (!await this._adminLogin(lock, { attempts: 3 })) {
          throw new Error(
            'Admin login gagal sebelum reset PIN keypad. Sentuh keypad lalu coba lagi.'
          );
        }

        const { CommandEnvelope } = require('ttlock-sdk-js');
        const { CommandType } = require('ttlock-sdk-js/dist/constant/CommandType');
        const { CommandResponse } = require('ttlock-sdk-js/dist/constant/CommandResponse');

        const aesKey = lock.privateData && lock.privateData.aesKey;
        if (!aesKey) throw new Error('AES key lock tidak tersedia');

        const sendResetCount = async () => {
          const envelope = CommandEnvelope.createFromLockType(lock.device.lockType, aesKey);
          envelope.setCommandType(CommandType.COMM_RESET_KEYBOARD_PWD_COUNT);
          const cmd = envelope.getCommand();
          // Tipe 51 tidak punya builder di SDK (UnknownCommand.build melempar).
          cmd.build = () => Buffer.from([]);

          this._clearBleResponses(lock);
          const resp = await this._withTimeout(
            lock.device.sendCommand(envelope, true, true),
            OP_TIMEOUT_MS,
            'resetKeyboardPasswords'
          );
          if (!resp) throw new Error('Tidak ada respons reset PIN keypad');
          resp.setAesKey(aesKey);
          const code = resp.getCommand().getResponse();
          if (code !== CommandResponse.SUCCESS) {
            throw new Error(`lock menolak reset PIN keypad (response=${code})`);
          }
        };

        let method = 'reset_pwd_count';
        try {
          await sendResetCount();
        } catch (e) {
          // Sebagian firmware menolak tipe 51. Jalan terakhir: bangkitkan ulang
          // seluruh tabel rahasia passcode lewat COMM_INIT_PASSWORDS.
          this.logger.warn(
            `[ttlock-ble] resetKeyboardPasswords device=${deviceId}: ${e.message} ` +
            `— fallback initPasswords`
          );
          if (typeof lock.initPasswordsCommand !== 'function') throw e;
          this._clearBleResponses(lock);
          const pwdInfo = await this._withTimeout(
            lock.initPasswordsCommand(),
            OP_TIMEOUT_MS,
            'initPasswords'
          );
          if (pwdInfo) lock.privateData.pwdInfo = pwdInfo;
          method = 'init_passwords';
        }

        this.logger.log(
          `[ttlock-ble] resetKeyboardPasswords OK device=${deviceId} ` +
          `via ${method} (tabel PIN + daftar PIN-terhapus dikosongkan)`
        );
        await this._settleBleAfterClear(lock);

        // Admin PIN keypad ikut hilang setelah reset — tulis ulang kalau ada.
        let adminPasscode = lock.privateData && lock.privateData.adminPasscode;
        let adminRestored = false;
        if (adminPasscode && typeof lock.setAdminKeyboardPwdCommand === 'function') {
          try {
            await this._withTimeout(
              lock.setAdminKeyboardPwdCommand(String(adminPasscode)),
              OP_TIMEOUT_MS,
              'restore adminPasscode'
            );
            adminRestored = true;
            this.logger.log(
              `[ttlock-ble] admin PIN keypad ditulis ulang device=${deviceId}`
            );
          } catch (e) {
            this.logger.warn(
              `[ttlock-ble] gagal tulis ulang admin PIN keypad device=${deviceId}: ${e.message}`
            );
          }
        }

        return {
          device_id: String(deviceId),
          reset: true,
          method,
          admin_passcode_restored: adminRestored,
        };
      }, { attempts: 2, label: 'resetKeyboardPasswords' })
    );
  }

  /** Kalibrasi jam lock ke WIB. */
  async _calibrateLockTimeWib(lock) {
    const wib = this._formatWibNowYyMmDdHhMmSs();
    const variants = [{ withTimezone: false }, { withTimezone: true }];

    // Penting: COMM_TIME_CALIBRATE saat pairing (initLock) TIDAK butuh admin
    // login — dan itu yang sukses di kamar 3 (SN503). Kalau kita paksa
    // checkAdmin dulu dan gagal, antrean BLE sering rusak sehingga calibrasi
    // berikutnya "Tidak ada respons". Jadi coba tanpa admin dulu.
    let lastErr = null;
    for (const variant of variants) {
      try {
        this._clearBleResponses(lock);
        await new Promise((r) => setTimeout(r, 350));
        this._clearBleResponses(lock);
        await this._sendCalibrateTime(lock, wib, variant);
        this.logger.log(
          `[ttlock-ble] lock clock calibrated to WIB ${wib}` +
          (variant.withTimezone ? ' (payload +tz, no-admin)' : ' (no-admin)')
        );
        return wib;
      } catch (e) {
        lastErr = e;
        this.logger.warn(
          `[ttlock-ble] calibrateTime${variant.withTimezone ? ' +tz' : ''} (no-admin) gagal: ${e.message}`
        );
        this._clearBleResponses(lock);
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    // Fallback: firmware yang menuntut admin session sebelum calibrate.
    const adminOk = await this._adminLogin(lock, { optional: true, attempts: 2 });
    if (adminOk) {
      for (const variant of variants) {
        try {
          this._clearBleResponses(lock);
          await new Promise((r) => setTimeout(r, 250));
          this._clearBleResponses(lock);
          await this._sendCalibrateTime(lock, wib, variant);
          this.logger.log(
            `[ttlock-ble] lock clock calibrated to WIB ${wib}` +
            (variant.withTimezone ? ' (payload +tz)' : '')
          );
          return wib;
        } catch (e) {
          lastErr = e;
          this.logger.warn(
            `[ttlock-ble] calibrateTime${variant.withTimezone ? ' +tz' : ''} gagal: ${e.message}`
          );
          this._clearBleResponses(lock);
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    } else {
      this.logger.warn(
        '[ttlock-ble] admin login gagal setelah calibrate no-admin gagal — ' +
        'kredensial admin mungkin stale (re-pair lock kalau PIN/ops admin juga gagal)'
      );
    }

    if (!adminOk) {
      throw new Error(
        `Kalibrasi waktu gagal${lastErr ? ` (${lastErr.message})` : ''}. ` +
        'Admin login ke lock juga gagal. Sentuh keypad sekali, tunggu 2–3 detik, coba lagi. ' +
        'Kalau tetap gagal: Smartlock → Lepaskan & pair ulang lock kamar ini.'
      );
    }
    throw lastErr || new Error('Kalibrasi waktu gagal');
  }

  /**
   * Decode payload LOCK_CLOCK jadi "YYYYMMDDHHmmss".
   * Firmware ada yang balas 6 byte biner, ada yang balas ASCII digit.
   */
  _decodeLockClock(buf) {
    if (!buf || !buf.length) return null;
    const pad = (n) => String(n).padStart(2, '0');

    const asText = buf.toString('utf8').trim();
    if (/^\d{12}$/.test(asText)) return `20${asText}`;
    if (/^\d{14}$/.test(asText)) return asText;

    // Payload biner: YY MM DD HH mm [ss]. readDeviceInfoCommand() sudah
    // memotong 1 byte checksum di ujung, jadi umumnya tersisa 5 byte.
    if (buf.length >= 5) {
      const [yy, mo, da, hh, mi] = buf;
      const ss = buf.length >= 6 ? buf[5] : 0;
      const sane =
        yy <= 99 && mo >= 1 && mo <= 12 && da >= 1 && da <= 31 &&
        hh <= 23 && mi <= 59 && ss <= 60;
      if (sane) {
        return `20${pad(yy)}${pad(mo)}${pad(da)}${pad(hh)}${pad(mi)}${pad(ss)}`;
      }
    }
    return null;
  }

  /** Baca RTC lock via COMM_READ_DEVICE_INFO (LOCK_CLOCK). */
  async _readLockClock(lock) {
    if (typeof lock.readDeviceInfoCommand !== 'function') return null;
    let DeviceInfoEnum;
    try {
      DeviceInfoEnum = require('ttlock-sdk-js/dist/constant/DeviceInfoEnum').DeviceInfoEnum;
    } catch (_) {
      return null;
    }
    try {
      this._clearBleResponses(lock);
      const buf = await this._withTimeout(
        lock.readDeviceInfoCommand(DeviceInfoEnum.LOCK_CLOCK),
        OP_TIMEOUT_MS,
        'readLockClock'
      );
      const readAtMs = Date.now();
      const text = this._decodeLockClock(buf);
      this.logger.log(
        `[ttlock-ble] lockClock raw=${buf ? buf.toString('hex') : '-'} decoded=${text || '-'}`
      );
      return text ? { text, readAtMs } : null;
    } catch (e) {
      this.logger.warn(`[ttlock-ble] readLockClock gagal: ${e.message}`);
      this._clearBleResponses(lock);
      return null;
    }
  }

  /**
   * Selisih RTC lock vs server, dalam detik.
   *
   * Lock hanya melaporkan sampai satuan menit, jadi bacaan "22:56" berarti
   * interval [22:56:00, 22:57:00). Skew dihitung sebagai jarak ke tepi
   * interval terdekat — jam yang benar menghasilkan 0, bukan −59.
   */
  _lockClockSkewSec(reading) {
    if (!reading) return null;
    const startMs = this._parseOperateDateMs(reading.text);
    if (!Number.isFinite(startMs)) return null;
    const endMs = startMs + 60_000;
    if (reading.readAtMs >= startMs && reading.readAtMs < endMs) return 0;
    const deltaMs =
      reading.readAtMs < startMs ? startMs - reading.readAtMs : endMs - reading.readAtMs;
    return Math.round(deltaMs / 1000);
  }

  /**
   * Catat skew RTC yang terukur tepat sebelum kalibrasi.
   *
   * Kalibrasi tidak menulis ulang operation log yang sudah tersimpan di lock,
   * jadi record lama tetap memakai jam yang salah. Angka ini dipakai
   * access-log saat impor untuk menggeser record yang ditulis sebelum
   * kalibrasi ke waktu sebenarnya.
   *
   * Hanya untuk skew yang wajar sebagai offset berjalan (mis. lock terlanjur
   * di-set ke UTC). Selisih berhari-hari hampir pasti berarti RTC-nya sempat
   * berhenti atau ter-reset — record lamanya justru ditulis saat jam masih
   * benar, jadi menggesernya malah merusak data.
   */
  _persistClockFix(deviceId, beforeReading, skewSec) {
    const MAX_FIX_SEC = 2 * 86400;
    if (!beforeReading || !Number.isFinite(skewSec)) return;
    if (Math.abs(skewSec) < 120 || Math.abs(skewSec) > MAX_FIX_SEC) {
      this.store.setSetting(`access_log.clock_fix.${deviceId}`, null);
      return;
    }
    const lockMs = this._parseOperateDateMs(beforeReading.text);
    if (!Number.isFinite(lockMs)) return;
    try {
      this.store.setSetting(
        `access_log.clock_fix.${deviceId}`,
        JSON.stringify({
          at_sec: Math.floor(beforeReading.readAtMs / 1000),
          lock_sec: Math.floor(lockMs / 1000),
          skew_sec: skewSec,
        })
      );
      this.logger.log(
        `[ttlock-ble] clock fix tersimpan device=${deviceId} skew=${skewSec}s`
      );
    } catch (e) {
      this.logger.warn(`[ttlock-ble] gagal simpan clock fix: ${e.message}`);
    }
  }

  /**
   * Pastikan RTC lock akurat sebelum menulis PIN berjendela waktu.
   *
   * PIN period divalidasi lock terhadap jam internalnya sendiri. Kalau RTC
   * melenceng (baterai sempat lepas, atau lock belum pernah dikalibrasi),
   * PIN tetap tertulis dan lolos verifikasi tapi ditolak saat tamu pakai —
   * gejalanya "PIN sudah dikirim ke email tapi tidak bisa dipakai".
   *
   * Non-fatal: gagal baca / gagal kalibrasi tidak membatalkan penulisan PIN.
   */
  async _ensureLockClockForPin(lock, deviceId) {
    const MAX_SKEW_SEC = 300;
    try {
      const before = await this._readLockClock(lock);
      const skewSec = this._lockClockSkewSec(before);
      if (skewSec == null || Math.abs(skewSec) <= MAX_SKEW_SEC) return null;

      this.logger.warn(
        `[ttlock-ble] RTC lock ${deviceId} melenceng ${Math.round(skewSec / 60)}m ` +
        `(lock=${before.text}) — kalibrasi dulu supaya PIN period berlaku`
      );
      await this._calibrateLockTimeWib(lock);
      this._persistClockFix(deviceId, before, skewSec);
      try {
        this.store.setSetting(
          `access_log.clock_synced_at.${deviceId}`,
          String(Math.floor(Date.now() / 1000))
        );
      } catch (_) {}
      this._clearBleResponses(lock);
      await new Promise((r) => setTimeout(r, 300));
      return skewSec;
    } catch (e) {
      this.logger.warn(
        `[ttlock-ble] cek RTC sebelum tulis PIN (${deviceId}) gagal: ${e.message}`
      );
      this._clearBleResponses(lock);
      return null;
    }
  }

  /**
   * Bangunkan lock (protokol sama dengan remote open) lalu set RTC-nya ke WIB.
   * Mengembalikan jam lock sebelum/sesudah kalibrasi supaya bisa diverifikasi.
   */
  async syncLockClock(deviceId) {
    return this._runLockOp(deviceId, async (lock) => {
      this._clearBleResponses(lock);
      await new Promise((r) => setTimeout(r, 400));
      this._clearBleResponses(lock);

      const before = await this._readLockClock(lock);
      // Settle setelah baca RTC — paket telat bisa menipu checkAdmin/calibrate.
      this._clearBleResponses(lock);
      await new Promise((r) => setTimeout(r, 500));
      this._clearBleResponses(lock);

      const target = await this._calibrateLockTimeWib(lock);

      await new Promise((r) => setTimeout(r, 400));
      const after = await this._readLockClock(lock);

      const skewBeforeSec = this._lockClockSkewSec(before);
      this._persistClockFix(deviceId, before, skewBeforeSec);
      try {
        this.store.setSetting(
          `access_log.clock_synced_at.${deviceId}`,
          String(Math.floor(Date.now() / 1000))
        );
      } catch (_) {
        /* non-fatal */
      }

      return {
        deviceId,
        target,
        before: before ? before.text : null,
        after: after ? after.text : null,
        skewBeforeSec,
        skewAfterSec: this._lockClockSkewSec(after),
      };
    }, {
      skipFeatures: true,
      attempts: 3,
      forceColdConnect: true,
      holdConnection: false,
      label: 'syncLockClock',
      deadlineAt: Date.now() + 120_000,
    });
  }

  /** operateDate lock "YYYYMMDDHHmmss" (waktu dinding WIB) → epoch ms. */
  _parseOperateDateMs(s) {
    const raw = String(s || '').trim();
    if (!/^\d{14}$/.test(raw) && !/^\d{12}$/.test(raw)) return null;
    const unix = this._lockWallPartsToUnix({
      year: Number(raw.slice(0, 4)),
      month: Number(raw.slice(4, 6)),
      day: Number(raw.slice(6, 8)),
      hour: Number(raw.slice(8, 10)),
      minute: Number(raw.slice(10, 12)),
    });
    if (!Number.isFinite(unix)) return null;
    const sec = raw.length >= 14 ? Number(raw.slice(12, 14)) : 0;
    return (unix + (Number.isFinite(sec) ? sec : 0)) * 1000;
  }

  /**
   * Trigger buka pintu dari server — connect BLE lalu kirim unlock command.
   * Setelah unlock, drain beberapa batch operation log selagi link hangat.
   */
  async remoteUnlock(deviceId) {
    return this._runLockOp(deviceId, async (lock) => {
      const ok = await this._withTimeout(lock.unlock(), OP_TIMEOUT_MS, 'unlock');
      if (!ok) {
        throw new Error(
          'Remote unlock gagal — lock tidak merespons. ' +
          'Sentuh keypad lock untuk wake, pastikan ESP32 gateway online, lalu coba lagi.'
        );
      }
      this._recordLockActivity(deviceId);

      // Selagi link hangat setelah unlock: tarik unread + backfill PIN.
      let operationLogs = [];
      if (typeof lock.getOperationLogCommand === 'function') {
        try {
          this._clearBleResponses(lock);
          await new Promise((r) => setTimeout(r, 600));
          this._clearBleResponses(lock);
          operationLogs = await this._drainOperationLogsWarm(lock, deviceId, {
            maxPages: 4,
            backfill: 40,
            readTimeoutMs: 10_000,
          });
        } catch (e) {
          this.logger.warn(
            `[ttlock-ble] drain operation log after unlock: ${e.message}`
          );
        }
      }

      return {
        device_id: deviceId,
        unlocked: true,
        auto_lock_sec: lock.autoLockTime > 0 ? lock.autoLockTime : null,
        operation_logs: operationLogs,
      };
    }, { skipFeatures: true });
  }

  /**
   * Tarik operation log pada koneksi yang sudah hangat (mis. setelah unlock).
   * Tidak connect ulang — hanya COMM_GET_OPERATE_LOG.
   */
  async _drainOperationLogsWarm(lock, deviceId, {
    maxPages = 4,
    backfill = 30,
    readTimeoutMs = 10_000,
  } = {}) {
    const pages = Math.min(Math.max(Number(maxPages) || 4, 1), 10);
    const backfillN = Math.min(Math.max(Number(backfill) || 0, 0), 50);
    const readMs = Math.min(Math.max(Number(readTimeoutMs) || 10_000, 4_000), 30_000);
    const out = [];
    const seen = new Set();
    let cursorHint = 0;

    const pushLog = (log) => {
      if (!log) return false;
      const key = `${log.recordNumber}:${log.recordType}:${log.operateDate}:${log.password || ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      out.push(log);
      return true;
    };

    const readSeq = async (sequence) => {
      const response = await this._withTimeout(
        lock.getOperationLogCommand(sequence),
        readMs,
        `warmLog-${sequence}`
      );
      const batch = (response && response.data) || [];
      let got = 0;
      for (const log of batch) {
        if (pushLog(log)) got += 1;
      }
      return { got, next: response && Number(response.sequence) };
    };

    this._clearBleResponses(lock);
    await new Promise((r) => setTimeout(r, 200));

    let sequence = 0xffff;
    for (let page = 0; page < pages; page += 1) {
      try {
        const { got, next } = await readSeq(sequence);
        this.logger.log(
          `[ttlock-ble] warmLog device=${deviceId} seq=${sequence} → next=${next} got=${got}`
        );
        if (Number.isFinite(next) && next > 0 && next < 0xffff) {
          cursorHint = Math.max(cursorHint, next);
        }
        if (!Number.isFinite(next) || next <= 0 || next === sequence) break;
        sequence = next;
        if (got === 0 && page > 0) break;
      } catch (e) {
        this.logger.warn(`[ttlock-ble] warmLog unread: ${e.message}`);
        break;
      }
    }

    let maxNum = 0;
    for (const log of out) {
      const n = Number(log.recordNumber);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
    if (cursorHint > 0) maxNum = Math.max(maxNum, cursorHint - 1);
    if (!maxNum) {
      try {
        maxNum = Number(this.store.getSetting(`access_log.max_seq.${deviceId}`) || 0) || 0;
      } catch (_) {
        maxNum = 0;
      }
    }
    if (!maxNum) maxNum = 360;

    if (backfillN > 0 && maxNum > 0) {
      const startNum = Math.max(0, maxNum - backfillN + 1);
      let miss = 0;
      let hits = 0;
      for (let seq = maxNum; seq >= startNum; seq -= 1) {
        if (out.some((l) => Number(l.recordNumber) === seq)) continue;
        try {
          const { got } = await readSeq(seq);
          if (got) {
            hits += 1;
            miss = 0;
            this.logger.log(
              `[ttlock-ble] warmLog backfill device=${deviceId} seq=${seq} got=${got}`
            );
          } else {
            miss += 1;
          }
        } catch (_) {
          miss += 1;
        }
      }
    }

    let newMax = maxNum;
    for (const log of out) {
      const n = Number(log.recordNumber);
      if (Number.isFinite(n) && n > newMax) newMax = n;
    }
    if (newMax > 0) {
      try {
        this.store.setSetting(`access_log.max_seq.${deviceId}`, String(newMax));
      } catch (_) {
        /* ignore */
      }
    }

    const pinCount = out.filter((l) => Number(l.recordType) === 4).length;
    this.logger.log(
      `[ttlock-ble] warmLog done device=${deviceId} total=${out.length} pin=${pinCount}`
    );
    return out;
  }

  /**
   * Event lock/unlock terakhir yang tercatat di DB Luckey (server-side ops
   * atau integrasi event ESP32 nanti). Bukan health ping gateway.
   */
  async getLastLockEventMs(deviceId) {
    return this._cachedLockEventMs(deviceId);
  }

  async diagnose(deviceId) {
    let lock;
    try { lock = this._resolveLock(deviceId); }
    catch (e) {
      return {
        platform: TTLOCK_BLE_PLATFORM,
        ok: false,
        reachable: false,
        recommendation: e.message,
      };
    }

    const gwStatus = this.transport.getStatus();
    const allGw = gwStatus.gateways || [];
    const onlineGw = allGw.filter((g) => g.status === 'online');
    const preferredGw = lock.gateway_id
      ? allGw.find((g) => g.gateway_id === lock.gateway_id)
      : null;
    const gatewayLastHealth = preferredGw && isValidLockEventMs(preferredGw.last_health_at)
      ? preferredGw.last_health_at
      : null;

    let recommendation;
    let ok = false;
    let reachable = false;

    if (!this.transport.isConfigured()) {
      recommendation =
        'MQTT broker belum dikonfigurasi. Buka Settings → MQTT Broker dan isi credentials HiveMQ.';
    } else if (!this.transport.connected) {
      recommendation =
        `Server tidak terhubung ke MQTT broker: ${this.transport.connectError || 'unknown'}. ` +
        'Cek URL, credentials, dan koneksi internet server.';
    } else if (onlineGw.length === 0) {
      recommendation =
        'Tidak ada ESP32 gateway yang online di MQTT broker. ' +
        'Pastikan ESP32 powered on, terkoneksi WiFi, dan terhubung ke broker yang sama dengan server.';
    } else if (lock.gateway_id && !preferredGw) {
      recommendation =
        `Lock di-pair dengan gateway "${lock.gateway_id}" tapi gateway tersebut tidak terdaftar di broker. ` +
        `Mungkin gateway diganti / di-rename. Re-pair lock atau ubah gateway_id di DB.`;
      reachable = onlineGw.length > 0;
    } else if (preferredGw && preferredGw.status !== 'online') {
      recommendation =
        `Gateway "${lock.gateway_id}" yang ke-bind ke lock ini sedang offline. ` +
        `Cek power & WiFi ESP32. ${onlineGw.length} gateway lain online ${onlineGw.length > 0 ? '(bisa dipakai sebagai fallback)' : ''}.`;
      reachable = onlineGw.length > 0;
    } else {
      ok = true;
      reachable = true;
      recommendation =
        `Lock siap. Gateway "${(preferredGw || onlineGw[0]).gateway_id}" online, ` +
        `MQTT broker terhubung, lockData tersimpan. PIN ops siap dijalankan.`;
    }

    return {
      platform: TTLOCK_BLE_PLATFORM,
      ok,
      reachable,
      gateways: allGw,
      preferred_gateway_id: lock.gateway_id,
      lock_mac: lock.lock_mac,
      lock_alias: lock.lock_alias,
      paired_at: lock.paired_at,
      last_seen_ms: this._cachedLockEventMs(deviceId),
      gateway_last_health_ms: gatewayLastHealth,
      recommendation,
    };
  }

  // -------- pairing (UI wizard via Settings → Simplo Bridge) --------

  async _withPairingMutex(fn) {
    if (this._pairingBusy) {
      const e = new Error(
        'Pairing smartlock sedang berjalan. Tunggu proses selesai lalu coba lagi.'
      );
      e.status = 409;
      throw e;
    }
    this._pairingBusy = true;
    try {
      return await fn();
    } finally {
      this._pairingBusy = false;
    }
  }

  /**
   * Gateway wajib online sebelum sebuah operasi BLE dimulai.
   *
   * Tanpa gate ini, op ke ESP32 mati tetap dijalankan penuh: tiap attempt
   * membakar window connect 30s (+ wake scan 25s) tanpa ada yang subscribe
   * ke topic cmd, dan selama itu mutex BLE global tertahan sehingga remote
   * open ke lock lain — termasuk yang gateway-nya sehat — ikut antre.
   */
  _assertGatewayOnline(gatewayId) {
    const status = this.transport.getStatus();
    if (!status.connected) {
      const e = new Error(
        'MQTT broker tidak terhubung — perintah BLE tidak bisa dikirim ke gateway.'
      );
      e.status = 503;
      throw e;
    }
    const gw = (status.gateways || []).find((g) => g.gateway_id === gatewayId);
    if (!gw || gw.status !== 'online') {
      const e = new Error(
        `Gateway "${gatewayId}" ${gw ? `sedang ${gw.status}` : 'tidak terdaftar di broker'}. ` +
        'Cek ESP32 powered on & WiFi/MQTT, atau pindahkan lock ke gateway lain.'
      );
      e.status = 503;
      throw e;
    }
    return gw;
  }

  /**
   * Versi menunggu dari _assertGatewayOnline.
   *
   * Gateway sering "offline" hanya sekejap: saat ESP32 sibuk GAP connect
   * (window wake deep-sleep 30s) loop MQTT-nya tidak jalan, PubSubClient
   * memutus sendiri, dan broker mem-publish LWT. Device-nya sendiri sehat
   * dan reconnect beberapa detik kemudian. Gagal tepat di detik itu bikin
   * PIN check-in tidak terkirim, jadi beri kesempatan rejoin dulu.
   */
  async _awaitGatewayOnline(gatewayId, waitMs = GATEWAY_REJOIN_WAIT_MS) {
    try {
      return this._assertGatewayOnline(gatewayId);
    } catch (firstErr) {
      if (waitMs <= 0) throw firstErr;
      this.logger.warn(
        `[ttlock-ble] gateway "${gatewayId}" belum online — tunggu rejoin ${waitMs / 1000}s`
      );
      const deadline = Date.now() + waitMs;
      let lastErr = firstErr;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, GATEWAY_REJOIN_POLL_MS));
        try {
          const gw = this._assertGatewayOnline(gatewayId);
          this.logger.log(`[ttlock-ble] gateway "${gatewayId}" online kembali — lanjut op`);
          return gw;
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr;
    }
  }

  async _withGatewayPicker(gatewayId, fn) {
    const prev = this.bridge._pickGatewayId;
    this.bridge._pickGatewayId = () => gatewayId;
    try {
      return await fn();
    } finally {
      this.bridge._pickGatewayId = prev;
    }
  }

  /** Bersihkan state NimBLE di ESP32 sebelum pairing (butuh firmware terbaru). */
  async _bleResetGateway(gatewayId) {
    if (!this.transport?.topicFor) return;
    try {
      const topic = this.transport.topicFor('gw', gatewayId, 'ble', 'cmd');
      await this.transport.publish(
        topic,
        { action: 'bleReset', session_id: crypto.randomUUID(), ts: Date.now() },
        { qos: 1 }
      );
      await new Promise((r) => setTimeout(r, 400));
    } catch (e) {
      this.logger.warn(`[ttlock-ble] bleReset ${gatewayId}: ${e.message}`);
    }
  }

  /**
   * Reboot ESP32 gateway dari jarak jauh (butuh firmware dengan handler
   * action:'reboot'). Dipakai saat BLE stack gateway nyangkut: scan jalan
   * tapi GAP connect selalu gagal. Gateway akan reconnect MQTT ~10-15s.
   */
  async rebootGateway(gatewayId) {
    if (!gatewayId) throw new Error('gatewayId wajib diisi');
    if (!this.transport?.topicFor) throw new Error('MQTT transport belum siap');
    const topic = this.transport.topicFor('gw', gatewayId, 'ble', 'cmd');
    await this.transport.publish(
      topic,
      { action: 'reboot', session_id: crypto.randomUUID(), ts: Date.now() },
      { qos: 1 }
    );
    this.logger.log(`[ttlock-ble] reboot command terkirim ke gateway ${gatewayId}`);
    return { gateway_id: gatewayId, reboot: true };
  }

  async _createPairingSdkClient() {
    const endpoint = this.bridge.getEndpoint();
    if (!endpoint) {
      throw new Error('BLE bridge endpoint belum siap');
    }
    if (!this._sdk) {
      this._sdk = require('./sdk-loader');
    }
    const client = new this._sdk.TTLockClient({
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
    const ok = await client.prepareBTService();
    if (!ok) {
      throw new Error('BLE service tidak ready via bridge');
    }
    return client;
  }

  /**
   * Scan sampai target lock terlihat, lalu connect segera (jangan tunggu
   * scan penuh — lock TTLock sleep cepat setelah advertising burst).
   */
  async _scanTargetLockForPairing(client, targetMac, maxMs = PAIR_LOCK_SCAN_MAX_MS) {
    let picked = null;
    let foundAt = 0;
    const onFound = (lock) => {
      if (this._normalizeMac(lock.getAddress()) === targetMac) {
        picked = lock;
        foundAt = Date.now();
      }
    };
    client.on('foundLock', onFound);
    try {
      await client.startScanLock();
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        if (picked && Date.now() - foundAt >= PAIR_LOCK_FOUND_SETTLE_MS) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // Biarkan scan aktif — connect() yang stop scan (hindari gap lock sleep).
      if (!picked) {
        await client.stopScanLock().catch(() => {});
      }
    } finally {
      client.removeListener('foundLock', onFound);
    }
    if (!picked) {
      for (const lock of client.lockDevices.values()) {
        if (this._normalizeMac(lock.getAddress()) === targetMac) {
          picked = lock;
          break;
        }
      }
    }
    return picked;
  }

  async _resetPairingConnectState(lock) {
    await new Promise((r) => setTimeout(r, PAIR_RESET_STATE_MS));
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
    try {
      if (typeof lock.isConnected === 'function' && lock.isConnected()) {
        await lock.disconnect();
      }
    } catch (_) {}
  }

  /**
   * BLE scan untuk lock yang siap di-pair (factory reset / isInitialized=false).
   */
  async scanForPairing({ gatewayId, durationSec = PAIR_SCAN_DEFAULT_SEC } = {}) {
    if (!gatewayId) {
      const e = new Error('gateway_id wajib diisi');
      e.status = 400;
      throw e;
    }
    const secs = Math.min(
      PAIR_SCAN_MAX_SEC,
      Math.max(5, Number(durationSec) || PAIR_SCAN_DEFAULT_SEC)
    );

    return this._withPairingMutex(async () => {
      this._assertReady();
      this._assertGatewayOnline(gatewayId);

      return this._withGatewayPicker(gatewayId, async () => {
        const client = await this._createPairingSdkClient();
        const discovered = new Map();

        const onFound = (lock) => {
          const mac = this._normalizeMac(lock.getAddress());
          const prev = discovered.get(mac);
          discovered.set(mac, {
            lock_mac: mac,
            mac_display: mac.match(/.{2}/g).join(':').toUpperCase(),
            name: lock.getName ? lock.getName() : null,
            rssi: lock.getRssi(),
            battery: lock.getBattery(),
            is_initialized: lock.isInitialized(),
            ready_to_pair: !lock.isInitialized(),
            seen_count: (prev?.seen_count || 0) + 1,
            _lock: lock,
          });
        };

        client.on('foundLock', onFound);
        try {
          await client.startScanLock();
          await new Promise((r) => setTimeout(r, secs * 1000));
          await client.stopScanLock().catch(() => {});
        } finally {
          client.removeListener('foundLock', onFound);
        }

        const devices = [...discovered.values()]
          .map(({ _lock, ...rest }) => rest)
          .sort((a, b) => {
            if (a.ready_to_pair !== b.ready_to_pair) {
              return a.ready_to_pair ? -1 : 1;
            }
            return (b.rssi || -200) - (a.rssi || -200);
          });

        return {
          gateway_id: gatewayId,
          duration_sec: secs,
          devices,
        };
      });
    });
  }

  /**
   * Pair lock baru: initLock via BLE → simpan lockData ke DB + register smartlock.
   */
  async pairNewLock({ gatewayId, lockMac, lockAlias = null, operatorId = null } = {}) {
    const targetMac = this._normalizeMac(lockMac);
    if (targetMac.length !== 12) {
      const e = new Error(`lock_mac tidak valid: ${lockMac}`);
      e.status = 400;
      throw e;
    }
    if (!gatewayId) {
      const e = new Error('gateway_id wajib diisi');
      e.status = 400;
      throw e;
    }

    const existing = this.store.getSmartlock(targetMac);
    if (existing && existing.platform !== 'ttlock-ble-mqtt') {
      const e = new Error(
        `device_id "${targetMac}" sudah terdaftar sebagai platform "${existing.platform}".`
      );
      e.status = 409;
      throw e;
    }

    return this._withPairingMutex(async () => {
      this._assertReady();
      this._assertGatewayOnline(gatewayId);

      const scan = await this._withGatewayPicker(gatewayId, async () => {
        const client = await this._createPairingSdkClient();
        let picked = await this._scanTargetLockForPairing(client, targetMac);

        if (!picked) {
          throw new Error(
            `Lock ${targetMac} tidak terdeteksi. Pastikan lock factory-reset, ` +
            'dalam jangkauan bridge, dan tap keypad untuk wake BLE.'
          );
        }
        if (picked.isInitialized()) {
          throw new Error(
            'Lock sudah pernah di-pair (isInitialized=true). Reset dulu via ' +
            'Smartlock → Lepaskan, atau factory reset fisik.'
          );
        }

        let connected = false;
        for (let attempt = 1; attempt <= PAIR_CONNECT_ATTEMPTS && !connected; attempt++) {
          if (attempt > 1) {
            await this._bleResetGateway(gatewayId);
            this.logger.log(
              `[ttlock-ble] pair retry ${attempt}/${PAIR_CONNECT_ATTEMPTS} — tap keypad lock`
            );
            const refreshed = await this._scanTargetLockForPairing(
              client,
              targetMac,
              PAIR_LOCK_WAKE_SCAN_MS
            );
            if (refreshed) picked = refreshed;
          }
          if (typeof this._sdk.setPairingFastConnect === 'function') {
            // Semua attempt pairing: ESP32 connect dulu, wake-scan hanya jika gagal.
            this._sdk.setPairingFastConnect(true);
          }
          try {
            connected = await Promise.race([
              picked.connect(),
              new Promise((r) => setTimeout(() => r(false), PAIR_CONNECT_TIMEOUT_MS)),
            ]);
          } catch (e) {
            this.logger.warn(`[ttlock-ble] pair connect attempt ${attempt}: ${e.message}`);
            connected = false;
          }
          if (!connected) {
            try { await client.stopScanLock(); } catch (_) {}
            await this._resetPairingConnectState(picked);
          }
          if (!connected && attempt < PAIR_CONNECT_ATTEMPTS) {
            await new Promise((r) => setTimeout(r, PAIR_RETRY_GAP_MS));
          }
        }
        if (!connected) {
          throw new Error(
            `BLE connect gagal via gateway "${gatewayId}". ` +
            'Tap keypad lock lalu coba lagi. Kalau gateway lain (mis. kost-cemara-lt1) ' +
            'bisa pair tapi gateway ini tidak, flash firmware Simplo Bridge terbaru ' +
            'ke ESP32 tersebut lalu power-cycle.'
          );
        }

        let inited;
        try {
          inited = await Promise.race([
            picked.initLock(),
            new Promise((_, reject) => {
              setTimeout(() => reject(new Error('initLock timeout')), PAIR_INIT_TIMEOUT_MS);
            }),
          ]);
        } catch (e) {
          try { await picked.disconnect(); } catch (_) {}
          throw new Error(`initLock gagal: ${e.message}`);
        }
        if (!inited) {
          throw new Error('initLock ditolak lock — tap keypad lalu coba lagi');
        }

        const allLockData = client.getLockData();
        const myLockData = allLockData.find(
          (d) => this._normalizeMac(d.address) === targetMac
        );
        if (!myLockData?.privateData?.aesKey) {
          throw new Error('lockData tidak lengkap setelah pairing — coba lagi');
        }
        // SDK getLockData() tidak menyertakan featureList — wajib untuk S503/S8503
        // supaya hasPassCode() & skip searchDeviceFeature bekerja setelah re-hydrate.
        if (
          picked.featureList &&
          typeof picked.featureList.values === 'function' &&
          picked.featureList.size > 0
        ) {
          myLockData.featureList = Array.from(picked.featureList);
        } else if (typeof this._sdk?.defaultV3FeatureSet === 'function') {
          myLockData.featureList = Array.from(this._sdk.defaultV3FeatureSet());
        }

        try { await picked.disconnect(); } catch (_) {}
        return myLockData;
      });

      const macDisplay = targetMac.match(/.{2}/g).join(':').toUpperCase();
      const alias = (lockAlias && String(lockAlias).trim())
        || `Simplo Bridge ${macDisplay.slice(-8)}`;

      // Selalu register/refresh supaya operator_id workspace terisi
      // (idempotent; operator_id hanya diisi jika masih null).
      this.store.registerSmartlock({
        deviceId: targetMac,
        platform: TTLOCK_BLE_PLATFORM,
        name: alias,
        notes: existing?.notes
          || `Paired via Settings UI at ${new Date().toISOString()}`,
        operatorId: operatorId != null ? Number(operatorId) : null,
      });

      const bleRow = this.store.upsertTtlockBleLock({
        deviceId: targetMac,
        lockMac: targetMac,
        lockAlias: alias,
        lockDataJson: JSON.stringify(scan),
        gatewayId,
      });

      // Re-hydrate main SDK supaya lock langsung bisa dipakai tanpa restart.
      this._sdkReady = false;
      this._sdkClient = null;
      this._sdkPreparePromise = null;
      this._foundLockCache.delete(targetMac);

      const smartlock = this.store.getSmartlock(targetMac);
      const { lock_data_json: _omit, ...safeBle } = bleRow;
      return {
        device_id: targetMac,
        lock_mac: targetMac,
        mac_display: macDisplay,
        lock_alias: alias,
        gateway_id: gatewayId,
        battery: scan.battery ?? null,
        smartlock,
        lock: safeBle,
      };
    });
  }

  /**
   * Test koneksi end-to-end:
   *   1. MQTT broker reachable
   *   2. Setidaknya 1 ESP32 gateway online
   * Returns ringkasan untuk UI Settings.
   */
  async testConnection() {
    const mqttResult = await this.transport.testConnection();
    const status = this.transport.getStatus();
    const onlineGw = (status.gateways || []).filter((g) => g.status === 'online');
    if (onlineGw.length === 0) {
      return {
        ok: true,
        broker_ok: true,
        gateway_ok: false,
        ...mqttResult,
        warning:
          'Broker MQTT terhubung, tapi belum ada ESP32 gateway online. ' +
          'Flash ESP32-S3 dengan firmware MQTT dan tunggu sampai status "online" muncul di sini.',
      };
    }
    return {
      ok: true,
      broker_ok: true,
      gateway_ok: true,
      ...mqttResult,
      gateways_online: onlineGw.map((g) => g.gateway_id),
    };
  }
}

module.exports = { TTLockBleMqttClient, TTLOCK_BLE_PLATFORM, PIN_POLICY };
