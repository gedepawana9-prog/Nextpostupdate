/* =========================================================================
   AutoPost Dashboard — public/app.js
   -------------------------------------------------------------------------
   Prinsip yang dipakai supaya dashboard tidak pernah "freeze":
   1. $()  : satu pintu untuk getElementById, null-safe (tidak throw).
   2. on() : pasang handler hanya kalau elemennya ada (tidak menghentikan init).
   3. Event delegation untuk semua list yang di-render ulang
      (config cards, accounts, admin tables, chat) → handler tidak pernah hilang.
   4. Setiap render/poll punya try/catch + in-flight guard (tidak saling tabrak).
   ========================================================================= */

// ================= STATE =================
let accounts = [];
let currentUser = null;
let editingTask = null;
let channelMap = {};          // { "label channel": channelId }
let currentConvId = null;
let chatPollTimer = null;
let pendingLogin = null;      // { email, password, ticket }
let scanPollTimer = null;
let scanSessionId = null;
let scanGeneration = 0;       // naik kalau QR diganti Discord (reconnect)

// In-flight guards: cegah render bertumpuk dari setInterval + klik menu
const loading = { dashboard: false, logs: false, accounts: false, upgrade: false, admin: false, chat: false };

// ================= HELPERS =================
function $(id) { return document.getElementById(id); }

function on(id, handler, event = 'click') {
  const el = $(id);
  if (!el) { console.warn(`[INIT] elemen #${id} tidak ditemukan — handler dilewati`); return null; }
  // ⚠️ Harus 'onclick'/'onchange' dst — bukan 'click' (itu nama method, bukan handler)
  const prop = event.startsWith('on') ? event : 'on' + event;
  el[prop] = handler;
  return el;
}

function onAll(selector, handler, event = 'click') {
  const prop = event.startsWith('on') ? event : 'on' + event;
  document.querySelectorAll(selector).forEach(el => { el[prop] = handler; });
}

/** Jalankan satu blok init; error di dalamnya tidak menghentikan blok lain. */
function section(label, fn) {
  try { fn(); }
  catch (err) { console.error(`[INIT:${label}]`, err); }
}

/** Bungkus fungsi async supaya error tidak jadi unhandled rejection. */
function guard(label, fn) {
  return async (...args) => {
    try { return await fn(...args); }
    catch (err) { console.error(`[${label}]`, err); }
  };
}

function setBusy(el, busy, labelWhenBusy = '⏳ Memproses...') {
  if (!el) return;
  if (busy) {
    el.dataset.label = el.dataset.label || el.textContent;
    el.disabled = true;
    el.classList.add('is-busy');
    el.textContent = labelWhenBusy;
  } else {
    el.disabled = false;
    el.classList.remove('is-busy');
    if (el.dataset.label) el.textContent = el.dataset.label;
  }
}

function setStatus(id, text, type = 'error') {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = text ? `error-msg ${type}` : 'error-msg';
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ================= BOOT =================
document.addEventListener('DOMContentLoaded', async () => {
  try {
    await checkAuth();

    if (!currentUser) {
      const landing = $('landingView');
      if (landing) landing.classList.remove('hidden');
      loadLandingStats();
      setInterval(loadLandingStats, 15000);
      return;
    }

    const appView = $('appView');
    if (appView) appView.classList.remove('hidden');

    if ($('sidebarUsername')) $('sidebarUsername').textContent = currentUser.username || '-';
    if ($('sidebarAvatar') && currentUser.avatar) $('sidebarAvatar').src = currentUser.avatar;

    // Badge role di sidebar
    const roleEl = $('sidebarRole');
    if (roleEl) roleEl.innerHTML = `<span class="role-badge ${escapeHtml(currentUser.role)}">${escapeHtml(currentUser.role)}</span>`;

    renderMembershipBanner();

    // Menu Admin hanya untuk admin
    if (currentUser.role === 'admin' && $('menuAdmin')) $('menuAdmin').classList.remove('hidden');

    // Menu Upgrade hanya untuk viewer (admin & member tidak butuh)
    const menuUpgrade = document.querySelector('[data-target="upgrade"]');
    if (menuUpgrade) menuUpgrade.classList.toggle('hidden', currentUser.role !== 'viewer');

    initApp();
  } catch (err) {
    console.error('[BOOT] gagal total:', err);
  }
});

function renderMembershipBanner() {
  const banner = $('membershipBanner');
  if (!banner) return;

  if (currentUser.role === 'member' && currentUser.sisaHari !== null && currentUser.sisaHari !== undefined) {
    const tanggal = currentUser.membershipExpiresAt
      ? new Date(currentUser.membershipExpiresAt).toLocaleDateString('id-ID')
      : '-';
    banner.className = 'membership-banner';
    banner.innerHTML = `⏳ Membership aktif — sisa <b>${currentUser.sisaHari} hari</b> (sampai ${tanggal})`;
  } else if (currentUser.role === 'viewer') {
    banner.className = 'membership-banner';
    banner.innerHTML = `🔒 Kamu masih <b>Viewer</b>. <a href="#" data-nav="upgrade" class="inline-link">Upgrade ke Member</a> untuk akses penuh.`;
  } else {
    banner.className = 'membership-banner hidden';
    banner.innerHTML = '';
  }
}

async function checkAuth() {
  try {
    const res = await fetch('/api/auth/me');
    const data = await res.json();
    if (data.loggedIn && data.user) {
      currentUser = data.user;
      return;
    }
  } catch (e) { console.error('[AUTH]', e); }

  currentUser = null;
  if ($('appView')) $('appView').classList.add('hidden');
  if ($('landingView')) $('landingView').classList.remove('hidden');
}

// ================= INIT =================
function initApp() {
  // Setiap blok dipisah: kalau satu elemen hilang/berubah, blok lain tetap jalan.
  section('scan', () => {
    on('btnStartScan', startScan);
    on('btnCancelScan', cancelScan);
  });

  section('account-form', () => {
    on('btnAddAccount', () => {
      const form = $('accountForm');
      if (!form) return;
      form.classList.toggle('hidden');
      if (!form.classList.contains('hidden')) {
        setStatus('addAccountStatus', '');
        setStatus('autoLoginStatus', '');
        selectAccTab('auto');
      }
    });
    on('btnSaveAccount', saveAccount);
    on('btnLoginAuto', loginAuto);
    on('btnSubmitMfa', submitMfa);
    on('btnBackMfa', resetMfaFlow);
    on('btnBackAccount', () => {
      if ($('accountForm')) $('accountForm').classList.add('hidden');
      setStatus('addAccountStatus', '');
      setStatus('autoLoginStatus', '');
      resetMfaFlow();
      cancelScan();
    });
  });

  section('config-form', () => {
    on('btnNewConfig', () => {
      editingTask = null;
      if ($('configFormTitle')) $('configFormTitle').textContent = 'Create Configuration';
      resetConfigForm();
      if ($('configForm')) $('configForm').classList.remove('hidden');
      setStatus('configStatus', '');
    });
    on('btnSaveConfig', saveConfig);
    on('btnBackConfig', () => {
      if ($('configForm')) $('configForm').classList.add('hidden');
      editingTask = null;
      setStatus('configStatus', '');
    });
    on('accountSelect', loadGuilds, 'onchange');
    on('guildSelect', loadChannels, 'onchange');
  });

  section('channel-search', () => {
    on('channelInput', (e) => {
      const val = e.target.value;
      const hidden = $('channelSelect');
      if (!hidden) return;
      if (channelMap[val]) {
        hidden.value = channelMap[val];
      } else {
        const match = Object.entries(channelMap)
          .find(([label]) => label.toLowerCase().includes(val.toLowerCase()));
        hidden.value = match ? match[1] : '';
      }
    }, 'oninput');
  });

  section('logs-filter', () => {
    on('btnRefreshLogs', refreshLogs);
    on('logDateFilter', () => loadLogs(), 'onchange');
  });

  section('upgrade', () => {
    on('btnCreateOrder', createOrder);
    on('btnUploadProof', uploadProof);
  });

  section('admin', () => {
    on('adminSearch', debounce(() => loadAdminUsers(), 250), 'oninput');
    onAll('.admin-tabs button', function () {
      document.querySelectorAll('.admin-tabs button').forEach(b => b.classList.remove('active'));
      this.classList.add('active');
      ['users', 'payments', 'audit'].forEach(t => {
        const el = $(`admin-tab-${t}`);
        if (el) el.classList.add('hidden');
      });
      const tabEl = $(`admin-tab-${this.dataset.tab}`);
      if (tabEl) tabEl.classList.remove('hidden');
      if (this.dataset.tab === 'users') loadAdminUsers();
      if (this.dataset.tab === 'payments') loadAdminPayments();
      if (this.dataset.tab === 'audit') loadAdminAudit();
    });
  });

  section('chat-input', () => {
    on('btnChatMemberSend', sendMemberMessage);
    on('btnChatAdminSend', sendAdminMessage);
    on('btnCloseConv', toggleConvStatus);
    on('chatMemberInput', (e) => { if (e.key === 'Enter') sendMemberMessage(); }, 'onkeydown');
    on('chatAdminInput', (e) => { if (e.key === 'Enter') sendAdminMessage(); }, 'onkeydown');
  });

  section('polls', () => {
    updateChatBadge();
    loadAll();
    setInterval(guard('updateChatBadge', updateChatBadge), 10000);
    setInterval(guard('pollDashboard', loadDashboard), 10000);
    setInterval(guard('pollLogs', loadLogs), 15000);

    // ⭐ Status akun real-time: refresh tiap 15 detik, HANYA kalau menu Accounts terbuka
    setInterval(guard('pollAccounts', () => {
      const view = $('view-accounts');
      if (view && !view.classList.contains('hidden')) loadAccounts();
    }), 15000);
  });

  console.log('[INIT] dashboard siap');
}

function debounce(fn, ms) {
  let t = null;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// ================= NAVIGASI =================
function switchView(target) {
  if (!target) return;

  // Hentikan polling chat kalau keluar dari menu chat
  if (target !== 'chat' && chatPollTimer) {
    clearInterval(chatPollTimer);
    chatPollTimer = null;
  }

  document.querySelectorAll('.menu-item').forEach(i => i.classList.toggle('active', i.dataset.target === target));
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));

  const view = $(`view-${target}`);
  if (view) view.classList.remove('hidden');
  else console.warn('[NAV] view tidak ditemukan:', target);

  const main = document.querySelector('.main-content');
  if (main) main.scrollTop = 0;

  // Refresh data saat pindah menu (semua fungsi sudah punya guard sendiri)
  if (target === 'dashboard') { loadDashboard(); loadLogs(); }
  else if (target === 'accounts') loadAccounts();
  else if (target === 'configs') loadDashboard();
  else if (target === 'logs') loadLogs();
  else if (target === 'upgrade') loadUpgrade();
  else if (target === 'admin') loadAdmin();
  else if (target === 'chat') loadChat();
}

