# Project Context: Selfbot Discord Dashboard

## 📌 Deskripsi Project
Dashboard web untuk mengelola banyak akun (multi-token) Discord Selfbot **per user Discord** (multi-tenant). Setiap user login via Discord OAuth dan memiliki data sendiri. User dapat mengatur pengiriman pesan otomatis ke channel Discord dengan interval fleksibel (jam/menit/detik) dan delay acak untuk menghindari deteksi spam.

**Sedang dalam proses penambahan fitur:** Sistem Role (admin/member/viewer), Membership berbayar (QRIS manual + approve admin), dan Live Chat 1-on-1 member ↔ admin.

## 🛠️ Tech Stack
- **Runtime:** Node.js (v22)
- **Backend:** Express.js 5
- **Database:** SQLite via `better-sqlite3` (file: `data/database.db`, WAL mode) — **baru, migrasi dari JSON selesai**
- **Discord Library:** `discord.js-selfbot-v13`
- **Auth:** Discord OAuth2 (`identify` scope) + `express-session` + `session-file-store` (tahan restart)
- **HTTP Client:** `axios` (OAuth token exchange)
- **Frontend:** Vanilla HTML/CSS/JS (SPA, dark mode, sidebar SaaS-style)

## 📁 Struktur Folder & File
```text
selfbot-dashboard/
├── data/
│   ├── database.db       (SQLite - SUMBER DATA UTAMA sekarang)
│   ├── config.json       (backup data lama, sudah tidak dipakai backend)
│   ├── logs.json         (backup log lama)
│   └── sessions/         (file session FileStore)
├── public/
│   ├── index.html        (login view + app view: Dashboard/Accounts/Configurations/Logs)
│   ├── style.css         (dark theme, config-card grid, time-inputs, login, badge)
│   └── app.js            (SPA logic, channel search datalist, polling 10s, snake_case dari DB)
├── src/
│   ├── config/config.js      (baca .env)
│   ├── db/
│   │   ├── database.js       (koneksi SQLite + schema 9 tabel + index)
│   │   └── migrate.js        (script one-time migrasi JSON → SQLite, set admin dari ADMIN_IDS)
│   ├── routes/
│   │   ├── auth.js           (OAuth2: /login, /callback, /me, /logout)
│   │   ├── accounts.js       (CRUD akun selfbot per-user, versi DB)
│   │   ├── payments.js       (info 3 paket, order per-plan, upload bukti, approve admin)
│   │   ├── user.js           (webhook: GET/POST /api/user/webhook + POST /test)
│   │   └── tasks.js          (start/resume/stop/delete/list, versi DB)
│   ├── scheduler/
│   │   ├── ChannelTask.js    (timer + delay acak, incrementTerkirim ke DB, logSend 6 arg)
│   │   └── Scheduler.js      (Map key accountId:channelId, listTasks dari DB, resumeAll hanya running)
│   ├── services/
│   │   ├── discord.js        (validateToken, getGuilds, getChannels - client cache per token)
│   │   ├── storage.js        (VERSI DB: ensureUser/getUser, CRUD accounts/tasks, incrementTerkirim)
│   │   ├── membership.js     (activateMembership: durasi ikut plan 30/60/90 + extend; grantTrial 1 hari sekali)
│   │   └── webhookLogger.js  (queueWebhook batch 5 detik, warna embed, auto-disable 3x gagal)
│   ├── utils/logger.js       (VERSI DB: logSend(channelId, status, detail, accountId, userId, message) → tabel logs)
│   └── index.js              (Express, session FileStore, requireAuth, /api/logs query DB)
├── .env                  (PORT, DISCORD_CLIENT_ID/SECRET, SESSION_SECRET, ADMIN_IDS, CRON_SECRET, QRIS_STATIC_TEXT, PRICE_1M/PRICE_2M/PRICE_3M, ADMIN_ALERT_WEBHOOK)
├── .env.example          (template variabel .env, aman di-commit)
├── PROJECT_CONTEXT.md
└── package.json
🗄️ Database Schema (SQLite)
users: discord_id (PK), username, avatar, role (admin|member|viewer, default viewer), blocked, membership_started_at, membership_expires_at, trial_used (0|1 — trial 1 hari sekali per akun), webhook_url, webhook_enabled, created_at
accounts: id (PK), user_id (FK), token, username, tag, avatar, discord_user_id, added_at
tasks: PRIMARY KEY (account_id, channel_id), user_id, guild_id, message, interval, random_delay, running, jumlah_terkirim
logs: id (auto), time, channel_id, account_id, user_id, status, detail, message
memberships: id, user_id, order_id (unique), plan (1_month|2_months|3_months|trial), amount, status, started_at, expires_at, payment_method, created_at
payments: id, membership_id, order_id (unique), proof_path, gross_amount, status, raw_payload, paid_at, created_at
audit_logs: id, actor_id, action, target_type, target_id, metadata (JSON), created_at
conversations: id, user_id (UNIQUE — 1 user = 1 conversation), status, last_message_at
messages: id, conversation_id (FK), sender_id, sender_role, body, read_at, created_at
🔐 Alur Autentikasi
checkAuth() fetch /api/auth/me → belum login tampilkan loginView
Login Discord OAuth → callback → simpan req.session.user (id, username, avatar)
Session FileStore (data/sessions/) — tahan restart, maxAge 24 jam
Middleware requireAuth proteksi semua API + panggil storage.ensureUser()
Role otomatis: user dengan ID di ADMIN_IDS → role admin, lainnya viewer (di ensureUser, role tidak ditimpa jika sudah ada)
⚡ Fitur Selesai
Login Discord OAuth2 + multi-tenant (data per user, sekarang per baris di tabel users)
Session persisten (FileStore)
Multi-Account selfbot (tabel accounts)
Config task: akun → server → channel (search datalist), pesan, interval j/m/d → total detik, random delay
Task lifecycle: Start/Stop (task tetap tersimpan, status STOPPED)/Resume/Edit (auto-fill via guildId)/Delete
Random delay tiap siklus + delay awal 5-15 detik
Auto-resume hanya task running=1 dari DB
Dashboard stats (Active Configs = running saja) + panel Active Configs & Recent Activity
Activity Logs dari DB: badge status, account name, channel_id, time, isi pesan (potong 50 char) + error detail
UI: kartu config grid, badge RUNNING/STOPPED, tombol ⏹▶✏️🗑, tombol Back di form
MIGRASI DATABASE — semua data (users, accounts, tasks, logs) kini di SQLite; jumlah_terkirim tidak reset saat restart
🔌 API Endpoints
GET /api/auth/me, GET /api/auth/login, GET /api/auth/callback, GET /api/auth/logout
GET /api/accounts — list akun user (token masked: slice(0,6)...slice(-4))
POST /api/accounts — add akun (validasi token dulu)
DELETE /api/accounts/:id — remove + stop task-nya
GET /api/accounts/:id/guilds dan .../guilds/:guildId/channels
GET /api/tasks — listTasks (dari DB, camelCase diresponse oleh Scheduler)
POST /api/tasks/start — body: accountId, guildId, channelId, message, interval, randomDelay
POST /api/tasks/resume — body: accountId, channelId (config dari DB)
POST /api/tasks/stop — set running=0, task tersimpan
DELETE /api/tasks — hapus permanen
GET /api/logs — SELECT * FROM logs WHERE user_id = ? ORDER BY id DESC LIMIT 500
GET /api/payments/info — 3 paket (plans: id/label/days/price) + qrisText + trialUsed
POST /api/payments/order — body: plan (1m/2m/3m) → nominal & plan disimpan, order pending dipakai ulang
POST /api/payments/upload/:orderId — upload bukti transfer (multipart, field proof)
GET /api/payments/my — riwayat order + planLabel
POST /api/admin/payments/:orderId/approve — aktivasi dinamis 30/60/90 hari (extend kalau masih aktif)
POST /api/admin/users/:id/trial — trial 1 hari, hanya sekali per akun (trial_used)
GET  /api/user/webhook — URL + status enable + flag premium
POST /api/user/webhook — body: url dan/atau enabled (validasi https://discord.com/api/webhooks/...)
POST /api/user/webhook/test — kirim 1 embed test ke webhook tersimpan
🧠 Aturan & Logika Penting
Format data DB = snake_case (channel_id, account_id, jumlah_terkirim) — Scheduler.listTasks() memetakan ke camelCase untuk response; frontend loadLogs() memakai snake_case langsung (l.channel_id, l.account_id)
Key task Scheduler: accountId:channelId di Map
Interval minimum: 10 detik
Safety parse: pola try/catch + trim() (warisan era JSON, tetap dijaga di DB operations)
logSend: 6 parameter (channelId, status, detail, accountId, userId, message) → INSERT ke tabel logs
Channel search: input + datalist; hidden #channelSelect simpan ID; mapping channelMap (label→id)
ChannelTask.start(): login non-blocking (.catch) agar tidak menggantung startup
Jangan gunakan: config.json/logs.json untuk logika baru — hanya backup
🚧 Roadmap (Tahapan Feature Upgrade)
text
Tahap 1  ✅ Setup SQLite + migrasi data dari JSON
Tahap 2  ✅ Refactor storage/Scheduler/routes/logger/index.js ke DB
Tahap 3  ⏳ Role system: middleware role check, lazy-check membership expired
Tahap 4  ⏳ Halaman upgrade: QRIS statis + upload bukti + order MEM-{discordId}-{timestamp}
Tahap 5  ⏳ Panel admin: manajemen user, approve transaksi, pengaturan, audit log
Tahap 6  ⏳ Live chat 1-on-1 member↔admin (polling 3s, unread badge, rate limit 10 msg/menit)
Tahap 7  ⏳ Polesan UI: badge role sidebar, banner masa aktif, CTA upgrade untuk viewer
Pembayaran: manual dulu (QRIS statis, admin approve) — struktur tabel payments siap untuk gateway (Midtrans/Xendit) nanti
Admin = ID di ADMIN_IDS (env) — sudah di-set saat migrasi
Chat: tiap member 1 conversation terpisah dengan admin (conversations.user_id UNIQUE)
Tanggal disimpan UTC, ditampilkan Asia/Jakarta
Nanti jalankan cron expire harian + lazy-check di requireAuth