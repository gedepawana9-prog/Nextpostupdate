# Design system — AutoPost

> Dunia visual: **THE BOARD** (papan keberangkatan). Dashboard dibaca seperti timetable:
> baris jadwal, kolom rata, angka tabular, rail status. Surface: **Operate**.
> Dunia hanya menyumbang type, palette, density, dan satu signature move — layout & kontrol tetap standar web.

## Signature move

**Baris jadwal.** Setiap config adalah satu baris papan: rail status 3px di tepi kiri (warna = keadaan),
channel id + akun di kiri, lalu tiga kolom angka rata kanan dengan divider hairline — **NEXT** (interval,
primer), **JITTER** (delay acak), **SENT** (jumlah terkirim) — dan aksi di ujung kanan. Kolom wajib rata
antar baris (`min-width` tetap + `font-variant-numeric: tabular-nums`).

## Tokens

### Warna (dark, tinted — bukan abu netral)

| Token | Nilai | Pakai |
|---|---|---|
| `--bg-main` | `#0b0f10` | ground (flint hijau-hitam) |
| `--bg-panel` / `--bg-panel-2` | `#111a1b` / `#0e1516` | panel, gradient atas→bawah |
| `--bg-inset` | `#0a1011` | input, tabel, area chat, QRIS box |
| `--line` / `--line-strong` | `rgba(232,240,238,.075)` / `.15` | hairline |
| `--text-primary` | `#e8f0ee` | teks utama (16.6:1) |
| `--text-secondary` | `#9ab0ac` | meta, subtitle (7.4:1) |
| `--text-muted` | `#7e918b` | label mikro (5.3:1 di panel) |
| `--ink` | `#b6f26b` | angka, id, aksi primer (lime fosfor) |
| `--ink-on` | `#0a1206` | teks di atas lime |
| `--state-run` / `--state-wait` / `--state-fail` / `--state-idle` | `#b6f26b` / `#ffc24b` / `#ff6b5a` / `#6e8b93` | rail, chip, aksen status |

Warna status **hanya** untuk keadaan (`running/waiting/failed/paused`) — bukan dekorasi.
Lime juga tinta aksi (tombol primary, tautan) supaya warna tidak tersebar sebagai aksen acak.

### Tipografi

| Peran | Face | Aturan |
|---|---|---|
| Teks UI | **Barlow** 400/500/600 | body 13–13.5px, measure ≤62ch |
| Display & label | **Barlow Condensed** 600 | heading uppercase, judul halaman 30px, label mikro 10–11.5px, tracking .04–.07em |
| Data | **DM Mono** 400/500 | angka, channel id, timestamp, token preview, QRIS text, `tabular-nums` |

Mono **hanya** untuk data/measurement; label memakai display face (menghindari mono-as-costume).
Tidak ada gradient text, tidak ada eyebrow di atas heading (heading membawa dirinya sendiri).

### Geometri & elevasi

- Radius: panel/kartu `12px`, kontrol `7px`, chip `pill`.
- Elevasi **satu cara**: hairline border untuk panel (tanpa shadow); shadow netral hanya untuk elemen
  yang benar-benar terangkat (tombol primary saat hover, bar bottom-nav mobile). Tidak ada colored glow.
- Spacing: grup rapat (6–10px), pemisahan lega (18–24px), lebih banyak ruang di atas heading daripada di bawahnya.
- Motion: langkah diskret `90ms steps(2, end)` untuk state/hover; satu animasi masuk per view (`steps(4)`); `prefers-reduced-motion` mematikan semuanya.

## Komponen

- **Sidebar** 252px, tint gelap, item aktif = tint lime + ikon lime (tanpa rail dekoratif). Mobile ≤768px → **bottom navigation bar** (ikon di atas label mono/condensed 10px, `env(safe-area-inset-bottom)`).
- **Stat module**: satu blok bergaris 1px berisi 4 sel; label condensed uppercase, angka display 40px; nilai lime untuk metrik hidup (`Active Configs`, `Success Rate`).
- **Panel**: gradient panel + hairline, heading `h2` condensed uppercase.
- **Badge/chip**: display face uppercase 10px + `.dot` 6px; warna per status; `.connecting .dot` berdenyut (data nyata).
- **Tombol**: primary = isi lime teks gelap + ring 1px; secondary = outline hairline transparan; chip = outline kecil mono-free; ikon selalu SVG 13–16px `stroke-width 1.75–2`.
- **Form**: input `--bg-inset` + border hairline (tanpa kotak putih), fokus = ring lime `0 0 0 3px rgba(182,242,107,.1)`; label condensed uppercase.
- **Tabel**: `th` condensed uppercase 11px dengan tracking, baris hairline, hover tint lime 3.5%; sel id/waktu memakai mono.
- **Ikon**: SVG inline (Lucide-style, stroke 1.75/2) — tidak ada emoji di UI.

## Browser surfaces

`::selection` lime 24%; `caret-color: var(--ink)`; `:focus-visible` ring lime 2px (offset 2px, -2px untuk baris/nav);
scrollbar 7px `rgba(232,240,238,.10)`; angka tabular via `font-variant-numeric` di body.

## Aksesibilitas

- Kontras: body ≥4.5:1 (`--text-muted` 5.3:1), large text ≥3:1; placeholder `#7d918c`.
- Hierarki heading `h1 → h2` (tidak melompat ke h3); kontrol nyata (button/link) dengan label atau `title`.
- Status tidak pernah hanya warna: selalu ada teks chip ("RUNNING"/"STOPPED"/"BANNED").
- Target sentuh mobile ≥36px; baris papan 116px di mobile (dua baris grid).

## Landing page (publik)

Landing (`#landingView`) memakai **dunia yang sama** dengan dashboard: ground flint, teks off-white,
aksen lime solid (bukan gradient), hairline `var(--line)`, panel mockup `#111618` dengan border (tanpa shadow),
angka statistik DM Mono, heading Barlow Condensed uppercase. Pengganti dot berdenyut = **satu garis hairline
dengan segmen lime di tengah**. Total animasi di landing: **0** (statis, tenang).

## Batas yang dijaga

- `id` elemen tidak boleh berubah (dipakai `public/app.js`); `app.js` hanya boleh disentuh untuk mengganti emoji → SVG.
- `landing-only/` adalah salinan deploy statis: `index.html` (tanpa `#appView`, tanpa `app.js`, link login → Render)
  dan `style.css` hasil salinan `public/style.css`. Keduanya harus disinkronkan setiap kali landing berubah.

