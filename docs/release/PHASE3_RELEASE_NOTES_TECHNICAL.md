# Release Notes Teknis — Luckey Platform v1.1.0

| Field | Nilai |
| ----- | ----- |
| **Platform** | Luckey Platform (branding operasi M-STAY) |
| **Versi** | **v1.1.0** (Post-QA Hardening) |
| **Tanggal rilis** | 21 September 2026 |
| **Audiens** | Developer · DevOps · Tim internal |
| **Dasar** | [PHASE1_CONSOLIDATION.md](./PHASE1_CONSOLIDATION.md) · [PHASE2_SUMMARY.md](./PHASE2_SUMMARY.md) |
| **Stack** | Node ≥18 (prod: 22) · Express · SQLite · express-session · vanilla JS · MQTT/BLE · Midtrans/SMTP |

---

## 1. Ringkasan rilis

Rilis setelah siklus QA penuh. Fokus: menutup temuan **P0/P1** keamanan & fungsional, alur bayar (bukti → QR email langsung; verifikasi di reception), dan pengerasan produksi.

**Keputusan Phase 2:** lanjut ke Phase 3 dengan catatan (P2/P3 & R3 deferred).

---

## 2. Bug yang diperbaiki

Referensi = nomor Master Issue List Phase 1.

| ID | Severity | Ringkasan fix | Area kode |
| -: | -------- | ------------- | --------- |
| **#1** | Critical | Password default ditolak di production; `ADMIN_PASSWORD` wajib di `.env`; password diganti di host | `server.js`, `.env`, systemd |
| **#2** | Critical | Gate-reader GET/PUT/pins: `assertPropertyAccess` (+ `lock:write` pada mutate) | `src/routes.js` |
| **#3** | Critical | Endpoint PIN legacy dilindungi `lock:write` + akses smartlock | `src/routes.js` |
| **#4** | Critical | Reception check-out scoped ke workspace operator | `src/customer-routes.js` |
| **#5** | Critical | Hapus pairing BLE butuh `lock:write` + `assertSmartlockAccess` | `src/routes.js` |
| **#6** | Critical | QRIS/orderId dicek kepemilikan properti | `src/routes.js` |
| **#7** | Critical | `room_type` ikut POST/PATCH `/api/rooms` | `src/routes.js` |
| **#8** | Critical | Login `/book` restore tujuan via `?next=` | `public/book/app.js` |
| **#9** | Critical | Halaman done & label booking sadar status | `public/book/app.js` |
| **#11** | High | Assign smartlock: `room_id`/`roomId` wajib eksplisit (`null` = unassign) | `src/routes.js` |
| **#12** | High | Rate limit login admin + customer | `server.js`, `express-rate-limit` |
| **#13** | High | Cookie `Secure` + `NODE_ENV=production` (systemd + `.env`) | `server.js`, unit systemd |
| **#14** | High | `isPlatformSession` fail-closed | `src/permissions.js` |
| **#15** | High | Mutasi kamar: `assertCan('room:write')` | `src/routes.js` |
| **#16** | High | Tenant write/delete: `assertCan` | `src/routes.js` |
| **#17** | High | Mutasi smartlock: `assertCan('lock:write')` merata | `src/routes.js` |
| **#19** | High | `SQLITE_CONSTRAINT` → 409; pesan “wajib…” → 400 | `src/routes.js` wrap |
| **#20** | High | `normalizeRoomPrice` (0…1e9, finite) | `src/routes.js` |
| **#21** | High | Alur produk: bukti → paid + QR email; verifikasi di reception (bukan konfirmasi admin sebelum QR) | `src/db.js`, UX copy |
| **#22** | Medium | Security headers + `X-Powered-By` off | `server.js` |
| **#30** | Medium | Tipe nama non-string → 400 (bukan 500 `.trim`) | `src/db.js` |
| **#31** | Medium | Ganti platform `device_id` yang sama → 409 | `src/db.js` |
| **#32** | Medium | `parseDateOnly` menolak tanggal kalender invalid | `src/db.js` |
| **#33** | Medium | Compression + Cache-Control static 1d (prod) | `server.js`, `compression` |

---

## 3. Refactoring & optimasi (R1)

| Item | Jenis | Keterangan |
| ---- | ----- | ---------- |
| Shared `scryptHash` / `scryptVerify` | Duplikasi | Customer routes memakai export dari `src/auth.js` |
| `parseDateOnly` | Validasi | Cek konsistensi UTC calendar setelah `Date.UTC` |
| Compression middleware | Performa wire | Gzip/Brotli via `compression` (threshold 1 KB) |
| Static cache | Performa | `max-age=86400` untuk js/css/font/image di production |

