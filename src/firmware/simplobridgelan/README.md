# Simplo Bridge LAN — Arduino IDE 2.3.x + W5500

Firmware ESP32-S3 dengan **Ethernet W5500** (bukan Wi‑Fi) + BLE ke lock.
Tujuan: MQTT lewat kabel LAN supaya radio **2.4 GHz hanya untuk BLE** →
kurang bentrok, lebih jarang offline, PIN lebih cepat.

| Link | Media |
|------|--------|
| ESP ↔ Luckey (MQTT) | **LAN kabel** via W5500 |
| ESP ↔ smartlock | **BLE 2.4 GHz** (tetap) |

## Hardware pinout (W5500 Lite)

| W5500 | GPIO ESP32-S3 |
|-------|----------------|
| SS / CS | **10** |
| MOSI | **11** |
| MISO | **12** |
| SCK | **13** |
| RST | **21** |
| INT | tidak dipakai (polling) |

Power W5500: **3.3V** (jangan 5V ke modul 3.3V-only).

## Persiapan Arduino IDE

| Tools | Nilai |
|-------|-------|
| Board | ESP32S3 Dev Module |
| **esp32 core** | **v3.x** (wajib — driver `ETH_PHY_W5500`) |
| Partition Scheme | Custom Partition Table CSV |
| Flash Size | 16MB (16M) |
| USB CDC On Boot | Enabled |
| PSRAM | OPI PSRAM (sesuai board) |

Library: PubSubClient, NimBLE-Arduino, ArduinoJson v7.  
`ETH.h` + `NetworkClientSecure` sudah termasuk di core Espressif 3.x.

Plugin FFAT: sama seperti `simplobridge` — lihat folder sibling / README Wi‑Fi.

## Upload

1. Buka `simplobridgelan.ino`
2. Upload firmware (Sketch → Upload)
3. Edit `data/config.json` (MQTT + `gateway_id` — **tanpa** `wifi_*`)
4. Ctrl+Shift+P → **Upload FFAT to ESP32**
5. Colok kabel LAN + pastikan DHCP di switch/router

Serial yang diharapkan:

```
[eth] WiFi OFF — link MQTT lewat W5500 LAN
[eth] W5500 begin — CS=10 SCK=13 MISO=12 MOSI=11 RST=21 IRQ=-1
[eth] link UP (cable)
[eth] GOT IP — 192.168.x.x ...
[mqtt] CONNECTED ...
```

## Config JSON (LAN)

`eth_ip` kosong = **DHCP**. Isi `eth_ip` + `eth_gateway` = **IP statis**.
`eth_netmask` default `255.255.255.0`. `eth_dns` kosong = pakai gateway.

DHCP:

```json
{
  "mqtt_host": "31.97.221.170",
  "mqtt_port": 8883,
  "mqtt_user": "luckey-server",
  "mqtt_pass": "...",
  "gateway_id": "mstay-2-01-lan",
  "topic_prefix": "luckey",
  "eth_ip": "",
  "eth_gateway": "",
  "eth_netmask": "255.255.255.0",
  "eth_dns": ""
}
```

Static:

```json
{
  "eth_ip": "192.168.1.50",
  "eth_gateway": "192.168.1.1",
  "eth_netmask": "255.255.255.0",
  "eth_dns": "8.8.8.8"
}
```

Ganti IP cukup edit `data/config.json` lalu **Upload FFAT** (firmware tidak perlu di-compile ulang, kecuali belum pernah di-flash versi `v2-lan-static-ip`).

Tidak ada field Wi‑Fi.

## Bedanya dengan `simplobridge`

| | `simplobridge` | `simplobridgelan` |
|--|----------------|-------------------|
| MQTT transport | Wi‑Fi 2.4 | Ethernet W5500 |
| Wi‑Fi | ON | **OFF** |
| BLE ke lock | ya | ya |
| Config | `wifi_*` + mqtt | mqtt saja |

Dokumentasi protokol server: [`docs/ESP32_FIRMWARE.md`](../../../docs/ESP32_FIRMWARE.md)
