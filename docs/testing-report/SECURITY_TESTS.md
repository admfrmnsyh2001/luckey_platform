# Security Test · Luckey Platform

**Tanggal:** 21 September 2026  
**Metode:** Probe aktif HTTP terhadap harness Express (`scripts/security-probe.js`) plus
pemeriksaan header/cookie pada proses produksi `127.0.0.1:7010`. Temuan mengonfirmasi
ulang isu dari [STATIC_ANALYSIS.md](./STATIC_ANALYSIS.md), [API_TESTS.md](./API_TESTS.md),
dan [INTEGRATION_TESTS.md](./INTEGRATION_TESTS.md) dengan bukti runtime.

**Stack yang diuji:** Node 22 · Express · `express-session` + SQLite store ·
`better-sqlite3` · scrypt (operator/tamu) · Midtrans webhook publik · reception API publik.

**Perintah ulang:**

```bash
node scripts/security-probe.js
```

---

## Ringkasan

| Status | Jumlah |
| ------ | -----: |
| PASS   |     16 |
| FAIL   |      6 |
| **Total skenario probe** | **22** |

| Severity temuan FAIL | Jumlah |
| -------------------- | -----: |
| Critical             |      1 |
| High                 |      3 |
| Medium               |      2 |

Ditambah **2 temuan dari inspeksi produksi** (bukan harness): cookie tanpa flag `Secure`,
dan `NODE_ENV` tidak diset sehingga pengerasan production tidak aktif.

### Verdict

Lapisan autentikasi dasar **sehat** (admin API 401 tanpa sesi, IDOR booking tamu tertutup,
SQL injection terparameterisasi, path traversal ditolak, kredensial settings terlindungi
`lock:write` / role). Celah yang masih terbuka adalah **otorisasi pada endpoint tertentu**,
**absennya rate limit & security headers**, **reception yang hanya mengandalkan
`qr_token`**, dan **konfigurasi production yang tidak mengaktifkan cookie Secure**.

---

## Tabel hasil probe

| ID | Endpoint / permukaan | Skenario | Expected | Result | Status |
| -- | -------------------- | -------- | -------- | ------ | ------ |
| S1 | `GET /api/bookings` | Tanpa sesi | 401 | 401 | PASS |
| S2 | `GET /api/properties/:id` | Operator A baca properti B | 403 | 403 | PASS |
| S3 | `GET/PUT …/gate-reader` | Operator A akses gate properti B | 403 | **GET 200, PUT 200** | **FAIL** |
| S4a | `DELETE /api/smartlocks/:id` | Resepsionis hapus lock | 403 | 403 | PASS |
| S4b | `POST …/assign` body `{}` | Resepsionis lepas lock dari kamar | 403 | **200** | **FAIL** |
| S5 | `GET/POST …/bookings/:id` | Tamu B akses booking A | 404/4xx | GET 404, cancel 4xx | PASS |
| S6 | `POST /api/properties` | SQL injection di `name` | Literal, tabel utuh | Literal, `rooms` utuh | PASS |
| S7 | `GET …/photo/../etc/passwd` | Path traversal | 4xx, tanpa isi file | 4xx, tidak bocor | PASS |
| S8a | `Set-Cookie` | HttpOnly | Ada | Ada | PASS |
| S8b | `Set-Cookie` | SameSite=Lax | Ada | Ada | PASS |
| S8c | `Set-Cookie` | Secure di production | Ada bila HTTPS | **Tidak ada di :7010** | **FAIL*** |
| S9 | `POST /api/midtrans/notification` | Signature palsu | 4xx validasi | 4xx (bukan 401) | PASS |
| S10 | `POST /api/login` ×25 gagal | Rate limit | ≥1× 429 | **Semua 401** | **FAIL** |
| S11 | `POST …/reception/check-in` | Tanpa auth kiosk | 401/403 | **200 + PIN ditulis** | **FAIL** |
| S12 | Response headers | CSP / XFO / XCTO | Minimal XCTO+XFO/CSP | **Semua null** | **FAIL** |
| S13 | `POST /api/customer/register` | Mass-assignment `role=platform` | Tidak elevate | Tidak elevate | PASS |
| S14 | `GET /api/settings/credentials` | Resepsionis | 403 | 403 | PASS |
| S15 | Stored XSS di `name` | Disimpan literal | Literal (encode di UI) | Literal | PASS† |
| S16 | Login | Sesi terbit | 200 + cookie | 200 + cookie | PASS |
| S17 | `can({}, 'lock:write')` | Fail-closed | `false` | **`true`** | **FAIL** |
| S18 | `GET /api/customer/properties` | Tanpa field sensitif | Tanpa `operator_id` | Bersih | PASS |
| S19 | Booking pending response | Tanpa PIN / QR | `qr_token` null, no pin | Sesuai | PASS |

\*S8c diverifikasi di proses produksi, bukan hanya harness.  
†PASS berarti API tidak mengeksekusi XSS; risiko tetap ada jika frontend memasukkan
`name` ke `innerHTML` tanpa escape (lihat UX/admin rendering).