function selectAccTab(target) {
  document.querySelectorAll('.acc-tab').forEach(t => t.classList.toggle('active', t.dataset.accTab === target));
  ['auto', 'scan', 'manual'].forEach(k => {
    const el = $(`acc-tab-${k}`);
    if (el) el.classList.toggle('hidden', k !== target);
  });
  if (target !== 'scan') cancelScan();
}

// ================= EVENT DELEGATION =================
// Satu listener untuk menu, tab, dan semua tombol di list yang di-render ulang.
// Listener menempel di document (bukan di tombol), jadi re-render tidak pernah
// menghilangkan handler → tidak ada lagi halaman "mati" setelah Save config.
document.addEventListener('click', (e) => {
  try {
    const navEl = e.target.closest('[data-nav]');
    if (navEl) { e.preventDefault(); switchView(navEl.dataset.nav); return; }

    const menu = e.target.closest('.menu-item[data-target]');
    if (menu) { switchView(menu.dataset.target); return; }

    const tab = e.target.closest('.acc-tab[data-acc-tab]');
    if (tab) { selectAccTab(tab.dataset.accTab); return; }

    const btn = e.target.closest('[data-action]');
    if (!btn) return;

    handleAction(btn).catch(err => console.error(`[ACTION ${btn.dataset.action}]`, err));
  } catch (err) {
    console.error('[CLICK]', err);
  }
});

async function handleAction(btn) {
  const d = btn.dataset;
  switch (d.action) {
    case 'cfg-start':    return resumeTask(d.account, d.channel);
    case 'cfg-stop':     return stopTask(d.account, d.channel);
    case 'cfg-edit':     return editTask(d.account, d.channel);
    case 'cfg-delete':   return deleteTask(d.account, d.channel);
    case 'acc-delete':   return deleteAccount(d.id);
    case 'admin-role':   return adminSetRole(d.id, d.role);
    case 'admin-extend': return adminExtend(d.id, Number(d.days));
    case 'admin-block':  return adminBlock(d.id, d.blocked === 'true');
    case 'pay-approve':  return adminApprove(d.order);
    case 'pay-reject':   return adminReject(d.order);
    case 'open-proof':   return window.open(`/api/admin/proofs/${d.src}`, '_blank');
    case 'chat-open':    return openAdminChat(Number(d.conv));
    default:
      console.warn('[ACTION] tidak dikenal:', d.action);
  }
}

// ================= LOAD ALL =================
async function loadAll() {
  await loadAccounts();
  loadDashboard();
  loadLogs();
}

// ================= ACCOUNTS =================
// Badge status akun (real-time dari WebSocket Discord)
const STATUS_BADGE = {
  online:     { cls: 'online',     label: 'ACTIVE' },
  connecting: { cls: 'connecting', label: 'CONNECTING' },
  offline:    { cls: 'offline',    label: 'OFFLINE' },
  invalid:    { cls: 'invalid',    label: 'BANNED' },
};

function statusBadge(status) {
  const b = STATUS_BADGE[status] || STATUS_BADGE.offline;
  return `<span class="badge ${b.cls} status-badge">● ${b.label}</span>`;
}