R2/R3 (split `buildRouter`, dashboard SQL aggregate, PinCache TTL, LCP assets, fonts) **belum** dikerjakan — lihat [PHASE3_KNOWN_ISSUES.md](./PHASE3_KNOWN_ISSUES.md).

---

## 4. Known issues (belum diperbaiki)

Ringkas; detail + workaround di [PHASE3_KNOWN_ISSUES.md](./PHASE3_KNOWN_ISSUES.md).

- Reception check-in tetap token-only (`qr_token`) — desain kiosk (#23).
- Frontend LCP / Google Fonts blocking / dashboard full-table / PinCache unbounded (#34–#37, #51).
- UX medium residual (#24–#29).
- npm audit dependency tree (#10).
- Technical debt struktur (#40–#43) & low backlog (#45–#50, #52–#53).

---

## 5. Technical debt tercatat (R3)

| No | Debt | Alasan defer |
| -: | ---- | ------------ |
| R3-1 | Pecah `buildRouter` / `buildCustomerRouter` | Risiko regresi tinggi tanpa gain fungsi |
| R3-2 | Unifikasi permukaan tenant vs customer | Domain overlap; butuh desain produk |
| R3-3 | Dead code / empty catch BLE | Observability; bukan blocker rilis |
| R3-4 | ESLint sebagai gate CI | Proses; suite `npm test` sudah ada |
| R3-5 | Minify / split `public/app.js` | Butuh pipeline build yang belum ada |

---

## 6. Dependency & konfigurasi yang berubah

### npm (baru)

| Paket | Versi (kira-kira) | Fungsi |
| ----- | ----------------- | ------ |
| `compression` | ^1.8 | gzip static/API |
| `express-rate-limit` | ^8.7 | rate limit login |

### Environment (`.env` — jangan commit)

| Variabel | Wajib prod? | Keterangan |
| -------- | ----------- | ---------- |
| `NODE_ENV=production` | Ya | Trust proxy + perilaku prod |
| `ADMIN_PASSWORD` | Ya | Bukan `admin1234`; boot gagal jika default di prod |
| `SESSION_COOKIE_SECURE=true` | Disarankan | Atau cukup lewat `NODE_ENV=production` |
| `PORT` | Opsional | Host saat ini: `7010` |
| `SESSION_SECRET` | Disarankan | Stabil lintas restart (fallback: DB) |
| `TRUST_PROXY` | Opsional | `1` jika di belakang reverse proxy tanpa hanya andalkan `NODE_ENV` |

### systemd

- Unit: `luckey-platform.service`
- Ditambah: `Environment=NODE_ENV=production`
- Tetap: `EnvironmentFile=-/root/luckey_platform/.env`

---

## 7. Instruksi migrasi

**Database:** tidak ada migrasi skema wajib.

**Deploy checklist:**

1. Pastikan `.env` berisi `ADMIN_PASSWORD` kuat, `NODE_ENV=production`, `SESSION_COOKIE_SECURE=true`.
2. `npm install` (menarik `compression`, `express-rate-limit`).
3. `sudo systemctl daemon-reload && sudo systemctl restart luckey-platform`
4. Verifikasi: `journalctl -u luckey-platform -n 30` — proses listen; tanpa fatal admin default.
5. Login platform dengan password baru (bukan `admin1234`).
6. Di belakang HTTPS: cookie `luckey.sid` harus berflag `Secure` (butuh `X-Forwarded-Proto: https` / trust proxy).
7. `npm test` harus hijau di lingkungan CI/staging.

**Perilaku produk (pembayaran):**

- Upload bukti transfer → **langsung lunas** + kirim QR email.
- Verifikasi tamu / assign kamar = di **Reception saat check-in**.
- `POST …/assign` tanpa `room_id` → **400**.
- Registrasi ulang `device_id` dengan platform berbeda → **409**.

---

## 8. Regression

```bash
npm test
```

Helper: `payBookingWithProof` di `test/helpers/app.js` (upload bukti → paid + QR).

---

## 9. Kontak internal

- Log layanan: `journalctl -u luckey-platform -f`
- Hasil uji: `docs/testing-report/`
- Dokumen rilis: `docs/release/`
- Firmware BLE terkait: `docs/ESP32_FIRMWARE.md`
