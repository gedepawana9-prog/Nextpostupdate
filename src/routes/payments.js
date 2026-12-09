const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const db = require('../db/database');

const router = express.Router();

// Setup upload bukti transfer
const uploadDir = path.join(__dirname, '..', '..', 'data', 'proofs');
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const unique = crypto.randomUUID();
      cb(null, `${unique}${path.extname(file.originalname)}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024 }, // maks 5MB
  fileFilter: (req, file, cb) => {
    const ok = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Hanya gambar yang diizinkan'), ok);
  }
});

// Pastikan folder upload ada
const fs = require('fs');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const MEMBERSHIP_PRICE = parseFloat(process.env.MEMBERSHIP_PRICE || '25000');

// ===== USER ENDPOINTS =====

// Info paket + QRIS statis (untuk halaman upgrade)
router.get('/info', (req, res) => {
  res.json({
    success: true,
    price: MEMBERSHIP_PRICE,
    duration: '1 Bulan',
    qrisText: process.env.QRIS_STATIC_TEXT || 'Hubungi admin',
  });
});

// Buat order baru — HANYA dipanggil saat user klik tombol "Buat Pesanan" (Fitur A).
// Idempotent: kalau masih ada order pending, order itu yang dipakai lagi
// (mencegah duplikat saat tombol diklik 2x atau halaman dibuka ulang).
router.post('/order', (req, res) => {
  const userId = req.session.user.id;
  const amount = MEMBERSHIP_PRICE;

  const pending = db.prepare(
    `SELECT order_id, amount FROM memberships
     WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`
  ).get(userId);

  if (pending) {
    return res.json({ success: true, orderId: pending.order_id, amount: pending.amount, reused: true });
  }

  const orderId = `MEM-${userId}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

  try {
    db.transaction(() => {
      const result = db.prepare(
        `INSERT INTO memberships (user_id, order_id, plan, amount, status, payment_method)
         VALUES (?, ?, 'monthly', ?, 'pending', 'qris_manual')`
      ).run(userId, orderId, amount);

      db.prepare(
        `INSERT INTO payments (membership_id, order_id, gross_amount, status)
         VALUES (?, ?, ?, 'pending')`
      ).run(result.lastInsertRowid, orderId, amount);
    })();

    console.log(`[PAYMENT] order baru dibuat: ${orderId} (user ${userId})`);
    res.json({ success: true, orderId, amount, reused: false });
  } catch (err) {
    console.error('[PAYMENT] gagal buat order:', err.message);
    res.status(500).json({ error: 'Gagal membuat pesanan: ' + err.message });
  }
});

// Upload bukti transfer untuk order tertentu
router.post('/upload/:orderId', upload.single('proof'), (req, res) => {
  const userId = req.session.user.id;
  const { orderId } = req.params;

  if (!req.file) return res.status(400).json({ error: 'Bukti transfer wajib diupload' });

  const membership = db.prepare(
    `SELECT m.* FROM memberships m WHERE m.order_id = ? AND m.user_id = ?`
  ).get(orderId, userId);

  if (!membership) return res.status(404).json({ error: 'Order tidak ditemukan' });
  if (membership.status !== 'pending') return res.status(400).json({ error: 'Order sudah diproses' });

  db.prepare(`UPDATE payments SET proof_path = ? WHERE order_id = ?`)
    .run(req.file.filename, orderId);

  res.json({ success: true, message: 'Bukti terkirim, menunggu approve admin' });
});

// Riwayat order user ini
router.get('/my', (req, res) => {
  const orders = db.prepare(
    `SELECT m.order_id, m.amount, m.status, m.created_at, p.proof_path
     FROM memberships m LEFT JOIN payments p ON p.order_id = m.order_id
     WHERE m.user_id = ? ORDER BY m.created_at DESC`
  ).all(req.session.user.id);
  res.json({ success: true, orders });
});

// ===== ADMIN ENDPOINTS =====

// List semua pending payment (untuk panel admin)
router.get('/admin/pending', (req, res) => {
  const rows = db.prepare(
    `SELECT p.id, p.order_id, p.proof_path, p.gross_amount, p.status, p.created_at,
            u.username, u.discord_id
     FROM payments p
     JOIN memberships m ON m.order_id = p.order_id
     JOIN users u ON u.discord_id = m.user_id
     WHERE p.status = 'pending'
     ORDER BY p.created_at ASC`
  ).all();
  res.json({ success: true, payments: rows });
});

// Approve payment → aktivasi membership (dengan EXTEND logic)
router.post('/admin/approve/:orderId', (req, res) => {
  const adminId = req.session.user.id;
  const { orderId } = req.params;

  const membership = db.prepare(`SELECT * FROM memberships WHERE order_id = ?`).get(orderId);
  if (!membership) return res.status(404).json({ error: 'Order tidak ditemukan' });
  if (membership.status === 'paid') return res.json({ success: true, message: 'Sudah diproses (idempotent)' });

  const user = db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(membership.user_id);
  const now = new Date();
  const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

  // ⭐ EXTEND: kalau masih member aktif, lanjutkan dari expires_at lama
  let baseDate = now;
  if (user.role === 'member' && user.membership_expires_at &&
      new Date(user.membership_expires_at) > now) {
    baseDate = new Date(user.membership_expires_at);
  }
  const newExpires = new Date(baseDate.getTime() + MONTH_MS);

  db.transaction(() => {
    db.prepare(`UPDATE memberships SET status = 'paid', started_at = ?, expires_at = ? WHERE order_id = ?`)
      .run(now.toISOString(), newExpires.toISOString(), orderId);
    db.prepare(`UPDATE payments SET status = 'paid', paid_at = ? WHERE order_id = ?`)
      .run(now.toISOString(), orderId);
    db.prepare(`UPDATE users SET role = 'member', membership_started_at = ?, membership_expires_at = ? WHERE discord_id = ?`)
      .run(now.toISOString(), newExpires.toISOString(), membership.user_id);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(adminId, 'membership_approve', 'user', membership.user_id,
           JSON.stringify({ orderId, expiresAt: newExpires.toISOString() }));
  })();

  res.json({ success: true, message: `Membership aktif sampai ${newExpires.toLocaleDateString('id-ID')}` });
});

// Reject payment
router.post('/admin/reject/:orderId', (req, res) => {
  const adminId = req.session.user.id;
  const { orderId } = req.params;

  const membership = db.prepare(`SELECT * FROM memberships WHERE order_id = ?`).get(orderId);
  if (!membership) return res.status(404).json({ error: 'Order tidak ditemukan' });

  db.transaction(() => {
    db.prepare(`UPDATE memberships SET status = 'rejected' WHERE order_id = ?`).run(orderId);
    db.prepare(`UPDATE payments SET status = 'rejected' WHERE order_id = ?`).run(orderId);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(adminId, 'membership_reject', 'user', membership.user_id, JSON.stringify({ orderId }));
  })();

  res.json({ success: true, message: 'Order ditolak' });
});

module.exports = router;