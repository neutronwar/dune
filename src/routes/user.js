const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const Setting = require('../models/Setting');
const { requireAuth } = require('../middleware/auth');
const { publish, publishOrder, orderPayload } = require('../realtime');
const payConfig = require('../config/payment');
const { detectImage, saveProof, removeProof } = require('../utils/proofs');
const { normalizeLink } = require('../utils/helpers');
const { formatMoney, priceOf, roundMoney, candyPricesOf } = require('../utils/money');
const qris = require('../qris');
const usdt = require('../usdt');
const dispatcher = require('../dispatcher');
const candy = require('../candy');
const CandySend = require('../models/CandySend');
const duitku = require('../duitku');

const router = express.Router();

// Data pembayaran untuk view (tanpa API key). Cara bayar mengikuti mata uang tagihan (USD selalu manual);
// tanpa tagihan, mata uang user. price = harga user saat ini (untuk order baru).
function payViewOf(user, billCurrency = null) {
  const { price, currency: userCurrency } = priceOf(user);
  const currency = billCurrency || userCurrency;
  const how = payConfig.forCurrency(currency);
  return {
    gateway: how.gateway,
    methodLabel: payConfig.duitku.methodLabel,
    method: how.method,
    account: how.account,
    name: how.name,
    binance: how.binance, // USD: tujuan USDT (Binance Pay ID / alamat deposit + jaringan)
    proofMaxMb: payConfig.proofMaxMb,
    feePercent: payConfig.feePercent,
    feeLabel: payConfig.feeLabel,
    price,
    currency,
  };
}

// Batas tagihan belum lunas (USD): { limit, used, price, currency, canOrder } atau null jika tanpa batas.
// used = jumlah harga order belum lunas (Unpaid + menunggu verifikasi, tidak dibatalkan) bermata uang sama.
async function unpaidLimitOf(user) {
  const pricing = priceOf(user);
  const limit = payConfig.unpaidLimit[pricing.currency];
  if (!limit) return null;
  const [row] = await Order.aggregate([
    { $match: { user: user._id, currency: pricing.currency, paymentStatus: { $in: ['unpaid', 'pending'] }, status: { $ne: 'cancelled' } } },
    { $group: { _id: null, total: { $sum: { $ifNull: ['$price', 0] } } } },
  ]);
  const used = roundMoney(row?.total || 0, pricing.currency);
  return { limit, used, price: pricing.price, currency: pricing.currency, canOrder: roundMoney(used + pricing.price, pricing.currency) <= limit };
}

const limitError = (l) =>
  `Your unpaid bill is ${formatMoney(l.used, l.currency)} (limit ${formatMoney(l.limit, l.currency)}). Pay your current bill before placing new orders.`;

const renderPage = async (req, res, { status = 200, error = null, link = '' } = {}) => {
  const pay = payViewOf(req.user);
  const [limit, orderClose] = await Promise.all([unpaidLimitOf(req.user), Setting.orderClose()]);
  res.status(status).render('user/dashboard', { title: 'Invite Link', orderError: error, link, price: pay.price, currency: pay.currency, pay, limit, orderClose });
};

router.get('/dashboard', requireAuth, (req, res) => renderPage(req, res));

/* ------------------------------- Popularity ------------------------------- */

// Halaman order candy. Hanya jenis candy yang harganya sudah diatur admin untuk user ini yang bisa dipesan.
const renderPopularity = async (req, res, { status = 200, error = null, form = {} } = {}) => {
  const pay = payViewOf(req.user);
  const prices = candyPricesOf(req.user);
  const [limit, close] = await Promise.all([unpaidLimitOf(req.user), Setting.popularityClose()]);
  res.status(status).render('user/popularity', {
    title: 'Popularity', orderError: error, form, price: pay.price, currency: pay.currency, pay, limit, close,
    items: Object.entries(CandySend.ITEMS).map(([id, name]) => ({ id, name, price: prices[candy.PRICE_KEY[id]] })).filter((i) => i.price !== null),
    maxAmount: candy.MAX_AMOUNT,
  });
};

router.get('/popularity', requireAuth, (req, res) => renderPopularity(req, res));

// Jenis candy yang stoknya cukup untuk dipesan (jumlah stoknya tidak dikirim ke user); null = tidak terbaca
router.get('/api/candy-stock', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ inStock: await candy.inStock() });
});

router.get('/api/candy-orders', requireAuth, async (req, res) => {
  const orders = await Order.find({ user: req.user._id, ...Order.CANDY }).sort({ createdAt: -1 }).limit(1000);
  // Detail pengiriman (state, pesan server) khusus admin
  res.json({
    data: orders.map((o) => ({
      id: String(o._id), recipient: o.candy.recipient, candy: CandySend.ITEMS[o.candy.itemId], amount: o.candy.amount, sent: o.candy.sent,
      price: o.price, currency: o.currency, status: o.status, note: o.candy.note, paymentStatus: o.paymentStatus, createdAt: o.createdAt,
    })),
  });
});

