// Menu Pembayaran (khusus admin): ringkasan, tagihan per user, riwayat lunas.
// Dipasang di dalam router admin, jadi requireAdmin sudah berlaku.
// Tagihan = jumlah harga order belum dibayar (tidak dibatalkan); harga & mata uang disimpan di order saat dibuat,
// jadi tidak ikut berubah jika harga user diganti.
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
const usdt = require('../usdt');
const payConfig = require('../config/payment');
const { escapeRegex, notFound } = require('../utils/helpers');
const { DEFAULT_PRICE, formatMoney, formatTotals, addTotal, priceOf } = require('../utils/money');
const { publish, publishOrder, orderPayload } = require('../realtime');

const router = express.Router();

const BILLABLE = { paymentStatus: 'unpaid', status: { $ne: 'cancelled' } };
const paidValue = { $ifNull: ['$paidAmount', Order.PRICE] };
const paidCurrency = { $ifNull: ['$paidCurrency', 'IDR'] };
const orderPrice = { $ifNull: ['$price', 0] };
const orderCurrency = { $ifNull: ['$currency', 'IDR'] };
const isBillable = { $and: [{ $eq: ['$paymentStatus', 'unpaid'] }, { $ne: ['$status', 'cancelled'] }] };

// Baris hasil $group per mata uang ({ _id: 'IDR', total }) -> { IDR: total }
const toTotals = (rows, key = 'total') => rows.reduce((t, r) => addTotal(t, r[key], r._id), {});

// Total tagihan (jumlah harga order belum dibayar) per mata uang: { count, users, totals }
async function unpaidTotals() {
  const [perCurrency, users] = await Promise.all([
    Order.aggregate([{ $match: BILLABLE }, { $group: { _id: orderCurrency, count: { $sum: 1 }, total: { $sum: orderPrice } } }]),
    Order.distinct('user', BILLABLE),
  ]);
  return { count: perCurrency.reduce((n, r) => n + r.count, 0), users: users.length, totals: toTotals(perCurrency) };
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
    feePercent: payConfig.feePercent,
    feeLabel: payConfig.feeLabel,
    binance: usdt.status(), // USDT otomatis: { enabled, error, warning, checkedAt }
  };
}

router.get('/', async (req, res) => {
  res.render('admin/payments/index', { title: 'Payments', s: await summary() });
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
    // Per user + mata uang (lunas: paidCurrency, lainnya: mata uang order), lalu digabung per user
    // (unpaidTotals / paidTotals = total per mata uang)
    {
      $group: {
        _id: { user: '$user', cur: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, paidCurrency, orderCurrency] } },
        unpaidCount: { $sum: { $cond: [isBillable, 1, 0] } },
        unpaidTotal: { $sum: { $cond: [isBillable, orderPrice, 0] } },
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
        unpaidTotals: { $push: { _id: '$_id.cur', total: '$unpaidTotal' } },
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
        unpaidTotals: toTotals(r.unpaidTotals),
        paidCount: r.paidCount,
        paidTotals: toTotals(r.paidTotals),
        totalOrders: r.totalOrders,
        lastOrderAt: r.lastOrderAt,
      };
    }),
  });
});

// Tandai semua tagihan seorang user sebagai lunas (nominal = harga tersimpan di tiap order)
router.post('/users/:id/pay', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('User not found.');
  const userId = new mongoose.Types.ObjectId(String(req.params.id));
  const user = await User.findById(userId).select('name username');
  const now = new Date();
  const { modifiedCount } = await Order.updateMany({ user: userId, ...BILLABLE }, Order.paidPipeline({ now }), Order.PIPELINE);
  if (!modifiedCount) return res.status(409).json({ ok: false, error: 'This user has no bills.' });
  const paid = await Order.aggregate([
    { $match: { user: userId, paymentStatus: 'paid', paidAt: now } },
    { $group: { _id: paidCurrency, total: { $sum: paidValue } } },
  ]);

  publish('order', { type: 'bulk', order: { id: null, user: String(userId) } });
  const who = user ? `${user.name} (@${user.username})` : 'user';
  res.json({ ok: true, message: `${modifiedCount} order(s) of ${who} marked as Paid (${formatTotals(toTotals(paid))}).` });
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
  if (!order) throw notFound('Paid order not found.');
  publishOrder('updated', order);
  res.json({ ok: true, message: `Payment for order ${order.code || ''} cancelled.`.replace('  ', ' '), order: orderPayload(order) });
});

