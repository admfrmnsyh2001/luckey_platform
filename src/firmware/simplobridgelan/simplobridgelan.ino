// Simplo Bridge LAN — Luckey ESP32-S3 TTLock BLE Gateway (W5500 Ethernet)
//
// MQTT lewat kabel LAN (W5500), BLE tetap 2.4 GHz ke lock.
// Wi‑Fi dimatikan supaya radio 2.4 tidak bentrok dengan BLE.
//
// SETUP FIRMWARE (sekali / saat kode berubah):
//   1. Board: ESP32S3 Dev Module (Espressif core v3.x — wajib untuk ETH W5500)
//   2. Library: PubSubClient, NimBLE-Arduino, ArduinoJson v7
//   3. Tools → Partition Scheme → Custom Partition Table CSV
//   4. Tools → Flash Size → 16MB (16M)
//   5. Sketch → Upload
//
// SETUP CONFIG (tanpa compile ulang):
//   1. Edit data/config.json (MQTT, gateway_id) — tidak perlu wifi_*
//   2. Tutup Serial Monitor
//   3. Ctrl+Shift+P → "Upload FFAT to ESP32"
//
// W5500 Lite pinout:
//   SS/CS=10  MOSI=11  MISO=12  SCK=13  RST=21  (IRQ tidak dipakai)
//
// Spec: docs/ESP32_FIRMWARE.md

#include <ArduinoJson.h>
#include "config.h"
#include "config_store.h"
#include "mqtt_link.h"
#include "ble_bridge.h"

#define FW_VERSION "v2-lan-static-ip"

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
  doc["link"] = "ethernet";
  doc["eth_connected"] = mqtt.ethConnected();
  doc["eth_ip"] = mqtt.ethIp();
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
  Serial.println(" Simplo Bridge LAN — W5500 + BLE Gateway");
  ConfigStore::begin();
  const RuntimeConfig& cfg = ConfigStore::get();
  Serial.printf( " Gateway ID: %s\n", cfg.gatewayId.c_str());
  Serial.printf( " Topic prefix: %s\n", cfg.topicPrefix.c_str());
  Serial.printf( " MQTT host: %s:%u\n", cfg.mqttHost.c_str(), (unsigned)cfg.mqttPort);
  if (cfg.useStaticIp) {
    Serial.printf( " ETH IP: static %s gw=%s mask=%s\n",
                   cfg.ethIp.c_str(), cfg.ethGateway.c_str(), cfg.ethNetmask.c_str());
  } else {
    Serial.println( " ETH IP: DHCP");
  }
  Serial.printf( " Config: %s\n",
                 ConfigStore::loadedFromFile() ? "FFat /ffat/config.json"
                                               : "fallback config.h defaults");
  Serial.printf( " ETH pins: CS=%d MOSI=%d MISO=%d SCK=%d RST=%d\n",
                 ETH_PHY_CS, ETH_SPI_MOSI, ETH_SPI_MISO, ETH_SPI_SCK, ETH_PHY_RST);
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
