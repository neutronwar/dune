const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { requireAuth } = require('../middleware/auth');
const { publish, publishOrder, orderPayload } = require('../realtime');
const payConfig = require('../config/payment');
const { detectImage, saveProof, removeProof } = require('../utils/proofs');
const { normalizeLink } = require('../utils/helpers');
const { formatMoney, priceOf, amountFor, roundMoney } = require('../utils/money');
const qris = require('../qris');
const dispatcher = require('../dispatcher');
const duitku = require('../duitku');

const router = express.Router();

// Data pembayaran untuk view (tanpa API key). Cara bayar mengikuti mata uang user (USD selalu manual).
function payViewOf(user) {
  const { price, currency } = priceOf(user);
  const how = payConfig.forCurrency(currency);
  return {
    gateway: how.gateway,
    methodLabel: payConfig.duitku.methodLabel,
    method: how.method,
    account: how.account,
    name: how.name,
    binance: how.binance, // USD: tujuan USDT (Binance Pay ID / alamat deposit + jaringan)
    proofMaxMb: payConfig.proofMaxMb,
    price,
    currency,
  };
}

// Batas tagihan belum lunas (USD): { limit, used, price, currency, canOrder } atau null jika tanpa batas.
// used = order belum lunas (Unpaid + menunggu verifikasi, tidak dibatalkan) x harga user saat ini.
async function unpaidLimitOf(user) {
  const pricing = priceOf(user);
  const limit = payConfig.unpaidLimit[pricing.currency];
  if (!limit) return null;
  const count = await Order.countDocuments({ user: user._id, paymentStatus: { $in: ['unpaid', 'pending'] }, status: { $ne: 'cancelled' } });
  const used = amountFor(count, pricing);
  return { limit, used, price: pricing.price, currency: pricing.currency, canOrder: roundMoney(used + pricing.price, pricing.currency) <= limit };
}

const limitError = (l) =>
  `Your unpaid bill is ${formatMoney(l.used, l.currency)} (limit ${formatMoney(l.limit, l.currency)}). Pay your current bill before placing new orders.`;

const renderPage = async (req, res, { status = 200, error = null, link = '' } = {}) => {
  const pay = payViewOf(req.user);
  const limit = await unpaidLimitOf(req.user);
  res.status(status).render('user/dashboard', { title: 'Orders', orderError: error, link, price: pay.price, currency: pay.currency, pay, limit });
};

router.get('/dashboard', requireAuth, (req, res) => renderPage(req, res));

// Data tabel riwayat order (DataTables, diproses di browser)
router.get('/api/orders', requireAuth, async (req, res) => {
  const orders = await Order.find({ user: req.user._id }).select('-link').sort({ createdAt: -1 }).limit(1000);
  // Link sengaja tidak dikirim ke member; hanya code
  res.json({ data: orders.map((o) => ({ ...orderPayload(o), code: o.code, createdAt: o.createdAt })) });
});

// Ringkasan tagihan untuk tombol Pay: jumlah order belum dibayar x harga per order user ini
router.get('/api/payment', requireAuth, async (req, res) => {
  const filter = Order.billableFilter(req.user._id);
  const pay = payViewOf(req.user);
  // QR aktif (status disinkronkan ke Duitku lebih dulu, dibatasi agar tidak terlalu sering)
  const active = pay.gateway === 'duitku' ? await qris.activeFor(req.user._id) : null;
  const [count, orders, pending, latest] = await Promise.all([
    Order.countDocuments(filter),
    Order.find(filter).select('code createdAt').sort({ createdAt: -1 }).limit(100),
    Payment.aggregate([
      { $match: { user: req.user._id, status: 'pending', ...Payment.MANUAL } },
      { $group: { _id: { $ifNull: ['$currency', 'IDR'] }, count: { $sum: '$count' }, amount: { $sum: '$amount' }, proofs: { $sum: 1 } } },
      { $sort: { proofs: -1 } },
    ]),
    Payment.findOne({ user: req.user._id }).sort({ createdAt: -1 }).select('status amount currency count note gateway createdAt reviewedAt'),
  ]);
  const pend = {
    orders: pending.reduce((n, r) => n + r.count, 0),
    proofs: pending.reduce((n, r) => n + r.proofs, 0),
    amount: pending[0]?.amount || 0,
    currency: pending[0]?._id || pay.currency,
  };
  res.json({
    gateway: pay.gateway, // 'duitku' (QRIS) atau 'manual' (upload bukti)
    methodLabel: payConfig.duitku.methodLabel,
    qris: active ? await qris.qrisPayload(active) : null,
    count,
    currency: pay.currency,
    price: pay.price,
    total: amountFor(count, pay),
    orders: orders.map((o) => ({ id: String(o._id), code: o.code, createdAt: o.createdAt })),
    // Tujuan transfer
    account: { method: pay.method, number: pay.account, name: pay.name },
    binance: pay.binance,
    proofMaxMb: payConfig.proofMaxMb,
    // Batas tagihan belum lunas (USD), untuk info di dialog order
    limit: await unpaidLimitOf(req.user),
    // Bukti bayar yang sedang menunggu verifikasi
    pending: pend,
    // Bukti bayar terakhir (untuk menampilkan status/alasan ditolak)
    latest: latest
      ? { status: latest.status, gateway: latest.gateway || 'manual', amount: latest.amount, currency: latest.currency || 'IDR', count: latest.count, note: latest.note, createdAt: latest.createdAt, reviewedAt: latest.reviewedAt }
      : null,
  });
});

