# ESP32-S3 TTLock BLE Bridge — Firmware Spec & Setup Guide

Dokumen ini menjelaskan firmware ESP32-S3 untuk menjadi BLE bridge bagi
lock TTLock, dengan komunikasi ke Luckey server via MQTT broker.

**Status:** Phase 1 — Luckey server-side scaffold sudah siap. Firmware
ESP32 perlu di-implement berdasar spec di dokumen ini.

---

## 1. Arsitektur

```
+----------------------+
|  Luckey server       |
|  (cloud VPS)         |
|                      |
|  - ttlock-sdk-js     |
|  - NobleMqttBridge   |◄────┐
|  - MqttTransport     |     │ ws://127.0.0.1:<port>/noble
|                      |     │ (in-process)
+----------┬-----------+
           │ mqtts://...:8883
           │ TLS, QoS 1
           ▼
+----------------------+
|  HiveMQ Cloud        |  ← broker bertindak sebagai rendezvous
|  (atau Mosquitto)    |    point antara server (cloud) dan
+----------┬-----------+    ESP32 (di belakang NAT)
           │ mqtts://...:8883
           │ TLS, QoS 1
           ▼
+----------------------+
|  ESP32-S3 firmware   |
|  (di properti, dekat |
|   lock)              |
|                      |
|  - PubSubClient/MQTT |
|  - NimBLE-Arduino    |
+----------┬-----------+
           │ BLE 4.x direct
           │ (range 10-20m dengan
           │  external antenna)
           ▼
+----------------------+
|  TTLock smartlock    |
+----------------------+
```

**Kunci arsitektur:**
- ESP32 adalah "remote BLE adapter" — tidak menyimpan TTLock protocol logic.
- Semua TTLock protocol (AES, CRC, command parsing) jalan di server pakai
  `ttlock-sdk-js`.
- ESP32 firmware cuma forward raw BLE GATT operations antara MQTT dan BLE.
- Broker MQTT solve masalah "server di cloud, ESP32 di belakang NAT".

---

## 2. Hardware

### Required
| Item | Spek | Catatan |
|---|---|---|
| ESP32-S3 board | Min. 8 MB flash, 2 MB PSRAM | S3 lebih powerful dari ESP32 klasik untuk NimBLE + MQTT + TLS bareng |
| External BLE antenna | 2.4 GHz, U.FL/IPEX connector | Bisa lipat-gandakan range ke lock |
| USB power adapter | 5V/1A min | Charger HP biasa cukup |
| USB cable | USB-C (sesuai board) | Untuk flashing & power |

### Recommended placement
- Jarak ke lock: **maks 10 meter** (tanpa dinding tebal). Dengan external
  antenna bisa sampai 15-20m. RSSI target > -70 dBm untuk reliability.
- Posisi: high (di atas lemari / di dinding) supaya tidak terhalang.
- Power: colok ke stop kontak terdekat. Tidak butuh baterai backup
  (kalau listrik mati, lock juga tidak bisa dipakai BLE — operator pasti
  manual mode).

### Per properti
- 1 ESP32-S3 bisa cover **beberapa lock** dalam radius BLE-nya.
- Untuk properti besar (multi-lantai), pasang beberapa ESP32 di lokasi
  strategis. Tiap ESP32 punya `gateway_id` unik di MQTT topic.

---

## 3. MQTT Topic Schema (CONTRACT)

Semua topic prefix dengan `<prefix>/` (default `luckey/`, configurable di
Settings → MQTT Broker).

### Topics yang ESP32 PUBLISH

| Topic | QoS | Retained | Payload | Frekuensi |
|---|---|---|---|---|
| `<prefix>/gw/<gwid>/status` | 1 | yes | `{"state":"online","at":<ms>}` saat boot; `{"state":"offline","at":<ms>}` via LWT | sekali saat boot |
| `<prefix>/gw/<gwid>/health` | 0 | no | `{"at":<ms>,"uptime_s":N,"free_heap":N,"wifi_rssi":N}` | tiap 60 detik |
| `<prefix>/gw/<gwid>/ble/evt` | 1 | no | kind3r-format event dengan `session_id` | per BLE event |
| `<prefix>/gw/<gwid>/lock/<mac>/scan` | 0 | no | `{"at":<ms>,"rssi":N,"adv_data":"<hex>"}` | passive scan (opsional, Fase 2) |

### Topics yang ESP32 SUBSCRIBE

| Topic | QoS | Payload | Aksi |
|---|---|---|---|
| `<prefix>/gw/<gwid>/ble/cmd` | 1 | kind3r-format command dengan `session_id` | Execute BLE op, reply via `ble/evt` |

