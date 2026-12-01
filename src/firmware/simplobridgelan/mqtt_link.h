// MQTT connection manager — Simplo Bridge LAN (W5500 Ethernet).
//
// Link ke broker lewat Ethernet kabel (bukan Wi‑Fi 2.4 GHz), supaya radio
// 2.4 GHz hanya dipakai BLE ke lock → kurangi bentrok / offline / latency.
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
#include <ETH.h>
#include <SPI.h>
#include <NetworkClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <functional>

class MqttLink {
public:
  using CommandHandler = std::function<void(const String& topic, JsonDocument& doc)>;

  void begin();
  void loop();

  void onCommand(CommandHandler h) { _cmdHandler = std::move(h); }

  bool publish(const String& topic, JsonDocument& doc, bool retain = false, int qos = 0);
  bool publishRaw(const String& topic, const uint8_t* payload, size_t len, bool retain = false, int qos = 0);

  String topicStatus()  const { return _topicPrefix + "/gw/" + _gwId + "/status"; }
  String topicHealth()  const { return _topicPrefix + "/gw/" + _gwId + "/health"; }
  String topicBleEvt()  const { return _topicPrefix + "/gw/" + _gwId + "/ble/evt"; }
  String topicBleCmd()  const { return _topicPrefix + "/gw/" + _gwId + "/ble/cmd"; }
  String topicScan(const String& mac) const {
    return _topicPrefix + "/gw/" + _gwId + "/lock/" + mac + "/scan";
  }

  bool isConnected() { return _client.connected(); }
  bool ethConnected() const { return _ethReady; }
  String ethIp() const { return _ethReady ? ETH.localIP().toString() : String(); }
  unsigned long uptimeMs() const { return millis() - _bootMs; }

  uint32_t mqttConnectAttempts() const { return _mqttConnectAttempts; }
  uint32_t mqttSuccessfulConnects() const { return _mqttSuccessfulConnects; }

private:
  NetworkClientSecure _tls;
  PubSubClient _client{_tls};
  String _topicPrefix;
  String _gwId;
  CommandHandler _cmdHandler;
  unsigned long _lastReconnectAt = 0;
  unsigned long _bootMs = 0;
  uint32_t _mqttConnectAttempts = 0;
  uint32_t _mqttSuccessfulConnects = 0;
  unsigned long _mqttBackoffMs = 5000;
  volatile bool _ethReady = false;
  bool _ethStarted = false;

  void startEthernet();
  void connectMqtt();
  static void s_ethEvent(arduino_event_id_t event, arduino_event_info_t info);
  static void s_mqttCallback(char* topic, byte* payload, unsigned int length);
  static MqttLink* s_instance;
};
