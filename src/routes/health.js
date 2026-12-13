const express = require('express');
const router = express.Router();
const db = require('../db/database');

// =========================================================================
// Endpoint publik super ringan (untuk UptimeRobot & sejenisnya).
// TIDAK memakai requireAuth dan TIDAK membocorkan metrik internal (RAM/CPU).
// =========================================================================
router.get('/', (req, res) => {
  try {
    // Query paling murah: cek database masih bisa menjawab.
    db.prepare('SELECT 1').get();
    res.status(200).json({ ok: true, uptime: Math.round(process.uptime()) });
  } catch (err) {
    res.status(503).json({ ok: false });
  }
});

module.exports = router;
