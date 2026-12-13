const { Client } = require('discord.js-selfbot-v13');
const logger = require('../utils/logger');
const storage = require('../services/storage');
const db = require('../db/database');
const webhookLogger = require('../services/webhookLogger');
// dipakai supaya client task ini terdaftar di Map memory → status real-time di menu Accounts
const discordService = require('../services/discord');

// =========================================================================
// State machine koneksi Discord (per client, dibagi semua task token sama)
// -------------------------------------------------------------------------
// Satu token = satu client yang dipakai bersama banyak task, jadi status
// koneksi disimpan per client (bukan per task). Notifikasi hanya dikirim saat
// ada TRANSISI, bukan setiap event:
//   unknown → online : boot pertama, kirim "📈 Bot Online" (server dinyalakan)
//   online  → offline: kirim "🔴 Bot Offline" sekali
//   offline → online : kirim "📈 Bot Reconnected" sekali
// Efeknya flapping (disconnect → ready berulang dalam beberapa detik) tidak
// menghasilkan notifikasi ganda, karena transisi kedua tidak terjadi.
// =========================================================================
const connectionMonitors = new WeakMap(); // client -> monitor

/** Teruskan transisi status ke semua task: satu notifikasi per akun. */
function sebarkanStatus(monitor, status, reason, downtime, fase) {
  const sudahDikirim = new Set(); // kunci per accountId → tidak spam per channel
  for (const task of monitor.tasks) {
    if (!task || sudahDikirim.has(task.accountId)) continue;
    sudahDikirim.add(task.accountId);

    const embed = status === 'online'
      ? webhookLogger.onlineEmbed({
          account: task.accountLabel(),
          downtime,
          startup: fase === 'startup',
        })
      : webhookLogger.offlineEmbed({ account: task.accountLabel(), reason });

    webhookLogger.queueWebhook(task.userId, embed);
  }
}

/** Ubah status monitor; notifikasi hanya kalau benar-benar berubah. */
function ubahStatus(monitor, statusBaru, reason) {
  if (!monitor || monitor.status === statusBaru) return;

  const statusLama = monitor.status;
  monitor.status = statusBaru;

  // ── Transisi ke ONLINE ────────────────────────────────────────────────
  // Boot pertama (server baru dinyalakan) TETAP dikabari sebagai
  // "📈 Bot Online"; putus→nyambung jadi "📈 Bot Reconnected".
  if (statusBaru === 'online') {
    const startup = !monitor.everOnline;
    monitor.everOnline = true;
    monitor.isOffline = false; // status offline lokal sudah selesai

    let downtime = null;
    if (monitor.offlineAt) {
      downtime = Math.round((Date.now() - monitor.offlineAt) / 1000);
      monitor.offlineAt = null;
    }

    logger.info(`🔌 [CONN] ${statusLama} → online${startup
      ? ' (startup)'
      : downtime ? ` (offline ${downtime}s)` : ''}`);
    sebarkanStatus(monitor, 'online', reason, downtime, startup ? 'startup' : 'reconnect');
    return;
  }

  // ── Transisi ke OFFLINE ───────────────────────────────────────────────
  // Sebelum pernah online, event offline hanyalah bagian handshake koneksi
  // awal (discord.js memicu `shardReconnecting` saat connect pertama) →
  // jangan kirim "Bot Offline" palsu.
  if (!monitor.everOnline) return;

  monitor.isOffline = true;
  monitor.offlineAt = Date.now();

  logger.info(`🔌 [CONN] ${statusLama} → offline${reason ? ` (${reason})` : ''}`);
  sebarkanStatus(monitor, 'offline', reason);
}

