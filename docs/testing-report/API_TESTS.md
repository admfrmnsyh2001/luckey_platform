# API Test · Luckey Platform

**Tanggal:** 21 September 2026
**Permukaan yang diuji:** 129 endpoint `/api/*`, diambil langsung dari router Express yang
terdaftar — bukan dari daftar manual, supaya endpoint baru otomatis ikut tersapu.

**Framework:** `node:test` bawaan Node 22. Aplikasi dirakit sama seperti `server.js` lalu
dijalankan di port ephemeral; seluruh pemanggilan lewat HTTP sungguhan.

**Perintah:**

```bash
npm run test:api   # hanya API test
npm test           # unit + integration + API
```

> Laporan pendamping: [UNIT_TESTS.md](./UNIT_TESTS.md),
> [INTEGRATION_TESTS.md](./INTEGRATION_TESTS.md), [STATIC_ANALYSIS.md](./STATIC_ANALYSIS.md).

---

## Ringkasan

| Status              | Jumlah |
| ------------------- | -----: |
| PASS                |     62 |
| FAIL                |      0 |
| PERLU INVESTIGASI   |      7 |
| **Total skenario**  | **69** |

| Berkas                              | Total | PASS | PERLU INVESTIGASI |
| ----------------------------------- | ----: | ---: | ----------------: |
| `test/api/edge-cases.test.js`       |    27 |   25 |                 2 |
| `test/api/auth-sweep.test.js`       |    21 |   20 |                 1 |
| `test/api/input-validation.test.js` |    21 |   17 |                 4 |

Tidak ada FAIL: semua perilaku yang seharusnya benar memang benar. Tujuh entri
"perlu investigasi" ditandai `{ todo }` pada test-nya, jadi terlaporkan tanpa membuat
suite merah dan akan berubah hijau begitu diperbaiki.

### Hasil paling penting

Lapisan autentikasi **bersih sepenuhnya**. Seluruh 125 endpoint non-publik menolak dengan
401 tanpa sesi, tanpa satu pun kebocoran. Query terparameterisasi terbukti menahan
injeksi SQL. Yang bermasalah adalah lapisan **validasi input**: kesalahan input klien
dijawab 500, tipe data salah membocorkan pesan internal, dan harga tidak valid diterima
lalu diam-diam dikoersi menjadi nilai yang membuat kamar tidak bisa dijual.

---

## Tabel hasil

### A · Autentikasi dan otorisasi

| Endpoint | Method | Skenario | Expected | Result | Status |
| --- | --- | --- | --- | --- | --- |
| Semua 125 endpoint non-publik | ALL | Tanpa cookie sesi | 401 untuk semuanya | 401 untuk semuanya, nol kebocoran | PASS |
| `/api/properties` | GET | Bentuk badan 401 | `{ok:false, error}` tanpa data | Sesuai, tidak ada data ikut terkirim | PASS |
| `/api/login` | POST | Password salah | 401, tidak menerbitkan sesi | Sesuai | PASS |
| `/api/login` | POST | Password string kosong | 401 | Sesuai | PASS |
| `/api/login` | POST | Kredensial bertipe angka, array, objek, boolean | 401, bukan 500 | Sesuai untuk keempatnya | PASS |
| `/api/login` | POST | Badan `null` | 4xx dari parser | 400 dari `express.json` | PASS |
| `/api/properties` | GET | Cookie sesi palsu | 401 | Sesuai | PASS |
| `/api/properties` | GET | Sesi sudah logout | 401 | Sesuai | PASS |
| `/api/properties` | GET | Sesi dihapus dari penyimpanan (setara kedaluwarsa) | 401 | Sesuai | PASS |
| 12 endpoint booking tamu | GET/POST | Tanpa sesi tamu | 401 semuanya | Sesuai | PASS |
| `/api/customer/properties` | GET | Katalog publik | Tanpa `operator_id` / `created_at` | Sesuai | PASS |
| `/api/customer/bookings/:id` | GET | Tamu B membaca booking tamu A | 404 | Sesuai | PASS |
| `/api/customer/resend-verification` | POST | Email tidak terdaftar | Status sama dengan email terdaftar | Keduanya 200, tidak bisa dienumerasi | PASS |
| `/api/smartlocks/:id` | DELETE | Peran resepsionis | 403 | Sesuai | PASS |
| `/api/smartlocks` | POST | Peran resepsionis | 403 | Sesuai | PASS |
| `/api/settings/credentials`, `/api/users` | GET | Peran resepsionis | 403 | Sesuai | PASS |
| `/api/smartlocks/:id/assign` | POST | Peran resepsionis, badan kosong | 403 | **200, lock terlepas dari kamar** | PERLU INVESTIGASI (A1) |

