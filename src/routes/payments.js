const express = require('express');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const Tesseract = require('tesseract.js');
const db = require('../db/database');
const { generateDynamicQRIS } = require('../utils/qris');

const router = express.Router();

// Setup upload bukti transfer
const uploadDir = path.join(__dirname, '..', '..', 'data', 'proofs');
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const unique = crypto.randomUUID();
      cb(null, `${unique}${path.extname(file.originalname)}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024 }, // maks 5MB
  fileFilter: (req, file, cb) => {
    const ok = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Hanya gambar yang diizinkan'), ok);
  }
});

// Pastikan folder upload & cache model OCR ada (data/ di-git-ignore)
const fs = require('fs');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const tessdataDir = path.join(__dirname, '..', '..', 'data', 'tessdata');
if (!fs.existsSync(tessdataDir)) fs.mkdirSync(tessdataDir, { recursive: true });

const { listPlans, getPlan, DEFAULT_PLAN_ID, planLabel } = require('../config/plans');
const membershipService = require('../services/membership');

// ===== QRIS & OCR HELPERS =====

/**
 * Buat QRIS dinamis (nominal terisi) lalu render jadi data URL PNG.
 * Kalau payload belum diset / gagal, order tetap jalan tanpa gambar QR
 * (frontend menampilkan teks QRIS statis sebagai fallback).
 */
async function buildQris(amount) {
  try {
    const staticPayload = process.env.QRIS_STATIC_PAYLOAD;
    if (!staticPayload) return { qrDataUrl: null, qrisPayload: null };

    const qrisPayload = generateDynamicQRIS(staticPayload, amount);
    const qrDataUrl = await QRCode.toDataURL(qrisPayload, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 420,
    });
    return { qrDataUrl, qrisPayload };
  } catch (err) {
    console.error('[QRIS] gagal membuat QR dinamis:', err.message);
    return { qrDataUrl: null, qrisPayload: null };
  }
}

/** Nominal unik = harga paket + 3 digit acak (100-999). */
function uniqueNominal(basePrice) {
  return Math.round(Number(basePrice) || 0) + crypto.randomInt(100, 1000);
}

/**
 * Cek apakah nominal masih sesuai harga plan saat ini.
 * Rentang nominal unik yang sah: harga + 100 s/d harga + 999.
 * Dipakai untuk mendeteksi order pending lama yang harganya sudah berubah.
 */
function isPlanNominal(nominal, plan) {
  const n = Number(nominal);
  const base = Number(plan && plan.price);
  if (!Number.isFinite(n) || n <= 0 || !Number.isFinite(base) || base <= 0) return false;
  return n >= base + 100 && n <= base + 999;
}

/**
 * Pastikan order pending memakai nominal unik dari harga plan saat ini.
 * Kalau nominal lama (harga lama / belum punya nominal unik), nominal baru
 * dibuat dan disimpan ke memberships + payments. Mengembalikan nominal final.
 */
function syncPendingNominal(orderId, plan, amount) {
  const current = Number(amount);
  if (!plan || !(Number(plan.price) > 0) || isPlanNominal(current, plan)) return current;

  const nominal = uniqueNominal(plan.price);
  db.transaction(() => {
    db.prepare(`UPDATE memberships SET amount = ? WHERE order_id = ?`).run(nominal, orderId);
    db.prepare(`UPDATE payments SET gross_amount = ?, nominal_unik = ? WHERE order_id = ?`)
      .run(nominal, nominal, orderId);
  })();
  console.log(`[PAYMENT] nominal order ${orderId} disesuaikan ke plan ${plan.id}: Rp ${nominal}`);
  return nominal;
}

/**
 * Cari nominal di teks hasil OCR.
 * OCR sering menulis "1.047" / "1,047" / "1 047" / "1047", jadi pemisah
 * ribuan diabaikan. Toleransi default ±100 rupiah untuk menutup salah baca
 * digit. Angka yang panjang digitnya jauh berbeda (mis. 11.047 vs 1.047)
 * tidak dianggap cocok supaya nominal tidak salah pasang.
 */
function matchNominal(text, nominal, tolerance = 100) {
  const target = Math.round(Number(nominal));
  if (!Number.isFinite(target) || target <= 0) return false;

  // Buang pemisah ribuan: titik, koma, atau spasi yang diikuti tepat 3 digit.
  const normalized = String(text || '')
    .replace(/(\d)[.,\s](?=\d{3}(?:\D|$))/g, '$1');
  const candidates = (normalized.match(/\d+/g) || [])
    .map(v => parseInt(v, 10))
    .filter(n => Number.isFinite(n) && n > 0);

  const targetDigits = String(target).length;
  return candidates.some(n => {
    if (Math.abs(String(n).length - targetDigits) > 1) return false;
    return Math.abs(n - target) <= tolerance;
  });
}

// ===== USER ENDPOINTS =====

// Info paket (3 pilihan) + QRIS statis (untuk halaman upgrade)
router.get('/info', (req, res) => {
  const plans = listPlans();
  const defaultPlan = getPlan(DEFAULT_PLAN_ID);

  res.json({
    success: true,
    // field lama tetap dikirim supaya frontend versi lama tidak rusak
    price: defaultPlan.price,
    duration: defaultPlan.label,
    qrisText: process.env.QRIS_STATIC_TEXT || 'Hubungi admin',
    // data baru: 3 paket + status trial user
    plans,
    defaultPlan: DEFAULT_PLAN_ID,
    trialUsed: !!(req.user && req.user.trial_used),
  });
});

// Buat order baru — HANYA dipanggil saat user klik tombol "Buat Pesanan" (Fitur A).
// Idempotent: kalau masih ada order pending, order itu yang dipakai lagi
// (mencegah duplikat saat tombol diklik 2x atau halaman dibuka ulang).
// Nominal = harga paket + 3 digit unik (supaya transfer antar user bisa
// dibedakan & dicocokkan OCR). QRIS dinamis dirender sebagai data URL.
router.post('/order', async (req, res) => {
  const userId = req.session.user.id;
  const planId = req.body && req.body.plan ? req.body.plan : DEFAULT_PLAN_ID;
  const plan = getPlan(planId);

  if (!plan) {
    return res.status(400).json({ error: `Paket tidak dikenal: ${planId}` });
  }

  const pending = db.prepare(
    `SELECT m.order_id, m.amount, m.plan, p.nominal_unik
     FROM memberships m LEFT JOIN payments p ON p.order_id = m.order_id
     WHERE m.user_id = ? AND m.status = 'pending' AND m.plan != 'rental'
     ORDER BY m.id DESC LIMIT 1`
  ).get(userId);

  try {
    // Paket sama & masih pending → pakai order lama. Nominal dihitung ulang
    // kalau order itu masih memakai harga lama / belum punya nominal unik.
    if (pending && pending.plan === plan.id) {
      // Order lama (sebelum fitur nominal unik / sebelum harga berubah) bisa
      // belum punya nominal_unik atau masih memakai harga lama. Hitung ulang
      // supaya nominal QRIS selalu sesuai harga plan saat ini.
      const nominal = syncPendingNominal(
        pending.order_id, plan,
        pending.nominal_unik != null ? pending.nominal_unik : pending.amount
      );
      const qr = await buildQris(nominal);
      return res.json({
        success: true, orderId: pending.order_id, amount: nominal, nominalUnik: nominal,
        plan: plan.id, planLabel: plan.label, days: plan.days, reused: true,
        qrDataUrl: qr.qrDataUrl,
      });
    }

    // Paket diganti sebelum dibayar → order sama, nominal unik baru.
    if (pending) {
      const nominal = uniqueNominal(plan.price);
      db.transaction(() => {
        db.prepare(`UPDATE memberships SET plan = ?, amount = ? WHERE order_id = ?`)
          .run(plan.id, nominal, pending.order_id);
        db.prepare(`UPDATE payments SET gross_amount = ?, nominal_unik = ? WHERE order_id = ?`)
          .run(nominal, nominal, pending.order_id);
      })();
      console.log(`[PAYMENT] order ${pending.order_id} ganti paket → ${plan.id} (Rp ${nominal})`);
      const qr = await buildQris(nominal);
      return res.json({
        success: true, orderId: pending.order_id, amount: nominal, nominalUnik: nominal,
        plan: plan.id, planLabel: plan.label, days: plan.days, reused: true, planChanged: true,
        qrDataUrl: qr.qrDataUrl,
      });
    }

    const nominal = uniqueNominal(plan.price);
    const orderId = `MEM-${userId}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

    db.transaction(() => {
      const result = db.prepare(
        `INSERT INTO memberships (user_id, order_id, plan, amount, status, payment_method)
         VALUES (?, ?, ?, ?, 'pending', 'qris_manual')`
      ).run(userId, orderId, plan.id, nominal);

      db.prepare(
        `INSERT INTO payments (membership_id, order_id, gross_amount, nominal_unik, status)
         VALUES (?, ?, ?, ?, 'pending')`
      ).run(result.lastInsertRowid, orderId, nominal, nominal);
    })();

    console.log(`[PAYMENT] order baru dibuat: ${orderId} (user ${userId}, ${plan.id}, Rp ${nominal})`);
    const qr = await buildQris(nominal);
    res.json({
      success: true, orderId, amount: nominal, nominalUnik: nominal,
      plan: plan.id, planLabel: plan.label, days: plan.days, reused: false,
      qrDataUrl: qr.qrDataUrl,
    });
  } catch (err) {
    console.error('[PAYMENT] gagal buat order:', err.message);
    res.status(500).json({ error: 'Gagal membuat pesanan: ' + err.message });
  }
});

