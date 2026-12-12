// Menu History Webhook (khusus admin): semua event yang masuk lewat link webhook server.
// Dipasang di dalam router admin, jadi requireAdmin sudah berlaku untuk semua route di sini.
const express = require('express');
const mongoose = require('mongoose');
const Server = require('../models/Server');
const WebhookEvent = require('../models/WebhookEvent');
const { escapeRegex, notFound, codeFromSearch } = require('../utils/helpers');

const router = express.Router();

const SORTABLE = { createdAt: 'createdAt', iggId: 'iggId', urlCode: 'urlCode', gems: 'gems', marks: 'marks', playsLeft: 'playsLeft', result: 'result' };

// Filter dari query: ?server=<id>&result=<hasil>
function baseFilter(query) {
  const f = {};
  if (mongoose.isValidObjectId(query.server)) f.server = new mongoose.Types.ObjectId(String(query.server));
  if (WebhookEvent.RESULTS.includes(query.result)) f.result = query.result;
  return f;
}

const row = (e) => ({
  id: String(e._id),
  at: e.createdAt,
  eventTime: e.eventTime,
  server: e.server && e.server.name ? { id: String(e.server._id), name: e.server.name } : null,
  event: e.event,
  iggId: e.iggId,
  urlCode: e.urlCode,
  resultCode: e.resultCode,
  message: e.message,
  text: e.text,
  gems: e.gems,
  totalGems: e.totalGems,
  marks: e.marks,
  allMarks: e.allMarks,
  playsLeft: e.playsLeft,
  host: e.host,
  appVersion: e.appVersion,
  result: e.result,
  progress: e.progress,
  source: e.source || null,
});

router.get('/', async (req, res) => {
  const servers = await Server.find().sort({ name: 1 }).select('name');
  res.render('admin/webhooks/index', {
    title: 'History Webhook',
    servers: servers.map((s) => ({ id: String(s._id), name: s.name })),
    results: WebhookEvent.RESULT_LABEL,
    server: mongoose.isValidObjectId(req.query.server) ? String(req.query.server) : '',
    result: WebhookEvent.RESULTS.includes(req.query.result) ? req.query.result : '',
    keepDays: WebhookEvent.KEEP_DAYS,
  });
});

// Data tabel (DataTables server-side, parameter datar dari public/js/tables.js)
router.get('/api', async (req, res) => {
  const start = Math.max(0, parseInt(req.query.start, 10) || 0);
  const length = Math.min(100, Math.max(1, parseInt(req.query.length, 10) || 25));
  const field = SORTABLE[req.query.col];
  const sort = { ...(field ? { [field]: req.query.dir === 'asc' ? 1 : -1 } : { createdAt: -1 }), _id: -1 };

  const base = baseFilter(req.query);
  const filter = { ...base };
  const q = String(req.query.q || '').trim().slice(0, 100);
  const code = codeFromSearch(q);
  if (code) {
    filter.urlCode = code;
  } else if (q) {
    const re = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ urlCode: re }, { iggId: re }, { 'source.ip': re }, { host: re }, { text: re }, { event: re }, { message: re }];
  }

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [recordsTotal, recordsFiltered, events, last24h] = await Promise.all([
    WebhookEvent.countDocuments(base),
    WebhookEvent.countDocuments(filter),
    WebhookEvent.find(filter).sort(sort).skip(start).limit(length).select('-payload -dedupeKey').populate('server', 'name'),
    WebhookEvent.aggregate([{ $match: { ...base, createdAt: { $gte: since } } }, { $group: { _id: '$result', count: { $sum: 1 } } }]),
  ]);
  res.set('Cache-Control', 'no-store');
  res.json({
    draw: parseInt(req.query.draw, 10) || 0,
    recordsTotal,
    recordsFiltered,
    last24h: Object.fromEntries(last24h.map((r) => [r._id, r.count])),
    data: events.map(row),
  });
});

// Detail satu event: payload mentah + asal request
router.get('/api/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Event tidak ditemukan.');
  const e = await WebhookEvent.findById(req.params.id).populate('server', 'name').populate('order', 'code link status clicks target');
  if (!e) throw notFound('Event tidak ditemukan.');
  let payload = e.payload;
  try { payload = JSON.parse(e.payload); } catch { /* simpan apa adanya */ }
  res.json({
    ...row(e),
    payload,
    order: e.order ? { id: String(e.order._id), code: e.order.code, link: e.order.link, status: e.order.status, clicks: e.order.clicks, target: e.order.target } : null,
  });
});

module.exports = router;
