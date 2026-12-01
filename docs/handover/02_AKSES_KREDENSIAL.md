# Akses & Kredensial — Template Serah Terima

**Platform:** Luckey Platform v1.1.0  
**Tanggal:** 21 September 2026  

> **PENTING:** Jangan commit file ini ke Git publik setelah diisi password nyata.  
> Salin ke kanal aman (password manager / amplop tersegel). Sel sel kosong bertanda `[ISI]` wajib dilengkapi saat serah terima.  
> Nilai produksi saat ini sebagian besar ada di `/root/luckey_platform/.env` (chmod terbatas).

---

## 1. Infrastruktur & aplikasi

| Nama Akses | URL/Host | Username | Password | Catatan |
| ---------- | -------- | -------- | -------- | ------- |
| SSH / VPS server | `[ISI host/IP]` | `[ISI]` | `[ISI / kunci SSH]` | OS Linux; kode di `/root/luckey_platform` |
| systemd service | `luckey-platform` | — | — | `systemctl status luckey-platform` |
| Aplikasi (HTTP lokal) | `http://127.0.0.1:7010` | — | — | Port dari `PORT` di `.env` |
| Aplikasi (publik) | `[ISI https://domain]` | — | — | Reverse proxy / DNS wajib HTTPS agar cookie Secure jalan |
| Admin panel | `[domain]/admin` atau `/login.html` | Platform: `admin` *(atau `ADMIN_USERNAME`)* | **Lihat `.env` → `ADMIN_PASSWORD`** | Mode login: `?mode=platform` |
| Login pengelola properti | `/login.html` | User operator di menu User | Password operator (seed awal bisa berbeda) | Mode: `?mode=property` |
| Marketplace tamu | `/` atau `/book` | Email akun Luckey | Password tamu | Bukan admin |
| Reception | `/reception` | Sesi admin/reception untuk check-out | — | Check-in kiosk memakai QR |

---

## 2. Database & file data

| Nama Akses | URL/Host | Username | Password | Catatan |
| ---------- | -------- | -------- | -------- | ------- |
| SQLite database | `/root/luckey_platform/data/luckey.db` | — | — | Single writer; backup = copy file saat service stop/aman |
| Uploads (KTP, bukti, dll.) | `/root/luckey_platform/data/uploads/` | — | — | Backup bersama DB |
| Session secret | `.env` / DB setting | — | `SESSION_SECRET` atau auto di DB | Jangan dirotasi tanpa paham dampak logout massal |

---

## 3. Domain & DNS

| Nama Akses | URL/Host | Username | Password | Catatan |
| ---------- | -------- | -------- | -------- | ------- |
| Domain publik | `[ISI, mis. luckey.id / subdomain M-STAY]` | Panel registrar `[ISI]` | `[ISI]` | A/AAAA/CNAME ke VPS |
| DNS panel | `[ISI Cloudflare/dll]` | `[ISI]` | `[ISI]` | SSL/TLS di proxy |
| `PUBLIC_BASE_URL` | Nilai di `.env` | — | — | Dipakai link email verifikasi & QR |

---

## 4. Repository kode

| Nama Akses | URL/Host | Username | Password | Catatan |
| ---------- | -------- | -------- | -------- | ------- |
| Source tree (server) | `/root/luckey_platform` | SSH server | — | Pastikan ada backup/clone terpisah |
| Remote Git | `[ISI URL bila ada]` | `[ISI]` | `[ISI token]` | Saat serah terima: host ini mungkin belum punya remote Git |

---

## 5. Third-party services

Isi dari `.env` / menu **Pengaturan** di admin (beberapa kredensial juga di SQLite).

| Nama Akses | URL/Host | Username | Password | Catatan |
| ---------- | -------- | -------- | -------- | ------- |
| Tuya IoT Cloud | `TUYA_BASE_URL` + console Tuya | `TUYA_CLIENT_ID` | `TUYA_CLIENT_SECRET` | Device / project code di `.env` |
| TTLock | Console TTLock + API | `[ISI dari Pengaturan]` | `[ISI]` | Token bisa tersimpan di DB |
| MQTT broker (BLE bridge) | Host di Pengaturan MQTT | Client id `.env` | Password broker | Diperlukan jalur TTLock BLE |
| Midtrans | Dashboard Midtrans | Merchant / keys di `.env` | Server & client key | Sandbox vs production: `MIDTRANS_IS_PRODUCTION` |
| SMTP / email | Host SMTP di Pengaturan | User SMTP | Password SMTP | Verifikasi email, QR, PIN |
| Rekening transfer M-STAY | — | — | — | `MSTAY_BANK_*` / `PAYMENT_BANK_TRANSFER` di `.env` |

---

## 6. Checklist serah terima akses

- [ ] Password admin platform diganti & hanya diketahui penerima
- [ ] Akses SSH + (opsional) kunci diganti / ditambahkan user penerima
- [ ] Salinan `.env` tersimpan di password manager penerima
- [ ] Akses console Tuya / TTLock / Midtrans / DNS / SMTP dialihkan kepemilikan
- [ ] Penerima berhasil login admin + buat uji booking di staging/prod
- [ ] Dokumen ini diisi lengkap lalu disimpan **di luar** repo publik

---

*Dokumen 2 dari 5 — Paket Serah Terima Phase 5.*
