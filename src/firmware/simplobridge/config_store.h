// Runtime config dari partisi LittleFS (data/config.json).
// Upload config tanpa compile ulang firmware.

#pragma once

#include <Arduino.h>

struct RuntimeConfig {
  String wifiSsid;
  String wifiPass;
  String mqttHost;
  uint16_t mqttPort = 8883;
  String mqttUser;
  String mqttPass;
  String gatewayId;
  String topicPrefix;
};

class ConfigStore {
public:
  // Mount partisi FFat (label CONFIG_PARTITION_LABEL) dan baca config.json.
  // Returns false jika mount gagal; load() tetap pakai fallback defaults.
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
