# Phase 2 — Triage, P0/P1 fixes, R1

**Tanggal:** 2026-09-21  
**Dasar:** [PHASE1_CONSOLIDATION.md](./PHASE1_CONSOLIDATION.md)

## A. Triage (ringkas)

| Prioritas | Fokus | Status |
| --------- | ----- | ------ |
| **P0** | Fail-closed `can`/`isPlatformSession`; authz gate-reader / PIN / BLE / QRIS / assign; room delete + tenant write/delete | Fixed |
| **P0** | Admin default password + `NODE_ENV` / cookie `Secure` / rate limit / security headers | Fixed (ops) |
| **P1** | `room_type` API; harga kamar; validasi 4xx; UX login/done | Fixed |
| **Produk** | Upload bukti → langsung `paid` + QR email; verifikasi tamu di reception | Confirmed (koreksi setelah Phase 2) |
| **P1** | UX login `?next=` + halaman done sadar status; reception checkout scoped | Fixed |
| **R1** | `parseDateOnly` calendar-valid; shared `scrypt*`; compression + cache static | Fixed |
| **P2+** | LCP assets, Google Fonts, dashboard N+1, PinCache TTL, split routers | Deferred |

## B. Perbaikan yang diterapkan

### Keamanan / authz
- `isPlatformSession` fail-closed (sesi kosong ≠ platform).
- Gate-reader CRUD + PIN list: `assertPropertyAccess` (+ `lock:write` pada mutate).
- PIN/BLE delete: `lock:write` + `assertSmartlockAccess`.
- QRIS order: cek properti booking.
- Assign smartlock: body `room_id`/`roomId` wajib eksplisit (`null` = unassign).
- Rooms/tenants mutate: `assertCan` + access checks.
- Reception check-out: property scope untuk sesi operator.

### Validasi / data
- `createProperty` / `createTenant` / `registerSmartlock`: status 400/409.
- `normalizeRoomPrice`; `room_type` pada POST/PATCH rooms.
- Wrap route: `SQLITE_CONSTRAINT` → 409; pesan “wajib…” → 400.
- `parseDateOnly` menolak tanggal kalender invalid (rollover UTC).

### Pembayaran
- Upload bukti → **langsung `paid`** dan QR dikirim email (bukan tahap konfirmasi admin).
- Verifikasi identitas / assign kamar dilakukan di **Reception saat check-in**.
- Endpoint `confirm-payment` / `reject-proof` tetap ada untuk kasus khusus, bukan alur utama.

### Ops / hardening
- Rate limit login admin + customer.
- Security headers + `X-Powered-By` off.
- Cookie `Secure` bila `NODE_ENV=production` atau `SESSION_COOKIE_SECURE=true`.
- Production menolak boot jika `ADMIN_PASSWORD` masih `admin1234`.
- systemd: `Environment=NODE_ENV=production`; `.env` dilengkapi `NODE_ENV`, `SESSION_COOKIE_SECURE`, `ADMIN_PASSWORD` (baru).
- Compression middleware + Cache-Control static 1d di production.

### UX
- `/book` login menyimpan `?next=` dan restore setelah masuk.
- Copy upload bukti: QR dikirim setelah submit; check-in di reception.

## C. Catatan operasional

- Password platform admin **diganti** di `.env` (bukan default). Setelah deploy, login `/login.html?mode=platform` dengan password baru dari `.env` (`ADMIN_PASSWORD`).
- Restart service diperlukan agar header/cookie/rate-limit aktif:  
  `sudo systemctl daemon-reload && sudo systemctl restart luckey-platform`
- `.env` **jangan** di-commit.

## D. Regression

Jalankan: `npm test`

Tes yang diubah mengikuti alur bayar baru (`confirmGuestPayment`) dan menghapus `{ todo }` gate-reader / room_type / fail-closed / I3 payment.

## E. Residual (Phase 3+)

Reception check-in tetap hanya `qr_token` (I4/SEC-5 — desain kiosk).  
Lighthouse LCP, font blocking, dashboard query, PinCache TTL, split `buildRouter` — belum dikerjakan di Phase 2.
