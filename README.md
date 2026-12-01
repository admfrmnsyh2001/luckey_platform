# LUCKEY · Smart Property Management

Platform manajemen kamar kost / properti berbasis web, dengan integrasi
**Tuya & TTLock Smart Lock** untuk men-generate PIN per masa sewa
(Tuya: 7 digit, TTLock: 4-6 digit dengan default 6)
secara otomatis.

Fitur:

- **Properti & Kamar** — master data lokasi properti dan nomor kamar per
  properti.
- **Smartlock** — daftar semua smartlock yang terdaftar ke sistem,
  lengkap dengan baterai dan waktu lock/unlock terakhir. Mendukung
  **dua platform**: Tuya Cloud dan TTLock. Bisa di-assign ke nomor
  kamar tertentu (1 lock = 1 kamar). Mendukung auto-discovery dari
  Cloud Project / akun masing-masing platform.
- **Penyewa** — master data penyewa lengkap (nama, alamat, NIK, nomor
  HP/WhatsApp, foto KTP, foto diri).
- **Manajemen Sewa** — menghubungkan penyewa ke kamar dengan jangka
  waktu tertentu. Tombol **Generate PIN** membuat PIN random yang
  langsung di-push ke smartlock kamar tersebut, valid persis selama
  periode sewa. **Panjang PIN otomatis per platform**: Tuya = 7 digit
  (cloud-ticket flow), TTLock = 4-6 digit (default acak 6). Tombol
  **Billing** menghitung tagihan otomatis dari harga kamar
  (harian/bulanan/tahunan) dan mencatat pembayaran.
- **Pendapatan** — rekap kas masuk: histori semua pembayaran (filter
  per bulan / per tahun / custom range), breakdown per metode &
  per properti, dan daftar sewa yang masih ada outstanding (dengan
  tombol shortcut untuk reminder via WhatsApp).
- **Dashboard** — ringkasan jumlah properti, kamar, smartlock, penyewa,
  serta sewa yang akan berakhir dalam 7 hari.
- **Lock Tools** — halaman debug single-device (kompatibel dengan PoC
  awal) untuk inspeksi member lock dan trigger enrollment fingerprint /
  PIN lokal.
- **Pengaturan** — input kredensial platform smart lock (Tuya & TTLock)
  langsung dari UI tanpa perlu edit `.env` & restart. Nilai disimpan di
  SQLite, di-prioritaskan di atas env. Tombol "Test koneksi" untuk
  verifikasi credential.

