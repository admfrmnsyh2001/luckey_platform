# Performance Analysis · Luckey Platform

**Tanggal:** 21 September 2026  
**Metode:** Benchmark in-process terhadap harness Express yang sama dengan produksi
(`scripts/perf-benchmark.js`), plus pengukuran aset & latency terhadap proses
`luckey-platform` di `127.0.0.1:7010`. Lighthouse CLI terpasang, tapi Chrome/Chromium
tidak tersedia di host — skor frontend diestimasi dari anggaran aset + header HTTP.

**Stack yang diukur (placeholder kosong diganti dari repo):**

| Lapisan | Teknologi |
| ------- | --------- |
| Runtime | Node.js 22, proses tunggal `server.js` |
| HTTP | Express 4, `express-session` + `SqliteSessionStore` |
| Database | SQLite via `better-sqlite3` (sinkron, WAL), file `data/luckey.db` (~0,47 MB) |
| Auth | Platform: timing-safe string compare; tamu/operator: scrypt (~56 ms/verifikasi) |
| Integrasi | MQTT + TTLock BLE, Midtrans, SMTP, multer upload |
| Frontend | Vanilla JS SPA (hash router), CSS sendiri, Google Fonts |

**Endpoint utama yang diuji:**  
`/api/customer/properties`, `/api/customer/availability`, `/api/customer/reception/lookup`,  
`/api/me`, `/api/properties`, `/api/rooms`, `/api/bookings`, `/api/rentals`, `/api/smartlocks`,  
`/api/dashboard`, `/api/access-logs`, plus aset statis `/book/*`.

**Data produksi saat uji:** 1 properti, 11 kamar, 15 booking, 21 access log.  
**Data harness:** 20 kamar + 8 booking lunas untuk beban kueri availability.

---

## Ringkasan eksekutif

Pada skala data sekarang, **API read path sangat cepat** (p95 single-user 1–3 ms, jauh di
bawah target 200 ms). Bottleneck muncul saat **konkurensi**, bukan saat query tunggal:
Node single-thread + SQLite membuat p95 availability naik di atas 200 ms mulai ~50
request paralel. Frontend yang menahan skor Lighthouse: **tidak ada gzip**,
**`Cache-Control: max-age=0`**, hero/logo besar, dan Google Fonts blocking.

Tidak ada indikasi memory leak di jalur request HTTP (+0,3 MB heap setelah 2000 request).
Risiko pertumbuhan memori ada di **PinCache tanpa TTL** dan **dashboard yang memuat
seluruh tabel ke memori**.

---

## Metrik saat ini

### 1. Response time endpoint (single-user, 40 iterasi, 3 warmup)

Target: **p95 &lt; 200 ms**.

| Endpoint | p50 | p95 | max | vs target |
| -------- | --: | --: | --: | --------- |
| `GET /api/customer/properties` | 1,1 ms | 1,3 ms | 1,5 ms | PASS |
| `GET /api/customer/availability` | 1,6 ms | 2,3 ms | 6,7 ms | PASS |
| `GET /api/customer/reception/lookup` | 0,9 ms | 1,0 ms | 1,1 ms | PASS |
| `GET /api/me` | 1,0 ms | 1,3 ms | 4,8 ms | PASS |
| `GET /api/properties` | 1,1 ms | 1,3 ms | 9,2 ms | PASS |
| `GET /api/rooms` | 1,4 ms | 1,6 ms | 1,6 ms | PASS |
| `GET /api/bookings` | 1,4 ms | 1,6 ms | 7,5 ms | PASS |
| `GET /api/rentals` | 1,2 ms | 1,4 ms | 1,4 ms | PASS |
| `GET /api/smartlocks` | 1,7 ms | 2,2 ms | 11,9 ms | PASS |
| `GET /api/dashboard` | 1,7 ms | 2,5 ms | 12,8 ms | PASS |
| `GET /api/access-logs` | 1,1 ms | 1,4 ms | 1,5 ms | PASS |
| Produksi `GET /api/customer/properties` | ~2 ms | — | — | PASS |

**Catatan login:** `POST /api/login` platform ~3–11 ms (bukan scrypt). Login tamu /
operator memakai **scrypt ~56 ms** per verifikasi — masih di bawah 200 ms, tapi akan
mendominasi p95 login saat ada serangan brute-force atau trafik tinggi.

