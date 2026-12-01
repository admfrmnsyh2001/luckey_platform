# Phase 1 — Konsolidasi Semua Report · Luckey Platform

**Tanggal:** 21 September 2026  
**Peran:** QA Lead (konsolidasi saja — tanpa rekomendasi fix)  
**Sumber:** seluruh berkas hasil uji di [`docs/testing-report/`](../testing-report/) *(folder ini khusus hasil uji; dokumen fase ada di `docs/release/`)*

| Metadata | Nilai |
| -------- | ----- |
| Nama platform | **Luckey Platform** (operasi branding M-STAY) |
| Fungsi utama | Property management + booking harian + check-in QR + PIN smartlock (Tuya / TTLock BLE) |
| Target user | Tamu (marketplace), resepsionis (kiosk), operator properti, admin platform Luckey |
| Stack | Node 22 · Express · SQLite (`better-sqlite3`) · express-session · vanilla JS SPA · MQTT/BLE · Midtrans/SMTP |
| Hosting saat ini | systemd `luckey-platform` · port **7010** |

**Report yang dibaca:** Static Analysis · Unit · Integration · API · UX · Performance · Security.

---

## 1. Pola masalah yang berulang

Beberapa isu muncul di **2–4 jenis test** dengan akar yang sama. Di Master Issue List mereka digabung jadi satu baris (kolom “Ditemukan di Test” memuat semua sumber).

| Pola | Muncul di | Akar bersama |
| ---- | --------- | ------------ |
| **Otorisasi tidak merata** — helper `assertCan` / `assertPropertyAccess` ada, tapi banyak rute melewatkannya | Static (C1–C5, H2–H4) · Integration (I2) · API (A1) · Security (SEC-1, SEC-2) | Pemeriksaan lupa dipasang, bukan desain multi-tenant yang salah |
| **Validasi input lemah / status HTTP salah** | API (A2–A4, A6–A7) · Unit (T2) · Static (validasi) | Store melempar `Error` tanpa `.status`; rute tidak menolak tipe/rentang |
| **Reception & QR sebagai “bearer”** | Integration (I4) · Security (SEC-5) · UX (U9–U10) | `/api/customer` publik; UX kiosk tanpa loading/empty |
| **Fail-open sesi / production hardening** | Unit (T1) · Security (SEC-4, SEC-7, SEC-8) · Performance (scrypt DoS) | `isPlatformSession({})===true`; `NODE_ENV` tidak diset; admin default |
| **Alur bayar / status booking tidak selaras UI–API** | Integration (I3) · UX (U2, U7) · API (reject-proof mati) | `awaiting_confirmation` tidak pernah ditulis; done page buta status |
| **Performa: API cepat, wire frontend lambat** | Performance (B1–B4) · UX (responsif) | Tidak ada gzip/cache; aset gambar besar; event loop tunggal saat concurrent |
| **room_type putus antar-lapisan** | Integration (I1) · API (room create) | Store mendukung; rute admin membuang field → kamar tidak bisa dibooking |

**Dikoreksi / diturunkan severity antar-report:**

| Issue awal | Koreksi |
| ---------- | ------- |
| Static **H1** double-booking | Unit + Integration: pemanggil selalu `roomId: null` + assign punya 409; turun jadi defense-in-depth (**T3**), bukan P0 data-corruption aktif |
| Static **L4** “tidak ada test” | Sudah usang: suite unit/integration/API ada (~276 test) |

---

## 2. Total issue per severity (setelah deduplikasi)

Hitungan di bawah adalah **issue unik** setelah menggabungkan duplikat lintas report. Severity mengikuti yang **paling tinggi** yang pernah dibuktikan (runtime mengalahkan dugaan statis jika berbeda).

| Severity | Jumlah unik | Keterangan singkat |
| -------- | ----------: | ------------------ |
| **Critical** | **10** | Kredensial default, IDOR gate-reader (+ cluster otorisasi critical lain dari static), room_type putus, UX success palsu / login hilang konteks |
| **High** | **16** | Privilege assign lock, rate limit, cookie Secure, fail-open `can`, validasi harga/500, payment reject mati, scrypt/login DoS, npm audit high, dsb. |
| **Medium** | **18** | Reception auth, headers, UX major, duplikasi kode, dashboard full-scan, PinCache, copy QRIS, dsb. |
| **Low** | **9** | Naming, batas teks, a11y minor, index komposit “belum sakit”, dsb. |
| **Total unik** | **53** | Dari ~90+ entri mentah lintas 7 report |