UI: navbar di sisi kiri, tema clover-green dengan branding terinspirasi
[luckey.id](https://luckey.id) — "tempat di mana keberuntungan dimulai".

Backend: Node.js + Express + SQLite. Frontend: vanilla HTML/CSS/JS
(tanpa build step), routing via URL hash.

## Arsitektur

```
                ┌────────────────────────────────────┐
                │  Browser (sidebar nav · SPA)        │
                │  Dashboard · Properti · Smartlock   │
                │  Penyewa  · Sewa · Lock Tools       │
                └─────────────┬──────────────────────┘
                              │ HTTP /api/*
                              ▼
       ┌───────────────────────────────────────────────┐
       │ Node/Express (server.js)                       │
       │ ┌──────────────┐  ┌────────────────────────┐  │
       │ │ Store (SQLite│  │ LockService (multi-dev)│  │
       │ │  better-sqlite│  │ Tuya AES ticket flow   │  │
       │ │ ↳ properties │  │ Temp-password CRUD     │  │
       │ │ ↳ rooms      │  │ Device snapshot        │  │
       │ │ ↳ smartlocks │  │ Device discovery       │  │
       │ │ ↳ tenants    │  └─────────┬──────────────┘  │
       │ │ ↳ rentals    │            │                 │
       │ └──────────────┘            │                 │
       │                             │                 │
       │ (tidak ada background poll) │                 │
       │ status lock diambil saat    │                 │
       │ user klik "Refresh live"    │                 │
       └────────────────────────┬──────────────────────┘
                                │ HTTPS, HMAC-SHA256 signed
                                ▼
                       Tuya Cloud OpenAPI
                                │
                                ▼
                       Smart Lock (Wi-Fi)
```

## Prasyarat

1. **Cloud Project di Tuya IoT Platform** dengan service ter-subscribe:
   - IoT Core
   - Authorization Token Management
   - (Untuk PIN) Industry Project Client Service / Smart Lock
2. **Akun Tuya Smart** di-link ke Cloud Project (tab Devices → Link App
   Account) dengan smart lock yang sudah di-add.
3. Node.js ≥ 18.

## Setup

```bash
npm install
cp .env.example .env   # isi kredensial Tuya
npm start
```

Buka <http://localhost:3000>. Database SQLite & folder upload akan
dibuat otomatis di `data/`.

### Auto-start (systemd)

Server dapat dijalankan sebagai systemd service supaya auto-start saat
boot dan auto-restart kalau crash. Unit file ada di
`/etc/systemd/system/luckey.service`.

```bash
# Aktifkan saat boot + jalankan sekarang
sudo systemctl enable --now luckey

# Manage
sudo systemctl status   luckey
sudo systemctl restart  luckey
sudo systemctl stop     luckey

# Lihat log realtime
sudo journalctl -u luckey -f
```

Unit menggunakan Node binary di `/root/.local/share/pnpm/node` (Node
22). Kalau Node di-upgrade, jalankan ulang prebuild untuk `better-sqlite3`:

```bash
cd /root/luckey
rm -rf node_modules/better-sqlite3/build
node node_modules/prebuild-install/bin.js  # download prebuild sesuai ABI
sudo systemctl restart luckey
```

### Konfigurasi kredensial: UI vs `.env`

Kredensial platform (Tuya & TTLock) bisa diisi via salah satu jalur:

1. **Menu Pengaturan di UI** (rekomendasi). Disimpan ke SQLite
   (`app_settings` table). Perubahan langsung aktif, tidak perlu
   restart server. Nilai di DB **selalu menang** dari env.
2. **File `.env`** (fallback). Berguna untuk first-boot tanpa UI atau
   deploy via config management. Nilai env baru dibaca kalau DB belum
   di-set / di-clear lewat tombol "Hapus dari DB".

Field rahasia (Client Secret, password) tidak pernah dikirim balik ke
browser — hanya preview 4 karakter terakhir. Mengosongkan field rahasia
saat simpan = pertahankan nilai lama.

### File `.env`

```
# Tuya — boleh dikosongkan; isi via menu Pengaturan
TUYA_BASE_URL=https://openapi-sg.iotbing.com    # sesuaikan dengan region DC
TUYA_CLIENT_ID=<Access ID>
TUYA_CLIENT_SECRET=<Access Secret>
TUYA_PROJECT_CODE=<Project Code>

# Default device — opsional. Kalau di-set, lock ini akan auto-register
# ke daftar smartlock saat server boot, dan halaman "Lock Tools" jadi
# aktif. Untuk operator yang manage banyak lock, lebih baik kosongkan
# dan daftarkan lewat menu Smartlock.
TUYA_DEVICE_ID=

# TTLock — boleh dikosongkan; isi via menu Pengaturan
# TTLOCK_BASE_URL=https://euapi.ttlock.com
# TTLOCK_CLIENT_ID=
# TTLOCK_CLIENT_SECRET=
# TTLOCK_USERNAME=
# TTLOCK_PASSWORD=

PORT=3000

# Opsional — override path data
# DB_PATH=./data/luckey.db
# UPLOADS_DIR=./data/uploads
```

## Alur Pakai

1. **Tambah properti** di menu *Properti & Kamar*: nama, alamat, catatan.
2. **Tambah kamar** ke properti tsb: nomor kamar (unik per properti),
   nama/label opsional, dan **harga sewa** (harian / bulanan / tahunan,
   isi yang relevan saja — boleh kosong).
3. **Daftarkan smartlock** di menu *Smartlock*: ketik Tuya Device ID,
   atau klik "Cari di Tuya" untuk auto-discover device di Cloud Project.
   Lalu klik **Assign kamar** untuk menghubungkannya ke nomor kamar.
4. **Tambah penyewa** di menu *Penyewa*: nama lengkap, alamat, NIK,
   nomor HP/WhatsApp, upload foto KTP & foto diri (≤ 8 MB per file).
5. **Buat sewa** di menu *Manajemen Sewa*: pilih penyewa, pilih kamar
   (otomatis terlihat ada/tidaknya lock), set tanggal mulai & berakhir.
   Centang *"Langsung generate PIN"* (default) supaya PIN langsung
   dibuat di lock pada saat sewa di-create. PIN ditampilkan di list —
   klik untuk salin & kirim ke penyewa via WhatsApp.
6. Saat sewa berakhir / penyewa pindah: klik **Cabut PIN** (PIN dihapus
   dari lock, sewa tetap tersimpan) atau **Hapus** (PIN dihapus & record
   sewa terhapus).

## REST API (highlights)

| Resource     | Endpoints                                                                 |
|--------------|---------------------------------------------------------------------------|
| Properties   | `GET/POST/PATCH/DELETE /api/properties[/:id]`                             |
| Rooms        | `GET/POST/PATCH/DELETE /api/rooms[/:id]` &mdash; query: `?property_id=`   |
| Smartlocks   | `GET /api/smartlocks?refresh=0|1` · `POST /api/smartlocks`                |
|              | `POST /api/smartlocks/:device_id/assign { room_id }`                       |
|              | `GET /api/smartlocks/discover` · `DELETE /api/smartlocks/:device_id`       |
|              | `GET /api/smartlocks/:device_id/pins`                                      |
| Tenants      | `GET/POST/PATCH/DELETE /api/tenants[/:id]` (multipart: `ktp`, `selfie`)    |
|              | `GET /api/tenants/:id/photo/ktp` · `GET /api/tenants/:id/photo/selfie`     |
| Rentals      | `GET/POST/PATCH/DELETE /api/rentals[/:id]`                                |
|              | `POST /api/rentals/:id/generate-pin` &mdash; generate + push PIN ke lock   |
|              | `POST /api/rentals/:id/revoke-pin`   &mdash; hapus PIN dari lock           |
|              | `GET  /api/rentals/:id/billing[?scheme=daily|monthly|yearly]`             |
|              | `GET/POST /api/rentals/:id/payments` · `DELETE /api/payments/:id`          |
| Revenue      | `GET /api/revenue[?from=<unix>&to=<unix>]` &mdash; stats + histori +       |
|              | outstanding rentals + breakdown per metode & properti                      |
| Dashboard    | `GET /api/dashboard`                                                       |
| Settings     | `GET /api/settings/credentials[/:platform]`                                |
|              | `PUT /api/settings/credentials/:platform` (partial; "" = clear)            |
|              | `POST /api/settings/credentials/:platform/test`                            |
| Legacy       | `GET /api/device` · `GET /api/pins` (single-device, butuh `TUYA_DEVICE_ID`)|

Body untuk `POST /api/rentals`:

```json
{
  "tenant_id": 1,
  "room_id":   3,
  "start_at": 1716115200,
  "end_at":   1721299200,
  "notes":    "Bulanan, lunas DP"
}
```

Body untuk `POST /api/rentals/:id/generate-pin` (opsional — kalau PIN tidak
diberikan, server pilih panjang sesuai platform lock: Tuya = 7 digit,
TTLock = 6 digit):

```json
{ "pin": "1234567" }
```

`GET /api/smartlocks/:device_id/pin-policy` mengembalikan policy PIN
untuk lock tersebut, mis. `{"min":4,"max":6,"generated":6,"platform":"ttlock"}`
— UI pakai ini untuk set `maxlength`/`pattern` input PIN dinamis.

## Multi-Platform Smartlock (Tuya + TTLock)

Sistem mendukung **dua platform smartlock** secara bersamaan. Setiap
row di tabel `smartlocks` punya kolom `platform` (`'tuya'` atau
`'ttlock'`) yang dipakai oleh `LockGateway` (`src/lock-gateway.js`)
untuk dispatch operasi ke client yang sesuai.

### Tuya
- `device_id` di tabel = Tuya device UUID (mis. `a35fadde097e17afbb1rha`).
- Kredensial: Cloud Project di iot.tuya.com → Access ID + Access Secret.
- Subscribe minimum: IoT Core, Authorization Token Management, Smart
  Lock (untuk PIN).
- Time unit: Unix **detik**.

### TTLock
- `device_id` di tabel = numeric **lockId** (mis. `7654321`), disimpan
  sebagai TEXT untuk konsistensi schema.
- Kredensial: developer portal (euopen.ttlock.com / open.ttlock.com)
  → Client ID + Client Secret. PLUS akun TTLock yang punya lock-nya
  (username = email, password plaintext — server otomatis MD5-hash).
- Base URL API: `https://euapi.ttlock.com` (EU) atau
  `https://api.ttlock.com` (China/Global). **Jangan** isi domain
  developer portal (sistem auto-detect & kasih error spesifik).
- Time unit: Unix **milidetik** (server otomatis convert dari detik
  di lapisan gateway).
- **Penting: lock harus terhubung ke Wi-Fi Gateway (G2/G3)** di akun
  yang sama supaya PIN bisa di-push otomatis (`addType=2`). Lock
  Bluetooth-only tanpa gateway tidak bisa di-otomasi dari server.
- Token OAuth (TTL 90 hari) di-cache di `app_settings` dengan key
  `ttlock.token.*` dan auto-refresh sebelum expired.

### Workflow
1. Buka menu **Pengaturan**, isi kredensial untuk platform yang dipakai.
   Klik **Simpan & Test koneksi** untuk verifikasi.
2. Buka menu **Smartlock** → tombol **+ Daftarkan lock** → pilih
   platform di dropdown → klik **Cari device di platform terpilih**
   untuk auto-discover, atau ketik device ID manual → **Daftarkan**.
3. **Assign kamar** sama seperti sebelumnya.
4. Generate PIN dari menu Sewa berfungsi otomatis untuk platform
   apapun — gateway routing internal.

## Smartlock Status (last seen)

Sistem **tidak** lagi melakukan polling periodik untuk mengecek
online/offline lock — itu fitur lama (heartbeat / monitor) yang sudah
dihapus. Alasannya: Tuya OpenAPI tidak menyediakan ping device yang
benar-benar synchronous, jadi flag `online` selalu telat ~3–5 menit
dari kenyataan dan menyesatkan operator.

Sebagai gantinya, kolom **"Lapor terakhir"** di menu Smartlock menampilkan
timestamp **transaksi lock/unlock** terbaru yang tercatat di shadow
Tuya. DP yang dianggap transaksi (regex
`^(unlock|lock_motor|manual_lock|closed_opened|door_)`) antara lain:

- `unlock_password`, `unlock_fingerprint`, `unlock_card`,
  `unlock_temporary`, `unlock_dynamic`, `unlock_app`, `unlock_key`,
  `unlock_request`
- `lock_motor_state` (motor benar-benar bergerak)
- `manual_lock`, `closed_opened`, `door_*`

Data ini di-cache di SQLite (kolom `last_seen_ms`). Untuk menarik data
terbaru, klik **"Refresh live"** di menu Smartlock — server akan probe
Tuya per device (sekali per klik, tanpa background polling) dan update
cache.

## PIN Flow Detil

`POST /api/rentals/:id/generate-pin` → di-dispatch ke `LockGateway`
yang membaca `smartlocks.platform` row terkait, lalu routing ke client
yang sesuai. Generic step:

1. Load rental → ambil `room_id` → cari smartlock yang assigned ke room
   ini. Kalau tidak ada → error "Kamar belum di-assign smartlock".
2. Kalau rental sudah punya PIN lama → hapus dari platform asal dulu
   (best-effort, lewat gateway).
3. Generate PIN acak sesuai platform policy (`gateway.generatePin(deviceId)`):
   Tuya = 7 digit, TTLock = 6 digit. Operator boleh override dengan PIN
   custom — server validasi sesuai policy (`{min,max}` dari client).
4. Gateway dispatch ke client yang tepat:

### Tuya — password-ticket flow (`src/lock.js`)

- `POST /v1.0/smart-lock/devices/{id}/password-ticket` → dapat
  `ticket_key` ter-enkripsi AES-ECB-PKCS7.
- Decrypt `ticket_key` pakai `clientSecret` (UTF-8) sebagai AES key.
- Encrypt PIN dengan kunci hasil decrypt, hex uppercase.
- `POST /v1.0/devices/{id}/door-lock/temp-password` dengan body
  `{ password (encrypted), password_type:"ticket", ticket_id,
     effective_time, invalid_time }` (Unix detik).

### TTLock — keyboardPwd flow (`src/ttlock.js`)

- **Wake-up primer** (`src/ttlock.js _wakeLock`): sebelum setiap
  add/delete PIN, server panggil `/v3/lock/lock` lebih dulu. Endpoint
  ini mengirim perintah "kunci pintu" — kalau pintu sudah terkunci,
  perintah no-op fisik (motor lock tidak digerakkan), tapi gateway
  tetap melakukan full BLE handshake dengan lock. Ini cara yang
  identik dengan TTLock native app sendiri saat remote-unlock — jauh
  lebih agresif dari endpoint query (`queryElectricQuantity`).
- **PENTING — aktifkan "Remote Unlock" di TTLock app**: setting ini
  ada di TTLock app → Lock Settings → Remote Unlock. Kalau OFF, server
  dapat errcode `-4043` saat panggil `/v3/lock/lock` dan otomatis
  fallback ke `queryElectricQuantity` (lebih lightweight, success rate
  lebih rendah). Tanpa Remote Unlock, lock cepat masuk deep-sleep dan
  gateway tidak bisa wake-up via BLE.
- **Wake-window memoization**: setelah sukses, skip wake selama 25
  detik supaya flow back-to-back (delete-lalu-create) tidak buang
  roundtrip. Cache per-lockId di RAM.
- **Tetap ada limit fisik**: kalau gateway/lock benar-benar tidak
  bisa terhubung (BLE deep-sleep > 1 menit, gateway offline, baterai
  habis), tidak ada API TTLock yang bisa bypass — wake-up pun gagal
  dengan errcode 1. Real PIN op tetap retry sekali (8 detik tunda),
  kalau masih gagal operator dapat instruksi sentuh keypad lock.
- `POST /v3/keyboardPwd/add` (x-www-form-urlencoded) dengan params:
  `clientId, accessToken, lockId, keyboardPwd, keyboardPwdName,
   keyboardPwdType=3 (period), startDate, endDate, addType=2 (gateway),
   date`. Timestamp dalam **milidetik** (server otomatis convert dari
  detik di interface gateway).
- PIN length: 4-6 digit (`pinPolicy = {min:4, max:6, generated:6}`).
  Spec TTLock teorinya 4-9, tapi banyak firmware lock cap di 6 — anything
  longer sering accepted di cloud tapi silently rejected di lock.
- Prerequisite: lock harus terhubung ke **Wi-Fi Gateway (G2/G3)** di
  akun TTLock yang sama. Tanpa gateway, `addType=2` ditolak.
- Catatan limit fisik: kalau lock dibiarkan deep-sleep > 60 detik **dan**
  tidak ada motion di sekitarnya, BLE radio-nya mati total — wake
  primer pun gagal. Operator perlu sentuh keypad lock untuk bangunkan
  manual. Error message yang dikembalikan ke UI sudah eksplisit
  instruksinya.

### Setelah PIN dibuat

5. Simpan `pin`, `pin_password_id` (id platform), `pin_device_id` ke
   rental record di SQLite.
6. PIN ditampilkan di UI sehingga operator bisa kirim ke penyewa via
   WhatsApp. PIN plaintext juga tersimpan di `pin-cache.json` (chmod
   600) untuk redisplay — Tuya tidak return-back password value;
   TTLock juga tidak.

## Foto KTP & Foto Diri

Upload pakai `multer`, disimpan ke `data/uploads/` dengan nama random.
Path file (filename saja, bukan absolute) disimpan di kolom `ktp_path` /
`selfie_path` tabel `tenants`. URL akses: `GET /api/tenants/:id/photo/{ktp|selfie}`
(API-gated, supaya gampang ditambah auth nanti).

Saat foto baru di-upload via PATCH, file lama otomatis dihapus.

## Skema Database

File SQLite: `data/luckey.db` (WAL mode). Tabel utama:

- `properties (id, name, address, notes, created_at)`
- `rooms (id, property_id, number, name, notes, price_daily,
  price_monthly, price_yearly, created_at)`
- `smartlocks (device_id PK, platform, name, tuya_name, room_id, notes,
  registered_at, last_status_at, last_battery, last_seen_ms)`
  &mdash; `platform` = `'tuya'` (default) atau `'ttlock'`. `last_seen_ms`
  = waktu lock/unlock terakhir di platform asal (Tuya shadow atau
  TTLock lockRecord). Untuk Tuya, `device_id` = UUID; untuk TTLock,
  `device_id` = numeric lockId (disimpan sebagai TEXT). Kolom legacy
  `last_online` masih ada di skema (supaya DB lama tetap bisa di-load)
  tapi tidak lagi di-update / di-baca. Kolom `tuya_name` historically
  Tuya-only, sekarang menyimpan label dari platform manapun.
- `app_settings (key PK, value, updated_at)` &mdash; key/value store
  untuk konfigurasi platform credentials (Tuya, TTLock) yang di-input
  via menu Pengaturan, plus cache TTLock OAuth token (`ttlock.token.*`)
  supaya tidak login ulang tiap restart.
- `tenants (id, full_name, address, nik, phone, ktp_path, selfie_path,
  notes, created_at)`
- `rentals (id, tenant_id, room_id, start_at, end_at, pin,
  pin_password_id, pin_device_id, status, notes, created_at)`
- `payments (id, rental_id, amount, paid_at, method, notes, created_at)`
  &mdash; ledger pembayaran per sewa, dipakai oleh dialog *Billing*.

Cascade behaviour:

- Hapus property → semua room ikut terhapus (ON DELETE CASCADE).
- Hapus room dengan rental aktif → ditolak (ON DELETE RESTRICT).
- Hapus smartlock → tidak mempengaruhi room.
- Set room di smartlock → room sebelumnya yang punya lock lain otomatis
  di-unassign (1 room = 1 lock).

## Catatan Scope

- **Tidak ada autentikasi.** Pastikan deploy di belakang reverse proxy
  dengan auth (Basic Auth / OAuth / VPN) sebelum publish ke internet.
- **Tidak ada audit log.** Setiap aksi langsung commit ke DB.
- **Tidak ada multi-tenant / multi-operator.** Satu instance = satu
  operator.
- **Billing & pembayaran (basic).** Setiap sewa punya tombol *Billing*
  yang menghitung tagihan berdasarkan harga kamar (harian / bulanan /
  tahunan) dan durasi sewa, plus ledger pembayaran sederhana (nominal,
  tanggal, metode, catatan). Belum ada generator invoice PDF /
  reminder otomatis — masih single-operator manual.
- **Remote unlock & offline-PIN sengaja tidak disertakan** karena
  firmware Wi-Fi lock seperti `jtmspro` / N008L sering me-reject command
  meskipun cloud balas `result: true`. PIN custom 7 digit cloud-verified
  adalah jalur yang terbukti bekerja.

## Troubleshooting

- **"Tuya menolak semua path"** saat list member / discover device →
  service belum di-subscribe di Cloud Project. Buka
  <https://iot.tuya.com> → project → Service API → subscribe service
  yang relevan (Smart Lock, IoT Core). Tunggu 1-2 menit, refresh.
- **PIN tidak masuk ke lock** → lock harus online (Wi-Fi tersambung)
  saat PIN dibuat; PIN dikirim via MQTT.
- **`signature invalid`** dari Tuya → cek jam sistem (timestamp ditolak
  kalau ±5 menit dari server Tuya).
- **`pin-cache.json`** menyimpan PIN plaintext — file ini chmod 600 &
  ada di `.gitignore`. Jangan share.
- **Folder `data/`** di `.gitignore` — backup manual kalau perlu.

## Lisensi

Internal tool. Sesuaikan dengan kebijakan organisasi Anda.