### 2. Kapasitas concurrent (availability)

Target degradasi: p95 menembus 200 ms.

| Concurrency | Total req | RPS | p50 | p95 | Error |
| ----------: | --------: | --: | --: | --: | ----: |
| 1 | 4 | 859 | 1,1 ms | 1,4 ms | 0 |
| 10 | 40 | 651 | 9,7 ms | 36 ms | 0 |
| 25 | 100 | 658 | 16 ms | **127 ms** | 0 |
| 50 | 200 | 390 | 49 ms | **442 ms** | 0 |
| 100 | 400 | 561 | 73 ms | **548 ms** | 0 |
| 200 | 800 | 614 | 72 ms | **814 ms** | 0 |

`GET /api/bookings` (admin, cookie sesi) lebih tahan: p95 masih **127 ms** pada 100
concurrent.

**Estimasi kapasitas sebelum degradasi terasa:**

| Skenario | Perkiraan aman |
| -------- | -------------- |
| Baca katalog / availability (publik) | **~20–25 concurrent** tetap nyaman (p95 &lt; 100 ms) |
| Melewati target 200 ms p95 | Mulai **~50 concurrent** pada availability |
| Throughput puncak read-only di mesin ini | **~400–800 RPS** (antri di event loop, bukan DB) |
| Write path (booking + upload + scrypt + email/lock) | Jauh lebih rendah; 1 proses + SQLite write lock |

Ini **satu proses Node + satu file SQLite**. Menambah worker tanpa memisahkan write
tidak membantu (SQLite writer tunggal).

### 3. Memory / kebocoran

| Pengukuran | Hasil |
| ---------- | ----- |
| Heap sebelum 2000× availability | 21,1 MB |
| Heap sesudah (+ `gc`) | 21,4 MB |
| Delta | **+0,3 MB** |
| RSS | 207 → 222 MB (fluktuasi allocator; heap stabil) |

**Kesimpulan jalur request:** tidak ada leak jelas.

**Risiko pertumbuhan jangka panjang (bukan leak klasik, tapi unbounded growth):**

| Sumber | File | Risiko |
| ------ | ---- | ------ |
| `PinCache.byId` tanpa TTL/prune | `src/pin-cache.js` | Map PIN lama tumbuh selamanya di memori + disk |
| `GET /api/dashboard` memuat **semua** properties/rooms/locks/tenants/rentals lalu filter di JS | `src/routes.js:2527-2535` | Heap naik linier dengan data; p95 akan naik |
| Sync access-log BLE tiap 15 menit | `server.js:292-295` | Bisa menahan event loop lama (sudah ada komentar di kode) |
| Sesi rolling 30 hari | `server.js` + `session-store.js` | Tabel `sessions` tumbuh; sudah ada prune per jam |

### 4. Query database

Target optimasi: **&gt; 100 ms**.

Pada skala sekarang, **tidak ada query Store yang mendekati 100 ms**:

| Method | n panggilan | mean | max |
| ------ | ----------: | ---: | --: |
| `listAvailableRoomTypes` | 1595 | 0,29 ms | 8,7 ms |
| `listAvailableRooms` | 1595 | 0,15 ms | 7,2 ms |
| `listBookings` | 571 | 0,17 ms | 11,0 ms |
| `resolvePropertyRef` / `getPropertyBySlug` | 1595 | 0,07 ms | 11,3 ms |

`EXPLAIN QUERY PLAN` untuk availability memakai `rooms_property_idx` dan
`bookings_room_idx` — plan sudah masuk akal.

**Yang akan melambat saat data membesar (belum terasa sekarang):**

1. `listAvailableRooms` memakai dua subquery `NOT IN` overlapping bookings + rentals,
   difilter `property_id` + status + rentang waktu — **tidak ada index komposit**
   `(property_id, status, check_in_at)` / `(room_id, status, check_in_at)`.
2. `GET /api/dashboard` = N full-table load + filter di V8, bukan SQL `COUNT` /
   `WHERE end_at … LIMIT`.
3. `listBookings` / `listAccessLogs` tanpa pagination di UI akan menarik seluruh riwayat.

### 5. Frontend / Lighthouse (estimasi)

