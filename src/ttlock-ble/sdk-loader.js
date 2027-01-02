'use strict';

/**
 * sdk-loader.js — safe loader untuk ttlock-sdk-js di server tanpa BLE.
 *
 * Problem: ttlock-sdk-js → NobleScanner → @abandonware/noble. Native noble
 * try open HCI socket di require-time. Di server cloud (Linux container,
 * macOS tanpa root, dst) ini biasanya FAIL → process crash.
 *
 * Solution: pre-populate `require.cache` dengan fake noble module sebelum
 * SDK di-load. Fake hanya implement interface yang dipakai NobleScanner
 * constructor (EventEmitter + `state` field). Karena kita pakai
 * `scannerType: 'noble-websocket'`, native noble TIDAK pernah dipakai —
 * dia cuma "ada" di parent class constructor agar tidak crash.
 *
 * Usage:
 *   const { TTLockClient, KeyboardPwdType } = require('./sdk-loader');
 *
 * Kalau di masa depan SDK upgrade dan break, fallback alternatif:
 *   - Patch SDK source ke "noble-websocket only" build
 *   - Spawn subprocess untuk SDK ops (overhead besar)
 *   - Reimplement TTLock protocol langsung di ESP32 (huge work)
 */

const nobleNativePath = require.resolve('@abandonware/noble');

if (!require.cache[nobleNativePath]) {
  const EventEmitter = require('node:events');
  const fakeNoble = new EventEmitter();
  fakeNoble.state = 'unknown';                       // never fires poweredOn
  fakeNoble.startScanning = () => {};
  fakeNoble.stopScanning = () => {};
  fakeNoble.startScanningAsync = async () => {};
  fakeNoble.stopScanningAsync = async () => {};
  fakeNoble._bindings = { _hci: null };              // minimal shape

  require.cache[nobleNativePath] = {
    id: nobleNativePath,
    filename: nobleNativePath,
    loaded: true,
    exports: fakeNoble,
    children: [],
    paths: [],
  };
}

const sdk = require('ttlock-sdk-js');

/** Pairing: jangan stopScan + freshPairing (2s wake scan di ESP32). */
let _pairingFastConnect = false;
function setPairingFastConnect(v) {
  _pairingFastConnect = !!v;
}
/** Unlock/sleep: jangan stopScan sebelum connect, TAPI tanpa freshPairing (5s wake scan). */
let _keepScanForConnect = false;
function setKeepScanForConnect(v) {
  _keepScanForConnect = !!v;
}
const { KeyboardPwdType } = require('ttlock-sdk-js/dist/constant/KeyboardPwdType');

// ============================================================
// MONKEY-PATCH: force `connectable=true` di discover event SEBELUM
// SDK destructure / emit ke @abandonware/noble.
// ============================================================
//
// File: node_modules/ttlock-sdk-js/dist/scanner/noble/NobleWebsocketBinding.js
//
// Data flow connectable:
//   ESP32 firmware emit `connectable: dev->isConnectable()` (NimBLE)
//   → MQTT → bridge → WebSocket → NobleWebsocketBinding.onMessage(event)
//   → destructure `connectable` dari event
//   → binding.emit('discover', uuid, addr, addrType, connectable, adv, rssi)
//   → @abandonware/noble Noble.onDiscover(...) → new Peripheral(..., connectable, ...)
//   → NobleScanner.onNobleDiscover(peripheral) → new NobleDevice(peripheral)
//   → NobleDevice.connectable = peripheral.connectable
//   → TTBluetoothDevice.connect() cek `this.device.connectable`
//   → falsy → "Missing device or not connectable" → connect SELALU GAGAL
//
// Problem: NimBLE `isConnectable()` di ESP32 sering false untuk TTLock
// karena lock advertise ADV_NONCONN_IND di deep sleep (ADV_IND hanya
// 1-2 packet/menit). Server-side scan window 25s sering miss yang ADV_IND
// → connectable false → SDK reject sebelum bahkan coba GAP connect.
//
// TTLock realita: walau ADV non-connectable, lock TETAP akan accept
// GAP connect request (cuma butuh sedikit retry karena windowing).
// Jadi paling aman: FORCE connectable=true selalu, biarkan GAP layer di
// ESP32 yang decide bisa connect atau tidak. Worst case: ~5s connect
// timeout per attempt (vs instant fail sekarang).
//
// Implementasi: override `onMessage`, mutate `event.connectable=true`
// SEBELUM panggil original. Karena event di-destructure di line 63,
// hasil mutasi propagate ke emit('discover', ..., connectable, ...).
try {
  const wsBindingModule = require('ttlock-sdk-js/dist/scanner/noble/NobleWebsocketBinding');
  const WsBinding = wsBindingModule.NobleWebsocketBinding;
  if (WsBinding && WsBinding.prototype && WsBinding.prototype.onMessage) {
    const original = WsBinding.prototype.onMessage;
    WsBinding.prototype.onMessage = function patchedOnMessage(event) {
      if (event && event.type === 'discover') {
        // Capture original value untuk diagnostics (visible via WEBSOCKET_DEBUG=1).
        const originalConnectable = event.connectable;
        // FORCE true — biarkan GAP layer di ESP32 yang authoritative decide.
        event.connectable = true;
        if (process.env.WEBSOCKET_DEBUG === '1' && originalConnectable !== true) {
          console.log(`[sdk-loader] discover ${event.peripheralUuid} ` +
                      `connectable overridden: ${originalConnectable} → true`);
        }
      }
      let discoverUuid = null;
      let discoverAddrType = null;
      if (event && event.type === 'discover') {
        discoverUuid = event.peripheralUuid;
        discoverAddrType = event.addressType;
      }
      // Fix: ESP32 emit `data: ""` (empty hex) untuk char yang readValue()
      // return std::string kosong. NobleWebsocketBinding line 64:
      //   `const data = event.data ? Buffer.from(event.data, 'hex') : null;`
      // Empty string falsy → data = null. Nantinya NobleCharacteristic.onRead
      // listener bisa set `lastValue = null` (kalau onRead fire AFTER our
      // patched read() sudah cleanup isReading flag — race late-response).
      // Lalu SDK `putCharacteristicValue` cek `typeof != "undefined"` —
      // null lolos check (typeof null === 'object'), `null.toString()` crash.
      // Coerce empty/missing data jadi "00" (1-byte zero) supaya:
      //   - binding ternary lihat truthy → Buffer.from('00','hex') = <Buffer 00>
      //   - lastValue jadi Buffer (bukan null), .toString() aman
      //   - 1-byte placeholder cukup distinguishable dari "real empty read"
      //     (lock yang genuinely respond empty buffer 0 bytes is essentially
      //     never used; semua TTLock chars respond minimal 1 byte kalau ada).
      if (event && (event.type === 'read' || event.type === 'handleRead' ||
                    event.type === 'valueRead')) {
        if (event.data === '' || event.data === null || event.data === undefined) {
          event.data = '00';
        }
        if (process.env.TTLOCK_DEBUG_COMM === '1' && event.isNotification) {
          console.log(`[sdk-loader] NOTIFY ${event.peripheralUuid}/${event.serviceUuid}/${event.characteristicUuid} data=${event.data}`);
        }
      }
      const ret = original.call(this, event);
      // NobleWebsocketBinding discover handler tidak simpan addressType di
      // peripheral object — connect command ke ESP32 hanya kirim UUID.
      // ESP32 fallback ke cache scan, tapi kalau scan sudah stop bisa stale.
      if (discoverUuid && discoverAddrType) {
        const p = this.peripherals.get(discoverUuid);
        if (p) {
          p.addressType = discoverAddrType;
          p.syntheticInject = false; // live scan — ESP32 sudah cache addressType
        }
      }
      return ret;
    };
    const origConnect = WsBinding.prototype.connect;
    WsBinding.prototype.connect = function patchedWsConnect(deviceUuid) {
      const peripheral = this.peripherals.get(deviceUuid);
      if (typeof peripheral !== 'undefined' && !peripheral.connected && !peripheral.connecting) {
        peripheral.connecting = true;
        const cmd = {
          action: 'connect',
          peripheralUuid: peripheral.uuid,
        };
        // Jangan kirim addressType — ESP32 coba public + random dari MAC.
        if (_pairingFastConnect) {
          cmd.freshPairing = true;
          _pairingFastConnect = false;
        }
        this.sendCommand(cmd);
        return;
      }
      if (typeof origConnect === 'function') {
        return origConnect.call(this, deviceUuid);
      }
    };
  }
} catch (e) {
  // Non-fatal: kalau patch gagal (SDK upgrade ubah struktur), log warning
  // tapi tetap load SDK. User akan tahu dari connect failure.
  console.warn('[sdk-loader] WARNING: NobleWebsocketBinding patch failed:', e.message);
  console.warn('[sdk-loader] BLE connect mungkin akan fail dengan "Missing device or not connectable".');
}

