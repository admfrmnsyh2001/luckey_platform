# Catatan Rilis untuk Pengguna — Luckey / M-STAY

**Versi:** 1.1.0  
**Tanggal:** 21 September 2026  
**Untuk:** Tamu, resepsionis, pengelola properti, dan pihak non-teknis

---

## Apa itu Luckey?

Luckey membantu mengelola properti (seperti M-STAY): booking kamar harian, pembayaran, check-in dengan kode QR, dan akses pintu pintar (PIN).

---

## Apa yang baru / berubah

### Untuk tamu (booking online)
- Setelah mengunggah **bukti transfer**, booking langsung dicatat lunas dan **QR check-in dikirim ke email**.
- Tunjukkan QR ke **resepsionis** saat tiba — di situ staf memverifikasi dan menentukan nomor kamar.
- Halaman “selesai” menampilkan status yang sesuai (menunggu bayar, sudah dapat QR, check-in, dibatalkan, dll.).
- Jika Anda login di tengah proses booking, setelah masuk Anda **dikembalikan ke langkah yang tadi**.

### Untuk pengelola / admin
- Kamar yang ditambah lewat sistem sekarang bisa muncul di pencarian tamu (tipe kamar tersimpan dengan benar).
- Login admin platform memakai **kata sandi lebih aman** (bukan kata sandi bawaan lama).
- Verifikasi tamu & assign kamar tetap di **Reception** saat check-in.

### Keamanan & kenyamanan umum
- Percobaan login berulang dibatasi.
- Sesi login di situs HTTPS lebih aman.
- Beberapa celah akses antar-properti sudah ditutup.

---

## Bug yang sudah diperbaiki (bahasa sederhana)

- Booking batal / belum lunas tidak lagi tampil seolah-olah “pemesanan berhasil”.
- Login di tengah booking tidak lagi “menghilangkan” langkah Anda.
- Kamar baru yang tipenya diisi staf sekarang bisa dibooking tamu.
- Beberapa aksi sensitif tidak bisa diakses sembarangan antar pengelola.

---

## Hal yang perlu Anda perhatikan

1. **Tamu:** setelah upload bukti, cek email (termasuk spam) untuk QR; bawa QR ke resepsionis.
2. **Staf:** verifikasi tamu & assign kamar di Reception saat check-in — bukan saat upload bukti.
3. **Admin Luckey:** jaga kerahasiaan kata sandi platform.

---

## Jika ada masalah

1. Muat ulang halaman / keluar-masuk akun.
2. Catat waktu, nomor booking, dan cuplikan layar.
3. Hubungi pengelola properti / admin Luckey yang biasa Anda hubungi.
