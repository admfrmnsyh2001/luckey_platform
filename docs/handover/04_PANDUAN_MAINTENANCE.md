# Panduan Maintenance — Luckey Platform

**Versi acuan:** v1.1.0  
**Audiens:** Tim ops + pihak yang merawat sistem jangka menengah

---

## 1. Jadwal rutin yang disarankan

| Frekuensi | Aktivitas |
| --------- | --------- |
| **Harian** | Pantau Booking “Menunggu check-in”; sepintas `systemctl status`; cek keluhan email QR |
| **Mingguan** | Backup DB + uploads ke lokasi off-server; `journalctl` scan error berulang; cek ruang disk |
| **Bulanan** | Review user operator & hak menu; uji satu alur booking→bayar→confirm→check-in di properti sampel; review tagihan Midtrans/SMTP |
| **Per kuartal** | `npm audit` + rencana upgrade dependency di staging; review Known Issues; uji restore backup ke lingkungan uji |
| **Per tahun / saat perpanjang** | SSL/TLS sertifikat & domain; rotasi password admin platform & panel pihak ketiga; review akses SSH |

---

## 2. Yang perlu diperbarui berkala

| Item | Tindakan |
| ---- | -------- |
| **SSL / HTTPS** | Pastikan proxy mengirim `X-Forwarded-Proto: https` agar cookie `Secure` terkirim ke browser |
| **Dependency npm** | Jalankan `npm audit` di staging; jangan `npm audit fix` buta di prod tanpa tes |
| **Node.js** | Unit memakai Node 22 + native `better-sqlite3` — setelah upgrade Node, rebuild module lalu restart |
| **Backup** | Otomasi copy `data/luckey.db*` + `uploads/` (+ `.env` ke vault) |
| **Kredensial cloud** | Rotasi berkala Tuya / TTLock / Midtrans / SMTP; update via Pengaturan atau `.env` + restart bila perlu |
| **Password admin** | Rotasi; simpan di password manager; **jangan** kembali ke `admin1234` |

---

## 3. Red flags (waspada segera)

| Gejala | Kemungkinan | Tindakan awal |
| ------ | ----------- | ------------- |
| Service restart loop | Crash boot / env salah | `journalctl -u luckey-platform -n 100` |
| Tamu tidak dapat QR setelah bayar | SMTP gagal / spam | Cek status `paid` + log mail; kirim ulang QR dari admin |
| Check-in gagal “lock” | Gateway Tuya/TTLock/MQTT down | Pengaturan + log; jangan force PIN email tanpa lock sukses |
| Cookie login hilang di browser | HTTPS/proxy/`Secure` mismatch | Cek TLS & `trust proxy` |
| Disk full | Uploads/log membengkak | Bersihkan backup lokal lama; perluas disk |
| Data “hilang” setelah copy DB saat app hidup | Copy tidak konsisten (WAL) | Restore dari backup stop-the-world |
| Dua instance Node | Korupsi SQLite | Matikan duplikat; satu writer saja |
| Lonjakan 401/429 login | Brute force / rate limit | Cek IP di reverse-proxy log |

---

## 4. Technical debt backlog (dari Phase 2/3)

Ringkas — detail ID di `docs/release/PHASE3_KNOWN_ISSUES.md`.

| Tema | Risiko kalau dibiarkan | Saran |
| ---- | ---------------------- | ----- |
| Reception QR = bearer token | Check-in dari luar lokasi jika QR bocor | Prosedur jaga QR; roadmap token kiosk |
| LCP / font / gambar besar | Persepsi lambat di HP | Optimasi aset saat ada sprint frontend |
| Dashboard full scan & PinCache | Lambat/memori saat data besar | SQL aggregate + TTL cache |
| `npm audit` vulns | Risiko supply chain | Upgrade terukur di staging |
| Router monolitik / duplikasi domain | Biaya maintenance developer | Refactor hanya dengan tes regresi penuh |
| Multi-instance SQLite | Kerusakan data | Tetap satu proses writer |

---

## 5. Kapan harus menghubungi developer asli

Hubungi tim pengembang Luckey bila:

1. Perlu perubahan skema database / migrasi data massal.
2. Integrasi lock/BLE/MQTT gagal setelah kredensial benar & broker hidup.
3. Rencana scale-out (multi-server, pindah Postgres, dll.).
4. Incident keamanan (dugaan kebocoran `.env`, akses ilegal).
5. Upgrade major dependency / Node yang mematahkan `better-sqlite3` atau `ttlock-sdk-js`.
6. Fitur baru di luar konfigurasi Pengaturan (alur bayar, peran, API publik).
7. Restore gagal atau dugaan korupsi DB setelah semua langkah ops ditempuh.

**Siapkan sebelum menghubungi:** waktu kejadian, `journalctl` cuplikan, nomor booking/device, apakah baru deploy/ubah `.env`, dan hasil `systemctl status`.

---

## 6. Referensi cepat

| Dokumen | Path |
| ------- | ---- |
| Operasional harian | `docs/handover/03_PANDUAN_OPERASIONAL.md` |
| Known issues | `docs/release/PHASE3_KNOWN_ISSUES.md` |
| Release teknis | `docs/release/PHASE3_RELEASE_NOTES_TECHNICAL.md` |
| README proyek | `README.md` |

---

*Dokumen 4 dari 5 — Paket Serah Terima Phase 5.*
