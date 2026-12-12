// Pembayaran QRIS lewat Duitku: buat QR, batalkan, sinkronkan status, proses callback.
// Alur:
// 1. User klik "Bayar QRIS": semua order Belum bayar dikunci ke satu Payment (paymentStatus "pending"),
//    lalu transaksi dibuat di Duitku dan QR ditampilkan.
// 2. Duitku memanggil callback saat dibayar -> Payment "approved", order Lunas (otomatis, tanpa admin).
// 3. Cadangan jika callback tidak sampai (mis. aplikasi di localhost): status dicek ke Duitku
//    saat dialog Pay terbuka (dibatasi) dan oleh pengecek berkala.
// 4. QR kedaluwarsa / gagal / dibatalkan user -> order kembali Belum bayar.
//    Jika pembayaran ternyata masuk setelah itu, order tetap dilunasi (lihat settlePaid).
const mongoose = require('mongoose');
const QRCode = require('qrcode');
const Order = require('./models/Order');
const Payment = require('./models/Payment');
const duitku = require('./duitku');
const { duitku: cfg } = require('./config/payment');
const { publish } = require('./realtime');
const { priceOf, amountFor } = require('./utils/money');

const CHECK_EVERY_MS = 15 * 1000; // jarak minimal cek status ke Duitku per pembayaran
const EXPIRE_GRACE_MS = 5 * 60 * 1000; // tunggu sebentar setelah QR habis sebelum order dilepas
const FORCE_EXPIRE_MS = 60 * 60 * 1000; // jika Duitku tak bisa dihubungi selama ini setelah habis, lepas saja
const log = (...a) => console.log('[duitku]', ...a);

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

const notifyUser = (userId) => publish('order', { type: 'bulk', order: { id: null, user: String(userId) } });
const notifyAdmin = (payment) => publish('payment', { type: 'updated', id: String(payment._id) });

// Data QR untuk dialog Pay user
async function qrisPayload(p) {
  const d = p.duitku || {};
  return {
    id: String(p._id),
    price: p.price,
    amount: p.amount,
    currency: p.currency || 'IDR',
    count: p.count,
    codes: p.codes,
    method: p.method,
    reference: d.reference || '',
    paymentUrl: d.paymentUrl || '',
    expiresAt: d.expiresAt || null,
    qrImage: d.qrString ? await QRCode.toDataURL(d.qrString, { errorCorrectionLevel: 'M', margin: 2, width: 320 }) : null,
    createdAt: p.createdAt,
  };
}

// Kembalikan order milik pembayaran ini ke Belum bayar
const releaseOrders = (payment) =>
  Order.updateMany({ payment: payment._id, paymentStatus: 'pending' }, { $set: { paymentStatus: 'unpaid', payment: null } });

// Dibayar (callback / cek status 00)
async function settlePaid(paymentId, { reference } = {}) {
  const now = new Date();
  const set = { status: 'approved', reviewedAt: now, 'duitku.statusCode': '00', 'duitku.paidAt': now };
  if (reference) set['duitku.reference'] = reference;

  // Normal: masih menunggu dibayar
  let payment = await Payment.findOneAndUpdate({ _id: paymentId, gateway: 'duitku', status: 'pending' }, { $set: set }, { returnDocument: 'after' }).populate('user', 'name username');
  let late = false;
  if (!payment) {
    // Terlambat: QR sudah dianggap kedaluwarsa/dibatalkan tetapi ternyata dibayar
    payment = await Payment.findOneAndUpdate(
      { _id: paymentId, gateway: 'duitku', status: { $in: ['expired', 'cancelled'] } },
      { $set: { ...set, note: 'Dibayar setelah QR kedaluwarsa/dibatalkan.' } },
      { returnDocument: 'after' }
    ).populate('user', 'name username');
    if (!payment) return null; // sudah lunas sebelumnya / tidak ada
    late = true;
  }

  let modifiedCount;
  if (!late) {
    ({ modifiedCount } = await Order.updateMany(
      { payment: payment._id, paymentStatus: 'pending' },
      { $set: { paymentStatus: 'paid', paidAt: now, paidAmount: payment.price, paidCurrency: payment.currency || 'IDR' } }
    ));
  } else {
    // Lunasi order yang masih Belum bayar. Order yang sudah masuk QR lain / sudah lunas dibiarkan (peringatan bayar ganda dicatat di log).
    ({ modifiedCount } = await Order.updateMany(
      { _id: { $in: payment.orders }, paymentStatus: 'unpaid' },
      { $set: { paymentStatus: 'paid', paidAt: now, paidAmount: payment.price, paidCurrency: payment.currency || 'IDR', payment: payment._id } }
    ));
    log(`PERINGATAN: pembayaran ${payment._id} masuk setelah kedaluwarsa: ${modifiedCount}/${payment.count} order dilunasi, cek kemungkinan bayar ganda`);
  }

  notifyUser(payment.user?._id || payment.user);
  notifyAdmin(payment);
  return payment;
}

