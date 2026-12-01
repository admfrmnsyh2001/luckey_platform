# Static Code Analysis · Luckey Platform

**Tanggal:** 21 September 2026
**Cakupan:** 30.856 baris JavaScript di 35 berkas (`src/`, `server.js`, `public/`, `scripts/`)

**Metode:** ESLint 8 dengan aturan *correctness* dan metrik kompleksitas, dijalankan dari
direktori sementara di luar repo, ditambah penelusuran manual terhadap lapisan otorisasi,
akses database, dan integrasi smartlock. Setiap temuan sudah diverifikasi dengan membaca
kode di baris yang disebut.

> Analisis statis saja. Tidak ada kode aplikasi yang diubah, dan ESLint dipasang di `/tmp`
> supaya dependensi repo tetap bersih. Temuan keamanan belum diuji eksploitasinya secara
> runtime.

---

## Ringkasan

| Prioritas | Jumlah |
| --------- | -----: |
| Critical  |      5 |
| High      |      6 |
| Medium    |      8 |
| Low       |      4 |
| **Total** | **23** |

### Temuan utama: otorisasi bocor antar-workspace

Lima kelompok endpoint mengubah data milik properti lain tanpa pemeriksaan kepemilikan.
Helper `assertPropertyAccess` dan `assertCan` sudah ada dan dipakai 43 kali di
`src/routes.js`, tapi rute gate-reader, PIN legacy, penghapusan lock BLE, QRIS, dan
check-out resepsionis melewatkannya. Ini bukan masalah desain, melainkan pemeriksaan yang
lupa dipasang, jadi perbaikannya kecil dan terlokalisasi.

---

## Critical

### C1 · Endpoint gate-reader tanpa pemeriksaan kepemilikan properti

- **File:** `src/routes.js`
- **Baris:** 843, 870, 919, 944, 960
- **Kategori:** Keamanan
- **Masalah:** Lima endpoint gate-reader memuat properti lewat `:id` tapi tidak pernah
  memanggil `assertPropertyAccess` maupun `assertCan`. Operator properti A bisa membaca,
  mengubah, men-sync, dan menghapus PIN gerbang properti B hanya dengan menebak ID. PUT dan
  DELETE di antaranya mengubah data dan mencabut PIN fisik.
- **Bukti:**
  ```js
  const prop = store.getProperty(propertyId);
  if (!prop) { /* ...404 */ }   // tidak ada cek operator
  ```
- **Saran perbaikan:** Ganti `store.getProperty(propertyId)` dengan
  `assertPropertyAccess(req, propertyId)` di kelima handler, dan tambahkan
  `assertCan(req, 'lock:write')` pada PUT / POST sync / DELETE pins.

### C2 · Endpoint PIN legacy tanpa otorisasi sama sekali

- **File:** `src/routes.js`
- **Baris:** 2927-2949
- **Kategori:** Keamanan
- **Masalah:** Endpoint legacy `POST /api/pins` dan `DELETE /api/pins/:id` menerima
  `device_id` langsung dari body atau query, lalu menulis atau menghapus PIN di smartlock
  mana pun. Tidak ada `assertCan` maupun `assertSmartlockAccess`. Siapa pun yang punya sesi
  login bisa membuat PIN di kunci milik workspace lain.
- **Bukti:**
  ```js
  const { device_id, ... } = req.body || {};
  return lock.createTempPassword({ deviceId: device_id, ... });
  ```
- **Saran perbaikan:** Kalau alur PoC lama sudah tidak dipakai, hapus kedua rute ini. Kalau
  masih perlu, tambahkan `assertCan(req, 'lock:write')` dan
  `assertSmartlockAccess(req, device_id)` sebelum memanggil gateway.

### C3 · Check-out resepsionis tanpa cek properti