// ============================================================
// MONKEY-PATCH: per-characteristic read timeout di NobleCharacteristic.
// ============================================================
//
// Problem: SDK's readBasicInfo() loop semua characteristic di service 1800
// (Generic Access) & 180a (Device Information). Beberapa lock cheap (mis.
// S8503) tidak respond ke read pada karakteristik tertentu (e.g. 2a26 firmware
// revision) — atau response-nya hilang di link. NobleCharacteristic.read()
// pakai `characteristic.readAsync()` yang TIDAK punya timeout built-in →
// hang selamanya → wizard timeout 20s di Promise.race tapi SDK masih
// `connecting=true` → attempt 2/3 langsung gagal "Connect allready in progress".
//
// Patch: replace read() body sepenuhnya dengan versi yang punya timeout.
// Kalau timeout, return undefined (sama seperti gagal read normal di SDK)
// dan reset busy/isReading flags supaya read berikutnya tetap bisa jalan.
//
// NOTE: late-arriving response (lock akhirnya respond setelah timeout)
// di-discard karena promise sudah resolved. Noble peripheral state akan
// fire `read` event yang tidak ada listener → harmless.
const READ_TIMEOUT_MS = 4000;
try {
  const ncModule = require('ttlock-sdk-js/dist/scanner/noble/NobleCharacteristic');
  const NobleChar = ncModule.NobleCharacteristic;
  if (NobleChar && NobleChar.prototype && NobleChar.prototype.read) {
    NobleChar.prototype.read = async function patchedRead() {
      if (!this.properties.includes('read')) {
        return;
      }
      try { this.device.checkBusy(); }
      catch (e) {
        // Kalau busy dari read sebelumnya yang juga timeout, force-reset
        // dan retry sekali. Jangan throw — bikin readBasicInfo() crash.
        try { this.device.resetBusy(); } catch (_) {}
        try { this.device.checkBusy(); } catch (_) { return; }
      }
      if (!this.device.connected) {
        this.device.resetBusy();
        throw new Error('NobleDevice is not connected');
      }
      this.isReading = true;
      const uuid = (typeof this.getUUID === 'function' ? this.getUUID() : this.uuid) || '?';
      let timer;
      const result = await Promise.race([
        (async () => {
          try { return await this.characteristic.readAsync(); }
          catch (err) { console.error(err); return undefined; }
        })(),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            console.warn(`[sdk-loader] read(${uuid}) timeout ${READ_TIMEOUT_MS}ms → skip`);
            resolve(undefined);
          }, READ_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      // SDK's putCharacteristicValue check pakai `typeof != "undefined"`,
      // tapi `typeof null === "object"` → null lolos check → null.toString()
      // → crash "Cannot read properties of null (reading 'toString')".
      // Source of null: ESP32 emit empty data → NobleWebsocketBinding
      // ternary `event.data ? Buffer.from(...) : null` → null untuk
      // characteristic yang ngga supported / respond kosong.
      // Treat null sama seperti undefined — jangan set lastValue.
      if (result !== undefined && result !== null) this.lastValue = result;
      this.isReading = false;
      this.device.resetBusy();
      return this.lastValue;
    };
  }
} catch (e) {
  console.warn('[sdk-loader] WARNING: NobleCharacteristic read timeout patch failed:', e.message);
}

// Noble write() menumpuk listener 'write' di Characteristic (MaxListeners=10) →
// write berikutnya timeout / gagal setelah ~10 perintah BLE (gate reconcile).
const WRITE_TIMEOUT_MS = 8000;
try {
  const ncWriteModule = require('ttlock-sdk-js/dist/scanner/noble/NobleCharacteristic');
  const NobleCharW = ncWriteModule.NobleCharacteristic;
  if (NobleCharW?.prototype?.write) {
    NobleCharW.prototype.write = async function patchedWrite(data, withoutResponse) {
      if (!this.properties.includes('write') && !this.properties.includes('writeWithoutResponse')) {
        return false;
      }
      try { this.device.checkBusy(); } catch (_) {
        try { this.device.resetBusy(); } catch (__) {}
        try { this.device.checkBusy(); } catch (___) { return false; }
      }
      if (!this.device.connected) {
        this.device.resetBusy();
        return false;
      }
      if (this.characteristic?.setMaxListeners) {
        this.characteristic.setMaxListeners(32);
      }
      let settled = false;
      let timer;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.device.resetBusy();
        return ok;
      };
      try {
        const ok = await Promise.race([
          new Promise((resolve) => {
            this.characteristic.write(data, withoutResponse, (error) => {
              resolve(finish(!error));
            });
          }),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(finish(false)), WRITE_TIMEOUT_MS);
          }),
        ]);
        return ok;
      } catch (_) {
        return finish(false);
      }
    };
  }
} catch (e) {
  console.warn('[sdk-loader] WARNING: NobleCharacteristic write patch failed:', e.message);
}

