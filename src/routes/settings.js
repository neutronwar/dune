// Menu Settings (khusus admin): satu server API untuk memproses order (nama, App ID, URL, API key), dan membaca datanya
// (/api/status, /api/remaining, /api/jobs, /api/jobs/:id) lewat proxy di bawah.
// Dipasang di dalam router admin, jadi requireAdmin sudah berlaku untuk semua route di sini.
const express = require('express');
const Server = require('../models/Server');
const WebhookEvent = require('../models/WebhookEvent');
const serverApi = require('../serverApi');
const dispatcher = require('../dispatcher');
const { notFound } = require('../utils/helpers');

const router = express.Router();

const row = (s) => ({
  id: String(s._id),
  name: s.name,
  apiUrl: s.apiUrl,
  keyHint: Server.keyHint(s.apiKey),
  appId: s.appId || '',
  autoDispatch: s.autoDispatch !== false,
  createdAt: s.createdAt,
});

async function currentServer({ withKey = false } = {}) {
  const server = await Server.current({ withKey });
  if (!server) throw notFound('Server is not set up yet.');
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
  if (data.name.length < 2) error = 'Server name must be at least 2 characters.';
  else if (!data.appId) error = 'App ID is required, e.g. dune-798e34 (same as the "appId" the server sends in the webhook).';
  else if (!Server.APP_ID_RE.test(data.appId)) error = 'App ID may only contain letters, numbers, dots, colons, underscores and dashes (2–100 characters), e.g. dune-798e34.';
  else if (!data.apiUrl) error = 'Invalid API URL. Example: http://1.2.3.4:8000';
  else if (isNew && !apiKey) error = 'API key is required.';
  else if (apiKey.length > 500) error = 'API key is too long.';
  if (apiKey) data.apiKey = apiKey;
  return { data, error };
}

// Cek cepat server untuk ringkasan: status + jumlah remaining (tanpa daftar)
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
    return { tested: true, message: `connected (${latencyMs} ms)` };
  } catch (err) {
    return { tested: false, message: `but could not connect yet: ${err.message}` };
  }
}

/* ------------------------------- Halaman ------------------------------- */

async function renderPage(req, res, { status = 200, form, error } = {}) {
  const server = await Server.current({ withKey: true });
  // Sisa data lama saat masih bisa banyak server: tidak dipakai lagi, hanya bisa dihapus
  const others = await Server.find(server ? { _id: { $ne: server._id } } : {}).sort({ createdAt: 1 }).select('name apiUrl appId');
  const current = server ? row(server) : null;
  res.status(status).render('admin/settings/index', {
    title: 'Settings',
    server: current,
    form: form || current || { autoDispatch: true },
    others: others.map((s) => ({ id: String(s._id), name: s.name, apiUrl: s.apiUrl, appId: s.appId || '' })),
    ...(error ? { error } : {}),
  });
}

router.get('/', (req, res) => renderPage(req, res));

// Ringkasan: koneksi, order yang sedang diproses, antrean, remaining
router.get('/api/overview', async (req, res) => {
  const server = await currentServer({ withKey: true });
  const id = String(server._id);
  const [checked, ov] = await Promise.all([check(server), dispatcher.overview()]);
  res.set('Cache-Control', 'no-store');
  res.json({
    autoDispatch: server.autoDispatch !== false,
    check: checked,
    order: ov.byServer[id] || null,
    cooldown: ov.cooldown[id] || null,
    queuedCount: ov.queuedCount,
    stalledCount: ov.stalledCount,
  });
});

// App ID harus unik antar server
async function appIdTaken(appId, exceptId = null) {
  const other = await Server.findOne({ appId, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select('name');
  return other ? `App ID "${appId}" is already used by server ${other.name}.` : null;
}

// Simpan server: dibuat jika belum ada, selain itu server yang sama diperbarui
router.put('/server', async (req, res) => {
  const current = await Server.current({ withKey: true });
  const { data, error } = parseForm(req.body, { isNew: !current });
  // API key yang baru diketik sengaja tidak dikirim balik ke halaman
  const fail = (message) => renderPage(req, res, {
    status: 422,
    error: message,
    form: { name: data.name, appId: data.appId, apiUrl: String(req.body.apiUrl || '').trim(), autoDispatch: data.autoDispatch },
  });
  if (error) return fail(error);
  const taken = await appIdTaken(data.appId, current?._id);
  if (taken) return fail(taken);

  const server = current || new Server({ createdBy: req.user._id });
  Object.assign(server, data);
  await server.save();
  const t = await testMessage(server);
  dispatcher.kick();
  req.flash(t.tested ? 'success' : 'error', `Settings saved, ${t.message}`);
  res.redirect('/admin/settings');
});

// Hapus server lama yang tidak dipakai lagi (server yang sedang dipakai tidak bisa dihapus)
router.delete('/server/:id', async (req, res) => {
  const [current, server] = await Promise.all([Server.current(), Server.findById(req.params.id)]);
  if (!server) throw notFound('Server not found.');
  if (server._id.equals(current._id)) {
    req.flash('error', 'The server in use cannot be deleted. Change its settings instead.');
    return res.redirect('/admin/settings');
  }
  await Promise.all([server.deleteOne(), WebhookEvent.deleteMany({ server: server._id })]);
  req.flash('success', `Server ${server.name} deleted.`);
  res.redirect('/admin/settings');
});

// Proxy baca-saja ke API server; error dari server API dibalas 502 dengan pesannya
const proxy = (fn) => async (req, res) => {
  const server = await currentServer({ withKey: true });
  res.set('Cache-Control', 'no-store');
  try {
    const { data, latencyMs } = await fn(server, req);
    res.json({ ok: true, latencyMs, data });
  } catch (err) {
    if (!(err instanceof serverApi.ServerApiError)) throw err;
    res.status(502).json({ ok: false, error: err.message });
  }
};

router.get('/api/status', proxy((s) => serverApi.status(s)));

router.get('/api/remaining', proxy((s, req) => serverApi.remaining(s, {
  list: req.query.list === '0' ? 0 : undefined,
  tag: String(req.query.tag || '').trim().slice(0, 100) || undefined,
})));

router.get('/api/jobs', proxy((s) => serverApi.jobs(s)));

router.get('/api/jobs/:jobId', proxy((s, req) => serverApi.job(s, String(req.params.jobId).slice(0, 200))));

module.exports = router;
