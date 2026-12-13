const axios = require('axios');
const db = require('../db/database');

// =========================================================================
// Webhook Logger — notifikasi aktivitas auto-post ke Discord webhook user.
// -------------------------------------------------------------------------
// • Batching: event dikumpulkan 5 detik lalu dikirim sekaligus (maks 10
//   embed per pesan) supaya tidak kena rate-limit Discord saat interval kecil.
// • Anti memory leak: antrean per user dibatasi MAX_QUEUE_PER_USER dan
//   entri dihapus dari Map begitu kosong; timer hanya satu per user.
// • Auto-disable: 3x gagal kirim berturut-turut → users.webhook_enabled = 0.
// =========================================================================

const COLORS = {
  success: 0x23a55a, // hijau      — pesan terkirim
  failed: 0xda373c,  // merah      — gagal kirim
  status: 0xf0b232,  // kuning     — muted / kena limit
  info: 0x5865f2,    // biru       — bot online
  offline: 0xb8860b, // dark yellow— bot offline
  invalid: 0xda373c, // merah      — token invalid (fatal)
};

const BATCH_WINDOW_MS = 5000;
const MAX_EMBEDS_PER_MESSAGE = 10;
const MAX_QUEUE_PER_USER = 50;
const MAX_FAILURES = 3;
const REQUEST_TIMEOUT_MS = 8000;

/** userId -> { embeds: [], timer: NodeJS.Timeout|null } */
const queues = new Map();
/** userId -> jumlah kegagalan berturut-turut */
const failures = new Map();

