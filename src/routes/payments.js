// Menu Pembayaran (khusus admin): ringkasan, tagihan per user, riwayat lunas.
// Dipasang di dalam router admin, jadi requireAdmin sudah berlaku.
// Tagihan = jumlah order belum dibayar (tidak dibatalkan) x harga per order user (mata uang per user: IDR / USD).
// Nominal lunas memakai paidAmount + paidCurrency (disimpan saat ditandai lunas); order lama tanpa paidAmount
// dihitung Order.PRICE (Rupiah). Total selalu dikelompokkan per mata uang: { IDR: n, USD: n }.
const express = require('express');
const mongoose = require('mongoose');
const fs = require('fs');
const Order = require('../models/Order');
const User = require('../models/User');
const Payment = require('../models/Payment');
const { proofPath } = require('../utils/proofs');
const qris = require('../qris');
const payConfig = require('../config/payment');
const { escapeRegex, notFound } = require('../utils/helpers');
const { DEFAULT_PRICE, formatMoney, addTotal, priceOf, amountFor } = require('../utils/money');
const { publish, publishOrder, orderPayload } = require('../realtime');

const router = express.Router();

const BILLABLE = { paymentStatus: 'unpaid', status: { $ne: 'cancelled' } };
const paidValue = { $ifNull: ['$paidAmount', Order.PRICE] };
const paidCurrency = { $ifNull: ['$paidCurrency', 'IDR'] };

// Baris hasil $group per mata uang ({ _id: 'IDR', total }) -> { IDR: total }
const toTotals = (rows, key = 'total') => rows.reduce((t, r) => addTotal(t, r[key], r._id), {});

// Total tagihan (order belum dibayar x harga masing-masing user) per mata uang: { count, users, totals }
async function unpaidTotals() {
  const perUser = await Order.aggregate([{ $match: BILLABLE }, { $group: { _id: '$user', n: { $sum: 1 } } }]);
  const users = new Map((await User.find({ _id: { $in: perUser.map((r) => r._id) } }).select('price currency')).map((u) => [String(u._id), u]));
  const totals = {};
  let count = 0;
  for (const r of perUser) {
    const pricing = priceOf(users.get(String(r._id)));
    addTotal(totals, amountFor(r.n, pricing), pricing.currency);
    count += r.n;
  }
  return { count, users: perUser.length, totals };
}

function dt(query) {
  return {
    draw: parseInt(query.draw, 10) || 0,
    start: Math.max(0, parseInt(query.start, 10) || 0),
    length: Math.min(100, Math.max(1, parseInt(query.length, 10) || 10)),
    search: String(query.q || '').trim().slice(0, 100),
    dir: query.dir === 'asc' ? 1 : -1,
    col: String(query.col || ''),
  };
}

const userIdsMatching = (search) => {
  const re = new RegExp(escapeRegex(search), 'i');
  return User.find({ $or: [{ name: re }, { username: re }] }).distinct('_id');
};

/* -------------------------------- Ringkasan -------------------------------- */

async function summary() {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
  const [unpaid, paid, paidToday, pending, awaiting] = await Promise.all([
    unpaidTotals(),
    Order.aggregate([{ $match: { paymentStatus: 'paid' } }, { $group: { _id: paidCurrency, count: { $sum: 1 }, total: { $sum: paidValue } } }]),
    Order.aggregate([
      { $match: { paymentStatus: 'paid', paidAt: { $gte: startOfToday } } },
      { $group: { _id: paidCurrency, count: { $sum: 1 }, total: { $sum: paidValue } } },
    ]),
    Payment.aggregate([
      { $match: { status: 'pending', ...Payment.MANUAL } },
      { $group: { _id: { $ifNull: ['$currency', 'IDR'] }, proofs: { $sum: 1 }, orders: { $sum: '$count' }, total: { $sum: '$amount' } } },
    ]),
    Payment.countDocuments({ status: 'pending', gateway: 'duitku' }),
  ]);
  return {
    defaultPrice: DEFAULT_PRICE,
    unpaidCount: unpaid.count,
    unpaidTotal: unpaid.totals,
    unpaidUsers: unpaid.users,
    paidCount: sum(paid, 'count'),
    paidTotal: toTotals(paid),
    paidTodayCount: sum(paidToday, 'count'),
    paidTodayTotal: toTotals(paidToday),
    pendingProofs: sum(pending, 'proofs'),
    pendingOrders: sum(pending, 'orders'),
    pendingTotal: toTotals(pending),
    qrisAwaiting: awaiting, // QR Duitku yang belum dibayar
    gateway: payConfig.gateway,
    gatewayLabel: payConfig.gateway === 'duitku' ? `${payConfig.duitku.methodLabel} via Duitku${payConfig.duitku.sandbox ? ' (sandbox)' : ''}` : `Manual (${payConfig.method})`,
  };
}

