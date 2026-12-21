// Klien API Binance (akun biasa, API key dengan izin baca saja) untuk membaca USDT yang masuk:
// - Binance Pay:    GET /sapi/v1/pay/transactions       (kirim lewat Pay ID; amount positif = uang masuk)
// - Deposit alamat: GET /sapi/v1/capital/deposit/hisrec (status 1 = berhasil)
// Permintaan ditandatangani HMAC-SHA256 atas query string (parameter signature), API key di header X-MBX-APIKEY.
// API key & secret tidak pernah ikut di pesan error / log.
const crypto = require('crypto');
const { binanceAuto: cfg } = require('./config/payment');

const TIMEOUT_MS = 10 * 1000;
const RECV_WINDOW = 10 * 1000;
const PAY_LIMIT = 100; // maksimum per permintaan

class BinanceError extends Error {
  constructor(message, code = 0) {
    super(message);
    this.name = 'BinanceError';
    this.code = code;
  }
}

const EXPLAIN = {
  '-2014': 'Binance rejected the API key format. Check BINANCE_API_KEY.',
  '-2015': 'Binance rejected the API key. Check the key, its IP restriction, and that Enable Reading is on.',
  '-1022': 'Binance rejected the signature. Check BINANCE_API_SECRET.',
};

let hostIndex = 0; // alamat terakhir yang berhasil dipakai
let offset = null; // selisih jam Binance - jam server ini (ms)

// GET ke Binance; pindah ke alamat resmi berikutnya jika alamat ini tidak bisa dihubungi
async function get(path, query = '', headers = {}) {
  const first = hostIndex;
  let last;
  for (let i = 0; i < cfg.hosts.length; i++) {
    const index = (first + i) % cfg.hosts.length;
    let res;
    let text;
    try {
      res = await fetch(`${cfg.hosts[index]}${path}${query ? `?${query}` : ''}`, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
    } catch (e) {
      last ??= new BinanceError(`Could not reach Binance (${e.name === 'TimeoutError' ? 'timeout' : e.cause?.code || e.name}).`);
      continue;
    }
    let data = null;
    try { data = JSON.parse(text); } catch { /* bukan JSON */ }
    if (data === null) { // mis. halaman blokir dari penyedia internet
      last = new BinanceError(`Binance sent an unexpected reply (HTTP ${res.status}).`);
      continue;
    }
    hostIndex = index;
    if (!res.ok) {
      const code = Number(data.code) || 0;
      throw new BinanceError(EXPLAIN[code] || `Binance: ${String(data.msg || `HTTP ${res.status}`).slice(0, 200)}`, code);
    }
    return data;
  }
  throw last;
}

async function syncClock() {
  const before = Date.now();
  const { serverTime } = await get('/api/v3/time');
  if (!Number.isFinite(serverTime)) throw new BinanceError('Binance did not send its server time.');
  // Alamat pertama bisa habis waktu dulu, jadi titik tengah permintaan hanya dipakai jika balasannya cepat
  const now = Date.now();
  offset = serverTime - (now - before < 2000 ? Math.round((before + now) / 2) : now);
}

async function signed(path, params = {}, retry = true) {
  if (offset === null) await syncClock();
  const query = new URLSearchParams({ ...params, recvWindow: RECV_WINDOW, timestamp: Date.now() + offset }).toString();
  const signature = crypto.createHmac('sha256', cfg.apiSecret).update(query).digest('hex');
  try {
    return await get(path, `${query}&signature=${signature}`, { 'X-MBX-APIKEY': cfg.apiKey });
  } catch (e) {
    if (e.code !== -1021 || !retry) throw e;
    offset = null; // jam bergeser: samakan lagi lalu coba sekali
    return signed(path, params, false);
  }
}

// Riwayat Pay pada rentang waktu; jika penuh (100), rentangnya dibelah dua supaya tidak ada yang terlewat
async function payRows(startTime, endTime) {
  const reply = await signed('/sapi/v1/pay/transactions', { startTime, endTime, limit: PAY_LIMIT });
  if (reply.code !== '000000' || !Array.isArray(reply.data)) throw new BinanceError(`Binance Pay: ${String(reply.message || 'unexpected reply').slice(0, 200)}`);
  if (reply.data.length < PAY_LIMIT || endTime - startTime < 2000) return reply.data;
  const middle = Math.floor((startTime + endTime) / 2);
  return [...(await payRows(startTime, middle)), ...(await payRows(middle + 1, endTime))];
}

/**
 * USDT yang masuk sejak waktu tertentu (jam server ini): [{ id, amount, at, source }], amount = teks 8 desimal.
 * Hanya sumber yang dipakai (Pay ID dan/atau alamat deposit) yang dibaca.
 */
async function incoming(since) {
  if (offset === null) await syncClock();
  const startTime = since.getTime() + offset;
  const endTime = Date.now() + offset;
  const out = [];
  if (cfg.usePay) {
    for (const r of await payRows(startTime, endTime)) {
      // Pengembalian dana / dana tertahan bukan pembayaran
      if (r.currency !== 'USDT' || !(Number(r.amount) > 0) || /REFUND|_RF$|HOLDING/.test(r.orderType || '')) continue;
      out.push({ id: String(r.transactionId), amount: Number(r.amount).toFixed(8), at: new Date(r.transactionTime - offset), source: 'Binance Pay' });
    }
  }
  if (cfg.useDeposit) {
    const rows = await signed('/sapi/v1/capital/deposit/hisrec', { coin: 'USDT', status: 1, startTime, endTime, limit: 1000 });
    if (!Array.isArray(rows)) throw new BinanceError('Binance deposit history: unexpected reply.');
    for (const r of rows) {
      if (r.coin !== 'USDT' || r.status !== 1 || !(Number(r.amount) > 0)) continue;
      out.push({ id: String(r.txId || r.id), amount: Number(r.amount).toFixed(8), at: new Date(r.insertTime - offset), source: `Deposit ${r.network || ''}`.trim() });
    }
  }
  return out;
}

// Izin API key: { enableReading, enableWithdrawals, ipRestrict, ... }
const restrictions = () => signed('/sapi/v1/account/apiRestrictions');

module.exports = { incoming, restrictions, BinanceError };