// QR tidak dibayar: expired (habis / gagal) atau cancelled (dibatalkan user)
async function settleUnpaid(paymentId, status, statusCode, note = '') {
  const payment = await Payment.findOneAndUpdate(
    { _id: paymentId, gateway: 'duitku', status: 'pending' },
    { $set: { status, note, reviewedAt: new Date(), ...(statusCode ? { 'duitku.statusCode': statusCode } : {}) } },
    { returnDocument: 'after' }
  );
  if (!payment) return null;
  await releaseOrders(payment);
  notifyUser(payment.user);
  notifyAdmin(payment);
  return payment;
}

/**
 * Cek status satu pembayaran pending ke Duitku lalu terapkan hasilnya.
 * Tanpa force, paling sering sekali per CHECK_EVERY_MS per pembayaran (aman dipanggil dari polling).
 */
async function syncPayment(paymentId, { force = false } = {}) {
  const now = new Date();
  const claim = { _id: paymentId, gateway: 'duitku', status: 'pending' };
  if (!force) claim.$or = [{ 'duitku.checkedAt': null }, { 'duitku.checkedAt': { $lt: new Date(now - CHECK_EVERY_MS) } }];
  const payment = await Payment.findOneAndUpdate(claim, { $set: { 'duitku.checkedAt': now } }, { returnDocument: 'after' });
  if (!payment) return Payment.findById(paymentId);

  const expiresAt = payment.duitku?.expiresAt ? new Date(payment.duitku.expiresAt) : null;
  const pastExpiry = expiresAt ? now - expiresAt : -1;

  let st;
  try {
    st = await duitku.checkStatus(payment._id);
  } catch (e) {
    log(`cek status ${payment._id} gagal:`, e.message);
    if (pastExpiry > FORCE_EXPIRE_MS) return (await settleUnpaid(payment._id, 'expired', '', 'QR kedaluwarsa.')) || payment;
    return payment;
  }

  if (st.statusCode === duitku.STATUS.SUCCESS) {
    if (st.amount && Math.round(st.amount) !== Math.round(payment.amount)) {
      log(`PERINGATAN: nominal ${payment._id} di Duitku (${st.amount}) beda dengan tagihan (${payment.amount}); tidak dilunasi otomatis.`);
      return payment;
    }
    return (await settlePaid(payment._id, { reference: st.reference })) || Payment.findById(payment._id);
  }
  if (st.statusCode === duitku.STATUS.FAILED) {
    return (await settleUnpaid(payment._id, 'expired', st.statusCode, 'QR kedaluwarsa atau pembayaran gagal.')) || Payment.findById(payment._id);
  }
  // 01 (menunggu) atau kode lain: tunggu, kecuali sudah lewat masa berlaku + toleransi
  await Payment.updateOne({ _id: payment._id }, { $set: { 'duitku.statusCode': st.statusCode } });
  if (pastExpiry > EXPIRE_GRACE_MS) return (await settleUnpaid(payment._id, 'expired', st.statusCode, 'QR kedaluwarsa.')) || payment;
  return payment;
}