**Catatan npm audit (terpisah dari bug aplikasi):** 15 vulns dependensi (1 critical, 11 high, 3 moderate) — dicatat di Master List sebagai satu baris agregat + merujuk Security report.

---

## 3. MASTER ISSUE LIST

| No | Issue | Ditemukan di Test | Severity | Kategori | Status |
| -: | ----- | ----------------- | -------- | -------- | ------ |
| 1 | Password admin default (`admin`/`admin1234`) masih diterima di port 7010; `ADMIN_PASSWORD` tidak di `.env` | Security (SEC-8) | Critical | Keamanan · Operasional | Open |
| 2 | Gate-reader GET/PUT/pins lintas workspace tanpa `assertPropertyAccess` (terbukti 200) | Static C1 · Integration I2 · Security SEC-1 | Critical | Keamanan · Otorisasi | Open |
| 3 | Endpoint PIN legacy tanpa otorisasi | Static C2 | Critical | Keamanan · Otorisasi | Open |
| 4 | Check-out resepsionis tanpa cek properti | Static C3 | Critical | Keamanan · Otorisasi | Open |
| 5 | Hapus kredensial pairing BLE tanpa izin memadai | Static C4 | Critical | Keamanan · Otorisasi | Open |
| 6 | QRIS/payment intent bisa diakses lintas workspace lewat `orderId` | Static C5 | Critical | Keamanan · Otorisasi | Open |
| 7 | Kamar dibuat lewat API/admin tidak menyimpan `room_type` → tidak pernah muncul di availability tamu | Integration I1 · API | Critical | Fungsional · Data | Open |
| 8 | Login di tengah booking menghapus destinasi (selalu kembali beranda) | UX U1 | Critical | UX · Fungsional | Open |
| 9 | Booking `cancelled`/non-paid tetap dibuka sebagai “Pemesanan Berhasil” + klaim QR terkirim | UX U2 | Critical | UX · Fungsional | Open |
| 10 | Cluster npm audit production (1 critical + 11 high di dependency tree) | Security (npm audit) | Critical | Keamanan · Supply chain | Open |
| 11 | Resepsionis bisa unassign smartlock via `POST …/assign` body kosong (DELETE tetap 403) | API A1 · Security SEC-2 | High | Keamanan · Otorisasi | Open |
| 12 | Tidak ada rate limit login; scrypt ~56 ms memblokir event loop | Static H5 · Security SEC-3 · Performance | High | Keamanan · Performa | Open |
| 13 | Cookie sesi tanpa flag `Secure`; `NODE_ENV` tidak `production` di systemd | Security SEC-7 | High | Keamanan · Konfigurasi | Open |
| 14 | `can({})` / sesi kosong fail-open sebagai platform admin | Unit T1 · Security SEC-4 | High | Keamanan · Desain | Open |
| 15 | Mutasi kamar tanpa `assertCan('room:write')` | Static H2 | High | Keamanan · Otorisasi | Open |
| 16 | Hapus penyewa / billing tanpa pemeriksaan peran memadai | Static H3 | High | Keamanan · Otorisasi | Open |
| 17 | Mutasi smartlock lain tanpa `assertCan('lock:write')` merata | Static H4 | High | Keamanan · Otorisasi | Open |
| 18 | Short-circuit login membocorkan keberadaan username | Static H6 | High | Keamanan · Info leak | Open |
| 19 | Error validasi & unique constraint dijawab **500** bukan 4xx | API A2 | High | API · Kualitas | Open |
| 20 | Harga kamar tidak divalidasi (string→0, negatif→null, 1e308 diterima; kamar “hilang” dari listing) | API A4 | High | Fungsional · Data | Open |
| 21 | Admin tidak bisa menolak bukti transfer; `awaiting_confirmation` tidak pernah ditulis; UI confirm/reject absen | Integration I3 · UX U7 | High | Fungsional · Bisnis | Open |
| 22 | Tidak ada security headers (CSP/XFO/XCTO); `X-Powered-By: Express` | Security SEC-6 | Medium | Keamanan · Hardening | Open |
| 23 | Reception check-in hanya butuh `qr_token` (tanpa auth kiosk) | Integration I4 · Security SEC-5 | Medium | Keamanan · Desain | Open |
| 24 | Reception: tidak ada loading saat verifikasi QR; kamar kosong gagal diam-diam | UX U9 · U10 | Medium | UX | Open |
| 25 | Tanggal search landing dibuang saat pilih properti | UX U3 | Medium | UX | Open |
| 26 | Copy “Bayar QRIS” vs UI transfer bank tidak selaras | UX U4 | Medium | UX · Konten | Open |
| 27 | Tanggal tamu diformat UTC (`toISOString`) — bisa mundur 1 hari di WIB | UX U5 | Medium | UX · Bug | Open |
| 28 | Error pay/upload memakai `alert()` native | UX U6 | Medium | UX | Open |
| 29 | Sesi admin habis → login tanpa `mode` & tanpa deep link | UX U8 | Medium | UX | Open |
| 30 | Tipe data salah pada field teks → 500 `name.trim is not a function` | API A3 | Medium | API · Info leak | Open |
| 31 | Daftar ulang `device_id` menimpa platform lock diam-diam | API A5 | Medium | Fungsional · Data | Open |
| 32 | `parseDateOnly` menerima tanggal di luar rentang (Date.UTC rollover) | Unit T2 | Medium | Fungsional · Validasi | Open |
| 33 | Static assets tanpa gzip; `Cache-Control: max-age=0` | Performance B2 | Medium | Performa · Frontend | Open |
| 34 | Hero + logo first paint ~480 KB (LCP) | Performance B3 | Medium | Performa · Frontend | Open |
| 35 | Google Fonts render-blocking | Performance B4 | Medium | Performa · Frontend | Open |
| 36 | `GET /api/dashboard` memuat seluruh tabel lalu filter di JS | Performance B5 | Medium | Performa · Backend | Open |
| 37 | PinCache tanpa TTL/prune | Performance B7 | Medium | Performa · Memori | Open |
| 38 | Sync access-log BLE berkala bisa menahan event loop | Performance B9 · Static | Medium | Performa · Operasional | Open |
| 39 | `scryptHash`/`scryptVerify` diduplikasi di dua file | Static M1 | Medium | Struktur · Duplikasi | Open |
| 40 | Permukaan tenant vs customer digandakan | Static M2 | Medium | Struktur · Duplikasi | Open |
| 41 | Import/fungsi mati di `routes.js` / frontend / BLE | Static M3 · M4 | Medium | Struktur · Dead code | Open |
| 42 | Blok `catch` kosong menyembunyikan kegagalan (esp. BLE) | Static M5 | Medium | Kualitas · Observability | Open |
| 43 | Fungsi kompleksitas ekstrem + `buildRouter` ~2490 baris | Static M6 · M7 · M8 | Medium | Struktur · Maintainability | Open |
| 44 | Concurrent availability: p95 >200 ms mulai ~50 paralel | Performance B1 | Medium | Performa · Kapasitas | Open |
| 45 | Tidak ada batas panjang field teks (nama/slug 10k chars) | API A6 | Low | Validasi | Open |
| 46 | Booking tanggal lampau diterima | API A7 · UX terkait | Low | Validasi · Bisnis | Open |
| 47 | `createBooking` tanpa penjaga ketersediaan internal (defense-in-depth) | Unit T3 · Static H1 (turun) | Low | Keamanan · Data | Open |
| 48 | Index komposit availability belum ada (OK di skala kecil) | Performance B8 | Low | Performa · DB | Open |
| 49 | Naming aktor tumpang tindih; bahasa ID/EN campur; `==` longgar | Static L1–L3 | Low | Struktur · Konsistensi | Open |
| 50 | UX minor: chip area, min checkout, step non-klik, sidebar tanpa scrim, a11y toast/modal, reception 1 breakpoint | UX U11–U17 | Low | UX · A11y | Open |
| 51 | Lighthouse book estimasi 55–70 (target >80) — dampak agregat B2–B4 | Performance · UX | Medium | Performa · Frontend | Open |
| 52 | Pagination absen di list bookings/access-logs (risiko skala) | Performance | Low | Performa · API | Open |
| 53 | H1 static “double-booking race” — dikoreksi: risiko nyata hanya multi-proses SQLite | Unit · Integration | Low | Dokumentasi · Residual | Open (monitored) |

