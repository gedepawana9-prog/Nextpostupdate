const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// Pastikan folder data ada
const dataDir = path.join(__dirname, '..', '..', 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'database.db'));
db.pragma('journal_mode = WAL'); // performa & aman untuk banyak tulis

// ================== SCHEMA ==================
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  discord_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  avatar TEXT,
  role TEXT NOT NULL DEFAULT 'viewer',        -- admin | member | viewer
  blocked INTEGER NOT NULL DEFAULT 0,
  membership_started_at TEXT,
  membership_expires_at TEXT,
  trial_used INTEGER NOT NULL DEFAULT 0,       -- 1 = sudah pernah ambil trial 1 hari
  webhook_url TEXT,                            -- Discord webhook pribadi user
  webhook_enabled INTEGER NOT NULL DEFAULT 0,  -- 1 = notifikasi dikirim ke webhook
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);


CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_expires ON users(membership_expires_at);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token TEXT NOT NULL,
  username TEXT,
  tag TEXT,
  avatar TEXT,
  discord_user_id TEXT,
  added_at TEXT,
  token_invalid INTEGER NOT NULL DEFAULT 0,      -- di-set oleh cron checkTokenValidity()
  is_rental INTEGER NOT NULL DEFAULT 0,          -- 1 = akun hasil sewa dari stok rental
  rented_until TEXT,                             -- masa aktif sewa (akun rental)
  rental_stock_id TEXT,                          -- relasi ke rental_stocks.id
  FOREIGN KEY (user_id) REFERENCES users(discord_id)
);
CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);