### Format payload `ble/cmd` (server → ESP32)

JSON object. Wrapper `session_id` + `ts` ditambahkan oleh bridge,
sisanya identik dengan kind3r WebSocket protocol:

```json
{
  "session_id": "uuid-v4-string",
  "ts": 1700000000000,
  "action": "startScanning",
  "serviceUuids": [],
  "allowDuplicates": true
}
```

Action types (subset penting):
- `startScanning` / `stopScanning`
- `connect` / `disconnect` (param: `peripheralUuid`)
- `discoverServices` (param: `peripheralUuid`, `uuids`)
- `discoverCharacteristics` (param: `peripheralUuid`, `serviceUuid`, `characteristicUuids`)
- `read` / `write` (param: `peripheralUuid`, `serviceUuid`, `characteristicUuid`, `data` hex string)
- `notify` (param: `peripheralUuid`, `serviceUuid`, `characteristicUuid`, `notify` bool)

Spec lengkap: lihat `node_modules/ttlock-sdk-js/dist/scanner/noble/NobleWebsocketBinding.js`.

### Format payload `ble/evt` (ESP32 → server)

```json
{
  "session_id": "uuid-v4-string",
  "ts": 1700000000000,
  "type": "discover",
  "peripheralUuid": "98533f1abcde",
  "address": "98:53:3f:1a:bc:de",
  "addressType": "public",
  "connectable": true,
  "rssi": -65,
  "advertisement": {
    "localName": "S205F_abcdef",
    "txPowerLevel": 0,
    "serviceUuids": ["1910"],
    "manufacturerData": null,
    "serviceData": null
  }
}
```

Event types:
- `stateChange` (state: "poweredOn" pas boot ESP32)
- `discover` (per BLE advertising packet)
- `connect` / `disconnect`
- `servicesDiscover` / `characteristicsDiscover`
- `read` / `write` / `notify`

**KRITIKAL:** `session_id` HARUS di-preserve dari request → response.
Tanpa ini, bridge tidak bisa route reply ke WS client yang benar.

---

## 4. Firmware reference implementation (Arduino / PlatformIO)

### Dependencies
```ini
# platformio.ini
[env:esp32-s3-devkitc-1]
platform = espressif32
board = esp32-s3-devkitc-1
framework = arduino
monitor_speed = 115200
lib_deps =
    knolleary/PubSubClient@^2.8
    h2zero/NimBLE-Arduino@^1.4
    bblanchon/ArduinoJson@^7.0
build_flags =
    -DCORE_DEBUG_LEVEL=3
    -DCONFIG_BT_NIMBLE_MAX_CONNECTIONS=3
```

### Skeleton flow

```cpp
// Pseudocode skeleton — implementasi lengkap > 500 LOC.

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <NimBLEDevice.h>
#include <ArduinoJson.h>

const char* WIFI_SSID = "...";
const char* WIFI_PASS = "...";
const char* MQTT_HOST = "abc.s2.eu.hivemq.cloud";
const int   MQTT_PORT = 8883;
const char* MQTT_USER = "...";
const char* MQTT_PASS = "...";
const char* GW_ID     = "kost-cemara-01";   // unique per ESP32
const char* TOPIC_PREFIX = "luckey";

WiFiClientSecure wifiClient;
PubSubClient mqtt(wifiClient);

void setup() {
  Serial.begin(115200);

  // 1. WiFi connect
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) delay(500);

  // 2. TLS — load HiveMQ root CA (download dari console HiveMQ)
  wifiClient.setCACert(HIVEMQ_ROOT_CA);

  // 3. MQTT setup + LWT
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setBufferSize(2048);  // BLE write packets bisa 512 bytes
  reconnect();

  // 4. BLE init
  NimBLEDevice::init("LuckeyGW");
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);  // max TX power
  // BLE scanner & client set up per request from server

  // 5. Health publisher tick
  // 6. Main loop
}

void reconnect() {
  String willTopic = String(TOPIC_PREFIX) + "/gw/" + GW_ID + "/status";
  String willPayload = "{\"state\":\"offline\",\"at\":0}";
  String clientId = String("luckey-gw-") + GW_ID;

  if (mqtt.connect(clientId.c_str(), MQTT_USER, MQTT_PASS,
                   willTopic.c_str(), 1, true, willPayload.c_str())) {
    // Subscribe ke command topic
    String cmdTopic = String(TOPIC_PREFIX) + "/gw/" + GW_ID + "/ble/cmd";
    mqtt.subscribe(cmdTopic.c_str(), 1);

    // Publish online status (replaces LWT)
    String onlinePayload = "{\"state\":\"online\",\"at\":" + String(millis()) + "}";
    mqtt.publish(willTopic.c_str(), onlinePayload.c_str(), true);
  }
}

void onMqttMessage(char* topic, byte* payload, unsigned int len) {
  // Parse JSON
  StaticJsonDocument<2048> doc;
  deserializeJson(doc, payload, len);

  const char* sessionId = doc["session_id"];
  const char* action = doc["action"];

  // Dispatch ke handler BLE yang sesuai
  if (strcmp(action, "startScanning") == 0) handleStartScanning(sessionId, doc);
  else if (strcmp(action, "connect") == 0) handleConnect(sessionId, doc);
  else if (strcmp(action, "write") == 0) handleWrite(sessionId, doc);
  // ... dst
}

void publishEvent(const char* sessionId, JsonDocument& evt) {
  evt["session_id"] = sessionId;
  evt["ts"] = millis();
  String out;
  serializeJson(evt, out);
  String topic = String(TOPIC_PREFIX) + "/gw/" + GW_ID + "/ble/evt";
  mqtt.publish(topic.c_str(), out.c_str(), false);  // QoS 0 ok for high-rate events
}
```

