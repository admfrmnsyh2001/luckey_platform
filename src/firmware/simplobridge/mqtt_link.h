// MQTT connection manager.
//
// Handles WiFi connect, TLS to HiveMQ, MQTT pub/sub with auto-reconnect,
// LWT for online/offline status, and JSON-aware publish helpers.
//
// USAGE:
//   MqttLink mqtt;
//   mqtt.begin();
//   mqtt.onCommand([](const String& topic, JsonDocument& doc){ ... });
//   void loop() {
//     mqtt.loop();
//     ...
//   }

#pragma once

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <functional>

class MqttLink {
public:
  using CommandHandler = std::function<void(const String& topic, JsonDocument& doc)>;

  // Bring up WiFi + MQTT TLS connection. Non-blocking (returns once initial
  // attempts are kicked off — actual ready state visible via isConnected()).
  void begin();

  // Pump in main loop. Handles reconnect logic + MQTT keepalive.
  void loop();

  // Set handler for incoming command messages on `<prefix>/gw/<gwid>/ble/cmd`.
  // Handler receives parsed JsonDocument. Subscription is auto-set.
  void onCommand(CommandHandler h) { _cmdHandler = std::move(h); }

  // Publish a JSON document to a topic. NOTE: PubSubClient hanya support
  // QoS 0; param `qos` diterima untuk kompatibilitas caller tapi diabaikan.
  bool publish(const String& topic, JsonDocument& doc, bool retain = false, int qos = 0);

  // Publish raw bytes. (qos diabaikan — PubSubClient QoS 0 only)
  bool publishRaw(const String& topic, const uint8_t* payload, size_t len, bool retain = false, int qos = 0);

  // Pre-built topic helpers (prefix + GATEWAY_ID baked in)
  String topicStatus()  const { return _topicPrefix + "/gw/" + _gwId + "/status"; }
  String topicHealth()  const { return _topicPrefix + "/gw/" + _gwId + "/health"; }
  String topicBleEvt()  const { return _topicPrefix + "/gw/" + _gwId + "/ble/evt"; }
  String topicBleCmd()  const { return _topicPrefix + "/gw/" + _gwId + "/ble/cmd"; }
  String topicScan(const String& mac) const {
    return _topicPrefix + "/gw/" + _gwId + "/lock/" + mac + "/scan";
  }

  // NOTE: PubSubClient::connected() tidak declared const, jadi wrapper
  // ini juga tidak bisa const.
  bool isConnected() { return _client.connected(); }
  bool wifiConnected() const { return WiFi.status() == WL_CONNECTED; }
  unsigned long uptimeMs() const { return millis() - _bootMs; }

  // Get MQTT reconnect statistics — useful untuk health publish & debug.
  uint32_t mqttConnectAttempts() const { return _mqttConnectAttempts; }
  uint32_t mqttSuccessfulConnects() const { return _mqttSuccessfulConnects; }

private:
  WiFiClientSecure _wifiTls;
  PubSubClient _client{_wifiTls};
  String _topicPrefix;
  String _gwId;
  CommandHandler _cmdHandler;
  unsigned long _lastReconnectAt = 0;
  unsigned long _bootMs = 0;
  uint32_t _mqttConnectAttempts = 0;
  uint32_t _mqttSuccessfulConnects = 0;
  // Exponential backoff for failed connects: 5s, 10s, 20s, 40s, max 60s.
  unsigned long _mqttBackoffMs = 5000;

  void connectWifi();
  void connectMqtt();
  static void s_mqttCallback(char* topic, byte* payload, unsigned int length);
  static MqttLink* s_instance;
};
