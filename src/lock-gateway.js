'use strict';

const crypto = require('node:crypto');

/**
 * LockGateway — thin dispatcher di atas `LockService` (Tuya) dan
 * `TTLockClient`. Tujuannya: routes layer cukup tahu device_id, tidak
 * perlu branching per platform. Gateway baca kolom `smartlocks.platform`
 * di SQLite, lalu dispatch ke client yang tepat.
 *
 * Kontrak method (semua shape return seragam supaya routes bebas
 * dari per-platform conditional):
 *
 *   getDeviceSnapshot(deviceId)
 *     → { device_id, platform, info, status, last_seen_ms, battery, error }
 *
 *   discoverDevices(platform)
 *     → { devices: [{ id, name, platform, ... }], successful_endpoint, attempts }
 *
 *   createTempPassword({ deviceId, name, password, effectiveTime, invalidTime })
 *     → { id, device_id, platform }
 *
 *   deleteTempPassword(passwordId, deviceId) → boolean
 *
 *   listTempPasswords({ deviceId, valid }) → [{ id, name, password, ... }]
 *
 * Catatan:
 *   - Time unit `effectiveTime` / `invalidTime` = Unix DETIK (sama
 *     dengan Tuya); konversi ke milidetik untuk TTLock dilakukan di
 *     dalam TTLockClient.
 *   - `deviceId` untuk Tuya = device UUID; untuk TTLock = numeric lockId
 *     (di-store sebagai string di DB).
 */

const SUPPORTED = new Set(['tuya', 'ttlock', 'ttlock-ble-mqtt']);

function platformDisplayName(platform) {
  switch ((platform || '').toLowerCase()) {
    case 'tuya': return 'Tuya';
    case 'ttlock': return 'TTLock';
    case 'ttlock-ble-mqtt': return 'Simplo Bridge';
    default: return platform || '?';
  }
}

class LockGateway {
  constructor({ store, tuyaLock, ttlock, ttlockBle }) {
    if (!store) throw new Error('LockGateway: store is required');
    this.store = store;
    this.tuyaLock = tuyaLock || null;
    this.ttlock = ttlock || null;
    this.ttlockBle = ttlockBle || null;
  }

  /** Resolve platform string untuk deviceId tertentu. */
  resolvePlatform(deviceId) {
    if (!deviceId) return null;
    const row = this.store.getSmartlock(deviceId);
    if (!row) {
      const e = new Error(`Smartlock "${deviceId}" belum terdaftar`);
      e.status = 404;
      throw e;
    }
    const p = (row.platform || 'tuya').toLowerCase();
    if (!SUPPORTED.has(p)) {
      const e = new Error(`Platform "${p}" tidak didukung`);
      e.status = 400;
      throw e;
    }
    return p;
  }

  /** Pilih client untuk platform. */
  clientFor(platform) {
    const p = (platform || 'tuya').toLowerCase();
    if (!SUPPORTED.has(p)) {
      const e = new Error(`Platform "${p}" tidak didukung`);
      e.status = 400;
      throw e;
    }
    if (p === 'tuya') {
      if (!this.tuyaLock) {
        const e = new Error('Tuya client belum di-init');
        e.status = 500;
        throw e;
      }
      return { platform: 'tuya', client: this.tuyaLock };
    }
    if (p === 'ttlock') {
      if (!this.ttlock) {
        const e = new Error('TTLock client belum di-init');
        e.status = 500;
        throw e;
      }
      return { platform: 'ttlock', client: this.ttlock };
    }
    if (p === 'ttlock-ble-mqtt') {
      if (!this.ttlockBle) {
        const e = new Error(
          'Simplo Bridge client belum di-init. Pastikan MQTT broker ' +
          'dikonfigurasi (Settings → MQTT Broker) lalu restart server.'
        );
        e.status = 500;
        throw e;
      }
      return { platform: 'ttlock-ble-mqtt', client: this.ttlockBle };
    }
    // unreachable (SUPPORTED guard above)
    return null;
  }

  clientForDevice(deviceId) {
    return this.clientFor(this.resolvePlatform(deviceId));
  }

  // ============================================================
  // Domain methods
  // ============================================================

  async getDeviceSnapshot(deviceId, opts = {}) {
    const { platform, client } = this.clientForDevice(deviceId);
    const snap = await client.getDeviceSnapshot(deviceId, opts);
    return { ...snap, platform: snap.platform || platform };
  }

  async batchCreateTempPasswords({ deviceId, passwords, priority = 'gate' } = {}) {
    const { platform, client } = this.clientForDevice(deviceId);
    if (typeof client.batchCreateTempPasswords !== 'function') {
      const results = [];
      for (const item of passwords || []) {
        const r = await client.createTempPassword({
          deviceId,
          password: item.password,
          effectiveTime: item.effectiveTime,
          invalidTime: item.invalidTime,
          revokePasswordId: item.revokePasswordId,
          priority,
        });
        results.push({ rental_id: item.rental_id, ...r });
      }
      return results;
    }
    const results = await client.batchCreateTempPasswords({
      deviceId,
      passwords,
      priority,
    });
    return results.map((r) => ({ ...r, platform: r.platform || platform }));
  }