router.post('/popularity/orders', requireAuth, async (req, res) => {
  const fail = (status, error) => renderPopularity(req, res, { status, error, form: req.body });
  // Batas waktu Popularity (diatur admin): setelah waktu itu order baru ditolak
  if ((await Setting.popularityClose()).closed) return fail(403, 'Popularity orders are closed. New orders can no longer be placed.');
  const { data, error } = candy.parse(req.body);
  if (error) return fail(422, error);
  const quote = candy.quote(req.user, data);
  if (!quote) return fail(422, `${CandySend.ITEMS[data.itemId]} is not available for your account.`);
  if ((await candy.inStock())?.[data.itemId] === false) return fail(409, `${CandySend.ITEMS[data.itemId]} is out of stock right now. Please try again later.`);
  // Batas tagihan belum lunas (USD), dihitung bersama tagihan Invite Link
  const limit = await unpaidLimitOf(req.user);
  const after = limit && roundMoney(limit.used + quote.total, limit.currency);
  if (limit && after > limit.limit) {
    return fail(403, `This order (${formatMoney(quote.total, quote.currency)}) would bring your unpaid bill to ${formatMoney(after, limit.currency)}, above the ${formatMoney(limit.limit, limit.currency)} limit. Pay your current bill or order less.`);
  }
  await candy.placeOrder(req.user, data, quote);
  req.flash('success', 'Order submitted. You can follow its status below.');
  res.redirect('/popularity');
});

// Data tabel riwayat order (DataTables, diproses di browser)
router.get('/api/orders', requireAuth, async (req, res) => {
  const orders = await Order.find({ user: req.user._id, ...Order.LINK }).select('-link').sort({ createdAt: -1 }).limit(1000);
  // Link sengaja tidak dikirim ke member; hanya code
  res.json({ data: orders.map((o) => ({ ...orderPayload(o), code: o.code, createdAt: o.createdAt })) });
});

