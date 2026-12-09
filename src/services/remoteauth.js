const WebSocket = require('ws');
const crypto = require('crypto');
const axios = require('axios');

// Map session: sessionId -> session object
const sessions = new Map();

// QR Discord valid ±2 menit. Dipakai untuk batas percobaan reconnect.
const QR_TTL_MS = 2 * 60 * 1000;
const MAX_RECONNECT = 3;
const RECONNECT_DELAY_MS = 800;
const WS_URL = 'wss://remote-auth-gateway.discord.gg/?v=2';

// Base URL QR: Discord mobile memindai URL ini, bukan string fingerprint mentah.
// (referensi: discord.js-selfbot-v13/src/util/RemoteAuth.js → `https://discord.com/ra/`)
const QR_BASE_URL = 'https://discord.com/ra/';

// X-Super-Properties untuk tukar ticket → token via HTTP (langkah setelah scan).
const SUPER_PROPERTIES = Buffer.from(JSON.stringify({
  os: 'Windows', browser: 'Chrome', device: '', system_locale: 'en-US',
  browser_version: '120.0.0.0', os_version: '10', release_channel: 'stable',
  client_build_number: 240000
})).toString('base64');

// ⚠️ 'Origin' TIDAK boleh ada di sini. Kalau diletakkan di dalam `headers`,
// gateway Discord kadang mengabaikannya → close code 4002 "Handshake Error".
// Origin wajib jadi TOP-LEVEL option di constructor WebSocket (lihat openSocket).
const WS_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache'
};

// Bersihkan session lama (> 5 menit)
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.createdAt > 5 * 60 * 1000) {
      s.intentionalClose = true;
      if (s.ws && s.ws.readyState === WebSocket.OPEN) {
        try { s.ws.close(); } catch { /* ignore */ }
      }
      sessions.delete(id);
    }
  }
}, 60 * 1000);

/**
 * Mulai sesi remote auth.
 * Resolve saat QR pertama siap ({ sessionId, fingerprint }).
 * Kalau WebSocket putus setelah QR tampil, sesi TIDAK langsung dianggap
 * cancelled — socket dicoba disambung ulang (maks 3x) dan fingerprint baru
 * diekspos lewat getSession() supaya frontend bisa mengganti gambar QR.
 */
