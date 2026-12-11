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

const formatRupiah = (n) => `Rp${Number(n || 0).toLocaleString('id-ID')}`;

module.exports = { STATUS_LABEL, initials, escapeRegex, safeRedirect, notFound, codeFromSearch, formatRupiah };
