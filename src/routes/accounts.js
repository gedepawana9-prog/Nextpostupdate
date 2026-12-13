const express = require('express');
const router = express.Router();
const db = require('../db/database');
const storage = require('../services/storage');
const { validateToken, getGuilds, getChannels, getAccountStatus } = require('../services/discord');
const scheduler = require('../scheduler/Scheduler');
const axios = require('axios');
const QRCode = require('qrcode');
const remoteAuth = require('../services/remoteauth');

const loginAttempts = new Map();

const DISCORD_HEADERS = {
  'Content-Type': 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'X-Discord-Locale': 'en-US',
  'X-Discord-Timezone': 'Asia/Jakarta',
  'X-Super-Properties': Buffer.from(JSON.stringify({
    os: 'Windows', browser: 'Chrome', device: '', system_locale: 'en-US',
    browser_version: '120.0.0.0', os_version: '10', release_channel: 'stable',
    client_build_number: 240000
  })).toString('base64')
};

// ===================== GET LIST ACCOUNT =====================
router.get('/', (req, res) => {
  const accounts = storage.getAccounts(req.session.user.id).map(a => {
    // ⭐ Status real-time dari koneksi WebSocket (Map memory di services/discord.js)
    let status = getAccountStatus(a.token);
    // token yang sudah ditandai invalid oleh cron dipaksa BANNED
    if (a.token_invalid === 1) status = 'invalid';

    // Akun rental: token asli TIDAK dikirim ke user (hanya placeholder).
    const isRental = a.is_rental === 1;

    return {
      id: a.id, username: a.username, tag: a.tag, avatar: a.avatar,
      addedAt: a.added_at,
      tokenPreview: isRental ? '•••••••• (Rental)' : a.token.slice(0, 6) + '...' + a.token.slice(-4),
      token_invalid: a.token_invalid || 0,
      is_rental: isRental ? 1 : 0,
      rentedUntil: isRental ? (a.rented_until || null) : null,
      status,
    };
  });
  res.json({ success: true, accounts });
});

// ===================== ADD MANUAL TOKEN =====================
router.post('/', async (req, res) => {
  const userId = req.session.user.id;
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Token wajib diisi' });

  const check = await validateToken(token);
  if (!check.valid) return res.status(400).json({ error: 'Token tidak valid' });
  if (storage.getAccounts(userId).find(a => a.token === token))
    return res.status(400).json({ error: 'Akun ini sudah ditambahkan' });

  const account = storage.addAccount(userId, {
    token, username: check.user.username, tag: check.user.tag,
    avatar: check.user.avatar, userIdDiscord: check.user.id,
  });
  res.json({ success: true, account: { id: account.id, username: account.username, avatar: account.avatar } });
});

// ===================== LOGIN OTOMATIS (email + password) =====================
router.post('/login-auto', async (req, res) => {
  const userId = req.session.user.id;
  const { email, password, mfaCode, ticket } = req.body;

  if (!email || !password) return res.status(400).json({ error: 'Email dan password wajib diisi' });
  if (password.length < 6) return res.status(400).json({ error: 'Password minimal 6 karakter' });

  const now = Date.now();
  const last = loginAttempts.get(userId) || 0;
  if (now - last < 5000 && !mfaCode) {
    return res.status(429).json({ error: 'Tunggu beberapa detik sebelum mencoba lagi' });
  }
  loginAttempts.set(userId, now);

  try {
    let discordRes;

    if (ticket && mfaCode) {
      // ==== STEP 2FA ====
      if (!/^\d{6}$/.test(mfaCode)) {
        return res.status(400).json({ error: 'Kode 2FA harus 6 digit angka' });
      }
      discordRes = await axios.post(
        'https://discord.com/api/v9/auth/mfa/totp',
        { code: mfaCode, ticket, login: email, password, undelete: false, gift_code_sku_id: null },
        { headers: DISCORD_HEADERS }
      );
    } else {
      // ==== LOGIN AWAL ====
      discordRes = await axios.post(
        'https://discord.com/api/v9/auth/login',
        { login: email, password, undelete: false, captcha_key: null, gift_code_sku_id: null },
        { headers: DISCORD_HEADERS }
      );

      if (discordRes.data.mfa) {
        return res.json({
          mfa: true,
          ticket: discordRes.data.ticket,
          mfa_methods: discordRes.data.mfa_methods || ['totp']
        });
      }
    }

    const token = discordRes.data.token;
    if (!token) return res.status(400).json({ error: 'Login gagal. Cek email/password.' });

    const check = await validateToken(token);
    if (!check.valid) return res.status(400).json({ error: 'Token tidak valid — coba lagi' });

    if (storage.getAccounts(userId).find(a => a.token === token)) {
      return res.status(400).json({ error: 'Akun ini sudah ditambahkan' });
    }

    storage.addAccount(userId, {
      token,
      username: check.user.username,
      tag: check.user.tag,
      avatar: check.user.avatar,
      userIdDiscord: check.user.id,
    });

    res.json({ success: true, message: `Akun @${check.user.username} berhasil ditambahkan` });

  } catch (err) {
    const errData = err.response?.data;
    const errMsg = errData?.message || err.message || '';

    if (errData?.captcha_key || errMsg.includes('captcha')) {
      return res.status(400).json({
        error: 'Discord minta verifikasi (CAPTCHA). Silakan pakai tab "Paste Token".',
        captcha: true,
        switchToManual: true
      });
    }

    if (errData?.email?._errors?.length || errData?.password?._errors?.length) {
      return res.status(400).json({
        error: 'Email atau password salah. Jika login Discord via Google/Apple, gunakan tab "Paste Token".',
        switchToManual: false
      });
    }

    if (errData?.mfa === true || errData?.code === 50035) {
      return res.status(400).json({
        error: 'Kode 2FA salah atau kadaluarsa. Coba lagi.',
        retryMfa: true
      });
    }

    if (err.response?.status === 429) {
      return res.status(429).json({
        error: 'Discord sedang rate limit. Tunggu 30 detik lalu coba lagi, atau pakai Paste Token.'
      });
    }

    res.status(400).json({ error: errMsg || 'Login gagal' });
  }
});