- **File:** `src/customer-routes.js`
- **Baris:** 1280-1323
- **Kategori:** Keamanan
- **Masalah:** `POST /api/customer/reception/check-out` hanya dijaga
  `requireAdminOrReception` yang sekadar mengecek `req.session.authenticated`. Booking
  dicari lewat `booking_id` numerik tanpa verifikasi `property_id`. Operator workspace mana
  pun bisa men-check-out tamu milik properti lain sekaligus mencabut PIN kamarnya.
- **Bukti:**
  ```js
  let booking = /^\d+$/.test(token)
    ? store.getBooking(Number(token))
    : store.getBookingByQrToken(token);
  ```
- **Saran perbaikan:** Setelah booking ditemukan, panggil pemeriksaan kepemilikan properti
  yang sama seperti rute admin di `src/routes.js`
  (`assertPropertyAccess(req, booking.property_id)`) sebelum `updateBooking`.

### C4 · Penghapusan kredensial pairing BLE tanpa izin

- **File:** `src/routes.js`
- **Baris:** 2877-2887
- **Kategori:** Keamanan
- **Masalah:** `DELETE /api/ttlock-ble/locks/:device_id` menghapus kredensial pairing BLE
  (aesKey + admin) tanpa cek izin dan tanpa cek workspace. Menghapusnya membuat lock tidak
  bisa lagi dikendalikan Luckey dan hanya bisa dipulihkan lewat pairing ulang fisik.
- **Bukti:**
  ```js
  const ok = store.deleteTtlockBleLock(req.params.device_id);
  ```
- **Saran perbaikan:** Tambahkan `assertCan(req, 'lock:write')` dan
  `assertSmartlockAccess(req, req.params.device_id)` di awal handler. Rute
  `GET /api/ttlock-ble/locks` (baris 2761) juga perlu difilter per operator.

### C5 · QRIS bisa diakses lintas-workspace lewat orderId

- **File:** `src/routes.js`
- **Baris:** 2115-2165
- **Kategori:** Keamanan
- **Masalah:** `GET /api/payments/qris/:orderId` dan varian `/image` mencari payment intent
  hanya berdasarkan `orderId`, tanpa `assertRentalAccess` atau `assertPropertyAccess`. Rute
  ini juga tidak tercakup middleware sewa di baris 1822. Admin workspace lain yang tahu
  `orderId` bisa membaca dan me-refresh status pembayaran orang lain.
- **Bukti:**
  ```js
  let intent = store.getPaymentIntentByOrderId(orderId);   // tidak ada cek scope
  ```
- **Saran perbaikan:** Ambil `rental_id` dari intent, lalu panggil
  `assertRentalAccess(req, intent.rental_id)` sebelum mengembalikan data atau menghubungi
  Midtrans.

---

## High

### H1 · Double-booking bisa lolos karena tidak ada transaksi

- **File:** `src/db.js`
- **Baris:** 3936-3978, 4122-4139
- **Kategori:** Bug
- **Masalah:** `createBooking` melakukan INSERT mentah tanpa cek ketersediaan sama sekali,
  dan `assignBookingRoom` memanggil `listAvailableRooms` lalu `updateBooking` sebagai dua
  operasi terpisah tanpa transaksi. Dua permintaan bersamaan untuk kamar yang sama
  sama-sama melihat kamar kosong lalu sama-sama menulis.
- **Bukti:**
  ```js
  const available = this.listAvailableRooms({ ... });
  const free = available.find(...);
  return this.updateBooking(...);
  ```
- **Saran perbaikan:** Bungkus cek ketersediaan dan penulisan dalam satu
  `this.db.transaction(...)` seperti yang sudah dipakai di baris 459 dan 1913. Tambahkan
  juga partial unique index di tabel `bookings` untuk status yang mengunci kamar sebagai
  jaring pengaman.

### H2 · Mutasi kamar tanpa `assertCan('room:write')`