async function startSession() {
  return new Promise((resolve, reject) => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const pubB64 = publicKey
      .replace('-----BEGIN PUBLIC KEY-----', '')
      .replace('-----END PUBLIC KEY-----', '')
      .replace(/\s/g, '');

    const sessionId = crypto.randomUUID();

    const session = {
      sessionId,
      state: 'connecting',   // connecting | waiting_scan | scanned | authorizing | done | cancelled | reconnecting | disconnected | error
      fingerprint: null,
      userInfo: null,
      token: null,
      saved: false,
      error: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + QR_TTL_MS,
      reconnects: 0,
      generation: 0,          // naik tiap fingerprint baru (QR berganti)
      intentionalClose: false,
      closeInfo: null,
      ws: null
    };
    sessions.set(sessionId, session);

    console.log(`[SCAN] sesi dibuat ${sessionId}`);

    let resolved = false;

    // Resolve / reject hanya sekali
    const settle = (fn, arg) => {
      if (resolved) return;
      resolved = true;
      fn(arg);
    };

    const decrypt = (b64) => crypto.privateDecrypt({
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256'
    }, Buffer.from(b64, 'base64'));

    const openSocket = () => {
      // `origin` di top-level option (bukan di headers) — ini kunci agar
      // handshake ke remote-auth-gateway tidak ditolak dengan 4002.
      const ws = new WebSocket(WS_URL, { origin: 'https://discord.com', headers: WS_HEADERS });
      session.ws = ws;
      let heartbeatInterval = null;

      ws.on('open', () => {
        console.log(`[SCAN] ws terbuka (${sessionId}) attempt=${session.reconnects}`);
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          switch (msg.op) {
            case 'hello': {
              // ⚠️ msg.heartbeat_interval bisa undefined → setInterval(fn, 0)
              // akan spam ping tiap tick dan Discord menutup socket (4002).
              const beatMs = msg.heartbeat_interval || 41250;
              console.log(`[SCAN] heartbeat interval: ${beatMs}ms`);

              if (msg.timeout_ms) session.expiresAt = Date.now() + msg.timeout_ms;

              heartbeatInterval = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'heartbeat' }));
              }, beatMs);
              ws.send(JSON.stringify({ op: 'init', encoded_public_key: pubB64 }));
              break;
            }

            case 'nonce_proof': {
              const nonce = decrypt(msg.encrypted_nonce);

              // ⭐ ROOT CAUSE 4002 "Handshake Error":
              // payload wajib { op:'nonce_proof', proof: base64url(sha256(nonce)) }.
              // Sebelumnya dikirim { nonce: base64(nonce) } → gateway menutup socket
              // ~1 detik kemudian, tepat setelah QR tampil.
              const proof = crypto.createHash('sha256')
                .update(nonce)
                .digest()
                .toString('base64')
                .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

              ws.send(JSON.stringify({ op: 'nonce_proof', proof }));

              // Nilai sementara. Fingerprint RESMI untuk QR dikirim server pada
              // 'pending_remote_init' (tidak sama dengan hash nonce).
              session.fingerprint = QR_BASE_URL + proof;
              session.state = 'waiting_scan';
              console.log('[SCAN] handshake ok, waiting_scan');
              session.generation += 1;
              console.log(`[SCAN] QR siap (gen ${session.generation}) untuk ${sessionId}`);

              // Jaring aman kalau server tidak mengirim pending_remote_init.
              setTimeout(() => settle(resolve, { sessionId, fingerprint: session.fingerprint }), 2000);
              break;
            }

            case 'pending_remote_init': {
              // Discord mengirim fingerprint QR di sini (bukan turunan nonce).
              if (msg.fingerprint) {
                session.fingerprint = QR_BASE_URL + msg.fingerprint;
                session.generation += 1;
                console.log(`[SCAN] fingerprint resmi dari Discord (gen ${session.generation})`);
              }
              session.state = 'waiting_scan';
              settle(resolve, { sessionId, fingerprint: session.fingerprint });
              break;
            }

            case 'pending_remote_user': {
              const userId = decrypt(msg.encrypted_user_id).toString('utf-8');
              session.userInfo = { id: userId, discriminator: msg.discriminator };
              session.state = 'scanned';
              console.log(`[SCAN] ter-scan oleh user ${userId} (${sessionId})`);
              break;
            }

            case 'pending_ticket': {
              const ticket = decrypt(msg.encrypted_user_payload);
              ws.send(JSON.stringify({ op: 'pending_ticket', ticket: ticket.toString('base64') }));
              session.state = 'authorizing';
              break;
            }

            case 'pending_login': {
              session.state = 'authorizing';

              // v2: setelah scan, token diambil lewat HTTP memakai `ticket`
              // (tidak lagi dikirim sebagai op 'finish' di dalam socket).
              const ticketLogin = msg.ticket;
              if (ticketLogin) {
                (async () => {
                  try {
                    const res = await axios.post(
                      'https://discord.com/api/v9/users/@me/remote-auth/login',
                      { ticket: ticketLogin },
                      {
                        headers: {
                          'Accept': '*/*',
                          'Accept-Language': 'en-US',
                          'Content-Type': 'application/json',
                          'User-Agent': WS_HEADERS['User-Agent'],
                          'X-Super-Properties': SUPER_PROPERTIES,
                          'X-Discord-Locale': 'en-US',
                          'X-Debug-Options': 'bugReporterEnabled',
                          'Origin': 'https://discord.com',
                          'Referer': 'https://discord.com/channels/@me'
                        },
                        timeout: 15000
                      }
                    );

                    if (res.data && res.data.encrypted_token) {
                      session.token = decrypt(res.data.encrypted_token).toString('utf-8');
                      session.state = 'done';
                      session.intentionalClose = true;
                      if (heartbeatInterval) clearInterval(heartbeatInterval);
                      try { ws.close(); } catch { /* ignore */ }
                      console.log(`[SCAN] token diperoleh via HTTP (${sessionId})`);
                    } else {
                      console.error('[SCAN] respons token kosong:', JSON.stringify(res.data));
                    }
                  } catch (err) {
                    console.error('[SCAN] gagal tukar ticket → token:', err.response?.data || err.message);
                  }
                })();
              }
              break;
            }

            case 'finish': {
              const token = decrypt(msg.encrypted_token).toString('utf-8');
              session.token = token;
              session.state = 'done';
              session.intentionalClose = true;
              if (heartbeatInterval) clearInterval(heartbeatInterval);
              try { ws.close(); } catch { /* ignore */ }
              console.log(`[SCAN] selesai, token diterima (${sessionId})`);
              break;
            }

            case 'cancel':
              // Discord membatalkan (QR expired / ditolak user) → jangan reconnect
              session.state = 'cancelled';
              session.intentionalClose = true;
              if (heartbeatInterval) clearInterval(heartbeatInterval);
              try { ws.close(); } catch { /* ignore */ }
              console.log(`[SCAN] dibatalkan oleh Discord (${sessionId})`);
              break;

            default:
              break;
          }
        } catch (err) {
          console.error('[SCAN] Parse error:', err.message);
        }
      });

      ws.on('error', (err) => {
        session.error = err.message;
        console.error(`[SCAN] ws error (${sessionId}):`, err.message);
        // Jangan langsung matikan sesi; biarkan handler 'close' yang memutuskan reconnect.
        settle(reject, err);
      });

      ws.on('close', (code, reasonBuf) => {
        if (heartbeatInterval) clearInterval(heartbeatInterval);

        const reason = reasonBuf ? reasonBuf.toString() : '';
        session.closeInfo = { code, reason };
        console.warn(`[SCAN] ws close code=${code} reason="${reason}" state=${session.state} reconnect=${session.reconnects} (${sessionId})`);

        // Selesai / dibatalkan secara sengaja → tidak perlu apa-apa
        if (session.state === 'done' || session.state === 'cancelled' || session.intentionalClose) return;

        // ⭐ FIX BUG #4: dulu setiap close saat waiting_scan langsung jadi 'cancelled',
        // sehingga QR hilang setelah ±1 detik. Sekarang: coba sambung ulang dulu.
        const masihAdaWaktu = Date.now() < session.expiresAt;
        if (session.reconnects < MAX_RECONNECT && masihAdaWaktu) {
          session.reconnects += 1;
          session.state = 'reconnecting';
          console.log(`[SCAN] reconnect ${session.reconnects}/${MAX_RECONNECT} dalam ${RECONNECT_DELAY_MS}ms (${sessionId})`);
          setTimeout(() => {
            if (sessions.has(sessionId) && !session.intentionalClose) openSocket();
          }, RECONNECT_DELAY_MS);
          return;
        }

        // Habis percobaan / waktu → beri tahu frontend apa adanya
        session.state = session.token ? 'done' : 'disconnected';
        session.error = session.error || (masihAdaWaktu ? 'Koneksi ke Discord terputus' : 'QR kadaluarsa');
        settle(reject, new Error(session.error));
      });
    };

    openSocket();

    // Timeout 2 menit untuk QR pertama
    setTimeout(() => {
      settle(reject, new Error('Timeout menunggu QR'));
    }, QR_TTL_MS);
  });
}

function getSession(sessionId) {
  return sessions.get(sessionId) || null;
}

function cancelSession(sessionId) {
  const s = sessions.get(sessionId);
  if (s) {
    s.state = 'cancelled';
    s.intentionalClose = true;
    if (s.ws && s.ws.readyState === WebSocket.OPEN) {
      try { s.ws.close(); } catch { /* ignore */ }
    }
  }
  sessions.delete(sessionId);
  console.log(`[SCAN] sesi dibatalkan user (${sessionId})`);
}

module.exports = { startSession, getSession, cancelSession, sessions, QR_TTL_MS };

