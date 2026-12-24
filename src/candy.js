// Pengiriman candy (menu Popularity) lewat POST /api/candy di server Settings.
// Server hanya menerima pengiriman (202 + id) lalu mengirim di latar belakang; hasilnya dibaca tiap POLL_MS lewat
// GET /api/candy/status?id= dan disimpan di CandySend. Jadi tidak ada request yang menunggu beberapa menit (Cloudflare
// memutusnya setelah 100 detik: HTTP 524). Launcher lama yang baru menjawab setelah selesai tetap didukung.
// Tidak pernah dikirim ulang otomatis: jika hasilnya tidak pasti, candy bisa terkirim dua kali.
//
// Server hanya bisa menjalankan satu pengiriman: antrean dikirim satu per satu, urut dari yang paling lama masuk antrean.
// Kiriman admin dari menu Popularity adalah order untuk user yang dipilih (dengan tagihan & status bayar), lihat
// placeWithinStock. Kirim manual lama tanpa order (CandySend pending) tetap dikirim lewat antrean yang sama dan bisa dibatalkan,
// diganti nickname-nya, atau dikirim ulang dari riwayat.
//
// Hasil Partly sent (jumlah terkirimnya pasti) dikirim ulang sisanya secara otomatis, langsung berikutnya di antrean,
// maksimal MAX_RESENDS kali dan berhenti jika kirim ulang tidak mengirim apa pun (mis. stok habis). Kirim ulang manual
// (Resend) dan otomatis melanjutkan baris riwayat yang sama (CandySend.base), bukan membuat baris baru.
//
// Order candy dari user (Order dengan field candy) memakai jalur yang sama, satu per satu dari yang paling lama disetujui:
//   waiting -> (disetujui admin, atau otomatis) queued -> sending -> done
// Hasil selain "semua terkirim" berhenti di review sampai admin memutuskan. Satu-satunya yang dicoba lagi sendiri adalah
// kegagalan yang pasti tidak mengirim apa pun dan hanya perlu ditunggu: server mati, atau sedang menjalankan pengiriman lain.
const CandySend = require('./models/CandySend');
const Order = require('./models/Order');
const Server = require('./models/Server');
const Setting = require('./models/Setting');
const serverApi = require('./serverApi');
const { publishOrder } = require('./realtime');
const { candyPricesOf, candyTotal, normCurrency } = require('./utils/money');

const MAX_AMOUNT = 1000000;
const MAX_NAME_BYTES = 13; // batas nickname di server (byte UTF-8)
const CHECK_FIRST = 'Check the launcher log or the balances in the game before sending again, so candy is not sent twice.';
const QUEUE_EVERY_MS = 30 * 1000;
const MAX_RESENDS = 3;
const POLL_MS = 5 * 1000; // baca progres pengiriman yang berjalan di server
const LOST_AFTER_MS = 60 * 60 * 1000; // server tidak bisa dihubungi selama ini: hasilnya dianggap tidak diketahui
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PRICE_KEY = { 840: 'candyCane', 841: 'winterGiftBox' };
const fmt = (n) => Number(n).toLocaleString('en-US');
const log = (...a) => console.log('[candy]', ...a);

const bool = (v) => v === 'on' || v === 'true' || v === true;

// Data form -> { data } atau { error }
// Nickname penerima -> { recipient } atau { error }
function parseName(raw) {
  const recipient = String(raw || '').trim();
  if (!recipient) return { error: 'Enter the recipient\'s in-game nickname.' };
  if (Buffer.byteLength(recipient) > MAX_NAME_BYTES) return { error: `The nickname is too long (max ${MAX_NAME_BYTES} characters, fewer with special characters).` };
  return { recipient };
}

function parse(body) {
  const { recipient, error } = parseName(body.name);
  if (error) return { error };
  const itemId = Number(body.itemId);
  const rawAmount = String(body.amount ?? '').trim();
  const amount = /^\d+$/.test(rawAmount) ? Number(rawAmount) : NaN;
  if (!CandySend.ITEMS[itemId]) return { error: 'Choose Candy Cane or Winter Gift Box.' };
  if (!(amount >= 1 && amount <= MAX_AMOUNT)) return { error: 'Amount must be a whole number from 1 to 1,000,000.' };
  // Pilihan guild hanya berlaku untuk Candy Cane
  const cane = itemId === 840;
  return { data: { recipient, itemId, amount, leaveCurrent: cane && bool(body.leaveCurrent), leaveAfter: cane && bool(body.leaveAfter) } };
}

// Jumlah yang dikirim pada putaran ini (baris yang dilanjutkan sudah mengirim base sebelumnya)
const want = (doc) => doc.amount - (doc.base || 0);
// Cocokkan pengiriman dengan jumlah per putaran dari launcher (requested)
const wanted = (requested) => ({ $expr: { $eq: [{ $subtract: ['$amount', { $ifNull: ['$base', 0] }] }, requested] } });

