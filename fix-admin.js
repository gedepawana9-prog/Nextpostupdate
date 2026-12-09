// fix-admin.js — node fix-admin.js
require('dotenv').config();
const db = require('./src/db/database');

const ids = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);

if (!ids.length) {
  console.log('⚠️ ADMIN_IDS kosong di .env!');
} else {
  ids.forEach(id => {
    db.prepare(`UPDATE users SET role = 'admin' WHERE discord_id = ?`).run(id);
    console.log(`👑 Admin dikembalikan: ${id}`);
  });
}

// Tampilkan hasil
console.log('\nDaftar user sekarang:');
db.prepare('SELECT discord_id, username, role FROM users').all().forEach(u => {
  console.log(`  ${u.username} (${u.discord_id}) → ${u.role}`);
});