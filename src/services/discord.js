const { Client } = require('discord.js-selfbot-v13');
const logger = require('../utils/logger');

// Simpan client per token, biar tidak login berulang
const clients = new Map();

// Tunggu sampai client benar-benar siap (dipakai validateToken)
function waitUntilReady(client, ms = 20000) {
  if (!client || client.user) return Promise.resolve(!!(client && client.user));
  return new Promise((resolve) => {
    let batas = null;
    const selesai = () => {
      if (batas) clearTimeout(batas);
      try { client.removeListener('ready', selesai); } catch { /* ignore */ }
      resolve(!!client.user);
    };
    batas = setTimeout(selesai, ms);
    client.once('ready', selesai);
  });
}

// Validasi token: coba login, lalu balas info akun
async function validateToken(token) {
  try {
    const cached = getClient(token);

    // ⚠️ Pakai cache HANYA kalau client benar-benar sudah siap (punya user).
    // ChannelTask mendaftarkan client-nya sejak awal login, jadi saat masih
    // "connecting" client.user masih null — tunggu sebentar, jangan bikin
    // client baru (biar tidak terjadi 2+ login untuk token yang sama).
    if (cached) {
      const siap = cached.user ? true : await waitUntilReady(cached);
      if (siap && cached.user) {
        return {
          valid: true,
          user: {
            username: cached.user.username,
            tag: cached.user.tag,
            avatar: cached.user.displayAvatarURL(),
            id: cached.user.id,
          },
        };
      }
    }

    const newClient = new Client();
    await newClient.login(token);

    if (!newClient.user) {
      return { valid: false, error: 'Login gagal: client belum siap' };
    }

    clients.set(token, newClient);
    logger.success(`Token valid: ${newClient.user.tag}`);
    return {
      valid: true,
      user: {
        username: newClient.user.username,
        tag: newClient.user.tag,
        avatar: newClient.user.displayAvatarURL(),
        id: newClient.user.id,
      },
    };
  } catch (err) {
    logger.error(`Token invalid: ${err.message}`);
    return { valid: false, error: 'Token tidak valid atau sudah expired' };
  }
}

// Ambil client yang sudah login (atau null)
function getClient(token) {
  return clients.get(token) || null;
}

// ===== STATUS REAL-TIME =====
// Daftarkan client dari luar (dipakai ChannelTask) supaya status-nya bisa dibaca.
function registerClient(token, client) {
  if (token && client) clients.set(token, client);
}

function unregisterClient(token) {
  if (token) clients.delete(token);
}

/**
 * Status akun berdasarkan koneksi WebSocket Discord (client.ws.status).
 * Pemetaan (Status enum discord.js-selfbot-v13):
 *   0 = READY            → 'online'
 *   5 = DISCONNECTED     → 'offline'
 *   1,2,3,4 (CONNECTING/RECONNECTING/IDLE/NEARLY) → 'connecting'
 *   null/undefined       → 'offline'
 *   6,7 (WAITING_FOR_GUILDS/IDENTIFYING) juga dianggap 'connecting'.
 *
 * @param {string} token
 * @returns {'online'|'connecting'|'offline'}
 */
function getAccountStatus(token) {
  const client = clients.get(token);
  if (!client || !client.ws) return 'offline';

  // ⚠️ client bisa sedang destroyed → akses properti ws bisa tidak ada
  let code;
  try {
    code = client.ws ? client.ws.status : undefined;
  } catch {
    return 'offline';
  }
  if (code === null || code === undefined) return 'offline';

  switch (code) {
    case 0: return 'online';
    case 5: return 'offline';
    case 1:
    case 2:
    case 3:
    case 4:
    case 6:
    case 7:
      return 'connecting';
    default:
      return 'offline';
  }
}

// Ambil daftar guild (server) milik token
async function getGuilds(token) {
  const client = await ensureClient(token);
  return client.guilds.cache.map((guild) => ({
    id: guild.id,
    name: guild.name,
    icon: guild.iconURL(),
    memberCount: guild.memberCount,
  }));
}

// Ambil daftar channel dalam satu guild
async function getChannels(token, guildId) {
  const client = await ensureClient(token);
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  return guild.channels.cache
    .filter((ch) => ch.type === 'GUILD_TEXT') // hanya channel teks
    .map((ch) => ({
      id: ch.id,
      name: ch.name,
      category: ch.parent ? ch.parent.name : null,
    }));
}

// Pastikan client sudah login untuk token ini
async function ensureClient(token) {
  let client = getClient(token);
  if (!client) {
    await validateToken(token);
    client = getClient(token);
  }
  return client;
}

module.exports = {
  validateToken,
  getGuilds,
  getChannels,
  getClient,
  registerClient,
  unregisterClient,
  getAccountStatus,
};