function outcomeOf(data, amount) {
  if (!data || typeof data !== 'object' || data.ok === false || !Number.isFinite(data.sent)) {
    return { status: 'unknown', error: `The server sent an unexpected reply. ${CHECK_FIRST}` };
  }
  let status = data.sent >= amount ? 'complete' : 'partial';
  if (data.cancelled) status = 'stopped';
  else if (data.uncertain) status = 'uncertain';
  return {
    status,
    sent: data.sent,
    failures: Number(data.failures) || 0,
    accountErrors: (Array.isArray(data.errors) ? data.errors : []).slice(0, 20)
      .map((e) => ({ iggId: String(e?.iggId ?? ''), error: String(e?.error ?? '').slice(0, 300) })),
    error: data.uncertain ? `Some replies from the game were lost. ${CHECK_FIRST}` : '',
  };
}

// Tunggu hasil pengiriman yang sudah diterima server (doc.remoteId) lewat GET /api/candy/status?id=.
// Gangguan sementara (mis. HTTP 524/502 dari Cloudflare, server tidak terjangkau) hanya ditunggu: pengiriman tetap
// berjalan di server.
async function follow(server, doc) {
  let reached = Date.now();
  let progress = doc.progress ?? null;
  for (;;) {
    await sleep(POLL_MS);
    let last;
    try {
      last = (await serverApi.candyStatus(server, doc.remoteId)).data?.last;
      reached = Date.now();
    } catch (err) {
      if (!(err instanceof serverApi.ServerApiError)) throw err;
      if (err.httpStatus === 404) {
        return { status: 'unknown', error: `The server no longer knows this send (the launcher may have restarted). ${CHECK_FIRST}` };
      }
      if (Date.now() - reached < LOST_AFTER_MS) continue;
      return { status: 'unknown', error: `No reply from the server for ${LOST_AFTER_MS / 60000} minutes (${err.message.replace(/\.$/, '')}). ${CHECK_FIRST}` };
    }
    if (!last || String(last.id) !== doc.remoteId) return { status: 'unknown', error: `The server sent an unexpected status reply. ${CHECK_FIRST}` };
    if (last.stage === 'finished') return outcomeOf(last, want(doc));
    if (last.stage === 'failed') {
      // 4xx (mis. 422: stok kurang) = ditolak sebelum ada yang dikirim
      if (last.errorStatus >= 400 && last.errorStatus < 500) return { status: 'rejected', sent: 0, error: String(last.error || 'Rejected by the server.') };
      return { status: 'unknown', error: `${String(last.error || 'The send failed on the server').replace(/\.$/, '')}. ${CHECK_FIRST}` };
    }
    if (Number.isFinite(last.sent) && last.sent !== progress) {
      progress = last.sent;
      await CandySend.updateOne({ _id: doc._id, status: 'sending' }, { $max: { progress } });
    }
  }
}

async function request(server, doc) {
  try {
    const data = await serverApi.candySend(server, {
      name: doc.recipient,
      amount: want(doc),
      itemId: doc.itemId,
      ...(doc.itemId === 840 ? { leaveCurrent: doc.leaveCurrent, leaveAfter: doc.leaveAfter } : {}),
    });
    if (!data?.accepted) return outcomeOf(data, want(doc)); // launcher lama: balasannya sudah hasil akhir
    const id = String(data.last?.id ?? '').slice(0, 100);
    if (!id) return { status: 'unknown', error: `The server accepted the send but gave no id to follow it. ${CHECK_FIRST}` };
    doc.remoteId = id;
    await CandySend.updateOne({ _id: doc._id }, { $set: { remoteId: id } });
    log(`${CandySend.ITEMS[doc.itemId]} to ${doc.recipient}: accepted by the server (${id})`);
    return await follow(server, doc);
  } catch (err) {
    return err.notSent
      ? { status: 'rejected', sent: 0, error: err.message, temporary: err.temporary }
      : { status: 'unknown', error: `${err.message} ${CHECK_FIRST}` };
  }
}

const run = async (server, doc) => finish(doc, await request(server, doc));
const WAITING = 'Waiting for the server';
const SEE_HISTORY = 'See the send history for the reason.';

/**
 * Webhook candy_sent / candy_send_finished dari launcher: naikkan progres pengiriman yang sedang berjalan
 * (dicocokkan dari nickname, jenis candy dan jumlah; hanya ada satu yang berjalan). Hasil akhir tetap dari
 * GET /api/candy/status?id=. Mengembalikan CandySend yang cocok, atau null.
 */
async function noteProgress({ recipient, itemId, requested, sent }) {
  if (!recipient || !CandySend.ITEMS[itemId] || !Number.isFinite(requested) || !(sent >= 0)) return null;
  return CandySend.findOneAndUpdate(
    { status: 'sending', recipient, itemId, ...wanted(requested) },
    { $max: { progress: Math.min(sent, requested) } },
    { returnDocument: 'after' }
  );
}

const REASON_WINDOW_MS = 10 * 60 * 1000;
const withReason = (text, reason) => (reason && !String(text).includes(reason) ? `${text} Launcher: ${reason}`.trim() : text);

/**
 * Webhook candy_send_failed dari launcher: simpan alasannya (mis. guild penerima tertutup) di pengiriman yang cocok
 * (nickname, jenis candy, jumlah), dan naikkan progresnya. Webhook bisa datang sebelum atau sesudah hasil akhir dibaca:
 * jika tidak ada yang berjalan, dipakai pengiriman cocok yang selesai dalam REASON_WINDOW_MS terakhir, dan alasannya juga
 * ditambahkan ke order-nya jika order itu menunggu admin. Hasil akhir tetap dari GET /api/candy/status?id=.
 * Mengembalikan CandySend yang cocok, atau null.
 */
