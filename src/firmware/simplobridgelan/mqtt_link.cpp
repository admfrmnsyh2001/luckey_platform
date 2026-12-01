#include "mqtt_link.h"
#include "config.h"
#include "config_store.h"
#include <WiFi.h>
#include <memory>

MqttLink* MqttLink::s_instance = nullptr;

void MqttLink::s_ethEvent(arduino_event_id_t event, arduino_event_info_t info) {
  (void)info;
  if (!s_instance) return;
  switch (event) {
    case ARDUINO_EVENT_ETH_START: {
      Serial.println("[eth] started");
      ETH.setHostname(("luckey-gw-" + s_instance->_gwId).c_str());
      const RuntimeConfig& cfg = ConfigStore::get();
      if (!cfg.useStaticIp) {
        Serial.println("[eth] mode DHCP");
        break;
      }
      IPAddress ip, gw, mask, dns;
      if (!ip.fromString(cfg.ethIp) || !gw.fromString(cfg.ethGateway) ||
          !mask.fromString(cfg.ethNetmask)) {
        Serial.println("[eth] static IP tidak valid — fallback DHCP");
        break;
      }
      if (cfg.ethDns.length() == 0 || !dns.fromString(cfg.ethDns)) dns = gw;
      if (ETH.config(ip, gw, mask, dns)) {
        Serial.printf("[eth] mode STATIC %s gw=%s mask=%s dns=%s\n",
                      ip.toString().c_str(), gw.toString().c_str(),
                      mask.toString().c_str(), dns.toString().c_str());
      } else {
        Serial.println("[eth] ETH.config gagal — fallback DHCP");
      }
      break;
    }
    case ARDUINO_EVENT_ETH_CONNECTED:
      Serial.println("[eth] link UP (cable)");
      break;
    case ARDUINO_EVENT_ETH_GOT_IP:
      s_instance->_ethReady = true;
      Serial.printf("[eth] GOT IP — %s  gateway=%s  mask=%s\n",
                    ETH.localIP().toString().c_str(),
                    ETH.gatewayIP().toString().c_str(),
                    ETH.subnetMask().toString().c_str());
      break;
    case ARDUINO_EVENT_ETH_LOST_IP:
      Serial.println("[eth] lost IP");
      s_instance->_ethReady = false;
      break;
    case ARDUINO_EVENT_ETH_DISCONNECTED:
      Serial.println("[eth] link DOWN");
      s_instance->_ethReady = false;
      break;
    case ARDUINO_EVENT_ETH_STOP:
      Serial.println("[eth] stopped");
      s_instance->_ethReady = false;
      break;
    default:
      break;
  }
}

void MqttLink::begin() {
  const RuntimeConfig& cfg = ConfigStore::get();
  s_instance = this;
  _topicPrefix = cfg.topicPrefix;
  _gwId = cfg.gatewayId;
  _bootMs = millis();

  // Matikan Wi‑Fi STA sepenuhnya — radio 2.4 GHz khusus BLE ke lock.
  WiFi.mode(WIFI_OFF);
  Serial.println("[eth] WiFi OFF — link MQTT lewat W5500 LAN");

  _client.setBufferSize(4096);
  _client.setKeepAlive(90);
  _client.setSocketTimeout(15);
  _client.setServer(cfg.mqttHost.c_str(), cfg.mqttPort);
  _client.setCallback(&MqttLink::s_mqttCallback);

  // TLS ke broker (self-signed / IP). Traffic tetap encrypted.
  _tls.setInsecure();
  Serial.printf("[mqtt] TLS via Ethernet — broker=%s:%u\n",
                cfg.mqttHost.c_str(), (unsigned)cfg.mqttPort);

  startEthernet();
  // MQTT connect menunggu GOT_IP di loop() — DHCP butuh waktu.
}

void MqttLink::startEthernet() {
  if (_ethStarted) return;
  _ethStarted = true;

  Network.onEvent(&MqttLink::s_ethEvent);

  Serial.printf(
    "[eth] W5500 begin — CS=%d SCK=%d MISO=%d MOSI=%d RST=%d IRQ=%d\n",
    ETH_PHY_CS, ETH_SPI_SCK, ETH_SPI_MISO, ETH_SPI_MOSI, ETH_PHY_RST, ETH_PHY_IRQ
  );

  SPI.begin(ETH_SPI_SCK, ETH_SPI_MISO, ETH_SPI_MOSI);
  bool ok = ETH.begin(
    ETH_PHY_W5500,
    ETH_PHY_ADDR,
    ETH_PHY_CS,
    ETH_PHY_IRQ,
    ETH_PHY_RST,
    SPI
  );
  if (!ok) {
    Serial.println("[eth] ETH.begin FAILED — cek wiring W5500 / power 3.3V");
    _ethStarted = false;
    return;
  }
  Serial.println("[eth] driver OK — menunggu link + IP…");
}

