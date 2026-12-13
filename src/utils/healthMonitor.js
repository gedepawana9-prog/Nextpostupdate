const os = require('os');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const db = require('../db/database');

// =========================================================================
// Health Monitor — metrik server + alert otomatis ke Discord admin.
// -------------------------------------------------------------------------
// • collectHealth(): satu sumber metrik untuk endpoint admin & cron alert.
// • evaluateAndAlert(): cek tiap 60 detik, kirim embed saat warning/critical.
// • Cooldown 15 menit supaya webhook admin tidak di-spam selama status sama.
// • Hanya memakai modul bawaan Node (os, process, fs) + axios yang sudah ada.
// =========================================================================

const CHECK_INTERVAL_MS = 60 * 1000;   // evaluasi tiap 60 detik
const ALERT_COOLDOWN_MS = 15 * 60 * 1000; // 15 menit
const REQUEST_TIMEOUT_MS = 8000;

const THRESHOLDS = {
  cpu:   { warning: 75, critical: 90 },
  ram:   { warning: 80, critical: 92 },
  disk:  { warning: 85, critical: 93 },
  error: { warning: 15, critical: 35 },
};

const COLORS = {
  healthy: 0x23a55a,  // hijau
  warning: 0xf0b232,  // kuning
  critical: 0xda373c, // merah
};

const DB_PATH = path.join(__dirname, '..', '..', 'data', 'database.db');
const DISK_PATH = path.join(__dirname, '..', '..');

// ---- state alert (module-level, bukan disimpan ke DB) ----
let lastStatus = null;
let lastAlertAt = 0;
let started = false;

function round(value, decimals = 1) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function pct(part, total) {
  return total > 0 ? (part / total) * 100 : 0;
}

function bytesToMB(bytes) {
  return round(bytes / (1024 * 1024), 1);
}

function bytesToGB(bytes) {
  return round(bytes / (1024 * 1024 * 1024), 2);
}

// ---- CPU: sampel 2 snapshot dengan jeda 200ms ----
function cpuSnapshot() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    if (!cpu || !cpu.times) continue;
    const t = cpu.times;
    idle += t.idle || 0;
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
  }
  return { idle, total };
}

function cpuUsage(delayMs = 200) {
  return new Promise((resolve) => {
    const start = cpuSnapshot();
    setTimeout(() => {
      const end = cpuSnapshot();
      const idleDiff = end.idle - start.idle;
      const totalDiff = end.total - start.total;
      const usage = totalDiff > 0 ? (1 - idleDiff / totalDiff) * 100 : 0;
      resolve(round(clamp(usage, 0, 100), 1));
    }, delayMs);
  });
}

// ---- RAM ----
function ramMetrics() {
  const total = os.totalmem();
  const free = os.freemem();
  const used = Math.max(0, total - free);
  return {
    totalMB: bytesToMB(total),
    usedMB: bytesToMB(used),
    freeMB: bytesToMB(free),
    percent: round(pct(used, total), 1),
  };
}

// ---- Disk (fs.statfsSync tersedia di Node modern) ----
function diskMetrics() {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const stat = fs.statfsSync(DISK_PATH);
    const blockSize = Number(stat.bsize) || 0;
    const totalBytes = Number(stat.blocks) * blockSize;
    const freeBytes = Number(stat.bavail || stat.bfree) * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      totalGB: bytesToGB(totalBytes),
      usedGB: bytesToGB(usedBytes),
      freeGB: bytesToGB(freeBytes),
      percent: round(pct(usedBytes, totalBytes), 1),
    };
  } catch (err) {
    console.warn('[HEALTH] gagal baca disk:', err.message);
    return null;
  }
}

// ---- Database ----
function databaseMetrics() {
  let sizeMB = 0;
  try {
    const stat = fs.statSync(DB_PATH);
    sizeMB = bytesToMB(stat.size);
  } catch (err) {
    console.warn('[HEALTH] gagal baca ukuran DB:', err.message);
  }

  let logsRows = 0;
  try {
    logsRows = db.prepare(`SELECT COUNT(*) AS n FROM logs`).get().n || 0;
  } catch (err) {
    console.warn('[HEALTH] gagal hitung logs:', err.message);
  }

  return { sizeMB, logsRows };
}