// ===================== SCAN QR (Remote Auth) — SEJAJAR, BUKAN DI DALAM login-auto =====================

// Mulai sesi & dapat QR
router.post('/scan/start', async (req, res) => {
  try {
    const { sessionId, fingerprint } = await remoteAuth.startSession();

    const qrDataUrl = await QRCode.toDataURL(fingerprint, {
      width: 320,
      margin: 1,
      color: { dark: '#ffffff', light: '#0a0a0f' }
    });

    res.json({ success: true, sessionId, qrDataUrl, fingerprint });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Polling status
router.get('/scan/status/:sessionId', async (req, res) => {
  const userId = req.session.user.id;
  const session = remoteAuth.getSession(req.params.sessionId);

  if (!session) return res.status(404).json({ error: 'Session tidak ditemukan atau expired' });

  if (session.state === 'done' && session.token && !session.saved) {
    try {
      if (storage.getAccounts(userId).find(a => a.token === session.token)) {
        session.saved = true;
        return res.json({ state: 'done', error: 'Akun ini sudah ditambahkan' });
      }

      const check = await validateToken(session.token);
      if (!check.valid) {
        session.saved = true;
        return res.json({ state: 'done', error: 'Token tidak valid' });
      }

      storage.addAccount(userId, {
        token: session.token,
        username: check.user.username,
        tag: check.user.tag,
        avatar: check.user.avatar,
        userIdDiscord: check.user.id,
      });

      session.saved = true;
      return res.json({
        state: 'done',
        success: true,
        username: check.user.username,
        message: `Akun @${check.user.username} berhasil ditambahkan`
      });
    } catch (err) {
      return res.json({ state: 'done', error: err.message });
    }
  }

  const response = { state: session.state };
  if (session.state === 'scanned' && session.userInfo) {
    response.userInfo = session.userInfo;
  }
  if (['error', 'cancelled', 'disconnected'].includes(session.state)) {
    response.error = session.error || 'Sesi dibatalkan';
  }

  // ⭐ FIX BUG #4: kirim metadata QR supaya frontend bisa MENGGANTI gambar QR
  // (bukan mengosongkannya) ketika Discord menerbitkan fingerprint baru saat reconnect.
  response.generation = session.generation || 0;
  response.reconnects = session.reconnects || 0;
  response.expiresAt = session.expiresAt;
  response.fingerprint = session.fingerprint;

  if (session.fingerprint) {
    try {
      if (session.cachedQrGeneration !== session.generation || !session.cachedQrDataUrl) {
        session.cachedQrDataUrl = await QRCode.toDataURL(session.fingerprint, {
          width: 320,
          margin: 1,
          color: { dark: '#ffffff', light: '#0a0a0f' }
        });
        session.cachedQrGeneration = session.generation;
      }
      response.qrDataUrl = session.cachedQrDataUrl;
    } catch (err) {
      console.error('[SCAN] gagal render QR:', err.message);
    }
  }

  res.json(response);
});

// Cancel
router.post('/scan/cancel/:sessionId', (req, res) => {
  remoteAuth.cancelSession(req.params.sessionId);
  res.json({ success: true });
});

// ===================== DELETE / GUILDS / CHANNELS =====================
router.delete('/:id', (req, res) => {
  const userId = req.session.user.id;
  const acc = storage.getAccount(userId, req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun tidak ditemukan' });

  // Akun rental tidak boleh dihapus manual: stok baru dilepas saat sewa habis.
  if (acc.is_rental === 1) {
    return res.status(400).json({
      error: 'Akun rental tidak bisa dihapus manual. Masa aktif berakhir otomatis sesuai tanggal sewa.'
    });
  }

  const stopped = scheduler.stopAllAccount(userId, req.params.id);
  storage.removeAccount(userId, req.params.id);
  res.json({ success: true, stopped });
});

// Tampilkan token akun rental (dengan log audit). User boleh melihat, tapi UI
// default-nya menyembunyikan token supaya tidak tercatat di screenshot.
router.post('/:id/reveal-token', (req, res) => {
  const userId = req.session.user.id;
  const acc = storage.getAccount(userId, req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun tidak ditemukan' });

  if (acc.is_rental !== 1) {
    return res.json({ success: true, token: acc.token, rental: false });
  }

  db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
              VALUES (?, ?, ?, ?, ?)`)
    .run(userId, 'reveal_rental_token', 'account', acc.id,
         JSON.stringify({ rental_stock_id: acc.rental_stock_id || null, rented_until: acc.rented_until || null }));

  res.json({
    success: true,
    token: acc.token,
    rental: true,
    warning: 'Token ini dipakai bersama sistem rental. Jangan dibagikan ke orang lain.',
  });
});

router.get('/:id/guilds', async (req, res) => {
  const acc = storage.getAccount(req.session.user.id, req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun tidak ditemukan' });
  try { res.json({ success: true, guilds: await getGuilds(acc.token) }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id/guilds/:guildId/channels', async (req, res) => {
  const acc = storage.getAccount(req.session.user.id, req.params.id);
  if (!acc) return res.status(404).json({ error: 'Akun tidak ditemukan' });
  try {
    const channels = await getChannels(acc.token, req.params.guildId);
    if (!channels) return res.status(404).json({ error: 'Server tidak ditemukan' });
    res.json({ success: true, channels });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;