async function loadAccounts() {
  if (loading.accounts) return;
  loading.accounts = true;
  try {
    const res = await fetch('/api/accounts');
    if (res.status === 401) { console.warn('[AUTH] sesi berakhir saat memuat accounts — tampilan dipertahankan'); return; }
    const data = await res.json();
    accounts = Array.isArray(data.accounts) ? data.accounts : [];

    if ($('stat-accounts')) $('stat-accounts').textContent = accounts.length;

    const list = $('accountList');
    if (list) {
      if (!accounts.length) {
        list.innerHTML = '<div class="empty-state" style="grid-column: 1/-1;"><h3>No accounts found</h3><p>Add your first Discord account to get started.</p></div>';
      } else {
        list.innerHTML = accounts.map(a => {
          const avatar = a.avatar || 'https://cdn.discordapp.com/embed/avatars/0.png';
          const status = a.token_invalid === 1 ? 'invalid' : (a.status || 'offline');
          return `
          <div class="account-card">
            <div class="account-main">
              <img src="${escapeHtml(avatar)}" alt="" class="account-avatar">
              <div class="account-meta">
                <div class="account-name-row">
                  <span class="account-name">${escapeHtml(a.username || 'Unknown')}</span>
                  ${statusBadge(status)}
                </div>
                <div class="subtitle mono">${escapeHtml(a.tokenPreview || '')}</div>
              </div>
            </div>
            <button class="btn-secondary btn-danger" data-action="acc-delete" data-id="${escapeHtml(a.id)}">Remove</button>
          </div>`;
        }).join('');
      }
    }

    const sel = $('accountSelect');
    if (sel) {
      const current = sel.value;
      sel.innerHTML = '<option value="">-- Pilih Akun --</option>' +
        accounts.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.username || a.id)}</option>`).join('');
      if (current) sel.value = current;
    }
  } catch (e) {
    console.error('[ACCOUNTS]', e);
  } finally {
    loading.accounts = false;
  }
}

async function saveAccount() {
  const tokenEl = $('newAccountToken');
  const token = tokenEl ? tokenEl.value.trim() : '';
  if (!token) return setStatus('addAccountStatus', 'Token wajib diisi');

  const btn = $('btnSaveAccount');
  setBusy(btn, true, '⏳ Validating...');
  setStatus('addAccountStatus', '⏳ Memvalidasi token...', 'info');

  try {
    const res = await fetch('/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    const data = await res.json();

    if (data.success) {
      setStatus('addAccountStatus', '');
      if (tokenEl) tokenEl.value = '';
      if ($('accountForm')) $('accountForm').classList.add('hidden');
      loadAccounts();
    } else {
      setStatus('addAccountStatus', data.error || 'Gagal menambah akun');
    }
  } catch (err) {
    setStatus('addAccountStatus', 'Gagal konek ke server: ' + err.message);
  } finally {
    setBusy(btn, false);
  }
}

// ===== LOGIN OTOMATIS =====
async function loginAuto() {
  const email = ($('autoEmail')?.value || '').trim();
  const password = $('autoPassword')?.value || '';

  if (!email || !password) return setStatus('autoLoginStatus', 'Email & password wajib diisi');
  if (password.length < 6) return setStatus('autoLoginStatus', 'Password minimal 6 karakter');

  setStatus('autoLoginStatus', '⏳ Login ke Discord...', 'info');
  const btn = $('btnLoginAuto');
  setBusy(btn, true, '⏳ Login...');
  pendingLogin = { email, password };

  try {
    const res = await fetch('/api/accounts/login-auto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();

    if (data.mfa) {
      pendingLogin.ticket = data.ticket;
      if ($('autoLoginForm')) $('autoLoginForm').classList.add('hidden');
      if ($('mfaForm')) $('mfaForm').classList.remove('hidden');
      setStatus('autoLoginStatus', '');
      if ($('mfaCode')) $('mfaCode').focus();
      return;
    }

    if (data.captcha || data.switchToManual) {
      setStatus('autoLoginStatus', data.error || 'Gunakan tab Paste Token.');
      selectAccTab('manual');
      return;
    }

    if (data.success) {
      setStatus('autoLoginStatus', '');
      if ($('autoEmail')) $('autoEmail').value = '';
      if ($('autoPassword')) $('autoPassword').value = '';
      if ($('accountForm')) $('accountForm').classList.add('hidden');
      pendingLogin = null;
      loadAccounts();
      alert(`✅ ${data.message || 'Akun berhasil ditambahkan!'}`);
    } else {
      setStatus('autoLoginStatus', data.error || 'Login gagal');
    }
  } catch (err) {
    setStatus('autoLoginStatus', 'Gagal konek ke server: ' + err.message);
  } finally {
    setBusy(btn, false);
  }
}

async function submitMfa() {
  const code = ($('mfaCode')?.value || '').trim();
  if (!/^\d{6}$/.test(code)) return setStatus('mfaStatus', 'Kode harus 6 digit angka');
  if (!pendingLogin) return setStatus('mfaStatus', 'Session habis, ulangi login');

  setStatus('mfaStatus', '⏳ Verifikasi...', 'info');
  const btn = $('btnSubmitMfa');
  setBusy(btn, true, '⏳ Verifikasi...');

  try {
    const res = await fetch('/api/accounts/login-auto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...pendingLogin, mfaCode: code })
    });
    const data = await res.json();

    if (data.success) {
      if ($('autoEmail')) $('autoEmail').value = '';
      if ($('autoPassword')) $('autoPassword').value = '';
      if ($('mfaCode')) $('mfaCode').value = '';
      if ($('accountForm')) $('accountForm').classList.add('hidden');
      resetMfaFlow();
      loadAccounts();
      alert(`✅ ${data.message || 'Akun berhasil ditambahkan!'}`);
    } else {
      setStatus('mfaStatus', data.error || 'Verifikasi gagal');
    }
  } catch (err) {
    setStatus('mfaStatus', 'Gagal: ' + err.message);
  } finally {
    setBusy(btn, false);
  }
}

function resetMfaFlow() {
  pendingLogin = null;
  if ($('mfaForm')) $('mfaForm').classList.add('hidden');
  if ($('autoLoginForm')) $('autoLoginForm').classList.remove('hidden');
  if ($('mfaCode')) $('mfaCode').value = '';
  setStatus('mfaStatus', '');
}

// ===== SCAN QR =====
function stopScanPolling() {
  if (scanPollTimer) { clearInterval(scanPollTimer); scanPollTimer = null; }
}

function showScanIdle() {
  if ($('scanActive')) $('scanActive').classList.add('hidden');
  if ($('scanIdle')) $('scanIdle').classList.remove('hidden');
}

async function startScan() {
  const errEl = $('scanError');
  const statusEl = $('scanStatus');
  if (errEl) errEl.textContent = '';

  // ⭐ Jangan biarkan interval lama menumpuk (dulu bisa 2 timer jalan bersamaan)
  stopScanPolling();
  scanGeneration = 0;

  if ($('scanIdle')) $('scanIdle').classList.add('hidden');
  if ($('scanActive')) $('scanActive').classList.remove('hidden');
  if (statusEl) statusEl.textContent = '⏳ Menyiapkan QR...';

  try {
    const res = await fetch('/api/accounts/scan/start', { method: 'POST' });
    const data = await res.json();

    if (!data.success) {
      if (errEl) errEl.textContent = data.error || 'Gagal mulai sesi';
      showScanIdle();
      return;
    }

    scanSessionId = data.sessionId;
    if ($('scanQrImg')) $('scanQrImg').src = data.qrDataUrl;
    if (statusEl) statusEl.textContent = '👀 Scan QR dengan aplikasi Discord di HP';
    console.log(`[SCAN] sesi dimulai: ${scanSessionId}`);

    scanPollTimer = setInterval(guard('pollScanStatus', pollScanStatus), 1500);
  } catch (err) {
    if (errEl) errEl.textContent = 'Error: ' + err.message;
    showScanIdle();
  }
}

async function pollScanStatus() {
  if (!scanSessionId) return;
  const sid = scanSessionId;
  const statusEl = $('scanStatus');
  const errEl = $('scanError');

  try {
    const res = await fetch(`/api/accounts/scan/status/${sid}`);
    if (sid !== scanSessionId) return; // sesi sudah diganti user

    if (res.status === 404) {
      if (statusEl) statusEl.textContent = '⏱ Sesi expired, silakan ulangi.';
      stopScanPolling();
      scanSessionId = null;
      showScanIdle();
      return;
    }

    const data = await res.json();
    console.log(`[SCAN] state: ${data.state} (gen ${data.generation ?? '-'}, reconnect ${data.reconnects ?? 0})`);

    // ⭐ QR baru dari Discord (mis. setelah reconnect) → ganti gambar, jangan blank
    if (data.qrDataUrl && data.generation !== undefined && data.generation !== scanGeneration) {
      scanGeneration = data.generation;
      if ($('scanQrImg')) $('scanQrImg').src = data.qrDataUrl;
      if ($('scanActive')) $('scanActive').classList.remove('hidden');
      if ($('scanIdle')) $('scanIdle').classList.add('hidden');
    }

    switch (data.state) {
      case 'waiting_scan':
        if (statusEl) statusEl.textContent = '👀 Scan QR dengan aplikasi Discord di HP';
        break;

      case 'scanned':
        if (statusEl) statusEl.textContent = '✅ Ter-scan! Setujui login di aplikasi Discord di HP kamu...';
        break;

      case 'authorizing':
        if (statusEl) statusEl.textContent = '🔐 Mengotorisasi...';
        break;

      case 'reconnecting':
        if (statusEl) statusEl.textContent = '🔄 Menyambung ulang ke Discord...';
        break;

      case 'done':
        stopScanPolling();
        if (data.success) {
          if (statusEl) statusEl.textContent = '✅ Berhasil!';
          alert(data.message || 'Akun ditambahkan!');
          scanSessionId = null;
          showScanIdle();
          if ($('accountForm')) $('accountForm').classList.add('hidden');
          loadAccounts();
        } else {
          if (errEl) errEl.textContent = data.error || 'Gagal';
          scanSessionId = null;
          showScanIdle();
        }
        break;

      case 'cancelled':
        if (statusEl) statusEl.textContent = '✕ Dibatalkan.';
        stopScanPolling();
        scanSessionId = null;
        showScanIdle();
        break;

      case 'disconnected':
      case 'error':
        if (statusEl) statusEl.textContent = '⚠️ ' + (data.error || 'Koneksi ke Discord terputus');
        stopScanPolling();
        scanSessionId = null;
        showScanIdle();
        break;

      default:
        break;
    }
  } catch (err) {
    console.error('[SCAN] poll error:', err);
  }
}

async function cancelScan(silent) {
  stopScanPolling();

  const sid = scanSessionId;
  scanSessionId = null;
  scanGeneration = 0;

  if (sid) {
    try { await fetch(`/api/accounts/scan/cancel/${sid}`, { method: 'POST' }); } catch { /* ignore */ }
  }

  showScanIdle();
  if (!silent) {
    const errEl = $('scanError');
    const statusEl = $('scanStatus');
    if (errEl) errEl.textContent = '';
    if (statusEl) statusEl.textContent = '';
    if ($('scanQrImg')) $('scanQrImg').src = '';
  }
}

async function deleteAccount(id) {
  if (!confirm('Hapus akun ini? Semua task-nya akan berhenti.')) return;
  await fetch(`/api/accounts/${id}`, { method: 'DELETE' });
  loadAccounts();
  loadDashboard();
}

// ================= GUILDS & CHANNELS =================
async function loadGuilds() {
  const accId = $('accountSelect')?.value || '';
  const sel = $('guildSelect');
  const chanSel = $('channelSelect');

  if (chanSel) chanSel.value = '';
  if ($('channelInput')) $('channelInput').value = '';
  channelMap = {};
  if (!sel) return;

  if (!accId) {
    sel.innerHTML = '<option value="">-- Pilih Akun Dulu --</option>';
    return;
  }

  sel.innerHTML = '<option value="">Loading...</option>';
  try {
    const res = await fetch(`/api/accounts/${accId}/guilds`);
    const data = await res.json();
    sel.innerHTML = '<option value="">-- Pilih Server --</option>' +
      (data.guilds || []).map(g => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join('');
  } catch (e) {
    console.error('[GUILDS]', e);
    sel.innerHTML = '<option value="">Gagal memuat server</option>';
  }
}

async function loadChannels() {
  const accId = $('accountSelect')?.value || '';
  const guildId = $('guildSelect')?.value || '';
  const list = $('channelList');
  const input = $('channelInput');
  const hidden = $('channelSelect');

  if (input) input.value = '';
  if (hidden) hidden.value = '';
  channelMap = {};

  if (!guildId) {
    if (list) list.innerHTML = '';
    if (input) input.placeholder = '-- Pilih Server Dulu --';
    return;
  }

  if (input) input.placeholder = 'Loading...';
  try {
    const res = await fetch(`/api/accounts/${accId}/guilds/${guildId}/channels`);
    const data = await res.json();
    if (list) list.innerHTML = '';
    (data.channels || []).forEach(c => {
      const label = c.category ? `[${c.category}] #${c.name}` : `#${c.name}`;
      channelMap[label] = c.id;
      if (list) list.innerHTML += `<option value="${escapeHtml(label)}"></option>`;
    });
    if (input) input.placeholder = 'Ketik nama channel...';
  } catch (e) {
    console.error('[CHANNELS]', e);
    if (input) input.placeholder = 'Gagal memuat channel';
  }
}

