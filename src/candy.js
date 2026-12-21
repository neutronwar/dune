// Pengiriman candy (menu Popularity) lewat POST /api/candy di server Settings.
// Server baru menjawab setelah pengiriman selesai (bisa beberapa menit), jadi dijalankan di latar belakang dan hasilnya
// disimpan di CandySend. Tidak pernah dikirim ulang otomatis: jika hasilnya tidak pasti, candy bisa terkirim dua kali.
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
const PRICE_KEY = { 840: 'candyCane', 841: 'winterGiftBox' };
const fmt = (n) => Number(n).toLocaleString('en-US');
const log = (...a) => console.log('[candy]', ...a);

const bool = (v) => v === 'on' || v === 'true' || v === true;

// Data form -> { data } atau { error }
function parse(body) {
  const recipient = String(body.name || '').trim();
  const itemId = Number(body.itemId);
  const rawAmount = String(body.amount ?? '').trim();
  const amount = /^\d+$/.test(rawAmount) ? Number(rawAmount) : NaN;
  if (!recipient) return { error: 'Enter the recipient\'s in-game nickname.' };
  if (Buffer.byteLength(recipient) > MAX_NAME_BYTES) return { error: `The nickname is too long (max ${MAX_NAME_BYTES} characters, fewer with special characters).` };
  if (!CandySend.ITEMS[itemId]) return { error: 'Choose Candy Cane or Winter Gift Box.' };
  if (!(amount >= 1 && amount <= MAX_AMOUNT)) return { error: 'Amount must be a whole number from 1 to 1,000,000.' };
  // Pilihan guild hanya berlaku untuk Candy Cane
  const cane = itemId === 840;
  return { data: { recipient, itemId, amount, leaveCurrent: cane && bool(body.leaveCurrent), leaveAfter: cane && bool(body.leaveAfter) } };
}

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