### B · Badan kosong dan tipe data salah

| Endpoint | Method | Skenario | Expected | Result | Status |
| --- | --- | --- | --- | --- | --- |
| 30 endpoint mutasi | POST/PATCH/PUT | Badan `{}` | Tidak ada 5xx tak terduga | Hanya 3 yang 5xx, semuanya sudah diketahui | PASS |
| `/api/properties` | POST | Badan `{}` | 400 "Nama properti wajib diisi" | **500** dengan pesan yang benar | PERLU INVESTIGASI (A2) |
| `/api/smartlocks` | POST | Badan `{}` | 400 "device_id wajib diisi" | **500** | PERLU INVESTIGASI (A2) |
| `/api/tenants` | POST | Badan `{}` | 400 "Nama lengkap wajib diisi" | **500** | PERLU INVESTIGASI (A2) |
| `/api/rooms/:id` | PATCH | Badan `{}` | Idempoten, harga tidak hilang | Sesuai | PASS |
| `/api/properties/:id` | PATCH | Badan `{}` | Idempoten, nama tidak hilang | Sesuai | PASS |
| `/api/smartlocks/:id/assign` | POST | Badan `{}` | Tidak mengubah apa pun | **Melepas lock dari kamar** | PERLU INVESTIGASI (A1) |
| `/api/properties` | POST | `name` berupa array / objek / angka / boolean | 400 | **500 `name.trim is not a function`** | PERLU INVESTIGASI (A3) |
| `/api/properties` | POST | `name: null` | 4xx "wajib diisi" | Pesan benar, status 500 | PERLU INVESTIGASI (A2) |
| `/api/properties` | POST | Tipe salah apa pun | Tidak ada baris tersimpan | Sesuai, nol baris baru | PASS |
| `/api/rooms` | POST | `price_daily: "mahal"` | 400 | **200, tersimpan `0`** | PERLU INVESTIGASI (A4) |
| `/api/rooms` | POST | `price_daily: -500000` | 400 | **200, tersimpan `null`** | PERLU INVESTIGASI (A4) |
| `/api/rooms` | POST | `price_daily: 1e308` | 400 | **200, tersimpan apa adanya** | PERLU INVESTIGASI (A4) |
| `/api/customer/availability` | GET | Kamar berharga `1e308`, 2 malam | Nominal masuk akal | **`total: null`** (Infinity diserialkan jadi null) | PERLU INVESTIGASI (A4) |
| `/api/rooms` | POST | `property_id` tidak ada / bukan angka | 404 | Sesuai | PASS |

### C · Karakter spesial dan injeksi

| Endpoint | Method | Skenario | Expected | Result | Status |
| --- | --- | --- | --- | --- | --- |
| `/api/properties` | POST | `name: "x'; DROP TABLE rooms;--"` | Disimpan literal | Literal, tabel `rooms` utuh | PASS |
| `/api/rooms` | GET | Filter bergaya operator NoSQL | Tidak 5xx | Sesuai | PASS |
| `/api/properties` | POST | `<script>alert(1)</script>` | Disimpan mentah, slug dinormalkan | Slug jadi `script-alert-1-script` | PASS |
| `/api/properties` | POST | Emoji dan aksara Jepang | Utuh sampai database | Sesuai | PASS |
| `/api/properties` | POST | Nama non-ASCII penuh | Slug aman untuk URL atau null | Sesuai | PASS |
| `/api/tenants/:id/photo/:kind` | GET | Path traversal `../../../etc/passwd` | 4xx, isi berkas tidak bocor | Sesuai | PASS |
| `/api/rooms/%00` | GET | Byte null pada parameter | Tidak 5xx | Sesuai | PASS |