// Pembayaran QR yang masih aktif milik user (status disinkronkan dulu jika perlu)
async function activeFor(userId, { sync = true } = {}) {
  const payment = await Payment.findOne({ user: userId, gateway: 'duitku', status: 'pending' }).sort({ createdAt: -1 });
  if (!payment || !sync) return payment;
  const synced = await syncPayment(payment._id).catch((e) => { log('sinkron gagal:', e.message); return payment; });
  return synced?.status === 'pending' ? synced : null;
}

const isExpired = (p) => Boolean(p?.duitku?.expiresAt && new Date(p.duitku.expiresAt) <= new Date());

// Buat QR untuk semua tagihan user saat ini. Jika sudah ada QR yang masih berlaku, kembalikan yang itu.
// QRIS hanya Rupiah: user bermata uang selain IDR ditolak (bayar manual).
async function createFor(user) {
  const pricing = priceOf(user);
  if (pricing.currency !== 'IDR') throw httpError(409, 'QRIS hanya untuk tagihan Rupiah.');
  const existing = await activeFor(user._id);
  if (existing && !isExpired(existing)) return { payment: existing, created: false };
  if (existing) {
    // QR lama sudah habis: pastikan belum dibayar, lalu lepas ordernya agar bisa dibuat QR baru
    const synced = await syncPayment(existing._id, { force: true }).catch(() => existing);
    if (synced?.status === 'pending') await settleUnpaid(existing._id, 'expired', '', 'QR kedaluwarsa.');
  }

  const paymentId = new mongoose.Types.ObjectId();
  const { modifiedCount } = await Order.updateMany(Order.billableFilter(user._id), { $set: { paymentStatus: 'pending', payment: paymentId } });
  if (!modifiedCount) {
    // Permintaan bersamaan: QR mungkin baru saja dibuat
    const again = await activeFor(user._id, { sync: false });
    if (again) return { payment: again, created: false };
    throw httpError(409, 'Tidak ada tagihan yang perlu dibayar.');
  }

  try {
    const orders = await Order.find({ payment: paymentId }).select('code').sort({ createdAt: 1 });
    const amount = amountFor(orders.length, pricing);
    const tx = await duitku.createTransaction({
      merchantOrderId: paymentId,
      amount,
      productDetails: `Pembayaran ${orders.length} order`,
      email: cfg.email || `${user.username}@duneevent.local`,
      customerVaName: user.name,
      merchantUserInfo: user.username,
    });
    const payment = await Payment.create({
      _id: paymentId,
      user: user._id,
      gateway: 'duitku',
      orders: orders.map((o) => o._id),
      codes: orders.map((o) => o.code || ''),
      count: orders.length,
      price: pricing.price,
      amount,
      currency: 'IDR',
      method: `${cfg.methodLabel} (Duitku)`.slice(0, 50),
      duitku: {
        reference: tx.reference,
        paymentMethod: cfg.method,
        qrString: tx.qrString,
        paymentUrl: tx.paymentUrl,
        expiresAt: new Date(Date.now() + cfg.expiryMinutes * 60 * 1000),
        statusCode: '01',
      },
    });
    notifyUser(user._id);
    publish('payment', { type: 'created', id: String(payment._id) });
    return { payment, created: true };
  } catch (e) {
    // Gagal: kembalikan order ke Belum bayar
    await Order.updateMany({ payment: paymentId, paymentStatus: 'pending' }, { $set: { paymentStatus: 'unpaid', payment: null } });
    if (e instanceof duitku.DuitkuError) {
      log(`buat transaksi gagal untuk @${user.username}:`, e.message);
      throw httpError(502, 'QRIS belum bisa dibuat saat ini. Coba lagi beberapa saat lagi.');
    }
    throw e;
  }
}

// User membatalkan QR aktif. Dicek dulu ke Duitku agar pembayaran yang sudah masuk tidak dibatalkan.
async function cancelFor(userId, paymentId) {
  if (!mongoose.isValidObjectId(paymentId)) throw httpError(404, 'Pembayaran tidak ditemukan.');
  const payment = await Payment.findOne({ _id: paymentId, user: userId, gateway: 'duitku' });
  if (!payment) throw httpError(404, 'Pembayaran tidak ditemukan.');
  if (payment.status !== 'pending') return payment;
  const synced = await syncPayment(payment._id, { force: true }).catch(() => payment);
  if (synced?.status !== 'pending') return synced;
  return (await settleUnpaid(payment._id, 'cancelled', '', 'Dibatalkan oleh user.')) || Payment.findById(payment._id);
}

