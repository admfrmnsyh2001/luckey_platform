# Unit Test · Luckey Platform

**Tanggal:** 21 September 2026
**Cakupan:** 6 berkas test, 142 test case, menargetkan logika inti yang diprioritaskan
laporan [Static Code Analysis](./STATIC_ANALYSIS.md)

**Framework:** `node:test` bawaan Node 22 dengan `node:assert/strict`. Tidak ada dependensi
baru yang dipasang, tidak ada build step, dan gaya CommonJS-nya konsisten dengan codebase.

**Perintah:**

```bash
npm test              # jalankan seluruh suite
npm run test:watch    # jalankan ulang otomatis saat berkas berubah
npm run test:coverage # sertakan laporan cakupan
```

> Perubahan pada kode produksi hanya berupa dua baris ekspor agar fungsi bisa diuji
> (`toLockUnixSeconds`, `computeBilling`, `buildBillingPeriods`). Tidak ada perubahan
> perilaku, sehingga service tidak perlu di-restart.

---

## Ringkasan

| Status    | Jumlah  |
| --------- | ------: |
| Lolos     |     139 |
| Gagal     |       0 |
| TODO      |       3 |
| **Total** | **142** |

Tiga entri TODO bukan test yang rusak, melainkan cacat nyata yang ditemukan saat menulis
test. Keduanya dicatat lewat opsi `{ todo: ... }` milik `node:test` sehingga terlaporkan
tanpa membuat suite merah, dan akan otomatis berubah hijau begitu kodenya diperbaiki.

### Sebaran per berkas

| Berkas                              | Total | Lolos | TODO | Fokus                                        |
| ----------------------------------- | ----: | ----: | ---: | -------------------------------------------- |
| `test/db-normalizers.test.js`       |    33 |    32 |    1 | Normalisasi input sebelum masuk database     |
| `test/time-conversion.test.js`      |    24 |    24 |    0 | Konversi waktu PIN smartlock                 |
| `test/payment-notification.test.js` |    23 |    23 |    0 | Konfigurasi transfer bank & email QR         |
| `test/permissions.test.js`          |    22 |    21 |    1 | Matriks peran dan batas otorisasi            |
| `test/billing.test.js`              |    21 |    21 |    0 | Penagihan sewa berbasis periode              |
| `test/room-availability.test.js`    |    19 |    18 |    1 | Ketersediaan kamar & penjaga double-booking  |

Setiap fungsi yang diuji punya minimal tiga kasus: happy path, edge case, dan error case.

---

## Strategi mocking

Dependensi yang benar-benar eksternal diganti stub, seluruhnya terkumpul di
`test/helpers/fixtures.js`:

| Dependensi                | Penanganan                                                     |
| ------------------------- | -------------------------------------------------------------- |
| SMTP (`mailer`)           | `stubMailer()` merekam tiap panggilan, bisa disetel gagal       |
| Pengaturan (`store`)      | `stubSettingsStore()` mengembalikan nilai in-memory             |
| Environment (`process.env`) | Diinjeksi eksplisit sebagai argumen, tidak membaca `.env`     |
| Jam sistem (`Date.now`)   | `t.mock.timers.enable({ apis: ['Date'] })` membekukan waktu     |
| SQLite (`Store`)          | Database `:memory:` sungguhan, bukan mock — lihat catatan       |

### Kenapa SQLite tidak di-mock

SQLite di sini adalah library tertanam dalam proses, bukan layanan eksternal lewat jaringan.
Memalsukannya justru akan menyembunyikan kelas bug yang paling ingin kita tangkap: kesalahan
SQL pada kueri ketersediaan kamar. `Store(':memory:')` memberi database sungguhan yang mulai
dari skema kosong di tiap test, tidak menyentuh disk, dan hilang begitu proses selesai —
jadi tetap terisolasi penuh tanpa kehilangan daya uji.

---

## Apa yang diuji

### 1. Konversi waktu PIN smartlock · `test/time-conversion.test.js`

Menguji `toLockUnixSeconds` (`src/customer-routes.js`) dan modul `src/lock-event-time.js`.
Ini akar penyebab bug PIN yang terkirim ke email tapi ditolak smartlock: milidetik yang
dikirim apa adanya ke `createTempPassword` membuat jendela berlaku PIN melompat ke tahun
~58000.

Yang dikunci: konversi milidetik ke detik, deteksi satuan di ambang `1e12`, pembulatan ke
bawah, penolakan nol dan nilai negatif, penolakan `NaN` dan `Infinity`, serta batas bawah
timestamp 2020-01-01 dan toleransi clock skew 24 jam ke depan untuk event lock.