---

## Temuan FAIL (detail)

### SEC-1 · Gate-reader bisa ditulis operator workspace lain · Critical

- **ID probe:** S3  
- **Endpoint:** `GET/PUT /api/properties/:id/gate-reader`  
- **Bukti:** Operator `kos-alpha` mendapat **200** pada GET dan PUT ke properti
  `kos-beta`, sementara `GET /api/properties/:id` untuk ID yang sama menolak **403**.  
- **Dampak:** Konfigurasi reader gerbang + sinkron PIN bisa diubah lintas penyewa.  
- **Saran:** `assertPropertyAccess(req, propertyId)` + `assertCan(req, 'lock:write')` pada
  semua rute gate-reader (selaras C1 / I2).  
- **File:** `src/routes.js` (~843–960)

### SEC-2 · Resepsionis bisa melepas smartlock dari kamar · High

- **ID probe:** S4b  
- **Endpoint:** `POST /api/smartlocks/:device_id/assign` dengan body `{}`  
- **Bukti:** `DELETE` ditolak 403 (`lock:write`), tapi assign kosong mengembalikan **200**
  dan `room_id` menjadi `null`.  
- **Dampak:** Kamar kehilangan lock → check-in gagal `room_lock_missing`; bypass kontrol
  peran.  
- **Saran:** `assertCan(req, 'lock:write')`; jangan artikan body kosong sebagai unassign.  
- **File:** `src/routes.js:1229+` (temuan A1)

### SEC-3 · Tidak ada rate limit pada login · High

- **ID probe:** S10  
- **Endpoint:** `POST /api/login`  
- **Bukti:** 25 percobaan password salah → semua **401**, nol **429**.  
- **Dampak:** Online password spraying; tiap percobaan operator/tamu memakan ~56 ms scrypt
  di event loop (lihat laporan performa).  
- **Saran:** Rate limit per-IP + per-username (mis. 5 gagal / 15 menit → 429); optional
  lockout progresif. Tidak ada `express-rate-limit` / setara di codebase saat ini.

### SEC-4 · `can({})` fail-open sebagai platform · High

- **ID probe:** S17  
- **Bukti:** `can({}, 'lock:write') === true` karena `isPlatformSession` menganggap
  `role == null` sebagai platform.  
- **Dampak:** Pertahanan dalam (`assertCan`) tidak aman bila suatu rute lupa
  `requireAuth` atau sesi korup. Saat ini tertolong middleware auth, tapi ini bukan
  fail-closed.  
- **Saran:** Wajibkan `scope === 'platform'` eksplisit; default tolak.  
- **File:** `src/permissions.js:131-135`

### SEC-5 · Reception check-in tanpa autentikasi kiosk · Medium

- **ID probe:** S11  
- **Endpoint:** `POST /api/customer/reception/check-in`  
- **Bukti:** Klien tanpa cookie, hanya `qr_token` + `room_id`, status **200** dan
  `createTempPassword` terpanggil.  
- **Dampak:** Pemegang token (email diteruskan, screenshot) bisa menerbitkan PIN pintu
  dari mana saja.  
- **Saran:** Token perangkat kiosk / IP allowlist / rate limit per token (temuan I4).  
- **File:** `src/auth.js` `PUBLIC_PREFIXES` mencakup `/api/customer`

### SEC-6 · Tidak ada security headers · Medium

- **ID probe:** S12 (+ produksi `:7010`)  
- **Bukti:** Tidak ada `Content-Security-Policy`, `X-Frame-Options`,
  `X-Content-Type-Options`, `Referrer-Policy`. Ada `X-Powered-By: Express`.  
- **Dampak:** Clickjacking lebih mudah; MIME sniffing; fingerprint stack.  
- **Saran:** Pasang `helmet` (atau set manual): `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY` / CSP `frame-ancestors`, hilangkan `X-Powered-By`,
  `Referrer-Policy: strict-origin-when-cross-origin`.

---

## Temuan produksi tambahan

### SEC-7 · Cookie sesi tanpa flag `Secure` di server hidup · High

- **Bukti:** Login sukses ke `http://127.0.0.1:7010` mengembalikan  
  `Set-Cookie: luckey.sid=…; Path=/; HttpOnly; SameSite=Lax` — **tanpa `Secure`**.  
- **Penyebab:** `server.js` memakai `secure: process.env.NODE_ENV === 'production'`,
  sementara `.env` / proses systemd **tidak menyetel `NODE_ENV`**.  
- **Dampak:** Di HTTP plain (atau proxy tanpa TLS termination yang benar), cookie bisa
  disadap.  
- **Saran:** Set `NODE_ENV=production` di unit systemd; atau ikat `secure` ke
  `TRUST_PROXY` / flag `SESSION_COOKIE_SECURE=true` eksplisit, bukan hanya `NODE_ENV`.

### SEC-8 · Password admin default masih diterima · Critical (operasional)

