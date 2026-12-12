const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { requireAuth } = require('../middleware/auth');
const { publish, publishOrder, orderPayload } = require('../realtime');
const payConfig = require('../config/payment');
const { detectImage, saveProof, removeProof } = require('../utils/proofs');
const { formatRupiah } = require('../utils/helpers');
const qris = require('../qris');
const dispatcher = require('../dispatcher');
const duitku = require('../duitku');

const router = express.Router();

// Terima "example.com/x" atau "https://example.com/x"; hanya http/https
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

// Data pembayaran untuk view (tanpa API key)
const payView = {
  gateway: payConfig.gateway,
  methodLabel: payConfig.duitku.methodLabel,
  method: payConfig.method,
  account: payConfig.account,
  name: payConfig.name,
  proofMaxMb: payConfig.proofMaxMb,
};

const renderPage = (req, res, { status = 200, error = null, link = '' } = {}) =>
  res.status(status).render('user/dashboard', { title: 'Order', orderError: error, link, price: Order.PRICE, pay: payView });

router.get('/dashboard', requireAuth, (req, res) => renderPage(req, res));

// Data tabel riwayat order (DataTables, diproses di browser)
router.get('/api/orders', requireAuth, async (req, res) => {
  const orders = await Order.find({ user: req.user._id }).select('-link').sort({ createdAt: -1 }).limit(1000);
  // Link sengaja tidak dikirim ke member; hanya code
  res.json({ data: orders.map((o) => ({ ...orderPayload(o), code: o.code, createdAt: o.createdAt })) });
});

// Ringkasan tagihan untuk tombol Pay: jumlah order belum dibayar x harga per order
router.get('/api/payment', requireAuth, async (req, res) => {
  const filter = Order.billableFilter(req.user._id);
  // QR aktif (status disinkronkan ke Duitku lebih dulu, dibatasi agar tidak terlalu sering)
  const active = payConfig.gateway === 'duitku' ? await qris.activeFor(req.user._id) : null;
  const [count, orders, pending, latest] = await Promise.all([
    Order.countDocuments(filter),
    Order.find(filter).select('code createdAt').sort({ createdAt: -1 }).limit(100),
    Payment.aggregate([
      { $match: { user: req.user._id, status: 'pending', ...Payment.MANUAL } },
      { $group: { _id: null, count: { $sum: '$count' }, amount: { $sum: '$amount' }, proofs: { $sum: 1 } } },
    ]),
    Payment.findOne({ user: req.user._id }).sort({ createdAt: -1 }).select('status amount count note gateway createdAt reviewedAt'),
  ]);
  res.json({
    gateway: payConfig.gateway, // 'duitku' (QRIS) atau 'manual' (upload bukti)
    methodLabel: payConfig.duitku.methodLabel,
    qris: active ? await qris.qrisPayload(active) : null,
    count,
    price: Order.PRICE,
    total: count * Order.PRICE,
    orders: orders.map((o) => ({ id: String(o._id), code: o.code, createdAt: o.createdAt })),
    // Tujuan transfer
    account: { method: payConfig.method, number: payConfig.account, name: payConfig.name },
    proofMaxMb: payConfig.proofMaxMb,
    // Bukti bayar yang sedang menunggu verifikasi
    pending: { orders: pending[0]?.count || 0, amount: pending[0]?.amount || 0, proofs: pending[0]?.proofs || 0 },
    // Bukti bayar terakhir (untuk menampilkan status/alasan ditolak)
    latest: latest
      ? { status: latest.status, gateway: latest.gateway || 'manual', amount: latest.amount, count: latest.count, note: latest.note, createdAt: latest.createdAt, reviewedAt: latest.reviewedAt }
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

// User mengirim bukti bayar untuk SEMUA tagihannya saat ini (order belum dibayar). Hanya jika Duitku tidak aktif.
router.post('/payments', requireAuth, (req, res, next) => {
  if (payConfig.gateway === 'duitku') {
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
        payment = await Payment.create({
          _id: paymentId,
          user: req.user._id,
          orders: orders.map((o) => o._id),
          codes: orders.map((o) => o.code || ''),
          count: orders.length,
          price: Order.PRICE,
          amount: orders.length * Order.PRICE,
          method: payConfig.method,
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
        message: `Bukti bayar terkirim. ${formatRupiah(payment.amount)} untuk ${payment.count} order sedang diverifikasi admin.`,
        data: { payment: { id: String(payment._id), amount: payment.amount, count: payment.count } },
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
  try {
    const { payment, created } = await qris.createFor(req.user);
    res.status(created ? 201 : 200).json({
      ok: true,
      message: created ? `QR ${formatRupiah(payment.amount)} untuk ${payment.count} order siap dibayar.` : 'QR yang masih berlaku ditampilkan.',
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
