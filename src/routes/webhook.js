// Webhook hasil game (menu Settings): POST /webhook
// Server mengirim hasil game, mis.
//   { "event": "game_result", "appId": "dune-3fa9c1", "host": "NAMA-PC", "appVersion": "2.2.1", "text": "🎮 Game finished — ...",
//     "time": "2026-12-12T05:05:30.000Z", "iggId": 2185846002, "urlCode": "ABC123", "code": 0,
//     "gems": 120, "marks": 3, "totalGems": 1450, "allMarks": 15, "playsLeft": 2 }
// Versi lama juga mengirim "message"; semua field selain appId, event dan urlCode boleh tidak ada.
// Server pengirim ditentukan dari "appId" (diisi di menu Settings). Asal request (IP) tidak diverifikasi, hanya dicatat.
// Link lama POST /webhook/<token> tetap diterima; jika body berisi appId, appId yang dipakai.
// Event game_result yang berhasil (code 0) menambah progres +1 pada order yang code-nya sama dengan urlCode
// (logika sama dengan klik "Go to link": order jadi Diproses, lalu Selesai saat mencapai target).
// Event candy_sent / candy_send_finished (pengiriman candy, menu Popularity) memperbarui progres pengiriman yang sedang
// berjalan, lihat candy.noteProgress. Event candy_send_failed (pengiriman gagal, mis. guild penerima tertutup) menyimpan
// alasannya ("error") di pengiriman yang cocok, lihat candy.noteFailure.
// Event yang dikirim ulang (server, event, iggId, urlCode, time sama) hanya dihitung sekali.
// Tanpa session/login. Balasan selalu JSON.
const crypto = require('crypto');
const net = require('net');
const express = require('express');
const Server = require('../models/Server');
const Order = require('../models/Order');
const WebhookEvent = require('../models/WebhookEvent');
const candy = require('../candy');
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

// Asal request, hanya untuk info di History Webhook (tidak diverifikasi)
function sourceOf(req) {
  return {
    ip: clientIp(req),
    remoteAddress: cleanIp(req.socket.remoteAddress),
    forwardedFor: header(req, 'x-forwarded-for'),
    cfIp: cleanIp(req.get('cf-connecting-ip')),
    country: header(req, 'cf-ipcountry', 10),
    userAgent: header(req, 'user-agent'),
  };
}

// Server pengirim: dari "appId" di body (atau ?appId= di URL), jika tidak ada dari token link lama
async function findServer(req, res) {
  const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  const appId = str((b && b.appId) ?? req.query.appId, 100);
  const token = String(req.params.token || '');
  let server = null;
  if (appId) server = await Server.findOne({ appId });
  else if (TOKEN_RE.test(token)) server = await Server.findOne({ webhookToken: token });
  if (!server) {
    const who = appId ? `unknown appId "${appId}"` : token ? `unknown token …${token.slice(-6)}` : 'no appId';
    const what = b ? ` ${str(b.event, 100) || '-'} ${str(b.urlCode, 200)}`.trimEnd() : '';
    const lost = b && str(b.event, 100) === 'game_result' && str(b.urlCode, 200) ? ' (this game result was NOT counted)' : '';
    log(`rejected 404 (${who}) ${req.method}${what} from ${clientIp(req)}${lost}`);
    res.status(404).json({
      ok: false,
      error: appId ? `appId "${appId}" is not registered. Match it with the App ID in the Settings menu.` : 'appId is required, e.g. {"appId": "dune-798e34", ...}.',
    });
  }
  return server;
}

// Tambah progres +1 pada order aktif tertua dengan code ini
async function countOrder(code) {
  const candidates = await Order.find({ code, ...Order.LINK, status: { $in: ['pending', 'processing'] } }).sort({ createdAt: 1 }).select('_id');
  for (const c of candidates) {
    const r = await Order.registerClick(c._id);
    if (r && r.counted) return { result: 'counted', order: r.order };
  }
  const latest = await Order.findOne({ code, ...Order.LINK }).sort({ createdAt: -1 });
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
      log(`rejected 400 (unreadable body: ${err.message}) from ${clientIp(req)}`);
      return res.status(400).json({ ok: false, error: 'Body could not be read.' });
    }
    const body = parseBody(req.body);
    if (body === null) {
      log(`rejected 400 (body is not JSON/form, Content-Type: ${req.get('content-type') || '-'}) from ${clientIp(req)}`);
      return res.status(400).json({ ok: false, error: 'Body must be valid JSON.' });
    }
    req.body = body;
    next();
  });