// Ringkasan tagihan untuk tombol Pay: jumlah harga order belum dibayar (harga tersimpan di tiap order).
// Satu pembayaran = satu mata uang (lihat Order.billOf); order bermata uang lain dibayar setelahnya.
router.get('/api/payment', requireAuth, async (req, res) => {
  const bill = await Order.billOf(req.user._id);
  // QR aktif (status disinkronkan ke Duitku lebih dulu, dibatasi agar tidak terlalu sering)
  const active = payConfig.gateway === 'duitku' ? await qris.activeFor(req.user._id) : null;
  const usdtActive = payConfig.binanceAuto.enabled ? await usdt.activeFor(req.user._id) : null;
  const open = active || usdtActive;
  const pay = payViewOf(req.user, open ? open.currency || 'IDR' : bill.currency);
  const filter = bill.filter;
  const [orders, pending, latest] = await Promise.all([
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
    gateway: pay.gateway, // 'duitku' (QRIS), 'binance' (USDT otomatis) atau 'manual' (upload bukti)
    methodLabel: payConfig.duitku.methodLabel,
    qris: active ? await qris.qrisPayload(active) : null,
    usdt: usdtActive ? usdt.payload(usdtActive) : null,
    count: bill.count,
    currency: pay.currency,
    // Harga per order tagihan ini (null jika berbeda-beda); tanpa tagihan: harga user saat ini
    price: bill.count ? bill.price : pay.price,
    total: bill.total, // jumlah harga order (tanpa fee)
    // Fee gateway & nominal yang harus dibayar (total + fee)
    ...(() => {
      const f = Payment.withFee(bill.total, pay.currency);
      return { fee: f.fee, feePercent: f.feePercent, feeLabel: payConfig.feeLabel, amount: f.amount };
    })(),
    otherCount: bill.otherCount, // order Unpaid bermata uang lain, dibayar setelah tagihan ini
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

/* --------------------------- Riwayat pembayaran --------------------------- */

router.get('/payments', requireAuth, (req, res) => {
  const { price, currency } = priceOf(req.user);
  res.render('user/payments', { title: 'Payments', price, currency, pay: payViewOf(req.user) });
});

router.get('/api/payments', requireAuth, async (req, res) => {
  const payments = await Payment.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(1000);
  res.json({
    data: payments.map((p) => ({
      id: String(p._id), createdAt: p.createdAt, paidAt: Payment.paidAtOf(p), channel: Payment.channelOf(p), gateway: p.gateway || 'manual',
      method: p.method, reference: Payment.referenceOf(p), payAmount: p.binance?.payAmount || '', count: p.count, codes: p.codes, ...Payment.breakdown(p),
      amount: p.amount, currency: p.currency || 'IDR', status: p.status, note: p.note, expiresAt: p.duitku?.expiresAt || p.binance?.expiresAt || null,
    })),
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

// User mengirim bukti bayar untuk tagihannya saat ini (order belum dibayar, satu mata uang: lihat Order.billOf).
// Hanya jika cara bayar tagihan itu manual (Duitku tidak aktif, atau tagihan USD).
router.post('/payments', requireAuth, async (req, res, next) => {
  // USDT otomatis yang belum terdeteksi: buktinya dilampirkan ke pembayaran itu
  const waiting = await usdt.activeFor(req.user._id, { sync: false });
  const bill = await Order.billOf(req.user._id);
  if (!bill.count && !waiting) return payReply(req, res, { ok: false, status: 409, message: 'There is no bill to pay.' });
  const pay = payViewOf(req.user, waiting ? 'USD' : bill.currency);
  if (pay.gateway === 'duitku') {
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

      if (waiting) {
        const name = await saveProof(req.file.buffer);
        const p = await usdt.attachProof(waiting, { storedName: name, originalName: String(req.file.originalname || '').slice(0, 255), mimetype, size: req.file.size });
        if (!p) {
          await removeProof(name);
          return payReply(req, res, { ok: false, status: 409, message: 'This payment has already been processed. Check its status in Payments.' });
        }
        return payReply(req, res, { status: 201, message: `Payment proof submitted. ${formatMoney(p.amount, p.currency)} for ${p.count} order(s) is being verified by the admin.`, data: { payment: { id: String(p._id) } } });
      }

      // Kunci order yang ditagih ke bukti ini secara atomik (order yang sama tidak bisa masuk dua bukti)
      const paymentId = new mongoose.Types.ObjectId();
      const { modifiedCount } = await Order.updateMany(bill.filter, { $set: { paymentStatus: 'pending', payment: paymentId } });
      if (!modifiedCount) return payReply(req, res, { ok: false, status: 409, message: 'There is no bill to pay.' });

      let storedName = null;
      let payment;
      try {
        const orders = await Order.find({ payment: paymentId }).select('code price').sort({ createdAt: 1 });
        storedName = await saveProof(req.file.buffer);
        payment = await Payment.create({
          _id: paymentId,
          user: req.user._id,
          ...Payment.billOf(orders, pay.currency),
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
  const bill = await Order.billOf(req.user._id);
  const active = await qris.activeFor(req.user._id, { sync: false });
  if (!active && payViewOf(req.user, bill.currency).gateway !== 'duitku') return res.status(409).json({ ok: false, error: 'Your bill is in USD: pay with USDT via Binance, then upload the payment proof.' });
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

/* ------------------------ USDT otomatis (Binance) ------------------------ */

router.post('/payments/usdt', requireAuth, async (req, res) => {
  if (!payConfig.binanceAuto.enabled) return res.status(409).json({ ok: false, error: 'Automatic Binance payment is not active.' });
  try {
    const { payment, created } = await usdt.createFor(req.user);
    res.status(created ? 201 : 200).json({ ok: true, message: `Send exactly ${payment.binance.payAmount} USDT.`, usdt: usdt.payload(payment) });
  } catch (e) {
    qrisError(res, e);
  }
});

router.post('/payments/usdt/:id/cancel', requireAuth, async (req, res) => {
  try {
    const p = await usdt.cancelFor(req.user._id, req.params.id);
    const message = {
      cancelled: 'Payment cancelled. Orders are back to Unpaid.',
      approved: 'This payment has already been received, orders are Paid.',
      expired: 'This payment has expired. Orders are back to Unpaid.',
    }[p.status] || 'Payment status updated.';
    res.json({ ok: true, status: p.status, message });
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
  const order = await Order.findOne({ _id: req.params.id, user: req.user._id, ...Order.LINK });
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
    { $set: { status: 'processing', closedAt: null, clicks: Math.max(0, target - short), report }, $inc: { reportCount: 1 } },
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
  // Batas waktu order (diatur admin di menu Invite Link): setelah waktu itu order baru ditolak
  if ((await Setting.orderClose()).closed) {
    return renderPage(req, res, { status: 403, error: 'Orders are closed. New orders can no longer be placed.', link: String(req.body.link || '') });
  }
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
  const order = await Order.create({ user: req.user._id, link, ...Order.priceFields(req.user), ...dispatcher.queueSet() });
  publishOrder('created', order);
  req.flash('success', 'Order submitted. We will process it shortly.');
  res.redirect('/dashboard');
});

module.exports = router;