  async discoverDevices(platform = 'tuya') {
    const { client } = this.clientFor(platform);
    const res = await client.discoverDevices();
    // Tambahkan platform marker di setiap device kalau belum ada.
    const devices = (res.devices || []).map((d) => ({
      ...d,
      platform: d.platform || platform,
    }));
    return { ...res, platform, devices };
  }

  async createTempPassword({
    deviceId,
    name,
    password,
    effectiveTime,
    invalidTime,
    phone, // hanya dipakai Tuya (sengaja di-drop di sana juga)
    revokePasswordId,
    extraPinsToPurge,
    priority = 'room',
    replaceExisting,
  }) {
    const { platform, client } = this.clientForDevice(deviceId);
    const result = await client.createTempPassword({
      deviceId,
      name,
      password,
      effectiveTime,
      invalidTime,
      phone,
      revokePasswordId,
      extraPinsToPurge,
      priority,
      replaceExisting,
    });
    return { ...result, platform: result.platform || platform };
  }

  async deleteTempPassword(passwordId, deviceId) {
    const { client } = this.clientForDevice(deviceId);
    return client.deleteTempPassword(passwordId, deviceId);
  }

  /**
   * Hapus satu PIN tanpa mengganggu PIN lain di device yang sama.
   * Tuya / TTLock cloud sudah per-ID; Simplo Bridge pakai deletePassCode.
   */
  async deleteSingleTempPassword(passwordId, deviceId, { priority = 'room' } = {}) {
    const { client } = this.clientForDevice(deviceId);
    if (typeof client.deleteSingleTempPassword === 'function') {
      return client.deleteSingleTempPassword(passwordId, deviceId, { priority });
    }
    return client.deleteTempPassword(passwordId, deviceId);
  }

  async listTempPasswords({ deviceId, valid = true, refresh = false, priority = 'gate' } = {}) {
    const { client } = this.clientForDevice(deviceId);
    if (typeof client.listTempPasswords === 'function') {
      return client.listTempPasswords({ deviceId, valid, refresh, priority });
    }
    return [];
  }

  /**
   * Bandingkan & selaraskan PIN tamu di reader gerbang dengan daftar expected (satu sesi BLE).
   */
  async reconcileGateDevice(deviceId, opts = {}) {
    const { client } = this.clientForDevice(deviceId);
    if (typeof client.reconcileGuestPassCodes === 'function') {
      return client.reconcileGuestPassCodes(deviceId, opts);
    }
    const e = new Error('Platform lock ini belum support rekonsiliasi PIN gerbang via BLE');
    e.status = 501;
    throw e;
  }

  /**
   * Hapus beberapa PIN dari reader gerbang dalam satu sesi BLE (cabut sewa / orphan).
   */
  async purgeGatePins(deviceId, pins, opts = {}) {
    const { client } = this.clientForDevice(deviceId);
    if (typeof client.purgeGuestPassCodes === 'function') {
      return client.purgeGuestPassCodes(deviceId, { pins, ...opts });
    }
    const purged = [];
    const failed = [];
    for (const pin of pins || []) {
      try {
        await this.deleteSingleTempPassword(`ble:${pin}`, deviceId, {
          priority: opts.priority || 'gate',
        });
        purged.push(String(pin));
      } catch (e) {
        failed.push({ pin: String(pin), error: e.message });
      }
    }
    return { device_id: String(deviceId), purged, failed };
  }

  /**
   * Diagnostic info untuk smartlock — connectivity, RSSI, recommendation.
   * Tuya tidak punya konsep gateway-via-BLE, jadi return shape
   * lebih simple (cuma snapshot + flag platform).
   */
  async diagnose(deviceId) {
    const { platform, client } = this.clientForDevice(deviceId);
    if (typeof client.diagnose === 'function') {
      const d = await client.diagnose(deviceId);
      return { platform, ...d };
    }
    // Fallback untuk client tanpa diagnose dedicated (Tuya): kembalikan
    // snapshot biasa supaya UI tetap punya info berguna.
    try {
      const snap = await client.getDeviceSnapshot(deviceId);
      return {
        platform,
        ok: true,
        reachable: snap.last_seen_ms != null,
        battery: snap.battery,
        last_seen_ms: snap.last_seen_ms,
        recommendation: `Platform ${platform} tidak expose gateway diagnostics; cek "Lapor terakhir" untuk indikasi reachability.`,
      };
    } catch (e) {
      return {
        platform,
        ok: false,
        reachable: false,
        recommendation: `Gagal cek status: ${e.message}`,
      };
    }
  }

  /**
   * Simplo Bridge only — admin keyboard PIN & remote unlock controls.
   */
  _clientForSimplo(deviceId) {
    const { platform, client } = this.clientForDevice(deviceId);
    if (platform !== 'ttlock-ble-mqtt') {
      const e = new Error('Fitur ini hanya tersedia untuk smartlock Simplo Bridge');
      e.status = 400;
      throw e;
    }
    return client;
  }