- **File:** `src/routes.js`
- **Baris:** 995, 1025, 1044
- **Kategori:** Keamanan
- **Masalah:** `PERMS` di `src/permissions.js` membatasi `room:write` ke platform, owner,
  dan operator. Tapi POST, PATCH, dan DELETE `/api/rooms` hanya memanggil
  `assertPropertyAccess` atau `assertRoomAccess`, tidak pernah `assertCan`. Resepsionis
  bisa membuat, mengubah, dan menghapus kamar.
- **Saran perbaikan:** Tambahkan `assertCan(req, 'room:write')` di ketiga handler sebelum
  operasi tulis.

### H3 · Hapus penyewa dan billing tanpa pemeriksaan peran

- **File:** `src/routes.js`
- **Baris:** 1582, 1611, 1626, 1639, 1661
- **Kategori:** Keamanan
- **Masalah:** `DELETE /api/tenants/:id` tidak memanggil `assertCan('tenant:delete')`, dan
  empat endpoint billing atau pembayaran penyewa tidak memanggil
  `assertCan('revenue:write')`. Semuanya hanya memakai `assertTenantAccess`. Resepsionis
  bisa menghapus penyewa dan mencatat pembayaran.
- **Saran perbaikan:** Tambahkan `assertCan(req, 'tenant:delete')` pada DELETE, dan
  `assertCan(req, 'revenue:write')` pada keempat endpoint billing dan payments.

### H4 · Mutasi smartlock tanpa `assertCan`

- **File:** `src/routes.js`
- **Baris:** 1146, 1201, 1250, 1356, 1369, 1382-1499
- **Kategori:** Keamanan
- **Masalah:** Register dan delete smartlock sudah dijaga `assertCan('lock:write')` di baris
  1111 dan 1252, tapi PATCH smartlock, assign ke kamar, set admin PIN, toggle remote unlock,
  unlock, reset keypad, test-pin, dan clock-sync tidak. `GET /api/smartlocks/discover` juga
  tanpa `assertCan` sehingga operator bisa mengenumerasi perangkat pada kredensial Tuya atau
  TTLock bersama.
- **Saran perbaikan:** Pasang `assertCan(req, 'lock:write')` pada rute yang mengubah
  konfigurasi dan `assertCan(req, 'lock:unlock')` pada rute unlock, konsisten dengan
  register dan delete yang sudah benar.

### H5 · Login tanpa rate limiting, scrypt memblokir event loop

- **File:** `server.js` · `src/customer-routes.js`
- **Baris:** `server.js` 180 · `customer-routes.js` 439
- **Kategori:** Keamanan
- **Masalah:** Tidak ada rate limiting pada `POST /api/login` maupun
  `POST /api/customer/login`. Kombinasi `scryptSync` dengan parameter default membuat brute
  force sekaligus menjadi vektor DoS karena setiap percobaan memakan CPU di event loop
  utama.
- **Saran perbaikan:** Tambahkan pembatas percobaan per IP dan per username (misalnya
  penundaan bertingkat setelah 5 kegagalan) di kedua handler login, dan pindahkan scrypt ke
  versi asinkron (`crypto.scrypt`) supaya tidak memblokir event loop.

### H6 · Short-circuit login membocorkan keberadaan username

- **File:** `src/auth.js`
- **Baris:** 124-126
- **Kategori:** Keamanan
- **Masalah:** Login platform melakukan short-circuit: `matches(suppliedUsername, username)`
  dievaluasi lebih dulu, sehingga pengecekan password dilewati kalau username salah. Selisih
  waktu respons membocorkan apakah sebuah username valid. Jalur operator punya pola serupa
  karena `scryptVerify` hanya dijalankan kalau baris user ditemukan.
- **Bukti:**
  ```js
  const platformOk =
    matches(suppliedUsername, username) && matches(suppliedPassword, password);
  ```
- **Saran perbaikan:** Evaluasi kedua perbandingan tanpa short-circuit (gunakan `&` atau
  simpan ke variabel terpisah), dan jalankan `scryptVerify` terhadap hash dummy saat user
  tidak ditemukan supaya biaya waktunya seragam.