async function noteFailure({ recipient, itemId, requested, sent, reason }) {
  if (!recipient || !CandySend.ITEMS[itemId] || !Number.isFinite(requested)) return null;
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const match = { recipient, itemId, ...wanted(requested) };
  const running = { ...(why ? { $set: { reason: why } } : {}), ...(sent >= 0 ? { $max: { progress: Math.min(sent, requested) } } : {}) };
  let send = Object.keys(running).length
    ? await CandySend.findOneAndUpdate({ ...match, status: 'sending' }, running, { returnDocument: 'after' })
    : await CandySend.findOne({ ...match, status: 'sending' });
  if (send || !why) return send;
  send = await CandySend.findOneAndUpdate(
    { ...match, status: { $nin: ['pending', 'sending'] }, finishedAt: { $gte: new Date(Date.now() - REASON_WINDOW_MS) } },
    { $set: { reason: why } },
    { sort: { finishedAt: -1 }, returnDocument: 'after' }
  );
  const order = send?.order && await Order.findOne({ _id: send.order, 'candy.state': { $in: ['waiting', 'review'] } });
  if (order) await change(order._id, [order.candy.state], { 'candy.error': withReason(order.candy.error.replace(SEE_HISTORY, '').trim(), why) });
  return send;
}

// Yang diterima selama pengiriman ini berjalan: alasan gagal dari launcher (webhook candy_send_failed) dan permintaan stop
async function notesOf(doc) {
  const s = await CandySend.findById(doc._id).select('reason stop stopNote').lean();
  return { reason: s?.reason || '', stop: s?.stop || '', stopNote: s?.stopNote || '' };
}

// Simpan hasil di riwayat. result.sent = jumlah putaran ini; yang disimpan = total semua putaran (base + putaran ini).
async function finish(doc, result) {
  const { temporary, ...saved } = result;
  const base = doc.base || 0;
  if (Number.isFinite(saved.sent)) saved.sent += base;
  // Putaran lanjutan yang ditolak: yang terkirim sebelumnya tetap ada
  if (base > 0 && saved.status === 'rejected') saved.status = 'partial';
  // Yang hanya perlu menunggu dicoba lagi tiap QUEUE_EVERY_MS: order tidak dicatat di riwayat, kirim manual kembali
  // ke antrean di posisinya semula
  if (temporary && doc.order) await CandySend.deleteOne({ _id: doc._id });
  else if (temporary) await CandySend.updateOne({ _id: doc._id }, { $set: { status: 'pending', error: `${WAITING}: ${saved.error}` } });
  else if (!doc.order && resendable(result, doc.attempt || 0) && !(await notesOf(doc)).stop) await continueRest(doc, saved);
  else await CandySend.updateOne({ _id: doc._id }, { $set: { ...saved, finishedAt: new Date(), previous: null } });
  log(`${CandySend.ITEMS[doc.itemId]} to ${doc.recipient}: ${result.status} (${result.sent ?? '?'}/${want(doc)}${base ? `, ${saved.sent ?? '?'}/${doc.amount} in total` : ''})${result.error ? ` - ${result.error}` : ''}`);
  return result;
}

// Partly sent dengan jumlah pasti dan masih ada yang terkirim: sisanya boleh dikirim ulang otomatis
const resendable = (result, done) => result.status === 'partial' && result.sent > 0 && done < MAX_RESENDS;

// Kirim manual Partly sent: baris yang sama kembali ke antrean dengan sisanya, di posisi semula (langsung berikutnya)
async function continueRest(doc, saved) {
  const attempt = (doc.attempt || 0) + 1;
  await CandySend.updateOne({ _id: doc._id }, {
    $set: {
      ...saved,
      status: 'pending',
      base: saved.sent,
      attempt,
      remoteId: '',
      progress: null,
      error: `Partly sent: ${fmt(saved.sent)} of ${fmt(doc.amount)}. Sending the rest again (${attempt}/${MAX_RESENDS}).`,
      previous: { status: 'partial', sent: saved.sent, amount: doc.amount, base: doc.base || 0, recipient: doc.recipient, error: '', finishedAt: new Date() },
    },
    $inc: { resends: 1 },
  });
  log(`${CandySend.ITEMS[doc.itemId]} to ${doc.recipient}: the rest (${fmt(doc.amount - saved.sent)}) is sent again, resend ${attempt}/${MAX_RESENDS}`);
}

// Catat pengiriman baru; null jika masih ada pengiriman yang berjalan (dijaga index unik)
async function claim(fields) {
  await CandySend.init();
  try {
    return await CandySend.create(fields);
  } catch (err) {
    if (err.code === 11000) return null;
    throw err;
  }
}

/**
 * Batalkan kirim manual yang belum mulai. Kiriman baru dihapus; kirim ulang yang melanjutkan baris lama dikembalikan
 * ke hasil sebelumnya. false jika sudah mulai dikirim (atau tidak ada).
 */