### 2. Ketersediaan kamar · `test/room-availability.test.js`

Menguji `listAvailableRooms` dan `assignBookingRoom`.

Yang dikunci: kamar yang sudah dibooking hilang dari daftar, booking back-to-back
diizinkan karena rentang bersifat setengah terbuka, overlap sebagian tetap memblokir,
kamar tanpa harga harian tidak pernah ditawarkan, pembatalan membebaskan kembali kamar,
filter `roomType` bekerja, dan `assignBookingRoom` menolak kamar bentrok dengan status 409.

### 3. Penagihan sewa · `test/billing.test.js`

Menguji `computeBilling` (`src/routes.js`). Fungsi ini membaca `Date.now()` untuk
menentukan periode berjalan, jadi seluruh test membekukan jam ke 15 Januari 2026. Tanpa itu
hasilnya berubah setiap hari.

Yang dikunci: pemilihan skema otomatis (tahunan mengalahkan bulanan mengalahkan harian),
kelayakan skema menurut durasi sewa, penghormatan terhadap `billing_scheme` tersimpan dan
override eksplisit, alokasi pembayaran berurutan antar-periode, `billing_extra_periods`,
status `no_price` saat harga nol atau kosong, serta ketahanan terhadap nominal negatif dan
non-numerik.

### 4. Matriks otorisasi · `test/permissions.test.js`

Menguji `can`, `normalizePropertyRole`, `sessionPropertyRole`, dan `publicSession`
(`src/permissions.js`).

Temuan H2 sampai H4 pada laporan analisis statis muncul karena sejumlah rute tidak pernah
memanggil `can()`, bukan karena matriksnya salah. Test ini mengunci matriks sebagai kontrak
sehingga saat rute-rute itu diperbaiki, tidak ada yang diam-diam melonggarkan izinnya.

Yang dikunci: platform admin lolos semua izin terdaftar, resepsionis tidak boleh
`room:write` / `tenant:delete` / `revenue:*`, hanya platform yang boleh `lock:write`, peran
tidak dikenal jatuh ke `operator`, alias `admin` dan `property_admin` dipetakan ke `owner`,
dan izin yang tidak terdaftar selalu ditolak.

### 5. Pembayaran & notifikasi · `test/payment-notification.test.js`

Menguji `getBankTransferConfig`, `isBankTransferConfigured`,
`paymentInstructionsForBooking`, dan `sendBookingPaidQrEmail` (`src/bank-transfer.js`).

Yang dikunci: pengaturan database menang atas environment, berbagai ejaan nilai "mati"
(`false`, `0`, `off`) semuanya menonaktifkan, nilai kosong jatuh ke default, store yang
melempar saat dibaca tidak menjatuhkan konfigurasi, berita transfer memakai pola
`MSTAY-<id>`, dan email QR tidak pernah dipanggil saat booking tanpa `guest_email` atau
tanpa `qr_token`.

### 6. Normalisasi input · `test/db-normalizers.test.js`

Menguji `normalizeSlug`, `normalizeEmail`, `parseDateOnly`, dan `roomTypeLabel`
(`src/db.js`). Keempatnya berjalan di batas input sebelum data masuk database, jadi
perilakunya menentukan apa yang tersimpan permanen.

---

## Koreksi terhadap temuan H1

Severity temuan double-booking pada laporan analisis statis terlalu tinggi.

Penelusuran ulang menunjukkan `store.createBooking` hanya punya satu pemanggil, yaitu
`src/customer-routes.js:830`, dan pemanggil itu selalu mengirim `roomId: null` setelah
memvalidasi ketersediaan per tipe kamar lewat `listAvailableRoomTypes`. Tidak ada `await`
di antara cek dan insert. Karena `better-sqlite3` sinkron dan Node single-threaded, urutan
itu atomik dalam satu proses.

Penetapan kamar yang sebenarnya terjadi lewat `assignBookingRoom`, yang memang sudah
menolak bentrok dengan status 409 — sudah dibuktikan lewat test. Risiko nyata yang tersisa
hanya jika aplikasi dijalankan multi-proses di atas file SQLite yang sama.

---

## Cacat yang ditemukan saat menulis test

### T1 · Sesi kosong gagal terbuka menjadi platform admin

