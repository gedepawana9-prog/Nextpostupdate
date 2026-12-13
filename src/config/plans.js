require('dotenv').config();

// =========================================================================
// Paket membership AutoPost
// -------------------------------------------------------------------------
// Harga dibaca dari .env supaya bisa diubah tanpa menyentuh kode:
//   PRICE_1M / PRICE_2M / PRICE_3M
// `id` inilah yang disimpan di kolom memberships.plan dan dipakai untuk
// menghitung durasi aktivasi (30 / 60 / 90 hari).
// =========================================================================

function num(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const PLANS = {
  '1_month': {
    id: '1_month',
    label: '1 Bulan',
    days: 30,
    price: num(process.env.PRICE_1M, 15000),
  },
  '2_months': {
    id: '2_months',
    label: '2 Bulan',
    days: 60,
    price: num(process.env.PRICE_2M, 25000),
  },
  '3_months': {
    id: '3_months',
    label: '3 Bulan',
    days: 90,
    price: num(process.env.PRICE_3M, 35000),
  },
};

// Tampilkan harga efektif saat startup. Kalau angka di sini berbeda dari
// halaman Upgrade, berarti ada environment variable PRICE_* dari terminal /
// panel hosting yang menimpa nilai di .env.
console.log(
  '[PLAN] Harga membership aktif: ' +
  Object.values(PLANS)
    .map(p => `${p.label}=Rp${p.price.toLocaleString('id-ID')}`)
    .join(' | ')
);

// Paket trial TIDAK dijual di halaman upgrade — hanya diberikan admin (1 hari,
// sekali per akun Discord). Tetap didaftarkan supaya durasinya bisa dihitung
// lewat planDays() ketika order trial di-approve.
const TRIAL_PLAN = { id: 'trial', label: 'Trial 1 Hari', days: 1, price: 0 };

// Paket rental (sewa bot) — juga tidak muncul di daftar paket upgrade karena
// dibeli lewat menu Accounts → "Rent Account". Harga dasar dibaca dari .env
// (RENTAL_PRICE); nominal order ditambah 3 digit unik di routes/rentals.js.
const RENTAL_PLAN = {
  id: 'rental',
  label: 'Rental 30 Hari',
  days: 30,
  price: num(process.env.RENTAL_PRICE, 10000),
};

const DEFAULT_PLAN_ID = '1_month';

// Terima ID panjang ('1_month') maupun singkat ('1m') dari frontend.
const ALIASES = {
  '1m': '1_month',
  '2m': '2_months',
  '3m': '3_months',
  monthly: '1_month',
  '1_month': '1_month',
  '2_months': '2_months',
  '3_months': '3_months',
  trial: 'trial',
  rental: 'rental',
};

function getPlan(planId) {
  const key = ALIASES[String(planId || '').trim().toLowerCase()];
  if (!key) return null;
  if (key === 'trial') return TRIAL_PLAN;
  if (key === 'rental') return RENTAL_PLAN;
  return PLANS[key] || null;
}

function listPlans() {
  return Object.values(PLANS).map(p => ({ ...p, duration: `${p.days} hari` }));
}

/** Durasi hari untuk sebuah plan; default 30 hari kalau plan tidak dikenal. */
function planDays(planId) {
  const plan = getPlan(planId);
  return plan ? plan.days : PLANS[DEFAULT_PLAN_ID].days;
}

/** Label tampilan untuk sebuah plan (dipakai riwayat order & admin). */
function planLabel(planId) {
  const plan = getPlan(planId);
  return plan ? plan.label : String(planId || '-');
}

module.exports = {
  PLANS,
  TRIAL_PLAN,
  RENTAL_PLAN,
  DEFAULT_PLAN_ID,
  getPlan,
  listPlans,
  planDays,
  planLabel,
};