// ============================================================
// MONKEY-PATCH: discoverCharacteristics() timeout di NobleService.
// ============================================================
//
// subscribe() → service.readCharacteristics() → discoverCharacteristics()
// kalau chars belum di-cache. Tanpa timeout, hang forever kalau ESP32
// tidak emit characteristicsDiscover (GATT probe hang / service lookup fail).
const DISCOVER_CHARS_TIMEOUT_MS = 8000;
try {
  const nsModule = require('ttlock-sdk-js/dist/scanner/noble/NobleService');
  const NobleSvc = nsModule.NobleService;
  if (NobleSvc && NobleSvc.prototype && NobleSvc.prototype.discoverCharacteristics) {
    const origDiscover = NobleSvc.prototype.discoverCharacteristics;
    NobleSvc.prototype.discoverCharacteristics = async function patchedDiscoverCharacteristics() {
      const svcUuid = (typeof this.getUUID === 'function' ? this.getUUID() : this.uuid) || '?';
      let timer;
      try {
        return await Promise.race([
          origDiscover.call(this),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              console.warn(`[sdk-loader] discoverCharacteristics(${svcUuid}) timeout ` +
                          `${DISCOVER_CHARS_TIMEOUT_MS}ms → empty map`);
              try { this.device.resetBusy(); } catch (_) {}
              resolve(new Map());
            }, DISCOVER_CHARS_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
  }
} catch (e) {
  console.warn('[sdk-loader] WARNING: NobleService discoverCharacteristics patch failed:', e.message);
}

// ============================================================
// MONKEY-PATCH: subscribe() timeout di NobleCharacteristic.
// ============================================================
//
// Problem: `characteristic.subscribe()` di SDK call `subscribeAsync()` dari
// @abandonware/noble — yang TIDAK punya timeout built-in. subscribeAsync
// send `{action:'notify', notify:true}` ke ESP32, ESP32 call NimBLE
// `c->subscribe(true, cb)` (write CCCD descriptor untuk enable notification).
// Kalau:
//   - NimBLE CCCD write gagal (return false) → ESP32 firmware DOESN'T emit
//     `notify` event (lihat handleNotify: emitNotify hanya kalau `ok`)
//   - Atau emit lost/garbled di MQTT bridge
// → SDK hang forever pada subscribeAsync → readBasicInfo → subscribe →
//   TTBluetoothDevice.connect → TTLock.connect → wizard 40s timeout.
//
// Patch: wrap subscribe() with timeout. Fail if link dropped; do NOT pretend
// success when disconnected (was masking dead connections → initLock fails).
const SUBSCRIBE_TIMEOUT_MS = 8000;
try {
  const ncModule = require('ttlock-sdk-js/dist/scanner/noble/NobleCharacteristic');
  const NobleChar = ncModule.NobleCharacteristic;
  if (NobleChar && NobleChar.prototype && NobleChar.prototype.subscribe) {
    const origSubscribe = NobleChar.prototype.subscribe;
    NobleChar.prototype.subscribe = async function patchedSubscribe() {
      const uuid = (typeof this.getUUID === 'function' ? this.getUUID() : this.uuid) || '?';
      let timer;
      let disconnected = false;
      const onDisc = () => { disconnected = true; };
      if (this.device?.on) this.device.on('disconnected', onDisc);
      try {
        await Promise.race([
          origSubscribe.call(this),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`subscribe(${uuid}) timeout ${SUBSCRIBE_TIMEOUT_MS}ms`));
            }, SUBSCRIBE_TIMEOUT_MS);
          }),
        ]);
      } catch (e) {
        if (disconnected || !this.device?.connected) {
          throw new Error(`subscribe(${uuid}) failed: link disconnected`);
        }
        throw e;
      } finally {
        clearTimeout(timer);
        if (this.device?.removeListener) this.device.removeListener('disconnected', onDisc);
      }
    };
  }
} catch (e) {
  console.warn('[sdk-loader] WARNING: NobleCharacteristic subscribe timeout patch failed:', e.message);
}

