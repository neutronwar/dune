// Bot Telegram untuk notifikasi pembayaran.
// - Perintah di chat/grup:  /set   -> chat ini menerima notifikasi bukti bayar baru
//                          /unset -> berhenti menerima notifikasi
//                          /status, /start -> info
// - Memakai long polling (getUpdates), jadi tidak butuh webhook/domain publik.
// - Token dibaca dari TELEGRAM_BOT_TOKEN (.env). Jika kosong, bot nonaktif dan aplikasi tetap jalan.
// - Opsional TELEGRAM_SET_SECRET: jika diisi, /set wajib disertai kode, mis. "/set kodeRahasia".
const fs = require('fs');
const TelegramChat = require('./models/TelegramChat');
const { formatRupiah } = require('./utils/helpers');

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const SECRET = (process.env.TELEGRAM_SET_SECRET || '').trim();
const API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const APP_URL = (process.env.APP_URL || '').replace(/\/+$/, '');

let running = false;
let botName = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escHtml = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const log = (...a) => console.log('[telegram]', ...a);

// Panggil Bot API. Error tidak pernah memuat URL (yang berisi token).
async function call(method, payload, { timeoutMs = 15000 } = {}) {
  const isForm = typeof FormData !== 'undefined' && payload instanceof FormData;
  let res;
  try {
    res = await fetch(`${API_BASE}/bot${TOKEN}/${method}`, {
      method: 'POST',
      headers: isForm ? undefined : { 'Content-Type': 'application/json' },
      body: isForm ? payload : JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw Object.assign(new Error(`koneksi gagal (${e.name === 'TimeoutError' ? 'timeout' : e.cause?.code || e.name})`), { code: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw Object.assign(new Error(data.description || `HTTP ${res.status}`), { code: data.error_code || res.status });
  return data.result;
}

const reply = (chatId, text) => call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' }).catch((e) => log('gagal membalas:', e.message));

function chatTitle(chat, from) {
  if (chat.title) return chat.title;
  const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ');
  return name || (chat.username ? `@${chat.username}` : from?.username ? `@${from.username}` : '');
}

async function handleMessage(msg) {
  const text = String(msg.text || '').trim();
  const m = /^\/(\w+)(?:@(\w+))?(?:\s+(.*))?$/s.exec(text);
  if (!m) return;
  const [, cmdRaw, target, arg = ''] = m;
  // Di grup, abaikan perintah yang ditujukan ke bot lain (/set@BotLain)
  if (target && botName && target.toLowerCase() !== botName.toLowerCase()) return;
  const cmd = cmdRaw.toLowerCase();
  const chatId = String(msg.chat.id);
  const current = await TelegramChat.findOne({ chatId });

  if (cmd === 'set') {
    if (SECRET && arg.trim() !== SECRET) {
      return reply(chatId, '⛔ Kode salah. Gunakan: <code>/set KODE</code>');
    }
    await TelegramChat.findOneAndUpdate(
      { chatId },
      { $set: { active: true, type: msg.chat.type, title: chatTitle(msg.chat, msg.from), setBy: msg.from?.username || '' } },
      { upsert: true }
    );
    log(`notifikasi aktif untuk chat ${chatId}`);
    return reply(chatId, `✅ <b>Notifikasi pembayaran aktif</b> untuk chat ini.\nSetiap ada bukti bayar baru akan dikirim ke sini.\n\nKetik /unset untuk berhenti.`);
  }

  if (cmd === 'unset') {
    if (!current?.active) return reply(chatId, 'ℹ️ Notifikasi pembayaran memang belum aktif di chat ini.');
    await TelegramChat.updateOne({ chatId }, { $set: { active: false } });
    log(`notifikasi dimatikan untuk chat ${chatId}`);
    return reply(chatId, '🔕 <b>Notifikasi pembayaran dimatikan</b> untuk chat ini.\n\nKetik /set untuk mengaktifkan lagi.');
  }

  if (cmd === 'status' || cmd === 'start' || cmd === 'help') {
    const state = current?.active ? '✅ aktif' : '🔕 tidak aktif';
    return reply(
      chatId,
      `🤖 <b>Bot notifikasi pembayaran DuneEvent</b>\n\nStatus chat ini: <b>${state}</b>\n\n` +
        `/set${SECRET ? ' KODE' : ''} — kirim notifikasi pembayaran ke chat ini\n/unset — berhenti mengirim notifikasi\n/status — lihat status`
    );
  }
}

async function pollLoop() {
  let offset = 0;
  let conflictLogged = false;
  while (running) {
    try {
      const updates = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] }, { timeoutMs: 65000 });
      conflictLogged = false;
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.message) await handleMessage(u.message).catch((e) => log('gagal memproses pesan:', e.message));
      }
    } catch (e) {
      if (!running) break;
      if (e.code === 409) {
        // Bot yang sama sedang di-poll di tempat lain (mis. server lain) atau masih memakai webhook
        if (!conflictLogged) log('konflik: bot ini sedang dipakai instance lain atau webhook aktif. Perintah /set /unset hanya diterima satu instance. Mencoba lagi nanti…');
        conflictLogged = true;
        await sleep(30000);
      } else if (e.code === 401 || e.code === 404) {
        log('token tidak valid (TELEGRAM_BOT_TOKEN). Bot dimatikan.');
        running = false;
      } else {
        log('getUpdates gagal:', e.message);
        await sleep(5000);
      }
    }
  }
}

