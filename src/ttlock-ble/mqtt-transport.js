'use strict';

/**
 * MQTT broker connection wrapper.
 *
 * Singleton-style: satu transport per server process, dipakai oleh
 * semua komponen yang butuh akses MQTT (sekarang cuma TTLock BLE
 * bridge, di masa depan mungkin notification system juga).
 *
 * Resilient by design:
 *   - Auto-reconnect dengan exponential backoff (handled by mqtt.js lib).
 *   - Topic subscriptions di-replay otomatis setelah reconnect.
 *   - Connection state event-driven supaya UI bisa show real-time status.
 *
 * Konfigurasi datang dari settings.js (DB → env fallback) via
 * applyCredentials(). Boleh di-update saat server jalan; transport akan
 * disconnect & reconnect ke broker baru tanpa restart.
 *
 * Topic schema (lihat docs/ESP32_FIRMWARE.md untuk spec lengkap):
 *
 *   <prefix>/gw/+/status          # LWT retained, "online" / "offline"
 *   <prefix>/gw/+/health          # uptime, free heap, RSSI WiFi (per 60s)
 *   <prefix>/gw/<gwid>/ble/cmd    # server → ESP32: BLE op + session_id
 *   <prefix>/gw/<gwid>/ble/evt    # ESP32 → server: response + event
 *   <prefix>/gw/<gwid>/lock/+/scan # passive BLE advertising detect
 */

const mqtt = require('mqtt');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { isValidLockEventMs } = require('../lock-event-time');

const RECONNECT_PERIOD_MS = 5000;       // mqtt.js handles retry timing
const CONNECT_TIMEOUT_MS = 15000;

/**
 * Normalisasi URL broker — terima berbagai bentuk input dari operator,
 * keluar sebagai URL valid yang mqtt.js bisa parse.
 *
 * Input               → Output
 * -----------------     ----------------------
 * "host:8883"         → "mqtts://host:8883"     (TLS port → mqtts)
 * "host:1883"         → "mqtt://host:1883"      (plain MQTT port)
 * "host"              → "mqtts://host:8883"     (default TLS)
 * "mqtts://host:8883" → unchanged
 * "wss://host:8884/mqtt" → unchanged
 *
 * Tanpa scheme prefix, mqtt.js default ke `mqtt://` (plain TCP). Kalau
 * host adalah TLS-only seperti HiveMQ Cloud (port 8883 mandatory TLS),
 * tanpa prefix → server kirim plain MQTT ke port TLS → broker drop →
 * client liat "connack timeout". Auto-prefix mqtts:// menghindari ini.
 */
