const { Client } = require('discord.js-selfbot-v13');
const logger = require('../utils/logger');
const storage = require('../services/storage');
// dipakai supaya client task ini terdaftar di Map memory → status real-time di menu Accounts
const discordService = require('../services/discord');

class ChannelTask {

  constructor(config) {
    this.accountId = config.accountId;
    this.userId = config.userId;
    this.token = config.token;
    this.channelId = config.channelId;
    this.message = config.message;
    this.interval = config.interval;        // detik
    this.randomDelay = config.randomDelay;  // detik (maksimum)
    this.lastSentAt = config.lastSentAt || null; // ISO string dari DB (tasks.last_sent_at)
    this.timer = null;
    this.client = null;
    this.running = false;
    this.jumlahTerkirim = 0;
  }

  // ⭐ Fungsi delay acak
  hitungDelay() {
    const random = Math.floor(Math.random() * (this.randomDelay + 1));
    return (this.interval + random) * 1000;
  }

  async start() {
    try {
    if (this.running) return;
    this.running = true;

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
      });
    }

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

    try {
      const channel = await this.client.channels.fetch(this.channelId);
      await channel.send(this.message);
      this.jumlahTerkirim++;

      // ⭐ FIX BUG #2: verifikasi hasil tulis ke DB (bukan fire-and-forget).
      const dbRows = storage.incrementTerkirim(this.accountId, this.channelId);
      const logSaved = logger.logSend(this.channelId, 'success', '', this.accountId, this.userId, this.message);

      // ⭐ SMART INTERVAL: simpan waktu kirim terakhir (ISO) → dipakai saat restart/edit
      this.lastSentAt = new Date().toISOString();
      storage.updateLastSent(this.accountId, this.channelId);

      logger.success(`✅ Terkirim ke #${channel.name} (total: ${this.jumlahTerkirim})`);
      console.log(`[TASK] ${this.channelId} → counter DB updated: ${dbRows} baris | log tersimpan: ${logSaved} | last_sent_at: ${this.lastSentAt}`);
    } catch (err) {
      logger.error(`❌ Gagal kirim ke ${this.channelId}: ${err.message}`);
      logger.logSend(this.channelId, 'failed', err.message, this.accountId, this.userId, this.message);

      // Kalau token invalid (kena logout), hentikan task
      if (err.message.toLowerCase().includes('token')) {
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
    logger.info(`🛑 Task channel ${this.channelId} dihentikan`);
  }

  // Data ringkas untuk ditampilkan via API
  getInfo() {
    return {
      userId: this.userId,
      accountId: this.accountId,
      channelId: this.channelId,
      message: this.message,
      interval: this.interval,
      randomDelay: this.randomDelay,
      running: this.running,
      jumlahTerkirim: this.jumlahTerkirim,
    };
  }
}

module.exports = ChannelTask;