async function cancel(id) {
  const doc = await CandySend.findOne({ _id: id, status: 'pending', order: null });
  if (!doc) return false;
  const p = doc.previous;
  if (!p?.status) return (await CandySend.deleteOne({ _id: id, status: 'pending' })).deletedCount > 0;
  const { matchedCount } = await CandySend.updateOne({ _id: id, status: 'pending' }, {
    $set: {
      status: p.status, sent: p.sent ?? null, amount: p.amount, base: p.base || 0, recipient: p.recipient,
      error: p.error || 'Resend cancelled.', finishedAt: p.finishedAt || new Date(), previous: null,
    },
    $inc: { resends: -1 },
  });
  return matchedCount > 0;
}

/** Ganti nickname kirim manual yang belum mulai. false jika sudah mulai dikirim (atau tidak ada). */
async function rename(id, recipient) {
  const { matchedCount } = await CandySend.updateOne({ _id: id, status: 'pending', order: null }, { $set: { recipient } });
  return matchedCount > 0;
}

/**
 * Hentikan pengiriman yang sedang berjalan di server (filter: { _id } atau { order }). mode 'stop' = hentikan saja,
 * 'cancel' = setelah berhenti order-nya ditutup (lihat settle). Yang sudah terkirim tidak bisa ditarik; jumlah akhirnya
 * tetap dibaca follow(). Mengembalikan { error }, { send }, atau null jika tidak ada yang berjalan.
 */
async function stop(filter, mode, note = '') {
  const send = await CandySend.findOne({ ...filter, status: 'sending' });
  if (!send) return null;
  if (!send.remoteId) return { error: 'This send is still being handed to the server. Try again in a few seconds.' };
  const server = await Server.current({ withKey: true });
  if (!server) return { error: 'The server is not set up yet. Fill it in on the Settings page.' };
  // Dicatat sebelum request: hasilnya bisa terbaca sebelum balasan stop datang. Permintaan cancel tidak diturunkan jadi stop.
  if (send.stop !== 'cancel' || mode === 'cancel') {
    const { matchedCount } = await CandySend.updateOne({ _id: send._id, status: 'sending' }, { $set: { stop: mode, stopNote: note } });
    if (!matchedCount) return null;
  }
  try {
    await serverApi.candyCancel(server, send.remoteId);
  } catch (err) {
    if (!(err instanceof serverApi.ServerApiError)) throw err;
    // 409 = baru saja selesai di server dan hasilnya belum dibaca: permintaan tetap berlaku (sisanya tidak dikirim ulang)
    if (err.httpStatus !== 409) {
      await CandySend.updateOne({ _id: send._id, status: 'sending' }, { $set: { stop: send.stop || '', stopNote: send.stopNote || '' } });
      return {
        error: /no route/i.test(err.message)
          ? 'The launcher on the server does not support stopping a send from here yet. Update it, or press Stop in the launcher itself.'
          : `The send could not be stopped: ${err.message}`,
      };
    }
  }
  log(`${CandySend.ITEMS[send.itemId]} to ${send.recipient}: ${mode} requested by the admin`);
  if (send.order) await change(send.order, ['sending'], { 'candy.error': mode === 'cancel' || send.stop === 'cancel' ? 'Stopping, then this order is closed…' : 'Stopping…' });
  return { send };
}

// Kirim manual yang sudah selesai tapi tidak lengkap: boleh dikirim ulang lewat tombol Resend
const RESENDABLE = ['partial', 'stopped', 'uncertain', 'unknown', 'rejected'];

// Jumlah yang pasti sudah terkirim (null = tidak pasti: Uncertain / Unknown)
const knownSent = (s) => (s.sent !== null && !['uncertain', 'unknown'].includes(s.status) ? s.sent : null);

/**
 * Kirim ulang kirim manual (Resend): baris yang sama kembali ke akhir antrean dan melanjutkan pengirimannya, dengan
 * nickname dan jumlah (yang dikirim sekarang) dari admin; jenis candy & pilihan guild tetap. Total tujuan = yang pasti
 * sudah terkirim + jumlah ini; jika jumlah terkirim tidak pasti, jumlah ini dianggap kekurangannya.
 * null jika kiriman ini tidak bisa (lagi) dikirim ulang.
 */
async function resend(id, { recipient, amount }, user) {
  const source = await CandySend.findOne({ _id: id, order: null, status: { $in: RESENDABLE } });
  if (!source) return null;
  const known = knownSent(source);
  const base = known ?? Math.max(0, source.amount - amount);
  const doc = await CandySend.findOneAndUpdate({ _id: id, status: source.status, finishedAt: source.finishedAt }, {
    $set: {
      status: 'pending',
      recipient,
      amount: base + amount,
      base,
      sent: base,
      attempt: 0,
      remoteId: '',
      progress: null,
      error: '',
      reason: '',
      failures: 0,
      accountErrors: [],
      sentBy: user._id,
      queuedAt: new Date(),
      finishedAt: null,
      previous: { status: source.status, sent: source.sent, amount: source.amount, base: source.base || 0, recipient: source.recipient, error: source.error, finishedAt: source.finishedAt },
    },
    $inc: { resends: 1 },
  }, { returnDocument: 'after' });
  if (!doc) return null;
  log(`${CandySend.ITEMS[doc.itemId]} to ${recipient}: resend queued (${fmt(amount)}, ${fmt(doc.amount)} in total)`);
  pump();
  return doc;
}