// ================= SAVE / EDIT CONFIG =================
function resetConfigForm() {
  if ($('accountSelect')) $('accountSelect').value = '';
  if ($('guildSelect')) $('guildSelect').innerHTML = '<option value="">-- Pilih Akun Dulu --</option>';
  if ($('channelSelect')) $('channelSelect').value = '';
  if ($('channelInput')) $('channelInput').value = '';
  if ($('channelList')) $('channelList').innerHTML = '';
  if ($('configMessage')) $('configMessage').value = '';
  if ($('configIntervalHour')) $('configIntervalHour').value = 0;
  if ($('configIntervalMinute')) $('configIntervalMinute').value = 1;
  if ($('configIntervalSecond')) $('configIntervalSecond').value = 0;
  if ($('configRandom')) $('configRandom').value = 15;
  channelMap = {};
}

function readIntervalSeconds() {
  const h = parseInt($('configIntervalHour')?.value, 10) || 0;
  const m = parseInt($('configIntervalMinute')?.value, 10) || 0;
  const s = parseInt($('configIntervalSecond')?.value, 10) || 0;
  return { h, m, s, total: h * 3600 + m * 60 + s };
}

async function saveConfig() {
  const accId = $('accountSelect')?.value || '';
  const { total } = readIntervalSeconds();

  const body = {
    accountId: accId,
    guildId: $('guildSelect')?.value || '',
    channelId: $('channelSelect')?.value || '',
    message: ($('configMessage')?.value || '').trim(),
    interval: total,
    randomDelay: parseInt($('configRandom')?.value, 10) || 0
  };

  if (!body.accountId) return setStatus('configStatus', 'Pilih akun dulu!');
  if (!body.channelId) return setStatus('configStatus', 'Pilih channel! (ketik nama channel lalu pilih dari daftar)');
  if (!body.message) return setStatus('configStatus', 'Isi pesan dulu!');
  if (total < 10) return setStatus('configStatus', 'Interval minimal 10 detik!');

  const btn = $('btnSaveConfig');
  setBusy(btn, true, '⏳ Menyimpan...');
  setStatus('configStatus', '', 'info');

  try {
    console.log('[CONFIG] simpan:', body);

    const res = await fetch('/api/tasks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();

    if (res.status === 401) throw new Error('Sesi berakhir — silakan login ulang');
    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);

    console.log('[CONFIG] tersimpan, interval =', data.task?.interval ?? body.interval, 'detik');

    if ($('configForm')) $('configForm').classList.add('hidden');
    editingTask = null;
    setStatus('configStatus', '');

    // Config tersimpan walau koneksi Discord sedang bermasalah (HTTP 200 + warning)
    if (data.warning) {
      console.warn('[CONFIG]', data.warning);
      alert('Tersimpan, tetapi: ' + data.warning);
    }

    // ⭐ Refresh card supaya interval & counter langsung terlihat berubah
    await loadDashboard();
    await loadLogs();
  } catch (err) {
    console.error('[CONFIG] gagal:', err);
    setStatus('configStatus', 'Gagal: ' + err.message);
  } finally {
    setBusy(btn, false);
  }
}