// ============================================================
// MONKEY-PATCH: TTBluetoothDevice readBasicInfo + subscribe.
// ============================================================
//
// S8503 / cheap TTLock models:
//   - Service 180a (Device Information) reads on 2a24/2a26/2a27 cause GATT
//     timeout → lock disconnects → ESP32 NimBLE crash if deleteClient in
//     GAP callback. Skip 180a entirely — not needed for pairing/initLock.
//   - subscribe() calls readCharacteristics() on 1910 before notify — useless
//     (fff* are write/notify only) and adds latency. Go straight to
//     discoverCharacteristics + subscribe fff4.
try {
  const ttbdModule = require('ttlock-sdk-js/dist/device/TTBluetoothDevice');
  const nobleDeviceModule = require('ttlock-sdk-js/dist/scanner/noble/NobleDevice');
  const TTBD = ttbdModule.TTBluetoothDevice;
  const NobleDevice = nobleDeviceModule.NobleDevice;
  if (TTBD && TTBD.prototype) {
    TTBD.prototype.readBasicInfo = async function patchedReadBasicInfo() {
      if (typeof this.device === 'undefined') return;
      console.log('BLE Device discover services start');
      await this.device.discoverServices();
      console.log('BLE Device discover services end');
      // SKIP all characteristic reads — S8503 pairing window ~4-5s; every
      // extra GATT op risks disconnect reason=531 before fff4 subscribe.
    };

    TTBD.prototype.subscribe = async function patchedSubscribe() {
      if (typeof this.device === 'undefined') return false;
      let service;
      if (this.device.services.has('1910')) {
        service = this.device.services.get('1910');
      }
      if (typeof service === 'undefined') return false;
      // Only discover 1910 chars if cache empty — skip readCharacteristics.
      if (service.characteristics.size === 0) {
        await service.discoverCharacteristics();
      }
      if (service.characteristics.has('fff4')) {
        const characteristic = service.characteristics.get('fff4');
        if (typeof characteristic !== 'undefined') {
          await characteristic.subscribe();
          characteristic.on('dataRead', this.onIncomingData.bind(this));
          return true;
        }
      }
      return false;
    };

    // Fast connect: discoverServices + subscribe only (no 1800/180a reads).
    if (NobleDevice?.prototype?.connect) {
      const origDeviceConnect = NobleDevice.prototype.connect;
      NobleDevice.prototype.connect = async function mqttConnect(timeout = 30) {
        return origDeviceConnect.call(this, timeout);
      };
    }

    TTBD.prototype.connect = async function patchedConnect() {
      if (typeof this.device === 'undefined' || !this.device.connectable) {
        console.log('Missing device or not connectable');
        return false;
      }
      // Pairing: scan tetap aktif; freshPairing flag dikirim di WS connect cmd.
      if (!_pairingFastConnect && !_keepScanForConnect) {
        await this.scanner.stopScan();
      }
      _keepScanForConnect = false;
      if (!(await this.device.connect())) {
        _pairingFastConnect = false;
        console.log('Connect failed');
        return false;
      }
      const t0 = Date.now();
      console.log('BLE Device fast connect: discoverServices + subscribe fff4');
      await this.device.discoverServices();
      const subscribed = await this.subscribe();
      const elapsed = Date.now() - t0;
      if (!subscribed || !this.device.connected) {
        console.log(`BLE Device connect FAILED (subscribe=${subscribed}, connected=${this.device?.connected}, ${elapsed}ms)`);
        _pairingFastConnect = false;
        try { await this.device.disconnect(); } catch (_) {}
        return false;
      }
      this.connected = true;
      this.emit('connected');
      // Spurious fff4 notifications during subscribe can leave stale packets
      // that make the next sendCommand throw "Unprocessed responses".
      this.responses = [];
      this.waitingForResponse = false;
      console.log(`BLE Device connect OK (subscribed fff4, ${elapsed}ms)`);
      _pairingFastConnect = false;
      return true;
    };

    const { CommandType } = require('ttlock-sdk-js/dist/constant/CommandType');
    const { CommandResponse } = require('ttlock-sdk-js/dist/constant/CommandResponse');

    // TTLock S8503/V3: decrypted response payload is sometimes a single 0x01
    // byte in commandData while response byte (index 1) stays 0 — SDK treats
    // that as FAILED even though lock applied the change.
    function patchSuccessFromPayload(CommandClass, { acceptEcho57 = false } = {}) {
      if (!CommandClass?.prototype) return;
      const orig = CommandClass.prototype.processData;
      CommandClass.prototype.processData = function patchedProcessData() {
        if (typeof orig === 'function') orig.call(this);
        const d = this.commandData;
        if (!d || d.length !== 1) return;
        if (d[0] === CommandResponse.SUCCESS || (acceptEcho57 && d[0] === 0x57)) {
          this.commandResponse = CommandResponse.SUCCESS;
        }
      };
    }

    function decodeAdminPasscodeBytes(buf, { minLen = 4, maxLen = 9 } = {}) {
      if (!buf || buf.length < minLen || buf.length > maxLen) return '';
      if (buf.every((b) => b >= 0 && b <= 9)) {
        return Array.from(buf, (b) => String(b)).join('');
      }
      if (buf.every((b) => b >= 0x30 && b <= 0x39)) {
        return buf.toString('ascii');
      }
      return '';
    }

    function patchGetAdminCodeCommand() {
      const { GetAdminCodeCommand } = require(
        'ttlock-sdk-js/dist/api/Commands/GetAdminCodeCommand'
      );
      if (!GetAdminCodeCommand?.prototype) return;
      GetAdminCodeCommand.prototype.processData = function patchedGetAdminCodeProcessData() {
        const d = this.commandData;
        if (!d || !d.length) {
          this.adminPasscode = '';
          return;
        }
        if (d.length === 1 && d[0] === CommandResponse.SUCCESS) {
          this.commandResponse = CommandResponse.SUCCESS;
          this.adminPasscode = '';
          return;
        }
        // Standard TTLock V3: [?, len, digits..., crc?, crc?]
        if (d.length >= 4) {
          try {
            const len = d.readUInt8(1);
            const slice = d.subarray(2, Math.min(d.length - 2, 2 + len));
            const decoded = decodeAdminPasscodeBytes(slice);
            if (decoded) {
              this.adminPasscode = decoded;
              return;
            }
          } catch (e) {
            console.warn('[sdk-loader] GetAdminCode standard parse failed:', e.message);
          }
        }
        // Compact digit run (some S8503 firmware variants)
        const compact = decodeAdminPasscodeBytes(d);
        this.adminPasscode = compact || '';
        if (this.adminPasscode) {
          this.commandResponse = CommandResponse.SUCCESS;
        }
      };
    }

    try {
      const { SetAdminKeyboardPwdCommand } = require(
        'ttlock-sdk-js/dist/api/Commands/SetAdminKeyboardPwdCommand'
      );
      const { ControlRemoteUnlockCommand } = require(
        'ttlock-sdk-js/dist/api/Commands/ControlRemoteUnlockCommand'
      );
      const { CalibrationTimeCommand } = require(
        'ttlock-sdk-js/dist/api/Commands/CalibrationTimeCommand'
      );
      patchSuccessFromPayload(SetAdminKeyboardPwdCommand, { acceptEcho57: true });
      patchSuccessFromPayload(ControlRemoteUnlockCommand);
      // Sync RTC: S8503 balas payload 0x01 tanpa mengisi response byte.
      patchSuccessFromPayload(CalibrationTimeCommand);
      patchGetAdminCodeCommand();
      // S8503 add/clear passcode: envelope byte[1] may stay 0 while payload ends
      // with 0x01 (SUCCESS) — e.g. commandData [2,1] for ADD or [1] for CLEAR.
      try {
        const { ManageKeyboardPasswordCommand } = require(
          'ttlock-sdk-js/dist/api/Commands/ManageKeyboardPasswordCommand'
        );
        if (ManageKeyboardPasswordCommand?.prototype) {
          const origMk = ManageKeyboardPasswordCommand.prototype.processData;
          ManageKeyboardPasswordCommand.prototype.processData = function patchedMkProcessData() {
            if (typeof origMk === 'function') origMk.call(this);
            const d = this.commandData;
            if (!d || !d.length) return;
            if (d.length === 1 && d[0] === CommandResponse.SUCCESS) {
              this.commandResponse = CommandResponse.SUCCESS;
              return;
            }
            if (d.length >= 2 && d[d.length - 1] === CommandResponse.SUCCESS) {
              this.commandResponse = CommandResponse.SUCCESS;
              return;
            }
            // S503: payload [opType, 0x01] atau byte SUCCESS di posisi lain
            if (d.includes(CommandResponse.SUCCESS)) {
              this.commandResponse = CommandResponse.SUCCESS;
            }
          };
        }
      } catch (e) {
        console.warn('[sdk-loader] ManageKeyboardPasswordCommand patch failed:', e.message);
      }

      // Operation log: sebagian firmware (reader gerbang) mengirim payload log
      // yang valid tapi membiarkan response byte 0, sehingga SDK melempar
      // "Failed get OperationLog response" dan seluruh histori hilang.
      // Terima payload yang berhasil di-parse sebagai sukses.
      try {
        const { OperationLogCommand } = require(
          'ttlock-sdk-js/dist/api/Commands/OperationLogCommand'
        );
        if (OperationLogCommand?.prototype) {
          const origOp = OperationLogCommand.prototype.processData;
          OperationLogCommand.prototype.processData = function patchedOpProcessData() {
            try {
              if (typeof origOp === 'function') origOp.call(this);
            } catch (e) {
              console.warn('[sdk-loader] OperationLog parse error:', e.message);
            }
            if (this.commandResponse === CommandResponse.SUCCESS) return;
            const d = this.commandData;
            // Payload 1 byte 0x01 = "tidak ada log lagi". SDK menganggapnya
            // gagal, dan pemanggil menghitungnya sebagai link BLE putus —
            // backfill lalu berhenti sebelum menyapu seluruh jendela.
            if (d && d.length === 1 && d[0] === CommandResponse.SUCCESS) {
              this.commandResponse = CommandResponse.SUCCESS;
              this.logs = [];
              this.sequence = 0;
              return;
            }
            let totalLen = null;
            if (d && d.length >= 2) {
              try {
                totalLen = d.readUInt16BE(0);
              } catch (_) {
                totalLen = null;
              }
            }
            const parsedOk =
              totalLen === 0 || (Array.isArray(this.logs) && this.logs.length > 0);
            if (parsedOk) {
              this.commandResponse = CommandResponse.SUCCESS;
              return;
            }
            console.warn(
              `[sdk-loader] OperationLog response=${this.commandResponse}` +
              ` totalLen=${totalLen} logs=${(this.logs || []).length}` +
              ` payload=${d ? d.toString('hex').slice(0, 64) : '-'}`
            );
          };
        }
      } catch (e) {
        console.warn('[sdk-loader] OperationLogCommand patch failed:', e.message);
      }
    } catch (e) {
      console.warn('[sdk-loader] command response patch failed:', e.message);
    }

    // S8503 post-unlock status NOTIFY: ~30 bytes, inner payload len=0x10 @ byte 11,
    // COMM_RESPONSE wrapper (0x54), encrypt 0xaa. CRC selalu mismatch (139 vs 138).
    function isPostUnlockStatusRaw(raw) {
      return raw.length >= 13
        && raw[0] === 0x7f && raw[1] === 0x5a
        && raw[4] === 0x02
        && raw[9] === 0x54
        && raw[10] === 0xaa
        && raw[11] === 0x10;
    }

    function isPostUnlockStatusEnvelope(env) {
      if (!env) return false;
      const ct = typeof env.getCommandType === 'function' ? env.getCommandType() : env.commandType;
      if (ct !== 0x54) return false;
      if (env.encrypt !== 0xaa && env.encrypt !== -86) return false;
      const len = env.data?.length ?? -1;
      return len === 16 && typeof env.isCrcOk === 'function' && !env.isCrcOk();
    }

    function popValidBleResponse(responses, pendingCmdType) {
      while (responses.length > 0) {
        const r = responses.pop();
        // Frame 31B len=0x10 dipakai checkUserTime (85) — jangan buang.
        // Hanya skip saat menunggu jawaban UNLOCK (71) supaya tidak false-fail.
        if (pendingCmdType === CommandType.COMM_UNLOCK && isPostUnlockStatusEnvelope(r)) {
          console.log('[sdk-loader] skipped post-unlock status frame while waiting for unlock');
          continue;
        }
        return r;
      }
      return undefined;
    }

    // Patch sendCommand: init (COMM_INITIALIZATION) uses write-with-response
    // on first attempt — S8503 often ignores write-without-response on fff2.
    const origSendCommand = TTBD.prototype.sendCommand;
    TTBD.prototype.sendCommand = async function patchedSendCommand(command, waitForResponse = true, ignoreCrc = false) {
      if (!waitForResponse) {
        return origSendCommand.call(this, command, waitForResponse, ignoreCrc);
      }
      if (this.waitingForResponse) {
        throw new Error('Command already in progress');
      }
      if (this.responses.length > 0) {
        console.warn(
          `[sdk-loader] draining ${this.responses.length} stale BLE response(s) before command`
        );
        this.responses = [];
      }
      const commandData = command.buildCommandBuffer();
      if (!commandData) return;

      const service = this.device?.services?.get('1910');
      const characteristic = service?.characteristics?.get('fff2');
      if (!characteristic) return;

      let data = Buffer.concat([commandData, Buffer.from('0d0a', 'hex')]);
      this.waitingForResponse = true;
      let retry = 0;
      let crcs = [];
      let response;
      const MTU = 20;
      const cmdType = typeof command.getCommandType === 'function'
        ? command.getCommandType()
        : -1;
      // S8503 / S503 / firmware V3 murah: sering abaikan write-without-response
      // di fff2. Pakai write-with-response dulu untuk perintah kritis.
      const RELIABLE_WRITE_CMDS = new Set([
        CommandType.COMM_INITIALIZATION,
        CommandType.COMM_GET_AES_KEY,
        CommandType.COMM_SEARCHE_DEVICE_FEATURE,
        CommandType.COMM_TIME_CALIBRATE,
        CommandType.COMM_MANAGE_KEYBOARD_PASSWORD,
        CommandType.COMM_SET_ADMIN_KEYBOARD_PWD,
        CommandType.COMM_GET_ADMIN_CODE,
        CommandType.COMM_GET_ALARM_ERRCORD_OR_OPERATION_FINISHED,
        CommandType.COMM_AUDIO_MANAGE,
        CommandType.COMM_AUTO_LOCK_MANAGE,
        CommandType.COMM_CONTROL_REMOTE_UNLOCK,
        CommandType.COMM_UNLOCK,
        CommandType.COMM_CHECK_ADMIN,
        CommandType.COMM_CHECK_RANDOM,
        CommandType.COMM_PWD_LIST,
        CommandType.COMM_GET_VALID_KEYBOARD_PASSWORD,
        CommandType.COMM_ADD_ADMIN,
      ]);
      const preferWriteWithResponse = RELIABLE_WRITE_CMDS.has(cmdType);
      const maxRetries = preferWriteWithResponse ? 3 : 2;

      // checkRandom menjawab angka acak sekali pakai dari checkAdmin. Firmware
      // kadang membalas SUKSES dengan byte CRC salah (tergantung isi balasan,
      // mis. persen baterai). Kalau perintahnya dikirim ulang, lock menolak
      // karena angkanya sudah terpakai → "Failed checkRandom response" padahal
      // login pertama diterima. Jadi pakai balasan pertama; isinya tetap
      // diperiksa (dekripsi AES + kode sukses) oleh pemanggil.
      if (cmdType === CommandType.COMM_CHECK_RANDOM) ignoreCrc = true;

      const writePackets = async (chr, payload, withoutResponse) => {
        let index = 0;
        do {
          const remaining = payload.length - index;
          const chunk = payload.subarray(index, index + Math.min(MTU, remaining));
          const written = await chr.write(chunk, withoutResponse);
          if (!written) return false;
          index += MTU;
        } while (index < payload.length);
        return true;
      };

      do {
        if (retry > 0) {
          await require('ttlock-sdk-js/dist/util/timingUtil').sleep(200);
        }
        // ttlock-sdk-js always uses write-with-response; S8503 ignores w/o-response.
        // First attempt: with-response for every command. Retries flip ATT mode.
        const useWithoutResponse = retry > 0;
        if (process.env.TTLOCK_DEBUG_COMM === '1') {
          console.log(`Sending command (attempt ${retry + 1}, wnr=${useWithoutResponse}, cmd=${cmdType}):`,
                      data.toString('hex'));
        }
        let written = await writePackets(characteristic, data, useWithoutResponse);
        if (!written) {
          // Write gagal — biasanya lock baru bangun / link belum settle.
          // Daripada langsung throw (→ _connectAndRun reconnect penuh ~2.5s+),
          // coba ulang write di koneksi yang SAMA, flip mode ATT, jeda 150ms.
          // Jauh lebih murah daripada tear-down + reconnect.
          for (let w = 0; w < 2 && !written && this.connected && this.device?.connected; w++) {
            await require('ttlock-sdk-js/dist/util/timingUtil').sleep(150);
            written = await writePackets(characteristic, data, !useWithoutResponse);
          }
        }
        if (!written) {
          this.waitingForResponse = false;
          this.responses = [];
          throw new Error('Unable to send data to lock');
        }

        while (this.connected && this.device?.connected) {
          response = popValidBleResponse(this.responses, cmdType);
          if (response !== undefined) break;
          await require('ttlock-sdk-js/dist/util/timingUtil').sleep(5);
        }

        if (!this.connected || !this.device?.connected) {
          this.waitingForResponse = false;
          this.responses = [];
          throw new Error('Disconnected while waiting for response');
        }

        if (typeof response !== 'undefined') {
          crcs.push(response.getCrc());
        }
        retry++;
      } while (
        typeof response === 'undefined' ||
        (!response.isCrcOk() && !ignoreCrc && retry <= maxRetries)
      );

      this.waitingForResponse = false;
      if (!response?.isCrcOk() && !ignoreCrc) {
        // S8503: checkUserTime dll kirim frame CRC "salah" tapi payload valid.
        // SDK asli terima kalau semua retry dapat CRC identik.
        if (crcs.length > 1) {
          for (let i = 1; i < crcs.length; i++) {
            if (crcs[i - 1] !== crcs[i]) {
              throw new Error('Malformed response, bad CRC');
            }
          }
        } else {
          throw new Error('Malformed response, bad CRC');
        }
      }
      return response;
    };

    // Patch readDeviceResponse: buang post-unlock status hanya kalau TIDAK sedang
    // menunggu response (unsolicited spam setelah unlock). Saat checkUserTime /
    // unlock in-progress, frame 31B len=0x10 harus tetap masuk queue.
    const origReadDeviceResponse = TTBD.prototype.readDeviceResponse;
    TTBD.prototype.readDeviceResponse = function patchedReadDeviceResponse() {
      if (this.incomingDataBuffer.length >= 2) {
        const ending = this.incomingDataBuffer.subarray(this.incomingDataBuffer.length - 2);
        if (ending.toString('hex') === '0d0a' && !this.waitingForResponse) {
          const raw = this.incomingDataBuffer.subarray(0, this.incomingDataBuffer.length - 2);
          if (isPostUnlockStatusRaw(raw)) {
            if (process.env.TTLOCK_DEBUG_COMM === '1') {
              console.log('[sdk-loader] discarded unsolicited post-unlock status frame');
            }
            this.incomingDataBuffer = Buffer.from([]);
            return;
          }
        }
      }
      return origReadDeviceResponse.call(this);
    };
  }
} catch (e) {
  console.warn('[sdk-loader] WARNING: TTBluetoothDevice patch failed:', e.message);
}