/** Ambil / buat monitor untuk client, sekaligus pasang listener koneksi. */
function monitorUntuk(client) {
  const ada = connectionMonitors.get(client);
  if (ada) return ada;

  const monitor = {
    status: 'unknown',
    everOnline: false, // pernah sukses online? penentu notifikasi pertama
    isOffline: false,  // true saat koneksi putus, kembali false begitu online
    offlineAt: null,
    tasks: new Set(),
    listeners: {},
  };
  const saatOnline = () => ubahStatus(monitor, 'online');
  const saatOffline = (event) => {
    const code = (event && (event.code || (event.ws && event.ws.closeCode))) || null;
    ubahStatus(monitor, 'offline', code ? `Koneksi terputus (code ${code})` : 'Koneksi ke Discord terputus');
  };

  monitor.listeners = {
    ready: saatOnline,
    shardReady: saatOnline,
    shardResume: saatOnline,
    disconnect: saatOffline,
    shardDisconnect: saatOffline,
    shardReconnecting: saatOffline,
  };

  for (const [event, handler] of Object.entries(monitor.listeners)) {
    try { client.on(event, handler); } catch { /* event tidak ada di versi lib */ }
  }

  // Client dari cache bisa sudah online sebelum listener dipasang → seed status
  // supaya disconnect berikutnya tetap terdeteksi sebagai transisi online → offline.
  try {
    if (typeof client.isReady === 'function' && client.isReady()) {
      monitor.status = 'online';
      monitor.everOnline = true;
      monitor.isOffline = false;
    }
  } catch { /* ignore */ }

  connectionMonitors.set(client, monitor);
  return monitor;
}

/** Lepas listener kalau sudah tidak ada task yang memakai client ini. */
function lepasMonitor(client) {
  const monitor = connectionMonitors.get(client);
  if (!monitor || monitor.tasks.size > 0) return;

  for (const [event, handler] of Object.entries(monitor.listeners)) {
    try { client.removeListener(event, handler); } catch { /* ignore */ }
  }
  connectionMonitors.delete(client);
}

// Error Discord yang menandakan bot tidak bisa kirim pesan di channel tsb.
const MUTE_PATTERN = /missing permissions|cannot send|cannot execute action|slowmode|muted|not allowed to send|forbidden|50013/i;
// Error rate-limit (429) → bukan error fatal, ditunda lalu dicoba lagi.
const RATE_LIMIT_PATTERN = /rate.?limit|429|too many requests/i;

// =========================================================================
// Auto-emote parser
// -------------------------------------------------------------------------
// User cukup menulis shortcode `:nama_emoji:` di form config; saat kirim bot
// mengubahnya menjadi format API Discord. Emoji dicari di server (guild) tempat
// channel berada, jadi nama yang sama di server lain tidak salah ambil.
// Format manual yang sudah benar (`<:nama:id>` / `<a:nama:id>`) dibiarkan.
// =========================================================================
const SHORTCODE_EMOJI_RE = /:([a-zA-Z0-9_]+):/g;

/**
 * Ubah `:nama_emoji:` menjadi `<:nama_emoji:id>` memakai emoji milik guild.
 * Shortcode yang tidak punya pasangan emoji (atau guild tidak tersedia)
 * dibiarkan seperti aslinya supaya pesan tetap terkirim.
 *
 * @param {string} text isi pesan dari form config
 * @param {object|null|undefined} guild channel.guild (boleh undefined, mis. DM)
 * @returns {string} teks siap kirim ke Discord
 */
function parseEmojis(text, guild) {
  if (typeof text !== 'string' || text.indexOf(':') === -1) return text;

  // Guild bisa undefined (DM) atau emoji belum ter-cache → jangan crash.
  const cache = guild && guild.emojis && guild.emojis.cache;
  if (!cache || typeof cache.find !== 'function') return text;

  return text.replace(SHORTCODE_EMOJI_RE, (match, nama, offset, seluruh) => {
    // Sudah ditulis manual sebagai <:nama:id> / <a:nama:id>? Jangan diutak-atik.
    const sebelum = seluruh.slice(Math.max(0, offset - 2), offset);
    const sesudah = seluruh.charAt(offset + match.length);
    if (/<a?$/.test(sebelum) && /\d/.test(sesudah)) return match;

    let emoji = null;
    try {
      emoji = cache.find((e) => e && e.name === nama);
    } catch { emoji = null; }
    if (!emoji) return match; // tidak ada di server → biarkan teks asli

    try {
      return emoji.toString(); // <:nama:id> atau <a:nama:id>
    } catch {
      return match;
    }
  });
}