/* ------------------------- Verifikasi bukti bayar ------------------------- */

const paymentRow = (p) => ({
  id: String(p._id),
  createdAt: p.createdAt,
  user: p.user && p.user.name ? { id: String(p.user._id), name: p.user.name, username: p.user.username } : null,
  count: p.count,
  price: p.price,
  ...Payment.breakdown(p), // subtotal, fee, feePercent, feeLabel
  amount: p.amount, // subtotal + fee gateway
  currency: p.currency || 'IDR',
  codes: p.codes,
  method: p.method,
  channel: Payment.channelOf(p), // duitku | binance | transfer
  paidAt: Payment.paidAtOf(p),
  gateway: p.gateway || 'manual',
  reference: Payment.referenceOf(p),
  payAmount: p.binance?.payAmount || '', // nominal unik USDT
  expiresAt: p.duitku?.expiresAt || p.binance?.expiresAt || null,
  status: p.status,
  note: p.note,
  reviewedAt: p.reviewedAt,
  reviewedBy: p.reviewedBy && p.reviewedBy.name ? { name: p.reviewedBy.name, username: p.reviewedBy.username } : null,
  proofUrl: !p.proof?.storedName ? null : `/admin/payments/proofs/${p._id}`,
});

router.get('/api/verifications', async (req, res) => {
  const p = dt(req.query);
  // pending = bukti manual menunggu verifikasi; awaiting = QRIS / USDT otomatis yang belum dibayar
  const status = req.query.status === 'awaiting' || Payment.STATUSES.includes(req.query.status) ? req.query.status : '';
  const base = status === 'awaiting' ? { status: 'pending', ...Payment.AUTO } : status === 'pending' ? { status, ...Payment.MANUAL } : status ? { status } : {};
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

// Riwayat pembayaran per transaksi (Duitku, Binance, transfer) + total yang diterima sesuai filter
router.get('/api/transactions', async (req, res) => {
  const p = dt(req.query);
  const base = {
    ...(Payment.CHANNELS[req.query.channel] || {}),
    ...(Payment.STATUSES.includes(req.query.status) ? { status: req.query.status } : {}),
  };
  const filter = { ...base };
  if (p.search) {
    const re = new RegExp(escapeRegex(p.search), 'i');
    filter.$or = [{ codes: re }, { 'duitku.reference': re }, { 'binance.transactionId': re }, { user: { $in: await userIdsMatching(p.search) } }];
  }
  const sort = { [p.col === 'amount' ? 'amount' : 'createdAt']: p.dir, _id: -1 };
  const [recordsTotal, recordsFiltered, rows, received] = await Promise.all([
    Payment.countDocuments(base),
    Payment.countDocuments(filter),
    Payment.find(filter).sort(sort).skip(p.start).limit(p.length).populate('user', 'name username').populate('reviewedBy', 'name username'),
    Payment.aggregate([
      { $match: { $and: [filter, { status: 'approved' }] } },
      { $group: { _id: { $ifNull: ['$currency', 'IDR'] }, total: { $sum: '$amount' } } },
    ]),
  ]);
  res.json({ draw: p.draw, recordsTotal, recordsFiltered, data: rows.map(paymentRow), received: toTotals(received) });
});

// Tampilkan foto bukti bayar (hanya admin). File sudah dipastikan gambar saat upload.
router.get('/proofs/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Payment proof not found.');
  const payment = await Payment.findById(req.params.id).select('proof');
  if (!payment?.proof?.storedName) throw notFound('Payment proof not found.');
  const file = proofPath(payment.proof.storedName);
  try { await fs.promises.access(file); } catch { throw notFound('Payment proof file is missing on the server.'); }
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
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Payment proof not found.');
  const note = String(req.body.note || '').trim().slice(0, 300);
  // Hanya bukti yang masih pending yang bisa diproses (aman dari klik ganda / dua admin)
  const payment = await Payment.findOneAndUpdate(
    { _id: req.params.id, status: 'pending', ...Payment.MANUAL },
    { $set: { status: approve ? 'approved' : 'rejected', note: approve ? '' : note, reviewedBy: req.user._id, reviewedAt: new Date() }, $unset: { 'binance.slot': 1 } },
    { returnDocument: 'after' }
  ).populate('user', 'name username');
  if (!payment) {
    const exists = await Payment.findById(req.params.id).select('gateway');
    if (!exists) throw notFound('Payment proof not found.');
    if (exists.gateway === 'binance') return res.status(409).json({ ok: false, error: 'This Binance payment is verified automatically. Use the Check status button.' });
    if (exists.gateway === 'duitku') return res.status(409).json({ ok: false, error: 'QRIS payments are verified automatically by Duitku. Use the Check status button.' });
    return res.status(409).json({ ok: false, error: 'This payment proof has already been processed.' });
  }

  const orderFilter = { payment: payment._id, paymentStatus: 'pending' };
  const { modifiedCount } = approve
    ? await Order.updateMany(orderFilter, Order.paidPipeline({ price: payment.price, currency: payment.currency }), Order.PIPELINE)
    : await Order.updateMany(orderFilter, { $set: { paymentStatus: 'unpaid', payment: null } });

  publish('order', { type: 'bulk', order: { id: null, user: String(payment.user?._id || payment.user) } });
  publish('payment', { type: 'updated', id: String(payment._id) });
  const who = payment.user?.name ? `${payment.user.name} (@${payment.user.username})` : 'user';
  const message = approve
    ? `Payment of ${formatMoney(payment.amount, payment.currency)} from ${who} approved: ${modifiedCount} order(s) Paid.`
    : `Payment proof from ${who} rejected: ${modifiedCount} order(s) back to Unpaid.`;
  res.json({ ok: true, message, payment: paymentRow(payment) });
}

// Cek status pembayaran QRIS (Duitku) / USDT (Binance) sekarang
router.post('/:id/check', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Payment not found.');
  const found = await Payment.findOne({ _id: req.params.id, ...Payment.AUTO }).select('status gateway');
  if (!found) throw notFound('Payment not found.');
  if (found.status !== 'pending') return res.json({ ok: true, message: 'This payment has already been processed.' });
  if (found.gateway === 'binance') {
    if (!payConfig.binanceAuto.enabled) return res.status(409).json({ ok: false, error: 'Automatic Binance payment is not active (BINANCE_API_KEY / BINANCE_API_SECRET is empty).' });
    await usdt.check();
    const { error } = usdt.status();
    if (error) return res.status(502).json({ ok: false, error });
    const { status } = await Payment.findById(found._id).select('status');
    return res.json({ ok: true, message: { approved: 'Paid: orders marked as Paid.', expired: 'No payment was received in time. Orders are back to Unpaid.' }[status] || 'Not received yet.' });
  }
  if (payConfig.gateway !== 'duitku') return res.status(409).json({ ok: false, error: 'Duitku is not active (DUITKU_MERCHANT_CODE / DUITKU_API_KEY is empty).' });
  const p = await qris.syncPayment(found._id, { force: true });
  const message = {
    approved: `Paid: ${formatMoney(p.amount, p.currency)} — orders marked as Paid.`,
    expired: 'QR expired / failed. Orders are back to Unpaid.',
    pending: 'Not paid yet (Duitku status: awaiting payment).',
  }[p?.status] || 'Status updated.';
  res.json({ ok: true, message });
});

router.post('/:id/approve', (req, res) => review(req, res, true));
router.post('/:id/reject', (req, res) => review(req, res, false));

module.exports = router;
