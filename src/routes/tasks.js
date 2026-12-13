const express = require('express');
const router = express.Router();
const scheduler = require('../scheduler/Scheduler');
const storage = require('../services/storage');

// List semua task milik user ini
router.get('/', (req, res) => {
  res.json({ success: true, tasks: scheduler.listTasks(req.session.user.id) });
});

// Mulai task (buat baru atau update yang sudah ada)
router.post('/start', (req, res) => {
  const userId = req.session.user.id;
  const { accountId, channelId, message, interval, randomDelay } = req.body;
  if (!accountId || !channelId || !message || !interval)
    return res.status(400).json({ error: 'Data tidak lengkap' });
  if (interval < 10) return res.status(400).json({ error: 'Interval minimal 10 detik' });

  const acc = storage.getAccount(userId, accountId);
  if (!acc) return res.status(404).json({ error: 'Akun tidak ditemukan' });

  // startTask() sekarang tidak pernah melempar error: kalau koneksi Discord
  // bermasalah, config TETAP tersimpan dan kita balas 200 OK + warning.
  const result = scheduler.startTask({
    userId, accountId, token: acc.token, channelId, guildId: req.body.guildId || null,
    guildName: req.body.guildName || null, channelName: req.body.channelName || null,
    message, interval, randomDelay: randomDelay || 0
  });

  res.json({
    success: true,
    task: result,
    warning: result && result.warning ? result.warning : null,
  });
});

// Start ulang task yang tersimpan (tombol Start di dashboard)
router.post('/resume', (req, res) => {
  const userId = req.session.user.id;
  const { accountId, channelId } = req.body;
  res.json(scheduler.startExisting(userId, accountId, channelId));
});

// Stop task (task tetap tersimpan, status jadi stopped)
router.post('/stop', (req, res) => {
  const userId = req.session.user.id;
  const { accountId, channelId } = req.body;
  res.json(scheduler.stopTask(userId, accountId, channelId));
});

// Hapus permanen
router.delete('/', (req, res) => {
  const userId = req.session.user.id;
  const { accountId, channelId } = req.body;
  scheduler.stopTask(userId, accountId, channelId);
  storage.hapusTask(userId, accountId, channelId);
  res.json({ success: true });
});

module.exports = router;