**Status:** semua masih **Open** — belum masuk Phase 2 fix.

---

## 4. Peluang perbaikan kode (bukan bug fungsional murni)

| No | Area | Temuan | Jenis |
| -: | ---- | ------ | ----- |
| 1 | Frontend static | Tidak ada compression middleware; JS/CSS bisa −77% di wire | Performa |
| 2 | Frontend assets | Logo PNG 259 KB + hero 218 KB di landing | Performa |
| 3 | Frontend fonts | Google Fonts blocking di book & reception | Performa |
| 4 | `src/routes.js` | `buildRouter` ~2490 baris; kompleksitas tinggi | Struktur |
| 5 | `src/customer-routes.js` | `buildCustomerRouter` ~1264 baris | Struktur |
| 6 | `src/db.js` / auth | Duplikasi scrypt; tenant↔customer overlap | Duplikasi |
| 7 | `src/ttlock-ble/client.js` | Fungsi panjang, banyak `catch` kosong | Struktur |
| 8 | Dashboard API | Full table load + filter di V8 alih-alih SQL agregat | Performa |
| 9 | Session / PinCache | PinCache unbounded; sesi rolling tanpa batas bisnis jelas | Lainnya (operasional) |
| 10 | Error handling API | Inkonsistensi 400 vs 500 untuk input salah | Struktur |
| 11 | Naming | `publicSession`, guest/tenant/customer, ID/EN campur | Struktur |
| 12 | Proses | ESLint belum jadi gate CI (test sudah ada; lint belum) | Lainnya |
| 13 | SQLite scale-out | Single writer — jangan multi-instance tanpa strategi | Performa |
| 14 | Admin `app.js` | Bundle 190 KB tanpa minify/split | Performa |
| 15 | Dead code | Import/fungsi mati di routes & frontend (M3/M4) | Duplikasi / Dead code |