class ChannelTask {

  constructor(config) {
    this.accountId = config.accountId;
    this.userId = config.userId;
    this.token = config.token;
    this.channelId = config.channelId;
    this.guildId = config.guildId || null;
    this.guildName = config.guildName || null;     // nama server (dari form / DB)
    this.channelName = config.channelName || null; // nama channel (dari form / DB)
    this.message = config.message;
    this.interval = config.interval;        // detik
    this.randomDelay = config.randomDelay;  // detik (maksimum)
    this.lastSentAt = config.lastSentAt || null; // ISO string dari DB (tasks.last_sent_at)
    this.timer = null;
    this.client = null;
    this.monitor = null;   // monitor koneksi client (state machine online/offline)
    this.running = false;
    this.jumlahTerkirim = 0;
  }

  // ⭐ Fungsi delay acak
  hitungDelay() {
    const random = Math.floor(Math.random() * (this.randomDelay + 1));
    return (this.interval + random) * 1000;
  }

  /** Label akun untuk embed webhook: @username dari client, fallback ke DB. */
  accountLabel() {
    try {
      const u = this.client && this.client.user;
      if (u) return u.tag || u.username || `@${this.accountId}`;
    } catch { /* ignore */ }
    try {
      const row = db.prepare(`SELECT username FROM accounts WHERE id = ?`).get(this.accountId);
      if (row && row.username) return `@${row.username}`;
    } catch { /* ignore */ }
    return `@${this.accountId}`;
  }

  /**
   * Daftarkan task ke monitor koneksi milik client.
   * Monitor & listener dipasang sekali per client (bukan per task) supaya satu
   * token dengan banyak channel tetap menghasilkan satu notifikasi.
   */
  hookConnection() {
    if (!this.client) return;
    try {
      this.monitor = monitorUntuk(this.client);
      this.monitor.tasks.add(this);
    } catch (err) {
      logger.error(`[CONN] gagal pasang listener koneksi: ${err.message}`);
    }
  }

  /** Lepas task dari monitor; listener ikut dilepas kalau tidak ada task lain. */
  releaseConnection() {
    const monitor = this.monitor;
    this.monitor = null;
    if (!monitor) return;
    monitor.tasks.delete(this);
    if (this.client) {
      try { lepasMonitor(this.client); } catch { /* ignore */ }
    }
  }

  /**
   * Nama server & channel untuk log/UI.
   * Prioritas: objek channel dari Discord → nilai yang tersimpan di config → null.
   * Nilai yang didapat dari Discord di-cache ke instance supaya log berikutnya
   * (mis. saat fetch gagal) tetap punya nama.
   */
  targetNames(channel) {
    const namaChannelBaru = (channel && channel.name) || null;
    const namaGuildBaru = (channel && channel.guild && channel.guild.name) || null;

    const channelName = namaChannelBaru || this.channelName || null;
    const guildName = namaGuildBaru || this.guildName || null;

    // Config lama (hanya simpan ID) → begitu nama berhasil didapat dari Discord,
    // simpan ke DB supaya card Configurations ikut menampilkan nama.
    const perluSimpan = (namaChannelBaru && !this.channelName) || (namaGuildBaru && !this.guildName);

    if (namaChannelBaru) this.channelName = namaChannelBaru;
    if (namaGuildBaru) this.guildName = namaGuildBaru;
    if (perluSimpan) this.simpanNama(guildName, channelName);

    return { guildName, channelName };
  }

  /** Tulis nama server/channel ke DB (hanya kalau kolomnya masih kosong). */
  simpanNama(guildName, channelName) {
    try {
      db.prepare(`UPDATE tasks SET guild_name = COALESCE(guild_name, ?), channel_name = COALESCE(channel_name, ?)
                  WHERE user_id = ? AND account_id = ? AND channel_id = ?`)
        .run(guildName, channelName, this.userId, this.accountId, this.channelId);
    } catch (err) {
      logger.error(`[TASK] gagal simpan nama target ${this.channelId}: ${err.message}`);
    }
  }

