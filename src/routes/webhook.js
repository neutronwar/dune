// Link webhook per server (menu Server): POST /webhook/<token>
// Server mengirim hasil game, mis.
//   { "event": "game_result", "urlCode": "42310_46jsxy", "iggId": 2185774002, "code": 0, "message": "OK", "gems": 1010, "time": "..." }
// Event game_result yang berhasil (code 0) menambah progres +1 pada order yang code-nya sama dengan urlCode
// (logika sama dengan klik "Go to link": order jadi Diproses, lalu Selesai saat mencapai target).
// Event yang dikirim ulang (server, event, iggId, urlCode, time sama) hanya dihitung sekali.
// Tanpa session/login: keamanan dari token rahasia di link. Balasan selalu JSON.
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const express = require('express');
const Server = require('../models/Server');
const Order = require('../models/Order');
const WebhookEvent = require('../models/WebhookEvent');
const { publish, publishOrder } = require('../realtime');

const router = express.Router();
const TOKEN_RE = /^[a-f0-9]{48}$/;

// Setiap request webhook dicatat di log konsol (termasuk yang ditolak) untuk diagnosis
const log = (...a) => console.log('[webhook]', ...a);

const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const numOrNull = (v) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
const dateOrNull = (v) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);

/* ---------------------------- Asal request ---------------------------- */

const cleanIp = (ip) => String(ip || '').trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '').slice(0, 64);
const header = (req, name, max = 300) => str(req.get(name), max);

// IP pengirim. Di belakang proxy tepercaya (trust proxy aktif, yaitu NODE_ENV=production), req.ip sudah diambil
// dari X-Forwarded-For; jika lewat Cloudflare, IP pengirim asli ada di CF-Connecting-IP.
function clientIp(req) {
  const behindProxy = Boolean(req.app.get('trust proxy'));
  const cf = cleanIp(req.get('cf-connecting-ip'));
  if (behindProxy && cf && net.isIP(cf)) return cf;
  return cleanIp(req.ip || req.socket.remoteAddress);
}

// Alamat IP host di URL API server (cache 5 menit) untuk dicocokkan dengan IP pengirim
const hostCache = new Map();
async function serverAddresses(apiUrl) {
  let host;
  try { host = new URL(apiUrl).hostname.replace(/^\[|\]$/g, ''); } catch { return null; }
  if (net.isIP(host)) return [cleanIp(host)];
  const hit = hostCache.get(host);
  if (hit && hit.until > Date.now()) return hit.addrs;
  const addrs = await dns.lookup(host, { all: true }).then((r) => r.map((a) => cleanIp(a.address))).catch(() => null);
  hostCache.set(host, { addrs, until: Date.now() + 5 * 60 * 1000 });
  return addrs;
}

const LOOPBACK = new Set(['127.0.0.1', '::1']);
async function sourceOf(req, server) {
  const ip = clientIp(req);
  const addrs = await serverAddresses(server.apiUrl);
  let matchesServer = null;
  if (addrs && addrs.length && ip) {
    matchesServer = addrs.includes(ip) || (LOOPBACK.has(ip) && addrs.some((a) => LOOPBACK.has(a)));
  }
  return {
    ip,
    remoteAddress: cleanIp(req.socket.remoteAddress),
    forwardedFor: header(req, 'x-forwarded-for'),
    cfIp: cleanIp(req.get('cf-connecting-ip')),
    country: header(req, 'cf-ipcountry', 10),
    userAgent: header(req, 'user-agent'),
    matchesServer,
  };
}

async function findServer(req, res) {
  const token = String(req.params.token || '');
  const server = TOKEN_RE.test(token) ? await Server.findOne({ webhookToken: token }) : null;
  if (!server) {
    // Token lama (server dihapus / link diganti): tampilkan ujung token dan isi event agar ketahuan link mana
    // yang basi dan hasil game apa yang tidak terhitung
    const hint = token ? `…${token.slice(-6)}` : '-';
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    const what = b ? ` ${str(b.event, 100) || '-'} ${str(b.urlCode, 200)}`.trimEnd() : '';
    const lost = b && str(b.event, 100) === 'game_result' && str(b.urlCode, 200) ? ' (hasil game ini TIDAK dihitung)' : '';
    log(`ditolak 404 (token tidak dikenal ${hint}) ${req.method}${what} dari ${clientIp(req)}${lost}`);
    res.status(404).json({ ok: false, error: 'Link webhook tidak valid.' });
  }
  return server;
}

