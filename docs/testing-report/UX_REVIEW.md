# UX / Frontend QA · Luckey Platform

**Tanggal:** 21 September 2026  
**Metode:** Review statis kode UI di `public/` (book, admin, reception, login). Tidak ada
screenshot runtime — lingkungan review tidak punya browser automation; kolom bukti
mengacu ke path berkas + baris sebagai pengganti screenshot.  
**Permukaan yang diuji:**

| Permukaan | URL | Peran |
| --------- | --- | ----- |
| Marketplace booking | `/`, `/book/` | Tamu |
| Login admin | `/login.html` | Operator / platform |
| Panel admin | `/admin` | Operator / platform |
| Kiosk reception | `/reception` | Resepsionis |

> Fitur utama yang direview (placeholder kosong diganti dari produk nyata): pencarian
> properti → booking harian → bayar → QR → check-in reception → PIN smartlock; plus
> manajemen properti/sewa/booking di admin.

---

## Ringkasan

| Keparahan | Jumlah |
| --------- | -----: |
| Critical  |      2 |
| Major     |      8 |
| Minor     |      7 |
| **Total** | **17** |

### Verdict happy path

Alur utama **bisa diselesaikan**, tapi dengan beberapa jebakan yang membuat pengguna
bingung atau salah menyimpulkan status:

1. **Tamu:** home → pilih properti → login → tanggal → kamar → data+foto → bayar → selesai → QR email → reception.  
2. **Admin:** login → sidebar → booking (cancel / check-out / resend QR).  
3. **Reception:** scan QR → verifikasi → pilih kamar → submit → PIN email.

Yang paling merusak rasa percaya: halaman “Pemesanan Berhasil” juga dibuka untuk booking
**dibatalkan**, dan login di tengah alur **menghapus konteks** booking.

| State | Book | Admin | Reception |
| ----- | ---- | ----- | --------- |
| Loading | Ada (shell / muted) | Kuat (`.page-loading`) | Kamera saja; **tidak ada** saat verifikasi QR |
| Empty | Ada (`empty-block`, “Penuh”, “Belum ada booking”) | Ada (`.empty`) | Foto “Tidak ada”; **kamar kosong diam** |
| Error | Inline `.error` + `alert` | Toast | Panel error + beep |
| Success | Halaman done (klaim berlebihan) | Toast | Panel selesai |

| Viewport | Book | Admin | Reception | Login |
| -------- | ---- | ----- | --------- | ----- |
| Desktop | Baik | Baik | Baik | Baik |
| Tablet | Baik (860/820) | Lemah (sidebar tanpa overlay) | Lemah (hanya 720px) | OK |
| Mobile | Baik (560) | Bisa dipakai, sidebar awkward | OK di ≤720 | OK |

---

## Critical

### U1 · Login di tengah booking menghapus alur

- **Halaman / fitur:** Marketplace · auth gate  
- **Bukti (path):** `public/book/app.js:790-793`, `720-721`  
- **Masalah:** Langkah tanggal/kamar/guest/pay mengarahkan ke `#/login` tanpa menyimpan
  destinasi. Setelah login sukses, hash selalu `#/` (beranda), bukan kembali ke properti
  atau langkah yang sedang dikerjakan.  
- **Dampak:** Tamu yang sudah pilih properti harus mengulang dari awal; conversion drop.  
- **Saran:** Simpan hash tujuan (`sessionStorage` atau `#/login?next=…`) dan restore setelah
  login/register berhasil.

### U2 · Booking dibatalkan tetap dibuka sebagai “Pemesanan Berhasil”

- **Halaman / fitur:** Marketplace · daftar booking & halaman selesai  
- **Bukti (path):** `public/book/app.js:1464-1468`, `1417-1420`  
- **Masalah:** Kartu booking yang **bukan** `pending_payment` (termasuk `cancelled`,
  `checked_out`) diarahkan ke `#/done/:id`. Halaman itu selalu menampilkan “Pemesanan
  Berhasil”, “QR Code Terkirim Via Email”, “Segera Check In” tanpa membaca status.  