async function editTask(accountId, channelId) {
  try {
    const res = await fetch('/api/tasks');
    const { tasks = [] } = await res.json();
    const t = tasks.find(x => x.accountId === accountId && x.channelId === channelId);
    if (!t) return alert('Task tidak ditemukan');

    editingTask = { accountId, channelId };
    if ($('configFormTitle')) $('configFormTitle').textContent = 'Edit Configuration';
    if ($('configForm')) $('configForm').classList.remove('hidden');
    setStatus('configStatus', '');

    if ($('accountSelect')) $('accountSelect').value = accountId;
    await loadGuilds();

    if (t.guildId && $('guildSelect')) {
      $('guildSelect').value = t.guildId;
      await loadChannels();
      if ($('channelSelect')) $('channelSelect').value = channelId;

      const entry = Object.entries(channelMap).find(([, id]) => id === channelId);
      if ($('channelInput')) $('channelInput').value = entry ? entry[0] : channelId;
    }

    const interval = Number(t.interval) || 0;
    if ($('configMessage')) $('configMessage').value = t.message || '';
    if ($('configIntervalHour')) $('configIntervalHour').value = Math.floor(interval / 3600);
    if ($('configIntervalMinute')) $('configIntervalMinute').value = Math.floor((interval % 3600) / 60);
    if ($('configIntervalSecond')) $('configIntervalSecond').value = interval % 60;
    if ($('configRandom')) $('configRandom').value = Number(t.randomDelay) || 0;

    console.log('[CONFIG] edit:', { accountId, channelId, interval, randomDelay: t.randomDelay });
  } catch (err) {
    console.error('[CONFIG] edit gagal:', err);
    alert('Gagal membuka config: ' + err.message);
  }
}

// ================= TASK ACTIONS =================
async function stopTask(accountId, channelId) {
  await fetch('/api/tasks/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId, channelId }) });
  loadDashboard();
}

async function resumeTask(accountId, channelId) {
  const res = await fetch('/api/tasks/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId, channelId }) });
  const data = await res.json();
  if (data.error) return alert('Gagal: ' + data.error);
  loadDashboard();
  loadLogs();
}

async function deleteTask(accountId, channelId) {
  if (!confirm('Hapus konfigurasi ini secara permanen?')) return;
  await fetch('/api/tasks', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId, channelId }) });
  loadDashboard();
}

// ================= UPGRADE / PAYMENTS =================
async function loadUpgrade() {
  if (loading.upgrade) return;
  loading.upgrade = true;
  try {
    const res = await fetch('/api/payments/info');
    const info = await res.json();
    const price = Number(info.price) || 0;

    const infoEl = $('upgradeInfo');
    if (infoEl) {
      infoEl.innerHTML = `
        <div class="price-row">
          <span class="price">Rp ${price.toLocaleString('id-ID')}</span>
          <span class="subtitle">/ ${escapeHtml(info.duration || '1 Bulan')}</span>
        </div>
        <pre class="qris-box">${escapeHtml(info.qrisText || 'Hubungi admin')}</pre>`;
    }

    const myRes = await fetch('/api/payments/my');
    const myData = await myRes.json();
    const orders = Array.isArray(myData.orders) ? myData.orders : [];
    const pending = orders.find(o => o.status === 'pending');

    const createBtn = $('btnCreateOrder');
    const form = $('upgradeForm');

    // ⭐ FIX FITUR A: order TIDAK dibuat otomatis saat menu dibuka.
    // Order hanya dibuat setelah user klik "Buat Pesanan".
    if (pending) {
      if (createBtn) createBtn.classList.add('hidden');
      if (form) {
        form.classList.remove('hidden');
        form.dataset.orderId = pending.order_id;
      }
      setStatus('upgradeStatus', `Menunggu pembayaran — order ${pending.order_id}`, 'info');
    } else {
      if (createBtn) createBtn.classList.remove('hidden');
      if (form) {
        form.classList.add('hidden');
        form.dataset.orderId = '';
      }
      setStatus('upgradeStatus', '');
    }

    const list = $('myOrders');
    if (list) {
      list.innerHTML = orders.length
        ? '<h3 class="panel-subtitle">Riwayat Order</h3>' + orders.map(o => `
            <div class="order-row">
              <span class="mono">${escapeHtml(o.order_id)}</span>
              <span class="subtitle">Rp ${(Number(o.amount) || 0).toLocaleString('id-ID')}</span>
              <span class="badge ${o.status === 'paid' ? 'success' : (o.status === 'rejected' ? 'error' : 'pending')}">${escapeHtml(o.status)}</span>
            </div>`).join('')
        : '';
    }
  } catch (e) {
    console.error('[UPGRADE]', e);
  } finally {
    loading.upgrade = false;
  }
}

async function createOrder() {
  const btn = $('btnCreateOrder');
  setBusy(btn, true, '⏳ Membuat pesanan...');
  try {
    const res = await fetch('/api/payments/order', { method: 'POST' });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);

    console.log('[PAYMENT] order dibuat/dipakai:', data.orderId, 'reused:', data.reused);
    await loadUpgrade();
    setStatus('upgradeStatus', `Pesanan ${data.orderId} siap. Upload bukti transfer di bawah.`, 'info');
  } catch (err) {
    console.error('[PAYMENT] gagal buat order:', err);
    setStatus('upgradeStatus', 'Gagal membuat pesanan: ' + err.message);
  } finally {
    setBusy(btn, false);
  }
}

async function uploadProof() {
  const form = $('upgradeForm');
  const orderId = form?.dataset.orderId;
  const fileInput = $('proofFile');

  if (!orderId) return setStatus('upgradeStatus', 'Buat pesanan dulu sebelum upload bukti.');
  if (!fileInput || !fileInput.files[0]) return setStatus('upgradeStatus', 'Pilih file bukti dulu!');

  const btn = $('btnUploadProof');
  setBusy(btn, true, '⏳ Mengunggah...');

  try {
    const fd = new FormData();
    fd.append('proof', fileInput.files[0]);

    const res = await fetch(`/api/payments/upload/${orderId}`, { method: 'POST', body: fd });
    const data = await res.json();

    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);

    fileInput.value = '';
    setStatus('upgradeStatus', '✅ Bukti terkirim, menunggu approve admin.', 'info');
    alert('Bukti terkirim! Menunggu approve admin.');
    loadUpgrade();
  } catch (err) {
    setStatus('upgradeStatus', 'Gagal: ' + err.message);
  } finally {
    setBusy(btn, false);
  }
}

