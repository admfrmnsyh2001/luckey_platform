'use strict';

/**
 * NobleMqttBridge — in-process WS server yang mem-bridge ttlock-sdk-js
 * (yang bicara dengan kind3r WebSocket protocol) ke MQTT broker.
 *
 * Tujuan: ttlock-sdk-js bisa dipakai unmodified dengan
 * `scannerType: 'noble-websocket'` → connect ke ws://127.0.0.1:<port>/noble
 * → bridge ini tunneling semua command/event ke MQTT topic → ESP32-S3
 * subscribe, eksekusi BLE, publish reply, bridge forward balik ke WS.
 *
 * Protocol kind3r (kita preserve apa adanya, lihat:
 * https://github.com/abandonware/noble/blob/master/lib/websocket/bindings.js):
 *
 *   Client (SDK) → Server (gateway):
 *     {action: 'auth', response: '...'}
 *     {action: 'startScanning', serviceUuids: [...], allowDuplicates: bool}
 *     {action: 'stopScanning'}
 *     {action: 'connect', peripheralUuid: '...'}
 *     {action: 'disconnect', peripheralUuid: '...'}
 *     {action: 'discoverServices', peripheralUuid: '...', uuids: [...]}
 *     {action: 'discoverCharacteristics', peripheralUuid: '...', serviceUuid: '...', characteristicUuids: [...]}
 *     {action: 'read'|'write'|'notify'|'broadcast', ...}
 *
 *   Server (gateway) → Client (SDK):
 *     {type: 'auth', challenge: '<32 hex>'}            ← auth challenge
 *     {type: 'stateChange', state: 'poweredOn'}
 *     {type: 'discover', peripheralUuid, address, ...} ← BLE scan result
 *     {type: 'connect', peripheralUuid}
 *     {type: 'read', peripheralUuid, ..., data: '<hex>'}
 *     {type: 'notify', peripheralUuid, ...}
 *
 * Bridge wrap setiap pesan ini ke dalam MQTT payload dengan tambahan
 * `session_id` (UUID per WS connection) supaya ESP32 tahu reply
 * ke session mana di antara banyak server / banyak request.
 *
 * MQTT topic (di bawah <prefix>/):
 *
 *   gw/<gwid>/ble/cmd  ← bridge publishes (server-originated commands)
 *                        payload: {session_id, ts, ...kind3rCommand}
 *
 *   gw/<gwid>/ble/evt  ← bridge subscribes (ESP32 responses & events)
 *                        payload: {session_id, ts, ...kind3rEvent}
 *
 * Bridge routes incoming evt by session_id → matching WS client.
 *
 * NOTE STATUS IMPLEMENTASI:
 * Phase 1: skeleton lengkap dengan WS server, session management,
 * MQTT subscribe & dispatch. Belum diuji end-to-end karena butuh
 * ESP32 firmware yang implements kind3r protocol over MQTT. Operator
 * akan flash firmware di Phase 1b lalu test handshake.
 *
 * Phase 2: tambah AES challenge-response auth (mirror kind3r exactly),
 * keepalive ping, multi-gateway routing (kalau ada > 1 ESP32, pick
 * yang RSSI-nya paling kuat ke lock target).
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const { EventEmitter } = require('node:events');

const DEFAULT_LISTEN_HOST = '127.0.0.1';   // localhost only — bridge tidak public
const DEFAULT_LISTEN_PORT = 0;             // 0 = OS pick free port

class NobleMqttBridge extends EventEmitter {
  constructor({ transport, gatewayId = 'auto', logger = console } = {}) {
    super();
    this.transport = transport;
    this.gatewayId = gatewayId;
    this.logger = logger;
    this.server = null;
    this.wss = null;
    this.boundPort = null;
    /** Map<session_id, { ws, gatewayId, createdAt }> */
    this.sessions = new Map();
    this.unsubscribe = null;
  }

  async start({ host = DEFAULT_LISTEN_HOST, port = DEFAULT_LISTEN_PORT } = {}) {
    if (this.server) return this.getEndpoint();

    this.server = http.createServer();
    this.wss = new WebSocketServer({ server: this.server, path: '/noble' });

    this.wss.on('connection', (ws, req) => this._onWsConnection(ws, req));
    this.wss.on('error', (err) => {
      this.logger.warn(`[ble-bridge] WS server error: ${err.message}`);
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.boundPort = this.server.address().port;
        this.logger.log(
          `[ble-bridge] listening on ws://${host}:${this.boundPort}/noble ` +
          `(gateway_id="${this.gatewayId}")`
        );
        resolve();
      });
    });

    // Subscribe ke evt topic dari SEMUA ESP32 gateway (`+` wildcard).
    // Dispatch berdasar session_id di payload.
    const evtPattern = this.transport.topicFor('gw', '+', 'ble', 'evt');
    this.unsubscribe = this.transport.subscribe(evtPattern, (topic, payload) => {
      this._onMqttEvt(topic, payload);
    }, { qos: 1 });

    return this.getEndpoint();
  }

  async stop() {
    if (this.unsubscribe) { this.unsubscribe(); this.unsubscribe = null; }
    if (this.wss) {
      for (const ws of this.wss.clients) {
        try { ws.close(); } catch (_) {}
      }
      await new Promise((r) => this.wss.close(r));
      this.wss = null;
    }
    if (this.server) {
      await new Promise((r) => this.server.close(r));
      this.server = null;
    }
    this.sessions.clear();
    this.boundPort = null;
  }

  getEndpoint() {
    if (!this.boundPort) return null;
    return {
      host: '127.0.0.1',
      port: this.boundPort,
      url: `ws://127.0.0.1:${this.boundPort}/noble`,
    };
  }

  _onWsConnection(ws, req) {
    const sessionId = crypto.randomUUID();
    // For Phase 1: gateway_id ditentukan saat construct bridge. Phase 2
    // akan dynamic — bridge tanya MQTT broker daftar gateway online lalu
    // pilih satu berdasar locking strategy.
    const gatewayId = this._pickGatewayId();
    this.sessions.set(sessionId, { ws, gatewayId, createdAt: Date.now() });
    this.logger.log(
      `[ble-bridge] new session ${sessionId.slice(0, 8)} → gateway "${gatewayId}" ` +
      `(from ${req.socket.remoteAddress})`
    );

    // Kind3r protocol opens dengan challenge dari server. Untuk Phase 1
    // skip auth (single-tenant, localhost only); langsung kirim state
    // "poweredOn" supaya SDK lanjut ke startScanning.
    this._sendToWs(ws, { type: 'stateChange', state: 'poweredOn' });

    ws.on('message', (raw) => this._onWsMessage(sessionId, raw));
    ws.on('close', () => {
      this.sessions.delete(sessionId);
      this.logger.log(`[ble-bridge] session ${sessionId.slice(0, 8)} closed`);
    });
    ws.on('error', (err) => {
      this.logger.warn(`[ble-bridge] session ${sessionId.slice(0, 8)} error: ${err.message}`);
    });
  }

  async _onWsMessage(sessionId, raw) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    let command;
    try { command = JSON.parse(raw.toString('utf8')); }
    catch (e) {
      this.logger.warn(`[ble-bridge] invalid JSON from SDK: ${e.message}`);
      return;
    }

    // Skip auth message — kita bypass di Phase 1.
    if (command.action === 'auth') return;

    // Route per-command — _withGatewayPicker() can target the lock's gateway.
    const gatewayId = this._pickGatewayId();
    session.gatewayId = gatewayId;
    const topic = this.transport.topicFor('gw', gatewayId, 'ble', 'cmd');
    const wrapped = {
      session_id: sessionId,
      ts: Date.now(),
      ...command,
    };
    try {
      await this.transport.publish(topic, wrapped, { qos: 1 });
    } catch (e) {
      this.logger.warn(
        `[ble-bridge] failed publish to ${topic}: ${e.message}. ` +
        `Closing session ${sessionId.slice(0, 8)}.`
      );
      try { session.ws.close(); } catch (_) {}
      this.sessions.delete(sessionId);
    }
  }

  _onMqttEvt(topic, payload) {
    let evt;
    try { evt = JSON.parse(payload.toString('utf8')); }
    catch (e) {
      this.logger.warn(`[ble-bridge] invalid JSON from MQTT ${topic}: ${e.message}`);
      return;
    }
    // Scan results (discover) bersifat broadcast, BUKAN request-response.
    // ESP32 menandai tiap discover dengan session_id = command terakhir yang
    // ia terima, yang terus bergeser (health, operasi lock lain, scan
    // konkuren). Routing discover by session_id → mayoritas hasil scan
    // ke-drop ("lock tidak terlihat" padahal iklan BLE jelas masuk).
    // Forward discover ke SEMUA WS session yang menarget gateway pengirim
    // (di-parse dari topic), abaikan session_id-nya.
    if (evt.type === 'discover') {
      const gwId = this._gatewayFromTopic(topic);
      const { session_id: _s, ts: _t, ...kind3rEvent } = evt;
      let delivered = 0;
      for (const session of this.sessions.values()) {
        if (!gwId || session.gatewayId === gwId) {
          this._sendToWs(session.ws, kind3rEvent);
          delivered++;
        }
      }
      if (delivered === 0) this.emit('broadcast', evt);
      return;
    }

    const sessionId = evt.session_id;
    if (!sessionId) {
      // Broadcast event (e.g. passive scan result not tied to a session)
      // — emit ke listener internal, jangan forward ke WS.
      this.emit('broadcast', evt);
      return;
    }
    const session = this.sessions.get(sessionId);
    if (!session) return; // session sudah closed, drop
    const { session_id: _ignored, ts: _ignored2, ...kind3rEvent } = evt;
    this._sendToWs(session.ws, kind3rEvent);
  }

  /** Ekstrak gateway_id dari topic "luckey/gw/<gatewayId>/ble/evt". */
  _gatewayFromTopic(topic) {
    const parts = String(topic).split('/');
    const i = parts.indexOf('gw');
    return i >= 0 && parts[i + 1] ? parts[i + 1] : null;
  }

  _sendToWs(ws, message) {
    if (ws.readyState !== ws.OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch (e) {
      this.logger.warn(`[ble-bridge] send to WS failed: ${e.message}`);
    }
  }

  /**
   * Pilih gateway_id untuk session baru. Phase 1 strategy:
   *   - Kalau gatewayId di-set di constructor (selain 'auto') → pakai itu
   *   - Else → pakai gateway online pertama yang ada di status MQTT
   *   - Else → fallback 'unknown' (publish ke topic yang mungkin tidak ada subscriber;
   *           ESP32 tidak akan reply, SDK timeout)
   */
  _pickGatewayId() {
    if (this.gatewayId && this.gatewayId !== 'auto') return this.gatewayId;
    const status = this.transport.getStatus();
    const online = (status.gateways || []).filter((g) => g.status === 'online');
    if (online.length > 0) return online[0].gateway_id;
    return 'unknown';
  }
}

module.exports = { NobleMqttBridge };