// ============================================================
// Paired-lock scan: jangan filter discover hanya by service 1910.
// ============================================================
//
// TTLock SDK NobleScanner.checkPeripheralAdvertisement() hanya emit
// discover kalau advertisement.serviceUuids contains "1910". Lock yang
// sudah di-pair & sleep jarang broadcast 1910 (cuma manufacturerData /
// occasional packet) → foundLock tidak pernah fire → create PIN gagal
// "tidak ke-discover dalam 20s" meskipun ESP32 sudah lihat MAC-nya.
const knownLockMacs = new Set();

function registerKnownLockMacs(macs) {
  knownLockMacs.clear();
  for (const m of macs || []) {
    const norm = String(m).toLowerCase().replace(/[^0-9a-f]/g, '');
    if (norm.length === 12) knownLockMacs.add(norm);
  }
}

function isTtlockManufacturerData(md) {
  if (!md || md.length < 2) return false;
  // TTLock V2/V3 prefix umum: 0x05 0x01..0x04
  if (md[0] === 0x05 && md[1] >= 0x01 && md[1] <= 0x04) return true;
  return md.length >= 15;
}

try {
  const NobleScannerMod = require('ttlock-sdk-js/dist/scanner/noble/NobleScanner');
  const NobleScanner = NobleScannerMod.NobleScanner;
  const origCheckAdv = NobleScanner.prototype.checkPeripheralAdvertisement;
  NobleScanner.prototype.checkPeripheralAdvertisement = function patchedCheckAdv(peripheral) {
    const mac = String(peripheral.address || '').toLowerCase().replace(/[^0-9a-f]/g, '');
    if (mac.length === 12 && knownLockMacs.has(mac)) return true;
    const md = peripheral.advertisement?.manufacturerData;
    if (isTtlockManufacturerData(md)) return true;
    return origCheckAdv.call(this, peripheral);
  };
} catch (e) {
  console.warn('[sdk-loader] NobleScanner.checkPeripheralAdvertisement patch failed:', e.message);
}