// Callback dari Duitku (sudah divalidasi signature-nya oleh pemanggil)
async function handleCallback(body) {
  const id = String(body.merchantOrderId || '');
  if (!mongoose.isValidObjectId(id)) return { ok: false, reason: 'merchantOrderId tidak dikenal' };
  const payment = await Payment.findOne({ _id: id, gateway: 'duitku' });
  if (!payment) return { ok: false, reason: 'pembayaran tidak ditemukan' };

  if (String(body.resultCode) === '00') {
    if (Math.round(Number(body.amount)) !== Math.round(payment.amount)) {
      log(`PERINGATAN: callback ${id} nominal ${body.amount} beda dengan tagihan ${payment.amount}; tidak dilunasi otomatis.`);
      return { ok: false, reason: 'nominal tidak sesuai' };
    }
    if (await settlePaid(payment._id, { reference: String(body.reference || '') })) log(`pembayaran ${id} LUNAS (callback, ref ${body.reference || '-'})`);
    return { ok: true };
  }
  // Selain 00: pastikan lewat cek status (arti kode selain 00 di callback tidak selalu final)
  await syncPayment(payment._id, { force: true }).catch((e) => log('sinkron setelah callback gagal:', e.message));
  return { ok: true };
}

/* ---------------------------- Pengecek berkala ---------------------------- */

let timer = null;
async function sweep() {
  const now = Date.now();
  // QR pending: yang sudah habis masa berlakunya, atau belum dicek > 1 menit (callback mungkin tidak sampai)
  const due = await Payment.find({
    gateway: 'duitku',
    status: 'pending',
    $or: [{ 'duitku.expiresAt': { $lt: new Date(now) } }, { 'duitku.checkedAt': null }, { 'duitku.checkedAt': { $lt: new Date(now - 60 * 1000) } }],
  }).select('_id').limit(20);
  for (const p of due) await syncPayment(p._id).catch((e) => log('sinkron berkala gagal:', e.message));

  // Order yang terkunci ke pembayaran yang tidak pernah tersimpan (mis. server mati di tengah proses)
  const stuck = await Order.distinct('payment', { paymentStatus: 'pending', payment: { $ne: null }, updatedAt: { $lt: new Date(now - 10 * 60 * 1000) } });
  if (stuck.length) {
    const known = new Set((await Payment.find({ _id: { $in: stuck } }).select('_id')).map((p) => String(p._id)));
    const orphan = stuck.filter((id) => !known.has(String(id)));
    if (orphan.length) {
      const { modifiedCount } = await Order.updateMany({ payment: { $in: orphan }, paymentStatus: 'pending' }, { $set: { paymentStatus: 'unpaid', payment: null } });
      if (modifiedCount) log(`${modifiedCount} order tanpa data pembayaran dikembalikan ke Belum bayar`);
    }
  }
}

function start() {
  if (!cfg.enabled) {
    console.log('[duitku] DUITKU_MERCHANT_CODE / DUITKU_API_KEY kosong: memakai pembayaran manual (upload bukti bayar).');
    return;
  }
  log(`aktif (${cfg.sandbox ? 'SANDBOX' : 'PRODUCTION'}), metode ${cfg.method} ${cfg.methodLabel}, QR berlaku ${cfg.expiryMinutes} menit`);
  log(`callback URL: ${cfg.callbackUrl}`);
  if (/\/\/(localhost|127\.|0\.0\.0\.0)/.test(cfg.callbackUrl)) {
    log('callback URL tidak bisa diakses Duitku (localhost). Isi APP_URL agar lunas instan; sementara status dicek berkala.');
  }
  if (timer) return;
  timer = setInterval(() => sweep().catch((e) => log('pengecek berkala error:', e.message)), 30 * 1000);
  timer.unref?.();
}

module.exports = { start, createFor, cancelFor, activeFor, syncPayment, handleCallback, qrisPayload, isExpired };
