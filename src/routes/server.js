// Menu Server (khusus admin): daftar server API eksternal + tombol tambah, dan membaca datanya
// (/api/status, /api/remaining, /api/jobs, /api/jobs/:id) lewat proxy di bawah.
// Dipasang di dalam router admin, jadi requireAdmin sudah berlaku untuk semua route di sini.
const express = require('express');
const mongoose = require('mongoose');
const Server = require('../models/Server');
const WebhookEvent = require('../models/WebhookEvent');
const serverApi = require('../serverApi');
const dispatcher = require('../dispatcher');
const { notFound } = require('../utils/helpers');

const router = express.Router();

// Alamat publik aplikasi untuk link webhook: APP_URL, atau alamat yang sedang dibuka admin
const publicBase = (req) => (process.env.APP_URL || '').trim().replace(/\/+$/, '') || `${req.protocol}://${req.get('host')}`;

// Link yang tidak bisa dijangkau server lain (localhost / IP jaringan lokal)
const isLocalUrl = (url) => {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return /^(localhost|127\.|0\.0\.0\.0$|::1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host) || host.endsWith('.local');
  } catch {
    return false;
  }
};

const row = (s, req) => ({
  id: String(s._id),
  name: s.name,
  apiUrl: s.apiUrl,
  keyHint: Server.keyHint(s.apiKey),
  appId: s.appId || '',
  // Satu URL untuk semua server; server ditentukan dari "appId" di body
  webhookUrl: `${publicBase(req)}/webhook`,
  autoDispatch: s.autoDispatch !== false,
  webhookLocal: isLocalUrl(publicBase(req)),
  createdAt: s.createdAt,
});

async function findServer(id, { withKey = false } = {}) {
  if (!mongoose.isValidObjectId(id)) throw notFound('Server tidak ditemukan.');
  const q = Server.findById(id);
  const server = await (withKey ? q.select('+apiKey') : q);
  if (!server) throw notFound('Server tidak ditemukan.');
  return server;
}

function parseForm(body, { isNew }) {
  const data = {
    name: String(body.name || '').trim().slice(0, 100),
    appId: String(body.appId || '').trim(),
    apiUrl: Server.normalizeUrl(body.apiUrl),
    autoDispatch: body.autoDispatch === 'on' || body.autoDispatch === 'true',
  };
  const apiKey = String(body.apiKey || '').trim();
  let error = null;
  if (data.name.length < 2) error = 'Nama server minimal 2 karakter.';
  else if (!data.appId) error = 'App ID wajib diisi, mis. dune-798e34 (sama dengan "appId" yang dikirim server di webhook).';
  else if (!Server.APP_ID_RE.test(data.appId)) error = 'App ID hanya boleh huruf, angka, titik, titik dua, garis bawah, dan strip (2–100 karakter), mis. dune-798e34.';
  else if (!data.apiUrl) error = 'URL API tidak valid. Contoh: http://1.2.3.4:8000';
  else if (isNew && !apiKey) error = 'API key wajib diisi.';
  else if (apiKey.length > 500) error = 'API key terlalu panjang.';
  if (apiKey) data.apiKey = apiKey;
  return { data, error };
}

// Cek cepat satu server untuk daftar: status + jumlah remaining (tanpa daftar)
async function check(server) {
  const [status, remaining] = await Promise.allSettled([serverApi.status(server), serverApi.remaining(server, { list: 0 })]);
  const ok = status.status === 'fulfilled';
  return {
    ok,
    latencyMs: ok ? status.value.latencyMs : null,
    error: ok ? null : status.reason.message,
    status: ok ? status.value.data : null,
    remaining: remaining.status === 'fulfilled' ? remaining.value.data : null,
    remainingCount: remaining.status === 'fulfilled' ? serverApi.remainingCount(remaining.value.data) : null,
    remainingError: remaining.status === 'rejected' ? remaining.reason.message : null,
  };
}

// Hasil uji koneksi untuk pesan setelah simpan
async function testMessage(server) {
  try {
    const { latencyMs } = await serverApi.status(server);
    return { tested: true, message: `terhubung (${latencyMs} ms)` };
  } catch (err) {
    return { tested: false, message: `tapi belum bisa terhubung: ${err.message}` };
  }
}

/* -------------------------------- Daftar -------------------------------- */

router.get('/', async (req, res) => {
  const servers = await Server.find().sort({ createdAt: 1 }).select('+apiKey');
  res.render('admin/server/index', { title: 'Server', servers: servers.map((s) => row(s, req)) });
});

router.get('/api/list', async (req, res) => {
  const servers = await Server.find().sort({ createdAt: 1 }).select('+apiKey');
  const [checks, ov] = await Promise.all([Promise.all(servers.map(check)), dispatcher.overview()]);
  res.set('Cache-Control', 'no-store');
  res.json({
    queuedCount: ov.queuedCount,
    stalledCount: ov.stalledCount,
    data: servers.map((s, i) => {
      const id = String(s._id);
      return { ...row(s, req), check: checks[i], order: ov.byServer[id] || null, cooldown: ov.cooldown[id] || null };
    }),
  });
});

