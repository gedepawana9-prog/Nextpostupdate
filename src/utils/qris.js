/* =========================================================================
   QRIS Dinamis (EMVCo TLV)
   -------------------------------------------------------------------------
   Payload QRIS statis dari merchant (mis. GoPay/OVO/NextPost) tidak punya
   nominal. Supaya pembayaran bisa dicocokkan otomatis (OCR), kita sisipkan
   tag `54` (Transaction Amount) tepat sebelum tag `58` (Country Code), lalu
   hitung ulang CRC16.

   Format CRC yang dipakai QRIS: CRC-16/CCITT-FALSE
     - poly  : 0x1021
     - init  : 0xFFFF
     - refin : false
     - refout: false
     - xorout: 0x0000
   ========================================================================= */

/**
 * Hitung CRC16/CCITT-FALSE dari sebuah string.
 * @param {string} str
 * @returns {string} 4 karakter hex uppercase (mis. "0735")
 */
function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * Parse payload EMVCo menjadi daftar TLV.
 * @param {string} str
 * @returns {{tag:string, value:string, raw:string}[]}
 */
function parseTLV(str) {
  const out = [];
  let i = 0;
  while (i + 4 <= str.length) {
    const tag = str.slice(i, i + 2);
    const len = parseInt(str.slice(i + 2, i + 4), 10);
    if (!Number.isInteger(len) || i + 4 + len > str.length) break;
    const value = str.slice(i + 4, i + 4 + len);
    out.push({ tag, value, raw: str.slice(i, i + 4 + len) });
    i += 4 + len;
  }
  return out;
}

/**
 * Ubah payload QRIS statis menjadi QRIS dinamis dengan nominal tertentu.
 *
 * Langkah:
 *  1. Buang tag `63` (CRC lama) dan tag `54` lama bila ada.
 *  2. Sisipkan `54` + panjang(2) + nominal sebelum tag `58`.
 *  3. Tambahkan `6304` lalu hitung ulang CRC16.
 *
 * Contoh: nominal 25047 → `540525047`.
 *
 * @param {string} staticPayload payload QRIS statis
 * @param {number|string} amount nominal (Rupiah, integer)
 * @returns {string} payload QRIS dinamis lengkap dengan CRC
 */
function generateDynamicQRIS(staticPayload, amount) {
  const payload = String(staticPayload || '').trim();
  if (!payload) throw new Error('QRIS_STATIC_PAYLOAD kosong');

  const amt = Math.round(Number(amount));
  if (!Number.isFinite(amt) || amt <= 0) throw new Error('Nominal tidak valid');

  const items = parseTLV(payload).filter(it => it.tag !== '63' && it.tag !== '54');
  if (!items.some(it => it.tag === '58')) {
    throw new Error('Payload QRIS tidak valid: tag 58 tidak ditemukan');
  }

  const amtStr = String(amt);
  const tag54 = { tag: '54', value: amtStr, raw: '54' + String(amtStr.length).padStart(2, '0') + amtStr };

  const rebuilt = [];
  let inserted = false;
  for (const it of items) {
    if (it.tag === '58' && !inserted) {
      rebuilt.push(tag54);
      inserted = true;
    }
    rebuilt.push(it);
  }
  if (!inserted) rebuilt.push(tag54);

  const body = rebuilt.map(it => it.raw).join('') + '6304';
  return body + crc16(body);
}

module.exports = { crc16, parseTLV, generateDynamicQRIS };
