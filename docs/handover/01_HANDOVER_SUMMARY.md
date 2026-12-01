# Handover Summary — Luckey Platform

| Field | Nilai |
| ----- | ----- |
| **Nama platform** | Luckey Platform (operasi branding **M-STAY**) |
| **Versi saat serah terima** | **v1.1.0** (Post-QA Hardening) |
| **Dibangun / disiapkan oleh** | Tim pengembangan Luckey *(isi nama resmi)* |
| **Diserahkan kepada** | Tim operasional / pengelola M-STAY *(isi nama resmi)* |
| **Tanggal serah terima** | 21 September 2026 |
| **Lokasi host (saat ini)** | Server Linux · systemd `luckey-platform` · port **7010** |

---

## 1. Apa platform ini?

Luckey adalah **sistem manajemen properti pintar**: mengelola properti & kamar, penyewa jangka panjang, booking harian (marketplace), pembayaran, check-in QR di reception, serta **PIN smartlock** (Tuya Cloud / TTLock / jalur BLE-MQTT).

**Pengguna utama**

| Peran | Contoh aktivitas |
| ----- | ---------------- |
| Tamu | Daftar/login Luckey, cari kamar, bayar, terima QR + PIN |
| Resepsionis | Scan QR, assign kamar, check-in/out |
| Operator properti | Kelola kamar, sewa, booking, pendapatan |
| Admin platform Luckey | Multi-properti, pengaturan kredensial cloud, akun |

---

## 2. Fitur yang diserahkan

- Properti & kamar (harga harian/bulanan/tahunan, tipe kamar)
- Smartlock (daftar, assign ke kamar, status baterai, discovery cloud)
- Penyewa & manajemen sewa + generate PIN per masa sewa
- Billing & pendapatan
- Booking marketplace (`/` / `/book`) — transfer bank (bukti → QR email); Midtrans QRIS jika dikonfigurasi
- Reception kiosk (`/reception`) — lookup / check-in / check-out
- Admin SPA (`/admin`) — dashboard, users, pengaturan kredensial
- Email (verifikasi akun, QR booking, PIN kamar) via SMTP
- Gerbang/reader PIN (gate-reader) & sync access log
- Bridging BLE TTLock via MQTT (Simplo / ESP32 — lihat `docs/ESP32_FIRMWARE.md`)

---

## 3. Teknologi

| Lapisan | Teknologi |
| ------- | --------- |
| Runtime | Node.js 22 (binary pnpm di unit systemd) |
| Backend | Express · CommonJS |
| Data | SQLite (`better-sqlite3`) · file di `data/luckey.db` |
| Sesi | `express-session` + store SQLite · cookie `luckey.sid` |
| Frontend | Vanilla HTML/CSS/JS (tanpa bundler) |
| Integrasi | Tuya · TTLock · MQTT/BLE · Midtrans · Nodemailer/SMTP |
| Proses | systemd `luckey-platform.service` |
| Uji | `npm test` (unit + integration + API) |

---

## 4. Status saat diserahkan

| Aspek | Status |
| ----- | ------ |
| Siklus QA | Phase 1 konsolidasi · Phase 2 fix P0/P1 · Phase 3 dokumen rilis |
| Versi | v1.1.0 |
| Regression | `npm test` — **264 pass / 0 fail** (saat sign-off Phase 3) |
| Keputusan rilis | **APPROVED FOR PRODUCTION — WITH KNOWN LIMITATIONS** |
| Known issues | Tercatat di `docs/release/PHASE3_KNOWN_ISSUES.md` |
| Hardening prod | `NODE_ENV=production`, cookie Secure, rate limit login, security headers, admin password bukan default |

**Perilaku bisnis penting yang sudah berubah di v1.1.0**

- Upload bukti transfer → **langsung lunas + QR email**. Verifikasi & assign kamar di **Reception** saat check-in.

---

## 5. Technical debt yang diwariskan (ringkas)

Detail: Phase 2 residual + [PHASE3_KNOWN_ISSUES.md](../release/PHASE3_KNOWN_ISSUES.md).

| Prioritas warisan | Contoh |
| ----------------- | ------ |
| Operasional / keamanan desain | Check-in reception hanya mengandalkan `qr_token` (jaga QR) |
| Performa frontend | Aset hero/logo besar, Google Fonts blocking, skor Lighthouse belum optimal |
| Performa backend | Dashboard full-table load; PinCache tanpa TTL; sync BLE bisa menahan event loop |
| Struktur kode | `routes.js` sangat besar; overlap tenant/customer; dead code / catch kosong BLE |
| Supply chain | Temuan `npm audit` pada dependency — pantau & upgrade bertahap |
| Skala | Jangan multi-instance writer ke satu file SQLite |

---

## 6. Paket dokumen terkait

| Fase | Dokumen |
| ---- | ------- |
| Hasil uji | `docs/testing-report/` |
| Rilis / Phase 1–3 | `docs/release/` |
| Handover | Folder ini (`docs/handover/`) |
| Firmware BLE | `docs/ESP32_FIRMWARE.md` |
| README proyek | `/root/luckey_platform/README.md` |

---

*Dokumen 1 dari 5 — Paket Serah Terima Phase 5.*
