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
const { publishOrder } = require('../realtime');
const { formatMoney, candyPricesOf, normCurrency } = require('../utils/money');

const router = express.Router();
const NO_SERVER = 'The server is not set up yet. Fill it in on the Settings page.';
const HISTORY = 50;
const STOPPING = 'Stopping. Accounts that are already sending finish first; the final count follows in a moment.';

const row = (s) => ({
  id: String(s._id),
  recipient: s.recipient,
  itemId: s.itemId,
  candy: CandySend.ITEMS[s.itemId],
  amount: s.amount,
  // Total semua putaran; selama dikirim: yang sudah terkirim sebelumnya + progres putaran ini dari server
  sent: s.status === 'sending' ? (s.base || 0) + (s.progress ?? 0) : s.sent,
  status: s.status,
  error: s.error,
  reason: s.status === 'complete' ? '' : s.reason, // alasan gagal dari launcher (webhook candy_send_failed)
  failures: s.failures,
  accountErrors: s.accountErrors.map((e) => ({ iggId: e.iggId, error: e.error })),
  by: s.sentBy?.name || null,
  order: Boolean(s.order),
  resends: s.resends || 0, // berapa kali baris ini dilanjutkan (kirim ulang otomatis / Resend)
  attempt: s.attempt || 0, // kirim ulang otomatis sejak tindakan admin terakhir
  legacyResend: Boolean(s.retryOf), // data lama: kirim ulang di baris baru
  continued: Boolean(s.previous?.status), // pending yang melanjutkan baris ini: dibatalkan = kembali ke hasil sebelumnya
  stopping: s.status === 'sending' && Boolean(s.stop), // stop sudah diminta, menunggu hasil akhir dari server
  createdAt: s.createdAt,
});

