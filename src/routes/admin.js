const express = require('express');
const User = require('../models/User');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const Setting = require('../models/Setting');
const { removeProof } = require('../utils/proofs');
const { requireAdmin } = require('../middleware/auth');
const mongoose = require('mongoose');
const { escapeRegex, notFound, safeRedirect, codeFromSearch, normalizeLink } = require('../utils/helpers');
const { publish, publishOrder, publishUser, orderPayload } = require('../realtime');
const { CURRENCY_CODES, roundMoney, priceOf, candyPricesOf, addTotal } = require('../utils/money');
const dispatcher = require('../dispatcher');

const router = express.Router();

router.use(requireAdmin);

// Menu Files: upload & download (lihat routes/files.js)
router.use('/files', require('./files'));
// Menu Pembayaran (lihat routes/payments.js)
router.use('/payments', require('./payments'));
// Menu Settings: server API untuk memproses order (lihat routes/settings.js)
router.use('/settings', require('./settings'));
// Alamat lama menu Server
router.get(['/server', '/server/:id'], (req, res) => res.redirect('/admin/settings'));
// Menu Popularity: total candy, order candy, kirim manual (lihat routes/popularity.js)
const popularity = require('./popularity');
router.use('/popularity', popularity);
// Menu History Webhook (lihat routes/webhooks.js)
router.use('/webhooks', require('./webhooks'));

/* ------------------------------- Helpers ------------------------------- */

const wantsJson = (req) => (req.get('Accept') || '').includes('application/json');

// Balas JSON untuk fetch (DataTables) atau flash + redirect untuk form biasa
function reply(req, res, { ok = true, message, status, redirect, data = {} }) {
  if (wantsJson(req)) {
    return res.status(status || (ok ? 200 : 400)).json(ok ? { ok, message, ...data } : { ok, error: message });
  }
  req.flash(ok ? 'success' : 'error', message);
  res.redirect(redirect);
}

// Parameter DataTables server-side (dikirim datar oleh public/js/tables.js)
function dtParams(query, sortable, defaultSort) {
  const start = Math.max(0, parseInt(query.start, 10) || 0);
  const length = Math.min(100, Math.max(1, parseInt(query.length, 10) || 10));
  const search = String(query.q || '').trim().slice(0, 100);
  const field = sortable[query.col];
  const sort = field ? { [field]: query.dir === 'asc' ? 1 : -1 } : { ...defaultSort };
  return { draw: parseInt(query.draw, 10) || 0, start, length, search, sort: { ...sort, _id: -1 } };
}

const orderRow = (o) => ({
  ...orderPayload(o),
  link: o.link,
  code: o.code || null,
  createdAt: o.createdAt,
  user: o.user && o.user.name ? { id: String(o.user._id), name: o.user.name, username: o.user.username } : null,
  // Pengiriman ke server API (menu Settings)
  dispatch: o.dispatch
    ? {
      status: o.dispatch.status,
      server: o.dispatch.server && o.dispatch.server.name ? o.dispatch.server.name : null,
      assignedServer: o.dispatch.assignedServer && o.dispatch.assignedServer.name ? o.dispatch.assignedServer.name : null,
      jobId: o.dispatch.jobId || '',
      attempts: o.dispatch.attempts || 0,
      sends: o.dispatch.sends || 0,
      resend: Boolean(o.dispatch.resend),
      lastError: o.dispatch.lastError || '',
      sentAt: o.dispatch.sentAt || null,
    }
    : null,
});

const userRow = (u, selfId, bill) => {
  const pricing = priceOf(u);
  return {
    id: String(u._id),
    name: u.name,
    username: u.username,
    role: u.role,
    isActive: u.isActive,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt || null,
    isSelf: String(u._id) === String(selfId),
    // Harga per order user ini (custom = diatur admin, selain itu harga default mata uangnya)
    price: pricing.price,
    currency: pricing.currency,
    customPrice: pricing.custom,
    // Harga Popularity per 1.000 candy (null = belum diatur)
    candyPrices: candyPricesOf(u),
    // Tagihan: jumlah harga order belum dibayar (tidak dibatalkan) per mata uang; pending = bukti bayar menunggu verifikasi
    ...(bill ? { unpaidCount: bill.unpaid, unpaidTotals: bill.unpaidTotals, pendingCount: bill.pending } : {}),
  };
};