function truncate(value, max) {
  const str = String(value == null ? '' : value);
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

function getWebhookTarget(userId) {
  try {
    const row = db.prepare(`SELECT webhook_url, webhook_enabled FROM users WHERE discord_id = ?`).get(userId);
    if (!row || !row.webhook_enabled || !row.webhook_url) return null;
    return row.webhook_url;
  } catch (err) {
    console.warn('[WEBHOOK] gagal baca konfigurasi:', err.message);
    return null;
  }
}

function disableWebhook(userId, reason) {
  try {
    db.prepare(`UPDATE users SET webhook_enabled = 0 WHERE discord_id = ?`).run(userId);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES ('system', 'webhook_auto_disabled', 'user', ?, ?)`)
      .run(userId, JSON.stringify({ reason }));
    console.warn(`⚠️  [WEBHOOK] dinonaktifkan otomatis untuk ${userId} (${reason})`);
  } catch (err) {
    console.warn('[WEBHOOK] gagal menonaktifkan webhook:', err.message);
  }
}

/** Normalisasi embed: pastikan ada color + timestamp, dan patuhi limit Discord. */
function normalizeEmbed(embedData) {
  const embed = { ...embedData };
  if (!embed.color) embed.color = COLORS.status;
  // Builder boleh mengisi timestamp sendiri (ISO string). Kalau kosong,
  // pakai waktu sekarang supaya Discord menampilkan "Today at HH:mm" di bawah.
  if (embed.timestamp === undefined) embed.timestamp = new Date().toISOString();
  if (embed.title) embed.title = truncate(embed.title, 256);
  if (embed.description) embed.description = truncate(embed.description, 4096);
  if (Array.isArray(embed.fields)) {
    embed.fields = embed.fields.slice(0, 25).map(f => ({
      name: truncate(f.name, 256),
      value: truncate(f.value || '-', 1024),
      inline: !!f.inline,
    }));
  }
  if (embed.footer && embed.footer.text) embed.footer.text = truncate(embed.footer.text, 2048);
  return embed;
}

async function postEmbeds(url, embeds) {
  for (let i = 0; i < embeds.length; i += MAX_EMBEDS_PER_MESSAGE) {
    await axios.post(url, { embeds: embeds.slice(i, i + MAX_EMBEDS_PER_MESSAGE) }, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

function describeError(err) {
  if (err && err.response && err.response.status) return `HTTP ${err.response.status}`;
  return (err && err.message) || 'unknown error';
}

function dropQueue(userId) {
  const entry = queues.get(userId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  queues.delete(userId);
}

// __PART2__

async function flush(userId) {
  const entry = queues.get(userId);
  if (!entry || entry.embeds.length === 0) {
    dropQueue(userId);
    return;
  }

  const url = getWebhookTarget(userId);
  if (!url) {
    // webhook dimatikan / URL dihapus saat batching berjalan
    dropQueue(userId);
    return;
  }

  const batch = entry.embeds.splice(0, entry.embeds.length);

  try {
    await postEmbeds(url, batch);
    failures.set(userId, 0);
  } catch (err) {
    const count = (failures.get(userId) || 0) + 1;
    failures.set(userId, count);
    console.warn(`[WEBHOOK] kirim gagal (${count}/${MAX_FAILURES}) user ${userId}: ${describeError(err)}`);

    if (count >= MAX_FAILURES) {
      failures.delete(userId);
      dropQueue(userId); // buang sisa antrean, webhook sudah mati
      disableWebhook(userId, `${count}x gagal kirim (${describeError(err)})`);
      return;
    }
  }

  // Kalau selama kirim ada event baru masuk, entry masih ada & timer baru
  // sudah dipasang oleh queueWebhook(). Hanya hapus entri yang benar-benar kosong.
  const current = queues.get(userId);
  if (!current || current.embeds.length === 0) dropQueue(userId);
}

/**
 * Kirim SEMUA antrean sekarang juga (tanpa menunggu 5 detik).
 * Dipakai handler SIGINT/SIGTERM supaya notifikasi "Server dimatikan"
 * sempat terkirim sebelum proses berhenti.
 * @returns {Promise<number>} jumlah user yang di-flush
 */
async function flushAll(timeoutMs = 4000) {
  const userIds = [...queues.keys()];
  if (userIds.length === 0) return 0;

  const jobs = userIds.map((userId) => {
    const entry = queues.get(userId);
    if (entry && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    return flush(userId).catch((err) => console.warn('[WEBHOOK] flushAll error:', err.message));
  });

  await Promise.race([
    Promise.all(jobs),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  return userIds.length;
}

/**
 * Antrekan satu embed untuk dikirim ke webhook user (batch 5 detik).
 * Tidak pernah melempar error — aman dipanggil dari scheduler.
 */
function queueWebhook(userId, embedData) {
  try {
    if (!userId || !embedData) return;
    if (!getWebhookTarget(userId)) return;

    let entry = queues.get(userId);
    if (!entry) {
      entry = { embeds: [], timer: null };
      queues.set(userId, entry);
    }

    entry.embeds.push(normalizeEmbed(embedData));

    // batas antrean: buang embed tertua supaya memory tidak membengkak
    if (entry.embeds.length > MAX_QUEUE_PER_USER) {
      entry.embeds.splice(0, entry.embeds.length - MAX_QUEUE_PER_USER);
    }

    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        const current = queues.get(userId);
        if (current) current.timer = null;
        flush(userId).catch(err => console.warn('[WEBHOOK] flush error:', err.message));
      }, BATCH_WINDOW_MS);
    }
  } catch (err) {
    console.warn('[WEBHOOK] queue gagal:', err.message);
  }
}

/**
 * Kirim satu pesan test langsung (tanpa antrean).
 * @returns {Promise<{success:boolean, error?:string}>}
 */
async function sendTest(userId, urlOverride) {
  const url = urlOverride || getWebhookTarget(userId);
  if (!url) return { success: false, error: 'Webhook belum disimpan atau masih nonaktif' };

  const embed = normalizeEmbed({
    title: '🔗 Webhook Terhubung',
    color: COLORS.info,
    description: [
      '📌 **Detail AutoPost**',
      '',
      detailRows([
        { icon: '✅', label: 'Status', value: 'Test berhasil' },
        { icon: '🔔', label: 'Fungsi', value: 'Kirim notifikasi posting, online/offline, dan error ke channel ini' },
      ]),
      '',
      '📨 **Info**',
      '',
      '> AutoPost berhasil mengirim pesan ke webhook ini.',
    ].join('\n'),
    footer: { text: footerText() },
    // waktu tampil otomatis di bawah embed (Discord render "Today at HH:mm")
    timestamp: new Date().toISOString(),
  });

  try {
    await postEmbeds(url, [embed]);
    failures.set(userId, 0);
    return { success: true };
  } catch (err) {
    return { success: false, error: describeError(err) };
  }
}

// ================= EMBED BUILDERS =================

function accountName(task) {
  try {
    if (task && task.client && task.client.user) {
      return task.client.user.tag || task.client.user.username || 'unknown';
    }
  } catch { /* ignore */ }
  return 'unknown';
}

function targetName(channelName, guildName, channelId) {
  const ch = channelName ? `#${channelName}` : `#${channelId}`;
  return guildName ? `${ch} (${guildName})` : ch;
}

/**
 * Format notifikasi: "stacked list", bukan inline field.
 * Inline field tampil sebagai 3 kolom sempit (susah dibaca di HP), jadi semua
 * data ditulis satu baris per item di dalam blockquote (`>`).
 */

/**
 * Footer seragam: AutoPost (+ keterangan opsional).
 * Waktu TIDAK ditaruh di footer karena Discord tidak merender `<t:...:f>`
 * di footer (tampil mentah). Waktu memakai `embed.timestamp` bawaan Discord.
 */
function footerText(extra) {
  return extra ? `AutoPost • ${extra}` : 'AutoPost';
}

/** Ringkas nilai jadi satu baris (newline di dalam blockquote bikin layout pecah). */
function oneLine(value, max = 300) {
  return truncate(String(value == null ? '' : value).replace(/\s+/g, ' ').trim(), max) || '-';
}

/** Bungkus isi pesan sebagai blockquote, maksimal beberapa baris. */
function quoteBlock(value, maxLines = 6) {
  const lines = String(value == null ? '' : value).split(/\r?\n/).slice(0, maxLines);
  if (lines.length === 0) return '> -';
  return lines.map(l => `> ${truncate(l, 200)}`).join('\n');
}

/** Baris detail: `> 👤 **Account** : value` */
function detailRows(rows) {
  return rows
    .filter(r => r && r.value)
    .map(r => `> ${r.icon || '•'} **${r.label}** : ${r.value}`)
    .join('\n');
}

/**
 * Template dasar semua embed notifikasi.
 * Susunan: judul → 📌 Detail AutoPost (blockquote) → ✉️ Pesan (opsional)
 *          → catatan (opsional) → mention user (opsional, khusus error fatal).
 */
function stackedEmbed({ title, color, rows, message, note, mentionId, footer }) {
  const parts = ['📌 **Detail AutoPost**', '', detailRows(rows || [])];
  if (message) parts.push('', '✉️ **Pesan**', '', quoteBlock(message));
  if (note) parts.push('', note);
  if (mentionId) parts.push('', `<@${mentionId}>`);

  return {
    title,
    color,
    description: parts.join('\n'),
    footer: { text: footerText(footer) },
    // waktu tampil rapi di bawah embed (Discord render "Today at HH:mm"),
    // bukan `<t:...:f>` mentah di footer.
    timestamp: new Date().toISOString(),
  };
}

function sendEmbed({ ok, target, message, account, status, error }) {
  const rows = [
    { icon: '👤', label: 'Account', value: oneLine(account, 100) },
    { icon: '💬', label: 'Target', value: oneLine(target, 200) },
    { icon: '📊', label: 'Status', value: status || (ok ? '✅ Success' : '❌ Failed') },
  ];
  if (!ok && error) rows.push({ icon: '🛑', label: 'Error', value: oneLine(error, 300) });

  return stackedEmbed({
    title: ok ? '✅ Pesan Terkirim' : '❌ Pesan Gagal',
    color: ok ? COLORS.success : COLORS.failed,
    rows,
    message,
  });
}

/** Token mati / akun ke-logout → embed fatal, sertakan mention pemilik webhook. */
function tokenInvalidEmbed({ account, userId }) {
  return stackedEmbed({
    title: '🚫 Token Invalid',
    color: COLORS.invalid,
    rows: [
      { icon: '👤', label: 'Account', value: oneLine(account, 100) },
      { icon: '📊', label: 'Status', value: '🚫 Token tidak valid' },
    ],
    note: 'Token akun Discord ini sudah tidak berlaku. Tambahkan ulang akun dari menu **Accounts**.',
    mentionId: userId,
  });
}

function mutedEmbed({ target, account }) {
  return stackedEmbed({
    title: '🔇 Bot Muted',
    color: COLORS.status,
    rows: [
      { icon: '👤', label: 'Account', value: oneLine(account, 100) },
      { icon: '💬', label: 'Target', value: oneLine(target, 200) },
      { icon: '📊', label: 'Status', value: '🔇 Muted / tanpa izin kirim' },
    ],
    note: 'Cek permission channel, slowmode, atau status mute akun.',
  });
}

/** Kena rate-limit Discord (429) → kirim ulang ditunda otomatis. */
function rateLimitEmbed({ target, account, retryAfter }) {
  const rows = [
    { icon: '👤', label: 'Account', value: oneLine(account, 100) },
    { icon: '💬', label: 'Target', value: oneLine(target, 200) },
    { icon: '📊', label: 'Status', value: '⏳ Rate limit Discord' },
  ];
  if (retryAfter) rows.push({ icon: '⏱️', label: 'Retry', value: `${Math.ceil(retryAfter)} detik lagi` });

  return stackedEmbed({
    title: '⏳ Bot Terkena Limit',
    color: COLORS.status,
    rows,
    note: 'AutoPost akan mencoba kirim lagi pada interval berikutnya.',
  });
}

/** Koneksi Discord putus (state machine di ChannelTask yang memicu). */
function offlineEmbed({ account, reason, target }) {
  const rows = [
    { icon: '👤', label: 'Account', value: oneLine(account, 100) },
  ];
  if (target) rows.push({ icon: '💬', label: 'Target', value: oneLine(target, 200) });
  rows.push({ icon: '📊', label: 'Status', value: '🔴 Offline' });
  if (reason) rows.push({ icon: '📝', label: 'Alasan', value: oneLine(reason, 200) });

  return stackedEmbed({
    title: '🔴 Bot Offline',
    color: COLORS.offline,
    rows,
    note: 'Auto-posting berhenti sementara sampai koneksi Discord pulih.',
  });
}

function formatDowntime(seconds) {
  if (!seconds || seconds < 1) return null;
  if (seconds < 60) return `${Math.round(seconds)} detik`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} menit`;
  return `${(seconds / 3600).toFixed(1)} jam`;
}

/**
 * Koneksi Discord siap menerima tugas.
 * @param {object} opts
 * @param {string} opts.account   label akun (@username)
 * @param {number} [opts.downtime] lama terputus (detik) — hanya saat reconnect
 * @param {boolean} [opts.startup] true → boot pertama setelah server dinyalakan
 *                                 ("📈 Bot Online"), false → reconnect
 *                                 ("📈 Bot Reconnected")
 */
function onlineEmbed({ account, downtime, startup } = {}) {
  const rows = [
    { icon: '👤', label: 'Account', value: oneLine(account, 100) },
    { icon: '📊', label: 'Status', value: '🟢 Online' },
  ];

  // Info downtime hanya relevan untuk reconnect (bukan boot pertama).
  const durasi = startup ? null : formatDowntime(downtime);
  if (durasi) rows.push({ icon: '⏱️', label: 'Terputus', value: durasi });

  return stackedEmbed({
    title: startup ? '📈 Bot Online' : '📈 Bot Reconnected',
    color: COLORS.info,
    rows,
    note: startup
      ? 'Server berhasil dijalankan, bot siap menerima tugas.'
      : 'Koneksi Discord tersambung kembali. Auto-posting dilanjutkan.',
  });
}

module.exports = {
  COLORS,
  queueWebhook,
  flushAll,
  sendTest,
  sendEmbed,
  tokenInvalidEmbed,
  mutedEmbed,
  rateLimitEmbed,
  offlineEmbed,
  onlineEmbed,
  // nama lama (dipakai versi sebelumnya) → tetap jalan
  reconnectedEmbed: onlineEmbed,
  accountName,
  targetName,
  // untuk keperluan test/diagnosa
  _queues: queues,
};


