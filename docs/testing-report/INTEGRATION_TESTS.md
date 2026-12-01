# Integration Test · Luckey Platform

**Tanggal:** 21 September 2026
**Alur yang diuji:** tamu daftar → verifikasi email → cari kamar → booking → bayar →
terima QR → check-in di reception → PIN ditulis ke smartlock → email PIN → check-out admin

**Framework:** `node:test` bawaan Node 22, tanpa dependensi baru. Aplikasi Express dirakit
sama persis seperti `server.js` lalu dijalankan di port ephemeral, dan setiap skenario
memanggilnya lewat HTTP sungguhan dengan cookie jar per peran.

**Perintah:**

```bash
npm run test:integration   # hanya integration test
npm test                   # unit + integration
```

> Alur ini dipilih karena menjadi sumber hampir semua insiden produksi yang ditangani
> belakangan: PIN tidak cocok antara email dan smartlock, kamar tidak bisa di-assign, dan
> sewa yang tidak terlepas. Laporan unit test terpisah ada di [UNIT_TESTS.md](./UNIT_TESTS.md).

---

## Ringkasan

| Status    | Jumlah |
| --------- | -----: |
| Lolos     |     60 |
| Gagal     |      0 |
| TODO      |      5 |
| **Total** | **65** |

| Berkas                                      | Total | Lolos | TODO |
| ------------------------------------------- | ----: | ----: | ---: |
| `test/integration/access-control.test.js`   |    30 |    25 |    5 |
| `test/integration/checkin-errors.test.js`   |    23 |    23 |    0 |
| `test/integration/booking-checkin.test.js`  |    12 |    12 |    0 |

Lima entri TODO adalah cacat nyata yang ditemukan selama pengujian. Test-nya menuliskan
perilaku yang **seharusnya**, ditandai `{ todo }` supaya terlaporkan tanpa membuat suite
merah, dan akan berubah hijau begitu kodenya diperbaiki.

### Temuan utama

Alur intinya sehat — PIN yang sampai ke email terbukti identik dengan yang ditulis ke
smartlock, dalam satuan waktu yang benar, dan tidak pernah dikirim kalau lock menolak.
Tapi tiga cacat lintas modul muncul justru karena diuji sebagai satu rangkaian:

1. **Tidak ada cara menyetel tipe kamar lewat aplikasi.** Kamar yang dibuat dari panel
   admin permanen tidak bisa dibooking tamu.
2. **Kebocoran otorisasi gate-reader antar-workspace terbukti nyata,** bukan sekadar
   dugaan dari pembacaan kode.
3. **Admin tidak punya jalan menolak bukti transfer palsu;** booking sudah lunas dan QR
   sudah terkirim sebelum admin sempat melihat.

---

## Dependency: real vs mock

| Komponen                  | Status   | Alasan                                                                 |
| ------------------------- | -------- | ---------------------------------------------------------------------- |
| Express + routing         | **Real** | Lapisan yang justru paling sering jadi sumber cacat integrasi           |
| `express-session` + cookie | **Real** | Siklus sesi lintas request adalah bagian dari alur yang diuji           |
| `SqliteSessionStore`      | **Real** | Persistensi sesi ikut diverifikasi                                      |
| Lapisan auth & permissions | **Real** | Isolasi antar-workspace tidak bisa diuji kalau dipalsukan               |
| SQLite (`Store`)          | **Real** | Mode `:memory:`, library tertanam — memalsukannya menyembunyikan bug SQL |
| Multer + disk uploads     | **Real** | Direktori sementara per test, dihapus saat selesai                      |
| Pembuatan QR (`qrcode`)   | **Real** | Murni CPU, tanpa jaringan                                               |
| Gateway smartlock         | **Mock** | Perangkat fisik lewat MQTT/BLE; tidak deterministik dan tidak tersedia  |
| SMTP (`mailer`)           | **Mock** | Layanan eksternal; test tidak boleh mengirim email sungguhan            |
| Midtrans                  | **Mock** | API pihak ketiga berbayar; alur yang diuji memakai transfer bank        |
| MQTT broker & BLE bridge  | **Mock** | Stub pasif, tidak dipakai jalur ini                                     |

Mock smartlock dan mailer bersifat **merekam**, bukan sekadar mengembalikan nilai. Test
bisa memeriksa PIN persis apa yang dikirim ke perangkat mana, dalam satuan apa, dan
berapa kali. Ini yang memungkinkan verifikasi "PIN di email == PIN di lock == PIN di
database" secara langsung.