### Health publisher (tiap 60 detik)

```cpp
void publishHealth() {
  StaticJsonDocument<256> doc;
  doc["at"] = millis();
  doc["uptime_s"] = millis() / 1000;
  doc["free_heap"] = ESP.getFreeHeap();
  doc["wifi_rssi"] = WiFi.RSSI();
  String out;
  serializeJson(doc, out);
  String topic = String(TOPIC_PREFIX) + "/gw/" + GW_ID + "/health";
  mqtt.publish(topic.c_str(), out.c_str(), false);
}
```

---

## 5. Setup steps (operator)

### Langkah 1 — Konfigurasi broker di Luckey
1. Buka Luckey UI → **Pengaturan**
2. Cari card "**MQTT Broker (untuk TTLock BLE bridge via ESP32)**"
3. Isi:
   - **Broker URL**: `mqtts://abc123.s2.eu.hivemq.cloud:8883`
   - **Username** / **Password**: dari HiveMQ console
   - **Client ID Prefix**: `luckey-server` (default)
   - **Topic Prefix**: `luckey` (default)
4. Klik **Simpan** → tunggu sampai status badge berubah ke "Tersimpan di DB"
5. Klik **Test** → harus return `broker_ok: true`

### Langkah 2 — Flash firmware ESP32-S3
1. Clone & open firmware project (akan di-publish di repo terpisah di Phase 1b)
2. Edit `config.h`:
   - WiFi SSID & password
   - MQTT host, port, user, pass (sama dengan Luckey settings)
   - `GW_ID` = unique string per ESP32 (mis. `"kost-cemara-lt1"`)
   - `TOPIC_PREFIX` = sama dengan Luckey settings (default `luckey`)
3. Flash via PlatformIO: `pio run -t upload`
4. Monitor serial: `pio device monitor`
5. Verifikasi log: `[MQTT] connected` + `[BLE] init done`
6. Cek di Luckey UI → Pengaturan: ESP32 harus muncul di panel
   "ESP32 gateways" dengan status ONLINE

### Langkah 3 — Factory reset & pair lock
**⚠️ PERMANEN:** Setelah factory reset, lock keluar dari akun TTLock cloud
Anda. App TTLock owner tidak akan bisa pakai lock ini lagi sampai
di-pair ulang manual.

1. **Factory reset lock**: tekan-tahan tombol reset di dalam lock (lihat
   manual lock) sampai LED blink merah-hijau, lepas tombol, masukkan PIN
   factory reset (biasanya `000#` atau lihat manual)
2. **Pair via ttlock-sdk-js CLI** (akan di-build di Phase 1b — sementara
   pakai contoh script `node_modules/ttlock-sdk-js/examples/init.js`):
   ```bash
   cd /root/luckey
   WEBSOCKET_HOST=127.0.0.1 \
   WEBSOCKET_PORT=<bridge-port-dari-server-log> \
   WEBSOCKET_ENABLE=1 \
   /root/.local/share/pnpm/nodejs/22.18.0/bin/node \
     node_modules/ttlock-sdk-js/examples/init.js
   ```
3. Script akan scan, ketemu lock dalam mode pairing (advertising
   "S205F_..." atau sejenis), tampilkan MAC, lalu init pairing
4. Output: file `lockData.json` berisi encryption key. **JANGAN HILANG
   FILE INI — tanpa lockData, lock tidak bisa di-control lagi!**
5. Import ke Luckey DB: POST ke `/api/ttlock-ble/import-lock` dengan body
   `{ device_id: "<mac-lowercase>", lock_mac: "...", lock_data_json: <isi-file>, lock_alias: "Kamar 102" }`
   (endpoint ini akan ditambah di Phase 1b)