try {
  const { TTLockClient } = sdk;
  const { LockType, LockVersion } = require('ttlock-sdk-js/dist/constant/Lock');
  const origOnScanResult = TTLockClient.prototype.onScanResult;
  TTLockClient.prototype.onScanResult = function patchedOnScanResult(device) {
    if (device.lockType === LockType.UNKNOWN) {
      if (this.lockData.has(device.address)) {
        LockVersion.getLockType(device);
      }
      if (device.lockType === LockType.UNKNOWN) {
        const norm = String(device.address || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
        if (knownLockMacs.has(norm)) {
          device.lockType = LockType.LOCK_TYPE_V3;
        }
      }
    }
    return origOnScanResult.call(this, device);
  };
} catch (e) {
  console.warn('[sdk-loader] TTLockClient.onScanResult patch failed:', e.message);
}

// ============================================================
// Fix upstream SDK bug: ManageKeyboardPasswordCommand.buildAdd allocates
// the WRONG buffer size for timed (non-permanent) passcodes.
//
// Upstream logic is inverted:
//   - PERMANENT  → alloc header+passCode+5+5, but writes only startDate (5)
//   - non-PERM   → alloc header+passCode+5,   but writes start+end (5+5)
// → timed PIN buffer is 5 bytes too small → "offset out of range" RangeError
//   in Buffer.writeUInt8 (ERR_OUT_OF_RANGE) → addPassCode returns false.
//
// We re-implement buildAdd with allocation matching what's actually written.
// ============================================================
try {
  const mkpcModule = require('ttlock-sdk-js/dist/api/Commands/ManageKeyboardPasswordCommand');
  const MKPC = mkpcModule.ManageKeyboardPasswordCommand;
  const { KeyboardPwdType } = require('ttlock-sdk-js/dist/constant/KeyboardPwdType');
  if (MKPC?.prototype?.buildAdd) {
    MKPC.prototype.buildAdd = function patchedBuildAdd() {
      if (
        typeof this.type !== 'undefined' &&
        typeof this.passCode !== 'undefined' &&
        this.startDate &&
        this.endDate
      ) {
        const isPermanent = this.type == KeyboardPwdType.PWD_TYPE_PERMANENT;
        // header(opType+type+len=3) + passCode + startDate(5) [+ endDate(5)].
        const size = 1 + 1 + 1 + this.passCode.length + 5 + (isPermanent ? 0 : 5);
        const data = Buffer.alloc(size);
        let index = 0;
        data.writeUInt8(this.opType, index++);
        data.writeUInt8(this.type, index++);
        data.writeUInt8(this.passCode.length, index++);
        for (let i = 0; i < this.passCode.length; i++) {
          data.writeUInt8(this.passCode.charCodeAt(i), index++);
        }
        data.writeUInt8(parseInt(this.startDate.format('YY'), 10), index++);
        data.writeUInt8(parseInt(this.startDate.format('MM'), 10), index++);
        data.writeUInt8(parseInt(this.startDate.format('DD'), 10), index++);
        data.writeUInt8(parseInt(this.startDate.format('HH'), 10), index++);
        data.writeUInt8(parseInt(this.startDate.format('mm'), 10), index++);
        if (!isPermanent) {
          data.writeUInt8(parseInt(this.endDate.format('YY'), 10), index++);
          data.writeUInt8(parseInt(this.endDate.format('MM'), 10), index++);
          data.writeUInt8(parseInt(this.endDate.format('DD'), 10), index++);
          data.writeUInt8(parseInt(this.endDate.format('HH'), 10), index++);
          data.writeUInt8(parseInt(this.endDate.format('mm'), 10), index++);
        }
        return data;
      }
      return Buffer.from([]);
    };
    console.log('[sdk-loader] patched ManageKeyboardPasswordCommand.buildAdd (fix timed-PIN buffer alloc)');
  }
} catch (e) {
  console.warn('[sdk-loader] buildAdd patch failed:', e.message);
}

// Default feature set untuk TTLock V3 (S8503, S503, dll) saat searchDeviceFeature
// gagal — tanpa ini initLock return false dan pairing tidak tersimpan.
function defaultV3FeatureSet() {
  const { FeatureValue } = require('ttlock-sdk-js/dist/constant/FeatureValue');
  return new Set([
    FeatureValue.PASSCODE,
    FeatureValue.IC,
    FeatureValue.FINGER_PRINT,
    FeatureValue.AUTO_LOCK,
    FeatureValue.PASSCODE_WITH_DELETE_FUNCTION,
    FeatureValue.MODIFY_PASSCODE_FUNCTION,
    FeatureValue.MANUAL_LOCK,
    FeatureValue.PASSWORD_DISPLAY_OR_HIDE,
    FeatureValue.GATEWAY_UNLOCK,
    FeatureValue.FREEZE_LOCK,
    FeatureValue.CYCLIC_PASSWORD,
    FeatureValue.CONFIG_GATEWAY_UNLOCK,
    FeatureValue.AUDIO_MANAGEMENT,
    FeatureValue.GET_ADMIN_CODE,
  ]);
}

// S8503 / S503 / firmware TTLock V3: beberapa langkah initLock gagal
// (searchDeviceFeature, searchAutoLockTime) meski AES key + admin sukses.
// Upstream hanya wrap calibrateTime — treat sisanya non-fatal.
try {
  const { TTLock } = require('ttlock-sdk-js/dist/device/TTLock');
  const { LockType } = require('ttlock-sdk-js/dist/constant/Lock');
  const timingUtil = require('ttlock-sdk-js/dist/util/timingUtil');

  const origHasPassCode = TTLock.prototype.hasPassCode;
  TTLock.prototype.hasPassCode = function patchedHasPassCode() {
    if (origHasPassCode.call(this)) return true;
    if (
      this.initialized &&
      this.device &&
      (this.device.lockType === LockType.LOCK_TYPE_V3 ||
        this.device.lockType === LockType.LOCK_TYPE_V3_CAR)
    ) {
      return true;
    }
    return false;
  };

  const origCreatePasscode = TTLock.prototype.createCustomPasscodeCommand;
  TTLock.prototype.createCustomPasscodeCommand = async function patchedCreatePasscode(
    type,
    passCode,
    startDate,
    endDate,
    aesKey
  ) {
    try {
      return await origCreatePasscode.call(
        this,
        type,
        passCode,
        startDate,
        endDate,
        aesKey
      );
    } catch (e) {
      if (e.message === 'Failed create passcode response') {
        console.warn(
          '[sdk-loader] createCustomPasscode ambiguous FAILED response ' +
          '(S503/S8503) — caller akan verifikasi PIN di lock'
        );
        return true;
      }
      throw e;
    }
  };

  TTLock.prototype.macro_adminLogin = async function patchedMacroAdminLogin() {
    if (this.adminAuth) return true;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) {
        if (this.device?.responses?.length) this.device.responses = [];
        if (this.device) this.device.waitingForResponse = false;
        await timingUtil.sleep(350);
      }
      try {
        const psFromLock = await this.checkAdminCommand();
        if (typeof psFromLock === 'number' && psFromLock > 0) {
          await this.checkRandomCommand(psFromLock);
          this.adminAuth = true;
          return true;
        }
        console.warn(`[sdk-loader] macro_adminLogin attempt ${attempt}/3: invalid psFromLock=${psFromLock}`);
      } catch (e) {
        const msg = String(e.message || e);
        if (msg.includes('getPsFromLock') || msg.includes('No response to checkAdmin')) {
          console.warn(`[sdk-loader] macro_adminLogin attempt ${attempt}/3: ${msg} — retry`);
          continue;
        }
        // Failed checkAdmin = lock menolak adminPs (kredensial stale / BLE mismatch).
        console.warn(`[sdk-loader] macro_adminLogin attempt ${attempt}/3: ${msg}`);
      }
    }
    return false;
  };

  const origInitLock = TTLock.prototype.initLock;
  TTLock.prototype.initLock = async function patchedInitLock(...args) {
    const origSearchAuto = this.searchAutoLockTimeCommand;
    const origSearchFeatures = this.searchDeviceFeatureCommand;
    const origSetAdminPwd = this.setAdminKeyboardPwdCommand;
    const origRemoteUnlock = this.controlRemoteUnlockCommand;
    const origOperateFinished = this.operateFinishedCommand;

    this.searchAutoLockTimeCommand = async function safeSearchAutoLockTime(newValue, aesKey) {
      try {
        return await origSearchAuto.call(this, newValue, aesKey);
      } catch (e) {
        console.warn(
          `[sdk-loader] searchAutoLockTime non-fatal (${e.message}) — default 5s`
        );
        return 5;
      }
    };

    this.searchDeviceFeatureCommand = async function safeSearchDeviceFeature(aesKey) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (attempt > 1) await timingUtil.sleep(400);
          return await origSearchFeatures.call(this, aesKey);
        } catch (e) {
          if (attempt < 3) {
            console.warn(
              `[sdk-loader] searchDeviceFeature attempt ${attempt}/3: ${e.message}`
            );
            continue;
          }
          console.warn(
            `[sdk-loader] searchDeviceFeature non-fatal (${e.message}) — default V3 features`
          );
          return defaultV3FeatureSet();
        }
      }
      return defaultV3FeatureSet();
    };

    this.setAdminKeyboardPwdCommand = async function safeSetAdminKeyboardPwd(adminPasscode, aesKey) {
      const retryable = (msg) => /Unable to send|Disconnected|No response to set adminPasscode/i.test(msg);
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (attempt > 1) await timingUtil.sleep(400);
          return await origSetAdminPwd.call(this, adminPasscode, aesKey);
        } catch (e) {
          if (attempt < 3 && retryable(e.message)) {
            console.warn(
              `[sdk-loader] setAdminKeyboardPwd attempt ${attempt}/3: ${e.message}`
            );
            continue;
          }
          throw e;
        }
      }
      throw new Error('No response to set adminPasscode');
    };

    // S8503: remoteUnlock sering CRC mismatch / disconnect — tidak wajib untuk pairing.
    this.controlRemoteUnlockCommand = async function safeControlRemoteUnlock(newValue, aesKey) {
      try {
        return await origRemoteUnlock.call(this, newValue, aesKey);
      } catch (e) {
        console.warn(
          `[sdk-loader] controlRemoteUnlock non-fatal (${e.message}) — skip gateway unlock config`
        );
        return typeof newValue !== 'undefined' ? newValue : 0;
      }
    };

    this.operateFinishedCommand = async function safeOperateFinished(aesKey) {
      try {
        return await origOperateFinished.call(this, aesKey);
      } catch (e) {
        console.warn(`[sdk-loader] operateFinished non-fatal (${e.message})`);
      }
    };

    try {
      return await origInitLock.apply(this, args);
    } finally {
      this.searchAutoLockTimeCommand = origSearchAuto;
      this.searchDeviceFeatureCommand = origSearchFeatures;
      this.setAdminKeyboardPwdCommand = origSetAdminPwd;
      this.controlRemoteUnlockCommand = origRemoteUnlock;
      this.operateFinishedCommand = origOperateFinished;
    }
  };
} catch (e) {
  console.warn('[sdk-loader] initLock V3 patch failed:', e.message);
}