-- Stok bot yang bisa disewa user. Token di sini TIDAK pernah dikirim ke user.
CREATE TABLE IF NOT EXISTS rental_stocks (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  username TEXT,
  avatar TEXT,
  status TEXT NOT NULL DEFAULT 'available',      -- available | reserved | rented
  rented_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_rental_stocks_status ON rental_stocks(status);

CREATE TABLE IF NOT EXISTS tasks (
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  guild_id TEXT,
  guild_name TEXT,                             -- nama server (guild) untuk tampilan UI
  channel_name TEXT,                           -- nama channel (#nama) untuk tampilan UI
  message TEXT NOT NULL,
  interval INTEGER NOT NULL,
  random_delay INTEGER NOT NULL DEFAULT 0,
  running INTEGER NOT NULL DEFAULT 0,
  jumlah_terkirim INTEGER NOT NULL DEFAULT 0,
  last_sent_at TEXT,                             -- ISO time pesan terakhir (anti-spam saat restart)
  PRIMARY KEY (account_id, channel_id),
  FOREIGN KEY (user_id) REFERENCES users(discord_id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  created_at TEXT,                              -- waktu lokal YYYY-MM-DD HH:mm:ss (filter tanggal)
  channel_id TEXT NOT NULL,
  guild_name TEXT,                             -- nama server (guild) untuk tampilan UI
  channel_name TEXT,                           -- nama channel (#nama) untuk tampilan UI
  account_id TEXT,
  user_id TEXT,
  status TEXT NOT NULL,
  detail TEXT,
  message TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_user ON logs(user_id);
-- index waktu: dipakai pruneLogs() (hapus log > 10 hari) supaya DELETE cepat
CREATE INDEX IF NOT EXISTS idx_logs_time ON logs(time);
CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at);

CREATE TABLE IF NOT EXISTS memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  order_id TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT '1_month',      -- 1_month | 2_months | 3_months | trial
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',     -- pending | paid | expired | failed | rejected
  started_at TEXT,
  expires_at TEXT,
  payment_method TEXT NOT NULL DEFAULT 'qris_manual',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(discord_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  membership_id INTEGER,
  order_id TEXT NOT NULL UNIQUE,
  proof_path TEXT,                             -- path bukti transfer (upload)
  gross_amount REAL NOT NULL,
  nominal_unik REAL,                           -- nominal unik (harga + 3 digit) untuk QRIS dinamis & OCR
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | paid | rejected
  raw_payload TEXT,
  paid_at TEXT,
  rental_stock_id TEXT,                        -- diisi kalau order berasal dari stok rental
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (membership_id) REFERENCES memberships(id)
);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata TEXT,                               -- JSON string
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL UNIQUE,                -- 1 user = 1 conversation dengan admin
  status TEXT NOT NULL DEFAULT 'open',         -- open | closed
  last_message_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(discord_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL,
  sender_id TEXT NOT NULL,
  sender_role TEXT NOT NULL,                   -- member | admin
  body TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id)
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
`);

// ================== MIGRASI RINGAN ==================
// `time` tetap format tampilan (locale id-ID) supaya UI tidak berubah.
// `created_at` menyimpan waktu LOKAL "YYYY-MM-DD HH:mm:ss" (bukan UTC) supaya
// date(created_at) sama dengan tanggal yang tampil di kolom `time`.
try {
  const kolomLogs = db.prepare(`PRAGMA table_info(logs)`).all().map(c => c.name);
  if (!kolomLogs.includes('created_at')) {
    db.exec(`ALTER TABLE logs ADD COLUMN created_at TEXT`);
    console.log('🛠  Migrasi: kolom logs.created_at ditambahkan');
    backfillLogCreatedAt();
  }
  normalizeLogCreatedAt();
} catch (e) {
  console.error('⚠️  Migrasi logs.created_at gagal:', e.message);
}

// ================== MIGRASI: accounts.token_invalid ==================
// Kolom ini dipakai cron.checkTokenValidity() dan status "BANNED" di menu Accounts.
// Database lama belum punya kolomnya (CREATE TABLE IF NOT EXISTS tidak menambah kolom),
// jadi ditambahkan lewat ALTER yang idempotent.
try {
  const kolomAccounts = db.prepare(`PRAGMA table_info(accounts)`).all().map(c => c.name);
  if (!kolomAccounts.includes('token_invalid')) {
    db.exec(`ALTER TABLE accounts ADD COLUMN token_invalid INTEGER NOT NULL DEFAULT 0`);
    console.log('🛠  Migrasi: kolom accounts.token_invalid ditambahkan');
  }
} catch (e) {
  console.error('⚠️  Migrasi accounts.token_invalid gagal:', e.message);
}

// ================== MIGRASI: akun rental (accounts.is_rental & payments.rental_stock_id) ==================
// Database lama belum punya kolom-kolom ini (CREATE TABLE IF NOT EXISTS tidak
// menambah kolom), jadi ditambahkan lewat ALTER yang idempotent.
try {
  const kolomAccountsRental = db.prepare(`PRAGMA table_info(accounts)`).all().map(c => c.name);
  if (!kolomAccountsRental.includes('is_rental')) {
    db.exec(`ALTER TABLE accounts ADD COLUMN is_rental INTEGER NOT NULL DEFAULT 0`);
    console.log('🛠  Migrasi: kolom accounts.is_rental ditambahkan');
  }
  if (!kolomAccountsRental.includes('rented_until')) {
    db.exec(`ALTER TABLE accounts ADD COLUMN rented_until TEXT`);
    console.log('🛠  Migrasi: kolom accounts.rented_until ditambahkan');
  }
  if (!kolomAccountsRental.includes('rental_stock_id')) {
    db.exec(`ALTER TABLE accounts ADD COLUMN rental_stock_id TEXT`);
    console.log('🛠  Migrasi: kolom accounts.rental_stock_id ditambahkan');
  }
  // Index dibuat SETELAH kolom dipastikan ada (DB lama belum punya kolom ini).
  db.exec(`CREATE INDEX IF NOT EXISTS idx_accounts_rental_stock ON accounts(rental_stock_id)`);
} catch (e) {
  console.error('⚠️  Migrasi kolom rental di accounts gagal:', e.message);
}

try {
  const kolomPayments = db.prepare(`PRAGMA table_info(payments)`).all().map(c => c.name);
  if (!kolomPayments.includes('rental_stock_id')) {
    db.exec(`ALTER TABLE payments ADD COLUMN rental_stock_id TEXT`);
    console.log('🛠  Migrasi: kolom payments.rental_stock_id ditambahkan');
  }
} catch (e) {
  console.error('⚠️  Migrasi payments.rental_stock_id gagal:', e.message);
}

// ================== MIGRASI: payments.nominal_unik ==================
// Dipakai QRIS dinamis + OCR auto-approve. Database lama belum punya kolomnya.
try {
  const kolomPaymentsNominal = db.prepare(`PRAGMA table_info(payments)`).all().map(c => c.name);
  if (!kolomPaymentsNominal.includes('nominal_unik')) {
    db.exec(`ALTER TABLE payments ADD COLUMN nominal_unik REAL`);
    console.log('🛠  Migrasi: kolom payments.nominal_unik ditambahkan');
  }
} catch (e) {
  console.error('⚠️  Migrasi payments.nominal_unik gagal:', e.message);
}

// ================== MIGRASI: tasks.last_sent_at ==================
// Dipakai Smart Interval Persistence: saat server restart / config diedit,
// ChannelTask menghitung sisa interval dari kolom ini supaya tidak kirim dobel.
try {
  const kolomTasks = db.prepare(`PRAGMA table_info(tasks)`).all().map(c => c.name);
  if (!kolomTasks.includes('last_sent_at')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN last_sent_at TEXT`);
    console.log('🛠  Migrasi: kolom tasks.last_sent_at ditambahkan');
  }
} catch (e) {
  console.error('⚠️  Migrasi tasks.last_sent_at gagal:', e.message);
}

// ================== MIGRASI: nama guild/channel (tasks & logs) ==================
// Database lama hanya menyimpan ID angka. Kolom *_name dipakai UI supaya
// Configurations & Logs menampilkan nama server/channel (fallback ke ID kalau NULL).
try {
  const kolomTasksNama = db.prepare(`PRAGMA table_info(tasks)`).all().map(c => c.name);
  if (!kolomTasksNama.includes('guild_name')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN guild_name TEXT`);
    console.log('🛠  Migrasi: kolom tasks.guild_name ditambahkan');
  }
  if (!kolomTasksNama.includes('channel_name')) {
    db.exec(`ALTER TABLE tasks ADD COLUMN channel_name TEXT`);
    console.log('🛠  Migrasi: kolom tasks.channel_name ditambahkan');
  }

  const kolomLogsNama = db.prepare(`PRAGMA table_info(logs)`).all().map(c => c.name);
  if (!kolomLogsNama.includes('guild_name')) {
    db.exec(`ALTER TABLE logs ADD COLUMN guild_name TEXT`);
    console.log('🛠  Migrasi: kolom logs.guild_name ditambahkan');
  }
  if (!kolomLogsNama.includes('channel_name')) {
    db.exec(`ALTER TABLE logs ADD COLUMN channel_name TEXT`);
    console.log('🛠  Migrasi: kolom logs.channel_name ditambahkan');
  }
} catch (e) {
  console.error('⚠️  Migrasi kolom nama guild/channel gagal:', e.message);
}

// Isi nama pada log lama dari tabel tasks (account_id + channel_id yang sama).
// Log yang ditulis sebelum fitur nama ada cuma punya ID, jadi tanpa backfill ini
// baris lama selamanya tampil "Unknown Server | #123" di menu Logs.
function backfillLogNames() {
  try {
    const info = db.prepare(
      `UPDATE logs SET
         guild_name   = COALESCE(guild_name,   (SELECT t.guild_name   FROM tasks t
                          WHERE t.account_id = logs.account_id AND t.channel_id = logs.channel_id
                            AND t.guild_name IS NOT NULL LIMIT 1)),
         channel_name = COALESCE(channel_name, (SELECT t.channel_name FROM tasks t
                          WHERE t.account_id = logs.account_id AND t.channel_id = logs.channel_id
                            AND t.channel_name IS NOT NULL LIMIT 1))
       WHERE (guild_name IS NULL OR channel_name IS NULL)
         AND EXISTS (SELECT 1 FROM tasks t
                     WHERE t.account_id = logs.account_id AND t.channel_id = logs.channel_id
                       AND (t.guild_name IS NOT NULL OR t.channel_name IS NOT NULL))`
    ).run();
    if (info.changes) console.log(`🛠  Migrasi: nama server/channel diisi untuk ${info.changes} log lama`);
  } catch (e) {
    console.error('⚠️  Backfill nama log gagal:', e.message);
  }
}
backfillLogNames();

// ================== MIGRASI: kolom webhook & trial di users ==================
// Database lama dibuat sebelum fitur Webhook Discord & paket Trial ada
// (CREATE TABLE IF NOT EXISTS tidak menambah kolom), jadi ditambahkan lewat ALTER.
try {
  const kolomUsers = db.prepare(`PRAGMA table_info(users)`).all().map(c => c.name);

  if (!kolomUsers.includes('webhook_url')) {
    db.exec(`ALTER TABLE users ADD COLUMN webhook_url TEXT`);
    console.log('🛠  Migrasi: kolom users.webhook_url ditambahkan');
  }
  if (!kolomUsers.includes('webhook_enabled')) {
    db.exec(`ALTER TABLE users ADD COLUMN webhook_enabled INTEGER NOT NULL DEFAULT 0`);
    console.log('🛠  Migrasi: kolom users.webhook_enabled ditambahkan');
  }
  if (!kolomUsers.includes('trial_used')) {
    db.exec(`ALTER TABLE users ADD COLUMN trial_used INTEGER NOT NULL DEFAULT 0`);
    console.log('🛠  Migrasi: kolom users.trial_used ditambahkan');
  }
} catch (e) {
  console.error('⚠️  Migrasi kolom users (webhook/trial) gagal:', e.message);
}

// ================== MIGRASI: memberships.plan ==================
// Kolom plan seharusnya sudah ada sejak awal, tapi DB yang lebih tua bisa
// belum memilikinya. Nilai lama 'monthly' tetap valid (di-alias ke 1_month).
try {
  const kolomMemberships = db.prepare(`PRAGMA table_info(memberships)`).all().map(c => c.name);
  if (!kolomMemberships.includes('plan')) {
    db.exec(`ALTER TABLE memberships ADD COLUMN plan TEXT NOT NULL DEFAULT '1_month'`);
    console.log('🛠  Migrasi: kolom memberships.plan ditambahkan');
  }
} catch (e) {
  console.error('⚠️  Migrasi memberships.plan gagal:', e.message);
}

// Isi created_at untuk baris lama dari kolom `time` (format id-ID: D/M/YYYY, HH.mm.ss)
function backfillLogCreatedAt() { /* legacy: dipertahankan agar kompatibel */ }
function normalizeLogCreatedAt() {
  try {
    const rows = db.prepare(
      `SELECT id, time FROM logs WHERE created_at IS NULL OR created_at LIKE '%T%' OR created_at LIKE '%Z'`
    ).all();
    if (!rows.length) return;
    const upd = db.prepare(`UPDATE logs SET created_at = ? WHERE id = ?`);
    db.transaction(() => {
      for (const r of rows) {
        const stamp = parseLocaleTime(r.time);
        if (stamp) upd.run(stamp, r.id);
      }
    })();
    console.log(`🛠  Migrasi: created_at diisi untuk ${rows.length} log lama`);
  } catch (e) {
    console.error('⚠️  Backfill created_at gagal:', e.message);
  }
}

function parseLocaleTime(str) {
  if (!str) return null;
  const m = String(str).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[, ]+(\d{1,2})[.:](\d{2})(?:[.:](\d{2}))?/);
  if (!m) return null;
  const [, d, mo, y, h, mi, s] = m;
  const p = (n) => String(n).padStart(2, '0');
  return `${y}-${p(mo)}-${p(d)} ${p(h)}:${p(mi)}:${p(s || 0)}`;
}

module.exports = db;