// Order belum dibayar & menunggu verifikasi per user: Map userId -> { unpaid, pending, unpaidTotals }
// unpaidTotals = jumlah harga order belum dibayar per mata uang ({ IDR: n, USD: n })
async function billsOf(userIds) {
  const unpaid = { $eq: ['$paymentStatus', 'unpaid'] };
  const rows = await Order.aggregate([
    { $match: { user: { $in: userIds }, paymentStatus: { $in: ['unpaid', 'pending'] }, status: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: { user: '$user', cur: { $ifNull: ['$currency', 'IDR'] } },
        unpaid: { $sum: { $cond: [unpaid, 1, 0] } },
        pending: { $sum: { $cond: [unpaid, 0, 1] } },
        total: { $sum: { $cond: [unpaid, { $ifNull: ['$price', 0] }, 0] } },
      },
    },
  ]);
  const bills = new Map();
  for (const r of rows) {
    const key = String(r._id.user);
    const b = bills.get(key) || { unpaid: 0, pending: 0, unpaidTotals: {} };
    b.unpaid += r.unpaid;
    b.pending += r.pending;
    if (r.unpaid) addTotal(b.unpaidTotals, r.total, r._id.cur);
    bills.set(key, b);
  }
  return bills;
}

/* ------------------------------ Dashboard ------------------------------ */