---

## Medium

### M1 · `scryptHash` dan `scryptVerify` disalin di dua file

- **File:** `src/auth.js` · `src/customer-routes.js`
- **Baris:** `auth.js` 38-51 · `customer-routes.js` 31-44
- **Kategori:** Duplikasi
- **Masalah:** Kedua fungsi disalin kata per kata. Perubahan parameter keamanan di satu sisi
  tidak akan ikut di sisi lain, dan itu diam-diam membuat hash pelanggan dan hash operator
  tidak kompatibel.
- **Saran perbaikan:** Pindahkan keduanya ke satu modul, misalnya `src/crypto.js`, lalu
  require dari `auth.js` dan `customer-routes.js`. `auth.js` sudah mengekspor `scryptHash`,
  jadi `customer-routes.js` cukup mengimpornya.

### M2 · Permukaan tenant dan customer digandakan

- **File:** `src/db.js`
- **Baris:** 1743-1786 vs 3393-3489
- **Kategori:** Duplikasi
- **Masalah:** Seluruh permukaan tenant dan customer digandakan: `getByEmail`,
  `getByVerifyToken`, `setEmailVerification`, `markEmailVerified`, `update`, dan `delete`.
  Isinya identik kecuali nama tabel dan getter. Sekitar 150 baris duplikat yang harus diubah
  berpasangan setiap kali alur verifikasi email berubah.
- **Saran perbaikan:** Buat satu helper privat berparameter tabel, misalnya
  `_setEmailVerification(table, id, { token, expiresAt })`, lalu jadikan metode tenant dan
  customer sebagai pembungkus tipis di atasnya.

### M3 · Import dan fungsi mati di `routes.js`

- **File:** `src/routes.js`
- **Baris:** 34, 37, 39, 40, 45, 3429
- **Kategori:** Dead code
- **Masalah:** Lima simbol diimpor dari `gate-reader-sync` tapi tidak pernah dipakai:
  `runGatePinSync`, `schedulePropertyGateReconcile`, `pushRentalGatePin`,
  `removeRentalGatePin`, `resolveGatePinDeleteTarget`. Fungsi `normalizePhoneE164` di baris
  3429 juga didefinisikan tapi tidak pernah dipanggil. Diverifikasi dengan hitung
  kemunculan: masing-masing muncul tepat satu kali di file.
- **Saran perbaikan:** Hapus kelima nama dari daftar `require` dan hapus
  `normalizePhoneE164`. Kalau ada yang memang direncanakan dipakai, catat di issue, jangan
  tinggalkan di import.

### M4 · Fungsi dan konstanta mati di frontend dan client BLE

- **File:** `public/app.js` · `src/ttlock-ble/client.js`
- **Baris:** `app.js` 1893, 2101, 2610, 2850 · `client.js` 78, 79, 2030
- **Kategori:** Dead code
- **Masalah:** Empat fungsi frontend tidak pernah dipanggil: `rentalBillingBadge`,
  `rentalRow`, `unitLabel`, serta variabel `activeScheme`. Di `client.js`, konstanta
  `WAKE_SCAN_BEFORE_CONNECT_MS` dan `WAKE_SCAN_ROUNDS` mati, dan hasil `delOk` di baris 2030
  dibuang begitu saja.
- **Saran perbaikan:** Hapus fungsi dan konstanta yang mati. Untuk `delOk`, tentukan apakah
  kegagalan penghapusan harus memicu peringatan; kalau ya, periksa nilainya, kalau tidak,
  jangan tampung ke variabel.

### M5 · Blok `catch` kosong menyembunyikan kegagalan

