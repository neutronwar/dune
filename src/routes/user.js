const express = require('express');
const Order = require('../models/Order');
const { requireAuth } = require('../middleware/auth');
const { publishOrder, orderPayload } = require('../realtime');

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

const renderPage = (req, res, { status = 200, error = null, link = '' } = {}) =>
  res.status(status).render('user/dashboard', { title: 'Order', orderError: error, link });

router.get('/dashboard', requireAuth, (req, res) => renderPage(req, res));

// Data tabel riwayat order (DataTables, diproses di browser)
router.get('/api/orders', requireAuth, async (req, res) => {
  const orders = await Order.find({ user: req.user._id }).select('-link').sort({ createdAt: -1 }).limit(1000);
  // Link sengaja tidak dikirim ke member; hanya code
  res.json({ data: orders.map((o) => ({ ...orderPayload(o), code: o.code, createdAt: o.createdAt })) });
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
  const order = await Order.create({ user: req.user._id, link });
  publishOrder('created', order);
  req.flash('success', 'Order berhasil dikirim. Kami akan segera memprosesnya.');
  res.redirect('/dashboard');
});

module.exports = router;