async function run(server, doc) {
  let result;
  try {
    const data = await serverApi.candySend(server, {
      name: doc.recipient,
      amount: doc.amount,
      itemId: doc.itemId,
      ...(doc.itemId === 840 ? { leaveCurrent: doc.leaveCurrent, leaveAfter: doc.leaveAfter } : {}),
    });
    result = outcomeOf(data, doc.amount);
  } catch (err) {
    result = err.notSent
      ? { status: 'rejected', sent: 0, error: err.message, temporary: err.temporary }
      : { status: 'unknown', error: `${err.message} ${CHECK_FIRST}` };
  }
  const { temporary, ...saved } = result;
  // Order yang hanya perlu menunggu tidak dicatat di riwayat (dicoba lagi tiap QUEUE_EVERY_MS)
  if (temporary && doc.order) await CandySend.deleteOne({ _id: doc._id });
  else await CandySend.updateOne({ _id: doc._id }, { $set: { ...saved, finishedAt: new Date() } });
  log(`${CandySend.ITEMS[doc.itemId]} to ${doc.recipient}: ${result.status} (${result.sent ?? '?'}/${doc.amount})${result.error ? ` - ${result.error}` : ''}`);
  return result;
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

/** Kirim manual dari admin. Mengembalikan dokumen CandySend, atau null jika masih ada pengiriman yang berjalan. */
async function send(server, data, user) {
  const doc = await claim({ ...data, sentBy: user._id });
  if (!doc) return null;
  run(server, doc).catch((err) => log('could not save the result:', err.message)).then(pump);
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
 * Jenis candy yang stoknya cukup: { 840: true, 841: false }. Stok = total dari server (hanya akun yang terhubung).
 * null = stok tidak terbaca (server mati): order tetap boleh masuk dan menunggu server.
 */
async function inStock() {
  if (stockCache.until < Date.now()) stockCache = { until: Date.now() + STOCK_TTL_MS, value: readStock() };
  const stock = await stockCache.value;
  return stock && Object.fromEntries(Object.entries(stock).map(([itemId, n]) => [itemId, n >= MIN_STOCK]));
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

async function placeOrder(user, data, { unitPrice, currency, total }) {
  const { auto } = await Setting.candyOrders();
  const order = await Order.create({
    user: user._id,
    code: `${CandySend.ITEMS[data.itemId]} ${data.amount} → ${data.recipient}`,
    price: total,
    currency,
    candy: {
      itemId: data.itemId,
      recipient: data.recipient,
      amount: data.amount,
      unitPrice,
      ...(auto ? { state: 'queued', queuedAt: new Date() } : {}),
    },
  });
  publishOrder('created', order);
  if (auto) pump();
  return order;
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
const reject = (id, note) =>
  change(id, ['waiting', 'queued'], { status: 'cancelled', closedAt: new Date(), 'candy.state': 'done', 'candy.error': '', 'candy.note': note }, { 'candy.sent': 0 });

/**
 * Selesaikan order di state review setelah admin mengecek jumlah yang benar-benar sampai (arrived).
 * resend = kirim sisanya; selain itu order ditutup dan, selama belum dibayar, hanya jumlah yang sampai yang ditagih.
 * Mengembalikan { order, repriced } atau null jika order sudah berubah.
 */
async function resolve(order, { arrived, resend }, admin) {
  const id = order._id;
  if (resend) {
    const queued = await change(id, ['review'], { 'candy.state': 'queued', 'candy.queuedAt': new Date(), 'candy.approvedBy': admin._id, 'candy.sent': arrived, 'candy.error': '' });
    if (queued) pump();
    return queued && { order: queued, repriced: false };
  }
  const set = {
    status: arrived > 0 ? 'completed' : 'cancelled',
    closedAt: new Date(),
    'candy.state': 'done',
    'candy.sent': arrived,
    'candy.error': '',
  };
  if (arrived > 0 && arrived < order.candy.amount) {
    const price = candyTotal(arrived, order.candy.unitPrice, order.currency);
    const repriced = await change(id, ['review'], { ...set, price }, { paymentStatus: 'unpaid' });
    if (repriced) return { order: repriced, repriced: true };
  }
  const closed = await change(id, ['review'], set);
  return closed && { order: closed, repriced: false };
}

// Terapkan hasil kirim ke order. true = berhenti dulu, server belum bisa menerima.
async function settle(order, result) {
  const sent = order.candy.sent + (result.sent || 0);
  const partly = sent > 0;
  let set;
  if (result.status === 'complete') {
    set = { status: 'completed', closedAt: new Date(), 'candy.state': 'done', 'candy.sent': order.candy.amount, 'candy.error': '' };
  } else if (result.status === 'rejected') {
    const state = result.temporary ? 'queued' : partly ? 'review' : 'waiting';
    set = { status: partly ? 'processing' : 'pending', 'candy.state': state, 'candy.error': `${result.temporary ? 'Waiting for the server' : 'Not sent'}: ${result.error}` };
  } else {
    const what = `${fmt(sent)} of ${fmt(order.candy.amount)} is known to be sent.`;
    set = { 'candy.state': 'review', 'candy.sent': Math.min(sent, order.candy.amount), 'candy.error': `${what} ${result.error || 'See the send history for the reason.'}` };
  }
  await change(order._id, ['sending'], set);
  return Boolean(result.temporary);
}

async function drain() {
  for (;;) {
    const server = await Server.current({ withKey: true });
    if (!server) return;
    // Kirim manual sedang berjalan: pump() dipanggil lagi setelah selesai
    if (await CandySend.exists({ status: 'sending' })) return;
    const order = await Order.findOneAndUpdate(
      { ...OPEN, 'candy.state': 'queued' },
      { $set: { status: 'processing', 'candy.state': 'sending', 'candy.error': '' } },
      { sort: { 'candy.queuedAt': 1, _id: 1 }, returnDocument: 'after' }
    );
    if (!order) return;
    let doc = null;
    try {
      const { leaveCurrent, leaveAfter } = await Setting.candyOrders();
      const c = order.candy;
      const guild = c.itemId === 840 ? { leaveCurrent, leaveAfter } : { leaveCurrent: false, leaveAfter: false };
      doc = await claim({ order: order._id, recipient: c.recipient, itemId: c.itemId, amount: c.amount - c.sent, ...guild, sentBy: c.approvedBy });
    } finally {
      // Belum ada yang dikirim: kembalikan ke antrean
      if (!doc) await change(order._id, ['sending'], { status: order.candy.sent ? 'processing' : 'pending', 'candy.state': 'queued' });
    }
    if (!doc) return;
    publishOrder('updated', order);
    if (await settle(order, await run(server, doc))) return;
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

// Pengiriman yang terputus karena aplikasi mati: hasilnya tidak diketahui (server mungkin tetap melanjutkan)
async function start() {
  const { modifiedCount } = await CandySend.updateMany(
    { status: 'sending' },
    { $set: { status: 'unknown', finishedAt: new Date(), error: `The app stopped while this was being sent. ${CHECK_FIRST}` } }
  );
  if (modifiedCount) log(`${modifiedCount} interrupted send marked as unknown`);
  await Order.updateMany(
    { 'candy.state': 'sending' },
    { $set: { 'candy.state': 'review', 'candy.error': `The app stopped while this was being sent. ${CHECK_FIRST}` } }
  );
  setInterval(pump, QUEUE_EVERY_MS).unref?.();
  pump();
}

module.exports = { parse, send, start, quote, inStock, placeOrder, approve, reject, resolve, MAX_AMOUNT, PRICE_KEY };