/* ---------------------------------- Stok ---------------------------------- */

const MIN_STOCK = 1000; // jenis candy dengan stok di bawah ini tidak bisa dipesan user
const STOCK_TTL_MS = 10 * 1000;
let stockCache = { until: 0, value: null };

async function readStock() {
  try {
    const server = await Server.current({ withKey: true });
    if (!server) return null;
    const totals = serverApi.parseCandyTotals((await serverApi.candyTotals(server)).data);
    return Object.fromEntries(Object.entries(PRICE_KEY).map(([itemId, key]) => [itemId, totals[key]]));
  } catch (err) {
    if (!(err instanceof serverApi.ServerApiError)) throw err;
    return null;
  }
}

/**
 * Candy yang masih harus dikirim per jenis: sisa semua order yang belum selesai (menunggu, antre, dikirim, review)
 * ditambah kirim manual yang antre / berjalan. Yang sudah terkirim (progress) tidak dihitung: stok server sudah berkurang.
 */
async function reserved() {
  const [orders, sends] = await Promise.all([
    Order.find({ ...Order.CANDY, ...OPEN }).select('candy.itemId candy.amount candy.sent').lean(),
    CandySend.find({ status: { $in: ['pending', 'sending'] } }).select('order itemId amount base status progress').lean(),
  ]);
  const total = Object.fromEntries(Object.keys(PRICE_KEY).map((id) => [id, 0]));
  for (const { candy: c } of orders) total[c.itemId] += Math.max(0, c.amount - (c.sent || 0));
  for (const s of sends) {
    if (!s.order) total[s.itemId] += want(s); // yang punya order sudah dihitung dari order-nya
    if (s.status === 'sending') total[s.itemId] -= s.progress || 0;
  }
  return total;
}

// Stok terbaru untuk memeriksa order baru. Server yang baru saja tidak terbaca tidak ditunggu lagi selama STOCK_TTL_MS.
async function freshStock() {
  if (stockCache.until > Date.now() && (await stockCache.value) === null) return null;
  stockCache = { until: Date.now() + STOCK_TTL_MS, value: readStock() };
  return stockCache.value;
}

// Pesan penolakan jika order baru + yang masih harus dikirim melebihi stok; null = boleh (juga jika stok tidak terbaca).
// Admin melihat angkanya dan boleh memakai sisa stok di bawah MIN_STOCK; user tidak.
async function stockError({ itemId, amount }, forAdmin) {
  const queued = await reserved(); // dibaca sebelum stok: kiriman yang selesai di antaranya tidak membuat stok terlihat lebih banyak
  const stock = await freshStock();
  if (!stock) return null;
  const free = stock[itemId] - queued[itemId];
  if (forAdmin) {
    return amount > free
      ? `Not enough ${CandySend.ITEMS[itemId]}: the stock is ${fmt(stock[itemId])} and ${fmt(queued[itemId])} is still to be sent for other orders, so at most ${fmt(Math.max(0, free))} can be added.`
      : null;
  }
  if (free < MIN_STOCK) return `${CandySend.ITEMS[itemId]} is out of stock right now. Please try again later.`;
  if (amount > free) return `There is not enough ${CandySend.ITEMS[itemId]} in stock for ${fmt(amount)}, because other orders are still waiting to be sent. Order less or try again later.`;
  return null;
}

/**
 * Jenis candy yang stoknya cukup: { 840: true, 841: false }. Stok = total dari server (hanya akun yang terhubung)
 * dikurangi yang masih harus dikirim untuk order lain.
 * null = stok tidak terbaca (server mati): order tetap boleh masuk dan menunggu server.
 */
async function inStock() {
  if (stockCache.until < Date.now()) stockCache = { until: Date.now() + STOCK_TTL_MS, value: readStock() };
  const [stock, queued] = await Promise.all([stockCache.value, reserved()]);
  return stock && Object.fromEntries(Object.entries(stock).map(([itemId, n]) => [itemId, n - queued[itemId] >= MIN_STOCK]));
}

/* ------------------------------- Order candy ------------------------------ */

const OPEN = { status: { $in: ['pending', 'processing'] } };

/** Buat order candy untuk user: harga & mata uang user saat ini. null jika harga jenis candy itu belum diatur. */
function quote(user, data) {
  const unitPrice = candyPricesOf(user)[PRICE_KEY[data.itemId]];
  if (unitPrice === null) return null;
  const currency = normCurrency(user.currency);
  return { unitPrice, currency, total: candyTotal(data.amount, unitPrice, currency) };
}

/**
 * Simpan order candy. Order dari user mengikuti pengaturan "kirim tanpa persetujuan"; order yang ditambahkan admin
 * (admin) langsung masuk antrean kirim, dengan pilihan guild dari form admin dan status bayar pilihan admin (paid).
 */
