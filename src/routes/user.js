const express = require('express');
const router = express.Router();
const db = require('../db/database');
const webhookLogger = require('../services/webhookLogger');

// Webhook hanya untuk member/admin (fitur premium).
// Viewer melihat tombol "Upgrade untuk menggunakan Webhook" di UI.
function hasPremium(user) {
  return !!user && (user.role === 'member' || user.role === 'admin');
}

/** Validasi URL: harus webhook Discord resmi. */
function isValidWebhookUrl(url) {
  try {
    const u = new URL(url);
    const hostOk = /(^|\.)discord(app)?\.com$/.test(u.hostname);
    const pathOk = /^\/api\/webhooks\/\d+\/[\w-]+/.test(u.pathname);
    return u.protocol === 'https:' && hostOk && pathOk;
  } catch {
    return false;
  }
}

// Ambil konfigurasi webhook user
router.get('/webhook', (req, res) => {
  const user = db.prepare(`SELECT webhook_url, webhook_enabled FROM users WHERE discord_id = ?`)
    .get(req.session.user.id);

  res.json({
    success: true,
    webhookUrl: (user && user.webhook_url) || '',
    enabled: !!(user && user.webhook_enabled),
    premium: hasPremium(req.user),
    role: req.user ? req.user.role : 'viewer',
  });
});

// Simpan URL dan/atau toggle enable
router.post('/webhook', (req, res) => {
  if (!hasPremium(req.user)) {
    return res.status(403).json({ error: 'Webhook hanya untuk Member. Silakan upgrade paket dulu.' });
  }

  const userId = req.session.user.id;
  const current = db.prepare(`SELECT webhook_url, webhook_enabled FROM users WHERE discord_id = ?`).get(userId);

  const body = req.body || {};
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : undefined;
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;

  let url = current && current.webhook_url ? current.webhook_url : '';
  if (rawUrl !== undefined) {
    if (!rawUrl) {
      // URL dikosongkan → simpan kosong & matikan webhook
      db.prepare(`UPDATE users SET webhook_url = NULL, webhook_enabled = 0 WHERE discord_id = ?`).run(userId);
      return res.json({ success: true, message: 'Webhook dihapus', webhookUrl: '', enabled: false });
    }
    if (!isValidWebhookUrl(rawUrl)) {
      return res.status(400).json({ error: 'URL harus format https://discord.com/api/webhooks/...' });
    }
    url = rawUrl;
  }

  let newEnabled = enabled !== undefined ? enabled : !!(current && current.webhook_enabled);
  // Tidak bisa enable kalau URL masih kosong
  if (newEnabled && !url) newEnabled = false;

  db.prepare(`UPDATE users SET webhook_url = ?, webhook_enabled = ? WHERE discord_id = ?`)
    .run(url || null, newEnabled ? 1 : 0, userId);

  res.json({
    success: true,
    message: newEnabled ? 'Webhook disimpan & diaktifkan' : 'Webhook disimpan',
    webhookUrl: url,
    enabled: newEnabled,
  });
});

// Kirim pesan test ke webhook yang tersimpan
router.post('/webhook/test', async (req, res) => {
  if (!hasPremium(req.user)) {
    return res.status(403).json({ error: 'Webhook hanya untuk Member. Silakan upgrade paket dulu.' });
  }

  const userId = req.session.user.id;
  const user = db.prepare(`SELECT webhook_url, webhook_enabled FROM users WHERE discord_id = ?`).get(userId);
  if (!user || !user.webhook_url) {
    return res.status(400).json({ error: 'Simpan URL webhook dulu' });
  }

  // test dikirim langsung ke URL tersimpan (walau toggle sedang off)
  const result = await webhookLogger.sendTest(userId, user.webhook_url);
  if (!result.success) {
    return res.status(502).json({ error: `Gagal kirim test: ${result.error}` });
  }
  res.json({ success: true, message: 'Pesan test terkirim ke Discord' });
});

module.exports = router;