// Upload bukti transfer untuk order tertentu.
// Setelah disimpan, gambar dipindai OCR. Kalau nominal di bukti cocok dengan
// nominal order (±100), membership langsung diaktifkan (auto-approve) dan
// receiptData dikirim untuk ditampilkan sebagai nota.
router.post('/upload/:orderId', upload.single('proof'), async (req, res) => {
  const userId = req.session.user.id;
  const { orderId } = req.params;

  if (!req.file) return res.status(400).json({ error: 'Bukti transfer wajib diupload' });

  const membership = db.prepare(
    `SELECT m.* FROM memberships m WHERE m.order_id = ? AND m.user_id = ?`
  ).get(orderId, userId);

  if (!membership) return res.status(404).json({ error: 'Order tidak ditemukan' });
  if (membership.status !== 'pending') return res.status(400).json({ error: 'Order sudah diproses' });

  const payment = db.prepare(
    `SELECT nominal_unik, gross_amount FROM payments WHERE order_id = ?`
  ).get(orderId);
  const nominal = Number(payment && payment.nominal_unik != null ? payment.nominal_unik : membership.amount);

  db.prepare(`UPDATE payments SET proof_path = ? WHERE order_id = ?`)
    .run(req.file.filename, orderId);

  // OCR — error (gambar buram / model gagal diunduh) tidak boleh membuat upload gagal.
  let autoApproved = false;
  try {
    const ocr = await Tesseract.recognize(req.file.path, 'ind+eng', { cachePath: tessdataDir });
    const text = (ocr && ocr.data && ocr.data.text) || '';
    if (text) autoApproved = matchNominal(text, nominal);
    console.log(`[OCR] order ${orderId}: nominal ${nominal} → ${autoApproved ? 'COCOK (auto-approve)' : 'tidak cocok'}`);
  } catch (err) {
    console.error('[OCR] gagal memindai bukti:', err.message);
  }

  if (autoApproved) {
    const result = membershipService.activateMembership(orderId, 'system-ocr', 'ocr_auto_approve');
    if (result.success) {
      const payRow = db.prepare(`SELECT paid_at FROM payments WHERE order_id = ?`).get(orderId);
      return res.json({
        success: true,
        autoApproved: true,
        receiptData: {
          order_id: orderId,
          amount: nominal,
          planLabel: planLabel(membership.plan),
          paid_at: (payRow && payRow.paid_at) || new Date().toISOString(),
          status: 'paid',
        },
      });
    }
    console.warn('[OCR] nominal cocok tapi aktivasi gagal:', result.error);
  }

  res.json({ success: true, autoApproved: false, message: 'Bukti terkirim, menunggu approve admin' });
});