// ================= HELPERS =================
function formatDuration(totalSeconds) {
  const total = Number(totalSeconds) || 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  let str = '';
  if (h > 0) str += `${h}j `;
  if (m > 0) str += `${m}m `;
  if (s > 0 || str === '') str += `${s}s`;
  return str.trim();
}

function getAccountName(id) {
  const a = accounts.find(x => x.id === id);
  return a ? a.username : 'Unknown';
}

function formatNumber(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(num);
}

// ================= DASHBOARD =================
async function loadDashboard() {
  if (loading.dashboard) return;
  loading.dashboard = true;
  try {
    const res = await fetch('/api/tasks');
    // ⭐ kalau session habis, JANGAN kosongkan tampilan (biar data tidak "menghilang")
    if (res.status === 401) { console.warn('[AUTH] sesi berakhir saat memuat tasks — tampilan dipertahankan'); return; }
    const data = await res.json();
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const active = tasks.filter(t => !!t.running);

    if ($('stat-configs')) $('stat-configs').textContent = active.length;

    const dash = $('dash-active-configs');
    if (dash) {
      if (active.length) {
        dash.className = 'list-plain';
        dash.innerHTML = active.map(t => `
          <div class="list-row">
            <div class="list-row-main">
              <span class="badge success">● RUNNING</span>
              <strong>#${escapeHtml(t.channelId)}</strong>
              <span class="subtitle">@${escapeHtml(getAccountName(t.accountId))}</span>
            </div>
            <span class="subtitle nowrap">${Number(t.jumlahTerkirim ?? t.jumlah_terkirim ?? 0)} sent</span>
          </div>`).join('');
      } else {
        dash.className = 'empty-state';
        dash.innerHTML = 'No active configurations';
      }
    }

    // ⭐ Card config di-render dari fungsi yang sama (tidak lagi monkey-patch)
    renderConfigList(tasks);
  } catch (e) {
    console.error('[DASHBOARD]', e);
  } finally {
    loading.dashboard = false;
  }
}

// ================= CONFIG LIST =================
function renderConfigList(tasks) {
  const list = $('config-list');
  if (!list) return;
  const items = Array.isArray(tasks) ? tasks : [];

  try {
    if (!items.length) {
      list.className = 'empty-state';
      list.innerHTML = '<h3>No configurations found</h3><p>Create your first configuration to start auto-posting.</p>';
      return;
    }

    list.className = 'config-grid';
    list.innerHTML = items.map(t => {
      const running = !!t.running;
      const interval = Number(t.interval) || 0;
      const randomDelay = Number(t.randomDelay ?? t.random_delay ?? 0);
      const sent = Number(t.jumlahTerkirim ?? t.jumlah_terkirim ?? 0);
      const acc = escapeHtml(t.accountId);
      const ch = escapeHtml(t.channelId);

      return `
      <div class="config-card">
        <div class="config-card-top">
          <div>
            <div class="config-channel">#${ch}</div>
            <div class="config-account">Account: @${escapeHtml(getAccountName(t.accountId))}</div>
          </div>
          ${running
            ? '<span class="badge success">● RUNNING</span>'
            : '<span class="badge error">● STOPPED</span>'}
        </div>
        <div class="config-meta">
          <span title="Interval">⏱ ${formatDuration(interval)}</span>
          <span title="Random delay">🎲 ${randomDelay}s</span>
          <span title="Pesan terkirim">📤 ${sent} sent</span>
        </div>
        <div class="config-actions">
          ${running
            ? `<button class="btn-secondary" data-action="cfg-stop" data-account="${acc}" data-channel="${ch}">⏹ Stop</button>`
            : `<button class="btn-primary" data-action="cfg-start" data-account="${acc}" data-channel="${ch}">▶ Start</button>`}
          <button class="btn-secondary" data-action="cfg-edit" data-account="${acc}" data-channel="${ch}">✏️ Edit</button>
          <button class="btn-secondary btn-danger btn-icon" data-action="cfg-delete" data-account="${acc}" data-channel="${ch}" title="Hapus konfigurasi">
            <svg viewBox="0 0 24 24" class="icon-inline" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
          </button>
        </div>
      </div>`;
    }).join('');
  } catch (err) {
    console.error('[CONFIG LIST]', err);
  }
}

// ================= LOGS =================
function getLogDate() {
  return $('logDateFilter')?.value || '';
}

async function refreshLogs() {
  const btn = $('btnRefreshLogs');
  const label = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.textContent = '⏳ Memuat...';
  }
  try {
    await loadLogs();
    await loadDashboard();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-loading');
      btn.textContent = label || 'Refresh';
    }
  }
}

async function loadLogs() {
  if (loading.logs) return;
  loading.logs = true;

  try {
    const date = getLogDate();
    const url = date ? `/api/logs?date=${encodeURIComponent(date)}` : '/api/logs';
    const res = await fetch(url);
    if (res.status === 401) { console.warn('[AUTH] sesi berakhir saat memuat logs — tampilan dipertahankan'); return; }
    const data = await res.json();
    const logs = Array.isArray(data.logs) ? data.logs : [];

    let success = 0;
    logs.forEach(l => { if (l.status === 'success') success++; });

    if ($('stat-messages')) $('stat-messages').textContent = logs.length;
    if ($('stat-rate')) $('stat-rate').textContent = logs.length ? Math.round((success / logs.length) * 100) + '%' : '0%';

    const filterNote = $('logFilterNote');
    if (filterNote) {
      filterNote.textContent = date
        ? `Menampilkan log tanggal ${date} (${logs.length} baris)`
        : `Menampilkan ${logs.length} log terbaru`;
    }

    const tbody = $('logTableBody');
    if (tbody) {
      if (!logs.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="table-empty">Tidak ada log untuk filter ini</td></tr>';
      } else {
        tbody.innerHTML = logs.slice(0, 50).map(l => {
          const status = String(l.status || '').toUpperCase();
          const accId = l.account_id ?? l.accountId;
          const channel = l.channel_id ?? l.channelId ?? '-';
          const isSuccess = String(l.status) === 'success';
          const msg = l.message
            ? `"${escapeHtml(l.message.length > 50 ? l.message.slice(0, 50) + '…' : l.message)}"` +
              (l.detail ? `<br><span class="subtitle">${escapeHtml(l.detail)}</span>` : '')
            : escapeHtml(l.detail || '-');

          return `
          <tr>
            <td><span class="badge ${isSuccess ? 'success' : 'error'}">${escapeHtml(status || 'LOG')}</span></td>
            <td>@${escapeHtml(accId ? getAccountName(accId) : '-')}</td>
            <td class="mono">${escapeHtml(channel)}</td>
            <td class="subtitle nowrap">${escapeHtml(l.time || '-')}</td>
            <td>${msg}</td>
          </tr>`;
        }).join('');
      }
    }

    // Panel Recent Activity di dashboard
    const dash = $('dash-recent-logs');
    if (dash) {
      if (logs.length) {
        dash.className = 'list-plain';
        dash.innerHTML = logs.slice(0, 5).map(l => `
          <div class="list-row">
            <div class="list-row-main">
              <span class="badge ${String(l.status) === 'success' ? 'success' : 'error'}">${escapeHtml(String(l.status || '').toUpperCase())}</span>
              <span class="subtitle">#${escapeHtml(l.channel_id ?? l.channelId ?? '-')}</span>
            </div>
            <span class="subtitle nowrap">${escapeHtml(l.time || '')}</span>
          </div>`).join('');
      } else {
        dash.className = 'empty-state';
        dash.innerHTML = 'No activity yet';
      }
    }
  } catch (e) {
    console.error('[LOGS]', e);
  } finally {
    loading.logs = false;
  }
}

