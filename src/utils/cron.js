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

function startCron() {
  expireMemberships();
  setInterval(expireMemberships, 60 * 60 * 1000);

  // Token check tiap 6 jam saja (tidak perlu tiap jam)
  checkTokenValidity();
  setInterval(checkTokenValidity, 6 * 60 * 60 * 1000);

  logger.info('⏰ Cron aktif: expire membership (1j) + token check (6j)');
}
module.exports = { expireMemberships, checkTokenValidity, startCron };