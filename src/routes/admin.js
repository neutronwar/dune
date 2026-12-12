const express = require('express');
const User = require('../models/User');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { removeProof } = require('../utils/proofs');
const { requireAdmin } = require('../middleware/auth');
const mongoose = require('mongoose');
const { escapeRegex, notFound, safeRedirect, codeFromSearch, normalizeLink } = require('../utils/helpers');
const { publishOrder, publishUser, orderPayload } = require('../realtime');
const { CURRENCY_CODES, roundMoney, priceOf, amountFor } = require('../utils/money');
const dispatcher = require('../dispatcher');

const router = express.Router();

router.use(requireAdmin);

// Menu Files: upload & download (lihat routes/files.js)
router.use('/files', require('./files'));
// Menu Pembayaran (lihat routes/payments.js)
router.use('/payments', require('./payments'));
// Menu Server: daftar server API (lihat routes/server.js)
router.use('/server', require('./server'));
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
  user: o.user && o.user.name ? { name: o.user.name, username: o.user.username } : null,
  // Pengiriman ke server API (menu Server)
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
    // Tagihan: order belum dibayar (tidak dibatalkan) x harga user; pending = bukti bayar menunggu verifikasi
    ...(bill ? { unpaidCount: bill.unpaid, unpaidTotal: amountFor(bill.unpaid, pricing), pendingCount: bill.pending } : {}),
  };
};

// Jumlah order belum dibayar & menunggu verifikasi per user: Map userId -> { unpaid, pending }
async function billsOf(userIds) {
  const rows = await Order.aggregate([
    { $match: { user: { $in: userIds }, paymentStatus: { $in: ['unpaid', 'pending'] }, status: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: '$user',
        unpaid: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'unpaid'] }, 1, 0] } },
        pending: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'pending'] }, 1, 0] } },
      },
    },
  ]);
  return new Map(rows.map((r) => [String(r._id), { unpaid: r.unpaid, pending: r.pending }]));
}

/* ------------------------------ Dashboard ------------------------------ */

async function dashboardData(selfId) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const [totalUsers, totalAdmins, inactiveUsers, totalOrders, todayOrders, byStatus, recentOrders, recentUsers] =
    await Promise.all([
      User.countDocuments({ role: 'user' }),
      User.countDocuments({ role: 'admin' }),
      User.countDocuments({ isActive: false }),
      Order.countDocuments(),
      Order.countDocuments({ createdAt: { $gte: startOfToday } }),
      Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Order.find().sort({ createdAt: -1 }).limit(10).populate('user', 'name username'),
      User.find().sort({ createdAt: -1 }).limit(10),
    ]);

  const status = Object.fromEntries(Order.STATUSES.map((s) => [s, 0]));
  byStatus.forEach((s) => { status[s._id] = s.count; });

  return {
    stats: { totalUsers, totalAdmins, inactiveUsers, totalOrders, todayOrders, ...status },
    recentOrders: recentOrders.map(orderRow),
    recentUsers: recentUsers.map((u) => userRow(u, selfId)),
  };
}

router.get('/', async (req, res) => {
  const { stats } = await dashboardData(req.user._id);
  res.render('admin/dashboard', { title: 'Dashboard Admin', stats });
});

router.get('/api/dashboard', async (req, res) => {
  res.json(await dashboardData(req.user._id));
});

/* -------------------------------- Users -------------------------------- */

function parseUserForm(body, { isNew }) {
  const data = {
    name: String(body.name || '').trim(),
    username: User.sanitizeUsername(body.username),
    role: body.role === 'admin' ? 'admin' : 'user',
    isActive: body.isActive === 'on',
    currency: CURRENCY_CODES.includes(body.currency) ? body.currency : 'IDR',
    price: null,
  };
  // Harga per order: kosong = harga default; boleh pakai koma desimal (0,5) untuk USD
  const rawPrice = String(body.price ?? '').trim().replace(/\s/g, '');
  let priceError = null;
  if (rawPrice) {
    const num = Number(data.currency === 'IDR' ? rawPrice.replace(/[.,]/g, '') : rawPrice.replace(',', '.'));
    if (!Number.isFinite(num) || num < 0 || num > 1e9) priceError = 'Harga per order tidak valid.';
    else data.price = roundMoney(num, data.currency);
  }
  const password = String(body.password || '');
  let error = null;
  if (priceError) error = priceError;
  else if (data.name.length < 2) error = 'Nama minimal 2 karakter.';
  else if (User.usernameError(data.username)) error = User.usernameError(data.username);
  else if ((isNew || password) && password.length < 6) error = 'Password minimal 6 karakter.';
  return { data, password, error };
}

