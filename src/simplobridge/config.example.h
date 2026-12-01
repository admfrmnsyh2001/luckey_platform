// Template — aman untuk commit. Runtime config: data/config.json + Upload FFAT.

#pragma once

#define CONFIG_PARTITION_LABEL  "ffat"
#define CONFIG_FS_MOUNT         "/ffat"
#define CONFIG_FILE_PATH        "/config.json"

#define DEFAULT_WIFI_SSID       "MyWiFi-2.4G"
#define DEFAULT_WIFI_PASS       "isi-password-wifi"

#define DEFAULT_MQTT_HOST       "31.97.221.170"
#define DEFAULT_MQTT_PORT       8883
#define DEFAULT_MQTT_USER       "luckey-server"
#define DEFAULT_MQTT_PASS       "isi-password-mqtt"

#define DEFAULT_GATEWAY_ID      "kost-cemara-lt1"
#define DEFAULT_TOPIC_PREFIX    "luckey"

#define HEALTH_PUBLISH_INTERVAL_MS  60000
#define VERBOSE_LOG     1
#define BLE_TX_POWER    ESP_PWR_LVL_P9
#define BLE_SCAN_WINDOW_MS    100
#define BLE_SCAN_INTERVAL_MS  200