- **File:** `src/ttlock-ble/client.js`
- **Baris:** seluruh file (27 blok)
- **Kategori:** Bug
- **Masalah:** Ada 27 blok catch kosong di `client.js`, 8 di `sdk-loader.js`, dan 7 di
  `db.js`. Untuk lapisan BLE yang memang sering gagal sebagian, sebagian di antaranya
  disengaja, tapi tidak ada yang membedakan kegagalan yang boleh diabaikan dari kegagalan
  yang menandakan kunci rusak. Pola inilah yang menyembunyikan bug PIN sebelumnya.
- **Saran perbaikan:** Minimal ubah catch kosong menjadi `this.logger.debug` dengan nama
  operasi. Untuk yang benar-benar boleh diabaikan, tulis komentar satu baris yang menyatakan
  alasannya supaya pembaca berikutnya tidak menebak.

### M6 · Empat fungsi dengan kompleksitas ekstrem

- **File:** `src/db.js` · `src/access-log.js` · `src/gate-reader-sync.js`
- **Baris:** `db.js` 577 · `access-log.js` 472 · `gate-reader-sync.js` 875
- **Kategori:** Kompleksitas
- **Masalah:** Empat fungsi melewati ambang cyclomatic complexity 15 dengan sangat jauh:
  `migrateCustomersFromTenantAuth` (42, 265 baris), `syncDeviceAccessLogs` (39),
  `buildGatePinView` (36), dan `_drainOperationLogsWarm` (34). Angka di atas 30 berarti
  jumlah jalur eksekusi praktis mustahil diuji manual.
- **Saran perbaikan:** Pecah per tanggung jawab. Untuk `migrateCustomersFromTenantAuth`,
  pisahkan deteksi baris yang perlu migrasi, pemetaan kolom, dan penulisan. Untuk
  `syncDeviceAccessLogs`, pisahkan pengambilan per platform dari normalisasi record.

### M7 · `buildRouter` sepanjang 2.490 baris dalam satu fungsi

- **File:** `src/routes.js` · `src/customer-routes.js`
- **Baris:** `routes.js` 72 · `customer-routes.js` 55
- **Kategori:** Kompleksitas
- **Masalah:** `buildRouter` adalah satu fungsi sepanjang 2.490 baris dan
  `buildCustomerRouter` 1.264 baris. Semua handler, helper, dan closure tinggal dalam satu
  scope, yang juga menjadi sebab variabel `r` dan `lock` ter-shadow di tujuh tempat (baris
  203, 370, 374, 582, 863, 2337, 2534).
- **Saran perbaikan:** Pecah menjadi modul per domain, misalnya `routes/bookings.js`,
  `routes/rentals.js`, `routes/smartlocks.js`, masing-masing menerima objek dependensi yang
  sama. Ini sekaligus menghilangkan shadowing dan memudahkan penambahan `assertCan` yang
  hilang.

### M8 · Fungsi raksasa di client BLE

- **File:** `src/ttlock-ble/client.js`
- **Baris:** 2848 (302 baris), 2389 (189 baris), 4198 (150 baris)
- **Kategori:** Kompleksitas
- **Masalah:** `getOperationLog` sepanjang 302 baris dengan retry, paging, backfill, dan
  koreksi jam bercampur dalam satu badan fungsi. `reconcileGuestPassCodes` 189 baris dan
  `pairNewLock` 150 baris. Ini file yang paling sering jadi sumber insiden, dan justru
  paling sulit ditelusuri.
- **Saran perbaikan:** Ekstrak loop paging dan logika backfill menjadi metode privat
  terpisah agar alur utama `getOperationLog` bisa dibaca dalam satu layar.

---

## Low

### L1 · Tiga konsep aktor yang tumpang tindih

- **File:** `src/db.js`
- **Baris:** 3687, 3795, 3801
- **Kategori:** Naming
- **Masalah:** Tiga konsep aktor hidup berdampingan: `guest`, `customer`, dan `tenant`.
  Alias lama masih hidup dan ditandai `@deprecated`, termasuk `listBookingsForGuest` yang
  meneruskan ke `listBookingsForCustomer` dengan komentar bahwa argumen `tenantId` sebenarnya
  bisa berisi id customer. Ambiguitas ini adalah akar masalah penghapusan penyewa yang
  berulang.