function normalizeBrokerUrl(raw) {
  if (!raw) return '';
  const s = raw.trim();
  // Sudah ada scheme valid? terima as-is.
  if (/^(mqtt|mqtts|ws|wss|tcp|tls):\/\//i.test(s)) return s;
  // Strip leading "://" salah ketik (mis. user tulis "://host")
  const stripped = s.replace(/^\/+/, '');
  // Coba tebak port → scheme
  const portMatch = stripped.match(/:(\d+)(?:\/|$)/);
  const port = portMatch ? parseInt(portMatch[1], 10) : null;
  if (port === 8883 || port === 443) return `mqtts://${stripped}`;
  if (port === 1883) return `mqtt://${stripped}`;
  // No explicit port: default ke TLS (production-safe).
  if (!port) return `mqtts://${stripped}:8883`;
  // Unknown port: tetap default ke TLS (lebih aman default fail dengan
  // wrong-scheme daripada accidentally pakai plain credentials).
  return `mqtts://${stripped}`;
}

class MqttTransport extends EventEmitter {
  constructor({ logger = console } = {}) {
    super();
    this.logger = logger;
    this.client = null;
    this.config = null;
    this.connected = false;
    this.connectError = null;
    /** Map<topic, Set<handler(topic, payloadBuf)>> */
    this.handlers = new Map();
    /** Map<topic, qos> — biar bisa replay setelah reconnect */
    this.subscriptions = new Map();
    /** Map<gwid, {status, healthAt, lastHealth}> */
    this.gateways = new Map();
    /** Gateway IDs hidden from UI / gateway picker (decommissioned ESP32). */
    this.hiddenGateways = new Set();
  }

  /** Hide gateways from status list; drops any cached state for them. */
  setHiddenGateways(ids) {
    this.hiddenGateways = new Set((ids || []).filter(Boolean));
    for (const gwid of this.hiddenGateways) {
      this.gateways.delete(gwid);
    }
  }

  _isHiddenGateway(gwid) {
    return this.hiddenGateways.has(gwid);
  }

  isConfigured() {
    return !!(this.config && this.config.url && this.config.username && this.config.password);
  }

  /**
   * Apply broker credentials. Akan disconnect dari broker lama (kalau ada)
   * dan connect ke broker baru. Idempotent kalau config sama dengan yang
   * sebelumnya (skip reconnect untuk hindari flap).
   */
  applyCredentials(creds) {
    const rawUrl = (creds.url || '').trim();
    const normalizedUrl = normalizeBrokerUrl(rawUrl);
    if (rawUrl && normalizedUrl !== rawUrl) {
      this.logger.log(
        `[mqtt] URL "${rawUrl}" di-normalize ke "${normalizedUrl}" ` +
        `(tanpa scheme/prefix → default mqtts:// untuk TLS port)`
      );
    }
    const next = {
      url: normalizedUrl,
      username: (creds.username || '').trim(),
      password: creds.password || '',
      clientIdPrefix: (creds.clientIdPrefix || 'luckey-server').trim(),
      topicPrefix: (creds.topicPrefix || 'luckey').trim().replace(/\/+$/, ''),
    };

    if (this._configEquals(this.config, next)) return;
    this.config = next;

    if (this.client) {
      try { this.client.end(true); } catch (_) {}
      this.client = null;
      this.connected = false;
    }

    if (!this.isConfigured()) {
      this.logger.warn('[mqtt] credentials belum lengkap — tidak connect');
      this._emitState();
      return;
    }

    this._connect();
  }

  _configEquals(a, b) {
    if (!a || !b) return false;
    return (
      a.url === b.url &&
      a.username === b.username &&
      a.password === b.password &&
      a.clientIdPrefix === b.clientIdPrefix &&
      a.topicPrefix === b.topicPrefix
    );
  }

  _connect() {
    const { url, username, password, clientIdPrefix } = this.config;
    // Unique client_id supaya broker tidak kick reconnect kita sendiri
    // (HiveMQ dkk drop koneksi lama kalau client_id sama).
    const clientId =
      `${clientIdPrefix}-${crypto.randomBytes(4).toString('hex')}`;

    this.logger.log(`[mqtt] connecting to ${url} as ${username} (id=${clientId})`);
    this.connectError = null;
    this._emitState();

    const willTopic = `${this.config.topicPrefix}/server/status`;
    this.client = mqtt.connect(url, {
      clientId,
      username,
      password,
      clean: false,                  // persistent session — broker buffers
                                     // missed messages saat kita offline
      reconnectPeriod: RECONNECT_PERIOD_MS,
      connectTimeout: CONNECT_TIMEOUT_MS,
      protocolVersion: 5,
      keepalive: 30,
      will: {
        topic: willTopic,
        payload: Buffer.from(JSON.stringify({
          state: 'offline',
          at: Date.now(),
        })),
        qos: 1,
        retain: true,
      },
    });

    this.client.on('connect', () => {
      this.connected = true;
      this.connectError = null;
      this.logger.log(`[mqtt] connected to ${url}`);

      // Publish online status (offsets the LWT)
      this.client.publish(
        willTopic,
        JSON.stringify({ state: 'online', at: Date.now() }),
        { qos: 1, retain: true }
      );

      // Subscribe ke gateway lifecycle topics (untuk monitoring semua
      // ESP32 yang connect ke broker yang sama).
      const gwStatus = `${this.config.topicPrefix}/gw/+/status`;
      const gwHealth = `${this.config.topicPrefix}/gw/+/health`;
      this._subscribe(gwStatus, 1, this._onGatewayStatus.bind(this));
      this._subscribe(gwHealth, 1, this._onGatewayHealth.bind(this));

      // Replay subscriptions dari sebelum disconnect (Map preserves topics
      // even after .end(); _subscribe will re-issue SUBSCRIBE).
      for (const [topic, qos] of this.subscriptions) {
        if (topic === gwStatus || topic === gwHealth) continue;
        this.client.subscribe(topic, { qos }, (err) => {
          if (err) this.logger.warn(`[mqtt] resubscribe ${topic} failed: ${err.message}`);
        });
      }
      this._emitState();
    });

    this.client.on('reconnect', () => {
      this.logger.log('[mqtt] reconnecting…');
    });

    this.client.on('close', () => {
      if (this.connected) {
        this.connected = false;
        this.logger.warn('[mqtt] disconnected from broker');
        this._emitState();
      }
    });

    this.client.on('error', (err) => {
      this.connectError = err.message;
      this.logger.warn(`[mqtt] error: ${err.message}`);
      this._emitState();
    });

    this.client.on('message', (topic, payload) => {
      // Dispatch ke handler yang match (exact match dulu, lalu wildcard
      // match dengan utility _topicMatches untuk dukung + dan #).
      for (const [pattern, handlers] of this.handlers) {
        if (this._topicMatches(pattern, topic)) {
          for (const h of handlers) {
            try { h(topic, payload); } catch (e) {
              this.logger.warn(`[mqtt] handler error pattern=${pattern}: ${e.message}`);
            }
          }
        }
      }
    });
  }

  /**
   * Subscribe ke pattern (boleh pakai + / # wildcards) dan register handler.
   * Returns unsubscribe function.
   */
  subscribe(topicPattern, handler, { qos = 1 } = {}) {
    return this._subscribe(topicPattern, qos, handler);
  }

  _subscribe(topicPattern, qos, handler) {
    if (!this.handlers.has(topicPattern)) {
      this.handlers.set(topicPattern, new Set());
    }
    this.handlers.get(topicPattern).add(handler);
    this.subscriptions.set(topicPattern, qos);

    if (this.client && this.connected) {
      this.client.subscribe(topicPattern, { qos }, (err) => {
        if (err) this.logger.warn(`[mqtt] subscribe ${topicPattern} failed: ${err.message}`);
      });
    }

    return () => {
      const set = this.handlers.get(topicPattern);
      if (set) {
        set.delete(handler);
        if (set.size === 0) {
          this.handlers.delete(topicPattern);
          this.subscriptions.delete(topicPattern);
          if (this.client && this.connected) {
            this.client.unsubscribe(topicPattern);
          }
        }
      }
    };
  }

  /**
   * Publish ke topic. Default QoS 1 (at-least-once) untuk reliability;
   * panggilan idempoten di sisi receiver via session/correlation id.
   */
  async publish(topic, payload, { qos = 1, retain = false } = {}) {
    if (!this.client || !this.connected) {
      throw new Error('MQTT belum terhubung ke broker');
    }
    const body = Buffer.isBuffer(payload)
      ? payload
      : typeof payload === 'string'
      ? Buffer.from(payload, 'utf8')
      : Buffer.from(JSON.stringify(payload), 'utf8');
    return new Promise((resolve, reject) => {
      this.client.publish(topic, body, { qos, retain }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /**
   * Cek koneksi ke broker dengan ping-style publish ke topic test.
   * Dipakai oleh Settings UI "Test koneksi MQTT" button.
   */
  async testConnection() {
    if (!this.isConfigured()) {
      throw new Error('MQTT credentials belum lengkap (URL/username/password wajib)');
    }
    if (!this.connected) {
      // Force reconnect dengan menunggu sebentar
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (!this.connected) {
        const err = this.connectError
          ? `Gagal connect: ${this.connectError}`
          : 'Belum connect ke broker (cek URL/credentials/network)';
        throw new Error(err);
      }
    }
    const testTopic = `${this.config.topicPrefix}/server/ping`;
    const payload = JSON.stringify({ at: Date.now(), nonce: crypto.randomBytes(4).toString('hex') });
    await this.publish(testTopic, payload, { qos: 1, retain: false });
    return {
      ok: true,
      broker: this.config.url,
      client_id_prefix: this.config.clientIdPrefix,
      topic_prefix: this.config.topicPrefix,
      gateways_seen: this.gateways.size,
    };
  }

  getStatus() {
    return {
      configured: this.isConfigured(),
      connected: this.connected,
      broker: this.config ? this.config.url : null,
      topic_prefix: this.config ? this.config.topicPrefix : null,
      last_error: this.connectError,
      gateways: Array.from(this.gateways.entries())
        .filter(([gwid]) => !this._isHiddenGateway(gwid))
        .map(([gwid, info]) => ({
        gateway_id: gwid,
        status: info.status,
        last_status_at: info.lastStatusAt,
        last_health_at: info.lastHealthAt,
        free_heap: info.lastHealth && info.lastHealth.free_heap,
        wifi_rssi: info.lastHealth && info.lastHealth.wifi_rssi,
        wifi_ip: info.lastHealth && info.lastHealth.wifi_ip,
        eth_ip: info.lastHealth && info.lastHealth.eth_ip,
        link: info.lastHealth && info.lastHealth.link,
        uptime_s: info.lastHealth && info.lastHealth.uptime_s,
        firmware_build: info.lastHealth && info.lastHealth.firmware_build,
        fw_version: info.lastHealth && info.lastHealth.fw_version,
      })),
    };
  }

  topicFor(...segments) {
    if (!this.config) throw new Error('MQTT belum dikonfigurasi');
    return [this.config.topicPrefix, ...segments].join('/');
  }

  /**
   * Lepas bridge dari daftar live. Payload retained kosong menghapus
   * status terakhir di broker, supaya subscribe ulang tidak memunculkan
   * gateway ini lagi. Kalau ESP32 yang sama nanti publish, ia masuk lagi.
   */
  async forgetGateway(gatewayId) {
    const id = String(gatewayId || '').trim();
    if (!id) throw new Error('gateway_id wajib');
    if (!this.client || !this.connected) {
      throw new Error('MQTT belum terhubung ke broker');
    }
    const topic = this.topicFor('gw', id, 'status');
    await this.publish(topic, '', { qos: 1, retain: true });
    this.gateways.delete(id);
  }

  _onGatewayStatus(topic, payload) {
    // <prefix>/gw/<gwid>/status
    const gwid = topic.split('/').slice(-2, -1)[0];
    if (this._isHiddenGateway(gwid)) return;
    let body;
    try { body = JSON.parse(payload.toString('utf8')); } catch { return; }
    const info = this.gateways.get(gwid) || {};
    info.status = body.state || 'unknown';
    const rawAt = body.at != null ? Number(body.at) : Date.now();
    info.lastStatusAt = isValidLockEventMs(rawAt) ? rawAt : Date.now();
    this.gateways.set(gwid, info);
    this.emit('gateway:status', { gateway_id: gwid, ...body });
  }

  _onGatewayHealth(topic, payload) {
    const gwid = topic.split('/').slice(-2, -1)[0];
    if (this._isHiddenGateway(gwid)) return;
    let body;
    try { body = JSON.parse(payload.toString('utf8')); } catch { return; }
    const info = this.gateways.get(gwid) || {};
    info.lastHealth = body;
    const rawAt = body.at != null ? Number(body.at) : Date.now();
    info.lastHealthAt = isValidLockEventMs(rawAt) ? rawAt : Date.now();
    if (!info.status) info.status = 'online'; // health implies online
    this.gateways.set(gwid, info);
    this.emit('gateway:health', { gateway_id: gwid, ...body });
  }

  _emitState() {
    this.emit('state', {
      connected: this.connected,
      configured: this.isConfigured(),
      last_error: this.connectError,
    });
  }

  /** MQTT wildcard topic matching: + = one level, # = zero+ levels at end. */
  _topicMatches(pattern, topic) {
    if (pattern === topic) return true;
    const pParts = pattern.split('/');
    const tParts = topic.split('/');
    for (let i = 0; i < pParts.length; i++) {
      if (pParts[i] === '#') return true;
      if (i >= tParts.length) return false;
      if (pParts[i] === '+') continue;
      if (pParts[i] !== tParts[i]) return false;
    }
    return pParts.length === tParts.length;
  }
}

module.exports = { MqttTransport };