// App ID harus unik antar server
async function appIdTaken(appId, exceptId = null) {
  const other = await Server.findOne({ appId, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select('name');
  return other ? `App ID "${appId}" sudah dipakai server ${other.name}.` : null;
}

router.post('/', async (req, res) => {
  const { data, error } = parseForm(req.body, { isNew: true });
  if (error) return res.status(422).json({ ok: false, error });
  const taken = await appIdTaken(data.appId);
  if (taken) return res.status(422).json({ ok: false, error: taken });
  const server = await Server.create({ ...data, createdBy: req.user._id });
  const t = await testMessage(server);
  dispatcher.kick();
  res.json({ ok: true, tested: t.tested, message: `Server ${server.name} ditambahkan, ${t.message}`, server: row(server, req) });
});

router.put('/:id', async (req, res) => {
  const server = await findServer(req.params.id, { withKey: true });
  const { data, error } = parseForm(req.body, { isNew: false });
  if (error) return res.status(422).json({ ok: false, error });
  const taken = await appIdTaken(data.appId, server._id);
  if (taken) return res.status(422).json({ ok: false, error: taken });
  Object.assign(server, data);
  await server.save();
  const t = await testMessage(server);
  dispatcher.kick();
  res.json({ ok: true, tested: t.tested, message: `Server ${server.name} diperbarui, ${t.message}`, server: row(server, req) });
});

router.delete('/:id', async (req, res) => {
  const server = await findServer(req.params.id);
  await Promise.all([server.deleteOne(), WebhookEvent.deleteMany({ server: server._id })]);
  res.json({ ok: true, message: `Server ${server.name} dihapus.` });
});

/* -------------------------------- Detail -------------------------------- */

router.get('/:id', async (req, res) => {
  const server = await findServer(req.params.id, { withKey: true });
  res.render('admin/server/show', { title: `Server ${server.name}`, server: row(server, req), keepDays: WebhookEvent.KEEP_DAYS });
});

/* ------------------------------- Webhook ------------------------------- */

// Event webhook terbaru + ringkasan 24 jam terakhir
router.get('/:id/api/webhook-events', async (req, res) => {
  const server = await findServer(req.params.id);
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [events, byResult, last, sources] = await Promise.all([
    WebhookEvent.find({ server: server._id }).sort({ createdAt: -1 }).limit(100).select('-payload -dedupeKey'),
    WebhookEvent.aggregate([{ $match: { server: server._id, createdAt: { $gte: since } } }, { $group: { _id: '$result', count: { $sum: 1 } } }]),
    WebhookEvent.findOne({ server: server._id }).sort({ createdAt: -1 }).select('createdAt'),
    // Asal request 24 jam terakhir, per IP
    WebhookEvent.aggregate([
      { $match: { server: server._id, createdAt: { $gte: since } } },
      {
        $group: {
          _id: { $ifNull: ['$source.ip', ''] },
          count: { $sum: 1 },
          lastAt: { $max: '$createdAt' },
          country: { $last: '$source.country' },
          userAgent: { $last: '$source.userAgent' },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]),
  ]);
  res.set('Cache-Control', 'no-store');
  res.json({
    last24h: Object.fromEntries(byResult.map((r) => [r._id, r.count])),
    lastAt: last ? last.createdAt : null,
    sources: sources.map((s) => ({ ip: s._id, count: s.count, lastAt: s.lastAt, country: s.country || '', userAgent: s.userAgent || '' })),
    data: events.map((e) => ({
      id: String(e._id),
      at: e.createdAt,
      eventTime: e.eventTime,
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
    })),
  });
});

// Proxy baca-saja ke API server; error dari server API dibalas 502 dengan pesannya
const proxy = (fn) => async (req, res) => {
  const server = await findServer(req.params.id, { withKey: true });
  res.set('Cache-Control', 'no-store');
  try {
    const { data, latencyMs } = await fn(server, req);
    res.json({ ok: true, latencyMs, data });
  } catch (err) {
    if (!(err instanceof serverApi.ServerApiError)) throw err;
    res.status(502).json({ ok: false, error: err.message });
  }
};

router.get('/:id/api/status', proxy((s) => serverApi.status(s)));

router.get('/:id/api/remaining', proxy((s, req) => serverApi.remaining(s, {
  list: req.query.list === '0' ? 0 : undefined,
  tag: String(req.query.tag || '').trim().slice(0, 100) || undefined,
})));

router.get('/:id/api/jobs', proxy((s) => serverApi.jobs(s)));

router.get('/:id/api/jobs/:jobId', proxy((s, req) => serverApi.job(s, String(req.params.jobId).slice(0, 200))));

module.exports = router;