/* ------------------------------ Bukti bayar ------------------------------ */

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: payConfig.proofMaxMb * 1024 * 1024, files: 1, fields: 5 },
  defParamCharset: 'utf8',
}).single('proof');

const wantsJson = (req) => (req.get('Accept') || '').includes('application/json');
function payReply(req, res, { ok = true, status, message, data = {} }) {
  if (wantsJson(req)) return res.status(status || (ok ? 200 : 400)).json(ok ? { ok, message, ...data } : { ok, error: message });
  req.flash(ok ? 'success' : 'error', message);
  res.redirect('/dashboard');
}

// User mengirim bukti bayar untuk SEMUA tagihannya saat ini (order belum dibayar).
// Hanya jika cara bayar user manual (Duitku tidak aktif, atau mata uang user USD).
router.post('/payments', requireAuth, (req, res, next) => {
  if (payViewOf(req.user).gateway === 'duitku') {
    return payReply(req, res, { ok: false, status: 409, message: `Manual payment is not available. Pay with ${payConfig.duitku.methodLabel} in the Pay menu.` });
  }
  proofUpload(req, res, async (err) => {
    try {
      if (err) {
        const tooBig = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
        return payReply(req, res, { ok: false, status: tooBig ? 413 : 400, message: tooBig ? `Payment proof must be at most ${payConfig.proofMaxMb} MB.` : 'Payment proof upload failed.' });
      }
      if (!req.file) return payReply(req, res, { ok: false, status: 422, message: 'Choose a payment proof photo/screenshot first.' });
      const mimetype = detectImage(req.file.buffer);
      if (!mimetype) return payReply(req, res, { ok: false, status: 422, message: 'Payment proof must be an image (JPG, PNG, or WEBP).' });

      // Kunci order yang ditagih ke bukti ini secara atomik (order yang sama tidak bisa masuk dua bukti)
      const paymentId = new mongoose.Types.ObjectId();
      const { modifiedCount } = await Order.updateMany(Order.billableFilter(req.user._id), { $set: { paymentStatus: 'pending', payment: paymentId } });
      if (!modifiedCount) return payReply(req, res, { ok: false, status: 409, message: 'There is no bill to pay.' });

      let storedName = null;
      let payment;
      try {
        const orders = await Order.find({ payment: paymentId }).select('code').sort({ createdAt: 1 });
        storedName = await saveProof(req.file.buffer);
        const pay = payViewOf(req.user);
        payment = await Payment.create({
          _id: paymentId,
          user: req.user._id,
          orders: orders.map((o) => o._id),
          codes: orders.map((o) => o.code || ''),
          count: orders.length,
          price: pay.price,
          amount: amountFor(orders.length, pay),
          currency: pay.currency,
          method: pay.method,
          proof: { storedName, originalName: String(req.file.originalname || '').slice(0, 255), mimetype, size: req.file.size },
        });
      } catch (e) {
        // Gagal menyimpan: kembalikan order ke Belum bayar
        await Order.updateMany({ payment: paymentId, paymentStatus: 'pending' }, { $set: { paymentStatus: 'unpaid', payment: null } });
        await removeProof(storedName);
        throw e;
      }

      publish('order', { type: 'bulk', order: { id: null, user: String(req.user._id) } }); // tabel user & admin
      publish('payment', { type: 'created', id: String(payment._id) }); // halaman Pembayaran admin

      payReply(req, res, {
        status: 201,
        message: `Payment proof submitted. ${formatMoney(payment.amount, payment.currency)} for ${payment.count} order(s) is being verified by the admin.`,
        data: { payment: { id: String(payment._id), amount: payment.amount, currency: payment.currency, count: payment.count } },
      });
    } catch (e) {
      next(e);
    }
  });
});

/* ---------------------------- QRIS (Duitku) ---------------------------- */

const qrisError = (res, e) => {
  if (e.expose) return res.status(e.status || 400).json({ ok: false, error: e.message });
  throw e;
};