// ============================================================
// Direct connect paired lock by MAC — no BLE scan (native app).
// ============================================================
//
// Native TTLock app stores lock MAC + keys after pairing. Untuk add PIN
// saat lock sleep, app langsung GAP-connect ke MAC — tidak perlu lihat
// advertisement service 1910 dulu. Gateway G2/G3 sama.
//
// Problem kita: NobleWebsocketBinding.connect() butuh peripheral sudah
// ada di map (dari discover). Kalau lock sleep → tidak discover → tidak
// bisa connect.
//
// Fix: inject synthetic discover + allow connect() tanpa prior scan.
function mac12ToColon(mac12) {
  const h = String(mac12).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (h.length !== 12) throw new Error(`invalid lock MAC (need 12 hex): ${mac12}`);
  return h.match(/.{2}/g).join(':').toUpperCase();
}

function ttlockStubManufacturerData(mac12) {
  // Minimal TTLock V3 room-lock advertisement (15 bytes):
  //   [protocolType=5][version=3][scene=1][params=0][battery=0]...[MAC×6].
  // CRITICAL: TTBluetoothDevice derives device.address from the LAST 6 bytes
  // reversed. If left as zeros, address becomes 00:00:00:00:00:00 → never
  // matches the paired MAC → lockType stays UNKNOWN → onScanResult ignores it
  // → "not materialized". So we MUST encode the real MAC (reversed) here.
  const buf = Buffer.from('050301000000000000000000000000', 'hex');
  const hex = String(mac12 || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length === 12) {
    const macBytes = Buffer.from(hex, 'hex'); // [b0..b5] in address order
    for (let i = 0; i < 6; i++) {
      buf[buf.length - 6 + i] = macBytes[5 - i]; // reversed: SDK re-reverses it
    }
  }
  return buf;
}

