const express = require('express');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const fs = require('fs');
const path = require('path');
const db = require('./db/database');
const config = require('./config/config');
const scheduler = require('./scheduler/Scheduler');
const storage = require('./services/storage');
const { attachUser, checkMembershipExpired } = require('./middleware/role');
const accountsRoute = require('./routes/accounts');
const tasksRoute = require('./routes/tasks');
const paymentsRoute = require('./routes/payments');
const authRoute = require('./routes/auth');
const adminRoute = require('./routes/admin');
const chatRoute = require('./routes/chat');
const cron = require('./utils/cron');

// ===== Jaring aman proses =====
// Dulu 1 promise rejection yang tidak tertangkap bisa mematikan Node.js.
// Kalau proses mati, session di MemoryStore hilang → user harus login ulang
// dan dashboard tampak "kosong". Sekarang error hanya dicatat, proses tetap hidup.
process.on('unhandledRejection', (reason) => {
  const msg = reason && reason.message ? reason.message : reason;
  console.error('⚠️  Unhandled rejection (proses tetap hidup):', msg);
});

process.on('uncaughtException', (err) => {
  console.error('⚠️  Uncaught exception (proses tetap hidup):', err && err.stack ? err.stack : err);
});


// ⭐ Pastikan folder data & sessions ada SEBELUM FileStore dipakai
const sessionDir = path.join(__dirname, '..', 'data', 'sessions');
if (!fs.existsSync(sessionDir)) {
  fs.mkdirSync(sessionDir, { recursive: true });
  console.log('📁 Folder sessions dibuat');
}

const app = express();
app.use(express.json());
app.use(express.static('public'));

// ===== Session store PERSISTEN (file) =====
// Sebelumnya MemoryStore: setiap server restart/crash SEMUA session hilang,
// sehingga user ter-logout dan data tampak "menghilang". Sekarang session
// disimpan di data/sessions/*.json sehingga login bertahan walau server restart.
const SESSION_TTL_SEC = 60 * 60 * 24; // 1 hari (sama dengan cookie maxAge)

const sessionStore = new FileStore({
  path: sessionDir,
  ttl: SESSION_TTL_SEC,   // detik
  retries: 0,             // jangan retry lama kalau disk bermasalah
  reapInterval: 60 * 60,  // bersihkan file session kadaluarsa tiap 1 jam
  logFn: () => {},        // senyap, tidak spam console
});

app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET || 'rahasia',
  resave: false,
  saveUninitialized: false,
  rolling: true,          // perpanjang masa berlaku selama user aktif
  cookie: { secure: false, httpOnly: true, sameSite: 'lax', maxAge: SESSION_TTL_SEC * 1000 }
}));

// Rute Auth (tidak butuh login)
app.use('/api/auth', authRoute);

// ===== Middleware: didefinisikan DULU, baru dipakai =====
const requireAuth = (req, res, next) => {
  if (!req.session.user) return res.status(401).json({ error: 'Unauthorized' });

  checkMembershipExpired(req.session.user.id); // lazy expired check
  storage.ensureUser(req.session.user.id, {
    username: req.session.user.username,
    avatar: req.session.user.avatar
  });
  next();
};

// ===== Baru pasang routes yang memakai middleware =====
app.use('/api/accounts', requireAuth, attachUser, accountsRoute);
app.use('/api/tasks', requireAuth, attachUser, tasksRoute);
app.use('/api/payments', requireAuth, attachUser, paymentsRoute);
app.use('/api/admin', requireAuth, attachUser, adminRoute);
app.use('/api/chat', requireAuth, attachUser, chatRoute);

// Info user lengkap untuk UI (badge role, banner membership)
app.get('/api/me', requireAuth, (req, res) => {
  const user = db.prepare(`SELECT discord_id, username, avatar, role, membership_expires_at FROM users WHERE discord_id = ?`)
    .get(req.session.user.id);

  let sisaHari = null;
  if (user && user.role === 'member' && user.membership_expires_at) {
    sisaHari = Math.max(0, Math.ceil((new Date(user.membership_expires_at) - new Date()) / (1000 * 60 * 60 * 24)));
  }
  res.json({ success: true, user: { ...user, sisaHari } });
});

// Logs dari database (dukung filter ?date=YYYY-MM-DD)
app.get('/api/logs', requireAuth, attachUser, (req, res) => {
  try {
    const userId = req.session.user.id;
    const { date } = req.query;

    let sql = `SELECT * FROM logs WHERE user_id = ?`;
    const params = [userId];

    // ⭐ FIX FITUR B: filter 1 tanggal. `created_at` disimpan ISO oleh logger,
    // jadi date() bekerja normal (kolom `time` format id-ID tidak bisa dipakai).
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      sql += ` AND date(created_at) = ?`;
      params.push(date);
    }

    sql += ` ORDER BY id DESC LIMIT 500`;
    const logs = db.prepare(sql).all(...params);
    res.json({ success: true, logs, date: date || null });
  } catch (err) {
    console.error('GET /api/logs gagal:', err.message);
    res.status(500).json({ success: false, error: err.message, logs: [] });
  }
});

// Cron endpoint (dilindungi secret header) — untuk trigger manual/eksternal
app.post('/api/cron/expire-membership', (req, res) => {
  const secret = req.headers['x-cron-secret'];
  if (secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Secret tidak valid' });
  }
  const count = cron.expireMemberships();
  res.json({ success: true, expired: count });
});

// ===== PUBLIC STATS (untuk landing page, tanpa login) =====
app.get('/api/public/stats', (req, res) => {
  try {
    const totalAccounts = db.prepare(`SELECT COUNT(*) as n FROM accounts`).get().n;
    const totalSuccess = db.prepare(`SELECT COUNT(*) as n FROM logs WHERE status = 'success'`).get().n;
    const totalLogs = db.prepare(`SELECT COUNT(*) as n FROM logs`).get().n;
    const activeThreads = db.prepare(`SELECT COUNT(*) as n FROM tasks WHERE running = 1`).get().n;

    const successRate = totalLogs > 0 ? (totalSuccess / totalLogs) * 100 : 0;

    res.json({
      success: true,
      stats: {
        totalAccounts,
        messagesSent: totalSuccess,
        successRate: Math.round(successRate * 10) / 10, // 1 desimal
        activeThreads
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(config.port, () => {
  console.log(`🌐 Server berjalan di http://localhost:${config.port}`);
  scheduler.resumeAll();
  cron.startCron(); // ⭐ BARU — jalankan cron expire
});