async function start() {
  if (!TOKEN) {
    log('TELEGRAM_BOT_TOKEN kosong: notifikasi Telegram nonaktif.');
    return;
  }
  if (running) return;
  running = true;
  try {
    const me = await call('getMe');
    botName = me.username || '';
    log(`bot @${botName} aktif. Ketik /set di chat/grup tujuan untuk menerima notifikasi pembayaran.`);
  } catch (e) {
    log('getMe gagal:', e.message);
    if (e.code === 401 || e.code === 404) { running = false; return; }
  }
  pollLoop();
}

function stop() {
  running = false;
}

// Kirim notifikasi pembayaran ke semua chat yang aktif. Tidak pernah melempar error.
// - manual: bukti bayar baru (dengan foto, perlu diverifikasi admin)
// - duitku: pembayaran QRIS diterima (otomatis Lunas, proofPath null)
async function notifyPayment(payment, user, proofPath, { extra = '' } = {}) {
  if (!TOKEN) return { sent: 0 };
  let chats;
  try {
    chats = await TelegramChat.find({ active: true });
  } catch (e) {
    log('gagal membaca daftar chat:', e.message);
    return { sent: 0 };
  }
  if (!chats.length) return { sent: 0 };

  const codes = payment.codes.filter(Boolean);
  let codeText = codes.join(', ');
  if (codeText.length > 400) codeText = `${codeText.slice(0, 400)}… (${codes.length} code)`;
  const isGateway = payment.gateway === 'duitku';
  const caption = [
    isGateway ? '✅ <b>Pembayaran QRIS diterima</b> — order otomatis Lunas' : '💳 <b>Bukti pembayaran baru</b>',
    '',
    `👤 ${escHtml(user?.name || '-')} (@${escHtml(user?.username || '-')})`,
    `🧾 ${payment.count} order × ${formatRupiah(payment.price)}`,
    `💰 Total: <b>${formatRupiah(payment.amount)}</b>`,
    `🏦 Metode: ${escHtml(payment.method)}`,
    isGateway && payment.duitku?.reference ? `🔗 Ref Duitku: <code>${escHtml(payment.duitku.reference)}</code>` : '',
    codeText ? `🔖 Code: <code>${escHtml(codeText)}</code>` : '',
    `🕒 ${new Date(isGateway ? payment.duitku?.paidAt || Date.now() : payment.createdAt).toLocaleString('id-ID', { timeZone: process.env.TZ || 'Asia/Jakarta' })}`,
    extra ? `\n${escHtml(extra)}` : '',
    '',
    isGateway
      ? (APP_URL ? `Riwayat: ${escHtml(APP_URL)}/admin/payments#riwayat` : '')
      : (APP_URL ? `Verifikasi: ${escHtml(APP_URL)}/admin/payments#verifikasi` : 'Verifikasi di menu Pembayaran → Verifikasi'),
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n').trim().slice(0, 1024);

  let file = null;
  if (proofPath) {
    try {
      file = await fs.promises.readFile(proofPath);
    } catch (e) {
      log('file bukti tidak bisa dibaca:', e.message);
    }
  }

  let sent = 0;
  await Promise.all(chats.map(async (chat) => {
    try {
      if (file) {
        const form = new FormData();
        form.append('chat_id', chat.chatId);
        form.append('caption', caption);
        form.append('parse_mode', 'HTML');
        form.append('photo', new Blob([file], { type: payment.proof.mimetype }), payment.proof.originalName || 'bukti-bayar.jpg');
        await call('sendPhoto', form, { timeoutMs: 30000 });
      } else {
        await call('sendMessage', { chat_id: chat.chatId, text: caption, parse_mode: 'HTML' });
      }
      sent++;
    } catch (e) {
      log(`gagal kirim ke chat ${chat.chatId}:`, e.message);
      // Bot dikeluarkan dari grup / diblokir: matikan agar tidak dicoba terus
      if (e.code === 403 || /chat not found/i.test(e.message)) await TelegramChat.updateOne({ _id: chat._id }, { $set: { active: false } }).catch(() => {});
    }
  }));
  return { sent };
}

// Notifikasi laporan "kurang" dari user (order dibuka lagi untuk diproses ulang)
async function notifyReport(order, user) {
  if (!TOKEN) return { sent: 0 };
  const chats = await TelegramChat.find({ active: true }).catch(() => []);
  if (!chats.length) return { sent: 0 };
  const r = order.report || {};
  const text = [
    '⚠️ <b>Lapor kurang</b> — order diproses ulang',
    '',
    `👤 ${escHtml(user?.name || '-')} (@${escHtml(user?.username || '-')})`,
    `🔖 Code: <code>${escHtml(order.code || '-')}</code>`,
    `📉 Kurang: <b>${r.short}</b> · progres sekarang ${order.clicks}/${order.target}`,
    r.note ? `📝 ${escHtml(r.note)}` : '',
    order.reportCount > 1 ? `🔁 Laporan ke-${order.reportCount} untuk order ini` : '',
    '',
    APP_URL ? `Proses: ${escHtml(APP_URL)}/admin/orders?status=processing` : 'Proses di menu Order → Diproses',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  let sent = 0;
  await Promise.all(chats.map(async (chat) => {
    try {
      await call('sendMessage', { chat_id: chat.chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
      sent++;
    } catch (e) {
      log(`gagal kirim ke chat ${chat.chatId}:`, e.message);
      if (e.code === 403 || /chat not found/i.test(e.message)) await TelegramChat.updateOne({ _id: chat._id }, { $set: { active: false } }).catch(() => {});
    }
  }));
  return { sent };
}

async function status() {
  return { enabled: Boolean(TOKEN) && running, bot: botName, chats: TOKEN ? await TelegramChat.countDocuments({ active: true }) : 0 };
}

module.exports = { start, stop, notifyPayment, notifyReport, status };