6. Atau insert manual via SQLite CLI:
   ```sql
   INSERT INTO smartlocks (device_id, platform, name, registered_at)
   VALUES ('98533f1abcde', 'ttlock-ble-mqtt', 'Lock Kamar 102', strftime('%s','now')*1000);

   INSERT INTO ttlock_ble_locks (device_id, lock_mac, lock_alias,
                                  lock_data_json, gateway_id,
                                  paired_at, updated_at)
   VALUES ('98533f1abcde', '98533f1abcde', 'Lock Kamar 102',
           '<paste lockData.json content>', 'kost-cemara-lt1',
           strftime('%s','now')*1000, strftime('%s','now')*1000);
   ```

### Langkah 4 — Test PIN ops via Luckey UI
1. Buka **Sewa** → pilih rental yang assigned ke kamar dengan lock baru
2. Klik **Generate PIN**
3. PIN harus terbuat dalam < 5 detik
4. Test PIN langsung di keypad lock
5. Klik **Cabut PIN** → confirm

---

## 6. Security checklist

- [ ] HiveMQ pakai TLS (port 8883), bukan plain MQTT (port 1883)
- [ ] HiveMQ credentials per-device: ESP32 punya username terpisah dari
      server, masing-masing dengan ACL yang membatasi topic write access
- [ ] Server username bisa write ke `<prefix>/gw/+/ble/cmd` & read
      semuanya; ESP32 username cuma bisa write ke `<prefix>/gw/<own-gwid>/...`
- [ ] WiFi pakai WPA2/WPA3 (jangan open / WEP)
- [ ] `lockData.json` di-backup ke offline storage — kalau hilang, lock
      harus di-factory-reset & re-pair (tidak ada recovery dari TTLock cloud
      karena lock sudah unbound)
- [ ] Luckey server `data/luckey.db` chmod 600 — file ini berisi
      lockData semua lock yang di-pair

---

## 7. Troubleshooting

| Symptom | Kemungkinan penyebab | Fix |
|---|---|---|
| MQTT panel di settings tidak pernah connect | URL salah / TLS cert salah / firewall block 8883 | Cek server log `[mqtt] error: …`. Try `mosquitto_pub` dari server untuk verifikasi credentials. |
| ESP32 tidak muncul di panel | Topic prefix beda, gw_id tidak unique, ESP32 belum publish status | Cek serial monitor ESP32: harus ada `Publish topic luckey/gw/<id>/status`. |
| PIN op timeout (> 30 detik) | ESP32 tidak respond ke `ble/cmd`, atau BLE adapter di ESP32 hang | Cek serial monitor: harus terlihat "Received cmd action=...". Restart ESP32. |
| Lock tidak respond meski ESP32 fine | Jarak terlalu jauh / dinding tebal | Pindahkan ESP32 lebih dekat ke lock. Target RSSI > -70 dBm di scan. |
| RSSI lock terlihat di ESP32 scan tapi connect timeout | Lock sleep di BLE-deep-sleep — tidak respond ke connect | Tekan keypad lock sekali untuk bangunkan, atau implement aggressive scan + scheduled wake (Fase 2). |

---

## 8. Roadmap

**Phase 1 (done — server-side):**
- ✅ MQTT broker integration
- ✅ Settings UI for broker credentials  
- ✅ DB schema for lockData storage
- ✅ LockGateway routing for ttlock-ble-mqtt platform
- ✅ Diagnose endpoint with ESP32 gateway listing
- ✅ NobleMqttBridge skeleton (in-process WS server + MQTT)

**Phase 1b (next):**
- 🟡 Write reference ESP32-S3 firmware (Arduino/PlatformIO project)
- 🟡 CLI pairing wizard (factory reset + init + auto-import ke DB)
- 🟡 Endpoint `POST /api/ttlock-ble/import-lock` untuk easier import
- 🟡 End-to-end test PIN ops via firmware

**Phase 2:**
- 🟡 AES challenge-response auth bridge↔ESP32 (mirror kind3r exactly)
- 🟡 Multi-gateway support (pilih gateway dengan RSSI terkuat ke lock)
- 🟡 Passive BLE event detection (real-time lock/unlock events via
  advertising packet parsing — skip cloud polling)
- 🟡 OTA firmware update via MQTT topic

**Phase 3:**
- 🟡 Per-device ACL & TLS mutual auth
- 🟡 ESP32 firmware port ke ESP-IDF (lebih ringan dari Arduino)
- 🟡 Battery monitoring & low-battery alert via MQTT push notification