Lighthouse penuh **tidak dijalankan** (tidak ada Chrome di host). Estimasi berdasarkan
payload + header produksi:

| Aset | Ukuran | Gzip potensial | Cache header produksi |
| ---- | -----: | -------------: | --------------------- |
| `/book/app.js` | 53,9 KB | **12,1 KB** (−78%) | `public, max-age=0` · **tanpa** `Content-Encoding` |
| `/book/style.css` | 27,1 KB | 5,9 KB | sama |
| `/book/stay-hero.jpg` | 218 KB | (sudah compressed) | sama |
| `/book/luckey-logo.png` | 259 KB | konversi WebP jauh lebih kecil | sama |
| `/app.js` (admin) | 190 KB | **44 KB** (−77%) | di belakang auth (302 bila belum login) |
| `/reception/jsQR.min.js` | 128 KB | ~40 KB gzip (perkiraan) | sama |
| Google Fonts (Sora / DM Sans) | external RTT | — | render-blocking CSS |

**Estimasi skor Lighthouse Performance (mobile, 4G lambat):**

| Permukaan | Estimasi | vs target &gt; 80 |
| --------- | -------: | ----------------- |
| Book landing | **55–70** | Gagal — hero+logo ~480 KB, fonts blocking, JS/CSS tanpa gzip/cache |
| Book setelah gzip+cache+image | **80–90** | Capai target dengan perbaikan di bawah |
| Admin (setelah login) | **50–65** | `app.js` 190 KB tanpa minify/gzip |
| Reception | **60–75** | `jsQR` 128 KB + kamera (Lighthouse terbatas untuk kiosk) |

Produksi saat ini: `Cache-Control: public, max-age=0` dan **tidak ada**
`compression` middleware — setiap reload mengunduh ulang seluruh JS/CSS.

---

## Bottleneck yang ditemukan

| # | Bottleneck | Severity | Bukti |
| - | ---------- | -------- | ----- |
| B1 | Event loop tunggal: p95 meledak di concurrent ≥ 50 | **High** | Availability p95 442 ms @50, 814 ms @200 |
| B2 | Static assets tanpa gzip + `max-age=0` | **High** | Header produksi; gzip bisa menghemat ~77% JS/CSS |
| B3 | Gambar brand/hero terlalu besar untuk LCP | **High** | Logo PNG 259 KB + hero JPG 218 KB di first paint book |
| B4 | Google Fonts render-blocking | **Medium** | `book/index.html` + reception memuat CSS Google sebelum konten |
| B5 | Dashboard full-table scan di aplikasi | **Medium** | `routes.js:2527-2535` — O(n) memori & CPU |
| B6 | Login tamu terikat scrypt ~56 ms (sengaja, tapi jadi ceiling) | **Medium** | Diukur di host ini |
| B7 | PinCache tanpa prune | **Medium** | `pin-cache.js` — map tumbuh tanpa batas |
| B8 | Index komposit availability belum ada | **Low** *sekarang* / **High** *bila ≥10k booking* | Plan masih SEARCH per-room; OK di 15 booking |
| B9 | Sync access-log BLE berkala bisa memblokir | **Medium** (operasional) | Interval 15 menit; komentar di `server.js` sudah mengakui risiko |

---

## Rekomendasi optimasi spesifik

### P0 — Frontend (dampak Lighthouse terbesar)

1. **Pasang `compression` (gzip/brotli) di Express** sebelum `express.static`.  
   Satu baris middleware; JS book turun 54 → ~12 KB di wire.

2. **Cache aset ber-hash / query version yang sudah dipakai** (`?v=20260921r`):  
   ganti `max-age=0` menjadi `max-age=31536000, immutable` untuk `/book/app.js`,
   `style.css`, gambar; biarkan HTML `no-cache`. Saat ini version query sudah ada tapi
   cache sengaja dimatikan.

3. **Kompresi gambar landing:**  
   - `luckey-logo.png` 259 KB → WebP/AVIF &lt; 40 KB (logo flat).  
   - `stay-hero.jpg` 218 KB → WebP quality ~75, max width 1600px (~60–80 KB).  
   - Pakai `mstay_logo2.png` (55 KB) atau `mstay_logo2_tight.png` (41 KB) di hero, bukan
     PNG logo Luckey penuh jika brand M-STAY.