// Buat QR untuk semua tagihan saat ini (atau kembalikan QR yang masih berlaku)
router.post('/payments/qris', requireAuth, async (req, res) => {
  if (payConfig.gateway !== 'duitku') return res.status(409).json({ ok: false, error: 'QRIS payment is not active.' });
  if (payViewOf(req.user).gateway !== 'duitku') return res.status(409).json({ ok: false, error: 'Your bill is in USD: pay with USDT via Binance, then upload the payment proof.' });
  try {
    const { payment, created } = await qris.createFor(req.user);
    res.status(created ? 201 : 200).json({
      ok: true,
      message: created ? `QR for ${formatMoney(payment.amount, payment.currency)} (${payment.count} order(s)) is ready to pay.` : 'Showing the QR that is still valid.',
      qris: await qris.qrisPayload(payment),
    });
  } catch (e) {
    qrisError(res, e);
  }
});

// Batalkan QR aktif: order kembali Belum bayar
router.post('/payments/:id/cancel', requireAuth, async (req, res) => {
  try {
    const p = await qris.cancelFor(req.user._id, req.params.id);
    const message = {
      cancelled: 'QR cancelled. Orders are back to Unpaid.',
      approved: 'This payment has already been received, orders are Paid.',
      expired: 'QR has expired. Orders are back to Unpaid.',
    }[p?.status] || 'Payment status updated.';
    res.json({ ok: true, status: p?.status, message });
  } catch (e) {
    qrisError(res, e);
  }
});

// Callback dari server Duitku (tanpa login; keaslian dicek dari signature)
router.post('/payments/duitku/callback', async (req, res) => {
  if (payConfig.gateway !== 'duitku') return res.status(404).send('Not found');
  if (!duitku.verifyCallback(req.body)) {
    console.log('[duitku] callback rejected: invalid signature/merchantCode');
    return res.status(400).send('Invalid signature');
  }
  const result = await qris.handleCallback(req.body);
  if (!result.ok) console.log(`[duitku] callback ${req.body.merchantOrderId}: ${result.reason}`);
  res.status(200).send('SUCCESS');
});

// Lapor kurang: order Selesai dibuka lagi menjadi Diproses agar diproses ulang.
// short = jumlah klik yang kurang (1..target); progres dimundurkan menjadi target - short.
router.post('/orders/:id/report', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ ok: false, error: 'Order not found.' });
  const order = await Order.findOne({ _id: req.params.id, user: req.user._id });
  if (!order) return res.status(404).json({ ok: false, error: 'Order not found.' });
  if (order.status !== 'completed') {
    return res.status(409).json({ ok: false, error: 'Shortfall reports are only for Completed orders.' });
  }
  const target = order.target || Order.DEFAULT_TARGET;
  const short = Math.min(target, Math.max(1, parseInt(req.body.short, 10) || target));
  const note = String(req.body.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const report = { short, note, at: new Date() };

  // Atomik: hanya jika masih Selesai (aman dari klik ganda)
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, user: req.user._id, status: 'completed' },
    { $set: { status: 'processing', clicks: Math.max(0, target - short), report }, $inc: { reportCount: 1 } },
    { returnDocument: 'after' }
  );
  if (!updated) return res.status(409).json({ ok: false, error: 'This order has already been reported or is being processed.' });

  publishOrder('updated', updated);
  // Order yang sebelumnya dikirim ke server API: kirim ulang agar diproses lagi
  if (updated.dispatch) await dispatcher.queue(updated._id);
  res.json({
    ok: true,
    message: `Report sent. Order ${updated.code || ''} is back to Processing (${updated.clicks}/${target}).`.replace('  ', ' '),
    order: { ...orderPayload(updated), code: updated.code, createdAt: updated.createdAt },
  });
});

router.post('/orders', requireAuth, async (req, res) => {
  const link = normalizeLink(req.body.link);
  // Link wajib valid DAN memiliki parameter ?code=...; jika tidak, order tidak dibuat
  if (!link || !Order.extractCode(link)) {
    return renderPage(req, res, {
      status: 422,
      error: 'Invalid link. The link must contain a code, for example: https://lordsmobile.igg.com/event/crystal_rain_game/?code=19774_2347fi',
      link: String(req.body.link || ''),
    });
  }
  // Batas tagihan belum lunas (USD): tolak order baru jika melebihi batas
  const limit = await unpaidLimitOf(req.user);
  if (limit && !limit.canOrder) return renderPage(req, res, { status: 403, error: limitError(limit), link: String(req.body.link || '') });
  // Order baru langsung masuk antrean pengiriman ke server API (src/dispatcher.js)
  const order = await Order.create({ user: req.user._id, link, ...dispatcher.queueSet() });
  publishOrder('created', order);
  req.flash('success', 'Order submitted. We will process it shortly.');
  res.redirect('/dashboard');
});

module.exports = router;