router.get('/', async (req, res) => {
  res.render('admin/payments/index', { title: 'Pembayaran', s: await summary() });
});

router.get('/api/summary', async (req, res) => res.json(await summary()));

/* ---------------------------- Tagihan per user ---------------------------- */

router.get('/api/users', async (req, res) => {
  const p = dt(req.query);
  const sortable = { unpaidCount: 'unpaidCount', paidTotal: 'paidTotal', lastOrderAt: 'lastOrderAt', name: 'name' };
  const sortField = sortable[p.col] || 'unpaidCount';
  const showAll = req.query.show === 'all'; // default: hanya user yang punya tagihan

  const match = {};
  if (p.search) match.user = { $in: await userIdsMatching(p.search) };

  const pipeline = [
    { $match: match },
    // Per user + mata uang lunas, lalu digabung per user (paidTotals = total lunas per mata uang)
    {
      $group: {
        _id: { user: '$user', cur: paidCurrency },
        unpaidCount: { $sum: { $cond: [{ $and: [{ $eq: ['$paymentStatus', 'unpaid'] }, { $ne: ['$status', 'cancelled'] }] }, 1, 0] } },
        paidCount: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, 1, 0] } },
        paidTotal: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, paidValue, 0] } },
        totalOrders: { $sum: 1 },
        lastOrderAt: { $max: '$createdAt' },
      },
    },
    {
      $group: {
        _id: '$_id.user',
        unpaidCount: { $sum: '$unpaidCount' },
        paidCount: { $sum: '$paidCount' },
        paidTotal: { $sum: '$paidTotal' }, // hanya untuk urutan
        paidTotals: { $push: { _id: '$_id.cur', total: '$paidTotal' } },
        totalOrders: { $sum: '$totalOrders' },
        lastOrderAt: { $max: '$lastOrderAt' },
      },
    },
    ...(showAll ? [] : [{ $match: { unpaidCount: { $gt: 0 } } }]),
    { $lookup: { from: User.collection.name, localField: '_id', foreignField: '_id', as: 'u' } },
    { $set: { u: { $first: '$u' } } },
    { $set: { name: '$u.name', username: '$u.username', price: '$u.price', currency: '$u.currency' } },
    { $project: { u: 0 } },
    { $sort: { [sortField]: p.dir, lastOrderAt: -1, _id: -1 } },
    { $facet: { rows: [{ $skip: p.start }, { $limit: p.length }], total: [{ $count: 'n' }] } },
  ];

  const [result] = await Order.aggregate(pipeline);
  const [allUsers] = await Order.aggregate([
    ...(showAll ? [] : [{ $match: BILLABLE }]),
    { $group: { _id: '$user' } },
    { $count: 'n' },
  ]);
  res.json({
    draw: p.draw,
    recordsTotal: allUsers?.n || 0,
    recordsFiltered: result.total[0]?.n || 0,
    data: result.rows.map((r) => {
      const pricing = priceOf(r);
      return {
        id: String(r._id),
        name: r.name || null,
        username: r.username || null,
        price: pricing.price,
        currency: pricing.currency,
        customPrice: pricing.custom,
        unpaidCount: r.unpaidCount,
        unpaidTotal: amountFor(r.unpaidCount, pricing),
        paidCount: r.paidCount,
        paidTotals: toTotals(r.paidTotals),
        totalOrders: r.totalOrders,
        lastOrderAt: r.lastOrderAt,
      };
    }),
  });
});

// Tandai semua tagihan seorang user sebagai lunas
router.post('/users/:id/pay', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('User tidak ditemukan.');
  const user = await User.findById(req.params.id).select('name username price currency');
  const pricing = priceOf(user);
  const filter = { user: req.params.id, ...BILLABLE };
  const { modifiedCount } = await Order.updateMany(filter, {
    $set: { paymentStatus: 'paid', paidAt: new Date(), paidAmount: pricing.price, paidCurrency: pricing.currency },
  });
  if (!modifiedCount) return res.status(409).json({ ok: false, error: 'User ini tidak punya tagihan.' });

  publish('order', { type: 'bulk', order: { id: null, user: String(req.params.id) } });
  const who = user ? `${user.name} (@${user.username})` : 'user';
  res.json({ ok: true, message: `${modifiedCount} order milik ${who} ditandai Lunas (${formatMoney(amountFor(modifiedCount, pricing), pricing.currency)}).` });
});