async function dashboardData(selfId) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const [totalUsers, totalAdmins, inactiveUsers, totalOrders, todayOrders, byStatus, recentOrders, recentCandy, recentUsers] =
    await Promise.all([
      User.countDocuments({ role: 'user' }),
      User.countDocuments({ role: 'admin' }),
      User.countDocuments({ isActive: false }),
      // Angka dashboard = order Invite Link saja; order candy hanya tampil di tabel recentCandy
      Order.countDocuments(Order.LINK),
      Order.countDocuments({ ...Order.LINK, createdAt: { $gte: startOfToday } }),
      Order.aggregate([{ $match: Order.LINK }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
      Order.find(Order.LINK).sort({ createdAt: -1 }).limit(10).populate('user', 'name username'),
      Order.find(Order.CANDY).sort({ createdAt: -1 }).limit(10).populate('user', 'name username currency candyPrices'),
      User.find().sort({ createdAt: -1 }).limit(10),
    ]);

  const status = Object.fromEntries(Order.STATUSES.map((s) => [s, 0]));
  byStatus.forEach((s) => { status[s._id] = s.count; });

  return {
    stats: { totalUsers, totalAdmins, inactiveUsers, totalOrders, todayOrders, ...status },
    recentOrders: recentOrders.map(orderRow),
    recentCandy: recentCandy.map(popularity.orderRow),
    recentUsers: recentUsers.map((u) => userRow(u, selfId)),
  };
}

router.get('/', async (req, res) => {
  const { stats } = await dashboardData(req.user._id);
  res.render('admin/dashboard', { title: 'Admin Dashboard', stats });
});

router.get('/api/dashboard', async (req, res) => {
  res.json(await dashboardData(req.user._id));
});

/* -------------------------------- Users -------------------------------- */

// Isian harga: kosong = null; boleh pakai koma desimal (0,5) untuk USD. undefined = tidak valid
function parsePrice(input, currency) {
  const raw = String(input ?? '').trim().replace(/\s/g, '');
  if (!raw) return null;
  const num = Number(currency === 'IDR' ? raw.replace(/[.,]/g, '') : raw.replace(',', '.'));
  return Number.isFinite(num) && num >= 0 && num <= 1e9 ? roundMoney(num, currency) : undefined;
}

function parseUserForm(body, { isNew }) {
  const data = {
    name: String(body.name || '').trim(),
    username: User.sanitizeUsername(body.username),
    role: body.role === 'admin' ? 'admin' : 'user',
    isActive: body.isActive === 'on',
    currency: CURRENCY_CODES.includes(body.currency) ? body.currency : 'IDR',
  };
  data.price = parsePrice(body.price, data.currency); // kosong = harga default
  data.candyPrices = {
    candyCane: parsePrice(body.candyCanePrice, data.currency),
    winterGiftBox: parsePrice(body.winterGiftBoxPrice, data.currency),
  };
  let priceError = null;
  if (data.price === undefined) priceError = 'Invalid price per order.';
  else if (data.candyPrices.candyCane === undefined) priceError = 'Invalid Candy Cane price.';
  else if (data.candyPrices.winterGiftBox === undefined) priceError = 'Invalid Winter Gift Box price.';
  const password = String(body.password || '');
  let error = null;
  if (priceError) error = priceError;
  else if (data.name.length < 2) error = 'Name must be at least 2 characters.';
  else if (User.usernameError(data.username)) error = User.usernameError(data.username);
  else if ((isNew || password) && password.length < 6) error = 'Password must be at least 6 characters.';
  return { data, password, error };
}

router.get('/users', (req, res) => {
  const role = ['user', 'admin'].includes(req.query.role) ? req.query.role : '';
  res.render('admin/users/index', { title: 'Manage Users', role });
});

router.get('/api/users', async (req, res) => {
  const p = dtParams(
    req.query,
    { name: 'name', username: 'username', role: 'role', isActive: 'isActive', createdAt: 'createdAt', lastLoginAt: 'lastLoginAt' },
    { createdAt: -1 }
  );
  const base = ['user', 'admin'].includes(req.query.role) ? { role: req.query.role } : {};
  const filter = { ...base };
  if (p.search) {
    const re = new RegExp(escapeRegex(p.search), 'i');
    filter.$or = [{ name: re }, { username: re }];
  }

  const [recordsTotal, recordsFiltered, users] = await Promise.all([
    User.countDocuments(base),
    User.countDocuments(filter),
    User.find(filter).sort(p.sort).skip(p.start).limit(p.length),
  ]);
  const bills = await billsOf(users.map((u) => u._id));
  const none = { unpaid: 0, pending: 0, unpaidTotals: {} };
  res.json({
    draw: p.draw, recordsTotal, recordsFiltered,
    data: users.map((u) => userRow(u, req.user._id, bills.get(String(u._id)) || none)),
  });
});

router.get('/users/new', (req, res) => {
  res.render('admin/users/form', { title: 'Add User', user: { role: 'user', isActive: true }, isNew: true });
});

router.post('/users', async (req, res) => {
  const { data, password, error } = parseUserForm(req.body, { isNew: true });
  const fail = (msg) => res.status(422).render('admin/users/form', { title: 'Add User', user: data, isNew: true, error: msg });

  if (error) return fail(error);
  if (await User.exists({ username: data.username })) return fail(`Username "${data.username}" is already taken.`);

  const user = await User.create({ ...data, password });
  publishUser('created', user._id);
  req.flash('success', `User ${data.name} has been added.`);
  res.redirect('/admin/users');
});

router.get('/users/:id/edit', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw notFound();
  res.render('admin/users/form', { title: 'Edit User', user, isNew: false });
});

router.put('/users/:id', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw notFound();

  const { data, password, error } = parseUserForm(req.body, { isNew: false });
  const fail = (msg) =>
    res.status(422).render('admin/users/form', { title: 'Edit User', user: { ...data, _id: user._id }, isNew: false, error: msg });

  if (error) return fail(error);
  const isSelf = user._id.equals(req.user._id);
  if (isSelf && data.role !== 'admin') return fail('You cannot downgrade the role of your own account.');
  if (isSelf && !data.isActive) return fail('You cannot deactivate your own account.');
  if (await User.exists({ username: data.username, _id: { $ne: user._id } })) return fail(`Username "${data.username}" is already taken by another user.`);

  Object.assign(user, data);
  if (password) user.password = password;
  await user.save();
  publishUser('updated', user._id);

  req.flash('success', `${user.name} has been updated.`);
  res.redirect('/admin/users');
});

router.patch('/users/:id/toggle', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw notFound();
  if (user._id.equals(req.user._id)) {
    return reply(req, res, { ok: false, message: 'You cannot deactivate your own account.', redirect: '/admin/users' });
  }
  user.isActive = !user.isActive;
  await user.save();
  publishUser('updated', user._id);
  reply(req, res, { message: `${user.name} is now ${user.isActive ? 'active' : 'inactive'}.`, redirect: '/admin/users' });
});

