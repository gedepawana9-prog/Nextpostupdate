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
  FOREIGN KEY (user_id) REFERENCES users(discord_id)
);
CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);

CREATE TABLE IF NOT EXISTS tasks (
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  guild_id TEXT,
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
  channel_id TEXT NOT NULL,
  account_id TEXT,
  user_id TEXT,
  status TEXT NOT NULL,
  detail TEXT,
  message TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_user ON logs(user_id);

CREATE TABLE IF NOT EXISTS memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  order_id TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'monthly',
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
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | paid | rejected
  raw_payload TEXT,
  paid_at TEXT,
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