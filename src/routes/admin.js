const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { requireRole } = require('../middleware/role');

// Semua endpoint admin butuh role admin
router.use(requireRole('admin'));

// ===== DASHBOARD ADMIN =====
router.get('/stats', (req, res) => {
  const totalUsers = db.prepare(`SELECT COUNT(*) as n FROM users`).get().n;
  const roleCount = db.prepare(`SELECT role, COUNT(*) as n FROM users GROUP BY role`).all();
  const pendingPayments = db.prepare(`SELECT COUNT(*) as n FROM payments WHERE status = 'pending'`).get().n;
  const activeMembers = db.prepare(`SELECT COUNT(*) as n FROM users WHERE role = 'member' AND membership_expires_at > datetime('now')`).get().n;
  
  // Revenue = total amount dari membership yang paid
  const revenue = db.prepare(`SELECT COALESCE(SUM(amount), 0) as total FROM memberships WHERE status = 'paid'`).get().total;

  // Member yang akan expired dalam 7 hari
  const soonExpire = db.prepare(`
    SELECT username, membership_expires_at FROM users 
    WHERE role = 'member' AND membership_expires_at IS NOT NULL
    AND datetime(membership_expires_at) <= datetime('now', '+7 days')
    ORDER BY membership_expires_at ASC
  `).all();

  res.json({
    success: true,
    stats: {
      totalUsers,
      roleCount,
      pendingPayments,
      activeMembers,
      revenue,
      soonExpire
    }
  });
});

// ===== MANAJEMEN USER =====
router.get('/users', (req, res) => {
  const search = req.query.search || '';
  const role = req.query.role || '';
  
  let query = `SELECT discord_id, username, avatar, role, blocked, membership_started_at, membership_expires_at, created_at FROM users WHERE 1=1`;
  const params = [];
  
  if (search) {
    query += ` AND username LIKE ?`;
    params.push(`%${search}%`);
  }
  if (role) {
    query += ` AND role = ?`;
    params.push(role);
  }
  query += ` ORDER BY created_at DESC`;

  const users = db.prepare(query).all(...params);
  res.json({ success: true, users });
});

// Ubah role user
router.post('/users/:id/role', (req, res) => {
  const { id } = req.params;
  const { role } = req.body;
  if (!['admin', 'member', 'viewer'].includes(role)) {
    return res.status(400).json({ error: 'Role tidak valid' });
  }

  db.prepare(`UPDATE users SET role = ? WHERE discord_id = ?`).run(role, id);
  db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
              VALUES (?, ?, ?, ?, ?)`)
    .run(req.session.user.id, 'change_role', 'user', id, JSON.stringify({ newRole: role }));

  res.json({ success: true, message: `Role diubah menjadi ${role}` });
});

// Extend membership (+X hari)
router.post('/users/:id/extend', (req, res) => {
  const { id } = req.params;
  const { days } = req.body; // 7 atau 30
  
  if (![7, 30].includes(days)) return res.status(400).json({ error: 'Hanya 7 atau 30 hari' });

  const user = db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(id);
  if (!user) return res.status(404).json({ error: 'User tidak ditemukan' });

  const now = new Date();
  let base = now;
  if (user.membership_expires_at && new Date(user.membership_expires_at) > now) {
    base = new Date(user.membership_expires_at); // extend dari tanggal lama
  }
  const newExpires = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);

  db.prepare(`UPDATE users SET role = 'member', membership_expires_at = ?, membership_started_at = COALESCE(membership_started_at, ?) WHERE discord_id = ?`)
    .run(newExpires.toISOString(), now.toISOString(), id);

  db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
              VALUES (?, ?, ?, ?, ?)`)
    .run(req.session.user.id, 'extend_membership', 'user', id, JSON.stringify({ days, newExpires: newExpires.toISOString() }));

  res.json({ success: true, message: `Membership diextend ${days} hari, sampai ${newExpires.toLocaleDateString('id-ID')}` });
});

