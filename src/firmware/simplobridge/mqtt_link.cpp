#include "mqtt_link.h"
#include "config.h"
#include "config_store.h"
#include <memory>

MqttLink* MqttLink::s_instance = nullptr;

void MqttLink::begin() {
  const RuntimeConfig& cfg = ConfigStore::get();
  s_instance = this;
  _topicPrefix = cfg.topicPrefix;
  _gwId = cfg.gatewayId;
  _bootMs = millis();

  // BIG MQTT buffer — BLE write packets bisa 512 bytes + JSON overhead.
  // Default 256 terlalu kecil; PubSubClient akan silently drop publish.
  _client.setBufferSize(4096);
  // GAP connect NimBLE memblokir loop() sampai 30s per attempt (window wake
  // lock deep-sleep), dan satu op bisa memakai beberapa attempt berurutan.
  // Selama itu _client.loop() tidak jalan → PINGRESP tidak terbaca. Dengan
  // keepalive 30s PubSubClient men-declare CONNECTION_TIMEOUT sendiri lalu
  // stop() → broker fire LWT "offline" padahal ESP32 sehat & sedang kerja.
  // 90s memberi budget jauh di atas worst-case blocking BLE.
  _client.setKeepAlive(90);
  _client.setSocketTimeout(15);
  _client.setServer(cfg.mqttHost.c_str(), cfg.mqttPort);
  _client.setCallback(&MqttLink::s_mqttCallback);

  // TLS ke Mosquitto self-signed @ IP. mbedTLS ESP32 gagal verify cert
  // (leaf pin + IP hostname). setInsecure = skip verify, traffic tetap encrypted.
  _wifiTls.setInsecure();
  Serial.printf("[mqtt] TLS v3 — encrypted, broker=%s:%u\n",
                cfg.mqttHost.c_str(), (unsigned)cfg.mqttPort);

  connectWifi();
  connectMqtt();
}

void MqttLink::connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;

  const RuntimeConfig& cfg = ConfigStore::get();
  Serial.printf("[wifi] connecting to '%s'...\n", cfg.wifiSsid.c_str());
  WiFi.mode(WIFI_STA);
  WiFi.setHostname(("luckey-gw-" + cfg.gatewayId).c_str());

  // CRITICAL: WiFi modem-sleep HARUS enabled saat BLE juga aktif —
  // WiFi & BLE share 2.4 GHz radio di ESP32, modem sleep adalah
  // mekanisme time-sharing. Setting WIFI_PS_NONE (false) saat BLE
  // running akan ABORT dengan "Should enable WiFi modem sleep when
  // both WiFi and Bluetooth are enabled!".
  //
  // Pakai WIFI_PS_MIN_MODEM (minimum sleep, BLE-compatible) untuk
  // minimize latency. Default ESP-IDF juga MIN_MODEM jadi sebenarnya
  // tidak perlu set explicit, tapi kita set untuk dokumentasi intent.
  WiFi.setSleep(WIFI_PS_MIN_MODEM);

  // Enable auto-reconnect supaya WiFi stack handle reconnect sendiri kalau
  // AP drop briefly, tidak perlu nunggu loop() kita.
  WiFi.setAutoReconnect(true);
  WiFi.persistent(true);

  WiFi.begin(cfg.wifiSsid.c_str(), cfg.wifiPass.c_str());

  unsigned long deadline = millis() + 20000;
  while (WiFi.status() != WL_CONNECTED && millis() < deadline) {
    delay(250);
    Serial.print(".");
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\n[wifi] connected — IP=%s RSSI=%d dBm\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
    // Log warning kalau signal marginal — RSSI < -75 dBm sering bikin
    // intermittent MQTT disconnect karena packet loss.
    if (WiFi.RSSI() < -75) {
      Serial.printf("[wifi] ⚠️  RSSI %d dBm marginal — pertimbangkan pindahkan ESP32 lebih dekat router atau pasang antenna better\n",
                    WiFi.RSSI());
    }
  } else {
    Serial.println("\n[wifi] TIMEOUT — will retry next loop()");
  }
}