router.get('/users', (req, res) => {
  const role = ['user', 'admin'].includes(req.query.role) ? req.query.role : '';
  res.render('admin/users/index', { title: 'Kelola Users', role });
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
  const none = { unpaid: 0, pending: 0 };
  res.json({
    draw: p.draw, recordsTotal, recordsFiltered,
    data: users.map((u) => userRow(u, req.user._id, bills.get(String(u._id)) || none)),
  });
});

router.get('/users/new', (req, res) => {
  res.render('admin/users/form', { title: 'Tambah User', user: { role: 'user', isActive: true }, isNew: true });
});

router.post('/users', async (req, res) => {
  const { data, password, error } = parseUserForm(req.body, { isNew: true });
  const fail = (msg) => res.status(422).render('admin/users/form', { title: 'Tambah User', user: data, isNew: true, error: msg });

  if (error) return fail(error);
  if (await User.exists({ username: data.username })) return fail(`Username "${data.username}" sudah dipakai.`);

  const user = await User.create({ ...data, password });
  publishUser('created', user._id);
  req.flash('success', `User ${data.name} berhasil ditambahkan.`);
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
  if (isSelf && data.role !== 'admin') return fail('Anda tidak dapat menurunkan role akun Anda sendiri.');
  if (isSelf && !data.isActive) return fail('Anda tidak dapat menonaktifkan akun Anda sendiri.');
  if (await User.exists({ username: data.username, _id: { $ne: user._id } })) return fail(`Username "${data.username}" sudah dipakai user lain.`);

  Object.assign(user, data);
  if (password) user.password = password;
  await user.save();
  publishUser('updated', user._id);

  req.flash('success', `Data ${user.name} berhasil diperbarui.`);
  res.redirect('/admin/users');
});

router.patch('/users/:id/toggle', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw notFound();
  if (user._id.equals(req.user._id)) {
    return reply(req, res, { ok: false, message: 'Anda tidak dapat menonaktifkan akun Anda sendiri.', redirect: '/admin/users' });
  }
  user.isActive = !user.isActive;
  await user.save();
  publishUser('updated', user._id);
  reply(req, res, { message: `${user.name} sekarang ${user.isActive ? 'aktif' : 'nonaktif'}.`, redirect: '/admin/users' });
});

router.delete('/users/:id', async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw notFound();
  if (user._id.equals(req.user._id)) {
    return reply(req, res, { ok: false, message: 'Anda tidak dapat menghapus akun Anda sendiri.', redirect: '/admin/users' });
  }
  const payments = await Payment.find({ user: user._id }).select('proof.storedName');
  await Promise.all([user.deleteOne(), Order.deleteMany({ user: user._id }), Payment.deleteMany({ user: user._id })]);
  await Promise.all(payments.map((p) => removeProof(p.proof?.storedName)));
  publishUser('deleted', user._id);
  publishOrder('bulk', null);
  reply(req, res, { message: `User ${user.name} beserta order-nya berhasil dihapus.`, redirect: '/admin/users' });
});

/* -------------------------------- Orders ------------------------------- */