async function placeOrder(user, data, { unitPrice, currency, total }, { admin = null, paid = false } = {}) {
  const { auto } = await Setting.candyOrders();
  const queue = auto || admin;
  const guild = admin && data.itemId === 840 ? { leaveCurrent: data.leaveCurrent, leaveAfter: data.leaveAfter } : {};
  const order = await Order.create({
    user: user._id,
    code: `${CandySend.ITEMS[data.itemId]} ${data.amount} → ${data.recipient}`,
    price: total,
    currency,
    ...(paid ? { paymentStatus: 'paid', paidAt: new Date(), paidAmount: total, paidCurrency: currency } : {}),
    candy: {
      itemId: data.itemId,
      recipient: data.recipient,
      amount: data.amount,
      unitPrice,
      ...guild,
      ...(admin ? { createdBy: admin._id, approvedBy: admin._id } : {}),
      ...(queue ? { state: 'queued', queuedAt: new Date() } : {}),
    },
  });
  publishOrder('created', order);
  if (queue) pump();
  return order;
}

/**
 * Order baru (user atau admin): ditolak ({ error }) jika bersama order lain yang belum selesai melebihi stok, selain itu { order }.
 * Diperiksa & disimpan satu per satu, supaya dua order bersamaan tidak sama-sama memakai stok yang sama.
 */
let placing = Promise.resolve();
function placeWithinStock(user, data, price, options = {}) {
  const result = placing.then(async () => {
    const error = await stockError(data, Boolean(options.admin));
    return error ? { error } : { order: await placeOrder(user, data, price, options) };
  });
  placing = result.catch(() => {});
  return result;
}

// Ubah order hanya jika candy.state masih seperti yang dilihat admin (aman dari klik ganda / dua admin)
async function change(id, states, set, extra = {}) {
  const order = await Order.findOneAndUpdate(
    { _id: id, ...OPEN, 'candy.state': { $in: states }, ...extra },
    { $set: set },
    { returnDocument: 'after' }
  );
  if (order) publishOrder('updated', order);
  return order;
}

async function approve(id, admin) {
  const order = await change(id, ['waiting'], { 'candy.state': 'queued', 'candy.queuedAt': new Date(), 'candy.approvedBy': admin._id, 'candy.error': '' });
  if (order) pump();
  return order;
}

// Tolak order yang belum mulai dikirim: jadi Cancelled dan tidak ditagih
const EDITABLE = ['waiting', 'queued', 'review']; // belum dikirim atau berhenti (bukan yang sedang dikirim / selesai)

/**
 * Edit order dari admin: nickname, jumlah dan jenis candy (body: name, amount, itemId). Tagihan dihitung ulang dengan
 * harga order (jenis candy lain: harga user saat ini untuk jenis itu) selama belum dibayar; jika sudah dibayar / sedang
 * dalam pembayaran harganya tetap (locked). Jumlah harus lebih dari yang sudah terkirim, dan jenis candy hanya bisa
 * diganti selama belum ada yang terkirim.
 * Mengembalikan { error }, { order, repriced, locked }, atau null jika order sudah berubah.
 */
async function editOrder(order, body, owner) {
  const c = order.candy;
  const { data, error } = parse({ name: body.name, amount: body.amount, itemId: body.itemId ?? c.itemId });
  if (error) return { error };
  if (!EDITABLE.includes(c.state)) return null;
  if (data.amount <= c.sent) return { error: `${fmt(c.sent)} was already sent, so the amount must be more than that. To stop here, resolve the order instead.` };
  let { unitPrice } = c;
  if (data.itemId !== c.itemId) {
    if (c.sent) return { error: 'Part of this order was already sent, so the candy type can no longer change.' };
    if (!owner) return { error: 'The user of this order no longer exists, so there is no price for another candy type.' };
    if (normCurrency(owner.currency) !== order.currency) return { error: 'The user\'s billing currency changed since this order, so the candy type cannot change. Reject it and let the user order again.' };
    unitPrice = candyPricesOf(owner)[PRICE_KEY[data.itemId]];
    if (unitPrice === null) return { error: `No ${CandySend.ITEMS[data.itemId]} price is set for this user.` };
  }
  const set = {
    'candy.recipient': data.recipient,
    'candy.amount': data.amount,
    'candy.itemId': data.itemId,
    'candy.unitPrice': unitPrice,
    code: `${CandySend.ITEMS[data.itemId]} ${data.amount} → ${data.recipient}`,
  };
  const guard = { 'candy.sent': c.sent }; // jumlah terkirim tidak berubah sejak dibaca
  const price = candyTotal(data.amount, unitPrice, order.currency);
  if (price !== order.price) {
    const repriced = await change(order._id, [c.state], { ...set, price }, { ...guard, paymentStatus: 'unpaid' });
    if (repriced) return { order: repriced, repriced: true, locked: false };
  }
  const saved = await change(order._id, [c.state], set, guard);
  return saved && { order: saved, repriced: false, locked: price !== order.price };
}

const reject = (id, note) =>
  change(id, ['waiting', 'queued'], { status: 'cancelled', closedAt: new Date(), 'candy.state': 'done', 'candy.error': '', 'candy.note': note }, { 'candy.sent': 0 });

/**
 * Tutup order dengan jumlah yang sampai: 0 = Cancelled (tidak ditagih), selain itu Completed dan, selama belum dibayar,
 * hanya jumlah yang sampai yang ditagih. Mengembalikan { order, repriced } atau null jika order sudah berubah.
 */
