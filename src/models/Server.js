const crypto = require('crypto');
const mongoose = require('mongoose');

const newWebhookToken = () => crypto.randomBytes(24).toString('hex');

// Server API eksternal yang dibaca dari menu Server (endpoint /api/status, /api/remaining, /api/jobs).
// API key tidak ikut terbaca kecuali diminta dengan .select('+apiKey'), dan tidak pernah dikirim ke browser.
const serverSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    apiUrl: { type: String, required: true, trim: true, maxlength: 500 },
    apiKey: { type: String, required: true, maxlength: 500, select: false },
    // Token rahasia di link webhook (/webhook/<token>): server mengirim hasil game ke link ini
    webhookToken: { type: String, default: newWebhookToken, unique: true, sparse: true },
    // Terima order otomatis (POST /api/link) dari antrean order
    autoDispatch: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

/**
 * Rapikan URL dasar API: wajib http/https, tanpa query, tanpa "/" dan "/api" di akhir
 * (endpoint ditambahkan sendiri, mis. "<url>/api/status"). Mengembalikan null jika tidak valid.
 */
serverSchema.statics.normalizeUrl = function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) return null;
    const pathname = u.pathname.replace(/\/+$/, '').replace(/\/api$/i, '');
    return `${u.origin}${pathname}`;
  } catch {
    return null;
  }
};

serverSchema.statics.newWebhookToken = newWebhookToken;

// Petunjuk API key untuk tampilan, mis. "••••a1b2"
serverSchema.statics.keyHint = (key) => (key ? `••••${String(key).slice(-4)}` : '');

module.exports = mongoose.model('Server', serverSchema);
