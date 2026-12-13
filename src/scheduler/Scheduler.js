const ChannelTask = require('./ChannelTask');
const storage = require('../services/storage');
const webhookLogger = require('../services/webhookLogger');

class Scheduler {
  constructor() { this.tasks = new Map(); }

  _key(accountId, channelId) { return `${accountId}:${channelId}`; }

  // Jalankan task.start() tanpa pernah melempar error ke pemanggil.
  // (start() async yang reject tanpa .catch = unhandled rejection → Node exit)
  _safeStart(task) {
    try {
      const p = task.start();
      if (p && typeof p.catch === 'function') {
        p.catch((err) => console.error(`[SCHEDULER] start() async error ${task.channelId}: ${err.message}`));
      }
      return true;
    } catch (err) {
      console.error(`[SCHEDULER] start() error ${task.channelId}: ${err.message}`);
      return false;
    }
  }

  startTask(config) {
    const key = this._key(config.accountId, config.channelId);
    let task = this.tasks.get(key);

    try {
      // ⭐ SMART INTERVAL: kalau task belum ada di memory tapi barisnya sudah ada di DB
      // (mis. server baru restart lalu user klik "Save & Start"), ikutkan last_sent_at
      // supaya tidak langsung kirim sebelum interval habis.
      if (!task && config.lastSentAt === undefined) {
        const row = storage.getTask(config.userId, config.accountId, config.channelId);
        if (row && row.last_sent_at) {
          config = { ...config, lastSentAt: row.last_sent_at };
        }
      }

      if (task) {
        // ⭐ FIX BUG #3: config baru harus ikut tersimpan ke DB.
        // Sebelumnya hanya status yang di-update, jadi `interval`/`message` di tabel
        // tasks tetap nilai lama → card di UI (yang membaca DB) tidak berubah.
        task.update(config);
        if (!task.running) this._safeStart(task); // kalau tadi stopped, "Save & Start" benar-benar start
        storage.upsertTask(config.userId, { ...config, running: true });
        storage.setTaskStatus(config.userId, config.accountId, config.channelId, true);
        console.log(`[SCHEDULER] update task ${key} → interval ${config.interval}s`);
        return { ...task.getInfo(), started: task.running };
      }

      task = new ChannelTask(config);
      this.tasks.set(key, task);
      const started = this._safeStart(task);
      // Simpan ke DB SEBELUM kirim pertama (kirim pertama delay 5–15 detik)
      storage.upsertTask(config.userId, { ...config, running: true });
      console.log(`[SCHEDULER] task baru ${key} → interval ${config.interval}s`);

      return {
        ...task.getInfo(),
        started,
        warning: started ? undefined : 'Config tersimpan, tetapi koneksi Discord belum siap (akan dicoba lagi).',
      };
    } catch (err) {
      // ⚠️ Jangan lempar ke route: config tetap harus tersimpan & endpoint balas 200 OK,
      // supaya frontend tidak mengira proses edit gagal total.
      console.error(`[SCHEDULER] startTask gagal ${key}: ${err.message}`);
      try {
        storage.upsertTask(config.userId, { ...config, running: true });
      } catch (e2) {
        console.error('[SCHEDULER] gagal simpan config (fallback):', e2.message);
      }

      return {
        userId: config.userId,
        accountId: config.accountId,
        channelId: config.channelId,
        message: config.message,
        interval: config.interval,
        randomDelay: config.randomDelay,
        running: false,
        started: false,
        warning: `Config tersimpan, tetapi task tertunda: ${err.message}`,
      };
    }
  }

  stopTask(userId, accountId, channelId) {
    const key = this._key(accountId, channelId);
    const task = this.tasks.get(key);
    if (task) task.stop();
    storage.setTaskStatus(userId, accountId, channelId, false);
    return { success: true };
  }