// ================= ADMIN PANEL =================
async function loadAdmin() {
  if (loading.admin) return;
  loading.admin = true;
  try {
    const res = await fetch('/api/admin/stats');
    const { stats } = await res.json();

    if ($('ad-stat-users')) $('ad-stat-users').textContent = stats?.totalUsers ?? 0;
    if ($('ad-stat-members')) $('ad-stat-members').textContent = stats?.activeMembers ?? 0;
    if ($('ad-stat-pending')) $('ad-stat-pending').textContent = stats?.pendingPayments ?? 0;
    if ($('ad-stat-revenue')) $('ad-stat-revenue').textContent = (Number(stats?.revenue) || 0).toLocaleString('id-ID');

    loadAdminUsers();
  } catch (e) {
    console.error('[ADMIN]', e);
  } finally {
    loading.admin = false;
  }
}

async function loadAdminUsers() {
  try {
    const search = $('adminSearch')?.value || '';
    const res = await fetch(`/api/admin/users?search=${encodeURIComponent(search)}`);
    const { users = [] } = await res.json();
    const tbody = $('adminUserBody');
    if (!tbody) return;

    if (!users.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="table-empty">No users</td></tr>';
      return;
    }

    tbody.innerHTML = users.map(u => `
      <tr>
        <td>
          <div class="user-cell">
            <img src="${escapeHtml(u.avatar || 'https://cdn.discordapp.com/embed/avatars/0.png')}" alt="">
            <div>
              <b>${escapeHtml(u.username || '-')}</b>
              <div class="subtitle mono">${escapeHtml(u.discord_id)}</div>
            </div>
          </div>
        </td>
        <td><span class="role-badge ${escapeHtml(u.role)}">${escapeHtml(u.role)}</span>${u.blocked ? ' 🚫' : ''}</td>
        <td class="subtitle">${u.membership_expires_at ? new Date(u.membership_expires_at).toLocaleDateString('id-ID') : '-'}</td>
        <td class="actions-cell">
          <button class="btn-chip" data-action="admin-role" data-id="${escapeHtml(u.discord_id)}" data-role="viewer">Viewer</button>
          <button class="btn-chip" data-action="admin-role" data-id="${escapeHtml(u.discord_id)}" data-role="member">Member</button>
          <button class="btn-chip" data-action="admin-role" data-id="${escapeHtml(u.discord_id)}" data-role="admin">Admin</button>
          <button class="btn-chip" data-action="admin-extend" data-id="${escapeHtml(u.discord_id)}" data-days="7">+7d</button>
          <button class="btn-chip" data-action="admin-extend" data-id="${escapeHtml(u.discord_id)}" data-days="30">+30d</button>
          <button class="btn-chip" data-action="admin-block" data-id="${escapeHtml(u.discord_id)}" data-blocked="${!u.blocked}">${u.blocked ? 'Unblock' : 'Block'}</button>
        </td>
      </tr>`).join('');
  } catch (e) {
    console.error('[ADMIN USERS]', e);
  }
}

async function adminSetRole(id, role) {
  try {
    const res = await fetch(`/api/admin/users/${id}/role`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role })
    });
    const data = await res.json();
    if (data.success) loadAdminUsers();
    else alert(data.error || 'Gagal ubah role');
  } catch (e) { alert('Gagal: ' + e.message); }
}

