const crypto = require('crypto');
const db = require('../db/database');
const storage = require('./storage');
const { planDays, planLabel } = require('../config/plans');

const DAY_MS = 24 * 60 * 60 * 1000;

// =========================================================================
// Rental: provisi stok saat order disetujui admin.
// Dipanggil dari dalam activateMembership (satu pintu), jadi approve lewat
// panel Transaksi maupun endpoint lama sama-sama membuat akun rental.
// =========================================================================
function activateRentalMembership({ membership, user, now, days, label, actorId, action }) {
  const payment = db.prepare(`SELECT rental_stock_id FROM payments WHERE order_id = ?`).get(membership.order_id);
  const stockId = payment ? payment.rental_stock_id : null;
  if (!stockId) return { success: false, status: 400, error: 'Order rental tidak memiliki stok' };

  const stock = db.prepare(`SELECT * FROM rental_stocks WHERE id = ?`).get(stockId);
  if (!stock) return { success: false, status: 404, error: 'Stok rental tidak ditemukan' };
  if (stock.status === 'rented') {
    return { success: false, status: 409, error: 'Stok rental ini sudah dipakai order lain' };
  }

  const newExpires = new Date(now.getTime() + days * DAY_MS);
  let accountId = null;

  try {
    db.transaction(() => {
      // Conditional UPDATE = kunci stok. Kalau ada order lain yang lebih dulu
      // menandai 'rented', changes = 0 → transaksi dibatalkan.
      const lock = db.prepare(
        `UPDATE rental_stocks SET status = 'rented', rented_until = ? WHERE id = ? AND status != 'rented'`
      ).run(newExpires.toISOString(), stockId);
      if (lock.changes === 0) throw new Error('Stok rental ini sudah dipakai order lain');

      db.prepare(`UPDATE memberships SET status = 'paid', started_at = ?, expires_at = ? WHERE order_id = ?`)
        .run(now.toISOString(), newExpires.toISOString(), membership.order_id);
      db.prepare(`UPDATE payments SET status = 'paid', paid_at = ? WHERE order_id = ?`)
        .run(now.toISOString(), membership.order_id);
      db.prepare(`UPDATE users SET role = 'member', membership_started_at = ?, membership_expires_at = ? WHERE discord_id = ?`)
        .run(now.toISOString(), newExpires.toISOString(), membership.user_id);

      // Token bot dipindahkan ke daftar akun user, tapi ditandai rental
      // supaya API menyembunyikan token aslinya.
      const account = storage.addAccount(user.discord_id, {
        token: stock.token,
        username: stock.username,
        tag: stock.username ? `@${stock.username}` : null,
        avatar: stock.avatar,
        isRental: true,
        rentedUntil: newExpires.toISOString(),
        rentalStockId: stock.id,
      });
      accountId = account.id;

      db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                  VALUES (?, ?, ?, ?, ?)`)
        .run(actorId, action, 'user', membership.user_id,
             JSON.stringify({ orderId: membership.order_id, plan: membership.plan, days,
                              stockId, accountId, expiresAt: newExpires.toISOString() }));
    })();
  } catch (err) {
    return { success: false, status: 409, error: err.message };
  }

  return {
    success: true,
    days,
    expiresAt: newExpires.toISOString(),
    accountId,
    message: `${label} aktif ${days} hari sampai ${newExpires.toLocaleDateString('id-ID')}`,
  };
}

/**
 * Kembalikan stok rental ke 'available' ketika order pending ditolak admin.
 * Tidak melakukan apa-apa kalau order bukan rental atau stok sudah terlanjur
 * dipakai (paid).
 * @returns {boolean} true kalau ada stok yang dilepas
 */
function releaseRentalOrder(orderId) {
  const payment = db.prepare(`SELECT rental_stock_id FROM payments WHERE order_id = ?`).get(orderId);
  const stockId = payment ? payment.rental_stock_id : null;
  if (!stockId) return false;

  const info = db.prepare(
    `UPDATE rental_stocks SET status = 'available', rented_until = NULL
     WHERE id = ? AND status = 'reserved'`
  ).run(stockId);
  return info.changes > 0;
}

// =========================================================================
// Aktivasi membership — SATU pintu untuk admin approve, OCR auto-approve,
// dan pemberian trial. Durasi diambil dari kolom memberships.plan
// (1_month = 30 hari, 2_months = 60, 3_months = 90, trial = 1).
// =========================================================================

/**
 * Aktifkan order membership.
 * @param {string} orderId
 * @param {string} actorId  admin/system yang men-trigger (masuk audit_logs)
 * @param {string} action   nama aksi audit ('payment_approve' | 'ocr_auto_approve' | ...)
 * @returns {{success:boolean, idempotent?:boolean, message?:string, error?:string, status?:number, days?:number, expiresAt?:string}}
 */
function activateMembership(orderId, actorId = 'system', action = 'payment_approve') {
  const membership = db.prepare(`SELECT * FROM memberships WHERE order_id = ?`).get(orderId);
  if (!membership) return { success: false, status: 404, error: 'Order tidak ditemukan' };
  if (membership.status === 'paid') {
    return { success: true, idempotent: true, message: 'Sudah diproses (idempotent)' };
  }

  const user = db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(membership.user_id);
  if (!user) return { success: false, status: 404, error: 'User tidak ditemukan' };

  const now = new Date();
  const days = planDays(membership.plan);

  // ⭐ EXTEND: kalau user masih member aktif, tambahkan dari expires_at lama.
  let base = now;
  if (user.role === 'member' && user.membership_expires_at &&
      new Date(user.membership_expires_at) > now) {
    base = new Date(user.membership_expires_at);
  }
  const newExpires = new Date(base.getTime() + days * DAY_MS);
  const label = planLabel(membership.plan);

  // Order rental punya alur sendiri: stok dikunci + akun bot dibuat.
  if (membership.plan === 'rental') {
    return activateRentalMembership({ membership, user, now, days, label, actorId, action });
  }

  db.transaction(() => {
    db.prepare(`UPDATE memberships SET status = 'paid', started_at = ?, expires_at = ? WHERE order_id = ?`)
      .run(now.toISOString(), newExpires.toISOString(), orderId);
    db.prepare(`UPDATE payments SET status = 'paid', paid_at = ? WHERE order_id = ?`)
      .run(now.toISOString(), orderId);
    db.prepare(`UPDATE users SET role = 'member', membership_started_at = ?, membership_expires_at = ? WHERE discord_id = ?`)
      .run(now.toISOString(), newExpires.toISOString(), membership.user_id);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(actorId, action, 'user', membership.user_id,
           JSON.stringify({ orderId, plan: membership.plan, days, expiresAt: newExpires.toISOString() }));
  })();

  return {
    success: true,
    days,
    expiresAt: newExpires.toISOString(),
    message: `Membership ${label} aktif ${days} hari sampai ${newExpires.toLocaleDateString('id-ID')}`,
  };
}

/**
 * Beri paket trial 1 hari (hanya sekali per akun Discord).
 * @returns {{success:boolean, message:string, error?:string, status?:number}}
 */
function grantTrial(userId, actorId = 'system') {
  const user = db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(userId);
  if (!user) return { success: false, status: 404, error: 'User tidak ditemukan' };

  if (user.trial_used) {
    return {
      success: false,
      status: 400,
      error: 'Akun ini sudah pernah memakai trial 1 hari. Silakan upgrade paket berbayar.',
    };
  }

  const now = new Date();
  const days = planDays('trial');
  let base = now;
  if (user.role === 'member' && user.membership_expires_at &&
      new Date(user.membership_expires_at) > now) {
    base = new Date(user.membership_expires_at);
  }
  const newExpires = new Date(base.getTime() + days * DAY_MS);
  const orderId = `TRIAL-${userId}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

  db.transaction(() => {
    const result = db.prepare(
      `INSERT INTO memberships (user_id, order_id, plan, amount, status, started_at, expires_at, payment_method)
       VALUES (?, ?, 'trial', 0, 'paid', ?, ?, 'trial')`
    ).run(userId, orderId, now.toISOString(), newExpires.toISOString());

    db.prepare(`INSERT INTO payments (membership_id, order_id, gross_amount, status, paid_at)
                VALUES (?, ?, 0, 'paid', ?)`)
      .run(result.lastInsertRowid, orderId, now.toISOString());

    db.prepare(`UPDATE users
                SET role = 'member', trial_used = 1,
                    membership_started_at = ?, membership_expires_at = ?
                WHERE discord_id = ?`)
      .run(now.toISOString(), newExpires.toISOString(), userId);

    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(actorId, 'grant_trial', 'user', userId,
           JSON.stringify({ orderId, days, expiresAt: newExpires.toISOString() }));
  })();

  return {
    success: true,
    message: `Trial 1 hari aktif sampai ${newExpires.toLocaleDateString('id-ID')}`,
  };
}

module.exports = { activateMembership, grantTrial, releaseRentalOrder };
