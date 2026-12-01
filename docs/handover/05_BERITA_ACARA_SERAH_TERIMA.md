# Berita Acara Serah Terima Platform

**Nomor:** BA/LUCKEY/2026/09/001  
**Tanggal:** 21 September 2026  
**Tempat:** _______________________________ *(isi kota / lokasi serah terima)*

---

## 1. Identitas pihak

### Pihak yang menyerahkan (Pihak Pertama)

| | |
| --- | --- |
| Nama / badan | Tim pengembangan Luckey *(isi nama resmi)* |
| Diwakili oleh | _______________________________ |
| Jabatan | _______________________________ |
| Kontak | _______________________________ |

### Pihak yang menerima (Pihak Kedua)

| | |
| --- | --- |
| Nama / badan | Tim operasional / pengelola M-STAY *(isi nama resmi)* |
| Diwakili oleh | _______________________________ |
| Jabatan | _______________________________ |
| Kontak | _______________________________ |

---

## 2. Objek serah terima

Platform perangkat lunak:

| | |
| --- | --- |
| Nama | **Luckey Platform** (operasi branding M-STAY) |
| Versi | **v1.1.0** |
| Stack | Node.js 22 · Express · SQLite · systemd · integrasi Tuya/TTLock/MQTT/Midtrans/SMTP |
| Host operasional saat ini | Server dengan service `luckey-platform` · workdir `/root/luckey_platform` · port aplikasi sesuai `.env` (`PORT`, saat ini 7010) |

---

## 3. Daftar item yang diserahkan

| No | Item | Bentuk | Keterangan |
| -: | ---- | ------ | ---------- |
| 1 | Kode sumber & aset aplikasi | Direktori server / salinan | Termasuk `public/`, `src/`, `server.js` |
| 2 | Basis data & unggahan | `data/luckey.db*`, `data/uploads/` | Disarankan disertai backup bertanggal |
| 3 | Konfigurasi rahasia | File `.env` (saluran aman) | Tidak untuk repo publik |
| 4 | Unit systemd | `luckey-platform.service` | Auto-restart & `NODE_ENV=production` |
| 5 | Dokumentasi QA & rilis | `docs/release/` Phase 1–3 · hasil uji di `docs/testing-report/` | Termasuk known issues & sign-off |
| 6 | Paket handover | `docs/handover/` dokumen 1–5 | Termasuk template kredensial |
| 7 | Akses pihak ketiga | Sesuai formulir kredensial | Tuya, TTLock, MQTT, Midtrans, SMTP, DNS, SSH |
| 8 | Panduan operasional & maintenance | Dokumen 3 & 4 handover | Prosedur harian & perawatan |
| 9 | Firmware/docs BLE terkait | `docs/ESP32_FIRMWARE.md` | Jika perangkat gerbang/BLE dipakai |

Checklist kelengkapan pada hari serah terima:

- [ ] Item 1–9 di atas telah diserahkan / aksesnya dialihkan
- [ ] Pihak Kedua berhasil login admin & membuka `/book` serta `/reception`
- [ ] Pihak Kedua memahami: bukti → QR email; verifikasi di Reception
- [ ] Formulir `02_AKSES_KREDENSIAL.md` telah diisi di saluran aman

---

## 4. Pernyataan kondisi

Dengan menandatangani berita acara ini, kedua pihak menyatakan bahwa:

1. Platform telah melalui siklus pengujian dan perbaikan (Phase 1–3) dan dinyatakan **APPROVED FOR PRODUCTION — WITH KNOWN LIMITATIONS** pada dokumen Quality Sign-Off v1.1.0.
2. Pihak Kedua menerima platform dalam kondisi **siap operasi** sesuai batasan yang diketahui bersama (bukan bebas cacat mutlak).
3. Pihak Pertama telah menjelaskan known issues utama dan technical debt yang diwariskan.
4. Perubahan kata sandi admin platform dan pengamanan `.env` menjadi tanggung jawab Pihak Kedua setelah serah terima, kecuali diperjanjikan lain secara tertulis.

---

## 5. Known issues yang diketahui kedua pihak

Ringkas (detail: `docs/release/PHASE3_KNOWN_ISSUES.md`):

| Topik | Kesepakatan singkat |
| ----- | ------------------- |
| Check-in reception berbasis QR token | Diterima sebagai desain kiosk; QR dijaga kerahasiaannya |
| Optimasi Lighthouse / aset gambar / font | Belum dikerjakan; masuk backlog performa |
| `npm audit` dependency | Dipantau; upgrade terencana di staging |
| Dashboard & PinCache pada skala besar | Risiko muncul jika data sangat besar |
| Single writer SQLite | Dilarang menjalankan multi-instance writer |

Pihak Kedua mengakui telah diberi kesempatan meninjau daftar lengkap known issues.

---

## 6. Technical debt yang diwariskan & rencana penanganan

| Debt / tema | Rencana penanganan (kesepakatan awal) | Penanggung jawab awal |
| ----------- | ------------------------------------- | --------------------- |
| Token/auth kiosk reception | Backlog keamanan produk | `[ISI]` |
| Optimasi frontend LCP | Sprint performa berikutnya | `[ISI]` |
| Pecah modul router / cleanup | Saat ada kapasitas developer | `[ISI]` |
| Upgrade dependency aman | Audit kuartalan | `[ISI]` |
| Monitoring & backup otomatis | Ops setup dalam 30 hari setelah BA | `[ISI]` |

Jadwal konkret dapat dituangkan dalam lampiran terpisah atau tiket proyek.

---

## 7. Lain-lain

- Dukungan pasca-serah terima: _______________________________ *(mis. 30 hari bugfix kritis / time & material)*.
- Dokumen ini dibuat rangkap ____ , masing-masing mempunyai kekuatan hukum yang sama setelah ditandatangani.

---

## 8. Tanda tangan

**Pihak Pertama (Menyerahkan)**

| | |
| --- | --- |
| Nama jelas | _______________________________ |
| Jabatan | _______________________________ |
| Tanggal | ____ / ____ / ________ |
| Tanda tangan | _______________________________ |

**Pihak Kedua (Menerima)**

| | |
| --- | --- |
| Nama jelas | _______________________________ |
| Jabatan | _______________________________ |
| Tanggal | ____ / ____ / ________ |
| Tanda tangan | _______________________________ |

**Saksi (opsional)**

| | |
| --- | --- |
| Nama jelas | _______________________________ |
| Tanda tangan | _______________________________ |

---

*Dokumen 5 dari 5 — Paket Serah Terima Phase 5 · Luckey Platform v1.1.0.*
