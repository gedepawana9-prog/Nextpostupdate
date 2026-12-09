const db = require('../db/database');

// Cek & turunkan membership yang sudah expired (lazy-check)
function checkMembershipExpired(userId) {
  const user = db.prepare(`SELECT role, membership_expires_at FROM users WHERE discord_id = ?`).get(userId);
  if (!user || user.role !== 'member') return;

  if (user.membership_expires_at && new Date(user.membership_expires_at) < new Date()) {
    db.prepare(`UPDATE users SET role = 'viewer' WHERE discord_id = ?`).run(userId);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run('system', 'membership_expired', 'user', userId,
           JSON.stringify({ expiredAt: user.membership_expires_at }));
  }
}

// Middleware dasar: sudah login (requireAuth sudah jalan sebelum ini)
function attachUser(req, res, next) {
  req.user = db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(req.session.user.id);
  if (!req.user) return res.status(401).json({ error: 'User tidak ditemukan' });
  if (req.user.blocked) return res.status(403).json({ error: 'Akun diblokir' });
  next();
}

// Middleware factory: cek role
function requireRole(...roles) {
  return (req, res, next) => {
    checkMembershipExpired(req.session.user.id); // lazy expired check
    req.user = db.prepare(`SELECT * FROM users WHERE discord_id = ?`).get(req.session.user.id);

    if (!req.user) return res.status(401).json({ error: 'User tidak ditemukan' });
    if (req.user.blocked) return res.status(403).json({ error: 'Akun diblokir' });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: `Akses ditolak. Dibutuhkan role: ${roles.join(' / ')}` });
    }
    next();
  };
}

module.exports = { attachUser, requireRole, checkMembershipExpired };