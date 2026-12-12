// Pengiriman order otomatis ke server API (menu Server).
// Order baru masuk antrean (dispatch.status = queued). Dispatcher mengirimnya dengan POST <apiUrl>/api/link {"url": link}
// ke server yang:
//   - mengaktifkan "Terima order otomatis",
//   - tidak sedang memegang order aktif (order terkirim yang belum Selesai/Dibatalkan/dihapus),
//   - punya remaining > 0 (GET /api/remaining?list=0); remaining terbanyak didahulukan.
// Satu server memegang satu order dalam satu waktu. Begitu order Selesai (progres +1 lewat webhook sampai target),
// Dibatalkan, atau dihapus, server bebas lagi dan order berikutnya di antrean langsung dikirim.
// Dispatcher berjalan saat ada perubahan order (event realtime), saat server ditambah/diubah, dan tiap 30 detik.
const Order = require('./models/Order');
const Server = require('./models/Server');
const serverApi = require('./serverApi');
const { publish, subscribe } = require('./realtime');

const ACTIVE = ['pending', 'processing'];
const INTERVAL_MS = 30 * 1000;
const REMAINING_TTL_MS = 15 * 1000; // hasil cek remaining dipakai ulang selama ini
const COOLDOWN_MS = 60 * 1000; // server yang gagal dihubungi dilewati selama ini
const log = (...a) => console.log('[dispatch]', ...a);

const remainingCache = new Map(); // serverId -> { count, error, until }
const cooldown = new Map(); // serverId -> { until, error }

const notify = (order) => publish('order', { type: 'dispatch', order: { id: String(order._id), user: String(order.user?._id || order.user) } });

// Antrekan order untuk dikirim (order baru, laporan kurang, atau "Kirim ke server" dari admin)
function queueSet() {
  return { dispatch: { status: 'queued', server: null, queuedAt: new Date(), sentAt: null, jobId: '', response: '', attempts: 0, lastError: '' } };
}

async function queue(orderId) {
  const order = await Order.findOneAndUpdate({ _id: orderId, status: { $in: ACTIVE } }, { $set: queueSet() }, { returnDocument: 'after' });
  if (order) {
    notify(order);
    kick();
  }
  return order;
}

// Server yang sedang memegang order aktif
async function busyServerIds() {
  const ids = await Order.distinct('dispatch.server', { 'dispatch.status': { $in: ['sending', 'sent'] }, status: { $in: ACTIVE } });
  return new Set(ids.filter(Boolean).map(String));
}

async function remainingOf(server) {
  const id = String(server._id);
  const hit = remainingCache.get(id);
  if (hit && hit.until > Date.now()) return hit;
  let entry;
  try {
    const { data } = await serverApi.remaining(server, { list: 0 });
    const count = serverApi.remainingCount(data);
    entry = { count, error: count === null ? 'Jumlah remaining tidak terbaca dari /api/remaining?list=0.' : '' };
  } catch (err) {
    entry = { count: null, error: err.message };
  }
  entry.until = Date.now() + REMAINING_TTL_MS;
  remainingCache.set(id, entry);
  return entry;
}

const coolingDown = (id) => (cooldown.get(id)?.until || 0) > Date.now();