/* ------------------------------ Riwayat lunas ------------------------------ */

router.get('/api/history', async (req, res) => {
  const p = dt(req.query);
  const sortable = { paidAt: 'paidAt', paidAmount: 'paidAmount', code: 'code' };
  const sort = { [sortable[p.col] || 'paidAt']: p.dir, _id: -1 };

  const base = { paymentStatus: 'paid' };
  const filter = { ...base };
  if (p.search) {
    const re = new RegExp(escapeRegex(p.search), 'i');
    filter.$or = [{ code: re }, { user: { $in: await userIdsMatching(p.search) } }];
  }

  const [recordsTotal, recordsFiltered, orders] = await Promise.all([
    Order.countDocuments(base),
    Order.countDocuments(filter),
    Order.find(filter).select('-link').sort(sort).skip(p.start).limit(p.length).populate('user', 'name username'),
  ]);
  res.json({
    draw: p.draw,
    recordsTotal,
    recordsFiltered,
    data: orders.map((o) => ({
      id: String(o._id),
      code: o.code,
      status: o.status,
      paidAt: o.paidAt || o.updatedAt,
      paidAmount: o.paidAmount ?? Order.PRICE,
      paidCurrency: o.paidAmount == null ? 'IDR' : o.paidCurrency || 'IDR',
      createdAt: o.createdAt,
      user: o.user && o.user.name ? { id: String(o.user._id), name: o.user.name, username: o.user.username } : null,
    })),
  });
});

// Batalkan pelunasan satu order (kembali Belum bayar)
router.post('/orders/:id/unpay', async (req, res) => {
  const order = await Order.findOneAndUpdate(
    { _id: req.params.id, paymentStatus: 'paid' },
    { $set: { paymentStatus: 'unpaid', paidAt: null, paidAmount: null, paidCurrency: null } },
    { returnDocument: 'after' }
  );
  if (!order) throw notFound('Order lunas tidak ditemukan.');
  publishOrder('updated', order);
  res.json({ ok: true, message: `Pelunasan order ${order.code || ''} dibatalkan.`.replace('  ', ' '), order: orderPayload(order) });
});

/* ------------------------- Verifikasi bukti bayar ------------------------- */

const paymentRow = (p) => ({
  id: String(p._id),
  createdAt: p.createdAt,
  user: p.user && p.user.name ? { id: String(p.user._id), name: p.user.name, username: p.user.username } : null,
  count: p.count,
  price: p.price,
  amount: p.amount,
  currency: p.currency || 'IDR',
  codes: p.codes,
  method: p.method,
  gateway: p.gateway || 'manual',
  reference: p.duitku?.reference || '',
  expiresAt: p.duitku?.expiresAt || null,
  status: p.status,
  note: p.note,
  reviewedAt: p.reviewedAt,
  reviewedBy: p.reviewedBy && p.reviewedBy.name ? { name: p.reviewedBy.name, username: p.reviewedBy.username } : null,
  proofUrl: p.gateway === 'duitku' ? null : `/admin/payments/proofs/${p._id}`,
});

router.get('/api/verifications', async (req, res) => {
  const p = dt(req.query);
  // pending = bukti manual menunggu verifikasi; awaiting = QR Duitku belum dibayar
  const status = req.query.status === 'awaiting' || Payment.STATUSES.includes(req.query.status) ? req.query.status : '';
  const base = status === 'awaiting' ? { status: 'pending', gateway: 'duitku' } : status === 'pending' ? { status, ...Payment.MANUAL } : status ? { status } : {};
  const filter = { ...base };
  if (p.search) {
    const re = new RegExp(escapeRegex(p.search), 'i');
    filter.$or = [{ codes: re }, { user: { $in: await userIdsMatching(p.search) } }];
  }
  const sortable = { createdAt: 'createdAt', amount: 'amount' };
  const sort = { [sortable[p.col] || 'createdAt']: p.dir, _id: -1 };
  const [recordsTotal, recordsFiltered, rows] = await Promise.all([
    Payment.countDocuments(base),
    Payment.countDocuments(filter),
    Payment.find(filter).sort(sort).skip(p.start).limit(p.length).populate('user', 'name username').populate('reviewedBy', 'name username'),
  ]);
  res.json({ draw: p.draw, recordsTotal, recordsFiltered, data: rows.map(paymentRow) });
});