// Reset ke viewer
router.post('/users/:id/reset', (req, res) => {
  const { id } = req.params;
  db.prepare(`UPDATE users SET role = 'viewer', membership_started_at = NULL, membership_expires_at = NULL WHERE discord_id = ?`).run(id);
  db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
              VALUES (?, ?, ?, ?, ?)`)
    .run(req.session.user.id, 'reset_membership', 'user', id, null);
  res.json({ success: true, message: 'User direset ke viewer' });
});

// Blokir / unblokir user
router.post('/users/:id/block', (req, res) => {
  const { id } = req.params;
  const { blocked } = req.body; // true/false
  if (typeof blocked !== 'boolean') return res.status(400).json({ error: 'blocked harus boolean' });
  
  db.prepare(`UPDATE users SET blocked = ? WHERE discord_id = ?`).run(blocked ? 1 : 0, id);
  db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
              VALUES (?, ?, ?, ?, ?)`)
    .run(req.session.user.id, blocked ? 'block_user' : 'unblock_user', 'user', id, null);
  res.json({ success: true, message: blocked ? 'User diblokir' : 'User diunblokir' });
});

// ===== MANAJEMEN TRANSAKSI =====
router.get('/payments', (req, res) => {
  const payments = db.prepare(`
    SELECT p.*, u.username, u.discord_id, m.status as membership_status
    FROM payments p
    JOIN memberships m ON m.order_id = p.order_id
    JOIN users u ON u.discord_id = m.user_id
    ORDER BY p.created_at DESC
    LIMIT 200
  `).all();
  res.json({ success: true, payments });
});

// Approve (pakai logic dari payments.js — dipindah ke sini biar rapi)
router.post('/payments/:orderId/approve', (req, res) => {
  const adminId = req.session.user.id;
  const { orderId } = req.params;

  const membership = db.prepare(`SELECT * FROM memberships WHERE order_id = ?`).get(orderId);
  if (!membership) return res.status(404).json({ error: 'Order tidak ditemukan' });
  if (membership.status === 'paid') return res.json({ success: true, message: 'Sudah diproses' });

  const user = db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(membership.user_id);
  const now = new Date();
  const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

  let base = now;
  if (user.role === 'member' && user.membership_expires_at && new Date(user.membership_expires_at) > now) {
    base = new Date(user.membership_expires_at);
  }
  const newExpires = new Date(base.getTime() + MONTH_MS);

  db.transaction(() => {
    db.prepare(`UPDATE memberships SET status = 'paid', started_at = ?, expires_at = ? WHERE order_id = ?`)
      .run(now.toISOString(), newExpires.toISOString(), orderId);
    db.prepare(`UPDATE payments SET status = 'paid', paid_at = ? WHERE order_id = ?`)
      .run(now.toISOString(), orderId);
    db.prepare(`UPDATE users SET role = 'member', membership_started_at = ?, membership_expires_at = ? WHERE discord_id = ?`)
      .run(now.toISOString(), newExpires.toISOString(), membership.user_id);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(adminId, 'payment_approve', 'user', membership.user_id, JSON.stringify({ orderId, expiresAt: newExpires.toISOString() }));
  })();

  res.json({ success: true, message: `Membership aktif sampai ${newExpires.toLocaleDateString('id-ID')}` });
});

// Reject
router.post('/payments/:orderId/reject', (req, res) => {
  const adminId = req.session.user.id;
  const { orderId } = req.params;

  const membership = db.prepare(`SELECT * FROM memberships WHERE order_id = ?`).get(orderId);
  if (!membership) return res.status(404).json({ error: 'Order tidak ditemukan' });

  db.transaction(() => {
    db.prepare(`UPDATE memberships SET status = 'rejected' WHERE order_id = ?`).run(orderId);
    db.prepare(`UPDATE payments SET status = 'rejected' WHERE order_id = ?`).run(orderId);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(adminId, 'payment_reject', 'user', membership.user_id, JSON.stringify({ orderId }));
  })();

  res.json({ success: true, message: 'Order ditolak' });
});

// Serve bukti transfer (gambar)
router.get('/proofs/:filename', (req, res) => {
  const path = require('path');
  const file = path.join(__dirname, '..', '..', 'data', 'proofs', req.params.filename);
  res.sendFile(file);
});

// ===== AUDIT LOG =====
router.get('/audit', (req, res) => {
  const logs = db.prepare(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200`).all();
  res.json({ success: true, logs });
});

module.exports = router;