- **Saran perbaikan:** Tetapkan satu kosakata resmi, hapus alias `@deprecated`, lalu rename
  pemanggilnya. Selama masa transisi, tambahkan komentar di kepala `db.js` yang menjelaskan
  perbedaan customer (akun pemesan) dan tenant (penghuni).

### L2 · Bahasa dan konvensi penamaan tidak konsisten

- **File:** seluruh codebase
- **Baris:** —
- **Kategori:** Naming
- **Masalah:** Bahasa identifier dan pesan bercampur Indonesia dan Inggris tanpa aturan,
  misalnya `bentrok` di `db.js` 2107 berdampingan dengan `releaseBookingsForVacatedRental`.
  Konvensi konversi `snake_case` dari database ke `camelCase` juga tidak konsisten:
  `updateBooking` menerima patch `camelCase` tapi mengembalikan baris `snake_case`.
- **Saran perbaikan:** Tetapkan aturan sederhana: identifier dan komentar dalam bahasa
  Inggris, pesan yang dilihat pengguna dalam bahasa Indonesia. Untuk batas database,
  sediakan satu fungsi pemetaan agar bentuk masuk dan keluar simetris.

### L3 · Perbandingan longgar `==` dan `!=`

- **File:** `src/ttlock-ble/client.js` · `src/ttlock-ble/sdk-loader.js`
- **Baris:** `client.js` 1282 · `sdk-loader.js` 936
- **Kategori:** Bug
- **Masalah:** Dua perbandingan memakai `!=` dan `==` alih-alih varian ketat. Pada jalur yang
  menangani nilai dari SDK yang bisa berupa string atau number, koersi implisit ini mudah
  menghasilkan hasil yang tidak diinginkan.
- **Saran perbaikan:** Ganti menjadi `!==` dan `===` setelah memastikan tipe kedua sisi, atau
  normalkan dengan `Number()` lebih dulu.

### L4 · Tidak ada linter, formatter, maupun test

- **File:** `package.json`
- **Baris:** 6-9
- **Kategori:** Proses
- **Masalah:** Script hanya `start` dan `dev`. Seluruh 93 temuan lint di laporan ini bisa
  dicegah otomatis, dan 31 ribu baris tanpa satu pun test berarti setiap perubahan pada
  `db.js` diverifikasi secara manual di produksi.
- **Saran perbaikan:** Tambahkan ESLint dengan aturan yang dipakai di audit ini dan jalankan
  sebagai script `lint`. Mulai test dari yang paling berisiko: konversi waktu PIN, aturan
  ketersediaan kamar, dan perhitungan billing.

---

## Kompleksitas siklomatik tertinggi

Ambang yang dipakai adalah 15, angka yang umum dipakai sebagai batas fungsi masih bisa diuji
secara menyeluruh. Enam puluh fungsi melewatinya; sepuluh teratas di bawah. Nilai di atas 30
berarti jumlah jalur eksekusi sudah di luar jangkauan pengujian manual.

| Fungsi                           | Berkas                    | Kompleksitas |
| -------------------------------- | ------------------------- | -----------: |
| `migrateCustomersFromTenantAuth` | `db.js`                   |           42 |
| `syncDeviceAccessLogs`           | `access-log.js`           |           39 |
| `buildGatePinView`               | `gate-reader-sync.js`     |           36 |
| `_drainOperationLogsWarm`        | `ttlock-ble/client.js`    |           34 |
| `importBleRecords`               | `access-log.js`           |           29 |
| `computeBilling`                 | `routes.js`               |           28 |
| `applyCredentials`               | `mail.js`                 |           27 |
| `_withConnection`                | `ttlock-ble/client.js`    |           26 |
| `buildBillingPeriods`            | `routes.js`               |           26 |
| `updateCustomer`                 | `db.js`                   |           24 |