// Tampilkan foto bukti bayar (hanya admin). File sudah dipastikan gambar saat upload.
router.get('/proofs/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Bukti bayar tidak ditemukan.');
  const payment = await Payment.findById(req.params.id).select('proof');
  if (!payment?.proof?.storedName) throw notFound('Bukti bayar tidak ditemukan.');
  const file = proofPath(payment.proof.storedName);
  try { await fs.promises.access(file); } catch { throw notFound('File bukti bayar tidak ada di server.'); }
  res.set({
    'Content-Type': payment.proof.mimetype,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    'Cache-Control': 'private, max-age=3600',
    'Content-Disposition': 'inline',
  });
  res.sendFile(file);
});

async function review(req, res, approve) {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Bukti bayar tidak ditemukan.');
  const note = String(req.body.note || '').trim().slice(0, 300);
  // Hanya bukti yang masih pending yang bisa diproses (aman dari klik ganda / dua admin)
  const payment = await Payment.findOneAndUpdate(
    { _id: req.params.id, status: 'pending', ...Payment.MANUAL },
    { $set: { status: approve ? 'approved' : 'rejected', note: approve ? '' : note, reviewedBy: req.user._id, reviewedAt: new Date() } },
    { returnDocument: 'after' }
  ).populate('user', 'name username');
  if (!payment) {
    const exists = await Payment.findById(req.params.id).select('gateway');
    if (!exists) throw notFound('Bukti bayar tidak ditemukan.');
    if (exists.gateway === 'duitku') return res.status(409).json({ ok: false, error: 'Pembayaran QRIS diverifikasi otomatis oleh Duitku. Gunakan tombol Cek status.' });
    return res.status(409).json({ ok: false, error: 'Bukti bayar ini sudah diproses.' });
  }

  const orderFilter = { payment: payment._id, paymentStatus: 'pending' };
  const { modifiedCount } = approve
    ? await Order.updateMany(orderFilter, { $set: { paymentStatus: 'paid', paidAt: new Date(), paidAmount: payment.price, paidCurrency: payment.currency || 'IDR' } })
    : await Order.updateMany(orderFilter, { $set: { paymentStatus: 'unpaid', payment: null } });

  publish('order', { type: 'bulk', order: { id: null, user: String(payment.user?._id || payment.user) } });
  publish('payment', { type: 'updated', id: String(payment._id) });
  const who = payment.user?.name ? `${payment.user.name} (@${payment.user.username})` : 'user';
  const message = approve
    ? `Pembayaran ${formatMoney(payment.amount, payment.currency)} dari ${who} disetujui: ${modifiedCount} order Lunas.`
    : `Bukti bayar dari ${who} ditolak: ${modifiedCount} order kembali Belum bayar.`;
  res.json({ ok: true, message, payment: paymentRow(payment) });
}

// Cek status pembayaran QRIS ke Duitku sekarang
router.post('/:id/check', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Pembayaran tidak ditemukan.');
  const found = await Payment.findOne({ _id: req.params.id, gateway: 'duitku' }).select('status');
  if (!found) throw notFound('Pembayaran QRIS tidak ditemukan.');
  if (found.status !== 'pending') return res.json({ ok: true, message: 'Pembayaran ini sudah selesai diproses.' });
  if (payConfig.gateway !== 'duitku') return res.status(409).json({ ok: false, error: 'Duitku tidak aktif (DUITKU_MERCHANT_CODE / DUITKU_API_KEY kosong).' });
  const p = await qris.syncPayment(found._id, { force: true });
  const message = {
    approved: `Sudah dibayar: ${formatMoney(p.amount, p.currency)} — order ditandai Lunas.`,
    expired: 'QR kedaluwarsa / gagal. Order kembali Belum bayar.',
    pending: 'Belum dibayar (status Duitku: menunggu pembayaran).',
  }[p?.status] || 'Status diperbarui.';
  res.json({ ok: true, message });
});

router.post('/:id/approve', (req, res) => review(req, res, true));
router.post('/:id/reject', (req, res) => review(req, res, false));

module.exports = router;
