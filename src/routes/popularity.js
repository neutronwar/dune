// Menu Popularity (khusus admin): total candy dari server di menu Settings (GET /api/candy/totals), order candy dari user,
// kirim candy manual (src/candy.js), dan riwayat pengirimannya.
// Dipasang di dalam router admin, jadi requireAdmin sudah berlaku. API key hanya dipakai di sini, tidak dikirim ke browser.
const express = require('express');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const User = require('../models/User');
const Server = require('../models/Server');
const Setting = require('../models/Setting');
const CandySend = require('../models/CandySend');
const candy = require('../candy');
const serverApi = require('../serverApi');
const { escapeRegex } = require('../utils/helpers');
const { formatMoney } = require('../utils/money');

const router = express.Router();
const NO_SERVER = 'The server is not set up yet. Fill it in on the Settings page.';
const HISTORY = 50;

const row = (s) => ({
  id: String(s._id),
  recipient: s.recipient,
  itemId: s.itemId,
  candy: CandySend.ITEMS[s.itemId],
  amount: s.amount,
  sent: s.status === 'sending' ? s.progress : s.sent, // selama dikirim: progres dari server
  status: s.status,
  error: s.error,
  failures: s.failures,
  accountErrors: s.accountErrors.map((e) => ({ iggId: e.iggId, error: e.error })),
  by: s.sentBy?.name || null,
  order: Boolean(s.order),
  attempt: s.attempt || 0, // > 0 = kirim ulang otomatis sisa dari Partly sent
  createdAt: s.createdAt,
});

router.get('/', async (req, res) => {
  res.render('admin/popularity/index', {
    title: 'Popularity', maxAmount: candy.MAX_AMOUNT, close: await Setting.popularityClose(), options: await Setting.candyOrders(),
  });
});

// Batas waktu Popularity: setelah waktu ini order baru dari user dan kirim manual ditolak. Order yang masuk sebelumnya
// tetap bisa diselesaikan.
// closeAt = ISO dari browser (zona waktu admin); cadangan closeAtLocal (datetime-local, zona waktu server).
router.post('/deadline', async (req, res) => {
  if (req.body.action === 'clear') {
    await Setting.setPopularityCloseAt(null);
    req.flash('success', 'Popularity deadline removed. Users can order at any time.');
    return res.redirect('/admin/popularity');
  }
  const at = new Date(String(req.body.closeAt || req.body.closeAtLocal || '').trim());
  if (Number.isNaN(at.getTime())) {
    req.flash('error', 'Enter a valid date and time for the Popularity deadline.');
    return res.redirect('/admin/popularity');
  }
  await Setting.setPopularityCloseAt(at);
  req.flash('success', at <= new Date() ? 'Popularity deadline saved. New orders are now rejected.' : 'Popularity deadline saved. Orders after that time are rejected automatically.');
  res.redirect('/admin/popularity');
});

router.get('/api/candy', async (req, res) => {
  const server = await Server.current({ withKey: true });
  res.set('Cache-Control', 'no-store');
  if (!server) return res.status(409).json({ ok: false, error: NO_SERVER });
  try {
    const { data } = await serverApi.candyTotals(server);
    res.json({ ok: true, totals: serverApi.parseCandyTotals(data) });
  } catch (err) {
    if (!(err instanceof serverApi.ServerApiError)) throw err;
    res.status(502).json({ ok: false, error: err.message });
  }
});

router.get('/api/sends', async (req, res) => {
  const sends = await CandySend.find().sort({ createdAt: -1 }).limit(HISTORY).populate('sentBy', 'name');
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, data: sends.map(row) });
});

// Masukkan ke antrean kirim (langsung dikirim jika server bebas); hasilnya dibaca halaman lewat /api/sends
router.post('/send', async (req, res) => {
  if ((await Setting.popularityClose()).closed) {
    return res.status(403).json({ ok: false, error: 'Popularity is closed: the deadline has passed, so this send was rejected.' });
  }
  const { data, error } = candy.parse(req.body);
  if (error) return res.status(422).json({ ok: false, error });
  if (!(await Server.current())) return res.status(409).json({ ok: false, error: NO_SERVER });
  const doc = await candy.send(data, req.user);
  res.status(202).json({ ok: true, id: String(doc._id) });
});

// Batalkan kirim manual yang masih menunggu di antrean
router.post('/sends/:id/cancel', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ ok: false, error: 'Send not found.' });
  if (!(await candy.cancel(req.params.id))) {
    return res.status(409).json({ ok: false, error: 'This send has already started (or was removed), so it can no longer be cancelled.' });
  }
  res.json({ ok: true, message: 'Send cancelled. Nothing was sent.' });
});

/* ------------------------------- Order candy ------------------------------ */

// Cara mengirim order candy: otomatis atau menunggu persetujuan, dan pilihan guild
router.post('/options', async (req, res) => {
  const on = (k) => req.body[k] === 'on';
  await Setting.setCandyOrders({ auto: on('auto'), leaveCurrent: on('leaveCurrent'), leaveAfter: on('leaveAfter') });
  req.flash('success', on('auto') ? 'Saved. New orders are sent without approval.' : 'Saved. New orders wait for your approval.');
  res.redirect('/admin/popularity');
});

