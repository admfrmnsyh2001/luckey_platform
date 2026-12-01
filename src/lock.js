'use strict';

const crypto = require('node:crypto');

/**
 * Smart lock domain logic on top of TuyaClient.
 *
 * Each method takes a `deviceId` (the Tuya device id). If omitted, the
 * default device id passed to the constructor is used — kept for backwards
 * compatibility with the legacy single-device flow.
 *
 * Scope: cloud-verified custom 7-digit PIN (a.k.a. Tuya "temp-password"),
 * device info / battery read-outs, lock & unlock transaction timestamps
 * (used as "last seen"), and project-level device discovery for the
 * smartlock master data.
 *
 * Note: we deliberately do NOT track the device's online/offline status.
 * Tuya OpenAPI only exposes a stale cloud-cached flag (no real ping), so
 * we rely on the timestamp of the most recent lock/unlock event in the
 * device shadow as the source of truth for "last seen".
 */

// DP codes considered a real lock/unlock "transaction". Anything matching
// this pattern in the device shadow contributes to `last_seen_ms`.
// Covers common Tuya door-lock DPs across firmware revisions:
//   - unlock_password / unlock_fingerprint / unlock_card / unlock_temporary
//     / unlock_dynamic / unlock_app / unlock_key / unlock_request / …
//   - lock_motor_state (motor actually moved)
//   - manual_lock / manual_locked
//   - closed_opened (door reed switch)
//   - door_state / door_opened
const LOCK_EVENT_CODE_RE =
  /^(unlock|lock_motor|manual_lock|closed_opened|door_)/i;

function pickLastLockEventMs(properties) {
  if (!Array.isArray(properties)) return null;
  let last = 0;
  for (const p of properties) {
    if (!p || !p.code || typeof p.time !== 'number') continue;
    if (!LOCK_EVENT_CODE_RE.test(p.code)) continue;
    if (p.time > last) last = p.time;
  }
  return last || null;
}

function pickAesEcb(keyBytesLength) {
  if (keyBytesLength === 16) return 'aes-128-ecb';
  if (keyBytesLength === 24) return 'aes-192-ecb';
  if (keyBytesLength === 32) return 'aes-256-ecb';
  throw new Error(`Invalid AES key length: ${keyBytesLength} bytes`);
}

class LockService {
  constructor(tuya, defaultDeviceId, clientSecret, pinCache = null) {
    this.tuya = tuya;
    this.deviceId = defaultDeviceId || null;
    this.clientSecret = clientSecret;
    this.pinCache = pinCache;
  }

  // PIN policy for Tuya Wi-Fi locks: cloud-verified ticket flow requires
  // exactly 7 digits across all firmware revisions we've tested.
  // Exposed so LockGateway can use a single source of truth instead of
  // hard-coding regexes at the routes layer.
  get pinPolicy() {
    return { min: 7, max: 7, generated: 7 };
  }

  _dev(deviceId) {
    const id = deviceId || this.deviceId;
    if (!id) throw new Error('deviceId is required');
    return id;
  }

  // ----- AES helpers (ECB / PKCS7) -----

  _decryptTicketKey(encryptedHex) {
    const key = Buffer.from(this.clientSecret, 'utf8');
    const algo = pickAesEcb(key.length);
    const decipher = crypto.createDecipheriv(algo, key, null);
    decipher.setAutoPadding(true);
    const decoded = Buffer.from(encryptedHex, 'hex');
    const out = Buffer.concat([decipher.update(decoded), decipher.final()]);
    return out.toString('utf8');
  }

  _encryptPasswordWithTicket(plainPassword, decryptedKeyStr) {
    const key = Buffer.from(decryptedKeyStr, 'utf8');
    const algo = pickAesEcb(key.length);
    const cipher = crypto.createCipheriv(algo, key, null);
    cipher.setAutoPadding(true);
    const out = Buffer.concat([
      cipher.update(plainPassword, 'utf8'),
      cipher.final(),
    ]);
    return out.toString('hex').toUpperCase();
  }

  // ----- multi-path probe (shared with lock-user endpoints) -----

