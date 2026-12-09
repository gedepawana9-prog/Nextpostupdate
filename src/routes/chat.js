const express = require('express');
const router = express.Router();
const db = require('../db/database');

// ===== RATE LIMIT: max 10 pesan/menit per user =====
const messageTimestamps = new Map(); // { userId: [timestamps] }
function checkRateLimit(userId) {
  const now = Date.now();
  const window = 60 * 1000; // 1 menit
  const times = (messageTimestamps.get(userId) || []).filter(t => now - t < window);
  if (times.length >= 10) return false;
  times.push(now);
  messageTimestamps.set(userId, times);
  return true;
}

// ===== HELPER: pastikan conversation ada =====
function getOrCreateConversation(userId) {
  let conv = db.prepare(`SELECT * FROM conversations WHERE user_id = ?`).get(userId);
  if (!conv) {
    db.prepare(`INSERT INTO conversations (user_id, status, last_message_at) VALUES (?, 'open', NULL)`)
      .run(userId);
    conv = db.prepare(`SELECT * FROM conversations WHERE user_id = ?`).get(userId);
  }
  return conv;
}

// ===== MEMBER ENDPOINTS =====

// Ambil pesan-pesan conversation saya
router.get('/messages', (req, res) => {
  const userId = req.session.user.id;
  const conv = getOrCreateConversation(userId);

  const messages = db.prepare(`
    SELECT m.*, u.username as sender_name, u.avatar as sender_avatar
    FROM messages m JOIN users u ON u.discord_id = m.sender_id
    WHERE m.conversation_id = ?
    ORDER BY m.created_at ASC
    LIMIT 200
  `).all(conv.id);

  res.json({
    success: true,
    conversation: { id: conv.id, status: conv.status },
    messages
  });
});

// Kirim pesan (member)
router.post('/messages', (req, res) => {
  const userId = req.session.user.id;
  const { body } = req.body;

  if (!body || !body.trim()) return res.status(400).json({ error: 'Pesan kosong' });
  if (body.length > 1000) return res.status(400).json({ error: 'Pesan terlalu panjang (maks 1000 karakter)' });
  if (!checkRateLimit(userId)) return res.status(429).json({ error: 'Terlalu cepat! Maks 10 pesan per menit' });

  const conv = getOrCreateConversation(userId);
  if (conv.status === 'closed') return res.status(400).json({ error: 'Percakapan sudah ditutup admin' });

  const now = new Date().toISOString();
  db.prepare(`INSERT INTO messages (conversation_id, sender_id, sender_role, body, created_at)
              VALUES (?, ?, 'member', ?, ?)`)
    .run(conv.id, userId, body.trim(), now);
  db.prepare(`UPDATE conversations SET last_message_at = ? WHERE id = ?`).run(now, conv.id);

  res.json({ success: true });
});

// ===== ADMIN ENDPOINTS =====

// Daftar semua conversation (untuk admin)
router.get('/admin/conversations', (req, res) => {
  const conversations = db.prepare(`
    SELECT c.*, u.username, u.avatar,
      (SELECT COUNT(*) FROM messages m
       WHERE m.conversation_id = c.id AND m.sender_role = 'member' AND m.read_at IS NULL) as unread_count,
      (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) as last_message
    FROM conversations c JOIN users u ON u.discord_id = c.user_id
    ORDER BY c.last_message_at DESC NULLS LAST
  `).all();

  res.json({ success: true, conversations });
});

// Ambil pesan 1 conversation (admin)
router.get('/admin/messages/:conversationId', (req, res) => {
  const { conversationId } = req.params;
  const conv = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId);
  if (!conv) return res.status(404).json({ error: 'Conversation tidak ditemukan' });

  const messages = db.prepare(`
    SELECT m.*, u.username as sender_name, u.avatar as sender_avatar
    FROM messages m JOIN users u ON u.discord_id = m.sender_id
    WHERE m.conversation_id = ?
    ORDER BY m.created_at ASC
    LIMIT 200
  `).all(conversationId);

  res.json({
    success: true,
    conversation: { id: conv.id, status: conv.status, userId: conv.user_id },
    messages
  });
});

// Kirim balasan (admin)
router.post('/admin/messages/:conversationId', (req, res) => {
  const adminId = req.session.user.id;
  const { conversationId } = req.params;
  const { body } = req.body;

  if (!body || !body.trim()) return res.status(400).json({ error: 'Pesan kosong' });
  if (body.length > 1000) return res.status(400).json({ error: 'Pesan terlalu panjang' });

  const conv = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId);
  if (!conv) return res.status(404).json({ error: 'Conversation tidak ditemukan' });

  const now = new Date().toISOString();
  db.prepare(`INSERT INTO messages (conversation_id, sender_id, sender_role, body, created_at)
              VALUES (?, ?, 'admin', ?, ?)`)
    .run(conversationId, adminId, body.trim(), now);
  db.prepare(`UPDATE conversations SET last_message_at = ? WHERE id = ?`).run(now, conversationId);

  res.json({ success: true });
});

// Tandai pesan member sudah dibaca (dipanggil admin saat buka chat)
router.post('/admin/read/:conversationId', (req, res) => {
  db.prepare(`UPDATE messages SET read_at = datetime('now')
              WHERE conversation_id = ? AND sender_role = 'member' AND read_at IS NULL`)
    .run(req.params.conversationId);
  res.json({ success: true });
});

// Tutup / buka conversation (admin)
router.post('/admin/status/:conversationId', (req, res) => {
  const { status } = req.body; // 'open' | 'closed'
  if (!['open', 'closed'].includes(status)) return res.status(400).json({ error: 'Status tidak valid' });
  db.prepare(`UPDATE conversations SET status = ? WHERE id = ?`).run(status, req.params.conversationId);
  res.json({ success: true, message: `Conversation ${status}` });
});

// ===== UNREAD COUNT (untuk badge sidebar, dipanggil member & admin) =====
router.get('/unread', (req, res) => {
  const userId = req.session.user.id;
  const user = db.prepare(`SELECT role FROM users WHERE discord_id = ?`).get(userId);

  if (user.role === 'admin') {
    // Admin: total pesan member yang belum dibaca di semua conversation
    const count = db.prepare(`
      SELECT COUNT(*) as n FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE m.sender_role = 'member' AND m.read_at IS NULL
    `).get().n;
    return res.json({ success: true, count });
  }

  // Member: pesan admin yang belum dibaca
  const conv = db.prepare(`SELECT id FROM conversations WHERE user_id = ?`).get(userId);
  if (!conv) return res.json({ success: true, count: 0 });

  const count = db.prepare(`
    SELECT COUNT(*) as n FROM messages
    WHERE conversation_id = ? AND sender_role = 'admin' AND read_at IS NULL
  `).get(conv.id).n;
  res.json({ success: true, count });
});

// Tandai pesan admin sudah dibaca (dipanggil member saat buka chat)
router.post('/read', (req, res) => {
  const userId = req.session.user.id;
  const conv = db.prepare(`SELECT id FROM conversations WHERE user_id = ?`).get(userId);
  if (conv) {
    db.prepare(`UPDATE messages SET read_at = datetime('now')
                WHERE conversation_id = ? AND sender_role = 'admin' AND read_at IS NULL`)
      .run(conv.id);
  }
  res.json({ success: true });
});

module.exports = router;