async function adminExtend(id, days) {
  try {
    const res = await fetch(`/api/admin/users/${id}/extend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ days })
    });
    const data = await res.json();
    alert(data.message || data.error || 'Selesai');
    loadAdminUsers();
  } catch (e) { alert('Gagal: ' + e.message); }
}

async function adminBlock(id, blocked) {
  try {
    await fetch(`/api/admin/users/${id}/block`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocked })
    });
    loadAdminUsers();
  } catch (e) { console.error('[ADMIN BLOCK]', e); }
}

async function loadAdminPayments() {
  try {
    const res = await fetch('/api/admin/payments');
    const { payments = [] } = await res.json();
    const tbody = $('adminPayBody');
    if (!tbody) return;

    if (!payments.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="table-empty">No payments</td></tr>';
      return;
    }

    tbody.innerHTML = payments.map(p => `
      <tr>
        <td>${p.proof_path
          ? `<img class="proof-thumb" src="/api/admin/proofs/${escapeHtml(p.proof_path)}" data-action="open-proof" data-src="${escapeHtml(p.proof_path)}" alt="bukti">`
          : '-'}</td>
        <td class="mono subtitle">${escapeHtml(p.order_id)}</td>
        <td>${escapeHtml(p.username || '-')}</td>
        <td>Rp ${(Number(p.gross_amount) || 0).toLocaleString('id-ID')}</td>
        <td><span class="badge ${p.status === 'paid' ? 'success' : (p.status === 'pending' ? 'pending' : 'error')}">${escapeHtml(p.status)}</span></td>
        <td class="actions-cell">
          ${p.status === 'pending'
            ? `<button class="btn-chip success" data-action="pay-approve" data-order="${escapeHtml(p.order_id)}">✓ Approve</button>
               <button class="btn-chip danger" data-action="pay-reject" data-order="${escapeHtml(p.order_id)}">✗ Reject</button>`
            : '-'}
        </td>
      </tr>`).join('');
  } catch (e) {
    console.error('[ADMIN PAYMENTS]', e);
  }
}

async function adminApprove(orderId) {
  if (!confirm('Approve pembayaran ini?')) return;
  try {
    const res = await fetch(`/api/admin/payments/${orderId}/approve`, { method: 'POST' });
    const data = await res.json();
    alert(data.message || data.error || 'Selesai');
    loadAdminPayments();
    loadAdmin();
  } catch (e) { alert('Gagal: ' + e.message); }
}

async function adminReject(orderId) {
  if (!confirm('Reject pembayaran ini?')) return;
  try {
    const res = await fetch(`/api/admin/payments/${orderId}/reject`, { method: 'POST' });
    const data = await res.json();
    alert(data.message || data.error || 'Selesai');
    loadAdminPayments();
  } catch (e) { alert('Gagal: ' + e.message); }
}

async function loadAdminAudit() {
  try {
    const res = await fetch('/api/admin/audit');
    const { logs = [] } = await res.json();
    const tbody = $('adminAuditBody');
    if (!tbody) return;

    if (!logs.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="table-empty">No audit logs</td></tr>';
      return;
    }

    tbody.innerHTML = logs.map(l => `
      <tr>
        <td class="subtitle nowrap">${escapeHtml(l.created_at || '-')}</td>
        <td class="mono">${escapeHtml(l.actor_id || '-')}</td>
        <td><span class="badge success">${escapeHtml(l.action || '-')}</span></td>
        <td class="subtitle">${escapeHtml(l.target_type || '-')}:${escapeHtml(l.target_id || '-')}</td>
        <td class="subtitle">${escapeHtml(l.metadata || '-')}</td>
      </tr>`).join('');
  } catch (e) {
    console.error('[ADMIN AUDIT]', e);
  }
}

// ================= CHAT =================
async function loadChat() {
  const isAdmin = currentUser?.role === 'admin';
  const isMember = currentUser?.role === 'member';

  if ($('chatAdminLayout')) $('chatAdminLayout').classList.toggle('hidden', !isAdmin);
  if ($('chatMemberLayout')) $('chatMemberLayout').classList.toggle('hidden', isAdmin);
  if ($('chatViewerNotice')) $('chatViewerNotice').classList.toggle('hidden', !(!isAdmin && !isMember));
  if ($('chatSubtitle')) {
    $('chatSubtitle').textContent = isAdmin ? 'Balas pesan dari member.' : 'Ngobrol langsung dengan admin.';
  }

  if (isAdmin) {
    loadAdminConversations();
    if (chatPollTimer) clearInterval(chatPollTimer);
    chatPollTimer = setInterval(guard('pollChat', pollChat), 3000);
  } else if (isMember) {
    loadMemberChat();
    if (chatPollTimer) clearInterval(chatPollTimer);
    chatPollTimer = setInterval(guard('pollChat', pollChat), 3000);
  } else if (chatPollTimer) {
    clearInterval(chatPollTimer);
    chatPollTimer = null;
  }

  updateChatBadge();
}

async function loadMemberChat() {
  try {
    const res = await fetch('/api/chat/messages');
    const data = await res.json();
    renderMessages('chatMessagesMember', data.messages || [], false);
    await fetch('/api/chat/read', { method: 'POST' });
    updateChatBadge();
  } catch (e) { console.error('[CHAT]', e); }
}

async function loadAdminConversations() {
  try {
    const res = await fetch('/api/chat/admin/conversations');
    const { conversations = [] } = await res.json();
    const list = $('chatConvList');
    if (!list) return;

    if (!conversations.length) {
      list.innerHTML = '<p class="empty-state">Belum ada percakapan.</p>';
      return;
    }

    list.innerHTML = conversations.map(c => `
      <div class="chat-conv-item ${currentConvId === c.id ? 'active' : ''}" data-action="chat-open" data-conv="${c.id}">
        <div class="chat-conv-top">
          <b>${escapeHtml(c.username || '-')}</b>
          ${c.unread_count > 0 ? `<span class="unread">${c.unread_count}</span>` : ''}
        </div>
        <div class="subtitle ellipsis">${escapeHtml((c.last_message || '').slice(0, 40))}</div>
      </div>`).join('');
  } catch (e) { console.error('[CHAT CONVS]', e); }
}

async function openAdminChat(convId) {
  currentConvId = convId;
  if ($('chatAdminHeader')) $('chatAdminHeader').classList.remove('hidden');
  if ($('chatAdminInputWrap')) $('chatAdminInputWrap').classList.remove('hidden');
  try {
    await fetch(`/api/chat/admin/read/${convId}`, { method: 'POST' });
    await refreshAdminChat();
    loadAdminConversations();
  } catch (e) { console.error('[CHAT OPEN]', e); }
}

async function refreshAdminChat() {
  if (!currentConvId) return;
  try {
    const res = await fetch(`/api/chat/admin/messages/${currentConvId}`);
    const data = await res.json();
    renderMessages('chatMessages', data.messages || [], true, data.conversation?.status);
    if ($('btnCloseConv')) {
      $('btnCloseConv').textContent = data.conversation?.status === 'open' ? 'Tutup Percakapan' : 'Buka Percakapan';
    }
  } catch (e) { console.error('[CHAT REFRESH]', e); }
}

async function pollChat() {
  await updateChatBadge();
  if (currentConvId) {
    await refreshAdminChat();
    loadAdminConversations();
  } else if (currentUser?.role === 'member') {
    loadMemberChat();
  }
}

async function updateChatBadge() {
  try {
    const res = await fetch('/api/chat/unread');
    const { count = 0 } = await res.json();
    const badge = $('chatBadge');
    if (!badge) return;
    if (count > 0) {
      badge.textContent = count;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  } catch (e) { /* badge bukan hal kritikal */ }
}

function renderMessages(containerId, messages, isAdmin) {
  const el = $(containerId);
  if (!el) return;

  if (!messages.length) {
    el.innerHTML = '<p class="empty-state" style="padding:40px; text-align:center;">Belum ada pesan. Mulai percakapan! 👋</p>';
    return;
  }

  el.innerHTML = messages.map(m => {
    const mine = isAdmin ? m.sender_role === 'admin' : m.sender_role === 'member';
    const name = isAdmin
      ? (m.sender_role === 'admin' ? 'Kamu' : m.sender_name)
      : (m.sender_role === 'admin' ? 'Admin' : 'Kamu');

    const t = new Date(String(m.created_at || '').replace(' ', 'T'));
    const timeStr = isNaN(t.getTime())
      ? (m.created_at || '')
      : t.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    const avatarSrc = m.sender_role === 'admin' ? '' : (m.sender_avatar || '');

    return `
    <div class="chat-msg ${mine ? 'mine' : ''}">
      ${!mine ? `<img class="avatar" src="${escapeHtml(avatarSrc)}" onerror="this.style.visibility='hidden'" alt="">` : ''}
      <div class="bubble-wrap">
        <div class="bubble">
          ${!mine ? `<div class="name">${escapeHtml(name || '')}</div>` : ''}
          ${escapeHtml(m.body || '')}
          <div class="time">${escapeHtml(timeStr)}</div>
        </div>
      </div>
    </div>`;
  }).join('');

  el.scrollTop = el.scrollHeight;
}

async function sendMemberMessage() {
  const input = $('chatMemberInput');
  const body = input ? input.value.trim() : '';
  if (!body) return;
  try {
    const res = await fetch('/api/chat/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body })
    });
    const data = await res.json();
    if (!data.success) return alert(data.error || 'Gagal mengirim');
    input.value = '';
    loadMemberChat();
  } catch (e) { alert('Gagal mengirim: ' + e.message); }
}

async function sendAdminMessage() {
  const input = $('chatAdminInput');
  const body = input ? input.value.trim() : '';
  if (!body || !currentConvId) return;
  try {
    const res = await fetch(`/api/chat/admin/messages/${currentConvId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body })
    });
    const data = await res.json();
    if (!data.success) return alert(data.error || 'Gagal mengirim');
    input.value = '';
    refreshAdminChat();
    loadAdminConversations();
  } catch (e) { alert('Gagal mengirim: ' + e.message); }
}

async function toggleConvStatus() {
  if (!currentConvId) return;
  const btn = $('btnCloseConv');
  const newStatus = btn && btn.textContent.includes('Tutup') ? 'closed' : 'open';
  try {
    await fetch(`/api/chat/admin/status/${currentConvId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });
    refreshAdminChat();
  } catch (e) { console.error('[CHAT STATUS]', e); }
}

// ================= LANDING PAGE STATS =================
async function loadLandingStats() {
  try {
    const res = await fetch('/api/public/stats');
    const data = await res.json();
    if (!data.stats) return;

    const set = (id, val) => { const el = $(id); if (el) el.textContent = val; };
    set('lp-stat-accounts', formatNumber(data.stats.totalAccounts));
    set('lp-stat-messages', formatNumber(data.stats.messagesSent));
    set('lp-stat-rate', `${data.stats.successRate}%`);
    set('lp-stat-threads', formatNumber(data.stats.activeThreads));
  } catch (e) {
    console.error('[LANDING STATS]', e);
  }
}














