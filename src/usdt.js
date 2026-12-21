// Pembayaran USDT otomatis lewat akun Binance biasa (aktif jika BINANCE_API_KEY & BINANCE_API_SECRET diisi).
// Alur:
// 1. User klik "Pay with Binance": semua order USD Belum bayar dikunci ke satu Payment, dan user mendapat nominal unik
//    (tagihan + 0,0001 s.d. 0,0099 USDT). Nominal itu (binance.slot) hanya dipegang satu pembayaran pada satu waktu.
// 2. Uang masuk di Binance dibaca berkala. Yang nominalnya sama persis melunasi pembayaran itu.
// 3. Tidak dibayar sampai batas waktu: order kembali Belum bayar. Nominalnya tetap dipegang LATE_MS supaya uang yang
//    terlambat masuk tetap dikenali, dan dipakai lagi jika user yang sama membuat pembayaran dengan total yang sama.
// 4. Nominal tidak cocok / tidak terdeteksi: user upload bukti untuk pembayaran yang sama, admin yang memeriksa.
// Satu transaksi Binance hanya bisa melunasi satu pembayaran (index unik binance.transactionId).
const mongoose = require('mongoose');
const Order = require('./models/Order');
const Payment = require('./models/Payment');
const binance = require('./binance');
const { binanceAuto: cfg } = require('./config/payment');
const { applyPaid, releaseOrders, releaseOrphans, notifyUser, notifyAdmin, httpError } = require('./settle');
const { publish } = require('./realtime');

const EVERY_MS = 30 * 1000;
const MIN_GAP_MS = 15 * 1000; // jarak minimal antar pengecekan saat dialog Pay terbuka
const PAGE_WAIT_MS = 2000; // halaman user tidak menunggu Binance lebih lama dari ini
const LATE_MS = 24 * 60 * 60 * 1000;
const FORCE_EXPIRE_MS = 60 * 60 * 1000; // Binance tak bisa dihubungi selama ini setelah batas waktu: lepas saja ordernya
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const SKEW_MS = 60 * 1000;
const SUFFIXES = 99; // 0,0001 .. 0,0099
const NOT_RECEIVED = 'No payment was received in time.';
const log = (...a) => console.log('[binance]', ...a);

const state = { error: '', warning: '', checkedAt: null }; // untuk menu Payments admin
const isExpired = (p) => Boolean(p.binance?.expiresAt && p.binance.expiresAt <= new Date());

// Data untuk dialog Pay user
const payload = (p) => ({
  id: String(p._id),
  price: p.price,
  ...Payment.breakdown(p),
  amount: p.amount,
  payAmount: p.binance.payAmount, // nominal unik yang harus dikirim
  currency: p.currency,
  count: p.count,
  codes: p.codes,
  expiresAt: p.binance.expiresAt,
});

/* ------------------------------- Pencocokan ------------------------------- */

async function settle(payment, tx) {
  const now = new Date();
  const late = ['expired', 'cancelled'].includes(payment.status);
  let done;
  try {
    done = await Payment.findOneAndUpdate(
      { _id: payment._id, status: payment.status, 'binance.slot': payment.binance.slot },
      {
        $set: {
          status: 'approved',
          reviewedAt: now,
          note: late ? 'Paid after the request expired/was cancelled.' : '',
          'binance.transactionId': tx.id,
          'binance.source': tx.source,
          'binance.paidAt': tx.at,
        },
        $unset: { 'binance.slot': 1 },
      },
      { returnDocument: 'after' }
    ).populate('user', 'name username');
  } catch (e) {
    if (e.code === 11000) return false; // transaksi ini sudah dipakai pembayaran lain
    throw e;
  }
  if (!done) return false;
  const settled = await applyPaid(done, { now, late });
  log(`payment ${done._id} PAID: ${done.binance.payAmount} USDT, ${tx.source}, ${tx.id}`);
  if (settled !== done.count) log(`WARNING: payment ${done._id}: ${settled}/${done.count} orders settled, check for possible double payment`);
  return true;
}

