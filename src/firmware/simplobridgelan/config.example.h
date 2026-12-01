// Template — aman untuk commit. Runtime config: data/config.json + Upload FFAT.

#pragma once

#define CONFIG_PARTITION_LABEL  "ffat"
#define CONFIG_FS_MOUNT         "/ffat"
#define CONFIG_FILE_PATH        "/config.json"

// W5500 Lite pinout (MOSI=11, MISO=12, SCK=13, SS=10, RST=21)
#define ETH_PHY_ADDR            1
#define ETH_PHY_CS              10
#define ETH_PHY_IRQ             -1
#define ETH_PHY_RST             21
#define ETH_SPI_SCK             13
#define ETH_SPI_MISO            12
#define ETH_SPI_MOSI            11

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
