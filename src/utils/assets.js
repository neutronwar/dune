// URL aset statis dengan versi otomatis, mis. /js/tables.js?v=3f9a1c2e
// Cloudflare memaksa browser menyimpan CSS/JS beberapa jam (Browser Cache TTL), jadi tanpa versi browser bisa
// memakai file lama setelah deploy (mis. tabel History Webhook tidak muncul). Versi = hash isi file, jadi berubah
// tepat saat isinya berubah. Hasil disimpan per waktu modifikasi file.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const PUBLIC = path.join(ROOT, 'public');
// Sama dengan express.static /vendor/datatables di app.js
const VENDOR = {
  '/vendor/datatables/': ['datatables.net/js', 'datatables.net-dt/js', 'datatables.net-dt/css'].map((p) => path.join(ROOT, 'node_modules', p)),
};
const BOOT = Date.now().toString(36); // cadangan jika file tidak ditemukan

function fileOf(url) {
  for (const [prefix, dirs] of Object.entries(VENDOR)) {
    if (!url.startsWith(prefix)) continue;
    const name = url.slice(prefix.length);
    for (const dir of dirs) {
      const f = path.join(dir, name);
      if (fs.existsSync(f)) return f;
    }
    return null;
  }
  const f = path.join(PUBLIC, url);
  return f.startsWith(PUBLIC) && fs.existsSync(f) ? f : null;
}

const cache = new Map(); // url -> { mtimeMs, v }
function asset(url) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.includes('?')) return url;
  let v = BOOT;
  try {
    const f = fileOf(url);
    if (f) {
      const { mtimeMs } = fs.statSync(f);
      const hit = cache.get(url);
      if (hit && hit.mtimeMs === mtimeMs) v = hit.v;
      else {
        v = crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex').slice(0, 8);
        cache.set(url, { mtimeMs, v });
      }
    }
  } catch {
    /* pakai BOOT */
  }
  return `${url}?v=${v}`;
}

module.exports = { asset };