async function runCheck() {
  const startedAt = new Date();
  const waiting = await Payment.find({ 'binance.slot': { $type: 'string' }, status: { $in: ['pending', 'expired', 'cancelled'] } });
  if (!waiting.length) return;
  let ok = false;
  try {
    const oldest = Math.min(...waiting.map((p) => p.binance.since.getTime()));
    const rows = await binance.incoming(new Date(Math.max(oldest - SKEW_MS, startedAt - LOOKBACK_MS)));
    const bySlot = new Map(waiting.map((p) => [Number(p.binance.slot).toFixed(8), p]));
    const used = new Set(await Payment.distinct('binance.transactionId', { 'binance.transactionId': { $in: rows.map((r) => r.id) } }));
    for (const tx of rows) {
      const p = bySlot.get(tx.amount);
      if (!p || used.has(tx.id) || tx.at.getTime() < p.binance.since.getTime() - SKEW_MS) continue;
      if (await settle(p, tx)) bySlot.delete(tx.amount);
    }
    ok = true;
    state.error = '';
    state.checkedAt = startedAt;
  } catch (e) {
    if (!(e instanceof binance.BinanceError)) throw e;
    if (state.error !== e.message) log('check failed:', e.message);
    state.error = e.message;
  }
  // Batas waktu lewat: hanya setelah pengecekan yang berhasil sesudahnya (atau Binance lama tak terjangkau)
  for (const p of waiting) {
    if (p.gateway !== 'binance' || p.status !== 'pending' || p.binance.expiresAt > startedAt) continue;
    if (ok || startedAt - p.binance.expiresAt > FORCE_EXPIRE_MS) await settleUnpaid(p._id, 'expired', NOT_RECEIVED);
  }
}

let running = null;
let lastRun = 0;
/** Cek uang masuk sekarang. Panggilan bersamaan memakai pengecekan yang sama; gap = jarak minimal dari yang terakhir. */
function check(gap = 0) {
  if (running) return running;
  if (Date.now() - lastRun < gap) return Promise.resolve();
  lastRun = Date.now();
  running = runCheck().finally(() => { running = null; });
  return running;
}

// Untuk halaman user: ikut memicu pengecekan, tetapi tidak menunggu lama jika Binance lambat
const checkBriefly = () => Promise.race([
  check(MIN_GAP_MS).catch((e) => log('check error:', e.message)),
  new Promise((resolve) => { setTimeout(resolve, PAGE_WAIT_MS); }),
]);

/* ---------------------------- Aksi pembayaran user ---------------------------- */

async function settleUnpaid(id, status, note) {
  const p = await Payment.findOneAndUpdate(
    { _id: id, gateway: 'binance', status: 'pending' },
    { $set: { status, note, reviewedAt: new Date() } },
    { returnDocument: 'after' }
  );
  if (!p) return null;
  await releaseOrders(p);
  notifyUser(p.user);
  notifyAdmin(p);
  return p;
}

const pendingOf = (userId) => Payment.findOne({ user: userId, gateway: 'binance', status: 'pending' }).sort({ createdAt: -1 });

async function activeFor(userId, { sync = true } = {}) {
  const p = await pendingOf(userId);
  if (!p || !sync) return p;
  await checkBriefly();
  return pendingOf(userId);
}

// Pegang nominal unik untuk total ini: nominal lama milik user yang sama jika masih ada, selain itu yang belum dipakai
async function reserve(fields) {
  const now = new Date();
  const make = (slot, since) => Payment.create({
    ...fields,
    binance: { payAmount: slot, slot, since, expiresAt: new Date(now.getTime() + cfg.expiryMinutes * 60 * 1000) },
  });
  const old = await Payment.findOneAndUpdate(
    { user: fields.user, amount: fields.amount, status: { $in: ['expired', 'cancelled'] }, 'binance.slot': { $type: 'string' } },
    { $unset: { 'binance.slot': 1 } },
    { returnDocument: 'before' }
  );
  if (old) {
    try { return await make(old.binance.slot, old.binance.since); } catch (e) { if (e.code !== 11000) throw e; }
  }
  const cents = Math.round(fields.amount * 100);
  const first = Math.floor(Math.random() * SUFFIXES);
  for (let i = 0; i < SUFFIXES; i++) {
    const extra = ((first + i) % SUFFIXES) + 1;
    try {
      return await make(((cents * 100 + extra) / 10000).toFixed(4), now);
    } catch (e) {
      if (e.code !== 11000) throw e;
    }
  }
  throw httpError(409, 'Too many payments of this amount are open right now. Please try again later.');
}

