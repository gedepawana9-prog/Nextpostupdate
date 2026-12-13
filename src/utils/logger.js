const db = require('../db/database');

function timestamp() {
  return new Date().toLocaleString('id-ID');
}

// Waktu lokal "YYYY-MM-DD HH:mm:ss" — dipakai untuk filter tanggal di GET /api/logs.
// Sengaja TIDAK memakai toISOString() (UTC) supaya tanggalnya sama dengan yang tampil di UI.
function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function info(message)    { console.log(`ℹ️  [${timestamp()}] ${message}`); }
function error(message)   { console.error(`❌ [${timestamp()}] ${message}`); }
function success(message) { console.log(`✅ [${timestamp()}] ${message}`); }

/**
 * Simpan 1 baris log pengiriman.
 * @param {string} guildName   nama server (opsional, dari channel.guild.name)
 * @param {string} channelName nama channel (opsional, dari channel.name)
 * @returns {boolean} true kalau INSERT berhasil (dipakai ChannelTask untuk verifikasi).
 */
function logSend(channelId, status, detail = '', accountId = null, userId = null, message = '', guildName = null, channelName = null) {
  try {
    if (!channelId) {
      console.error('❌ logSend: channelId kosong, log tidak disimpan');
      return false;
    }
    if (!userId) {
      // Tanpa user_id, log tidak akan muncul di GET /api/logs (difilter per user).
      console.error(`⚠️  logSend: userId kosong untuk channel ${channelId} — log tidak akan terlihat di UI`);
    }

    const info = db.prepare(`INSERT INTO logs (time, created_at, channel_id, guild_name, channel_name, account_id, user_id, status, detail, message)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(timestamp(), localStamp(), channelId, guildName || null, channelName || null,
           accountId, userId, status, detail, message);

    if (!info || info.changes !== 1) {
      console.error(`❌ logSend: INSERT tidak mengubah baris (channel ${channelId})`);
      return false;
    }
    return true;
  } catch (e) {
    console.error('❌ Gagal simpan log:', e.message);
    return false;
  }
}

module.exports = { info, error, success, logSend };