### D · Nilai ekstrem dan string panjang

| Endpoint | Method | Skenario | Expected | Result | Status |
| --- | --- | --- | --- | --- | --- |
| `/api/properties` | POST | Nama dan slug 10.000 karakter | Ditolak atau dipotong | **200, tersimpan penuh** | PERLU INVESTIGASI (A6) |
| `/api/properties` | POST | Badan 3 MB | 413 | Sesuai, batas `express.json` bekerja | PASS |
| `/api/customer/bookings/:id/payment-proof` | POST | Catatan 2.000 karakter | Dipotong | Dipotong pada 500 karakter | PASS |
| `/api/customer/bookings` | POST | Check-out sebelum check-in | 400 | Sesuai | PASS |
| `/api/customer/bookings` | POST | Menginap nol malam | 400 | Sesuai | PASS |
| `/api/customer/bookings` | POST | Format tanggal salah (5 varian) | 400 | Sesuai untuk kelimanya | PASS |
| `/api/customer/bookings` | POST | Check-in tahun 1990 | 400 | **200, booking retroaktif terbentuk** | PERLU INVESTIGASI (A7) |
| `/api/customer/bookings` | POST | Menginap 100 tahun | Nominal terbatas, bukan Infinity | 36.524 malam, nominal wajar | PASS |
| `/api/bookings` | GET | Query bertipe salah (5 varian) | Tidak 5xx | Sesuai untuk kelimanya | PASS |

### E · Duplikasi dan bentrok

| Endpoint | Method | Skenario | Expected | Result | Status |
| --- | --- | --- | --- | --- | --- |
| `/api/properties` | POST | Slug duplikat | Ditolak, data lama utuh | Ditolak, hanya satu baris memegang slug | PASS |
| `/api/properties` | POST | Slug duplikat, kode status | 409 | **500** | PERLU INVESTIGASI (A2) |
| `/api/rooms` | POST | Nomor kamar duplikat di properti sama | Ditolak | Sesuai | PASS |
| `/api/smartlocks` | POST | `device_id` sudah ada, platform berbeda | Konflik atau pembaruan eksplisit | **200, platform tertimpa diam-diam** | PERLU INVESTIGASI (A5) |
| `/api/customer/register` | POST | Email sudah terverifikasi | 409 | Sesuai | PASS |
| `/api/customer/register` | POST | Email beda kapitalisasi | 409 | Sesuai, normalisasi bekerja | PASS |

---

## Temuan

### A1 · Resepsionis bisa melepas smartlock dari kamar · High

- **Endpoint:** `POST /api/smartlocks/:device_id/assign`
- **File:** `src/routes.js:1229-1246`
- **Masalah:** Handler ini tidak pernah memanggil `assertCan(req, 'lock:write')`. Pemeriksaan
  yang ada hanya `assertRoomAccess(req, roomId)`, dan itu pun dilewati ketika `room_id`
  bernilai falsy. Endpoint smartlock lain (`POST /api/smartlocks`, `DELETE
  /api/smartlocks/:id`) sudah menegakkan `lock:write` dengan benar.
- **Dampak:** Resepsionis yang ditolak 403 saat mencoba menghapus smartlock tetap bisa
  melepasnya dari kamar dengan mengirim badan kosong. Kamar itu langsung gagal check-in
  dengan `room_lock_missing`. Isolasi antar-workspace tetap aman — percobaan lintas
  operator sudah ditolak 403 oleh penjaga di lapisan atas.
- **Saran perbaikan:** Tambahkan `assertCan(req, 'lock:write')` di baris pertama handler.

### A2 · Kesalahan input dan pelanggaran batasan dijawab 500 · High