  /**
   * Ambil nama server/channel dari Discord sekali di awal task, tanpa menunggu
   * kiriman pertama. Config lama (hanya ID) jadi langsung punya nama di menu
   * Configurations / Logs setelah server restart, bukan setelah interval pertama lewat.
   * Aman dipanggil berkali-kali: langsung selesai kalau kedua nama sudah ada.
   */
  async resolveNama() {
    if (this.channelName && this.guildName) return;
    try {
      const tungguSiap = () => new Promise((resolve) => {
        if (!this.client || typeof this.client.isReady !== 'function' || this.client.isReady()) return resolve();
        const batas = setTimeout(resolve, 30000);
        this.client.once('ready', () => { clearTimeout(batas); resolve(); });
      });

      await tungguSiap();
      const channel = await this.client.channels.fetch(this.channelId);
      if (channel) this.targetNames(channel); // sekaligus simpan nama ke DB (self-heal)
    } catch (err) {
      // channel tidak ada / bot keluar guild → biarkan, nanti dicoba lagi saat kirim
      logger.error(`[TASK] gagal ambil nama target ${this.channelId}: ${err.message}`);
    }
  }

  async start() {
    try {
    if (this.running) return;
    this.running = true;

    // Lepas monitor koneksi lama (kalau ada) supaya listener tidak menumpuk
    // ketika client diganti / task di-restart.
    if (this.monitor) this.releaseConnection();

    // ⭐ Satu akun = satu client. Pakai client yang sudah terdaftar di Map memory
    // (services/discord.js) supaya:
    //   - status real-time akurat (bukan 3 koneksi berbeda untuk token yang sama)
    //   - tidak kena antrean login Discord saat banyak task memakai token sama
    if (!this.client) {
      const cached = discordService.getClient(this.token);
      // ⚠️ Client lama bisa sudah destroyed / ws-nya null (mis. setelah error).
      // Kalau dipakai, task tidak akan pernah bisa kirim → buat client baru.
      const hidup = cached && cached.destroyed !== true && cached.ws ? cached : null;
      if (cached && !hidup) discordService.unregisterClient(this.token);
      this.client = hidup;
    }

    if (!this.client) {
      this.client = new Client();
      // Daftarkan ke Map memory supaya getAccountStatus(token) bisa baca client.ws.status
      discordService.registerClient(this.token, this.client);
      this.client.login(this.token).catch((err) => {
        logger.error(`Login gagal untuk task ${this.channelId}: ${err.message}`);
        this.running = false;
        discordService.unregisterClient(this.token); // biar percobaan berikutnya login ulang
        // Token mati / dicabut → beri tahu user lewat webhook
        webhookLogger.queueWebhook(this.userId, webhookLogger.tokenInvalidEmbed({
          account: this.accountLabel(),
          userId: this.userId,
        }));
      });
    }

    // Notifikasi "Bot Online"/"Bot Offline" saat ada transisi status koneksi
    this.hookConnection();

    // Config lama yang cuma menyimpan ID: lengkapi nama dari Discord di latar
    // belakang supaya card Configurations tidak menampilkan ID/Unknown Server.
    this.resolveNama().catch(() => { /* sudah ditangani di dalam */ });

    logger.info(`▶ Task dimulai untuk channel ${this.channelId}`);

    // ⭐ SMART INTERVAL PERSISTENCE
    // Config baru (belum pernah kirim)  → delay awal acak 5–15 detik.
    // Config lama / resume server       → tunggu SISA interval dihitung dari
    //                                     last_sent_at, supaya tidak dobel/spam.
    let firstDelay;
    const lastMs = this.lastSentAt ? Date.parse(this.lastSentAt) : NaN;

    if (!isNaN(lastMs)) {
      let sisaDetik = Math.ceil((this.interval * 1000 - (Date.now() - lastMs)) / 1000);
      // jaga-jaga kalau jam sistem mundur / timestamp masa depan
      if (sisaDetik > this.interval) sisaDetik = this.interval;

      if (sisaDetik > 0) {
        firstDelay = sisaDetik * 1000;
        logger.info(`[Resume] menunggu sisa ${sisaDetik} detik`);
      } else {
        firstDelay = 1000;
        logger.info('[Resume] interval sudah lewat, kirim dalam 1 detik');
      }
    } else {
      firstDelay = (5 + Math.floor(Math.random() * 11)) * 1000;
    }

    // Tunggu client benar-benar siap sebelum kirim pertama.
    // Login selfbot bisa 10–15 detik; tanpa ini `channels.fetch` bisa null
    // sehingga pesan pertama gagal lalu tertunda satu interval penuh.
    const tungguClientSiap = () => new Promise((resolve) => {
      if (!this.client || typeof this.client.isReady !== 'function' || this.client.isReady()) return resolve();
      let batas = null;
      const selesai = () => {
        if (batas) clearTimeout(batas);
        try { this.client.removeListener('ready', selesai); } catch { /* ignore */ }
        resolve();
      };
      batas = setTimeout(selesai, 30000);
      this.client.once('ready', selesai);
    });

    this.timer = setTimeout(() => {
      tungguClientSiap()
        .then(() => this.kirim())
        .catch((err) => logger.error(`Unhandled: ${err.message}`));
    }, firstDelay);
    } catch (err) {
      // Jangan biarkan error apa pun naik ke atas (dulu bisa jadi
      // unhandled rejection → Node.js exit → semua session hilang).
      this.running = false;
      logger.error(`[TASK] start() gagal untuk ${this.channelId}: ${err.message}`);
    }
  }

