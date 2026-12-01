#include "config_store.h"
#include "config.h"
#include <FFat.h>
#include <ArduinoJson.h>

RuntimeConfig ConfigStore::_cfg;
bool ConfigStore::_fromFile = false;
bool ConfigStore::_mounted = false;

void ConfigStore::applyDefaults() {
  _cfg.mqttHost = DEFAULT_MQTT_HOST;
  _cfg.mqttPort = DEFAULT_MQTT_PORT;
  _cfg.mqttUser = DEFAULT_MQTT_USER;
  _cfg.mqttPass = DEFAULT_MQTT_PASS;
  _cfg.gatewayId = DEFAULT_GATEWAY_ID;
  _cfg.topicPrefix = DEFAULT_TOPIC_PREFIX;
  _cfg.useStaticIp = false;
  _cfg.ethIp = "";
  _cfg.ethGateway = "";
  _cfg.ethNetmask = "255.255.255.0";
  _cfg.ethDns = "";
}

bool ConfigStore::loadFromFile() {
  if (!FFat.exists(CONFIG_FILE_PATH)) {
    Serial.printf("[config] %s tidak ada — pakai default compile-time\n",
                  CONFIG_FILE_PATH);
    return false;
  }

  File f = FFat.open(CONFIG_FILE_PATH, "r");
  if (!f) {
    Serial.printf("[config] gagal buka %s\n", CONFIG_FILE_PATH);
    return false;
  }

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) {
    Serial.printf("[config] JSON parse error: %s\n", err.c_str());
    return false;
  }

  _cfg.mqttHost = doc["mqtt_host"] | DEFAULT_MQTT_HOST;
  _cfg.mqttPort = doc["mqtt_port"] | DEFAULT_MQTT_PORT;
  _cfg.mqttUser = doc["mqtt_user"] | DEFAULT_MQTT_USER;
  _cfg.mqttPass = doc["mqtt_pass"] | DEFAULT_MQTT_PASS;
  _cfg.gatewayId = doc["gateway_id"] | DEFAULT_GATEWAY_ID;
  _cfg.topicPrefix = doc["topic_prefix"] | DEFAULT_TOPIC_PREFIX;

  _cfg.ethIp = String(doc["eth_ip"] | "");
  _cfg.ethIp.trim();
  _cfg.ethGateway = String(doc["eth_gateway"] | "");
  _cfg.ethGateway.trim();
  _cfg.ethNetmask = String(doc["eth_netmask"] | "255.255.255.0");
  _cfg.ethNetmask.trim();
  if (_cfg.ethNetmask.length() == 0) _cfg.ethNetmask = "255.255.255.0";
  _cfg.ethDns = String(doc["eth_dns"] | "");
  _cfg.ethDns.trim();
  _cfg.useStaticIp = _cfg.ethIp.length() > 0 &&
                     _cfg.ethIp != "dhcp" &&
                     _cfg.ethIp != "0.0.0.0";

  Serial.printf("[config] loaded %s — gw=%s mqtt=%s:%u ip=%s\n",
                CONFIG_FILE_PATH,
                _cfg.gatewayId.c_str(),
                _cfg.mqttHost.c_str(),
                (unsigned)_cfg.mqttPort,
                _cfg.useStaticIp ? _cfg.ethIp.c_str() : "dhcp");
  return true;
}

bool ConfigStore::begin() {
  applyDefaults();

  if (!FFat.begin(false, CONFIG_FS_MOUNT, 10, CONFIG_PARTITION_LABEL)) {
    Serial.printf("[config] FFat mount FAILED (label=%s)\n",
                  CONFIG_PARTITION_LABEL);
    Serial.println("[config] upload data/config.json via Upload FFAT to ESP32");
    _mounted = false;
    return false;
  }
  _mounted = true;

  _fromFile = loadFromFile();
  if (!_fromFile) {
    Serial.println("[config] pakai DEFAULT_* dari config.h (fallback)");
  }
  return true;
}

const RuntimeConfig& ConfigStore::get() {
  return _cfg;
}