void MqttLink::connectMqtt() {
  if (!wifiConnected()) return;
  if (_client.connected()) return;

  // CRITICAL: clientId HARUS deterministic (sama setiap reconnect).
  //
  // Random suffix per reconnect + cleanSession=false bikin broker
  // accumulate stale sessions:
  //   - Setiap disconnect → reconnect dengan clientId baru
  //   - Broker keep state untuk clientId LAMA (cleanSession=false)
  //   - HiveMQ free tier limit 25 concurrent connections
  //   - Setelah 25x reconnect, broker REJECT connection baru
  //   - ESP32 stuck di reconnect loop semakin agresif
  //
  // Dengan clientId deterministic, broker recognize sebagai SAME client
  // → take over session lama → no resource leak.
  //
  // MQTT 3.1.1 max clientId = 23 chars (broker-dependent, HiveMQ support
  // sampai 65535 tapi pakai short biar safe). "luckey-gw-" prefix = 10
  // chars, sisanya 13 chars untuk GATEWAY_ID. Truncate kalau lebih.
  const RuntimeConfig& cfg = ConfigStore::get();
  String gwShort = cfg.gatewayId;
  if (gwShort.length() > 13) gwShort = gwShort.substring(0, 13);
  String clientId = String("luckey-gw-") + gwShort;
  String willTopic = topicStatus();

  // Build LWT payload: {"state":"offline","at":<uptime_ms>,"reason":"lwt"}
  JsonDocument willDoc;
  willDoc["state"] = "offline";
  willDoc["at"] = millis();
  willDoc["reason"] = "lwt";
  char willPayload[128];
  size_t willLen = serializeJson(willDoc, willPayload, sizeof(willPayload));

  _mqttConnectAttempts++;
  Serial.printf("[mqtt] connecting to %s:%u as '%s' (clientId=%s, attempt #%u)...\n",
                cfg.mqttHost.c_str(), (unsigned)cfg.mqttPort,
                cfg.mqttUser.c_str(), clientId.c_str(),
                (unsigned)_mqttConnectAttempts);

  // cleanSession=TRUE (penting!). Combined with deterministic clientId:
  //   - Broker recognize SAME client setiap reconnect
  //   - State lama (subscriptions, pending msgs) di-discard di setiap connect
  //   - No stale session accumulation di broker
  //   - Re-subscribe ke /ble/cmd happens setelah connect (line di bawah)
  //
  // Trade-off: kalau ESP32 disconnect singkat, message yang dipublish saat
  // disconnect tidak ke-deliver (no offline buffer). Untuk use case ini
  // OK karena server-side juga akan retry/re-issue command.
  bool ok = _client.connect(
    clientId.c_str(),
    cfg.mqttUser.c_str(), cfg.mqttPass.c_str(),
    willTopic.c_str(), 1, true, willPayload,
    true // cleanSession=true
  );

  if (!ok) {
    int s = _client.state();
    Serial.printf("[mqtt] connect FAILED (state=%d, attempt #%u). ", s, (unsigned)_mqttConnectAttempts);
    switch (s) {
      case -4: Serial.println("MQTT_CONNECTION_TIMEOUT"); break;
      case -3: Serial.println("MQTT_CONNECTION_LOST"); break;
      case -2: Serial.println("MQTT_CONNECT_FAILED (TCP/TLS error — cek hostname/cert/port)"); break;
      case -1: Serial.println("MQTT_DISCONNECTED"); break;
      case  1: Serial.println("MQTT_CONNECT_BAD_PROTOCOL"); break;
      case  2: Serial.println("MQTT_CONNECT_BAD_CLIENT_ID"); break;
      case  3: Serial.println("MQTT_CONNECT_UNAVAILABLE"); break;
      case  4: Serial.println("MQTT_CONNECT_BAD_CREDENTIALS — cek username/password HiveMQ"); break;
      case  5: Serial.println("MQTT_CONNECT_UNAUTHORIZED — credentials valid tapi tidak punya akses"); break;
      default: Serial.println("UNKNOWN"); break;
    }
    // Exponential backoff — double sampai max 60s.
    _mqttBackoffMs = min((unsigned long)60000, _mqttBackoffMs * 2);
    Serial.printf("[mqtt] next retry dalam %lu ms\n", _mqttBackoffMs);
    return;
  }

  // Success — reset backoff
  _mqttSuccessfulConnects++;
  _mqttBackoffMs = 5000;
  Serial.printf("[mqtt] CONNECTED (#%u success / #%u attempts) — willTopic=%s\n",
                (unsigned)_mqttSuccessfulConnects, (unsigned)_mqttConnectAttempts,
                willTopic.c_str());

  // Publish online status (replaces LWT). retain=true supaya subscribers
  // yang join belakangan tetap dapet status terakhir.
  JsonDocument onlineDoc;
  onlineDoc["state"] = "online";
  onlineDoc["at"] = millis();
  onlineDoc["gateway_id"] = cfg.gatewayId;
  publish(willTopic, onlineDoc, /*retain=*/true);

  // Subscribe ke command topic.
  String cmdTopic = topicBleCmd();
  if (_client.subscribe(cmdTopic.c_str(), 1)) {
    Serial.printf("[mqtt] subscribed to %s (QoS 1)\n", cmdTopic.c_str());
  } else {
    Serial.printf("[mqtt] subscribe %s FAILED\n", cmdTopic.c_str());
  }
}

