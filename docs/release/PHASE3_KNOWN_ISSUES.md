# Known Issues Log — Luckey Platform v1.1.0

**Tanggal:** 21 September 2026  
**Cakupan:** Issue belum ditutup dari Master List Phase 1 (P2/P3) + technical debt R3  
**Status rilis:** Accepted for production **dengan catatan** (lihat sign-off)

Referensi ID = Master Issue List di [PHASE1_CONSOLIDATION.md](./PHASE1_CONSOLIDATION.md).

---

| No | Issue | Jenis | Dampak ke User | Workaround | Target Fix |
| -: | ----- | ----- | -------------- | ---------- | ---------- |
| 10 | Kerentanan di dependency npm (cluster audit) | Bug / Supply chain (P2) | Risiko tidak langsung ke UI; potensi rantai pasok jika paket disalahgunakan | Jangan expose service ke internet tanpa firewall/proxy; pantau `npm audit`; upgrade bertahap di staging | Sprint hardening berikutnya |
| 18 | Login admin bisa mengungkap apakah username ada (timing/short-circuit) | Bug keamanan (P2) | Info kecil bagi penyerang brute-force | Rate limit sudah aktif; pakai username tidak mudah ditebak + password kuat | P2 security |
| 23 | Check-in reception hanya butuh kode QR (tanpa login kiosk) | Desain / keamanan (P2) | Siapa pun yang punya QR bisa check-in dari mana saja | Jaga QR rahasia; check-in hanya di perangkat resepsionis; cabut/cancel booking mencurigakan | Desain token kiosk / IP allowlist |
| 24 | Reception: loading QR & kamar kosong kurang jelas | UX (P2) | Staf bisa bingung saat jaringan lambat / stok habis | Refresh manual; cek ketersediaan kamar di admin dulu | UX reception |
| 25 | Tanggal pencarian di beranda hilang saat pilih properti | UX (P2) | Tamu harus isi tanggal ulang | Isi tanggal lagi di langkah berikutnya | UX book |
| 26 | Teks “Bayar QRIS” vs alur transfer bank tidak selaras | UX / konten (P2) | Sedikit membingungkan; pembayaran tetap jalan via transfer | Ikuti instruksi rekening di layar bayar | Copy UX |
| 27 | Tanggal tamu ditampilkan zona UTC (bisa bergeser di WIB) | UX bug (P2) | Tanggal menginap bisa terlihat mundur 1 hari | Bandingkan dengan tanggal di email konfirmasi | Format tanggal lokal |
| 28 | Error bayar/upload memakai kotak `alert` browser | UX (P2) | Kurang rapi di ponsel | Tutup alert dan coba lagi | Toast in-app |
| 29 | Sesi admin habis → login tanpa mode & tanpa kembali ke halaman tadi | UX (P2) | Staf harus pilih mode login & navigasi ulang | Bookmark `/login.html?mode=platform` atau `?mode=property` | Deep link admin |
| 34 | Hero + logo landing masih besar (~LCP) | Performa (P2) | Landing `/book` terasa lambat di jaringan lemah | Sabar di first load; cache browser membantu kunjungan berikutnya | Kompres/WebP aset |
| 35 | Google Fonts memblokir render | Performa (P2) | First paint tertunda | — | Self-host / `font-display` |
| 36 | Dashboard memuat banyak data lalu disaring di memori | Performa (P2) | Admin lambat jika data sangat besar | Filter rentang waktu; batasi properti | Query agregat SQL |
| 37 | PinCache tanpa batas waktu/prune | Performa / memori (P2) | Risiko memori naik setelah lama jalan | Restart layanan berkala jika perlu | TTL PinCache |
| 38 | Sync access-log BLE berkala bisa menahan server | Performa ops (P2) | UI admin terasa “macet” sesaat saat sync | Hindari sync manual berulang; pantau journal | Job async / throttle |
| 40 | Duplikasi konsep tenant vs customer | Debt R3 | Tidak langsung; rumit bagi developer | Dokumentasikan alur “customer → tenant saat lunas” | Redesign domain |
| 41 | Dead code / import mati | Debt R3 | Tidak langsung | — | Cleanup R2 |
| 42 | `catch` kosong di BLE menyembunyikan error | Debt R3 | Gagal BLE sulit dilacak | Cek journal + log gateway | Logging terstruktur |
| 43 | `routes.js` sangat besar / kompleks | Debt R3 | Perawatan lambat | — | Split router R3-1 |
| 44 | Availability lambat saat ~50 request paralel | Performa (P2) | Jarang terasa di skala kecil | Skala vertikal / batasi traffic | Index + cache |
| 45 | Field teks tanpa batas panjang (10k) | Validasi (P3) | Payload aneh bisa disimpan | Validasi di UI; batasi upload | Max length API |
| 46 | Booking tanggal lampau masih diterima | Validasi bisnis (P3) | Tamu bisa book masa lalu | Tolak manual / batalkan | Validasi check-in ≥ hari ini |
| 47 | `createBooking` tanpa cek ketersediaan internal ekstra | Defense-in-depth (P3) | Risiko rendah (alur normal aman) | Tetap assign lewat API yang ada | Guard di store |
| 48 | Index komposit availability belum ada | Performa DB (P3) | OK di skala kecil | — | Migration index |
| 49 | Naming ID/EN & aktor tumpang tindih | Konsistensi (P3) | Bingung bagi developer baru | Ikuti glossary internal | Rename bertahap |
| 50 | UX minor a11y / breakpoint reception | UX (P3) | Kenyamanan | Gunakan desktop untuk reception padat | Polish UX |
| 51 | Skor Lighthouse book estimasi 55–70 | Performa agregat (P2) | Persepsi lambat | Gabungan #34–#35 | Target >80 |
| 52 | List bookings/access-log tanpa pagination | Performa API (P3) | Lambat jika ribuan baris | Filter status/tanggal | Pagination |
| 53 | Risiko double-booking hanya jika multi-proses SQLite | Residual (P3) | Aman di 1 instance systemd | **Jangan** jalankan multi-instance writer ke file DB yang sama | Tetap single writer |

---

## Catatan prioritas

- **P2 yang paling relevan operasional:** #23 (QR kiosk), #21 sudah fixed, #10 (npm audit), #34–#35 (perceived speed).
- **Jangan** menjalankan lebih dari satu proses Node yang menulis ke `luckey.db` yang sama (#53).