Tidak ada cache terpisah di sistem ini; `PinCache` adalah berkas JSON lokal milik jalur
Tuya dan tidak tersentuh alur booking, jadi tidak ikut diuji di sini.

Harness-nya ada di `test/helpers/app.js`.

---

## Skenario test

### Bagian A · alur utama (`booking-checkin.test.js`)

| # | Skenario | Expected | Actual |
| -: | -------- | -------- | ------ |
| 1 | Tamu mendaftar | Email verifikasi terkirim, token di email sama dengan di database, login ditolak 403 sebelum verifikasi lalu 200 setelahnya | Sesuai |
| 2 | Booking sebelum profil lengkap | 400 `guest_profile_incomplete`, lalu 200 setelah NIK, alamat, KTP, dan selfie diunggah | Sesuai |
| 3 | Cek ketersediaan | Tipe `standard` muncul, `available: 2`, total = harga harian × malam | Sesuai |
| 4 | Buat booking | Status `pending_payment`, nominal dihitung server (500.000), `room_id` masih null | Sesuai |
| 5 | Unggah bukti transfer | Status jadi `paid`, QR terbit, email QR terkirim dengan lampiran PNG, `qr_email_sent_at` tercatat | Sesuai |
| 6 | Admin melihat booking | Booking muncul di `/api/bookings` dengan path bukti, berkasnya bisa diunduh balik | Sesuai |
| 7 | Reception lihat kamar | Hanya kamar bertipe sama yang ditawarkan (101, 102) | Sesuai |
| 8 | Check-in | PIN ditulis ke `lock-101`, waktu dalam Unix **detik**, PIN identik di lock, database, dan email | Sesuai |
| 9 | Efek samping check-in | Baris `rentals` terbentuk, sisa kamar kosong turun jadi 1 | Sesuai |
| 10 | Check-in ulang | 409 `already_checked_in`, tidak ada penulisan PIN kedua | Sesuai |
| 11 | Check-out admin | PIN dicabut dari lock dengan `passwordId` yang sama, kolom PIN dibersihkan | Sesuai |

Skenario 8 adalah inti regresi bug PIN. Yang diperiksa bukan hanya "check-in berhasil",
tapi empat hal sekaligus: perangkat tujuan benar, `effectiveTime` dan `invalidTime` di
bawah `1e12` (artinya detik, bukan milidetik), nilai PIN sama persis di tiga tempat, dan
urutan tulis-ke-lock mendahului kirim-email.

### Bagian B · penanganan error lintas modul (`checkin-errors.test.js`)

| #  | Skenario | Expected | Actual |
| --: | -------- | -------- | ------ |
| 12 | Smartlock menolak PIN | 502 `lock_pin_failed`, **tidak ada email PIN**, database tidak menyimpan PIN yatim, status tetap `paid` | Sesuai |
| 12d | Coba lagi setelah lock pulih | Check-in berhasil, PIN email cocok dengan database, total dua percobaan tercatat | Sesuai |
| 13 | Kamar tanpa smartlock | 400 `room_lock_missing`, gateway dan mailer tidak tersentuh sama sekali | Sesuai |
| 14 | SMTP mati saat check-in | Check-in **tetap** berhasil, PIN tetap tercatat, tamu masih bisa melihat status lewat lookup | Sesuai |
| 15 | SMTP mati saat pendaftaran | 502 `smtp_send_failed`, akun tetap tersimpan dengan token, kirim ulang berhasil setelah pulih | Sesuai |
| 16 | Validasi QR dan status | Token palsu 404, token kosong 400, booking belum lunas 400 dengan status disebut di pesan | Sesuai |

Perbedaan penanganan antara skenario 12 dan 14 disengaja dan penting. Kegagalan lock
**membatalkan** check-in, karena PIN yang tidak masuk pintu tidak boleh pernah sampai ke
tamu. Kegagalan email **tidak** membatalkan, karena PIN sudah aktif di pintu — membatalkan
justru meninggalkan PIN hidup tanpa catatan di sistem.

### Bagian C · sesi dan otorisasi (`access-control.test.js`)

