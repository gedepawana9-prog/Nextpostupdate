# AutoPost — Landing Page (Vercel)

Folder ini **hanya berisi landing page** (halaman publik AutoPost). Dashboard + backend tetap
dijalankan di lokal/Render dan tidak ikut di-deploy ke sini.

## Isi folder

| File | Fungsi |
|---|---|
| `index.html` | Landing page (tanpa sidebar/dashboard, tanpa `app.js`) |
| `style.css` | Salinan dari `public/style.css` (desain Apple-style dipertahankan) |
| `vercel.json` | `cleanUrls` + `trailingSlash` untuk hosting statis |
| `package.json` | Minimal, supaya Vercel mengenali project |

## Cara Deploy ke Vercel

1. **Upload ke GitHub** — buat repository baru, lalu upload isi folder `landing-only/`
   (boleh juga push seluruh project; langkah 4 yang menentukan folder mana yang dipakai).
2. **Buka [vercel.com](https://vercel.com)** dan login (bisa pakai akun GitHub).
3. **Import project** — `Add New… → Project → Import Git Repository` → pilih repo Anda.
4. **Set Root Directory = `landing-only`** — di layar konfigurasi, klik *Edit* pada
   **Root Directory** lalu pilih `landing-only`. Framework Preset: **Other** (static),
   Build Command & Output Directory dibiarkan kosong.
5. **Deploy** — tunggu ±10 detik, Vercel memberi URL publik
   (mis. `https://autopost-landing.vercel.app`).

### Deploy via CLI (opsional)

```bash
cd landing-only
npx vercel        # preview
npx vercel --prod # produksi
```

## Setelah backend siap (Render)

Tombol **Login with Discord** di `index.html` masih memakai placeholder:

```html
<a href="https://autopost-xxx.onrender.com/api/auth/login" class="lp-btn-login">Login with Discord</a>
```

Ganti `autopost-xxx.onrender.com` dengan domain Render yang asli, lalu commit + deploy ulang.
Untuk tes lokal, boleh sementara diganti `http://localhost:3000/api/auth/login`.

## Catatan

- **Angka statistik** (Active Accounts / Messages Sent / Success Rate / Active Threads) di
  `index.html` bersifat **statis**. Di versi lokal angka ini diisi `app.js` lewat
  `/api/public/stats`; di Vercel tidak ada backend, jadi perbarui manual tiap deploy.
- Halaman ini **publik**: jangan menaruh token, ID channel, atau data sensitif apa pun.
- `public/` yang asli tidak diubah — edit di folder ini tidak memengaruhi dashboard lokal.
- Kalau landing page diubah, salin ulang `public/style.css` → `landing-only/style.css`
  agar gaya tetap sama.