  async kirim() {
    if (!this.running) return;

    let channel = null;

    try {
      channel = await this.client.channels.fetch(this.channelId);
      // Shortcode :nama: → <:nama:id> (dicari di guild tempat channel berada).
      // Format manual <:nama:id> dan link biasa tidak diubah.
      const isiPesan = parseEmojis(this.message, channel && channel.guild);
      await channel.send(isiPesan);
      this.jumlahTerkirim++;

      // ⭐ FIX BUG #2: verifikasi hasil tulis ke DB (bukan fire-and-forget).
      const dbRows = storage.incrementTerkirim(this.accountId, this.channelId);
      // Nama server/channel diambil dari objek Discord → tampil di menu Configurations & Logs
      const { guildName, channelName } = this.targetNames(channel);
      const logSaved = logger.logSend(this.channelId, 'success', '', this.accountId, this.userId, this.message, guildName, channelName);

      // ⭐ SMART INTERVAL: simpan waktu kirim terakhir (ISO) → dipakai saat restart/edit
      this.lastSentAt = new Date().toISOString();
      storage.updateLastSent(this.accountId, this.channelId);

      logger.success(`✅ Terkirim ke #${channel.name} (total: ${this.jumlahTerkirim})`);
      console.log(`[TASK] ${this.channelId} → counter DB updated: ${dbRows} baris | log tersimpan: ${logSaved} | last_sent_at: ${this.lastSentAt}`);

      // Notifikasi webhook (batch 5 detik di service).
      // ⚠️ Hanya SATU pemanggilan di sini — jangan tambah builder lain
      // (format lama/inline) supaya tidak muncul dua embed per pesan.
      webhookLogger.queueWebhook(this.userId, webhookLogger.sendEmbed({
        ok: true,
        target: webhookLogger.targetName(channelName, guildName || this.guildId, this.channelId),
        message: this.message,
        account: this.accountLabel(),
        status: 'Success',
      }));
    } catch (err) {
      const { guildName, channelName } = this.targetNames(channel);
      logger.error(`❌ Gagal kirim ke ${this.channelId}: ${err.message}`);
      logger.logSend(this.channelId, 'failed', err.message, this.accountId, this.userId, this.message, guildName, channelName);

      const target = webhookLogger.targetName(channelName, guildName || this.guildId, this.channelId);

      const pesanError = String(err.message || '');

      if (RATE_LIMIT_PATTERN.test(pesanError)) {
        // Kena rate-limit Discord (429) → bukan error fatal, kirim notifikasi limit
        const retryAfter = err.retryAfter || (err.data && err.data.retry_after) || null;
        webhookLogger.queueWebhook(this.userId, webhookLogger.rateLimitEmbed({
          target,
          account: this.accountLabel(),
          retryAfter,
        }));
      } else if (MUTE_PATTERN.test(pesanError)) {
        // Bot muted / tidak punya izin kirim di channel ini
        webhookLogger.queueWebhook(this.userId, webhookLogger.mutedEmbed({
          target, account: this.accountLabel(),
        }));
      } else {
        webhookLogger.queueWebhook(this.userId, webhookLogger.sendEmbed({
          ok: false,
          target,
          message: this.message,
          account: this.accountLabel(),
          status: '❌ Failed',
          error: pesanError,
        }));
      }

      // Kalau token invalid (kena logout), hentikan task
      if (pesanError.toLowerCase().includes('token')) {
        webhookLogger.queueWebhook(this.userId, webhookLogger.tokenInvalidEmbed({
          account: this.accountLabel(),
          userId: this.userId,
        }));
        this.stop();
        return;
      }
    }


    const delay = this.hitungDelay();
    logger.info(`⏳ Kirim berikutnya ke ${this.channelId} dalam ${Math.round(delay / 1000)} detik`);
    this.timer = setTimeout(() => {
      this.kirim().catch((err) => logger.error(`Unhandled: ${err.message}`));
    }, delay);
  }