async function closeOrder(order, states, arrived, { note = '', guard = {} } = {}) {
  const c = order.candy;
  const set = {
    status: arrived > 0 ? 'completed' : 'cancelled',
    closedAt: new Date(),
    'candy.state': 'done',
    'candy.sent': arrived,
    'candy.error': '',
    ...(note ? { 'candy.note': note } : {}),
  };
  if (arrived > 0 && arrived < c.amount) {
    const price = candyTotal(arrived, c.unitPrice, order.currency);
    const repriced = await change(order._id, states, { ...set, price }, { ...guard, paymentStatus: 'unpaid' });
    if (repriced) return { order: repriced, repriced: true };
  }
  const closed = await change(order._id, states, set, guard);
  return closed && { order: closed, repriced: false };
}

/**
 * Batalkan order dari admin. Yang belum dikirim / sisanya masih antre langsung ditutup; yang sedang dikirim dihentikan
 * dulu di server, lalu ditutup settle() dengan jumlah yang sampai. Order di review ditutup lewat resolve(), karena
 * jumlah yang sampai harus dicek admin. Mengembalikan { error }, { stopping: true }, { order, repriced }, atau null.
 */
async function cancelOrder(order, note) {
  if (order.candy.state !== 'sending') return closeOrder(order, ['waiting', 'queued'], order.candy.sent, { note, guard: { 'candy.sent': order.candy.sent } });
  const stopped = await stop({ order: order._id }, 'cancel', note);
  return stopped && (stopped.error ? stopped : { stopping: true });
}

/**
 * Selesaikan order di state review setelah admin mengecek jumlah yang benar-benar sampai (arrived).
 * resend = kirim sisanya; selain itu order ditutup dan, selama belum dibayar, hanya jumlah yang sampai yang ditagih.
 * Mengembalikan { order, repriced } atau null jika order sudah berubah.
 */
async function resolve(order, { arrived, resend }, admin) {
  const id = order._id;
  if (resend) {
    const queued = await change(id, ['review'], { 'candy.state': 'queued', 'candy.queuedAt': new Date(), 'candy.approvedBy': admin._id, 'candy.sent': arrived, 'candy.resends': 0, 'candy.error': '' });
    if (queued) pump();
    return queued && { order: queued, repriced: false };
  }
  return closeOrder(order, ['review'], arrived);
}

// Terapkan hasil kirim ke order. true = berhenti dulu, server belum bisa menerima.
async function settle(order, result) {
  const sent = order.candy.sent + (result.sent || 0);
  const partly = sent > 0;
  // Jumlah terkirimnya pasti (stopped dengan error = sebagian balasan game hilang)
  const certain = ['complete', 'partial', 'rejected'].includes(result.status) || (result.status === 'stopped' && !result.error);
  if (result.stop === 'cancel' && certain && sent < order.candy.amount) {
    await closeOrder(order, ['sending'], sent, { note: result.stopNote });
    return false;
  }
  let set;
  if (certain && sent >= order.candy.amount) {
    set = { status: 'completed', closedAt: new Date(), 'candy.state': 'done', 'candy.sent': order.candy.amount, 'candy.error': '' };
  } else if (!result.stop && resendable(result, order.candy.resends || 0)) {
    // Sisanya dikirim ulang otomatis; queuedAt tetap, jadi langsung dikirim berikutnya
    const resends = (order.candy.resends || 0) + 1;
    set = { 'candy.state': 'queued', 'candy.sent': sent, 'candy.resends': resends, 'candy.error': `Partly sent: ${fmt(sent)} of ${fmt(order.candy.amount)}. Sending the rest again (resend ${resends}/${MAX_RESENDS}).` };
    log(`order ${order._id}: the rest (${fmt(order.candy.amount - sent)}) is sent again, resend ${resends}/${MAX_RESENDS}`);
  } else if (result.status === 'rejected') {
    const state = result.temporary ? 'queued' : partly ? 'review' : 'waiting';
    set = { status: partly ? 'processing' : 'pending', 'candy.state': state, 'candy.error': withReason(`${result.temporary ? WAITING : 'Not sent'}: ${result.error}`, !result.temporary && result.reason) };
  } else {
    const what = `${fmt(sent)} of ${fmt(order.candy.amount)} is known to be sent.`;
    const why = result.error || (result.stop ? 'Stopped by the admin.' : result.reason ? '' : SEE_HISTORY);
    set = { 'candy.state': 'review', 'candy.sent': Math.min(sent, order.candy.amount), 'candy.error': withReason(`${what} ${why}`.trim(), result.reason) };
  }
  await change(order._id, ['sending'], set);
  return Boolean(result.temporary);
}