// Riwayat order user ini
router.get('/my', (req, res) => {
  const orders = db.prepare(
    `SELECT m.order_id, m.plan, m.amount, m.status, m.created_at,
            p.proof_path, p.nominal_unik, p.paid_at
     FROM memberships m LEFT JOIN payments p ON p.order_id = m.order_id
     WHERE m.user_id = ? ORDER BY m.created_at DESC`
  ).all(req.session.user.id);

  res.json({
    success: true,
    orders: orders.map(o => {
      let amount = Number(o.nominal_unik != null ? o.nominal_unik : o.amount);
      // Order pending lama ikut disesuaikan dengan harga plan terbaru.
      if (o.status === 'pending') {
        amount = syncPendingNominal(o.order_id, getPlan(o.plan), amount);
      }
      return {
        ...o,
        amount,
        nominal_unik: o.status === 'pending' ? amount : o.nominal_unik,
        planLabel: planLabel(o.plan),
      };
    }),
  });
});

// Detail satu order — dipakai frontend untuk me-refresh QR pembayaran dan
// menampilkan nota (receipt) dari riwayat order.
router.get('/order/:orderId', async (req, res) => {
  const userId = req.session.user.id;
  const { orderId } = req.params;

  const row = db.prepare(
    `SELECT m.order_id, m.plan, m.amount, m.status, m.created_at, m.expires_at,
            p.nominal_unik, p.gross_amount, p.paid_at
     FROM memberships m LEFT JOIN payments p ON p.order_id = m.order_id
     WHERE m.order_id = ? AND m.user_id = ?`
  ).get(orderId, userId);

  if (!row) return res.status(404).json({ error: 'Order tidak ditemukan' });

  let amount = Number(row.nominal_unik != null ? row.nominal_unik : row.gross_amount);
  let qrDataUrl = null;
  if (row.status === 'pending') {
    // Order lama tanpa nominal unik / nominal dari harga lama: hitung ulang
    // dari harga plans.js + 3 digit unik, lalu simpan supaya QRIS dan nominal
    // yang tampil selalu sinkron dengan kartu paket terbaru.
    amount = syncPendingNominal(orderId, getPlan(row.plan), amount);
    const qr = await buildQris(amount);
    qrDataUrl = qr.qrDataUrl;
  }

  const receiptData = row.status === 'paid'
    ? {
        order_id: row.order_id,
        amount,
        planLabel: planLabel(row.plan),
        paid_at: row.paid_at || row.expires_at || new Date().toISOString(),
        status: 'paid',
      }
    : null;

  res.json({
    success: true,
    order: {
      order_id: row.order_id,
      plan: row.plan,
      planLabel: planLabel(row.plan),
      amount,
      nominalUnik: row.status === 'pending' || row.nominal_unik != null
        ? amount
        : null,
      status: row.status,
      created_at: row.created_at,
      paid_at: row.paid_at,
    },
    qrDataUrl,
    receiptData,
  });
});