- **Dampak:** Tamu yang membatalkan / sudah check-out mendapat konfirmasi palsu.  
- **Saran:** Cabangkan UI menurut status (`paid` / `checked_in` / `cancelled` /
  `checked_out`); klaim “QR terkirim” hanya jika `qr_email_sent_at` ada.

---

## Major

### U3 · Tanggal dari pencarian landing dibuang saat pilih properti

- **Halaman / fitur:** Marketplace · home search  
- **Bukti (path):** `public/book/app.js` (navigasi ke `#/p/:id/dates` tanpa query tanggal)  
- **Masalah:** Form pencarian mengisi check-in/out, tapi klik kartu properti (atau hasil
  multi) hanya membuka langkah tanggal kosong.  
- **Saran:** Bawa `?check_in=&check_out=` dan prefill field di `viewDates`.

### U4 · Copy marketing “Bayar QRIS” vs UI bayar “transfer bank”

- **Halaman / fitur:** Marketplace · landing & pay  
- **Bukti (path):** `public/book/app.js:395`, `553`, `584` vs `1135`  
- **Masalah:** Landing menjanjikan QRIS; title pay default “Bayar transfer bank”. Di
  produksi, bank transfer adalah jalur utama.  
- **Saran:** Samakan copy dengan metode aktif, atau tulis “Bayar online (QRIS / transfer)”.

### U5 · Tanggal ditampilkan lewat UTC, bukan kalender lokal

- **Halaman / fitur:** Marketplace · semua tampilan tanggal  
- **Bukti (path):** `public/book/app.js:49-51`  
- **Masalah:** `toISOString().slice(0, 10)` membuat tanggal di zona WIB bisa mundur 1 hari
  dibanding admin/reception yang memakai `toLocaleDateString('id-ID')`.  
- **Saran:** Format lokal/`id-ID` konsisten di ketiga permukaan.

### U6 · Error bayar / upload memakai `alert()` native

- **Halaman / fitur:** Marketplace · pay & upload bukti  
- **Bukti (path):** `public/book/app.js` (alert pada upload/cancel/validasi tanggal)  
- **Masalah:** Auth/guest memakai `.error` inline; pay memakai dialog browser yang
  memblokir dan terasa inkonsisten.  
- **Saran:** Satu pola pesan error inline / toast di seluruh book.

### U7 · Admin tidak punya tombol konfirmasi / tolak bukti bayar

- **Halaman / fitur:** Admin · Booking  
- **Bukti (path):** `public/app.js` — tidak ada pemanggil `confirm-payment` /
  `reject-proof`; API ada di `src/routes.js`  
- **Masalah:** Staf hanya punya Resend QR / Check-out / Batalkan. Tidak ada UI “Tandai
  lunas” atau “Tolak bukti”. (Selaras temuan I3 di laporan integrasi: status
  `awaiting_confirmation` juga tidak pernah ditulis.)  
- **Saran:** Tambah aksi konfirmasi/tolak, atau hapus endpoint mati dan dokumentasikan
  bahwa cancel adalah koreksi tunggal — tapi UI harus jelas.

### U8 · Sesi admin habis → login tanpa mode & tanpa deep link

- **Halaman / fitur:** Admin · session  
- **Bukti (path):** `public/app.js:91-93`  
- **Masalah:** `401` → `window.location.replace('/login.html')`. Mode platform hilang
  (`?mode=platform`), hash halaman ikut hilang.  
- **Saran:** Redirect
  `/login.html?mode=…&next=` + encode path/hash saat ini.

### U9 · Reception: tidak ada loading saat verifikasi QR

- **Halaman / fitur:** Reception · scan → lookup  
- **Bukti (path):** `public/reception/index.html:543-545` (`setStatus` no-op)  
- **Masalah:** Setelah scan, kamera berhenti; request lookup berjalan tanpa indikator
  “Memverifikasi…”. Layar terlihat beku.  
- **Saran:** Overlay / spinner / status pill selama `busy`.

### U10 · Reception: daftar kamar kosong gagal diam-diam

- **Halaman / fitur:** Reception · assign kamar  
- **Bukti (path):** `public/reception/index.html:1007-1015`  
- **Masalah:** Gagal fetch assignable rooms → `rooms = []` tanpa pesan. UI tetap
  “— Pilih nomor kamar —”; submit baru gagal belakangan.  
