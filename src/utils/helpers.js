const STATUS_LABEL = {
  pending: 'Menunggu',
  processing: 'Diproses',
  completed: 'Selesai',
  cancelled: 'Dibatalkan',
};

function initials(name = '') {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Hanya izinkan redirect ke path internal
function safeRedirect(target, fallback) {
  if (typeof target === 'string' && /^\/(?![/\\])/.test(target)) return target;
  return fallback;
}

// Terima "example.com/x" atau "https://example.com/x"; hanya http/https. Mengembalikan null jika tidak valid.
function normalizeLink(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 2048) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return null;
  return url.toString();
}

function notFound(message = 'Data tidak ditemukan.') {
  return Object.assign(new Error(message), { status: 404 });
}

// Ambil nilai code= dari teks pencarian yang berupa link (dengan/tanpa https://). null jika tidak ada.
function codeFromSearch(q) {
  const m = /[?&]code=([^&#\s]+)/i.exec(String(q ?? ''));
  if (!m) return null;
  let code;
  try { code = decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch { code = m[1]; }
  return code.trim().slice(0, 200) || null;
}

const { formatMoney, formatTotals, CURRENCIES, CURRENCY_CODES, DEFAULT_PRICE } = require('./money');

const formatRupiah = (n) => formatMoney(n, 'IDR');

module.exports = {
  STATUS_LABEL, initials, escapeRegex, safeRedirect, notFound, codeFromSearch, formatRupiah, normalizeLink,
  formatMoney, formatTotals, CURRENCIES, CURRENCY_CODES, DEFAULT_PRICE,
};