  async _probePaths(candidates) {
    const attempts = [];
    let success = null;
    for (const c of candidates) {
      const startedAt = Date.now();
      try {
        const data = await this.tuya.request({
          method: c.method,
          path: c.path,
          body: c.body,
          query: c.query,
        });
        const ok = data && (data.success !== false) && data.result !== undefined;
        attempts.push({
          id: c.id,
          method: c.method,
          path: c.path,
          ok,
          result: data ? data.result : null,
          duration_ms: Date.now() - startedAt,
          error: null,
          tuya: null,
        });
        if (ok) {
          success = { ...c, result: data.result };
          break;
        }
      } catch (e) {
        attempts.push({
          id: c.id,
          method: c.method,
          path: c.path,
          ok: false,
          result: null,
          duration_ms: Date.now() - startedAt,
          error: e.message,
          tuya: e.tuya || null,
        });
      }
    }
    return { attempts, success };
  }

  // ----- device discovery (cloud project scope) -----

  /**
   * List devices known to the Cloud Project. Tries several Tuya endpoints
   * because naming differs across project types and OpenAPI revisions.
   * Returns `{ devices, attempts, successful_endpoint }`.
   */
  async discoverDevices() {
    const candidates = [
      {
        id: 'iot-03/devices',
        method: 'GET',
        path: '/v1.3/iot-03/devices',
        query: { page_size: 100 },
      },
      {
        id: 'iot-03/devices (v1.0)',
        method: 'GET',
        path: '/v1.0/iot-03/devices',
        query: { page_size: 100 },
      },
      {
        id: 'cloud/thing/device',
        method: 'GET',
        path: '/v2.0/cloud/thing/device',
        query: { page_size: 100, source_type: 'tuyaUser' },
      },
    ];
    const { attempts, success } = await this._probePaths(candidates);
    let devices = [];
    if (success) {
      const r = success.result;
      if (Array.isArray(r)) devices = r;
      else if (r && Array.isArray(r.list)) devices = r.list;
      else if (r && Array.isArray(r.devices)) devices = r.devices;
    }
    return {
      devices,
      successful_endpoint: success ? success.id : null,
      attempts,
    };
  }

  // ----- device info / status -----

  async getDeviceInfo(deviceId) {
    const data = await this.tuya.request({
      method: 'GET',
      path: `/v1.0/iot-03/devices/${this._dev(deviceId)}`,
    });
    return data.result;
  }

  async getDeviceStatus(deviceId) {
    const data = await this.tuya.request({
      method: 'GET',
      path: `/v1.0/iot-03/devices/${this._dev(deviceId)}/status`,
    });
    return data.result || [];
  }

  async getDeviceThing(deviceId) {
    const data = await this.tuya.request({
      method: 'GET',
      path: `/v2.0/cloud/thing/${this._dev(deviceId)}`,
    });
    return data.result || null;
  }

  async getDeviceShadowProperties(deviceId) {
    const data = await this.tuya.request({
      method: 'GET',
      path: `/v2.0/cloud/thing/${this._dev(deviceId)}/shadow/properties`,
    });
    const props = (data.result && data.result.properties) || [];
    return {
      properties: props,
      // "last seen" = the latest lock/unlock transaction we can find in
      // the shadow. We deliberately ignore non-lock DPs (battery, signal,
      // etc.) so the timestamp reflects when the lock was actually USED,
      // not when the device merely reported telemetry to the cloud.
      last_seen_ms: pickLastLockEventMs(props),
    };
  }

  /**
   * One-shot snapshot used by the smartlock list view. Pulls device info
   * (for label + battery DP) and the device shadow (for the freshest
   * lock/unlock transaction timestamp). Returns null fields instead of
   * throwing when a sub-call fails, so the list page can still render
   * rows for partially-reachable devices.
   */
  async getDeviceSnapshot(deviceId) {
    const id = this._dev(deviceId);
    const [infoR, statusR, shadowR] = await Promise.allSettled([
      this.getDeviceInfo(id),
      this.getDeviceStatus(id),
      this.getDeviceShadowProperties(id),
    ]);
    const info = infoR.status === 'fulfilled' ? infoR.value : null;
    const status = statusR.status === 'fulfilled' ? statusR.value : [];
    const shadow = shadowR.status === 'fulfilled' ? shadowR.value : null;
    const battery = (status || []).find(
      (s) => s.code === 'battery_percentage' || s.code === 'residual_electricity'
    );

    return {
      device_id: id,
      info,
      status,
      shadow,
      last_seen_ms: shadow ? shadow.last_seen_ms : null,
      battery: battery ? Number(battery.value) : null,
      error:
        infoR.status === 'rejected'
          ? infoR.reason && infoR.reason.message
          : null,
    };
  }