4. **Self-host font atau `font-display: optional` + subset latin:**  
   hilangkan round-trip ke `fonts.googleapis.com` di critical path, atau preload hanya
   satu weight yang dipakai di above-the-fold.

### P1 — API / konkurensi

5. **Jangan scale dengan banyak proses Node di file SQLite yang sama** tanpa Litestream /
   read replica. Untuk &gt;25 concurrent user aktif di availability, opsi realistis:  
   - cache hasil `listAvailableRoomTypes` di memori 5–15 detik per
     `(propertyId, checkIn, checkOut)`, atau  
   - pindahkan read berat ke SQLite terpisah read-only / Postgres nanti.

6. **Ganti dashboard ke SQL agregat:**
   ```sql
   SELECT COUNT(*) FROM rentals WHERE status='active' AND end_at >= ?
   SELECT COUNT(*) FROM rentals WHERE status='active' AND end_at BETWEEN ? AND ?
   ```
   plus `ORDER BY start_at DESC LIMIT 5` — jangan `listRentals()` penuh.

7. **Pagination wajib** di `GET /api/bookings` dan `GET /api/access-logs`
   (`LIMIT/OFFSET` atau keyset) sebelum data tembus ribuan baris.

### P2 — Database (siapkan sebelum data membesar)

8. Tambah index komposit:
   ```sql
   CREATE INDEX bookings_avail_idx
     ON bookings(property_id, status, check_in_at, check_out_at);
   CREATE INDEX rentals_active_window_idx
     ON rentals(status, start_at, end_at);
   ```
   Cocok dengan predikat di `listAvailableRooms` (`src/db.js:3843-3856`).

9. **TTL + prune `PinCache`:** hapus entri &gt;90 hari atau yang `password_id`-nya sudah
   di-revoke; batasi ukuran file.

### P3 — Operasional

10. Rate-limit `POST /api/customer/login` dan `/api/login` — scrypt 56 ms × N parallel =
    DoS mudah terhadap event loop.  
11. Jadwalkan sync access-log di worker terpisah / dengan timeout ketat supaya tidak
    bersaing dengan request tamu.

---

## Target benchmark realistis

| Metrik | Sekarang | Target 30 hari | Target 90 hari (skala kecil-menengah) |
| ------ | -------- | -------------- | ------------------------------------- |
| API read p95 (single) | 1–3 ms | &lt; 50 ms | &lt; 100 ms |
| Availability p95 @25 concurrent | 127 ms | &lt; 100 ms | &lt; 150 ms |
| Availability p95 @50 concurrent | 442 ms | &lt; 200 ms | &lt; 250 ms |
| Query Store max (skala kini) | &lt; 12 ms | &lt; 50 ms | &lt; 100 ms |
| Query Store max (10k booking) | belum diukur | — | &lt; 100 ms dengan index komposit |
| Lighthouse Performance book | ~55–70 (est.) | **≥ 80** | ≥ 90 |
| First-load JS+CSS book (wire) | ~81 KB uncompressed | **&lt; 40 KB** gzip | &lt; 30 KB |
| LCP image weight | ~480 KB | **&lt; 120 KB** | &lt; 80 KB |
| Heap growth / 2k request | +0,3 MB | tetap &lt; 1 MB | tetap &lt; 1 MB |
| Concurrent user “nyaman” | ~20–25 | 40–50 (dengan cache availability) | 100+ hanya jika read path di-scale |

**Interpretasi kapasitas produk:** untuk 1–beberapa properti dengan puluhan kamar (skala
M-STAY sekarang), performa API **sudah berlebih**. Prioritas bisnis adalah **frontend
wire weight + cache** (langsung mengangkat Lighthouse) dan **menyiapkan index/pagination
dashboard** sebelum data booking menumpuk. Jangan menginvestasikan multi-instance Node
sebelum meninggalkan SQLite single-writer atau menambahkan caching baca.

---

## Cara mengulang pengukuran

```bash
# API + concurrent + memory (butuh --expose-gc untuk angka heap bersih)
node --expose-gc scripts/perf-benchmark.js

# Lighthouse (butuh Chrome/Chromium di PATH)
npx lighthouse http://127.0.0.1:7010/ --only-categories=performance --view
```

Skrip benchmark memakai harness in-memory, **tidak menulis ke `data/luckey.db` produksi**.