const orderRow = (o) => ({
  id: String(o._id),
  createdAt: o.createdAt,
  user: o.user?.name ? { name: o.user.name, username: o.user.username } : null,
  recipient: o.candy.recipient,
  candy: CandySend.ITEMS[o.candy.itemId],
  amount: o.candy.amount,
  sent: o.candy.sent,
  unitPrice: o.candy.unitPrice,
  price: o.price,
  currency: o.currency,
  state: o.candy.state,
  error: o.candy.error,
  note: o.candy.note,
  status: o.status,
  paymentStatus: o.paymentStatus,
});

const FILTERS = {
  open: { status: { $in: ['pending', 'processing'] } },
  completed: { status: 'completed' },
  cancelled: { status: 'cancelled' },
};

router.get('/api/orders', async (req, res) => {
  const start = Math.max(0, parseInt(req.query.start, 10) || 0);
  const length = Math.min(100, Math.max(1, parseInt(req.query.length, 10) || 10));
  const search = String(req.query.q || '').trim().slice(0, 100);
  const base = { ...Order.CANDY, ...FILTERS[req.query.status] };
  const filter = { ...base };
  if (search) {
    const re = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ 'candy.recipient': re }, { user: { $in: await User.find({ $or: [{ name: re }, { username: re }] }).distinct('_id') } }];
  }
  const [recordsTotal, recordsFiltered, orders, waiting, review] = await Promise.all([
    Order.countDocuments(base),
    Order.countDocuments(filter),
    Order.find(filter).sort({ createdAt: req.query.dir === 'asc' ? 1 : -1, _id: -1 }).skip(start).limit(length).populate('user', 'name username'),
    Order.countDocuments({ 'candy.state': 'waiting' }),
    Order.countDocuments({ 'candy.state': 'review' }),
  ]);
  res.set('Cache-Control', 'no-store');
  res.json({ draw: parseInt(req.query.draw, 10) || 0, recordsTotal, recordsFiltered, data: orders.map(orderRow), counts: { waiting, review } });
});

const CHANGED = 'This order has changed in the meantime. Check its status and try again.';
const LOCKED = ' The order was already paid or is in a payment, so its price did not change: refund the difference yourself if needed.';

router.use('/orders/:id', async (req, res, next) => {
  const found = mongoose.isValidObjectId(req.params.id) && (await Order.findOne({ _id: req.params.id, ...Order.CANDY }));
  if (!found) return res.status(404).json({ ok: false, error: 'Order not found.' });
  req.order = found;
  next();
});

router.post('/orders/:id/approve', async (req, res) => {
  if (!(await Server.current())) return res.status(409).json({ ok: false, error: NO_SERVER });
  if (!(await candy.approve(req.order._id, req.user))) return res.status(409).json({ ok: false, error: CHANGED });
  res.json({ ok: true, message: 'Approved. The order is sent as soon as the server is free.' });
});

router.post('/orders/:id/reject', async (req, res) => {
  const order = await candy.reject(req.order._id, String(req.body.note || '').replace(/\s+/g, ' ').trim().slice(0, 300));
  if (!order) return res.status(409).json({ ok: false, error: CHANGED });
  res.json({ ok: true, message: `Order rejected.${order.paymentStatus === 'unpaid' ? ' It is not billed.' : ' It was already paid or is in a payment: refund the user yourself if needed.'}` });
});

// Order yang berhenti di tengah: arrived = total candy yang benar-benar sampai menurut pengecekan admin
router.post('/orders/:id/resolve', async (req, res) => {
  const { amount } = req.order.candy;
  const raw = String(req.body.arrived ?? '').trim();
  const arrived = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const resend = req.body.action === 'resend';
  if (!(arrived >= 0 && arrived <= amount)) return res.status(422).json({ ok: false, error: `Enter how much candy arrived: 0 to ${amount}.` });
  if (resend && arrived === amount) return res.status(422).json({ ok: false, error: 'All candy has arrived, so there is nothing left to send. Finish the order instead.' });
  if (resend && !(await Server.current())) return res.status(409).json({ ok: false, error: NO_SERVER });
  const done = await candy.resolve(req.order, { arrived, resend }, req.user);
  if (!done) return res.status(409).json({ ok: false, error: CHANGED });
  let message;
  if (resend) message = 'The rest is sent as soon as the server is free.';
  else if (arrived === amount) message = 'Order completed.';
  else {
    message = arrived ? 'Order completed.' : 'Order cancelled: nothing arrived.';
    if (done.repriced) message += ` The bill is now ${formatMoney(done.order.price, done.order.currency)}.`;
    else if (done.order.paymentStatus !== 'unpaid') message += LOCKED;
  }
  res.json({ ok: true, message });
});

module.exports = router;