router.get('/', async (req, res) => {
  const [users, close, options] = await Promise.all([
    User.find().sort({ name: 1 }).select('name username role currency candyPrices'),
    Setting.popularityClose(),
    Setting.candyOrders(),
  ]);
  res.render('admin/popularity/index', {
    title: 'Popularity', maxAmount: candy.MAX_AMOUNT, close, options, me: String(req.user._id),
    // Pilihan pemilik order di form "Add candy order", dengan harga per 1.000 untuk pratinjau tagihan
    users: users.map((u) => {
      const prices = candyPricesOf(u);
      return {
        id: String(u._id), name: u.name, username: u.username, role: u.role, currency: normCurrency(u.currency),
        prices: Object.fromEntries(Object.entries(candy.PRICE_KEY).map(([itemId, key]) => [itemId, prices[key]])),
      };
    }),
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
// Tambah order candy dari admin untuk user yang dipilih: ditagih dengan harga user itu, status bayar pilihan admin,
// langsung masuk antrean kirim (tanpa persetujuan dan batas tagihan belum lunas). Ditolak jika bersama order lain yang belum selesai melebihi stok.
router.post('/orders', async (req, res) => {
  if ((await Setting.popularityClose()).closed) {
    return res.status(403).json({ ok: false, error: 'Popularity is closed: the deadline has passed, so this order was rejected.' });
  }
  if (!mongoose.isValidObjectId(req.body.user)) return res.status(422).json({ ok: false, error: 'Select the order owner.' });
  const owner = await User.findById(req.body.user).select('name username currency candyPrices');
  if (!owner) return res.status(422).json({ ok: false, error: 'User not found.' });
  const { data, error } = candy.parse(req.body);
  if (error) return res.status(422).json({ ok: false, error });
  const quote = candy.quote(owner, data);
  if (!quote) return res.status(422).json({ ok: false, error: `No ${CandySend.ITEMS[data.itemId]} price is set for ${owner.name}. Set it in the user form first.` });
  const paid = req.body.paymentStatus === 'paid';
  const { order, error: noStock } = await candy.placeWithinStock(owner, data, quote, { admin: req.user, paid });
  if (noStock) return res.status(409).json({ ok: false, error: noStock });
  res.status(201).json({
    ok: true,
    id: String(order._id),
    message: `Order added for ${owner.name}: ${formatMoney(quote.total, quote.currency)}, ${paid ? 'paid' : 'unpaid'}. It is sent as soon as the server is free.`,
  });
});

// Batalkan kirim manual yang masih menunggu di antrean
router.use('/sends/:id', (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ ok: false, error: 'Send not found.' });
  next();
});

router.post('/sends/:id/cancel', async (req, res) => {
  if (!(await candy.cancel(req.params.id))) {
    return res.status(409).json({ ok: false, error: 'This send has already started (or was removed), so it can no longer be cancelled.' });
  }
  res.json({ ok: true, message: 'Send cancelled. Nothing was sent.' });
});

// Hentikan pengiriman yang sedang berjalan. Order-nya (jika ada) menunggu keputusan admin di Needs review.
router.post('/sends/:id/stop', async (req, res) => {
  const done = await candy.stop({ _id: req.params.id }, 'stop');
  if (!done) return res.status(409).json({ ok: false, error: 'This send is not running any more.' });
  if (done.error) return res.status(409).json({ ok: false, error: done.error });
  res.json({ ok: true, message: STOPPING });
});

// Ganti nickname kirim manual yang masih menunggu di antrean
router.post('/sends/:id/edit', async (req, res) => {
  const { recipient, error } = candy.parseName(req.body.name);
  if (error) return res.status(422).json({ ok: false, error });
  if (!(await candy.rename(req.params.id, recipient))) {
    return res.status(409).json({ ok: false, error: 'This send has already started (or was removed), so its nickname can no longer be changed.' });
  }
  res.json({ ok: true, message: `Nickname changed to ${recipient}.` });
});

// Kirim ulang kirim manual yang tidak lengkap: nickname & jumlah dari admin, jenis candy & pilihan guild tetap.
// Tidak ditolak batas waktu Popularity karena hanya melanjutkan kiriman yang sudah ada.
router.post('/sends/:id/resend', async (req, res) => {
  const source = await CandySend.findOne({ _id: req.params.id, order: null });
  if (!source) return res.status(404).json({ ok: false, error: 'Send not found.' });
  if (!candy.RESENDABLE.includes(source.status)) {
    return res.status(409).json({ ok: false, error: 'Only a finished send that did not arrive in full can be resent.' });
  }
  const { data, error } = candy.parse({ name: req.body.name, amount: req.body.amount, itemId: source.itemId, leaveCurrent: source.leaveCurrent, leaveAfter: source.leaveAfter });
  if (error) return res.status(422).json({ ok: false, error });
  if (!(await Server.current())) return res.status(409).json({ ok: false, error: NO_SERVER });
  const doc = await candy.resend(source._id, data, req.user);
  if (!doc) return res.status(409).json({ ok: false, error: 'This send has changed in the meantime. Reload and try again.' });
  res.status(202).json({ ok: true, id: String(doc._id), message: `Resend queued: ${data.amount.toLocaleString('en-US')} ${CandySend.ITEMS[doc.itemId]} to ${doc.recipient}.` });
});

/* ------------------------------- Order candy ------------------------------ */

// Cara mengirim order candy: otomatis atau menunggu persetujuan, dan pilihan guild
router.post('/options', async (req, res) => {
  const on = (k) => req.body[k] === 'on';
  await Setting.setCandyOrders({ auto: on('auto'), leaveCurrent: on('leaveCurrent'), leaveAfter: on('leaveAfter') });
  req.flash('success', on('auto') ? 'Saved. New orders are sent without approval.' : 'Saved. New orders wait for your approval.');
  res.redirect('/admin/popularity');
});

// Jenis candy yang bisa dipilih saat edit order: jenis order itu, plus jenis lain yang harganya diatur untuk user-nya
// (dalam mata uang order) selama belum ada yang terkirim
function itemChoices(o) {
  const prices = o.user?.name && normCurrency(o.user.currency) === o.currency ? candyPricesOf(o.user) : {};
  return Object.keys(CandySend.ITEMS).map(Number)
    .filter((id) => id === o.candy.itemId || (!o.candy.sent && prices[candy.PRICE_KEY[id]] != null));
}

const orderRow = (o) => ({
  id: String(o._id),
  createdAt: o.createdAt,
  byAdmin: Boolean(o.candy.createdBy), // ditambahkan admin dari menu Popularity
  user: o.user?.name ? { name: o.user.name, username: o.user.username } : null,
  recipient: o.candy.recipient,
  itemId: o.candy.itemId,
  items: itemChoices(o).map((id) => [id, CandySend.ITEMS[id]]),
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
  closedAt: o.closedAt || null,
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
    Order.find(filter).sort({ createdAt: req.query.dir === 'asc' ? 1 : -1, _id: -1 }).skip(start).limit(length).populate('user', 'name username currency candyPrices'),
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

// Ganti nickname order yang belum dikirim atau berhenti (Awaiting approval / Queued / Needs review)
// Edit order yang belum dikirim atau berhenti (Awaiting approval / Queued / Needs review): nickname, jumlah, jenis candy
router.post('/orders/:id/edit', async (req, res) => {
  const owner = await User.findById(req.order.user).select('currency candyPrices');
  const done = await candy.editOrder(req.order, req.body, owner);
  if (!done) return res.status(409).json({ ok: false, error: CHANGED });
  if (done.error) return res.status(422).json({ ok: false, error: done.error });
  let message = 'Order updated.';
  if (done.repriced) message += ` The bill is now ${formatMoney(done.order.price, done.order.currency)}.`;
  else if (done.locked) message += ' It was already paid or is in a payment, so its bill did not change: settle the difference with the user yourself.';
  res.json({ ok: true, message });
});

const noteOf = (req) => String(req.body.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);

// Hentikan pengiriman order ini; setelah berhenti order masuk Needs review (kirim sisanya atau selesaikan)
router.post('/orders/:id/stop', async (req, res) => {
  const done = await candy.stop({ order: req.order._id }, 'stop');
  if (!done) return res.status(409).json({ ok: false, error: CHANGED });
  if (done.error) return res.status(409).json({ ok: false, error: done.error });
  res.json({ ok: true, message: STOPPING });
});

// Batalkan order: yang sedang dikirim dihentikan dulu. Jika sebagian sudah terkirim, order ditutup sebagai Completed
// dan hanya bagian itu yang ditagih.
router.post('/orders/:id/cancel', async (req, res) => {
  const done = await candy.cancelOrder(req.order, noteOf(req));
  if (!done) return res.status(409).json({ ok: false, error: CHANGED });
  if (done.error) return res.status(409).json({ ok: false, error: done.error });
  if (done.stopping) return res.json({ ok: true, message: `${STOPPING} The order is closed after that.` });
  const { order, repriced } = done;
  let message = order.status === 'cancelled' ? 'Order cancelled.' : 'The rest is cancelled. The order is closed with what was already sent.';
  if (repriced) message += ` The bill is now ${formatMoney(order.price, order.currency)}.`;
  else if (order.paymentStatus !== 'unpaid') message += LOCKED;
  else if (order.status === 'cancelled') message += ' It is not billed.';
  res.json({ ok: true, message });
});

router.post('/orders/:id/reject', async (req, res) => {
  const order = await candy.reject(req.order._id, noteOf(req));
  if (!order) return res.status(409).json({ ok: false, error: CHANGED });
  res.json({ ok: true, message: `Order rejected.${order.paymentStatus === 'unpaid' ? ' It is not billed.' : ' It was already paid or is in a payment: refund the user yourself if needed.'}` });
});

// Tandai lunas order yang sudah Completed (tagihannya sudah final). Bisa dibatalkan di Payments > Paid orders.
// Order yang sedang di dalam pembayaran (pending) tidak disentuh.
router.post('/orders/:id/paid', async (req, res) => {
  const { _id, price, currency } = req.order;
  const order = await Order.findOneAndUpdate(
    { _id, status: 'completed', paymentStatus: 'unpaid', price },
    { $set: { paymentStatus: 'paid', paidAt: new Date(), paidAmount: price, paidCurrency: currency } },
    { returnDocument: 'after' }
  );
  if (!order) return res.status(409).json({ ok: false, error: CHANGED });
  publishOrder('updated', order);
  res.json({ ok: true, message: `Order marked as Paid (${formatMoney(price, currency)}).` });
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
module.exports.orderRow = orderRow; // dipakai dashboard admin