  startExisting(userId, accountId, channelId) {
    const cfg = storage.getTask(userId, accountId, channelId);
    if (!cfg) return { error: 'Task tidak ditemukan' };

    const acc = storage.getAccount(userId, accountId);
    if (!acc) return { error: 'Akun tidak ditemukan' };

    return this.startTask({
      userId, accountId, token: acc.token, channelId: cfg.channel_id,
      guildId: cfg.guild_id, guildName: cfg.guild_name, channelName: cfg.channel_name,
      message: cfg.message, interval: cfg.interval,
      randomDelay: cfg.random_delay, lastSentAt: cfg.last_sent_at,
    });
  }

  stopAllAccount(userId, accountId) {
    let n = 0;
    for (const [key, task] of [...this.tasks]) {
      if (task.accountId === accountId) { task.stop(); n++; }
    }
    return n;
  }

  /**
   * Kabari webhook bahwa bot offline karena server dimatikan.
   * Satu notifikasi per akun (walaupun akun punya banyak channel), dikirim
   * SEBELUM task dihentikan supaya tidak bentrok dengan state machine koneksi.
   * @returns {number} jumlah akun yang dikabari
   */
  notifyOfflineAll(reason = 'Server dimatikan') {
    const sudahDikirim = new Set();
    let jumlah = 0;

    for (const task of this.tasks.values()) {
      if (!task.running || sudahDikirim.has(task.accountId)) continue;
      sudahDikirim.add(task.accountId);
      try {
        webhookLogger.queueWebhook(task.userId, webhookLogger.offlineEmbed({
          account: task.accountLabel(),
          reason,
        }));
        jumlah++;
      } catch (err) {
        console.error(`[SCHEDULER] gagal antre notifikasi offline ${task.accountId}: ${err.message}`);
      }
    }

    if (jumlah > 0) console.log(`[SCHEDULER] notifikasi offline diantrekan untuk ${jumlah} akun`);
    return jumlah;
  }

  /**
   * Matikan semua task dengan rapi (dipakai SIGINT/SIGTERM):
   * 1. antre notifikasi offline, 2. stop semua task (lepas listener koneksi),
   * 3. flush antrean webhook supaya notifikasi benar-benar terkirim.
   */
  async shutdown(reason = 'Server dimatikan') {
    this.notifyOfflineAll(reason);

    for (const task of this.tasks.values()) {
      try { task.stop(); } catch (err) {
        console.error(`[SCHEDULER] gagal stop task ${task.channelId}: ${err.message}`);
      }
    }

    try {
      await webhookLogger.flushAll();
    } catch (err) {
      console.error('[SCHEDULER] gagal flush webhook:', err.message);
    }
  }

  listTasks(userId) {
    const saved = db_tasks(userId);
    return saved.map(t => ({
      accountId: t.account_id,
      channelId: t.channel_id,
      guildId: t.guild_id,
      guildName: t.guild_name || null,
      channelName: t.channel_name || null,
      message: t.message,
      interval: t.interval,
      randomDelay: t.random_delay,
      running: !!t.running,
      jumlahTerkirim: t.jumlah_terkirim,
      lastSentAt: t.last_sent_at || null,
      userId,
    }));
  }

  resumeAll() {
    const saved = storage.semuaTask().filter(t => t.running);
    saved.forEach(cfg => {
      const acc = db_account(cfg.user_id, cfg.account_id);
      if (!acc) return;
      const task = new ChannelTask({
        userId: cfg.user_id, accountId: cfg.account_id, token: acc.token,
        channelId: cfg.channel_id, guildId: cfg.guild_id,
        guildName: cfg.guild_name, channelName: cfg.channel_name,
        message: cfg.message, interval: cfg.interval, randomDelay: cfg.random_delay,
        lastSentAt: cfg.last_sent_at,
      });
      this.tasks.set(this._key(cfg.account_id, cfg.channel_id), task);
      this._safeStart(task);
    });
    if (saved.length > 0) console.log(`🔄 ${saved.length} task di-resume dari database`);
  }
}

// Helper kecil (hindari circular complexity)
const db = require('../db/database');
function db_tasks(userId) {
  return db.prepare(`SELECT * FROM tasks WHERE user_id = ?`).all(userId);
}
function db_account(userId, accountId) {
  return db.prepare(`SELECT * FROM accounts WHERE user_id = ? AND id = ?`).get(userId, accountId);
}

module.exports = new Scheduler();