router.delete('/users/:id', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw notFound();
  if (user._id.equals(req.user._id)) {
    return reply(req, res, { ok: false, message: 'You cannot delete your own account.', redirect: '/admin/users' });
  }
  const payments = await Payment.find({ user: user._id }).select('proof.storedName');
  await Promise.all([user.deleteOne(), Order.deleteMany({ user: user._id }), Payment.deleteMany({ user: user._id })]);
  await Promise.all(payments.map((p) => removeProof(p.proof?.storedName)));
  publishUser('deleted', user._id);
  publishOrder('bulk', null);
  reply(req, res, { message: `User ${user.name} and their orders have been deleted.`, redirect: '/admin/users' });
});

/* -------------------------------- Orders ------------------------------- */

router.get('/orders', async (req, res) => {
  const status = Order.STATUSES.includes(req.query.status) ? req.query.status : '';
  // Pilihan user untuk form "Tambah order"
  const [users, orderClose] = await Promise.all([User.find().sort({ name: 1 }).select('name username role'), Setting.orderClose()]);
  res.render('admin/orders/index', {
    title: 'Invite Link',
    status,
    orderClose,
    users: users.map((u) => ({ id: String(u._id), name: u.name, username: u.username, role: u.role })),
    me: String(req.user._id),
    defaultTarget: Order.DEFAULT_TARGET,
  });
});

const MAX_ORDER_LINKS = 100;