  update(configBaru) {
    try {
    const lama = { message: this.message, interval: this.interval, randomDelay: this.randomDelay };

    this.message = configBaru.message ?? this.message;
    this.interval = configBaru.interval ?? this.interval;
    this.randomDelay = configBaru.randomDelay ?? this.randomDelay;
    if (configBaru.guildId) this.guildId = configBaru.guildId;
    if (configBaru.guildName) this.guildName = configBaru.guildName;
    if (configBaru.channelName) this.channelName = configBaru.channelName;
    if (configBaru.lastSentAt !== undefined) this.lastSentAt = configBaru.lastSentAt;

    const berubah = lama.message !== this.message
      || lama.interval !== this.interval
      || lama.randomDelay !== this.randomDelay;

    console.log(`[TASK] update ${this.channelId}: interval ${lama.interval}s → ${this.interval}s (berubah: ${berubah})`);

    // Restart timer supaya config baru langsung berlaku (hanya kalau memang berubah)
    if (this.running && berubah) {
      this.stop();
      // start() sudah punya try/catch sendiri; .catch di sini hanya jaring kedua
      Promise.resolve(this.start()).catch((err) => logger.error(`[TASK] restart gagal: ${err.message}`));
    }
    } catch (err) {
      // update() tidak boleh melempar ke route → endpoint tetap balas 200
      logger.error(`[TASK] update() gagal untuk ${this.channelId}: ${err.message}`);
    }
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // Lepas listener koneksi supaya task yang berhenti tidak ikut di-notifikasi
    this.releaseConnection();
    logger.info(`🛑 Task channel ${this.channelId} dihentikan`);
  }

  /** Hapus task: stop() sudah melepas timer + listener koneksi. */
  destroy() {
    this.stop();
    this.client = null;
  }

  // Data ringkas untuk ditampilkan via API
  getInfo() {
    return {
      userId: this.userId,
      accountId: this.accountId,
      channelId: this.channelId,
      guildId: this.guildId,
      guildName: this.guildName,
      channelName: this.channelName,
      message: this.message,
      interval: this.interval,
      randomDelay: this.randomDelay,
      running: this.running,
      jumlahTerkirim: this.jumlahTerkirim,
    };
  }
}

module.exports = ChannelTask;
// Diekspos supaya bisa diuji terpisah (unit test) tanpa membuat instance task.
module.exports.parseEmojis = parseEmojis;