---

## 5. Executive Summary (non-teknis)

Luckey Platform sudah melalui tujuh putusan pengujian: analisis kode, unit, integrasi, API, UX, performa, dan keamanan. Inti bisnis—booking, bayar, QR, check-in, dan PIN ke smartlock—**berjalan** pada skala properti kecil saat ini, dan kecepatan API baca sangat baik.

Namun ada risiko yang belum pantas diabaikan sebelum go-live publik. Yang paling serius: **kata sandi admin bawaan masih bisa dipakai** di server yang jalan, beberapa menu teknis bisa diakses lintas pengelola properti, dan kamar baru yang ditambah staf **bisa tidak muncul** untuk tamu karena tipe kamar tidak tersimpan. Di sisi tamu, alur login dan halaman “berhasil” masih bisa menyesatkan (misalnya booking batal tetap terlihat sukses).

Performa server untuk pemakaian normal sudah memadai; yang tertinggal terutama tampilan web yang berat dan tanpa optimasi unduhan. Keputusan rilis: **bisa dilanjutkan dengan risiko**, asalkan perbaikan kritis keamanan dan bug kamar/UX success ditangani sebelum dipromosikan ke pengguna luas.

*(~165 kata)*

---

## 6. Keputusan awal: **GO WITH RISK**

| Opsi | Alasan |
| ---- | ------ |
| GO | Alur utama terbukti di integration test; API p95 jauh di bawah 200 ms; auth dasar & SQL injection tertutup |
| NO-GO | Belum — sistem tidak “mati total”, tapi belum aman untuk eksposur internet luas |
| **GO WITH RISK** | **Dipilih.** Boleh lanjut Phase 2 & persiapan rilis **hanya jika** issue Critical #1–#9 diprioritaskan sebelum deklarasi production-ready publik. Tanpa itu, risiko kredensial default + IDOR + kamar tidak terjual + UX success palsu tidak dapat diterima. |

**Syarat tersirat untuk naik ke GO penuh nanti (bukan rekomendasi fix teknis):**  
Critical keamanan operasional (#1, #2–#6, #13) dan critical fungsional/UX (#7–#9) harus berstatus Closed, lalu regression suite hijau.

---

## 7. Lampiran — cakupan test yang sudah ada

| Jenis | Lokasi report | Hasil ringkas |
| ----- | ------------- | ------------- |
| Static | `STATIC_ANALYSIS.md` | 23 temuan mentah (5C/6H/8M/4L) |
| Unit | `UNIT_TESTS.md` | 142 test · 3 TODO (T1–T3) |
| Integration | `INTEGRATION_TESTS.md` | 65 skenario · 4 cacat I1–I4 |
| API | `API_TESTS.md` | 69 skenario · 7 PERLU INVESTIGASI |
| UX | `UX_REVIEW.md` | 17 isu (2C/8 Major/7 Minor) |
| Performance | `PERFORMANCE.md` | API OK; frontend & concurrent jadi bottleneck |
| Security | `SECURITY_TESTS.md` | 22 probe · 6 FAIL + 2 produksi |

**Suite otomatis:** `npm test` → 276 test, 261 pass, 0 fail, 15 todo (mendokumentasikan cacat, bukan regresi merah).

---

## 8. Siap ke Phase 2?

**Ya — Phase 1 selesai.** Output dokumen ini adalah konteks wajib untuk Phase 2 (triage P0–P3, bugfix, refactor R1–R3).

Phase 2 **belum dijalankan** sesuai instruksi Phase 1 (“Jangan buat rekomendasi fix dulu”).