// Kirim order candy berikutnya. true = berhenti dulu (server belum bisa menerima, atau ada pengiriman lain).
async function sendOrder(server) {
  const order = await Order.findOneAndUpdate(
    { ...OPEN, 'candy.state': 'queued' },
    { $set: { status: 'processing', 'candy.state': 'sending', 'candy.error': '' } },
    { sort: { 'candy.queuedAt': 1, _id: 1 }, returnDocument: 'after' }
  );
  if (!order) return false;
  let doc = null;
  try {
    const options = await Setting.candyOrders();
    const c = order.candy;
    // Pilihan guild order ini (order dari admin), selain itu pengaturan order candy
    const guild = c.itemId === 840
      ? { leaveCurrent: c.leaveCurrent ?? options.leaveCurrent, leaveAfter: c.leaveAfter ?? options.leaveAfter }
      : { leaveCurrent: false, leaveAfter: false };
    doc = await claim({ order: order._id, recipient: c.recipient, itemId: c.itemId, amount: c.amount - c.sent, ...guild, sentBy: c.approvedBy });
  } finally {
    // Belum ada yang dikirim: kembalikan ke antrean
    if (!doc) await change(order._id, ['sending'], { status: order.candy.sent ? 'processing' : 'pending', 'candy.state': 'queued' });
  }
  if (!doc) return true;
  publishOrder('updated', order);
  const result = await run(server, doc);
  return settle(order, { ...result, ...(await notesOf(doc)) });
}

// Kirim manual yang menunggu di antrean. true = berhenti dulu.
async function sendManual(server, id) {
  let doc;
  try {
    doc = await CandySend.findOneAndUpdate({ _id: id, status: 'pending' }, { $set: { status: 'sending', error: '', remoteId: '', progress: null, stop: '', stopNote: '' } }, { returnDocument: 'after' });
  } catch (err) {
    if (err.code === 11000) return true; // ada pengiriman lain yang berjalan
    throw err;
  }
  if (!doc) return false; // dibatalkan sementara itu
  log(`${CandySend.ITEMS[doc.itemId]} to ${doc.recipient}: manual send started from the queue`);
  return Boolean((await run(server, doc)).temporary);
}

async function drain() {
  for (;;) {
    const server = await Server.current({ withKey: true });
    if (!server) return;
    // Ada pengiriman yang berjalan: pump() dipanggil lagi setelah selesai
    if (await CandySend.exists({ status: 'sending' })) return;
    // Antrean: kirim manual (pending) dan order (queued), yang paling lama masuk antrean lebih dulu
    const [manual, order] = await Promise.all([
      CandySend.findOne({ status: 'pending' }).sort({ queuedAt: 1, _id: 1 }).select('queuedAt'),
      Order.findOne({ ...OPEN, 'candy.state': 'queued' }).sort({ 'candy.queuedAt': 1, _id: 1 }).select('candy.queuedAt'),
    ]);
    if (!manual && !order) return;
    const manualFirst = manual && (!order || !(order.candy.queuedAt < manual.queuedAt));
    if (await (manualFirst ? sendManual(server, manual._id) : sendOrder(server))) return;
  }
}

// Kirim semua order yang disetujui, satu per satu (satu putaran saja yang berjalan pada satu waktu)
let draining = false;
let again = false;
async function pump() {
  if (draining) { again = true; return; }
  draining = true;
  try {
    do {
      again = false;
      await drain();
    } while (again);
  } catch (err) {
    log('order queue error:', err.message);
  } finally {
    draining = false;
  }
}

// Lanjut membaca hasil pengiriman yang sudah diterima server sebelum aplikasi mati
async function resume(server, doc) {
  log(`${CandySend.ITEMS[doc.itemId]} to ${doc.recipient}: following send ${doc.remoteId} again after a restart`);
  const result = await follow(server, doc).catch((err) => ({ status: 'unknown', error: `${err.message} ${CHECK_FIRST}` }));
  await finish(doc, result);
  const order = doc.order && await Order.findOne({ _id: doc.order, 'candy.state': 'sending' });
  if (order) await settle(order, { ...result, ...(await notesOf(doc)) });
}

// Saat aplikasi mulai: pengiriman yang sudah punya id di server diikuti lagi. Yang terputus sebelum diterima server
// hasilnya tidak diketahui (server mungkin tetap melanjutkan).
async function start() {
  const server = await Server.current({ withKey: true });
  const resumed = server ? await CandySend.find({ status: 'sending', remoteId: { $ne: '' } }) : [];
  const STOPPED = `The app stopped while this was being sent. ${CHECK_FIRST}`;
  const { modifiedCount } = await CandySend.updateMany(
    { status: 'sending', _id: { $nin: resumed.map((d) => d._id) } },
    { $set: { status: 'unknown', finishedAt: new Date(), error: STOPPED } }
  );
  if (modifiedCount) log(`${modifiedCount} interrupted send marked as unknown`);
  await Order.updateMany(
    { 'candy.state': 'sending', _id: { $nin: resumed.map((d) => d.order).filter(Boolean) } },
    { $set: { 'candy.state': 'review', 'candy.error': STOPPED } }
  );
  for (const doc of resumed) {
    resume(server, doc).catch((err) => log('could not save the result:', err.message)).then(pump);
  }
  setInterval(pump, QUEUE_EVERY_MS).unref?.();
  pump();
}

module.exports = { parse, parseName, cancel, stop, cancelOrder, rename, resend, editOrder, RESENDABLE, start, noteProgress, noteFailure, quote, inStock, placeWithinStock, approve, reject, resolve, MAX_AMOUNT, PRICE_KEY };