  // ----- ticket flow (used by createTempPassword) -----

  async _newTicket(deviceId) {
    const data = await this.tuya.request({
      method: 'POST',
      path: `/v1.0/smart-lock/devices/${this._dev(deviceId)}/password-ticket`,
    });
    if (!data.result || !data.result.ticket_id) {
      throw new Error('Tuya did not return a password ticket');
    }
    return data.result;
  }

  // ----- temporary password (PIN) management -----

  async createTempPassword(opts) {
    const {
      deviceId,
      name,
      password,
      effectiveTime,
      invalidTime,
      phone,
      revokePasswordId,
    } = opts;

    let warning = null;
    if (revokePasswordId) {
      try {
        await this.deleteTempPassword(revokePasswordId, deviceId);
      } catch (e) {
        warning = e.message;
      }
    }

    const dev = this._dev(deviceId);
    if (!name) throw new Error('PIN name is required');
    if (!/^\d{7}$/.test(password)) {
      throw new Error('Wi-Fi lock PIN must be exactly 7 digits');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const eff = effectiveTime || nowSec;
    const inv = invalidTime || nowSec + 24 * 3600;
    if (inv <= eff) {
      throw new Error('invalid_time must be greater than effective_time');
    }

    const ticket = await this._newTicket(dev);
    const decryptedKey = this._decryptTicketKey(ticket.ticket_key);
    const encryptedPwd = this._encryptPasswordWithTicket(
      password,
      decryptedKey
    );

    const body = {
      name,
      password: encryptedPwd,
      password_type: 'ticket',
      ticket_id: ticket.ticket_id,
      effective_time: eff,
      invalid_time: inv,
    };
    if (phone) body.phone = phone;

    const data = await this.tuya.request({
      method: 'POST',
      path: `/v1.0/devices/${dev}/door-lock/temp-password`,
      body,
    });
    const result = data.result;

    if (this.pinCache && result && result.id) {
      this.pinCache.set(result.id, {
        password,
        name,
        device_id: dev,
      });
    }

    const out = { ...result, device_id: dev };
    if (warning) out.warning = warning;
    return out;
  }

  async listTempPasswords({ deviceId, valid = true } = {}) {
    const data = await this.tuya.request({
      method: 'GET',
      path: `/v1.0/devices/${this._dev(deviceId)}/door-lock/temp-passwords`,
      query: { valid: valid ? 'true' : 'false' },
    });
    const r = data.result;
    let list;
    if (Array.isArray(r)) list = r;
    else if (r && Array.isArray(r.passwords)) list = r.passwords;
    else if (r && Array.isArray(r.list)) list = r.list;
    else list = [];
    return this.pinCache ? this.pinCache.enrich(list) : list;
  }

  async deleteTempPassword(passwordId, deviceId) {
    if (!passwordId) throw new Error('passwordId is required');
    const data = await this.tuya.request({
      method: 'DELETE',
      path: `/v1.0/devices/${this._dev(deviceId)}/door-lock/temp-passwords/${passwordId}`,
    });
    const ok = data.result === true;
    if (ok && this.pinCache) this.pinCache.delete(passwordId);
    return ok;
  }

  // ----- lock members & on-device credential enrollment -----

  async listLockUsers(deviceId) {
    const dev = this._dev(deviceId);
    const candidates = [
      {
        id: 'door-lock/users',
        method: 'GET',
        path: `/v1.0/devices/${dev}/door-lock/users`,
      },
      {
        id: 'door-lock/users (v1.1)',
        method: 'GET',
        path: `/v1.1/devices/${dev}/door-lock/users`,
      },
      {
        id: 'smart-lock/users',
        method: 'GET',
        path: `/v1.0/smart-lock/devices/${dev}/users`,
      },
      {
        id: 'smart-lock/users (v1.1)',
        method: 'GET',
        path: `/v1.1/smart-lock/devices/${dev}/users`,
      },
      {
        id: 'iot-03/devices/users',
        method: 'GET',
        path: `/v1.0/iot-03/devices/${dev}/users`,
      },
    ];
    const { attempts, success } = await this._probePaths(candidates);

    let users = [];
    if (success) {
      const r = success.result;
      if (Array.isArray(r)) users = r;
      else if (r && Array.isArray(r.users)) users = r.users;
      else if (r && Array.isArray(r.list)) users = r.list;
    }
    return {
      users,
      successful_endpoint: success ? success.id : null,
      attempts,
    };
  }

  async createLockUser(opts = {}) {
    const { deviceId, name, phone, userType = 0, scheduleType = 0 } = opts;
    const dev = this._dev(deviceId);
    if (!name || !String(name).trim()) {
      throw new Error('name is required');
    }
    const body = {
      user_type: userType,
      user_name: String(name).trim(),
      schedule_type: scheduleType,
    };
    if (phone) body.phone = String(phone);

    const candidates = [
      {
        id: 'door-lock/user (singular)',
        method: 'POST',
        path: `/v1.0/devices/${dev}/door-lock/user`,
        body,
      },
      {
        id: 'door-lock/users',
        method: 'POST',
        path: `/v1.0/devices/${dev}/door-lock/users`,
        body,
      },
      {
        id: 'smart-lock/users',
        method: 'POST',
        path: `/v1.0/smart-lock/devices/${dev}/users`,
        body,
      },
    ];
    const { attempts, success } = await this._probePaths(candidates);
    return {
      ok: !!success,
      result: success ? success.result : null,
      successful_endpoint: success ? success.id : null,
      attempts,
    };
  }

  async deleteLockUser(userId, deviceId) {
    if (!userId) throw new Error('userId is required');
    const dev = this._dev(deviceId);
    const candidates = [
      {
        id: 'door-lock/users/{id}',
        method: 'DELETE',
        path: `/v1.0/devices/${dev}/door-lock/users/${userId}`,
      },
      {
        id: 'smart-lock/users/{id}',
        method: 'DELETE',
        path: `/v1.0/smart-lock/devices/${dev}/users/${userId}`,
      },
    ];
    const { attempts, success } = await this._probePaths(candidates);
    return {
      ok: !!success,
      successful_endpoint: success ? success.id : null,
      attempts,
    };
  }

  async triggerCredentialEnrollment(userId, type, opts = {}) {
    if (!userId) throw new Error('userId is required');
    const allowed = ['fingerprint', 'password', 'card'];
    if (!allowed.includes(type)) {
      throw new Error(`type must be one of ${allowed.join(', ')}`);
    }
    const dev = this._dev(opts.deviceId);
    const name = opts.name && String(opts.name).trim()
      || `${type}-${new Date().toISOString().slice(0, 16)}`;
    const scheduleType = opts.scheduleType ?? 0;

    const bodyA = {
      [`${type}_name`]: name,
      name,
      schedule_type: scheduleType,
    };
    const bodyEntry = {
      type,
      [`${type}_name`]: name,
      name,
      user_id: String(userId),
      schedule_type: scheduleType,
    };

    const candidates = [
      {
        id: `door-lock/{uid}/${type}`,
        method: 'POST',
        path: `/v1.0/devices/${dev}/door-lock/${userId}/${type}`,
        body: bodyA,
      },
      {
        id: `door-lock/users/{uid}/${type}s`,
        method: 'POST',
        path: `/v1.0/devices/${dev}/door-lock/users/${userId}/${type}s`,
        body: bodyA,
      },
      {
        id: `smart-lock/users/{uid}/${type}s`,
        method: 'POST',
        path: `/v1.0/smart-lock/devices/${dev}/users/${userId}/${type}s`,
        body: bodyA,
      },
      {
        id: `door-lock/actions/entry`,
        method: 'POST',
        path: `/v1.0/devices/${dev}/door-lock/actions/entry`,
        body: bodyEntry,
      },
    ];
    const { attempts, success } = await this._probePaths(candidates);
    return {
      ok: !!success,
      successful_endpoint: success ? success.id : null,
      type,
      user_id: String(userId),
      name,
      attempts,
    };
  }
}

module.exports = { LockService };