// Tambah order dari admin: satu link per baris (maks MAX_ORDER_LINKS), untuk user yang dipilih
router.post('/orders', async (req, res) => {
  const back = '/admin/orders';
  const fail = (message, status = 422) => reply(req, res, { ok: false, status, message, redirect: back });

  if (!mongoose.isValidObjectId(req.body.user)) return fail('Select the order owner.');
  const user = await User.findById(req.body.user).select('name username price currency');
  if (!user) return fail('User not found.');

  const lines = String(req.body.links || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return fail('Enter at least one order link.');
  if (lines.length > MAX_ORDER_LINKS) return fail(`At most ${MAX_ORDER_LINKS} links at a time (got ${lines.length}).`);
  const links = lines.map((l) => normalizeLink(l));
  const bad = links.map((l, i) => (!l || !Order.extractCode(l) ? i + 1 : 0)).filter(Boolean);
  if (bad.length) {
    return fail(`Invalid link on line ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? ', …' : ''}. The link must contain a code, for example: https://lordsmobile.igg.com/event/crystal_rain_game/?code=19774_2347fi`);
  }

  const target = parseInt(req.body.target, 10) || Order.DEFAULT_TARGET;
  if (target < 1 || target > 1000) return fail('Click target must be 1–1000.');
  const paid = req.body.paymentStatus === 'paid';
  const dispatch = req.body.dispatch === 'on' || req.body.dispatch === 'true';

  const pricing = Order.priceFields(user);
  const orders = await Order.create(links.map((link) => ({
    user: user._id,
    link,
    target,
    ...pricing,
    ...(paid ? { paymentStatus: 'paid', paidAt: new Date(), paidAmount: pricing.price, paidCurrency: pricing.currency } : {}),
    // Kirim otomatis ke server API (src/dispatcher.js); tanpa ini order hanya bisa diproses manual / "Kirim ke server"
    ...(dispatch ? dispatcher.queueSet() : {}),
  })));
  orders.forEach((o) => publishOrder('created', o));
  if (dispatch) dispatcher.kick();

  const n = orders.length;
  reply(req, res, {
    message: `${n} order(s) added for ${user.name}${dispatch ? ' and queued for a server' : ''}.`,
    redirect: back,
    data: { count: n },
  });
});

// Batas waktu order: setelah waktu ini user tidak bisa membuat order baru.
// closeAt = ISO dari browser (zona waktu admin); cadangan closeAtLocal (datetime-local, zona waktu server).
router.post('/settings/order-close', async (req, res) => {
  const back = '/admin/orders';
  if (req.body.action === 'clear') {
    await Setting.setOrderCloseAt(null);
    return reply(req, res, { message: 'Order deadline removed. Users can order at any time.', redirect: back });
  }
  const at = new Date(String(req.body.closeAt || req.body.closeAtLocal || '').trim());
  if (Number.isNaN(at.getTime())) {
    return reply(req, res, { ok: false, status: 422, message: 'Enter a valid date and time for the order deadline.', redirect: back });
  }
  await Setting.setOrderCloseAt(at);
  reply(req, res, {
    message: at <= new Date() ? 'Order deadline saved. Orders are now closed for users.' : 'Order deadline saved. Users cannot order after that time.',
    redirect: back,
  });
});

router.get('/api/orders', async (req, res) => {
  const p = dtParams(req.query, { createdAt: 'createdAt', closedAt: 'closedAt', link: 'link', status: 'status', clicks: 'clicks', paymentStatus: 'paymentStatus' }, { createdAt: -1 });
  const base = { ...Order.LINK, ...(Order.STATUSES.includes(req.query.status) ? { status: req.query.status } : {}) };
  const filter = { ...base };
  // Jika yang dicari berupa link berisi code=, cari berdasarkan code-nya saja
  const code = codeFromSearch(req.query.q);
  if (code) {
    filter.code = new RegExp(escapeRegex(code), 'i');
  } else if (p.search) {
    const re = new RegExp(escapeRegex(p.search), 'i');
    const userIds = await User.find({ $or: [{ name: re }, { username: re }] }).distinct('_id');
    filter.$or = [{ link: re }, { code: re }, { user: { $in: userIds } }];
  }

  const [recordsTotal, recordsFiltered, orders] = await Promise.all([
    Order.countDocuments(base),
    Order.countDocuments(filter),
    Order.find(filter).sort(p.sort).skip(p.start).limit(p.length).populate('user', 'name username').populate('dispatch.server', 'name').populate('dispatch.assignedServer', 'name'),
  ]);
  res.json({ draw: p.draw, recordsTotal, recordsFiltered, data: orders.map(orderRow) });
});

// Aksi di bawah hanya untuk order Invite Link; order candy diatur di routes/popularity.js
router.use('/orders/:id', async (req, res, next) => {
  if (mongoose.isValidObjectId(req.params.id) && (await Order.exists({ _id: req.params.id, ...Order.CANDY }))) {
    throw notFound('This is a candy order. Manage it on the Popularity page.');
  }
  next();
});

// Dipanggil (fetch) saat admin menekan "Go to link"; link-nya dibuka langsung oleh browser
router.post('/orders/:id/click', async (req, res) => {
  const result = await Order.registerClick(req.params.id);
  if (!result) return res.status(404).json({ ok: false, error: 'Order not found.' });
  const { order, counted } = result;
  if (counted) publishOrder('updated', order);
  res.json({ ok: true, counted, order: orderPayload(order) });
});

// Antrekan (lagi) order untuk dikirim ke server API, mis. order lama atau setelah server berganti
router.post('/orders/:id/dispatch', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  const order = await dispatcher.queue(req.params.id);
  if (!order) {
    const exists = await Order.exists({ _id: req.params.id });
    if (!exists) throw notFound();
    return reply(req, res, { ok: false, status: 409, message: 'Only Pending/Processing orders can be sent to a server.', redirect: back });
  }
  const pinned = order.dispatch && (order.dispatch.assignedServer || order.dispatch.server);
  reply(req, res, {
    message: order.dispatch?.resend
      ? 'This order\'s job is still running on the server. A new job will be sent once that job has fully finished.'
      : pinned ? 'The order will be sent again once the server is free.' : 'The order is queued and will be sent once the server is free.',
    redirect: back,
  });
});

router.patch('/orders/:id/status', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  if (!Order.STATUSES.includes(req.body.status)) {
    return reply(req, res, { ok: false, status: 422, message: 'Invalid status.', redirect: back });
  }
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound();
  const order = await Order.findByIdAndUpdate(req.params.id, Order.statusPipeline(req.body.status), { returnDocument: 'after', ...Order.PIPELINE });
  if (!order) throw notFound();
  publishOrder('updated', order);
  reply(req, res, { message: 'Order status updated.', redirect: back, data: { order: orderPayload(order) } });
});

