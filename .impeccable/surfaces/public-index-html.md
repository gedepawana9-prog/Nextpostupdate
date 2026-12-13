---
version: 1
slug: "public-index-html"
primary_target: "public/index.html"
related_targets: []
---

# AutoPost — dashboard (`public/index.html`)

**Scope & mode:** seluruh aplikasi setelah login (Dashboard, Accounts, Configurations, Logs, Upgrade, Admin, Chat). Surface **Operate**: pengguna bekerja di sini berulang kali sehari, sering dari HP.

**Audience / job / action:** admin layanan (approve pembayaran, atur user) dan member berbayar (menjaga auto-post tetap jalan). Tugas utama: membaca keadaan (config mana jalan, kapan kirim berikutnya, akun sehat) dan memperbaiki yang rusak dalam hitungan detik. Konten: data nyata dari `data/database.db` — nama akun, channel, interval, jumlah terkirim, log.

**Constraints:** ID elemen tidak berubah (`app.js` bergantung padanya); `app.js` hanya boleh disentuh untuk emoji→SVG; sidebar menjadi bottom bar di mobile; input menyatu dengan ground gelap; kontras WCAG AA.

## Direction contract

THESIS: Dashboard ini adalah **papan keberangkatan**: jadwal kirim per channel dibaca seperti timetable, bukan kartu-kartu generik. Yang ditolak: sidebar gelap + empat stat card + grid kartu abu-abu dengan satu aksen ungu.

OWN-WORLD: Ground flint hijau-hitam (#0B0F10, panel #111A1B) dengan hairline 1px rgba(...,.07); angka dan label dalam DM Mono tabular; judul dalam Barlow Condensed uppercase bertracking rapat; empat warna status sebagai rail 4px di tepi kiri tiap baris — lime #B6F26B (running), amber #FFC24B (waiting), merah #FF6B5A (failed), slate #6E8B93 (paused). Lime juga menjadi tinta aksi (tombol primary). Permukaan memakai satu inset highlight + bayangan berlapis, bukan glass tebal.

STORY: Pengguna membuka dashboard, langsung melihat baris mana yang berangkat, sisa intervalnya, dan mana yang berhenti — lalu menekan Start/Stop/Edit pada baris itu. Papan harus terbaca dari jarak satu layar tanpa hover.

FIRST VIEWPORT: Sidebar 252px dengan rail navigasi; header halaman uppercase; empat panel statistik berangka mono besar (Active Configs, Messages Sent, Success Rate, Accounts) dengan garis hairline atas berwarna; di bawahnya papan "Active Configurations" berisi baris-baris berstate-rail dan kolom NEXT/SENT rata kanan; aksi utama (New Configuration / Start) berupa tombol lime di kanan header.

FORM: kandidat #6 dari daftar grounded (papan jadwal), dinaikkan oleh disiplin kolom hairline + angka tabular dari ikeda-datamatics, palet empat warna status dari transit diagram, bottom bar thumb-reachable dari warm consumer app, dan transisi state bertahap 90ms dari rw-manual-acetate. seed: 792dc29a28843cbf

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