- **Saran:** Empty state “Tidak ada kamar tersedia”, disable Submit, tampilkan error
  fetch.

---

## Minor

### U11 · Chip area di landing tidak menandai pilihan aktif

- **Halaman / fitur:** Marketplace · filter area  
- **Bukti (path):** `public/book/app.js` (rebuild chips setelah pilih)  
- **Saran:** Pertahankan `is-active` pada chip yang dipilih.

### U12 · `min` check-out = hari ini, bukan hari setelah check-in

- **Halaman / fitur:** Marketplace · form tanggal  
- **Saran:** Sync `check_out.min` ke hari setelah check-in saat field berubah.

### U13 · Step indicator booking tidak bisa diklik

- **Halaman / fitur:** Marketplace · wizard steps  
- **Saran:** Buat langkah yang sudah selesai menjadi tautan kembali.

### U14 · Sidebar admin mobile tanpa backdrop

- **Halaman / fitur:** Admin · navigasi ≤820px  
- **Bukti (path):** `public/style.css:1345+`  
- **Saran:** Overlay + klik luar + Escape; `aria-expanded` pada toggle.

### U15 · Toast admin tanpa `aria-live`

- **Halaman / fitur:** Admin · `#toast`  
- **Bukti (path):** `public/index.html`, `public/app.js` `toast()`  
- **Saran:** `role="status"` / `aria-live="polite"`.

### U16 · Tombol tutup modal tanpa label aksesibel

- **Halaman / fitur:** Admin · modal  
- **Saran:** `aria-label="Tutup"` pada kontrol ✕.

### U17 · Reception hanya satu breakpoint (720px)

- **Halaman / fitur:** Reception · responsif  
- **Bukti (path):** `public/reception/index.html:436`  
- **Saran:** Aturan tablet / landscape kiosk (768–1280); grid detail lebih lentur.

---

## Checklist “tombol / link / form”

| Item | Hasil |
| ---- | ----- |
| Nav admin (`#/dashboard` … `#/settings`) | OK — hash routes terdaftar di `index.html` |
| Link Reception dari admin (`/reception`) | OK |
| Link Beranda reception (`/reception`) | OK (sudah diperbaiki sebelumnya) |
| Link Admin dari reception (`/admin`) | OK secara teknis; user tanpa sesi diarahkan ke login |
| Form login admin | OK — error inline `#error`, tombol disabled saat submit |
| Form login/daftar tamu | OK — error inline; redirect after login bermasalah (U1) |
| Form tanggal / booking | Submit jalan; validasi malam minimal ada di server + client |
| Upload bukti transfer | Submit jalan; error lewat `alert` (U6) |
| Scan QR reception | Jalan jika kamera diizinkan; error kamera punya UI + retry |
| Submit check-in reception | Jalan; empty rooms / verifying lemah (U9–U10) |
| Confirm / reject payment admin | **Tidak ada tombol** (U7) |

Broken link keras (404 aset / href mati) **tidak ditemukan** di tiga permukaan utama.
Masalahnya lebih ke **perilaku salah / state hilang** daripada tautan putus.

---

## Prioritas perbaikan

| Urutan | ID | Pekerjaan |
| -----: | -- | --------- |
| 1 | U2 | Halaman done & list booking sadar status |
| 2 | U1 | Restore destinasi setelah login |
| 3 | U9–U10 | Loading + empty state reception |
| 4 | U7 + U8 | Aksi bayar admin + redirect login lengkap |
| 5 | U3–U5 | Prefill tanggal, selaraskan copy QRIS/bank, format tanggal lokal |
| 6 | U6, U14–U16 | Polish error UX & aksesibilitas |

---

## Catatan screenshot

| Halaman | Screenshot path |
| ------- | --------------- |
| Semua | *Tidak tersedia* — review berbasis kode; bukti di kolom path berkas di atas |

Untuk melengkapi dengan screenshot runtime, buka `/`, `/book/#/`, `/login.html`,
`/admin`, `/reception` di viewport 375 / 768 / 1280 dan lampirkan ke folder ini, misalnya
`docs/testing-report/screenshots/`.