// Cek dari browser / server: GET /webhook?appId=dune-798e34 (atau link lama GET /webhook/<token>)
async function check(req, res) {
  const server = await findServer(req, res);
  if (server) res.json({ ok: true, server: server.name, message: 'Webhook active. Send game results as POST JSON to /webhook containing this server\'s appId.' });
}
router.get('/', check);
router.get('/:token', check);

async function receive(req, res) {
  const server = await findServer(req, res);
  if (!server) return;
  const b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    log(`rejected 400 (body is not a JSON object) for ${server.name} from ${clientIp(req)}`);
    return res.status(400).json({ ok: false, error: 'Body must be a JSON object.' });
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
      message: str(b.message ?? (event === 'candy_send_failed' ? b.error : ''), 300),
      text: str(b.text, 1000),
      gems: numOrNull(b.gems),
      totalGems: numOrNull(b.totalGems),
      marks: numOrNull(b.marks),
      allMarks: numOrNull(b.allMarks),
      playsLeft: numOrNull(b.playsLeft),
      host: str(b.host, 100),
      appVersion: str(b.appVersion, 50),
      eventTime: dateOrNull(b.time),
      payload: JSON.stringify(b).slice(0, 20000),
      dedupeKey,
      source: sourceOf(req),
    });
  } catch (err) {
    if (err.code === 11000) {
      log(`${server.name}: duplicate ${event || '-'} ${urlCode || ''} from ${clientIp(req)}`);
      return res.json({ ok: true, result: 'duplicate', message: 'This event was already received.' });
    }
    throw err;
  }

  let outcome = { result: 'ignored', order: null };
  let candyProgress = '';
  if (event === 'game_result' && urlCode) {
    outcome = resultCode !== null && resultCode !== 0 ? { result: 'failed', order: null } : await countOrder(urlCode);
  } else if (event === 'candy_sent' || event === 'candy_send_finished') {
    const sent = numOrNull(b.sent);
    const requested = numOrNull(b.requested);
    const send = await candy.noteProgress({ recipient: str(b.recipient, 50), itemId: numOrNull(b.itemId), requested, sent });
    if (send) {
      outcome = { result: 'candy', order: null };
      candyProgress = `${send.progress}/${send.amount}`;
    }
  } else if (event === 'candy_send_failed') {
    // Selalu dicatat sebagai Candy failed (juga tanpa pengiriman yang cocok) supaya kegagalannya terlihat
    const sent = numOrNull(b.sent);
    const requested = numOrNull(b.requested);
    const send = await candy.noteFailure({ recipient: str(b.recipient, 50), itemId: numOrNull(b.itemId), requested, sent, reason: str(b.error, 500) });
    outcome = { result: 'candy_failed', order: null };
    candyProgress = send ? `${send.status === 'sending' ? send.progress ?? sent : send.sent ?? sent}/${send.amount}` : sent !== null && requested !== null ? `${sent}/${requested}` : '';
  }
  const { result, order } = outcome;
  const progress = order ? `${order.clicks ?? 0}/${order.target ?? Order.DEFAULT_TARGET}` : candyProgress;
  await WebhookEvent.updateOne({ _id: doc._id }, { $set: { result, order: order ? order._id : null, progress } });
  if (result === 'counted') publishOrder('updated', order);
  log(`${server.name}: ${event || '-'} ${urlCode || ''} -> ${result}${progress ? ` (${progress})` : ''} from ${clientIp(req)}`);
  publish('webhook', { type: 'created', id: String(doc._id), server: String(server._id), result }); // menu History Webhook

  res.json({
    ok: true,
    result,
    order: order ? { id: String(order._id), code: order.code, clicks: order.clicks, target: order.target, status: order.status } : null,
  });
}
router.post('/', jsonBody, receive);
router.post('/:token', jsonBody, receive);

module.exports = router;
