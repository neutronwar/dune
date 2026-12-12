// Klien API Duitku (API v2, tanpa POP).
// - Buat transaksi:  POST {base}/webapi/api/merchant/v2/inquiry
//                    signature = md5(merchantCode + merchantOrderId + paymentAmount + apiKey)
// - Cek status:      POST {base}/webapi/api/merchant/transactionStatus
//                    signature = md5(merchantCode + merchantOrderId + apiKey)
//                    statusCode: 00 sukses, 01 proses/menunggu, 02 gagal/dibatalkan
// - Callback (POST form): signature = md5(merchantCode + amount + merchantOrderId + apiKey), resultCode 00 = sukses
// base: sandbox https://sandbox.duitku.com, production https://passport.duitku.com
// API key tidak pernah ikut di pesan error / log.
const crypto = require('crypto');
const { duitku: cfg } = require('./config/payment');

const md5 = (s) => crypto.createHash('md5').update(String(s), 'utf8').digest('hex');
// DUITKU_API_BASE hanya untuk pengujian (server tiruan)
const baseUrl = () => (process.env.DUITKU_API_BASE || (cfg.sandbox ? 'https://sandbox.duitku.com' : 'https://passport.duitku.com')).replace(/\/+$/, '');

class DuitkuError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'DuitkuError';
    this.status = status;
  }
}

async function post(path, payload) {
  let res;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new DuitkuError(`connection to Duitku failed (${e.name === 'TimeoutError' ? 'timeout' : e.cause?.code || e.name})`);
  }
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* bukan JSON */ }
  if (!res.ok) {
    const msg = data.Message || data.statusMessage || data.message || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new DuitkuError(`Duitku: ${msg}`, res.status);
  }
  return data;
}

/**
 * Buat transaksi. Mengembalikan { reference, qrString, paymentUrl, amount }.
 * qrString diisi untuk metode QRIS; paymentUrl untuk halaman bayar Duitku / aplikasi.
 */
async function createTransaction({ merchantOrderId, amount, productDetails, email, customerVaName, merchantUserInfo }) {
  const paymentAmount = Math.round(Number(amount));
  const payload = {
    merchantCode: cfg.merchantCode,
    paymentAmount,
    paymentMethod: cfg.method,
    merchantOrderId: String(merchantOrderId),
    productDetails: String(productDetails || 'Pembayaran').slice(0, 255),
    merchantUserInfo: String(merchantUserInfo || '').slice(0, 255),
    customerVaName: String(customerVaName || 'Pelanggan').slice(0, 20),
    email,
    callbackUrl: cfg.callbackUrl,
    returnUrl: cfg.returnUrl,
    expiryPeriod: cfg.expiryMinutes,
    signature: md5(`${cfg.merchantCode}${merchantOrderId}${paymentAmount}${cfg.apiKey}`),
  };
  const data = await post('/webapi/api/merchant/v2/inquiry', payload);
  if (String(data.statusCode) !== '00') throw new DuitkuError(`Duitku: ${data.statusMessage || 'transaction rejected'}`);
  if (!data.qrString && !data.paymentUrl) throw new DuitkuError('Duitku returned neither a QR nor a payment link.');
  return {
    reference: String(data.reference || ''),
    qrString: String(data.qrString || ''),
    paymentUrl: String(data.paymentUrl || ''),
    amount: Number(data.amount) || paymentAmount,
  };
}

// Cek status transaksi. Mengembalikan { statusCode, statusMessage, reference, amount }.
async function checkStatus(merchantOrderId) {
  const data = await post('/webapi/api/merchant/transactionStatus', {
    merchantCode: cfg.merchantCode,
    merchantOrderId: String(merchantOrderId),
    signature: md5(`${cfg.merchantCode}${merchantOrderId}${cfg.apiKey}`),
  });
  return {
    statusCode: String(data.statusCode ?? ''),
    statusMessage: String(data.statusMessage || ''),
    reference: String(data.reference || ''),
    amount: Number(data.amount) || 0,
  };
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || '').toLowerCase());
  const y = Buffer.from(String(b || '').toLowerCase());
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Validasi callback dari Duitku (body form-urlencoded)
function verifyCallback(body) {
  const { merchantCode, amount, merchantOrderId, signature } = body || {};
  if (!merchantCode || !amount || !merchantOrderId || !signature) return false;
  if (!safeEqual(merchantCode, cfg.merchantCode)) return false;
  return safeEqual(signature, md5(`${merchantCode}${amount}${merchantOrderId}${cfg.apiKey}`));
}

module.exports = { createTransaction, checkStatus, verifyCallback, DuitkuError, STATUS: { SUCCESS: '00', PROCESS: '01', FAILED: '02' } };
