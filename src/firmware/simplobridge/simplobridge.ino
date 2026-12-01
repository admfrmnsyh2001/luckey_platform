// Simplo Bridge — Luckey ESP32-S3 TTLock BLE Gateway
// Versi Arduino IDE 2.3.9 + partisi config terpisah (LittleFS)
//
// SETUP FIRMWARE (sekali / saat kode berubah):
//   1. Board: ESP32 by Espressif v3.x
//   2. Library: PubSubClient, NimBLE-Arduino, ArduinoJson v7
//   3. Tools → Partition Scheme → Custom Partition Table CSV
//   4. Tools → Flash Size → 16MB (16M)
//   5. Sketch → Upload
//
// SETUP CONFIG (tanpa compile ulang):
//   1. Edit data/config.json (WiFi, MQTT, gateway_id)
//   2. Tutup Serial Monitor
//   3. Ctrl+Shift+P → "Upload FFAT to ESP32"
//      (butuh plugin arduino-ffat-upload — lihat README.md)
//
// Spec: docs/ESP32_FIRMWARE.md

#include <ArduinoJson.h>
#include "config.h"
#include "config_store.h"
#include "mqtt_link.h"
#include "ble_bridge.h"

// Penanda versi firmware — bump tiap ada perubahan supaya mudah verifikasi
// build mana yang ter-flash (independen dari __TIME__ yang bisa ke-cache).
#define FW_VERSION "v11-mqtt-keepalive"

MqttLink mqtt;
BleBridge bridge;

unsigned long lastHealthAt = 0;
bool announcedReadyOnce = false;

void publishHealth() {
  if (!mqtt.isConnected()) return;
  JsonDocument doc;
  doc["at"] = millis();
  doc["uptime_s"] = mqtt.uptimeMs() / 1000;
  doc["free_heap"] = ESP.getFreeHeap();
  doc["min_free_heap"] = ESP.getMinFreeHeap();
  doc["wifi_rssi"] = WiFi.RSSI();
  doc["wifi_ip"] = WiFi.localIP().toString();
  doc["mqtt_state"] = "connected";
  doc["config_source"] = ConfigStore::loadedFromFile() ? "ffat" : "defaults";
  doc["firmware_build"] = String(__DATE__) + " " + String(__TIME__);
  doc["fw_version"] = FW_VERSION;
  mqtt.publish(mqtt.topicHealth(), doc, /*retain=*/false, /*qos=*/0);
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println();
  Serial.println("==============================================");
  Serial.println(" Simplo Bridge — Luckey ESP32 BLE Gateway");
  ConfigStore::begin();
  const RuntimeConfig& cfg = ConfigStore::get();
  Serial.printf( " Gateway ID: %s\n", cfg.gatewayId.c_str());
  Serial.printf( " Topic prefix: %s\n", cfg.topicPrefix.c_str());
  Serial.printf( " MQTT host: %s:%u\n", cfg.mqttHost.c_str(), (unsigned)cfg.mqttPort);
  Serial.printf( " Config: %s\n",
                 ConfigStore::loadedFromFile() ? "FFat /ffat/config.json"
                                               : "fallback config.h defaults");
  Serial.printf( " Build: %s %s\n", __DATE__, __TIME__);
  Serial.printf( " FW Version: %s\n", FW_VERSION);
  Serial.println("==============================================");

  bridge.begin(&mqtt);
  mqtt.begin();

  mqtt.onCommand([](const String& topic, JsonDocument& cmd) {
    (void)topic;
    bridge.onCommand(cmd);
  });
}

void loop() {
  mqtt.loop();
  bridge.loop();

  if (mqtt.isConnected() && !announcedReadyOnce) {
    bridge.announceReady();
    publishHealth();
    announcedReadyOnce = true;
  }

  if (millis() - lastHealthAt > HEALTH_PUBLISH_INTERVAL_MS) {
    lastHealthAt = millis();
    publishHealth();
  }

  delay(20);
}