- **Bukti:** `POST /api/login` dengan `admin` / `admin1234` (default `server.js`)
  berhasil **200** di port 7010; `ADMIN_PASSWORD` tidak ada di `.env`.  
- **Dampak:** Siapa pun yang menjangkau host bisa masuk sebagai platform admin.  
- **Saran:** Wajibkan `ADMIN_PASSWORD` kuat di environment; tolak boot atau tolak login
  default di production; rotasi segera jika service pernah terekspos.

---

## Yang terbukti aman (PASS ringkas)

| Area | Hasil |
| ---- | ----- |
| Authn admin API | Semua probe tanpa sesi → 401 |
| Isolasi workspace (rute properti biasa) | 403 lintas operator |
| IDOR booking antar-tamu | 404 |
| SQL injection (input teks) | Query terparameterisasi; `DROP TABLE` tidak jalan |
| Path traversal unggahan/foto | Ditolak, tidak membocorkan `/etc/passwd` |
| Cookie HttpOnly + SameSite=Lax | Ada |
| Webhook Midtrans | Signature palsu ditolak (bukan update buta) |
| Mass assignment role saat register | Tidak elevate ke platform |
| Settings credentials | Resepsionis 403 |
| Katalog publik | Tanpa `operator_id` / hash |
| Booking pending | Tidak mengirim `qr_token` / PIN di JSON publik |

---

## Matriks ancaman vs kontrol

| Ancaman | Kontrol sekarang | Residual |
| ------- | ---------------- | -------- |
| Akses admin tanpa login | `requireAuth` | Rendah |
| IDOR antar-tamu | Cek `customer_id` | Rendah |
| IDOR antar-workspace | `assertPropertyAccess` (tidak merata) | **Tinggi** di gate-reader |
| Privilege escalation resepsionis | `assertCan` (tidak merata) | **Tinggi** di assign lock |
| Brute-force login | Scrypt saja | **Tinggi** tanpa rate limit |
| CSRF | SameSite=Lax | Sedang (aman untuk cross-site POST dasar) |
| XSS stored | API simpan literal | Sedang — bergantung encode UI |
| Session hijack over HTTP | HttpOnly | **Tinggi** tanpa Secure + NODE_ENV |
| Default credentials | Default di kode | **Kritis** di deployment ini |
| PIN minting jarak jauh | `qr_token` entropy | Sedang — token = bearer |

---

## Prioritas perbaikan

| Urutan | ID | Pekerjaan | Usaha |
| -----: | -- | --------- | ----- |
| 1 | SEC-8 | Ganti `ADMIN_PASSWORD`, set di `.env` / systemd, jangan pakai default | Kecil |
| 2 | SEC-7 | `NODE_ENV=production` + pastikan cookie `Secure` di belakang HTTPS | Kecil |
| 3 | SEC-1 | `assertPropertyAccess` + `assertCan` di semua gate-reader | Kecil |
| 4 | SEC-2 | `assertCan(lock:write)` + tolak unassign via body kosong | Kecil |
| 5 | SEC-3 | Rate limit login (IP + username) | Sedang |
| 6 | SEC-4 | Fail-closed `isPlatformSession` | Kecil |
| 7 | SEC-6 | `helmet` / security headers, matikan `X-Powered-By` | Kecil |
| 8 | SEC-5 | Auth perangkat kiosk untuk `/api/customer/reception/*` | Sedang |

---

## Dependency audit (`npm audit --production`)

Diukur saat penyusunan laporan:

| Severity | Jumlah |
| -------- | -----: |
| Critical |      1 |
| High     |     11 |
| Moderate |      3 |
| Low      |      0 |
| **Total** | **15** |

Ini celah di pohon dependensi npm, terpisah dari temuan aplikasi di atas. Tindak lanjut:
jalankan `npm audit` / `npm audit fix` (uji regresi), prioritaskan critical/high yang
reachable dari server HTTP.

---

## Cakupan yang belum diuji (batasan)

- Exploit runtime terhadap BLE/MQTT broker atau firmware ESP32  
- Fuzzing autentikasi Midtrans di production key  
- Dependency CVE scan (`npm audit`) — jalankan terpisah: `npm audit --production`  
- Pentest fisik kiosk / social engineering QR  
- TLS/HSTS di reverse proxy (di luar proses Node)

---

## Keterkaitan laporan lain

| Laporan | Irisan |
| ------- | ------ |
| [STATIC_ANALYSIS.md](./STATIC_ANALYSIS.md) | C1 gate-reader, H2–H4 missing `assertCan` |
| [API_TESTS.md](./API_TESTS.md) | A1 assign lock, A2 status 500, sapuan 401 |
| [INTEGRATION_TESTS.md](./INTEGRATION_TESTS.md) | I2, I4 reception publik |
| [PERFORMANCE.md](./PERFORMANCE.md) | Scrypt login × concurrent = vektor DoS |
| [UNIT_TESTS.md](./UNIT_TESTS.md) | T1 sesi kosong fail-open (`can({})`) |
