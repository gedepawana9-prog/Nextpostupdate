const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const db = require('../db/database');
const { RENTAL_PLAN } = require('../config/plans');
const { generateDynamicQRIS } = require('../utils/qris');

const router = express.Router();

/** Render QRIS dinamis jadi data URL PNG (fallback null kalau payload kosong). */
async function buildQris(amount) {
  try {
    const staticPayload = process.env.QRIS_STATIC_PAYLOAD;
    if (!staticPayload) return { qrDataUrl: null };
    const payload = generateDynamicQRIS(staticPayload, amount);
    const qrDataUrl = await QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 1, width: 420 });
    return { qrDataUrl };
  } catch (err) {
    console.error('[QRIS] gagal membuat QR rental:', err.message);
    return { qrDataUrl: null };
  }
}

// Token bot rental TIDAK boleh keluar utuh ke user — cukup preview pendek.
function maskToken(token) {
  const clean = String(token || '');
  if (!clean) return '••••••';
  if (clean.length <= 10) return clean.slice(0, 3) + '...';
  return clean.slice(0, 6) + '...';
}

// ===================== LIST STOK TERSEDIA =====================
// Token hanya dikirim dalam bentuk preview; user tidak tahu token aslinya.
router.get('/', (req, res) => {
  const rows = db.prepare(
    `SELECT id, token, username, avatar FROM rental_stocks
     WHERE status = 'available' ORDER BY created_at ASC`
  ).all();

  res.json({
    success: true,
    price: RENTAL_PLAN.price,
    days: RENTAL_PLAN.days,
    stocks: rows.map(r => ({
      id: r.id,
      username: r.username,
      avatar: r.avatar,
      tokenPreview: maskToken(r.token),
    })),
  });
});

// ===================== BUAT ORDER RENTAL =====================
// Nominal = harga dasar + 3 digit unik (supaya transfer antar user mudah
// dibedakan admin). Stok langsung ditandai 'reserved' agar dua user yang
// checkout bersamaan tidak bisa mendapat bot yang sama.
router.post('/order', async (req, res) => {
  const userId = req.session.user.id;
  const stockId = req.body && req.body.stockId;
  if (!stockId) return res.status(400).json({ error: 'stockId wajib diisi' });

  try {
    const result = db.transaction(() => {
      const pending = db.prepare(
        `SELECT m.order_id, m.amount, p.rental_stock_id
         FROM memberships m JOIN payments p ON p.order_id = m.order_id
         WHERE m.user_id = ? AND m.plan = 'rental' AND m.status = 'pending'
         ORDER BY m.id DESC LIMIT 1`
      ).get(userId);

      const stock = db.prepare(`SELECT * FROM rental_stocks WHERE id = ?`).get(stockId);
      if (!stock) {
        const err = new Error('Stok rental tidak ditemukan');
        err.status = 404;
        throw err;
      }

      // Order rental yang masih pending dipakai ulang (idempotent) — kalau
      // user memilih bot lain, reservasi stok lama dilepas lalu diganti.
      if (pending) {
        if (pending.rental_stock_id === stockId) {
          return { orderId: pending.order_id, amount: pending.amount, reused: true, stockId };
        }

        db.prepare(
          `UPDATE rental_stocks SET status = 'available', rented_until = NULL
           WHERE id = ? AND status = 'reserved'`
        ).run(pending.rental_stock_id);

        const lockExist = db.prepare(
          `UPDATE rental_stocks SET status = 'reserved' WHERE id = ? AND status = 'available'`
        ).run(stockId);
        if (lockExist.changes === 0) {
          const err = new Error('Stok sudah diambil user lain, pilih bot lain');
          err.status = 409;
          throw err;
        }

        db.prepare(`UPDATE payments SET rental_stock_id = ? WHERE order_id = ?`)
          .run(stockId, pending.order_id);

        return { orderId: pending.order_id, amount: pending.amount, reused: true, stockChanged: true, stockId };
      }

      // Kunci stok secara atomik: hanya berhasil kalau masih available.
      const lock = db.prepare(
        `UPDATE rental_stocks SET status = 'reserved' WHERE id = ? AND status = 'available'`
      ).run(stockId);
      if (lock.changes === 0) {
        const err = new Error('Stok sudah diambil user lain, pilih bot lain');
        err.status = 409;
        throw err;
      }

      const amount = RENTAL_PLAN.price + crypto.randomInt(100, 1000); // Rp 10.000 + 3 digit
      const orderId = `RNT-${userId}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

      const membership = db.prepare(
        `INSERT INTO memberships (user_id, order_id, plan, amount, status, payment_method)
         VALUES (?, ?, 'rental', ?, 'pending', 'qris_manual')`
      ).run(userId, orderId, amount);

      db.prepare(
        `INSERT INTO payments (membership_id, order_id, gross_amount, nominal_unik, status, rental_stock_id)
         VALUES (?, ?, ?, ?, 'pending', ?)`
      ).run(membership.lastInsertRowid, orderId, amount, amount, stockId);

      return { orderId, amount, reused: false, stockId };
    })();

    const qr = await buildQris(result.amount);

    console.log(`[RENTAL] order ${result.orderId} untuk user ${userId} (stok ${stockId}, Rp ${result.amount})`);
    res.json({
      success: true,
      orderId: result.orderId,
      amount: result.amount,
      nominalUnik: result.amount,
      qrDataUrl: qr.qrDataUrl,
      stockId: result.stockId,
      days: RENTAL_PLAN.days,
      reused: !!result.reused,
      stockChanged: !!result.stockChanged,
    });
  } catch (err) {
    console.error('[RENTAL] gagal buat order:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

module.exports = router;