// ---- Task & error rate 1 jam terakhir ----
function taskMetrics() {
  try {
    const running = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE running = 1`).get().n || 0;
    return { running };
  } catch (err) {
    console.warn('[HEALTH] gagal hitung task:', err.message);
    return { running: 0 };
  }
}

function errorRateMetrics() {
  try {
    const row = db.prepare(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status <> 'success' THEN 1 ELSE 0 END), 0) AS errors
      FROM logs
      WHERE datetime(created_at) >= datetime('now', '-1 hour', 'localtime')
    `).get();

    const total = row.total || 0;
    const errors = row.errors || 0;
    return {
      total,
      errors,
      percent: total > 0 ? round((errors / total) * 100, 1) : 0,
    };
  } catch (err) {
    console.warn('[HEALTH] gagal hitung error rate:', err.message);
    return { total: 0, errors: 0, percent: 0 };
  }
}

function levelFor(value, threshold) {
  if (typeof value !== 'number' || Number.isNaN(value)) return 'healthy';
  if (value >= threshold.critical) return 'critical';
  if (value >= threshold.warning) return 'warning';
  return 'healthy';
}

/**
 * Kumpulkan seluruh metrik server + tentukan status keseluruhan.
 * @returns {Promise<object>}
 */
async function collectHealth() {
  const [cpuPercent, disk] = await Promise.all([
    cpuUsage(200),
    Promise.resolve(diskMetrics()),
  ]);

  const ram = ramMetrics();
  const database = databaseMetrics();
  const tasks = taskMetrics();
  const errorRate = errorRateMetrics();

  const levels = [
    levelFor(cpuPercent, THRESHOLDS.cpu),
    levelFor(ram.percent, THRESHOLDS.ram),
    disk ? levelFor(disk.percent, THRESHOLDS.disk) : 'healthy',
    levelFor(errorRate.percent, THRESHOLDS.error),
  ];

  let status = 'healthy';
  if (levels.includes('critical')) status = 'critical';
  else if (levels.includes('warning')) status = 'warning';

  return {
    success: true,
    status,
    uptime: Math.round(process.uptime()),
    cpu: {
      usage: cpuPercent,
      cores: (os.cpus() || []).length,
      model: (os.cpus()[0] && os.cpus()[0].model) || 'unknown',
    },
    ram,
    disk,
    database,
    tasks,
    errorRate,
    thresholds: THRESHOLDS,
    sampledAt: new Date().toISOString(),
  };
}

