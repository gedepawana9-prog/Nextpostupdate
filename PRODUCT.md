# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Admin/pemilik layanan** — satu orang (atau tim kecil) yang menjalankan server sendiri dan menjual akses ke banyak user. Pekerjaannya: menyalakan/mematikan layanan, approve pembayaran membership, mengatur role & masa aktif, dan membalas chat member.
- **Member (berbayar)** — pemilik akun Discord (mayoritas penjual item/akun game di server komunitas) yang butuh mempromosikan barangnya berulang kali di banyak channel tanpa harus mengetik manual. Biasanya bukan orang teknis: mengakses dari HP atau laptop, tidak meng-host apa pun sendiri.
- **Viewer (belum berbayar)** — user yang sudah login Discord tapi belum membeli membership; bisa melihat produk dan diarahkan untuk upgrade.

## Product Purpose

AutoPost mengirim pesan yang sama secara otomatis dan berulang ke channel Discord pilihan, dengan interval fleksibel (jam/menit/detik) plus delay acak agar kiriman terlihat manusiawi. Satu user bisa mengelola banyak akun Discord dan banyak config channel sekaligus, memantau hasilnya lewat log, dan membayar akses bulanan tanpa perlu mengurus server atau kode. Keberhasilan = pesan promosi user tetap terkirim konsisten, akun aman, dan user tidak perlu memikirkan teknis apa pun.

## Positioning

**Satu dashboard berbayar murah yang lengkap**: multi-akun selfbot, penjadwalan interval + delay acak, log pengiriman, masa aktif, chat langsung dengan admin, dan pembayaran QRIS — semuanya di satu tempat, dijalankan sebagai layanan hosted. Alternatif yang ada menuntut user menjalankan script sendiri, atau hanya menyediakan jadwal tanpa akun/ membership/ dukungan.

## Operating Context

- Produk dipakai harian dan berjalan terus-menerus (task menunggu di latar belakang); user memeriksa dashboard beberapa kali sehari dari HP maupun desktop.
- User berkomunikasi dengan admin lewat chat di dalam dashboard (bukan WhatsApp/Discord), termasuk saat pembayaran belum di-approve.
- Pembayaran dilakukan dengan **QRIS manual**: user transfer, upload bukti, lalu admin approve secara manual. Harga saat ini **Rp15.000 / bulan** (satu paket `monthly`).
- Akun Discord ditambahkan lewat tiga jalur: tempel *user token*, login email+password (dengan dukungan 2FA), atau scan QR dari aplikasi Discord di HP.
- Istilah yang dipakai produk: "config"/"configuration" (satu channel + satu pesan + interval), "akun", "member/viewer", "masa aktif", "log".

## Capabilities and Constraints

**Kapabilitas yang sudah berjalan:** login Discord OAuth2 multi-tenant; manajemen banyak akun selfbot per user; konfigurasi pesan per channel dengan interval minimal 10 detik dan delay acak; siklus task start/stop/resume/edit/hapus; auto-resume saat server restart; penghitung "sent" dan log pengiriman per user; status akun real-time (ACTIVE/CONNECTING/OFFLINE/BANNED); halaman upgrade + order + upload bukti + approve/reject admin; panel admin (user, transaksi, audit log); live chat 1-on-1; landing page pemasaran.

**Batasan teknis yang harus dijaga:**

- Memakai **user token (selfbot)** lewat `discord.js-selfbot-v13`, bukan bot token — tidak ada aplikasi bot yang perlu diundang ke server. Konsekuensinya: token bisa kedaluwarsa/invalid dan akun bisa kena limit, jadi status akun dan penanganan token invalid adalah bagian inti produk.
- Satu proses Node.js + Express, satu file SQLite (`data/database.db`), sesi login disimpan di file store dan harus bertahan saat server restart.
- Semua data terpisah per user Discord (multi-tenant); tidak ada kolaborasi antar user.
- Pasar & bahasa: Indonesia, harga dalam Rupiah, copy antarmuka berbahasa Indonesia/Inggris campur.

**Fakta yang belum diputuskan:** hanya ada satu paket (`monthly` Rp15.000) — paket lain belum diputuskan; integrasi payment gateway (Midtrans/Xendit) baru rencana, belum dipakai; belum ada aplikasi mobile native.

## Brand Commitments

- Nama produk: **AutoPost** (dipakai di judul halaman dan sidebar).
- Nada bicara: santai, langsung, teknis-secukupnya, bahasa Indonesia; menyapa user dengan "kamu" dan menjelaskan langkah berikutnya, bukan jargon.
- Belum ada aset brand formal (logo masih ikon SVG inline, belum ada file logo/maskot, belum ada panduan visual tertulis).

## Evidence on Hand

- Data pemakaian nyata di `data/database.db`: akun selfbot aktif, 3 config berjalan dengan interval 2 jam, puluhan baris log pengiriman sukses.
- **Tidak ada** testimoni, studi kasus, angka pertumbuhan, atau logo klien. Semua klaim pemasaran ke depan harus jujur pada bukti ini dan tidak mengarang sosial proof.

## Product Principles

1. **Kejujuran keadaan di atas segalanya.** Dashboard harus selalu menampilkan keadaan sebenarnya (login, config, jumlah terkirim, status akun). Kehilangan sesi atau data yang tampak "menghilang" adalah kegagalan kepercayaan terbesar; sesi dan data harus bertahan melewati restart.
2. **Akun user lebih berharga daripada pesannya.** Kirim pelan-pelan dan manusiawi (interval + delay acak, tidak dobel, tidak bolong) daripada cepat tapi berisiko limit/ban.
3. **Nol pekerjaan teknis untuk user.** Tempel token atau scan QR, pilih channel, isi pesan, jalan. Tidak ada server, CLI, atau konfigurasi file yang harus disentuh user.
4. **Satu layar untuk semua kebutuhan.** Akun, jadwal, log, masa aktif, dan komunikasi dengan admin berada di dashboard yang sama — user tidak perlu pindah kanal.
5. **Uang dan akses harus jelas.** Harga, status pembayaran, dan masa aktif selalu terbaca; approve admin cepat dan tercatat.
