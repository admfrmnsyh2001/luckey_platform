# Panduan Operasional Harian — Luckey Platform

**Untuk:** Tim yang menjalankan platform sehari-hari  
**Service:** `luckey-platform`  
**Workdir:** `/root/luckey_platform`  
**Port default prod:** `7010` (lihat `PORT` di `.env`)

---

## 1. Start / stop / restart

```bash
# Status
sudo systemctl status luckey-platform

# Start / stop / restart
sudo systemctl start luckey-platform
sudo systemctl stop luckey-platform
sudo systemctl restart luckey-platform

# Aktifkan auto-start saat boot (jika belum)
sudo systemctl enable luckey-platform
```

Setelah ubah unit file (`/etc/systemd/system/luckey-platform.service`):

```bash
sudo systemctl daemon-reload
sudo systemctl restart luckey-platform
```

**Cek proses listen**

```bash
ss -ltnp | grep 7010
# atau
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7010/book/
```

---

## 2. Cek log error

```bash
# Realtime
sudo journalctl -u luckey-platform -f

# 100 baris terakhir
sudo journalctl -u luckey-platform -n 100 --no-pager

# Sejak hari ini
sudo journalctl -u luckey-platform --since today
```

Yang sering muncul di log boot: status Tuya / TTLock / Midtrans / MQTT / BLE bridge.  
Fatal yang menghentikan boot: `ADMIN_PASSWORD` masih `admin1234` saat `NODE_ENV=production`.

---

## 3. Backup database & uploads

**Lokasi penting**

| Path | Isi |
| ---- | --- |
| `/root/luckey_platform/data/luckey.db` (+ `-wal`/`-shm` jika ada) | Database utama |
| `/root/luckey_platform/data/uploads/` | Foto KTP, bukti transfer, dll. |
| `/root/luckey_platform/.env` | Rahasia konfigurasi |

**Prosedur aman (disarankan)**

```bash
TS=$(date +%Y%m%d-%H%M%S)
BACKUP_DIR=/root/backups/luckey-$TS
mkdir -p "$BACKUP_DIR"

sudo systemctl stop luckey-platform
cp -a /root/luckey_platform/data/luckey.db* "$BACKUP_DIR/"
cp -a /root/luckey_platform/data/uploads "$BACKUP_DIR/"
# Opsional (hati-hati hak akses):
# cp -a /root/luckey_platform/.env "$BACKUP_DIR/"
sudo systemctl start luckey-platform

ls -lah "$BACKUP_DIR"
```

Simpan salinan off-server (object storage / mesin lain) secara berkala.

---

## 4. Jika platform down

1. **Cek status:** `systemctl status luckey-platform`
2. **Baca log:** `journalctl -u luckey-platform -n 80 --no-pager`
3. **Cek port & disk:**
   ```bash
   ss -ltnp | grep 7010
   df -h /root
   ```
4. **Restart sekali:** `sudo systemctl restart luckey-platform`
5. Jika gagal boot karena password default — perbaiki `ADMIN_PASSWORD` di `.env`, lalu restart.
6. Jika SQLite corrupt / disk penuh — restore backup terbaru ke `data/`, pastikan ownership/permission, restart.
7. Jika hanya integrasi lock/email yang gagal (app masih buka) — cek Pengaturan di admin + kredensial `.env`; bukan selalu perlu restart penuh.
8. Eskalasi ke kontak teknis (lihat bawah) dengan cuplikan log + waktu kejadian.

**Jangan** menjalankan dua proses Node yang menulis ke `luckey.db` yang sama.

---

## 5. Deploy update baru

```bash
cd /root/luckey_platform

# 1) Backup dulu (lihat bagian 3)
# 2) Ambil kode baru (git pull / salin artefak)
# 3) Install dependency
npm install --omit=dev

# 4) Jika Node/ABI berubah, rebuild native module:
# rm -rf node_modules/better-sqlite3/build && npm rebuild better-sqlite3

# 5) Regression singkat
npm test

# 6) Restart
sudo systemctl restart luckey-platform
sudo systemctl status luckey-platform --no-pager
```

Setelah deploy v1.1.0+: pastikan `.env` punya `NODE_ENV=production` dan `ADMIN_PASSWORD` kuat.

**Alur bisnis yang perlu diingat staf**

- Setelah tamu upload bukti, QR sudah terkirim email.
- Verifikasi identitas & assign kamar di **Reception** saat tamu datang.

---

## 6. Operasi harian singkat (non-server)

| Tugas | Di mana |
| ----- | ------- |
| Verifikasi tamu & assign kamar | `/reception` saat check-in |
| Check-in tamu | `/reception` (scan QR) |
| Check-out | Reception (perlu sesi) atau admin Booking |
| Generate PIN sewa bulanan | Admin → Manajemen Sewa |
| Cek pintu / baterai | Admin → Smartlock |
| Ubah rekening / SMTP / Midtrans / Tuya | Admin → Pengaturan *(hak platform)* |

---

## 7. Kontak jika ada masalah teknis

| Jenis masalah | Hubungi | Keterangan |
| ------------- | ------- | ---------- |
| Server down / disk / SSH | `[ISI — admin infrastruktur]` | VPS & jaringan |
| Bug aplikasi / smartlock / booking | `[ISI — developer Luckey]` | Sertakan log + nomor booking |
| Pembayaran Midtrans | `[ISI — finance/ops]` + dashboard Midtrans | |
| Email tidak terkirim | Cek SMTP Pengaturan; hubungi `[ISI]` | |
| Darurat di luar jam kerja | `[ISI nomor/WA on-call]` | |

---

*Dokumen 3 dari 5 — Paket Serah Terima Phase 5.*