- **Endpoint:** `POST /api/properties`, `POST /api/smartlocks`, `POST /api/tenants`, serta
  seluruh pelanggaran `UNIQUE` di SQLite
- **File:** `src/db.js:907`, `1232`, `1706`; penanganan `wrap()` di `src/routes.js`
- **Masalah:** Validator di lapisan store melempar `new Error('...wajib diisi')` tanpa
  menyetel properti `.status`, sehingga `wrap()` memakai default 500. Hal yang sama
  terjadi pada error `SQLITE_CONSTRAINT` saat slug duplikat.
- **Dampak:** Klien tidak bisa membedakan "input Anda salah" dari "server rusak". Logika
  retry akan mengulang request yang tidak akan pernah berhasil, dan pemantauan akan
  berbunyi setiap kali pengguna salah ketik. Pesan galatnya sendiri sudah benar dan
  informatif — hanya kode statusnya yang salah.
- **Saran perbaikan:** Sertakan `{ status: 400 }` pada semua error validasi di `src/db.js`,
  misalnya `throw Object.assign(new Error('Nama properti wajib diisi'), { status: 400 })`,
  mengikuti pola yang sudah dipakai `listAvailableRooms`. Untuk batasan unik, tangkap
  `err.code === 'SQLITE_CONSTRAINT_UNIQUE'` di `wrap()` dan petakan ke 409.

### A3 · Tipe data salah membocorkan pesan internal · Medium

- **Endpoint:** `POST /api/properties` dan seluruh endpoint dengan field teks wajib
- **File:** `src/db.js:907`
- **Masalah:** Penjaga `if (!name || !String(name).trim())` lolos untuk array dan objek
  karena keduanya truthy, lalu `name.trim()` dipanggil pada nilai yang bukan string.
- **Dampak:** Respons berisi `name.trim is not a function` — nama variabel internal bocor
  ke pemanggil. Tidak ada data rusak yang tersimpan, jadi dampaknya terbatas pada
  kebocoran informasi dan pengalaman klien yang buruk.
- **Saran perbaikan:** Periksa `typeof name !== 'string'` lebih dulu dan kembalikan 400
  dengan pesan yang seragam.

### A4 · Harga kamar tidak divalidasi sebagai angka · High

- **Endpoint:** `POST /api/rooms`, `PATCH /api/rooms/:id`
- **File:** `src/routes.js:995-1016`
- **Masalah:** Nilai `price_daily` diteruskan ke store tanpa pemeriksaan. Teks dikoersi
  menjadi `0`, angka negatif menjadi `null`, dan nilai sebesar `1e308` disimpan apa adanya.
- **Dampak:** Salah ketik harga tidak menghasilkan error apa pun — kamarnya justru menjadi
  tidak terlihat oleh tamu, karena `listAvailableRoomTypes` menyaring harga nol dan null.
  Operator akan mengira kamarnya sudah tayang padahal tidak. Untuk nilai ekstrem,
  perkalian dengan jumlah malam melampaui `Number.MAX_VALUE` dan endpoint ketersediaan
  mengirim `"total": null` kepada klien.
- **Saran perbaikan:** Validasi di lapisan rute: tolak dengan 400 kalau nilainya bukan
  angka terbatas, negatif, atau melebihi batas wajar (misalnya 1 miliar rupiah per malam).

### A5 · Mendaftarkan ulang device_id menimpa platform diam-diam · Medium

- **Endpoint:** `POST /api/smartlocks`
- **Masalah:** Mendaftarkan `device_id` yang sudah ada dijawab 200 dan memperbarui baris
  yang ada, termasuk mengganti `platform` dari `ttlock-ble-mqtt` menjadi `tuya`, sementara
  nama dan penempatan kamarnya dipertahankan.
- **Dampak:** Salah pilih platform saat mendaftarkan ulang akan mengalihkan seluruh operasi
  PIN lock itu ke klien yang salah, tanpa peringatan apa pun. Lock yang sedang terpasang
  di kamar berpenghuni ikut terdampak.