*Sumber: ESLint rule `complexity` pada seluruh `src`, `server.js`, `public`, dan `scripts`.*

## Fungsi terpanjang

Diukur dengan `max-lines-per-function`, tanpa menghitung baris kosong dan komentar.

| Fungsi                           | Lokasi                          | Baris |
| -------------------------------- | ------------------------------- | ----: |
| `buildRouter`                    | `src/routes.js:72`              | 2.490 |
| `buildCustomerRouter`            | `src/customer-routes.js:55`     | 1.264 |
| `openDb`                         | `src/db.js:35`                  |   345 |
| `getOperationLog`                | `src/ttlock-ble/client.js:2848` |   302 |
| `viewHome`                       | `public/book/app.js:315`        |   273 |
| `migrateCustomersFromTenantAuth` | `src/db.js:577`                 |   265 |

---

## Diperiksa dan dinyatakan aman

Hal-hal berikut sempat dicurigai lalu ditelusuri sampai tuntas dan ternyata sudah ditangani
dengan benar. Dicatat supaya tidak diaudit ulang.

| Aspek | Hasil |
| ----- | ----- |
| **SQL injection** | Semua query memakai prepared statement berparameter. Dua interpolasi template yang muncul di pemindaian aman: `PRAGMA table_info(${table})` di `db.js:861` hanya menerima nama tabel internal, dan `UPDATE smartlocks SET ${sets.join()}` di `db.js:1504` dirakit dari daftar kolom hardcoded. |
| **Path traversal pada unggahan** | Keenam pemanggilan `res.sendFile` di `routes.js` dan `customer-routes.js` menerapkan `path.basename()` pada nama file sebelum digabung dengan `uploadsDir`. |
| **Urutan mount middleware** | `app.use(auth.requireAuth)` di `server.js:183` berada sebelum semua router API. Hanya `/api/login`, `/api/logout`, dan `/api/me` yang sengaja terbuka; `/api/customer` dan webhook Midtrans dibebaskan lewat `isPublicPath` dan webhook-nya memverifikasi signature. |
| **Peringatan `no-promise-executor-return`** | 36 temuan ESLint pada pola `new Promise((r) => setTimeout(r, ms))`. Ini idiom sleep yang tidak berbahaya, bukan bug. Diabaikan dari laporan. |

---

## Urutan pengerjaan yang disarankan

Kelima temuan Critical berbagi satu akar penyebab dan satu pola perbaikan, jadi
mengerjakannya sekaligus dalam satu perubahan lebih murah daripada satu per satu. Setelah
itu H1 perlu didahulukan karena double-booking merusak data yang sudah terlanjur tersimpan
dan sulit dipulihkan, berbeda dengan temuan lain yang hanya soal akses.

| Tahap | Temuan       | Isi pekerjaan                                                                                  |    Perkiraan |
| :---: | ------------ | ---------------------------------------------------------------------------------------------- | -----------: |
|   1   | C1 – C5      | Pasang `assertPropertyAccess` dan `assertCan` pada rute yang melewatkannya                       | setengah hari |
|   2   | H1           | Bungkus cek ketersediaan dan penulisan booking dalam satu transaksi, tambah unique index         | setengah hari |
|   3   | H2 – H4      | Samakan pemeriksaan peran dengan tabel `PERMS` di seluruh rute mutasi                            | setengah hari |
|   4   | H5, H6       | Rate limit login, hilangkan short-circuit, scrypt asinkron                                       |       1 hari |
|   5   | L4           | Pasang ESLint sebagai script dan tulis test untuk konversi waktu PIN serta ketersediaan kamar    |       1 hari |
|   6   | M1 – M8      | Hapus dead code, satukan duplikasi, pecah `buildRouter` per domain                               |     bertahap |
