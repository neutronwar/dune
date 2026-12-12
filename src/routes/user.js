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
const { formatMoney, priceOf, amountFor } = require('../utils/money');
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

const renderPage = (req, res, { status = 200, error = null, link = '' } = {}) => {
  const pay = payViewOf(req.user);
  res.status(status).render('user/dashboard', { title: 'Order', orderError: error, link, price: pay.price, currency: pay.currency, pay });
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
    return payReply(req, res, { ok: false, status: 409, message: `Pembayaran manual tidak tersedia. Bayar lewat ${payConfig.duitku.methodLabel} di menu Pay.` });
  }
  proofUpload(req, res, async (err) => {
    try {
      if (err) {
        const tooBig = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
        return payReply(req, res, { ok: false, status: tooBig ? 413 : 400, message: tooBig ? `Ukuran bukti bayar maksimal ${payConfig.proofMaxMb} MB.` : 'Upload bukti bayar gagal.' });
      }
      if (!req.file) return payReply(req, res, { ok: false, status: 422, message: 'Pilih foto/screenshot bukti bayar terlebih dahulu.' });
      const mimetype = detectImage(req.file.buffer);
      if (!mimetype) return payReply(req, res, { ok: false, status: 422, message: 'Bukti bayar harus berupa gambar (JPG, PNG, atau WEBP).' });

      // Kunci order yang ditagih ke bukti ini secara atomik (order yang sama tidak bisa masuk dua bukti)
      const paymentId = new mongoose.Types.ObjectId();
      const { modifiedCount } = await Order.updateMany(Order.billableFilter(req.user._id), { $set: { paymentStatus: 'pending', payment: paymentId } });
      if (!modifiedCount) return payReply(req, res, { ok: false, status: 409, message: 'Tidak ada tagihan yang perlu dibayar.' });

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
        message: `Bukti bayar terkirim. ${formatMoney(payment.amount, payment.currency)} untuk ${payment.count} order sedang diverifikasi admin.`,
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
  if (payConfig.gateway !== 'duitku') return res.status(409).json({ ok: false, error: 'Pembayaran QRIS tidak aktif.' });
  if (payViewOf(req.user).gateway !== 'duitku') return res.status(409).json({ ok: false, error: 'Tagihan Anda dalam USD: bayar dengan USDT lewat Binance lalu upload bukti bayar.' });
  try {
    const { payment, created } = await qris.createFor(req.user);
    res.status(created ? 201 : 200).json({
      ok: true,
      message: created ? `QR ${formatMoney(payment.amount, payment.currency)} untuk ${payment.count} order siap dibayar.` : 'QR yang masih berlaku ditampilkan.',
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
      cancelled: 'QR dibatalkan. Order kembali Belum bayar.',
      approved: 'Pembayaran ini sudah diterima, order sudah Lunas.',
      expired: 'QR sudah kedaluwarsa. Order kembali Belum bayar.',
    }[p?.status] || 'Status pembayaran diperbarui.';
    res.json({ ok: true, status: p?.status, message });
  } catch (e) {
    qrisError(res, e);
  }
});

// Callback dari server Duitku (tanpa login; keaslian dicek dari signature)
router.post('/payments/duitku/callback', async (req, res) => {
  if (payConfig.gateway !== 'duitku') return res.status(404).send('Not found');
  if (!duitku.verifyCallback(req.body)) {
    console.log('[duitku] callback ditolak: signature/merchantCode tidak valid');
    return res.status(400).send('Invalid signature');
  }
  const result = await qris.handleCallback(req.body);
  if (!result.ok) console.log(`[duitku] callback ${req.body.merchantOrderId}: ${result.reason}`);
  res.status(200).send('SUCCESS');
});

// Lapor kurang: order Selesai dibuka lagi menjadi Diproses agar diproses ulang.
// short = jumlah klik yang kurang (1..target); progres dimundurkan menjadi target - short.
router.post('/orders/:id/report', requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ ok: false, error: 'Order tidak ditemukan.' });
  const order = await Order.findOne({ _id: req.params.id, user: req.user._id });
  if (!order) return res.status(404).json({ ok: false, error: 'Order tidak ditemukan.' });
  if (order.status !== 'completed') {
    return res.status(409).json({ ok: false, error: 'Lapor kurang hanya untuk order yang sudah Selesai.' });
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
  if (!updated) return res.status(409).json({ ok: false, error: 'Order ini sudah dilaporkan atau sedang diproses.' });

  publishOrder('updated', updated);
  // Order yang sebelumnya dikirim ke server API: kirim ulang agar diproses lagi
  if (updated.dispatch) await dispatcher.queue(updated._id);
  res.json({
    ok: true,
    message: `Laporan terkirim. Order ${updated.code || ''} kembali Diproses (${updated.clicks}/${target}).`.replace('  ', ' '),
    order: { ...orderPayload(updated), code: updated.code, createdAt: updated.createdAt },
  });
});

router.post('/orders', requireAuth, async (req, res) => {
  const link = normalizeLink(req.body.link);
  // Link wajib valid DAN memiliki parameter ?code=...; jika tidak, order tidak dibuat
  if (!link || !Order.extractCode(link)) {
    return renderPage(req, res, {
      status: 422,
      error: 'Link invalid. Link harus memiliki code, contoh: https://lordsmobile.igg.com/event/crystal_rain_game/?code=19774_2347fi',
      link: String(req.body.link || ''),
    });
  }
  // Order baru langsung masuk antrean pengiriman ke server API (src/dispatcher.js)
  const order = await Order.create({ user: req.user._id, link, ...dispatcher.queueSet() });
  publishOrder('created', order);
  req.flash('success', 'Order berhasil dikirim. Kami akan segera memprosesnya.');
  res.redirect('/dashboard');
});

module.exports = router;
