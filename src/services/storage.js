const crypto = require('crypto');
const db = require('../db/database');

// === USERS ===
function ensureUser(discordId, info) {
  const adminIds = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim());
  const role = adminIds.includes(discordId) ? 'admin' : 'viewer';

  const existing = db.prepare(`SELECT role FROM users WHERE discord_id = ?`).get(discordId);
  if (!existing) {
    db.prepare(`INSERT INTO users (discord_id, username, avatar, role) VALUES (?, ?, ?, ?)`)
      .run(discordId, info.username, info.avatar || null, role);
  } else {
    // Update profil, tapi jangan timpa role (admin tetap admin)
    db.prepare(`UPDATE users SET username = ?, avatar = ? WHERE discord_id = ?`)
      .run(info.username, info.avatar || null, discordId);
  }
  return getUser(discordId);
}

function getUser(discordId) {
  return db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(discordId) || null;
}

// === ACCOUNTS ===
function getAccounts(userId) {
  return db.prepare(`SELECT * FROM accounts WHERE user_id = ? ORDER BY added_at`).all(userId);
}

function getAccount(userId, accountId) {
  return db.prepare(`SELECT * FROM accounts WHERE user_id = ? AND id = ?`).get(userId, accountId) || null;
}

function addAccount(userId, acc) {
  const id = crypto.randomUUID();
  // Akun hasil sewa: token tetap disimpan, tapi flag is_rental membuat API
  // menyembunyikan token dari user (lihat routes/accounts.js).
  db.prepare(`INSERT INTO accounts
              (id, user_id, token, username, tag, avatar, discord_user_id, added_at,
               is_rental, rented_until, rental_stock_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, userId, acc.token, acc.username || null, acc.tag || null,
         acc.avatar || null, acc.userIdDiscord || null, new Date().toISOString(),
         acc.isRental ? 1 : 0, acc.rentedUntil || null, acc.rentalStockId || null);
  return db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(id);
}

function removeAccount(userId, accountId) {
  db.prepare(`DELETE FROM tasks WHERE user_id = ? AND account_id = ?`).run(userId, accountId);
  db.prepare(`DELETE FROM accounts WHERE user_id = ? AND id = ?`).run(userId, accountId);
}

// === TASKS ===
function semuaTask() {
  return db.prepare(`SELECT * FROM tasks`).all();
}

function getTask(userId, accountId, channelId) {
  return db.prepare(`SELECT * FROM tasks WHERE user_id = ? AND account_id = ? AND channel_id = ?`)
    .get(userId, accountId, channelId) || null;
}

function upsertTask(userId, task) {
  const existing = getTask(userId, task.accountId, task.channelId);
  if (existing) {
    db.prepare(`UPDATE tasks SET guild_id = ?, guild_name = ?, channel_name = ?, message = ?, interval = ?, random_delay = ?, running = ? WHERE user_id = ? AND account_id = ? AND channel_id = ?`)
      .run(task.guildId ?? existing.guild_id,
           // pakai `||` (bukan `??`): route mengirim `null` saat nama tidak ada
           // → nama lama di DB jangan ikut terhapus.
           task.guildName || existing.guild_name,
           task.channelName || existing.channel_name,
           task.message, task.interval,
           task.randomDelay ?? 0, task.running ? 1 : 0, userId, task.accountId, task.channelId);
  } else {
    db.prepare(`INSERT INTO tasks (account_id, user_id, channel_id, guild_id, guild_name, channel_name, message, interval, random_delay, running)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(task.accountId, userId, task.channelId, task.guildId || null,
           task.guildName || null, task.channelName || null, task.message,
           task.interval, task.randomDelay ?? 0, task.running ? 1 : 0);
  }
}

function setTaskStatus(userId, accountId, channelId, running) {
  db.prepare(`UPDATE tasks SET running = ? WHERE user_id = ? AND account_id = ? AND channel_id = ?`)
    .run(running ? 1 : 0, userId, accountId, channelId);
}

function hapusTask(userId, accountId, channelId) {
  db.prepare(`DELETE FROM tasks WHERE user_id = ? AND account_id = ? AND channel_id = ?`)
    .run(userId, accountId, channelId);
}

/**
 * Naikkan counter `jumlah_terkirim` sebesar 1.
 * @returns {number} jumlah baris yang berubah (0 = task tidak ada di DB / key tidak cocok)
 */
function incrementTerkirim(accountId, channelId) {
  try {
    const info = db.prepare(`UPDATE tasks SET jumlah_terkirim = jumlah_terkirim + 1 WHERE account_id = ? AND channel_id = ?`)
      .run(accountId, channelId);
    if (info.changes === 0) {
      console.error(`⚠️  incrementTerkirim: tidak ada baris task untuk ${accountId}:${channelId}`);
    }
    return info.changes;
  } catch (e) {
    console.error('❌ incrementTerkirim gagal:', e.message);
    return 0;
  }
}

/**
 * Simpan waktu pesan terakhir terkirim (ISO string, sinkron dengan SQLite).
 * @returns {number} jumlah baris yang berubah
 */
function updateLastSent(accountId, channelId) {
  try {
    const now = new Date().toISOString();
    const info = db.prepare(`UPDATE tasks SET last_sent_at = ? WHERE account_id = ? AND channel_id = ?`)
      .run(now, accountId, channelId);
    if (info.changes === 0) {
      console.error(`⚠️  updateLastSent: tidak ada baris task untuk ${accountId}:${channelId}`);
    }
    return info.changes;
  } catch (e) {
    console.error('❌ updateLastSent gagal:', e.message);
    return 0;
  }
}

module.exports = {
  ensureUser, getUser,
  getAccounts, getAccount, addAccount, removeAccount,
  semuaTask, getTask, upsertTask, setTaskStatus, hapusTask, incrementTerkirim, updateLastSent,
};