- **File:** `src/permissions.js`
- **Baris:** 131-135
- **Test:** `test/permissions.test.js` · "sesi kosong gagal terbuka menjadi platform admin"
- **Masalah:** `can({}, 'lock:write')` mengembalikan `true`. `isPlatformSession`
  memperlakukan `session.role == null` sebagai platform, sedangkan `assertCan` memanggil
  `can(req.session || {}, perm)`. Yang menahan hanya `requireAuth` di lapisan atas, bukan
  lapisan izin itu sendiri.
- **Saran perbaikan:** Balik defaultnya menjadi fail-closed — perlakukan sesi tanpa `scope`
  maupun `role` sebagai tidak berwenang, dan wajibkan `scope: 'platform'` eksplisit
  dipasang saat login platform berhasil.

### T2 · Tanggal di luar rentang diterima secara diam-diam

- **File:** `src/db.js`
- **Baris:** 4456-4460
- **Test:** `test/db-normalizers.test.js` · "bulan dan hari di luar rentang seharusnya ditolak"
- **Masalah:** Regex `parseDateOnly` hanya memeriksa bentuk `YYYY-MM-DD`, lalu menyerahkan
  nilainya ke `Date.UTC` yang menggulung angka berlebih. Akibatnya `2026-13-45` menjadi
  14 Februari 2027, `2026-02-30` menjadi 2 Maret 2026, dan `2026-00-00` menjadi
  30 November 2025.
- **Saran perbaikan:** Setelah parsing, bandingkan kembali komponen tahun, bulan, dan hari
  hasil `Date` dengan angka masukan; kembalikan `null` jika tidak sama persis.

### T3 · `createBooking` belum punya penjaga ketersediaan internal

- **File:** `src/db.js`
- **Test:** `test/room-availability.test.js` · "createBooking sendiri belum punya penjaga ketersediaan"
- **Masalah:** Fungsi ini menerima `roomId` apa pun tanpa memeriksa bentrok. Saat ini aman
  karena satu-satunya pemanggil selalu mengirim `null` (lihat koreksi H1 di atas), tapi
  tidak ada yang mencegah pemanggil baru melewati validasi.
- **Saran perbaikan:** Bungkus pemeriksaan ketersediaan dan `INSERT` dalam satu transaksi
  `better-sqlite3` di dalam `createBooking`, sama seperti yang sudah dilakukan
  `assignBookingRoom`. Ini defense-in-depth, bukan perbaikan bug aktif.

### Catatan penamaan

`publicSession` terbaca seperti "sesi anonim" padahal fungsinya adalah serializer sesi untuk
`/api/me`. Bukan bug, tapi sempat menyesatkan saat penulisan test. Nama seperti
`serializeSessionForClient` akan lebih jujur.

---

## Cakupan kode

| Modul                 | Baris  | Cabang | Fungsi |
| --------------------- | -----: | -----: | -----: |
| `lock-event-time.js`  |   100% |   100% |   100% |
| `bank-transfer.js`    |   100% | 93,75% |   100% |
| `permissions.js`      | 86,92% | 86,54% | 58,33% |
| `settings.js`         | 80,25% | 83,33% |    25% |
| `db.js`               | 29,66% | 57,14% | 19,73% |
| `routes.js`           | 12,05% | 84,76% |    60% |
| `customer-routes.js`  |  2,83% |   100% | 14,29% |
| **Seluruh berkas**    | **28,84%** | **84,47%** | **49,28%** |

Angka baris `routes.js` dan `customer-routes.js` rendah karena `buildRouter` dan
`buildCustomerRouter` yang masing-masing ribuan baris tidak pernah dieksekusi oleh unit
test. Cabang `routes.js` justru tinggi di 84,76% karena percabangan `computeBilling`
tercakup rapat. Total keseluruhan didominasi berkas rute, gateway smartlock, dan integrasi
Midtrans yang belum disentuh.

---

## Langkah lanjutan yang disarankan

| Urutan | Pekerjaan                                                                 |
| -----: | ------------------------------------------------------------------------- |
|      1 | Perbaiki T1 (fail-closed pada sesi kosong) — dampak keamanan terbesar      |
|      2 | Perbaiki T2 (validasi rentang tanggal) — murah dan terlokalisasi           |
|      3 | Tambah integration test untuk rute otorisasi pada temuan C1-C5 dan H2-H4   |
|      4 | Perbaiki T3 sebagai defense-in-depth saat menyentuh `createBooking`        |
|      5 | Jalankan `npm test` di CI agar regresi tertangkap sebelum deploy           |
