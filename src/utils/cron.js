const db = require('../db/database');
const logger = require('./logger');
const { validateToken } = require('../services/discord');

// Expire semua membership yang sudah lewat masa aktifnya
function expireMemberships() {
  try {
    const expired = db.prepare(`
      SELECT discord_id, membership_expires_at FROM users
      WHERE role = 'member' AND membership_expires_at IS NOT NULL
      AND datetime(membership_expires_at) < datetime('now')
    `).all();

    if (expired.length === 0) return 0;

    const tx = db.transaction(() => {
      expired.forEach(u => {
        db.prepare(`UPDATE users SET role = 'viewer' WHERE discord_id = ?`).run(u.discord_id);
        db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                    VALUES ('system', 'membership_expired_cron', 'user', ?, ?)`)
          .run(u.discord_id, JSON.stringify({ expiredAt: u.membership_expires_at }));
      });
    });
    tx();

    logger.info(`⏰ Cron expire: ${expired.length} membership berakhir → viewer`);
    return expired.length;
  } catch (err) {
    logger.error(`Cron expire gagal: ${err.message}`);
    return 0;
  }
}


async function checkTokenValidity() {
  try {
    const accounts = db.prepare(`SELECT id, user_id, token, username FROM accounts`).all();

    let invalidCount = 0;
    for (const acc of accounts) {
      try {
        const check = await validateToken(acc.token);
        const isInvalid = !check.valid ? 1 : 0;
        db.prepare(`UPDATE accounts SET token_invalid = ? WHERE id = ?`).run(isInvalid, acc.id);

        if (isInvalid) {
          // Pause semua task akun ini
          db.prepare(`UPDATE tasks SET running = 0 WHERE account_id = ? AND user_id = ?`)
            .run(acc.id, acc.user_id);
          invalidCount++;
          logger.info(`⚠️ Token expired: @${acc.username}`);
        }
      } catch (e) {
        // Skip error individual, lanjut akun berikutnya
      }
      // Delay kecil biar tidak spam Discord
      await new Promise(r => setTimeout(r, 500));
    }

    if (invalidCount > 0) logger.info(`🔍 Token check: ${invalidCount} akun perlu re-login`);
    return invalidCount;
  } catch (err) {
    logger.error(`Token check gagal: ${err.message}`);
    return 0;
  }
}

// ================= LOG RETENTION =================
// Log pengiriman disimpan maksimal 10 hari, lalu dihapus supaya file DB
// tidak tumbuh terus (1 akun interval 60 detik ≈ 14.400 baris/hari).
const LOG_RETENTION_DAYS = 10;

/**
 * Hapus log yang lebih tua dari LOG_RETENTION_DAYS lalu VACUUM file DB.
 * @returns {number} jumlah baris yang dihapus
 */
function pruneLogs() {
  try {
    // `created_at` disimpan dalam waktu LOKAL (lihat logger.localStamp),
    // jadi pembanding '-10 days' juga harus 'localtime'. Kalau memakai
    // datetime('now') (UTC), batasnya bergeser 7 jam untuk WIB.
    // COALESCE dipakai karena baris sangat lama mungkin hanya punya `time`
    // (format tampilan id-ID yang tidak bisa diparse SQLite → NULL).
    const info = db.prepare(
      `DELETE FROM logs
        WHERE datetime(COALESCE(created_at, time)) < datetime('now', '-${LOG_RETENTION_DAYS} days', 'localtime')`
    ).run();

    const pruned = info.changes || 0;

    // VACUUM mengembalikan ruang ke filesystem. Tidak dijalankan di dalam
    // transaksi (SQLite melarangnya) — prepare().run() di atas sudah selesai.
    if (pruned > 0) {
      try {
        db.exec('VACUUM');
      } catch (e) {
        logger.error(`VACUUM gagal: ${e.message}`);
      }
    }

    console.log(`🧹 Pruned ${pruned} old logs`);
    return pruned;
  } catch (err) {
    logger.error(`Prune logs gagal: ${err.message}`);
    return 0;
  }
}

/** Milidetik menuju jam `hour`:00 berikutnya (waktu lokal server). */
function msUntilHour(hour) {
  const now = new Date();
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

// Jadwalkan pruneLogs setiap hari jam 02:00.
function schedulePruneLogs() {
  const delay = msUntilHour(2);
  console.log(`🧹 Prune logs dijadwalkan tiap 02:00 (pertama ${Math.round(delay / 60000)} menit lagi)`);

  setTimeout(() => {
    pruneLogs();
    setInterval(pruneLogs, 24 * 60 * 60 * 1000);
  }, delay);
}

function startCron() {
  expireMemberships();
  setInterval(expireMemberships, 60 * 60 * 1000);

  // Token check tiap 6 jam saja (tidak perlu tiap jam)
  checkTokenValidity();
  setInterval(checkTokenValidity, 6 * 60 * 60 * 1000);

  // Bersihkan log lama tiap hari jam 02:00
  schedulePruneLogs();

  logger.info('⏰ Cron aktif: expire membership (1j) + token check (6j) + prune logs (02:00)');
}
module.exports = { expireMemberships, checkTokenValidity, pruneLogs, schedulePruneLogs, startCron };