/** Buat pembayaran untuk tagihan USD user (atau kembalikan yang masih berlaku). */
async function createFor(user) {
  await Payment.init(); // index unik harus sudah ada
  const existing = await activeFor(user._id, { sync: false });
  if (existing && !isExpired(existing)) return { payment: existing, created: false };
  if (existing) {
    await check();
    await settleUnpaid(existing._id, 'expired', NOT_RECEIVED);
  }
  const bill = await Order.billOf(user._id);
  if (bill.count && bill.currency !== 'USD') throw httpError(409, 'Binance payment is only for USD bills.');
  const paymentId = new mongoose.Types.ObjectId();
  const { modifiedCount } = bill.count
    ? await Order.updateMany(bill.filter, { $set: { paymentStatus: 'pending', payment: paymentId } })
    : { modifiedCount: 0 };
  if (!modifiedCount) {
    const again = await pendingOf(user._id); // permintaan bersamaan
    if (again) return { payment: again, created: false };
    throw httpError(409, 'There is no bill to pay.');
  }
  try {
    const orders = await Order.find({ payment: paymentId }).select('code price').sort({ createdAt: 1 });
    const payment = await reserve({ _id: paymentId, user: user._id, gateway: 'binance', ...Payment.billOf(orders, 'USD'), method: 'USDT (Binance)' });
    notifyUser(user._id);
    publish('payment', { type: 'created', id: String(payment._id) });
    return { payment, created: true };
  } catch (e) {
    await releaseOrders({ _id: paymentId });
    throw e;
  }
}

// Dicek dulu ke Binance agar pembayaran yang sudah masuk tidak dibatalkan
async function cancelFor(userId, id) {
  const mine = mongoose.isValidObjectId(id) && (await Payment.findOne({ _id: id, user: userId, 'binance.payAmount': { $type: 'string' } }));
  if (!mine) throw httpError(404, 'Payment not found.');
  if (mine.status !== 'pending' || mine.gateway !== 'binance') return mine;
  await check();
  return (await settleUnpaid(id, 'cancelled', 'Cancelled by user.')) || Payment.findById(id);
}

/**
 * Bukti bayar untuk pembayaran yang belum terdeteksi: diperiksa admin seperti pembayaran manual, tetapi tetap lunas
 * otomatis jika uangnya kemudian terdeteksi. null jika pembayaran itu sudah selesai.
 */
async function attachProof(payment, proof) {
  const p = await Payment.findOneAndUpdate(
    { _id: payment._id, gateway: 'binance', status: 'pending' },
    { $set: { gateway: 'manual', proof }, $unset: { 'binance.expiresAt': 1 } },
    { returnDocument: 'after' }
  );
  if (p) {
    notifyUser(p.user);
    notifyAdmin(p);
  }
  return p;
}

/* ---------------------------- Pengecek berkala ---------------------------- */

async function sweep() {
  await check(EVERY_MS / 2);
  await Payment.updateMany(
    { status: { $in: ['expired', 'cancelled'] }, 'binance.slot': { $type: 'string' }, reviewedAt: { $lt: new Date(Date.now() - LATE_MS) } },
    { $unset: { 'binance.slot': 1 } }
  );
  await releaseOrphans(log);
}

// Cek API key saat aplikasi mulai, supaya salah konfigurasi langsung terlihat di menu Payments
async function verifyKey() {
  try {
    const r = await binance.restrictions();
    state.warning = r.enableWithdrawals ? 'This Binance API key can withdraw funds. Replace it with one that only has Enable Reading.' : '';
    state.error = r.enableReading === false ? 'Enable Reading is off for this Binance API key.' : '';
    state.checkedAt = new Date();
  } catch (e) {
    state.error = e.message;
  }
  if (state.error || state.warning) log('WARNING:', state.error || state.warning);
  else log('API key accepted');
}

async function start() {
  if (!cfg.enabled) {
    // API key dihapus: pembayaran yang masih menunggu dilepas supaya user bisa membayar dengan cara manual
    for (const p of await Payment.find({ gateway: 'binance', status: 'pending' }).select('_id')) await settleUnpaid(p._id, 'expired', 'Automatic Binance payment was turned off.');
    if (cfg.apiKey || cfg.apiSecret) log('automatic USDT is OFF: fill in BINANCE_API_KEY, BINANCE_API_SECRET, and PAYMENT_BINANCE_PAY_ID or PAYMENT_USDT_ADDRESS.');
    return;
  }
  log(`automatic USDT active (${[cfg.usePay && 'Binance Pay', cfg.useDeposit && 'deposit address'].filter(Boolean).join(' + ')}), valid for ${cfg.expiryMinutes} minutes`);
  verifyKey();
  setInterval(() => sweep().catch((e) => log('periodic check error:', e.message)), EVERY_MS).unref?.();
}

const status = () => ({ enabled: cfg.enabled, ...state });

module.exports = { start, check, createFor, cancelFor, activeFor, attachProof, payload, isExpired, status };