async function cycle() {
  const queued = await Order.find({ 'dispatch.status': 'queued', status: { $in: ACTIVE } }).sort({ 'dispatch.queuedAt': 1, createdAt: 1 }).limit(100);
  if (!queued.length) return;

  const [servers, busy] = await Promise.all([Server.find({ autoDispatch: { $ne: false } }).select('+apiKey'), busyServerIds()]);
  const free = servers.filter((s) => !busy.has(String(s._id)) && !coolingDown(String(s._id)));
  if (!free.length) return;

  const checked = await Promise.all(free.map(async (s) => ({ server: s, ...(await remainingOf(s)) })));
  const candidates = checked.filter((c) => c.count > 0).sort((a, b) => b.count - a.count);

  for (const order of queued) {
    const c = candidates.shift();
    if (!c) break;
    const sid = String(c.server._id);

    // Klaim order (atomik) agar tidak terkirim dua kali
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, 'dispatch.status': 'queued', status: { $in: ACTIVE } },
      { $set: { 'dispatch.status': 'sending', 'dispatch.server': c.server._id } },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      candidates.unshift(c);
      continue;
    }

    try {
      const { data } = await serverApi.link(c.server, claimed.link);
      const updated = await Order.findByIdAndUpdate(
        claimed._id,
        {
          $set: {
            'dispatch.status': 'sent',
            'dispatch.sentAt': new Date(),
            'dispatch.jobId': serverApi.jobIdOf(data),
            'dispatch.response': (typeof data === 'string' ? data : JSON.stringify(data ?? '')).slice(0, 2000),
            'dispatch.lastError': '',
          },
        },
        { returnDocument: 'after' }
      );
      remainingCache.delete(sid);
      log(`order ${claimed.code || claimed._id} -> ${c.server.name}${updated?.dispatch?.jobId ? ` (job ${updated.dispatch.jobId})` : ''}`);
      notify(claimed);
    } catch (err) {
      // Gagal: kembalikan ke antrean, server ini istirahat sebentar, coba server lain
      await Order.updateOne(
        { _id: claimed._id },
        {
          $set: { 'dispatch.status': 'queued', 'dispatch.server': null, 'dispatch.lastError': `${c.server.name}: ${err.message}`.slice(0, 500) },
          $inc: { 'dispatch.attempts': 1 },
        }
      );
      cooldown.set(sid, { until: Date.now() + COOLDOWN_MS, error: err.message });
      log(`gagal kirim order ${claimed.code || claimed._id} ke ${c.server.name}: ${err.message}`);
      notify(claimed);
    }
  }
}

// Satu putaran dalam satu waktu; permintaan selama berjalan digabung jadi satu putaran berikutnya
let running = false;
let again = false;
async function run() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await cycle();
    } while (again);
  } catch (err) {
    log('error:', err.message);
  } finally {
    running = false;
  }
}

let kickTimer = null;
function kick() {
  clearTimeout(kickTimer);
  kickTimer = setTimeout(run, 300);
}

let started = false;
async function start() {
  if (started) return;
  started = true;
  // Pengiriman yang terputus saat aplikasi mati: antrekan lagi
  const { modifiedCount } = await Order.updateMany({ 'dispatch.status': 'sending' }, { $set: { 'dispatch.status': 'queued', 'dispatch.server': null } });
  if (modifiedCount) log(`${modifiedCount} order yang sedang dikirim saat aplikasi berhenti diantrekan ulang`);
  subscribe(({ channel, payload }) => {
    if (channel === 'order' && payload?.type !== 'dispatch') kick();
  });
  setInterval(run, INTERVAL_MS).unref?.();
  kick();
}

// Info untuk menu Server: antrean, order yang dipegang tiap server, remaining terakhir, cooldown
async function overview() {
  const [queuedCount, holding] = await Promise.all([
    Order.countDocuments({ 'dispatch.status': 'queued', status: { $in: ACTIVE } }),
    Order.find({ 'dispatch.status': { $in: ['sending', 'sent'] }, status: { $in: ACTIVE } }).select('code clicks target status dispatch'),
  ]);
  const byServer = {};
  holding.forEach((o) => {
    byServer[String(o.dispatch.server)] = {
      id: String(o._id),
      code: o.code,
      clicks: o.clicks,
      target: o.target,
      status: o.status,
      dispatchStatus: o.dispatch.status,
      jobId: o.dispatch.jobId,
      sentAt: o.dispatch.sentAt,
    };
  });
  const cool = {};
  cooldown.forEach((v, k) => { if (v.until > Date.now()) cool[k] = v.error; });
  return { queuedCount, byServer, cooldown: cool };
}

module.exports = { start, kick, queue, queueSet, overview, remainingOf };
