const fs = require('fs');
const db = require('./database');
const config = require('../config/config');

// === Migrasi config.json (users, accounts, tasks) ===
if (fs.existsSync(config.configPath)) {
  try {
    const isi = fs.readFileSync(config.configPath, 'utf8').trim();
    if (isi) {
      const data = JSON.parse(isi);
      const insertUser = db.prepare(`INSERT OR IGNORE INTO users (discord_id, username, avatar) VALUES (?, ?, ?)`);
      const insertAcc = db.prepare(`INSERT OR IGNORE INTO accounts (id, user_id, token, username, tag, avatar, discord_user_id, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertTask = db.prepare(`INSERT OR IGNORE INTO tasks (account_id, user_id, channel_id, guild_id, message, interval, random_delay, running) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

      const tx = db.transaction(() => {
        for (const [userId, u] of Object.entries(data.users || {})) {
          insertUser.run(userId, u.username || 'unknown', u.avatar || null);

          for (const acc of u.accounts || []) {
            insertAcc.run(acc.id, userId, acc.token, acc.username || null,
              acc.tag || null, acc.avatar || null, acc.userIdDiscord || null, acc.addedAt || null);
          }
          for (const t of u.tasks || []) {
            insertTask.run(t.accountId, userId, t.channelId, t.guildId || null,
              t.message, t.interval, t.randomDelay || 0, t.running ? 1 : 0);
          }
        }
      });
      tx();
      console.log('✅ Migrasi config.json selesai');
    }
  } catch (e) {
    console.error('❌ Migrasi config.json gagal:', e.message);
  }
}

// === Migrasi logs.json → tabel logs ===
const logsPath = config.logsPath;
if (fs.existsSync(logsPath)) {
  try {
    const isi = fs.readFileSync(logsPath, 'utf8').trim();
    if (isi) {
      const logs = JSON.parse(isi);
      const insertLog = db.prepare(`INSERT INTO logs (time, channel_id, account_id, user_id, status, detail, message) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      const tx = db.transaction(() => {
        logs.forEach(l => insertLog.run(l.time, l.channelId, l.accountId || null, l.userId || null, l.status, l.detail || null, l.message || null));
      });
      tx();
      console.log(`✅ Migrasi ${logs.length} log selesai`);
    }
  } catch (e) {
    console.error('❌ Migrasi logs.json gagal:', e.message);
  }
}

// === Set admin dari ADMIN_IDS ===
require('dotenv').config();
const adminIds = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
if (adminIds.length) {
  const setAdmin = db.prepare(`UPDATE users SET role = 'admin' WHERE discord_id = ?`);
  adminIds.forEach(id => {
    // Buat user jika belum ada, lalu jadikan admin
    db.prepare(`INSERT OR IGNORE INTO users (discord_id, username) VALUES (?, 'Admin')`).run(id);
    setAdmin.run(id);
    console.log(`👑 Admin di-set: ${id}`);
  });
}

console.log('🎉 Migrasi selesai! Database siap digunakan.');