router.patch('/orders/:id/payment', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  const paymentStatus = req.body.paymentStatus;
  if (!Order.PAYMENT_STATUSES.includes(paymentStatus)) {
    return reply(req, res, { ok: false, status: 422, message: 'Invalid payment status.', redirect: back });
  }
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound();
  const current = await Order.findById(req.params.id).select('user price currency').populate('user', 'price currency');
  if (!current) throw notFound();
  // Nominal lunas = harga tersimpan di order (data lama tanpa harga: harga user saat ini)
  const pricing = current.price != null ? { price: current.price, currency: current.currency || 'IDR' } : priceOf(current.user);
  const order = await Order.findByIdAndUpdate(
    req.params.id,
    paymentStatus === 'paid'
      ? { paymentStatus, paidAt: new Date(), paidAmount: pricing.price, paidCurrency: pricing.currency }
      : { paymentStatus, paidAt: null, paidAmount: null, paidCurrency: null, ...(paymentStatus === 'unpaid' ? { payment: null } : {}) },
    { returnDocument: 'after' }
  );
  if (!order) throw notFound();
  publishOrder('updated', order);
  const message = { paid: 'Order marked as Paid.', pending: 'Order marked as Awaiting payment.', unpaid: 'Order marked as Unpaid.' }[paymentStatus];
  reply(req, res, { message, redirect: back, data: { order: orderPayload(order) } });
});

// Ganti pemilik order (A -> B). Order Unpaid ikut pindah ke tagihan B (harga & mata uang B);
// order Lunas tetap Lunas dengan nominal saat dilunasi. Order yang terkunci di pembayaran yang masih berjalan
// (bukti menunggu verifikasi / QRIS aktif) ditolak agar pembayaran itu tidak rusak.
router.patch('/orders/:id/owner', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  const fail = (message, status = 422) => reply(req, res, { ok: false, status, message, redirect: back });
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Order not found.');
  if (!mongoose.isValidObjectId(req.body.user)) return fail('Select the new owner.');

  const [current, owner] = await Promise.all([
    Order.findById(req.params.id).select('user code paymentStatus').populate('user', 'name username'),
    User.findById(req.body.user).select('name username price currency'),
  ]);
  if (!current) throw notFound('Order not found.');
  if (!owner) return fail('User not found.');
  const fromId = current.user?._id || current.user;
  if (String(fromId) === String(owner._id)) return fail(`This order already belongs to ${owner.name}.`, 409);
  if (current.paymentStatus === 'pending') {
    return fail('This order is part of a payment that is still in progress (proof awaiting verification or active QRIS). Approve, reject, or cancel that payment first.', 409);
  }

  // Atomik: hanya jika pemilik & status bayar belum berubah sejak dibaca.
  // Order belum lunas memakai harga & mata uang pemilik baru; order Lunas tetap dengan harganya.
  const order = await Order.findOneAndUpdate(
    { _id: current._id, user: fromId, paymentStatus: current.paymentStatus },
    { $set: { user: owner._id, ...(current.paymentStatus === 'paid' ? {} : Order.priceFields(owner)) } },
    { returnDocument: 'after' }
  );
  if (!order) return fail('The order changed in the meantime. Reload and try again.', 409);

  // Halaman pemilik lama & baru ikut diperbarui
  publish('order', { type: 'deleted', order: { ...orderPayload(order), user: String(fromId) } });
  publishOrder('created', order);
  const from = current.user?.name ? `${current.user.name} (@${current.user.username})` : 'deleted user';
  reply(req, res, {
    message: `Order ${order.code || ''} moved from ${from} to ${owner.name} (@${owner.username}).`.replace('  ', ' '),
    redirect: back,
    data: { order: orderPayload(order) },
  });
});

router.delete('/orders/:id', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  const order = await Order.findByIdAndDelete(req.params.id);
  if (!order) throw notFound();
  publishOrder('deleted', order);
  reply(req, res, { message: 'Order deleted.', redirect: back });
});

module.exports = router;