| #  | Skenario | Expected | Actual |
| --: | -------- | -------- | ------ |
| 17 | Siklus sesi admin | 401 sebelum login, cookie terbit dan tersimpan di tabel `sessions`, dipakai ulang lintas request, 401 lagi setelah logout | Sesuai |
| 18 | Isolasi workspace | Operator hanya melihat propertinya sendiri, 403 saat membaca atau menulis properti lain, 403 saat mendaftarkan smartlock | Sesuai |
| 19 | Gate-reader lintas workspace | Seharusnya 403 | **200 — lihat I2** |
| 20 | Reception tanpa autentikasi | Kiosk tanpa cookie bisa lookup dan memicu penulisan PIN; token acak tetap 404 | Sesuai (lihat I4) |
| 21 | `room_type` lewat rute admin | Seharusnya tersimpan | **Diabaikan — lihat I1** |
| 22 | Menolak bukti transfer palsu | Seharusnya ada jalannya | **Tidak ada — lihat I3** |

---

## Cacat yang ditemukan

### I1 · Tidak ada cara menyetel tipe kamar lewat aplikasi · Critical

- **File:** `src/routes.js`
- **Baris:** 997-1015 (POST), 1029-1038 (PATCH)
- **Kategori:** Kehilangan data antar-lapisan
- **Masalah:** Kedua handler tidak pernah membaca `room_type` dari request body.
  `store.createRoom` dan `store.updateRoom` sudah mendukung parameter `roomType`
  (`src/db.js:1229` dan `1281`), tapi tidak ada satu pun pemanggil yang mengirimnya —
  seluruh penyebutan `roomType` di lapisan rute hanyalah filter baca. Panel admin juga
  tidak punya field-nya.
- **Dampak:** `listAvailableRoomTypes` menyaring `room_type IS NULL`, jadi setiap kamar
  yang dibuat lewat panel admin **permanen tidak terlihat oleh tamu dan tidak bisa
  dibooking**. Sebelas kamar di database produksi punya tipe hanya karena nilainya pernah
  ditulis di luar aplikasi; kamar berikutnya tidak akan seberuntung itu.
- **Bukti:** Skenario 21 — `POST /api/rooms` dengan `room_type: 'standard'` mengembalikan
  `room_type: null`, dan pencarian ketersediaan mengembalikan daftar kosong. Kamar yang
  sama dibuat langsung lewat store langsung muncul.
- **Saran perbaikan:** Tambahkan `room_type` ke destructuring POST lalu teruskan sebagai
  `roomType`. Untuk PATCH, ikuti pola field harga: `if ('room_type' in body)
  patch.roomType = body.room_type;`. Tambahkan juga dropdown tipe kamar di form kamar
  pada panel admin.

### I2 · Endpoint gate-reader bisa ditulis operator workspace lain · Critical

- **File:** `src/routes.js`
- **Baris:** 843, 870, 944
- **Kategori:** Keamanan · otorisasi
- **Masalah:** Ketiga handler memuat properti dari `:id` tanpa memanggil
  `assertPropertyAccess`. Ini mengonfirmasi temuan C1 pada laporan analisis statis, kali
  ini dengan bukti runtime, bukan pembacaan kode.
- **Dampak:** Operator `kos-alpha` berhasil membaca konfigurasi gate-reader milik
  `kos-beta`, **memasang perangkat gate-reader ke properti itu**, dan membaca daftar PIN
  gerbangnya. Sebagai pembanding, `GET /api/properties/:id` untuk properti yang sama
  menolak dengan 403 — jadi mekanismenya ada, hanya tidak dipasang di rute ini.
- **Bukti:** Skenario 19 — tiga panggilan lintas workspace mengembalikan 200 sementara
  rute kontrol mengembalikan 403.
- **Saran perbaikan:** Ganti `store.getProperty(propertyId)` dengan
  `assertPropertyAccess(req, propertyId)` di ketiga handler, dan tambahkan
  `assertCan(req, 'lock:write')` pada handler PUT.

### I3 · Admin tidak bisa menolak bukti transfer palsu · High

- **File:** `src/db.js:4159`, `src/routes.js:413`
- **Kategori:** Logika bisnis
- **Masalah:** `submitBookingPaymentProof` langsung memanggil `markBookingPaid` begitu
  berkas diunggah. Status `awaiting_confirmation` dibaca di sepuluh tempat tapi **tidak
  pernah ditulis oleh kode mana pun**, sehingga `POST /api/bookings/:id/reject-proof`
  yang mensyaratkan status itu tidak akan pernah bisa dijangkau.