router.get('/orders', async (req, res) => {
  const status = Order.STATUSES.includes(req.query.status) ? req.query.status : '';
  // Pilihan user untuk form "Tambah order"
  const users = await User.find().sort({ name: 1 }).select('name username role');
  res.render('admin/orders/index', {
    title: 'Kelola Order',
    status,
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

  if (!mongoose.isValidObjectId(req.body.user)) return fail('Pilih user pemilik order.');
  const user = await User.findById(req.body.user).select('name username price currency');
  if (!user) return fail('User tidak ditemukan.');

  const lines = String(req.body.links || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return fail('Isi minimal satu link order.');
  if (lines.length > MAX_ORDER_LINKS) return fail(`Maksimal ${MAX_ORDER_LINKS} link sekali tambah (ada ${lines.length}).`);
  const links = lines.map((l) => normalizeLink(l));
  const bad = links.map((l, i) => (!l || !Order.extractCode(l) ? i + 1 : 0)).filter(Boolean);
  if (bad.length) {
    return fail(`Link baris ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? ', …' : ''} tidak valid. Link harus memiliki code, contoh: https://lordsmobile.igg.com/event/crystal_rain_game/?code=19774_2347fi`);
  }

  const target = parseInt(req.body.target, 10) || Order.DEFAULT_TARGET;
  if (target < 1 || target > 1000) return fail('Target klik harus 1–1000.');
  const paid = req.body.paymentStatus === 'paid';
  const dispatch = req.body.dispatch === 'on' || req.body.dispatch === 'true';

  const orders = await Order.create(links.map((link) => ({
    user: user._id,
    link,
    target,
    ...(paid ? { paymentStatus: 'paid', paidAt: new Date(), paidAmount: priceOf(user).price, paidCurrency: priceOf(user).currency } : {}),
    // Kirim otomatis ke server API (src/dispatcher.js); tanpa ini order hanya bisa diproses manual / "Kirim ke server"
    ...(dispatch ? dispatcher.queueSet() : {}),
  })));
  orders.forEach((o) => publishOrder('created', o));
  if (dispatch) dispatcher.kick();

  const n = orders.length;
  reply(req, res, {
    message: `${n} order ditambahkan untuk ${user.name}${dispatch ? ' dan masuk antrean server' : ''}.`,
    redirect: back,
    data: { count: n },
  });
});

router.get('/api/orders', async (req, res) => {
  const p = dtParams(req.query, { createdAt: 'createdAt', link: 'link', status: 'status', clicks: 'clicks', paymentStatus: 'paymentStatus' }, { createdAt: -1 });
  const base = Order.STATUSES.includes(req.query.status) ? { status: req.query.status } : {};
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

// Dipanggil (fetch) saat admin menekan "Go to link"; link-nya dibuka langsung oleh browser
router.post('/orders/:id/click', async (req, res) => {
  const result = await Order.registerClick(req.params.id);
  if (!result) return res.status(404).json({ ok: false, error: 'Order tidak ditemukan.' });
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
    return reply(req, res, { ok: false, status: 409, message: 'Hanya order Menunggu/Diproses yang bisa dikirim ke server.', redirect: back });
  }
  const pinned = order.dispatch && (order.dispatch.assignedServer || order.dispatch.server);
  reply(req, res, {
    message: order.dispatch?.resend
      ? 'Job order ini masih berjalan di server. Job baru dikirim setelah job itu benar-benar selesai.'
      : pinned ? 'Order akan dikirim lagi ke server yang sama setelah server itu kosong.' : 'Order masuk antrean dan akan dikirim ke server yang kosong.',
    redirect: back,
  });
});

router.patch('/orders/:id/status', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  if (!Order.STATUSES.includes(req.body.status)) {
    return reply(req, res, { ok: false, status: 422, message: 'Status tidak valid.', redirect: back });
  }
  const order = await Order.findByIdAndUpdate(req.params.id, { status: req.body.status }, { returnDocument: 'after' });
  if (!order) throw notFound();
  publishOrder('updated', order);
  reply(req, res, { message: 'Status order diperbarui.', redirect: back, data: { order: orderPayload(order) } });
});

router.patch('/orders/:id/payment', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  const paymentStatus = req.body.paymentStatus;
  if (!Order.PAYMENT_STATUSES.includes(paymentStatus)) {
    return reply(req, res, { ok: false, status: 422, message: 'Status pembayaran tidak valid.', redirect: back });
  }
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound();
  const current = await Order.findById(req.params.id).select('user').populate('user', 'price currency');
  if (!current) throw notFound();
  const pricing = priceOf(current.user);
  const order = await Order.findByIdAndUpdate(
    req.params.id,
    paymentStatus === 'paid'
      ? { paymentStatus, paidAt: new Date(), paidAmount: pricing.price, paidCurrency: pricing.currency }
      : { paymentStatus, paidAt: null, paidAmount: null, paidCurrency: null, ...(paymentStatus === 'unpaid' ? { payment: null } : {}) },
    { returnDocument: 'after' }
  );
  if (!order) throw notFound();
  publishOrder('updated', order);
  const message = { paid: 'Order ditandai Lunas.', pending: 'Order ditandai Menunggu pembayaran.', unpaid: 'Order ditandai Belum bayar.' }[paymentStatus];
  reply(req, res, { message, redirect: back, data: { order: orderPayload(order) } });
});

router.delete('/orders/:id', async (req, res) => {
  const back = safeRedirect(req.body.redirect, '/admin/orders');
  const order = await Order.findByIdAndDelete(req.params.id);
  if (!order) throw notFound();
  publishOrder('deleted', order);
  reply(req, res, { message: 'Order berhasil dihapus.', redirect: back });
});

module.exports = router;
