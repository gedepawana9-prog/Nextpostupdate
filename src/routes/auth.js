const express = require('express');
const axios = require('axios');
const router = express.Router();
const db = require('../db/database');
const storage = require('../services/storage');

router.get('/login', (req, res) => {
  const url = `https://discord.com/api/oauth2/authorize?client_id=${process.env.DISCORD_CLIENT_ID}&redirect_uri=${encodeURIComponent('http://localhost:3000/api/auth/callback')}&response_type=code&scope=identify`;
  res.redirect(url);
});

router.get('/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) {
    console.error('❌ Callback tanpa code');
    return res.redirect('/');
  }

  try {
    const params = new URLSearchParams({
      client_id: process.env.DISCORD_CLIENT_ID,
      client_secret: process.env.DISCORD_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code: code,
      redirect_uri: 'http://localhost:3000/api/auth/callback',
    });

    const tokenRes = await axios.post('https://discord.com/api/oauth2/token', params, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    const userRes = await axios.get('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenRes.data.access_token}` }
    });

    const user = userRes.data;
    req.session.user = {
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      avatar: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png` : 'https://cdn.discordapp.com/embed/avatars/0.png'
    };

    console.log(`✅ Login sukses: ${user.username} (${user.id}) — menyimpan session...`);

    // ⭐ KUNCI: simpan session secara eksplisit SEBELUM redirect
    req.session.save((err) => {
      if (err) {
        console.error('❌ Session save GAGAL:', err);
        return res.redirect('/?error=session_save');
      }
      console.log('💾 Session tersimpan:', req.sessionID);
      res.redirect('/');
    });

  } catch (error) {
    console.error('❌ OAuth callback error:', error.response?.data || error.message);
    res.redirect('/?error=login_failed');
  }
});

router.get('/me', (req, res) => {
  if (!req.session.user) return res.json({ loggedIn: false });

  // ⭐ Pastikan user terdaftar di DB (sekaligus set role admin dari ADMIN_IDS)
  storage.ensureUser(req.session.user.id, {
    username: req.session.user.username,
    avatar: req.session.user.avatar
  });

  const dbUser = db.prepare(`SELECT role, membership_expires_at, blocked FROM users WHERE discord_id = ?`)
    .get(req.session.user.id);

  if (!dbUser || dbUser.blocked) {
    req.session.destroy();
    return res.json({ loggedIn: false });
  }

  let sisaHari = null;
  if (dbUser.role === 'member' && dbUser.membership_expires_at) {
    sisaHari = Math.max(0, Math.ceil((new Date(dbUser.membership_expires_at) - new Date()) / (1000 * 60 * 60 * 24)));
  }

  res.json({
    loggedIn: true,
    user: {
      ...req.session.user,
      role: dbUser.role,
      membershipExpiresAt: dbUser.membership_expires_at,
      sisaHari
    }
  });
});

router.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

module.exports = router;