/**
 * Paksa noble→scanner→onScanResult materialize lock setelah evict lockDevices.
 * Re-emit discover dari peripheral live scan, atau synthetic inject.
 */
function forceRediscoverPairedLock(client, row) {
  const lockMac = String(row.lock_mac || row.device_id).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (lockMac.length !== 12) return false;
  const noble = client.bleService?.scanner?.noble;
  const binding = noble?._bindings;
  if (!binding?.emit) return false;

  const scanner = client.bleService?.scanner;
  if (scanner?.devices) scanner.devices.delete(lockMac);

  const live = binding.peripherals?.get(lockMac);
  if (live && !live.syntheticInject) {
    const macColon = live.address || mac12ToColon(lockMac);
    const addressType = live.addressType || row.address_type || 'public';
    const adv = live.advertisement || {
      localName: row.lock_alias || '',
      serviceUuids: ['1910'],
      manufacturerData: ttlockStubManufacturerData(lockMac),
    };
    binding.emit('discover', lockMac, macColon, addressType, true, adv, live.rssi ?? -50);
    return true;
  }

  let lockData;
  try { lockData = JSON.parse(row.lock_data_json); } catch { lockData = null; }
  injectPairedPeripheral(binding, {
    peripheralUuid: lockMac,
    macColon: mac12ToColon(lockMac),
    addressType: row.address_type || lockData?.addressType || 'public',
    rssi: lockData?.rssi ?? -50,
    localName: lockData?.name || row.lock_alias || '',
  });
  return true;
}

function injectPairedPeripheral(binding, { peripheralUuid, macColon, addressType = 'public', rssi = -50, localName = '' }) {
  const existing = binding.peripherals?.get(peripheralUuid);
  if (existing && !existing.syntheticInject) {
    // Live BLE scan sudah menemukan lock — jangan timpa addressType dari broadcast.
    return;
  }
  const mac12 = String(macColon).replace(/[^0-9a-f]/gi, '').toLowerCase();
  const mfg = ttlockStubManufacturerData(mac12);
  const advertisementObj = {
    localName,
    txPowerLevel: 0,
    serviceUuids: ['1910'],
    manufacturerData: mfg,
    serviceData: null,
  };
  binding.peripherals.set(peripheralUuid, {
    uuid: peripheralUuid,
    address: macColon,
    addressType,
    advertisement: advertisementObj,
    rssi,
    connected: false,
    connecting: false,
    bufferedConnect: false,
    syntheticInject: true,
  });
  binding.emit('discover', peripheralUuid, macColon, addressType, true, advertisementObj, rssi);
}

try {
  const wsBindingModule = require('ttlock-sdk-js/dist/scanner/noble/NobleWebsocketBinding');
  const WsBinding = wsBindingModule.NobleWebsocketBinding;
  if (WsBinding?.prototype?.connect) {
    const origConnect = WsBinding.prototype.connect;
    WsBinding.prototype.connect = function patchedConnect(deviceUuid) {
      let peripheral = this.peripherals.get(deviceUuid);
      if (typeof peripheral === 'undefined') {
        const hex = String(deviceUuid).toLowerCase().replace(/[^0-9a-f]/g, '');
        if (hex.length === 12 && knownLockMacs.has(hex)) {
          const mac = mac12ToColon(hex);
          injectPairedPeripheral(this, {
            peripheralUuid: deviceUuid,
            macColon: mac,
            addressType: 'public',
          });
          peripheral = this.peripherals.get(deviceUuid);
        }
      }
      if (typeof peripheral !== 'undefined' && !peripheral.connected && !peripheral.connecting) {
        peripheral.connecting = true;
        const cmd = {
          action: 'connect',
          peripheralUuid: peripheral.uuid,
        };
        if (_pairingFastConnect) {
          cmd.freshPairing = true;
          _pairingFastConnect = false;
        }
        this.sendCommand(cmd);
        return;
      }
      return origConnect.call(this, deviceUuid);
    };
  }
} catch (e) {
  console.warn('[sdk-loader] NobleWebsocketBinding.connect patch failed:', e.message);
}

/**
 * Materialize TTLock instance for an already-paired lock using stored
 * lock_data — no BLE scan. Returns TTLock ready for .connect().
 */
async function ensurePairedLock(client, row) {
  const lockMac = String(row.lock_mac || row.device_id).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (lockMac.length !== 12) throw new Error(`invalid lock_mac: ${row.lock_mac}`);

  for (const lock of client.lockDevices.values()) {
    const m = String(lock.getAddress()).replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (m === lockMac) return lock;
  }

  let lockData;
  try { lockData = JSON.parse(row.lock_data_json); } catch { lockData = null; }

  const macColon = mac12ToColon(lockMac);
  const noble = client.bleService?.scanner?.noble;
  const binding = noble?._bindings;
  if (!binding?.emit) throw new Error('BLE websocket binding not ready');

  const livePeriph = binding.peripherals?.get(lockMac);
  const hasLivePeriph = livePeriph && !livePeriph.syntheticInject;
  if (!hasLivePeriph) {
    const addressType = row.address_type || lockData?.addressType || 'public';
    injectPairedPeripheral(binding, {
      peripheralUuid: lockMac,
      macColon,
      addressType,
      rssi: lockData?.rssi ?? -50,
      localName: lockData?.name || row.lock_alias || '',
    });
  }

  const { sleep } = require('ttlock-sdk-js/dist/util/timingUtil');
  // Live scan path: peripheral ada tapi lockDevices bisa kosong setelah evict — tunggu materialize.
  const deadline = Date.now() + (hasLivePeriph ? 12_000 : 2_500);
  while (Date.now() < deadline) {
    for (const lock of client.lockDevices.values()) {
      const m = String(lock.getAddress()).replace(/[^0-9a-f]/gi, '').toLowerCase();
      if (m === lockMac) return lock;
    }
    await sleep(25);
  }
  throw new Error(`ensurePairedLock: lock ${lockMac} not materialized after inject`);
}

/**
 * Non-blocking wake hint: inject the paired peripheral into the binding map so
 * a subsequent GAP connect can fire immediately (the connect patch needs the
 * peripheral present). Unlike ensurePairedLock, this does NOT poll/wait — the
 * actual TTLock materialization happens via the scan that the caller starts
 * right after. Safe no-op if the binding isn't ready.
 */
function primePairedPeripheral(client, row) {
  const lockMac = String(row.lock_mac || row.device_id).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (lockMac.length !== 12) return false;
  const noble = client.bleService?.scanner?.noble;
  const binding = noble?._bindings;
  if (!binding?.emit) return false;
  const existing = binding.peripherals?.get(lockMac);
  if (existing && !existing.syntheticInject) return true;
  if (existing && existing.syntheticInject) return true;

  let lockData;
  try { lockData = JSON.parse(row.lock_data_json); } catch { lockData = null; }
  injectPairedPeripheral(binding, {
    peripheralUuid: lockMac,
    macColon: mac12ToColon(lockMac),
    addressType: row.address_type || lockData?.addressType || 'public',
    rssi: lockData?.rssi ?? -50,
    localName: lockData?.name || row.lock_alias || '',
  });
  return true;
}

module.exports = {
  ...sdk,
  KeyboardPwdType,
  defaultV3FeatureSet,
  registerKnownLockMacs,
  ensurePairedLock,
  primePairedPeripheral,
  forceRediscoverPairedLock,
  setPairingFastConnect,
  setKeepScanForConnect,
};