// Tambah progres +1 pada order aktif tertua dengan code ini
async function countOrder(code) {
  const candidates = await Order.find({ code, status: { $in: ['pending', 'processing'] } }).sort({ createdAt: 1 }).select('_id');
  for (const c of candidates) {
    const r = await Order.registerClick(c._id);
    if (r && r.counted) return { result: 'counted', order: r.order };
  }
  const latest = await Order.findOne({ code }).sort({ createdAt: -1 });
  return { result: latest ? 'order_done' : 'no_order', order: latest };
}

// Body JSON (apa pun Content-Type-nya); JSON rusak dibalas 400, bukan halaman error
// Body dibaca mentah lalu diurai sendiri: JSON (Content-Type apa pun), atau field form (a=1&b=2) jika bukan JSON.
// Router ini dipasang sebelum parser global di app.js, jadi body tidak keburu diurai sebagai form.
function parseBody(text) {
  const s = String(text || '').trim();
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    /* bukan JSON */
  }
  if (/^[^=&\s]+=/.test(s)) {
    const params = new URLSearchParams(s);
    // Form berisi satu field JSON, mis. payload={"event":...}
    for (const k of ['payload', 'data', 'json']) {
      const v = params.get(k);
      if (v) try { return JSON.parse(v); } catch { /* lanjut */ }
    }
    return Object.fromEntries(params);
  }
  return null;
}

const jsonBody = (req, res, next) =>
  express.text({ limit: '100kb', type: () => true })(req, res, (err) => {
    if (err) {
      log(`ditolak 400 (body tidak terbaca: ${err.message}) dari ${clientIp(req)}`);
      return res.status(400).json({ ok: false, error: 'Body tidak bisa dibaca.' });
    }
    const body = parseBody(req.body);
    if (body === null) {
      log(`ditolak 400 (body bukan JSON/form, Content-Type: ${req.get('content-type') || '-'}) dari ${clientIp(req)}`);
      return res.status(400).json({ ok: false, error: 'Body harus JSON yang valid.' });
    }
    req.body = body;
    next();
  });

// Cek link dari browser / server: GET /webhook/<token>
router.get('/:token', async (req, res) => {
  const server = await findServer(req, res);
  if (server) res.json({ ok: true, server: server.name, message: 'Link webhook aktif. Kirim hasil game dengan POST JSON ke link ini.' });
});

router.post('/:token', jsonBody, async (req, res) => {
  const server = await findServer(req, res);
  if (!server) return;
  const b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    log(`ditolak 400 (body bukan objek JSON) untuk ${server.name} dari ${clientIp(req)}`);
    return res.status(400).json({ ok: false, error: 'Body harus objek JSON.' });
  }

  const event = str(b.event, 100);
  const urlCode = str(b.urlCode, 200);
  const iggId = str(b.iggId, 50);
  const resultCode = numOrNull(b.code);
  const dedupeKey = crypto
    .createHash('sha256')
    .update([server._id, event, iggId, urlCode, str(b.time, 100) || JSON.stringify(b)].join('|'))
    .digest('hex');

  let doc;
  try {
    doc = await WebhookEvent.create({
      server: server._id,
      event,
      iggId,
      urlCode,
      resultCode,
      message: str(b.message, 300),
      text: str(b.text, 1000),
      gems: numOrNull(b.gems),
      eventTime: dateOrNull(b.time),
      payload: JSON.stringify(b).slice(0, 20000),
      dedupeKey,
      source: await sourceOf(req, server),
    });
  } catch (err) {
    if (err.code === 11000) {
      log(`${server.name}: duplikat ${event || '-'} ${urlCode || ''} dari ${clientIp(req)}`);
      return res.json({ ok: true, result: 'duplicate', message: 'Event ini sudah diterima sebelumnya.' });
    }
    throw err;
  }

  let outcome = { result: 'ignored', order: null };
  if (event === 'game_result' && urlCode) {
    outcome = resultCode !== null && resultCode !== 0 ? { result: 'failed', order: null } : await countOrder(urlCode);
  }
  const { result, order } = outcome;
  const progress = order ? `${order.clicks ?? 0}/${order.target ?? Order.DEFAULT_TARGET}` : '';
  await WebhookEvent.updateOne({ _id: doc._id }, { $set: { result, order: order ? order._id : null, progress } });
  if (result === 'counted') publishOrder('updated', order);
  log(`${server.name}: ${event || '-'} ${urlCode || ''} -> ${result}${progress ? ` (${progress})` : ''} dari ${clientIp(req)}`);
  publish('webhook', { type: 'created', id: String(doc._id), server: String(server._id), result }); // menu History Webhook

  res.json({
    ok: true,
    result,
    order: order ? { id: String(order._id), code: order.code, clicks: order.clicks, target: order.target, status: order.status } : null,
  });
});

module.exports = router;