void MqttLink::connectMqtt() {
  if (!ethConnected()) return;
  if (_client.connected()) return;

  const RuntimeConfig& cfg = ConfigStore::get();
  String gwShort = cfg.gatewayId;
  if (gwShort.length() > 13) gwShort = gwShort.substring(0, 13);
  String clientId = String("luckey-gw-") + gwShort;
  String willTopic = topicStatus();

  JsonDocument willDoc;
  willDoc["state"] = "offline";
  willDoc["at"] = millis();
  willDoc["reason"] = "lwt";
  char willPayload[128];
  serializeJson(willDoc, willPayload, sizeof(willPayload));

  _mqttConnectAttempts++;
  Serial.printf("[mqtt] connecting to %s:%u as '%s' (clientId=%s, attempt #%u)...\n",
                cfg.mqttHost.c_str(), (unsigned)cfg.mqttPort,
                cfg.mqttUser.c_str(), clientId.c_str(),
                (unsigned)_mqttConnectAttempts);

  bool ok = _client.connect(
    clientId.c_str(),
    cfg.mqttUser.c_str(), cfg.mqttPass.c_str(),
    willTopic.c_str(), 1, true, willPayload,
    true
  );

  if (!ok) {
    int s = _client.state();
    Serial.printf("[mqtt] connect FAILED (state=%d, attempt #%u). ", s, (unsigned)_mqttConnectAttempts);
    switch (s) {
      case -4: Serial.println("MQTT_CONNECTION_TIMEOUT"); break;
      case -3: Serial.println("MQTT_CONNECTION_LOST"); break;
      case -2: Serial.println("MQTT_CONNECT_FAILED (TCP/TLS error)"); break;
      case -1: Serial.println("MQTT_DISCONNECTED"); break;
      case  1: Serial.println("MQTT_CONNECT_BAD_PROTOCOL"); break;
      case  2: Serial.println("MQTT_CONNECT_BAD_CLIENT_ID"); break;
      case  3: Serial.println("MQTT_CONNECT_UNAVAILABLE"); break;
      case  4: Serial.println("MQTT_CONNECT_BAD_CREDENTIALS"); break;
      case  5: Serial.println("MQTT_CONNECT_UNAUTHORIZED"); break;
      default: Serial.println("UNKNOWN"); break;
    }
    _mqttBackoffMs = min((unsigned long)60000, _mqttBackoffMs * 2);
    Serial.printf("[mqtt] next retry dalam %lu ms\n", _mqttBackoffMs);
    return;
  }

  _mqttSuccessfulConnects++;
  _mqttBackoffMs = 5000;
  Serial.printf("[mqtt] CONNECTED (#%u success / #%u attempts) — willTopic=%s\n",
                (unsigned)_mqttSuccessfulConnects, (unsigned)_mqttConnectAttempts,
                willTopic.c_str());

  JsonDocument onlineDoc;
  onlineDoc["state"] = "online";
  onlineDoc["at"] = millis();
  onlineDoc["gateway_id"] = cfg.gatewayId;
  onlineDoc["link"] = "ethernet";
  onlineDoc["ip"] = ETH.localIP().toString();
  publish(willTopic, onlineDoc, /*retain=*/true);

  String cmdTopic = topicBleCmd();
  if (_client.subscribe(cmdTopic.c_str(), 1)) {
    Serial.printf("[mqtt] subscribed to %s (QoS 1)\n", cmdTopic.c_str());
  } else {
    Serial.printf("[mqtt] subscribe %s FAILED\n", cmdTopic.c_str());
  }
}

void MqttLink::loop() {
  if (!_ethStarted) {
    if (millis() - _lastReconnectAt > 5000) {
      _lastReconnectAt = millis();
      startEthernet();
    }
    return;
  }
  if (!ethConnected()) {
    // Tunggu event GOT_IP / cable plug — jangan spam.
    return;
  }
  if (!_client.connected()) {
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

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    Serial.printf("[mqtt] JSON parse error: %s\n", err.c_str());
    return;
  }
  s_instance->_cmdHandler(topicStr, doc);
}
