const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db/database');
const { requireRole } = require('../middleware/role');
const { planLabel } = require('../config/plans');
const membershipService = require('../services/membership');
const { validateToken } = require('../services/discord');
const healthMonitor = require('../utils/healthMonitor');

// Token stok rental tidak perlu tampil utuh di panel admin.
function maskToken(token) {
  const clean = String(token || '');
  if (!clean) return '••••••';
  if (clean.length <= 10) return clean.slice(0, 3) + '...';
  return clean.slice(0, 6) + '...';
}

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
  
  let query = `SELECT discord_id, username, avatar, role, blocked, trial_used, membership_started_at, membership_expires_at, created_at FROM users WHERE 1=1`;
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

// Beri paket Trial 1 hari (hanya sekali per akun Discord)
router.post('/users/:id/trial', (req, res) => {
  const { id } = req.params;

  const result = membershipService.grantTrial(id, req.session.user.id);
  if (!result.success) {
    return res.status(result.status || 500).json({ error: result.error });
  }
  res.json({ success: true, message: result.message });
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
    SELECT p.*, u.username, u.discord_id, m.plan, m.status as membership_status
    FROM payments p
    JOIN memberships m ON m.order_id = p.order_id
    JOIN users u ON u.discord_id = m.user_id
    ORDER BY p.created_at DESC
    LIMIT 200
  `).all();
  res.json({
    success: true,
    payments: payments.map(p => ({ ...p, planLabel: planLabel(p.plan) })),
  });
});

// Approve (pakai service yang sama dengan payments.js — durasi ikut plan)
router.post('/payments/:orderId/approve', (req, res) => {
  const adminId = req.session.user.id;
  const { orderId } = req.params;

  const result = membershipService.activateMembership(orderId, adminId, 'payment_approve');
  if (!result.success) {
    return res.status(result.status || 500).json({ error: result.error });
  }
  res.json({ success: true, message: result.message, days: result.days, expiresAt: result.expiresAt });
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

  // Order rental yang ditolak → stoknya kembali tersedia untuk user lain.
  membershipService.releaseRentalOrder(orderId);

  res.json({ success: true, message: 'Order ditolak' });
});

// Serve bukti transfer (gambar)
router.get('/proofs/:filename', (req, res) => {
  const path = require('path');
  const file = path.join(__dirname, '..', '..', 'data', 'proofs', req.params.filename);
  res.sendFile(file);
});

// ===== STOK RENTAL =====
// Daftar semua stok (available / reserved / rented) + siapa penyewanya.
router.get('/rentals', (req, res) => {
  const rows = db.prepare(`
    SELECT s.id, s.token, s.username, s.avatar, s.status, s.rented_until, s.created_at,
           a.user_id AS rented_by_id, u.username AS rented_by, a.id AS account_id
    FROM rental_stocks s
    LEFT JOIN accounts a ON a.rental_stock_id = s.id
    LEFT JOIN users u ON u.discord_id = a.user_id
    ORDER BY CASE s.status WHEN 'available' THEN 0 WHEN 'reserved' THEN 1 ELSE 2 END,
             s.created_at ASC
  `).all();

  const stocks = rows.map(r => ({
    id: r.id,
    username: r.username,
    avatar: r.avatar,
    status: r.status,
    rented_until: r.rented_until,
    created_at: r.created_at,
    rented_by_id: r.rented_by_id || null,
    rented_by: r.rented_by || null,
    account_id: r.account_id || null,
    tokenPreview: maskToken(r.token),
  }));

  res.json({ success: true, stocks });
});

// Tambah stok: token divalidasi ke Discord dulu, baru masuk daftar available.
router.post('/rentals', async (req, res) => {
  const token = req.body && typeof req.body.token === 'string' ? req.body.token.trim() : '';
  if (!token) return res.status(400).json({ error: 'Token wajib diisi' });

  if (db.prepare(`SELECT id FROM rental_stocks WHERE token = ?`).get(token)) {
    return res.status(400).json({ error: 'Token ini sudah ada di stok rental' });
  }
  if (db.prepare(`SELECT id FROM accounts WHERE token = ?`).get(token)) {
    return res.status(400).json({ error: 'Token ini sudah dipakai sebagai akun user' });
  }

  const check = await validateToken(token);
  if (!check.valid) {
    return res.status(400).json({ error: check.error || 'Token tidak valid' });
  }

  try {
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO rental_stocks (id, token, username, avatar, status, created_at)
       VALUES (?, ?, ?, ?, 'available', datetime('now'))`
    ).run(id, token, check.user.username, check.user.avatar || null);

    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(req.session.user.id, 'rental_stock_add', 'rental_stock', id,
           JSON.stringify({ username: check.user.username }));

    res.json({
      success: true,
      message: `Stok @${check.user.username} ditambahkan`,
      stock: {
        id, username: check.user.username, avatar: check.user.avatar || null,
        status: 'available', tokenPreview: maskToken(token),
      },
    });
  } catch (err) {
    const pesan = /UNIQUE/i.test(err.message) ? 'Token ini sudah ada di stok rental' : err.message;
    res.status(400).json({ error: pesan });
  }
});

// Hapus stok: hanya yang masih available (belum dipesan/dipakai).
router.delete('/rentals/:id', (req, res) => {
  const stock = db.prepare(`SELECT * FROM rental_stocks WHERE id = ?`).get(req.params.id);
  if (!stock) return res.status(404).json({ error: 'Stok tidak ditemukan' });

  const dipakai = db.prepare(`SELECT id FROM accounts WHERE rental_stock_id = ?`).get(stock.id);
  if (stock.status !== 'available' || dipakai) {
    return res.status(400).json({ error: 'Hanya stok berstatus available yang bisa dihapus' });
  }

  db.prepare(`DELETE FROM rental_stocks WHERE id = ?`).run(stock.id);
  db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
              VALUES (?, ?, ?, ?, ?)`)
    .run(req.session.user.id, 'rental_stock_delete', 'rental_stock', stock.id,
         JSON.stringify({ username: stock.username }));

  res.json({ success: true, message: `Stok @${stock.username || stock.id} dihapus` });
});

// ===== AUDIT LOG =====
router.get('/audit', (req, res) => {
  const logs = db.prepare(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200`).all();
  res.json({ success: true, logs });
});

// ===== HEALTH / MONITORING (khusus admin) =====
// Query berat (COUNT logs, ukuran DB, disk) hanya dijalankan di sini.
// Metrik diambil dari modul healthMonitor supaya cron alert & dashboard
// memakai sumber perhitungan yang sama.
router.get('/health', async (req, res) => {
  try {
    const metrics = await healthMonitor.collectHealth();
    res.json(metrics);
  } catch (err) {
    console.error('GET /api/admin/health gagal:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;