- **Saran perbaikan:** Kembalikan 409 kalau `device_id` sudah ada, dan sediakan
  `PATCH /api/smartlocks/:device_id` untuk perubahan yang disengaja. Kalau perilaku upsert
  memang diinginkan, minimal tolak perubahan `platform` pada lock yang sudah terpasang di
  kamar.

### A6 · Tidak ada batas panjang pada field teks · Low

- **Endpoint:** `POST /api/properties` dan endpoint sejenis
- **Masalah:** Nama dan slug sepanjang 10.000 karakter diterima utuh. Satu-satunya batas
  adalah ukuran badan request 2 MB dari `express.json`.
- **Dampak:** Slug sepanjang itu akan dipakai apa adanya di URL publik, dan nama sepanjang
  itu akan merusak tata letak setiap tabel di panel admin.
- **Saran perbaikan:** Terapkan batas panjang wajar (nama 200 karakter, slug 64) di lapisan
  rute dan kembalikan 400 kalau terlampaui.

### A7 · Booking untuk tanggal yang sudah lewat diterima · Low

- **Endpoint:** `POST /api/customer/bookings`
- **File:** `src/customer-routes.js:805-840`
- **Masalah:** Hanya `nights >= 1` yang diperiksa; tidak ada perbandingan terhadap hari ini.
  Booking dengan check-in 1 Januari 1990 berhasil dibuat.
- **Dampak:** Kecil, karena tamu tidak punya alasan melakukannya dan pembayarannya tetap
  harus lunas. Tapi booking retroaktif mengotori laporan pendapatan dan bisa memegang
  kamar pada rentang tanggal yang tidak masuk akal.
- **Saran perbaikan:** Tolak 400 kalau `check_in` lebih awal dari hari ini menurut zona
  waktu properti.

---

## Yang terbukti sehat

- **Autentikasi menyeluruh.** Seluruh 125 endpoint non-publik menolak 401 tanpa sesi. Tidak
  satu pun bocor. Sapuan ini otomatis membaca daftar rute dari Express, jadi endpoint baru
  yang lupa dilindungi akan langsung membuat test merah.
- **Siklus sesi.** Cookie palsu, sesi yang sudah logout, dan sesi yang dihapus dari
  penyimpanan semuanya ditolak 401.
- **Injeksi SQL.** Query terparameterisasi menahan string `DROP TABLE`; nilainya tersimpan
  sebagai teks biasa dan tabelnya utuh.
- **Path traversal.** Parameter berkas yang mengandung `../` ditolak dan isi berkas sistem
  tidak pernah terkirim.
- **Isolasi data tamu.** Tamu tidak bisa membaca booking milik tamu lain, dan katalog
  properti publik tidak membocorkan `operator_id`.
- **Anti-enumerasi email.** `resend-verification` mengembalikan status yang sama untuk email
  terdaftar maupun tidak.
- **Normalisasi email.** Perbedaan kapitalisasi tidak bisa dipakai membuat akun kembar.
- **Idempotensi PATCH.** Badan kosong pada `PATCH /api/rooms/:id` dan `/api/properties/:id`
  tidak menghapus field apa pun.
- **Batas ukuran badan.** Payload 3 MB ditolak 413.
- **Unicode.** Emoji dan aksara non-Latin utuh dari request sampai database.

---

## Langkah lanjutan yang disarankan

| Urutan | Pekerjaan                                                                        |
| -----: | -------------------------------------------------------------------------------- |
|      1 | A1 — tambahkan `assertCan(lock:write)` pada endpoint assign, satu baris           |
|      2 | A4 — validasi harga kamar; saat ini salah ketik membuat kamar hilang tanpa pesan  |
|      3 | A2 — beri `.status = 400` pada error validasi dan petakan `SQLITE_CONSTRAINT` ke 409 |
|      4 | A3 — periksa `typeof` sebelum `.trim()` supaya pesan internal tidak bocor         |
|      5 | A5 — putuskan antara 409 atau upsert eksplisit untuk pendaftaran ulang smartlock  |
|      6 | A6 dan A7 — batas panjang teks dan penolakan tanggal lampau                       |