// ---- Formatting untuk embed Discord ----
function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}h ${hours}j ${minutes}m`;
  if (hours > 0) return `${hours}j ${minutes}m`;
  return `${minutes}m ${s % 60}s`;
}

function buildAlertEmbed(metrics) {
  const isCritical = metrics.status === 'critical';
  const lines = [
    `> 🖥️ **CPU** : ${metrics.cpu.usage}% (${metrics.cpu.cores} core)`,
    `> 🧠 **RAM** : ${metrics.ram.percent}% — ${metrics.ram.usedMB} / ${metrics.ram.totalMB} MB`,
  ];

  if (metrics.disk) {
    lines.push(`> 💾 **Disk** : ${metrics.disk.percent}% — ${metrics.disk.usedGB} / ${metrics.disk.totalGB} GB`);
  }
  lines.push(`> ⚠️ **Error Rate** : ${metrics.errorRate.percent}% (${metrics.errorRate.errors}/${metrics.errorRate.total} log 1 jam)`);
  lines.push(`> ⏱️ **Uptime** : ${formatDuration(metrics.uptime)}`);
  lines.push(`> 📦 **DB** : ${metrics.database.sizeMB} MB • ${metrics.database.logsRows.toLocaleString('id-ID')} baris log`);

  return {
    title: isCritical ? '🔴 Server Critical' : '🟡 Server Warning',
    color: isCritical ? COLORS.critical : COLORS.warning,
    description: `Beban server melewati batas aman.\n\n${lines.join('\n')}`,
    footer: { text: 'AutoPost Health Monitor' },
    timestamp: new Date().toISOString(),
  };
}

function buildRecoveryEmbed(metrics) {
  return {
    title: '✅ Server Kembali Sehat',
    color: COLORS.healthy,
    description: [
      'Semua metrik kembali di bawah ambang batas.',
      '',
      `> 🖥️ **CPU** : ${metrics.cpu.usage}%`,
      `> 🧠 **RAM** : ${metrics.ram.percent}%`,
      metrics.disk ? `> 💾 **Disk** : ${metrics.disk.percent}%` : null,
      `> ⚠️ **Error Rate** : ${metrics.errorRate.percent}%`,
      `> ⏱️ **Uptime** : ${formatDuration(metrics.uptime)}`,
    ].filter(Boolean).join('\n'),
    footer: { text: 'AutoPost Health Monitor' },
    timestamp: new Date().toISOString(),
  };
}

async function postEmbed(embed) {
  const url = process.env.ADMIN_ALERT_WEBHOOK;
  if (!url) return false; // webhook kosong → cron tetap jalan tanpa alert

  try {
    await axios.post(url, { embeds: [embed] }, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/json' },
    });
    return true;
  } catch (err) {
    const status = err && err.response ? ` (HTTP ${err.response.status})` : '';
    console.warn('[HEALTH] gagal kirim alert Discord:', (err && err.message) || err, status);
    return false;
  }
}

/**
 * Satu siklus evaluasi: ambil metrik, tentukan status, kirim alert bila perlu.
 * Tidak pernah melempar error (aman dipanggil interval).
 * @returns {Promise<object|null>} metrik terakhir
 */
async function evaluateAndAlert() {
  try {
    const metrics = await collectHealth();
    const status = metrics.status;
    const now = Date.now();

    if (status === 'healthy') {
      if (lastStatus && lastStatus !== 'healthy') {
        const sent = await postEmbed(buildRecoveryEmbed(metrics));
        if (sent) console.log('[HEALTH] ✅ Server kembali sehat — notifikasi dikirim');
        lastAlertAt = now;
      }
      lastStatus = 'healthy';
      return metrics;
    }

    // status warning / critical
    const statusChanged = status !== lastStatus;
    const cooldownPassed = now - lastAlertAt >= ALERT_COOLDOWN_MS;

    if (statusChanged || cooldownPassed) {
      const sent = await postEmbed(buildAlertEmbed(metrics));
      if (sent) {
        console.log(`[HEALTH] ⚠️ Alert ${status} dikirim ke webhook admin`);
        lastAlertAt = now;
      }
    }

    lastStatus = status;
    return metrics;
  } catch (err) {
    console.warn('[HEALTH] evaluasi gagal:', err && err.message ? err.message : err);
    return null;
  }
}

/** Jalankan monitor tiap 60 detik (idempotent). */
function startHealthMonitor() {
  if (started) return;
  started = true;

  // evaluasi pertama setelah server siap, tanpa menunggu interval
  const initialTimer = setTimeout(() => { evaluateAndAlert(); }, 5000);
  if (initialTimer.unref) initialTimer.unref();

  const timer = setInterval(() => {
    evaluateAndAlert().catch(err => console.warn('[HEALTH] interval error:', err.message));
  }, CHECK_INTERVAL_MS);

  if (timer.unref) timer.unref(); // jangan menahan event loop saat shutdown

  const webhookReady = !!process.env.ADMIN_ALERT_WEBHOOK;
  console.log(`🏥 Health monitor aktif (60s) — alert webhook: ${webhookReady ? 'ON' : 'OFF'}`);
}

module.exports = {
  collectHealth,
  evaluateAndAlert,
  startHealthMonitor,
  THRESHOLDS,
  COLORS,
};