void MqttLink::loop() {
  if (!wifiConnected()) {
    if (millis() - _lastReconnectAt > 10000) {
      _lastReconnectAt = millis();
      connectWifi();
    }
    return;
  }
  if (!_client.connected()) {
    // Pakai _mqttBackoffMs (exponential, max 60s) supaya tidak hammer
    // broker saat fail berulang (e.g., HiveMQ rate-limit selama few minutes).
    if (millis() - _lastReconnectAt > _mqttBackoffMs) {
      _lastReconnectAt = millis();
      connectMqtt();
    }
    return;
  }
  _client.loop();
}

bool MqttLink::publish(const String& topic, JsonDocument& doc, bool retain, int /*qos*/) {
  if (!_client.connected()) return false;
  // Use measureJson + a sized buffer rather than String to avoid heap fragmentation.
  size_t len = measureJson(doc);
  std::unique_ptr<uint8_t[]> buf(new uint8_t[len + 1]);
  serializeJson(doc, buf.get(), len + 1);
  for (int attempt = 1; attempt <= 3; attempt++) {
    bool ok = _client.publish(topic.c_str(), buf.get(), len, retain);
    if (ok) {
#if VERBOSE_LOG
      Serial.printf("[mqtt] -> %s (%u bytes)\n", topic.c_str(), (unsigned)len);
#endif
      return true;
    }
    _client.loop();
    delay(5);
  }
#if VERBOSE_LOG
  Serial.printf("[mqtt] publish %s FAILED (len=%u, buffer=%u, state=%d)\n",
                topic.c_str(), (unsigned)len, _client.getBufferSize(), _client.state());
#endif
  return false;
}

bool MqttLink::publishRaw(const String& topic, const uint8_t* payload, size_t len, bool retain, int /*qos*/) {
  if (!_client.connected()) return false;
  return _client.publish(topic.c_str(), payload, len, retain);
}

void MqttLink::s_mqttCallback(char* topic, byte* payload, unsigned int length) {
  if (!s_instance || !s_instance->_cmdHandler) return;
  String topicStr(topic);

#if VERBOSE_LOG
  Serial.printf("[mqtt] <- %s (%u bytes)\n", topic, length);
#endif

  // Parse JSON. ESP32-S3 punya 320 KB heap minimal; 4 KB doc OK untuk
  // semua kind3r command (write data jarang > 200 bytes).
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    Serial.printf("[mqtt] JSON parse error: %s\n", err.c_str());
    return;
  }
  s_instance->_cmdHandler(topicStr, doc);
}