- **Dampak:** Tamu yang mengunggah gambar apa pun langsung berstatus lunas dan menerima QR
  check-in sebelum admin sempat memeriksa. Satu-satunya pemulihan adalah membatalkan
  booking, setelah QR telanjur terkirim.
- **Bukti:** Skenario 22 — unggah bukti membuat status `paid` dan mengirim QR;
  `confirm-payment` menolak 400 "tidak menunggu pembayaran"; `reject-proof` menolak 400
  "tidak menunggu konfirmasi"; hitungan baris berstatus `awaiting_confirmation` nol.
- **Saran perbaikan:** Putuskan satu dari dua arah. Kalau verifikasi manual memang
  diinginkan, ubah `submitBookingPaymentProof` agar menulis `awaiting_confirmation` dan
  pindahkan pengiriman QR ke `confirm-payment`. Kalau pelunasan otomatis memang
  disengaja, hapus `reject-proof` sebagai kode mati dan dokumentasikan bahwa pembatalan
  adalah jalur koreksinya.

### I4 · Endpoint reception sepenuhnya tanpa autentikasi · Medium

- **File:** `src/auth.js:28`
- **Kategori:** Keamanan · desain
- **Masalah:** `/api/customer` termasuk `PUBLIC_PREFIXES`, dan handler reception tidak
  memasang `requireGuest` maupun pemeriksaan lain. `qr_token` menjadi satu-satunya rahasia
  yang melindungi pembuatan PIN pintu.
- **Dampak:** Siapa pun yang memegang token — email yang diteruskan, tangkapan layar, atau
  riwayat peramban kiosk — bisa memicu check-in dan penerbitan PIN dari mana saja, tanpa
  perlu berada di properti. Endpoint `assignable-rooms` juga memaparkan inventaris kamar
  tanpa autentikasi.
- **Bukti:** Skenario 20 — klien tanpa cookie sama sekali berhasil melakukan lookup dan
  check-in penuh, termasuk penulisan PIN ke lock.
- **Saran perbaikan:** Beri kiosk sesi perangkatnya sendiri, misalnya token perangkat
  berumur panjang yang disimpan saat kiosk didaftarkan, lalu wajibkan token itu pada
  seluruh rute `/api/customer/reception/*`. Kalau itu terlalu berat untuk sekarang,
  minimal batasi berdasarkan alamat IP properti dan beri rate limit pada percobaan token.

---

## Yang terbukti sehat

Hal-hal berikut diverifikasi berjalan benar dan kini terkunci oleh test:

- **Satuan waktu PIN.** `effectiveTime` dan `invalidTime` dikirim dalam Unix detik. Test
  secara eksplisit menolak nilai berukuran milidetik, yaitu penyebab bug PIN sebelumnya.
- **Urutan lock sebelum email.** PIN tidak pernah dikirim ke tamu kecuali smartlock sudah
  menerimanya lebih dulu.
- **Konsistensi PIN tiga arah.** Nilai di email, di kolom `bookings.pin`, dan di perintah
  `createTempPassword` selalu identik.
- **Tidak ada PIN yatim.** Saat lock gagal, tidak ada PIN yang tersimpan di database dan
  status booking tidak berubah, sehingga check-in bisa diulang bersih.
- **Harga dihitung server.** Nominal diambil dari harga kamar di database, bukan dari
  payload klien.
- **Isolasi workspace pada rute utama.** Properti, kamar, dan pendaftaran smartlock sudah
  menolak akses lintas operator dengan benar.
- **Persistensi sesi.** Cookie login bertahan lintas request dan tersimpan di tabel
  `sessions`, serta benar-benar mati setelah logout.
- **Pencabutan PIN saat check-out.** `passwordId` yang dicabut sama dengan yang diterbitkan
  saat check-in.

---

## Langkah lanjutan yang disarankan

| Urutan | Pekerjaan                                                                     |
| -----: | ----------------------------------------------------------------------------- |
|      1 | Perbaiki I1 — kamar baru saat ini tidak bisa dijual sama sekali                |
|      2 | Perbaiki I2 — kebocoran otorisasi lintas penyewa yang sudah terbukti runtime   |
|      3 | Putuskan arah I3 lalu rapikan salah satu cabangnya                             |
|      4 | Rancang autentikasi perangkat kiosk untuk I4                                   |
|      5 | Jalankan `npm test` di CI supaya keempatnya tidak diam-diam muncul lagi        |
