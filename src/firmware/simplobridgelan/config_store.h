// Runtime config dari partisi FFat (data/config.json).
// Upload config tanpa compile ulang firmware.
// Versi LAN: tidak ada wifi_ssid — link lewat Ethernet W5500.
// eth_ip kosong = DHCP. eth_ip terisi = IP statis (butuh eth_gateway).

#pragma once

#include <Arduino.h>

struct RuntimeConfig {
  String mqttHost;
  uint16_t mqttPort = 8883;
  String mqttUser;
  String mqttPass;
  String gatewayId;
  String topicPrefix;
  bool useStaticIp = false;
  String ethIp;
  String ethGateway;
  String ethNetmask;
  String ethDns;
};

class ConfigStore {
public:
  static bool begin();
  static const RuntimeConfig& get();
  static bool loadedFromFile() { return _fromFile; }

private:
  static RuntimeConfig _cfg;
  static bool _fromFile;
  static bool _mounted;

  static void applyDefaults();
  static bool loadFromFile();
};