  async getSimploAdminPin(deviceId, { refresh = false } = {}) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.getAdminPasscodeInfo !== 'function') {
      throw new Error('Client Simplo Bridge belum support admin PIN');
    }
    return client.getAdminPasscodeInfo(deviceId, { refresh });
  }

  async setSimploAdminPin(deviceId, passcode) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.setAdminPasscode !== 'function') {
      throw new Error('Client Simplo Bridge belum support set admin PIN');
    }
    return client.setAdminPasscode(deviceId, passcode);
  }

  async setSimploRemoteUnlockEnabled(deviceId, enabled) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.setRemoteUnlockEnabled !== 'function') {
      throw new Error('Client Simplo Bridge belum support remote unlock setting');
    }
    return client.setRemoteUnlockEnabled(deviceId, enabled);
  }

  async simploRemoteUnlock(deviceId) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.remoteUnlock !== 'function') {
      throw new Error('Client Simplo Bridge belum support remote unlock');
    }
    return client.remoteUnlock(deviceId);
  }

  /** Baca operation log mentah dari lock (diagnostik, tanpa impor). */
  async readSimploOperationLog(deviceId, opts = {}) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.getOperationLog !== 'function') {
      throw new Error('Client Simplo Bridge belum support baca operation log');
    }
    return client.getOperationLog(deviceId, opts);
  }

  /** Diagnostik: baca sequence operation log tertentu apa adanya. */
  async probeSimploOperationLogSeq(deviceId, sequences) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.probeOperationLogSeq !== 'function') {
      throw new Error('Client Simplo Bridge belum support probe operation log');
    }
    return client.probeOperationLogSeq(deviceId, sequences);
  }

  /** Reset sistem keyboard password lock (termasuk daftar PIN-terhapus). */
  async resetSimploKeyboardPasswords(deviceId) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.resetKeyboardPasswords !== 'function') {
      throw new Error('Client Simplo Bridge belum support reset PIN keypad');
    }
    return client.resetKeyboardPasswords(deviceId);
  }

  /** Set ulang RTC lock ke WIB supaya timestamp operation log akurat. */
  async syncSimploClock(deviceId) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.syncLockClock !== 'function') {
      throw new Error('Client Simplo Bridge belum support sync clock');
    }
    return client.syncLockClock(deviceId);
  }

  /**
   * Factory-reset lock Simplo Bridge via ESP32 sebelum unbind dari Luckey.
   */
  async resetSimploLock(deviceId) {
    const client = this._clientForSimplo(deviceId);
    if (typeof client.resetLock !== 'function') {
      throw new Error('Client Simplo Bridge belum support reset lock');
    }
    return client.resetLock(deviceId);
  }

  /** Remote open — dispatch per platform (Simplo Bridge / TTLock Cloud). */
  async remoteUnlock(deviceId) {
    const { platform, client } = this.clientForDevice(deviceId);
    if (platform === 'ttlock-ble-mqtt') {
      return this.simploRemoteUnlock(deviceId);
    }
    if (platform === 'ttlock') {
      if (typeof client.remoteUnlock !== 'function') {
        throw new Error('TTLock client belum support remote unlock');
      }
      return client.remoteUnlock(deviceId);
    }
    const e = new Error(
      'Remote open belum didukung untuk lock Tuya. Gunakan lock TTLock atau Simplo Bridge.'
    );
    e.status = 501;
    throw e;
  }

  // ============================================================
  // PIN policy helpers
  // ============================================================

  /**
   * Get the PIN policy for the given device/platform.
   *
   *   { min: number, max: number, generated: number }
   *
   * - Tuya: { min:7, max:7, generated:7 } (cloud ticket flow needs exactly 7)
   * - TTLock: { min:4, max:6, generated:6 } (firmware-safe range)
   *
   * Accepts either a deviceId (resolved via store) or a platform string.
   */
  getPinPolicy(deviceIdOrPlatform) {
    const isPlatform =
      typeof deviceIdOrPlatform === 'string' &&
      SUPPORTED.has(deviceIdOrPlatform.toLowerCase());
    const { client, platform } = isPlatform
      ? this.clientFor(deviceIdOrPlatform)
      : this.clientForDevice(deviceIdOrPlatform);
    // Fallback per-platform: Tuya butuh tepat 7 digit, TTLock 4-6 digit
    // (cloud & BLE sama-sama firmware constraint).
    const fallback =
      platform === 'tuya'
        ? { min: 7, max: 7, generated: 7 }
        : { min: 4, max: 6, generated: 6 };
    const policy = client.pinPolicy || fallback;
    return { platform, ...policy };
  }

  /**
   * Generate a random PIN of the right length for the given device.
   * Uses crypto for unbiased random digits.
   */
  generatePin(deviceIdOrPlatform) {
    const policy = this.getPinPolicy(deviceIdOrPlatform);
    const len = policy.generated;
    const max = 10 ** len;
    const n = crypto.randomInt(0, max);
    return String(n).padStart(len, '0');
  }
}

module.exports = { LockGateway, SUPPORTED_PLATFORMS: Array.from(SUPPORTED), platformDisplayName };