// ===== ADMIN ENDPOINTS =====

// List semua pending payment (untuk panel admin)
router.get('/admin/pending', (req, res) => {
  const rows = db.prepare(
    `SELECT p.id, p.order_id, p.proof_path, p.gross_amount, p.status, p.created_at,
            m.plan, u.username, u.discord_id
     FROM payments p
     JOIN memberships m ON m.order_id = p.order_id
     JOIN users u ON u.discord_id = m.user_id
     WHERE p.status = 'pending'
     ORDER BY p.created_at ASC`
  ).all();
  res.json({
    success: true,
    payments: rows.map(r => ({ ...r, planLabel: planLabel(r.plan) })),
  });
});

// Approve payment → aktivasi membership (durasi mengikuti plan, dengan EXTEND)
router.post('/admin/approve/:orderId', (req, res) => {
  const adminId = req.session.user.id;
  const { orderId } = req.params;

  const result = membershipService.activateMembership(orderId, adminId, 'membership_approve');
  if (!result.success) {
    return res.status(result.status || 500).json({ error: result.error });
  }
  res.json({ success: true, message: result.message, days: result.days, expiresAt: result.expiresAt });
});

// Reject payment
router.post('/admin/reject/:orderId', (req, res) => {
  const adminId = req.session.user.id;
  const { orderId } = req.params;

  const membership = db.prepare(`SELECT * FROM memberships WHERE order_id = ?`).get(orderId);
  if (!membership) return res.status(404).json({ error: 'Order tidak ditemukan' });

  db.transaction(() => {
    db.prepare(`UPDATE memberships SET status = 'rejected' WHERE order_id = ?`).run(orderId);
    db.prepare(`UPDATE payments SET status = 'rejected' WHERE order_id = ?`).run(orderId);
    db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
                VALUES (?, ?, ?, ?, ?)`)
      .run(adminId, 'membership_reject', 'user', membership.user_id, JSON.stringify({ orderId }));
  })();

  // Order rental yang ditolak → stoknya kembali tersedia untuk user lain.
  membershipService.releaseRentalOrder(orderId);

  res.json({ success: true, message: 'Order ditolak' });
});

module.exports = router;
// Diekspos untuk unit test helper OCR (tidak mengubah perilaku router).
module.exports.matchNominal = matchNominal;