// Pengiriman order otomatis ke server API (menu Server).
// Order baru masuk antrean (dispatch.status = queued). Dispatcher mengirimnya dengan POST <apiUrl>/api/link {"url": link}
// ke server yang:
//   - mengaktifkan "Terima order otomatis",
//   - tidak sedang memproses order: tidak memegang job yang masih berjalan, dan inProgress dari server = 0,
//   - punya remaining > 0 (GET /api/remaining?list=0); remaining terbanyak didahulukan.
//
// Job dianggap masih berjalan selama: baru dikirim (< GRACE_MS), atau server melaporkan inProgress > 0.
// Jika server sudah diam (inProgress 0) tapi order belum mencapai target, job dianggap selesai dan order
// dikirim lagi sebagai job baru (ke server mana pun yang kosong). Jika MAX_IDLE_JOBS job berturut-turut selesai
// tanpa menambah progres, pengiriman ulang dihentikan (dispatch.status = stalled) agar tidak berputar terus.
// Jika server tidak melaporkan inProgress, server dianggap sibuk sampai order Selesai/Dibatalkan/dihapus.
//
// Pencegahan proses ganda (satu server hanya memproses satu job):
//   - sebelum mengirim, remaining server dicek ulang tanpa cache dan harus inProgress = 0 (atau tidak dilaporkan);
//   - server yang baru dikirimi job (< GRACE_MS) tetap dianggap sibuk walau ordernya sudah Selesai/Dibatalkan/dihapus;
//   - job baru dianggap selesai hanya jika server terlihat diam dua kali berturut-turut, berjarak >= IDLE_CONFIRM_MS;
//   - "Kirim ke server" pada order yang sedang dipegang server tidak melepasnya: order dikirim lagi setelah job berjalan selesai.
//
// Satu order satu server: setelah pertama kali berhasil dikirim, order terikat ke server itu (dispatch.assignedServer).
// Job berikutnya hanya dikirim ke server yang sama; jika server itu sibuk/offline/remaining habis, order menunggu.
// Ikatan dilepas hanya jika server tersebut dihapus.
//
// Dispatcher berjalan saat ada perubahan order (event realtime), saat server ditambah/diubah, dan tiap 30 detik.
const Order = require('./models/Order');
const Server = require('./models/Server');
const serverApi = require('./serverApi');
const { publish, subscribe } = require('./realtime');

const ACTIVE = ['pending', 'processing'];
const INTERVAL_MS = 30 * 1000;
const REMAINING_TTL_MS = 15 * 1000; // hasil cek remaining dipakai ulang selama ini
const COOLDOWN_MS = 60 * 1000; // server yang gagal dihubungi dilewati selama ini
const GRACE_MS = Math.max(1, parseInt(process.env.DISPATCH_GRACE_SECONDS, 10) || 90) * 1000; // job baru dianggap berjalan selama ini
const MAX_IDLE_JOBS = Math.max(1, parseInt(process.env.DISPATCH_MAX_IDLE_JOBS, 10) || 3);
const IDLE_CONFIRM_MS = 15 * 1000; // server harus terlihat diam selama ini sebelum job dianggap selesai
const HELD = ['sending', 'sent'];
const log = (...a) => console.log('[dispatch]', ...a);

const remainingCache = new Map(); // serverId -> { count, inProgress, error, until }
const cooldown = new Map(); // serverId -> { until, error }
const lastSend = new Map(); // serverId -> waktu job terakhir dikirim (tetap ada walau order selesai/dihapus)
const idleSince = new Map(); // orderId -> pertama kali server pemegangnya terlihat diam

const notify = (order) => publish('order', { type: 'dispatch', order: { id: String(order._id), user: String(order.user?._id || order.user) } });

// Antrekan order untuk dikirim (order baru, laporan kurang, atau "Kirim ke server" dari admin)
function queueSet() {
  return {
    dispatch: {
      status: 'queued', server: null, assignedServer: null, queuedAt: new Date(), sentAt: null, jobId: '', response: '',
      attempts: 0, lastError: '', sends: 0, clicksAtSend: 0, idleJobs: 0,
    },
  };
}

async function queue(orderId) {
  const current = await Order.findOne({ _id: orderId, status: { $in: ACTIVE } });
  if (!current) return null;

  // Job order ini masih berjalan di server (baru dikirim, atau server melaporkan inProgress > 0): jangan dilepas,
  // bisa terproses dobel. Cukup reset hitungan job tanpa progres; reviewHeld mengirimnya lagi setelah job selesai.
  if (HELD.includes(current.dispatch?.status) && (await jobRunning(current))) {
    const held = await Order.findOneAndUpdate(
      { _id: current._id, status: { $in: ACTIVE }, 'dispatch.status': { $in: HELD } },
      { $set: { 'dispatch.idleJobs': 0, 'dispatch.lastError': '' } },
      { returnDocument: 'after' }
    );
    if (held) {
      log(`order ${held.code || held._id} masih diproses server, dikirim lagi setelah job berjalan selesai (${held.clicks || 0}/${held.target})`);
      notify(held);
      kick();
      return held;
    }
  }

  // Server tetap order ini (jika pernah dikirim) dipertahankan
  const set = queueSet();
  set.dispatch.assignedServer = assignedOf(current);
  const order = await Order.findOneAndUpdate(
    { _id: current._id, status: { $in: ACTIVE }, 'dispatch.status': { $ne: 'sending' } },
    { $set: set },
    { returnDocument: 'after' }
  );
  if (order) {
    idleSince.delete(String(order._id));
    log(`order ${order.code || order._id} diantrekan (${order.clicks || 0}/${order.target})`);
    notify(order);
    kick();
  }
  return order || current;
}

// Server tetap order: assignedServer, atau (order lama sebelum fitur ini) server terakhir yang dikirimi
function assignedOf(order) {
  const d = order.dispatch || {};
  return d.assignedServer || ((d.sends || 0) > 0 && d.server) || null;
}

// Apakah job order yang dipegang server masih berjalan
async function jobRunning(order) {
  if (order.dispatch.status === 'sending') return true;
  if (Date.now() - new Date(order.dispatch.sentAt || 0).getTime() < GRACE_MS) return true;
  const server = await Server.findById(order.dispatch.server).select('+apiKey');
  if (!server) return false;
  const r = await remainingOf(server, { fresh: true });
  return r.inProgress > 0;
}

async function remainingOf(server, { fresh = false } = {}) {
  const id = String(server._id);
  const hit = remainingCache.get(id);
  if (!fresh && hit && hit.until > Date.now()) return hit;
  let entry;
  try {
    const { data } = await serverApi.remaining(server, { list: 0 });
    const count = serverApi.remainingCount(data);
    entry = {
      count,
      inProgress: serverApi.inProgressCount(data),
      error: count === null ? 'Jumlah remaining tidak terbaca dari /api/remaining?list=0.' : '',
    };
  } catch (err) {
    entry = { count: null, inProgress: null, error: err.message, unreachable: true };
  }
  entry.until = Date.now() + REMAINING_TTL_MS;
  remainingCache.set(id, entry);
  return entry;
}

const coolingDown = (id) => (cooldown.get(id)?.until || 0) > Date.now();
const recentlySent = (id) => Date.now() - (lastSend.get(id) || 0) < GRACE_MS;

/**
 * Periksa order yang sedang dipegang server. Job yang sudah selesai di server (server diam) tapi ordernya belum
 * mencapai target: antrekan lagi, atau tandai macet jika sudah beberapa job tanpa progres.
 * Mengembalikan Set id server yang masih sibuk.
 */
async function reviewHeld(serversById) {
  const held = await Order.find({ 'dispatch.status': { $in: HELD }, status: { $in: ACTIVE } });
  const busy = new Set();
  const heldIds = new Set(held.map((o) => String(o._id)));
  idleSince.forEach((_, id) => { if (!heldIds.has(id)) idleSince.delete(id); });
  for (const order of held) {
    const oid = String(order._id);
    const sid = String(order.dispatch.server || '');
    const server = serversById.get(sid);
    const age = Date.now() - new Date(order.dispatch.sentAt || 0).getTime();

    if (!server) {
      // Server sudah dihapus: antrekan lagi ke server lain
      await requeue(order, 'Server tujuan dihapus.', { release: true });
      log(`job ${order.dispatch.jobId || '-'} order ${order.code || order._id}: server tujuan dihapus (${order.clicks || 0}/${order.target}), kirim ke server lain`);
      continue;
    }
    if (order.dispatch.status === 'sending' || age < GRACE_MS) {
      busy.add(sid);
      if (age < GRACE_MS) wakeIn(GRACE_MS - age + 500); // cek lagi tepat setelah masa tunggu habis
      continue;
    }
    // Dibaca langsung dari server (tanpa cache): angka lama bisa membuat job dianggap selesai/berjalan padahal tidak
    const r = await remainingOf(server, { fresh: true });
    if (r.unreachable || r.inProgress === null || r.inProgress > 0) {
      // Masih berjalan, atau tidak bisa dipastikan: biarkan server memegang order ini
      idleSince.delete(oid);
      busy.add(sid);
      continue;
    }
    // Diam sesaat (mis. jeda antar langkah job) belum tentu selesai: tunggu konfirmasi pengecekan berikutnya
    if (!idleSince.has(oid)) idleSince.set(oid, Date.now());
    if (Date.now() - idleSince.get(oid) < IDLE_CONFIRM_MS) {
      busy.add(sid);
      wakeIn(IDLE_CONFIRM_MS - (Date.now() - idleSince.get(oid)) + 500);
      continue;
    }
    idleSince.delete(oid);

    // Server diam: job selesai, order belum mencapai target
    const progressed = (order.clicks || 0) > (order.dispatch.clicksAtSend || 0);
    const idleJobs = progressed ? 0 : (order.dispatch.idleJobs || 0) + 1;
    if (idleJobs >= MAX_IDLE_JOBS) {
      await Order.updateOne(
        { _id: order._id, 'dispatch.status': 'sent' },
        {
          $set: {
            'dispatch.status': 'stalled',
            'dispatch.idleJobs': idleJobs,
            'dispatch.lastError': `${idleJobs} job di ${server.name} selesai tanpa menambah progres (${order.clicks || 0}/${order.target}). Cek server lalu klik Kirim ulang.`,
          },
        }
      );
      log(`order ${order.code || order._id} macet: ${idleJobs} job tanpa progres di ${server.name}`);
      notify(order);
    } else {
      await requeue(order, '', { idleJobs });
      log(`job ${order.dispatch.jobId || '-'} order ${order.code || order._id} selesai di ${server.name} (${order.clicks || 0}/${order.target}), kirim job baru`);
    }
  }
  return busy;
}

// Kembalikan order ke antrean (urutan antrean lama tetap, jadi didahulukan). Server tetapnya dipertahankan,
// kecuali release (server dihapus).
async function requeue(order, lastError, { idleJobs, release = false } = {}) {
  await Order.updateOne(
    { _id: order._id, 'dispatch.status': order.dispatch.status },
    {
      $set: {
        'dispatch.status': 'queued',
        'dispatch.server': null,
        'dispatch.assignedServer': release ? null : assignedOf(order),
        'dispatch.lastError': lastError,
        ...(idleJobs !== undefined ? { 'dispatch.idleJobs': idleJobs } : {}),
      },
    }
  );
  notify(order);
}

async function cycle() {
  const servers = await Server.find().select('+apiKey');
  const serversById = new Map(servers.map((s) => [String(s._id), s]));
  const busy = await reviewHeld(serversById);

  const queued = await Order.find({ 'dispatch.status': 'queued', status: { $in: ACTIVE } }).sort({ 'dispatch.queuedAt': 1, createdAt: 1 }).limit(100);
  if (!queued.length) return;

  const free = servers.filter((s) => {
    const id = String(s._id);
    return s.autoDispatch !== false && !busy.has(id) && !coolingDown(id) && !recentlySent(id);
  });
  if (!free.length) return;

  // Cek ulang tanpa cache: server yang ternyata sudah memproses sesuatu tidak dikirimi job lagi
  const checked = await Promise.all(free.map(async (s) => ({ server: s, ...(await remainingOf(s, { fresh: true })) })));
  // Server yang sedang memproses job lain (inProgress > 0) tidak dikirimi order
  const candidates = checked.filter((c) => c.count > 0 && !(c.inProgress > 0)).sort((a, b) => b.count - a.count);

  for (const order of queued) {
    if (!candidates.length) break;
    let assigned = String(order.dispatch.assignedServer || '');
    if (assigned && !serversById.has(assigned)) {
      // Server tetapnya sudah dihapus: boleh ke server lain
      await Order.updateOne({ _id: order._id, 'dispatch.status': 'queued' }, { $set: { 'dispatch.assignedServer': null } });
      log(`order ${order.code || order._id}: server tetapnya dihapus, boleh dikirim ke server lain`);
      assigned = '';
    }
    let c;
    if (assigned) {
      // Hanya ke server tetapnya; jika server itu belum siap, order menunggu
      const i = candidates.findIndex((x) => String(x.server._id) === assigned);
      if (i < 0) continue;
      [c] = candidates.splice(i, 1);
    } else {
      c = candidates.shift();
    }
    const sid = String(c.server._id);

    // Klaim order (atomik) agar tidak terkirim dua kali
    const claimed = await Order.findOneAndUpdate(
      {
        _id: order._id, 'dispatch.status': 'queued', status: { $in: ACTIVE },
        'dispatch.assignedServer': assigned ? c.server._id : { $in: [null, c.server._id] },
      },
      { $set: { 'dispatch.status': 'sending', 'dispatch.server': c.server._id } },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      candidates.unshift(c);
      continue;
    }

    try {
      lastSend.set(sid, Date.now()); // dicatat sebelum request: job bisa saja sudah diterima walau balasannya gagal
      const { data } = await serverApi.link(c.server, claimed.link);
      const updated = await Order.findByIdAndUpdate(
        claimed._id,
        {
          $set: {
            'dispatch.status': 'sent',
            'dispatch.assignedServer': c.server._id,
            'dispatch.sentAt': new Date(),
            'dispatch.jobId': serverApi.jobIdOf(data),
            'dispatch.response': (typeof data === 'string' ? data : JSON.stringify(data ?? '')).slice(0, 2000),
            'dispatch.lastError': '',
            'dispatch.clicksAtSend': claimed.clicks || 0,
          },
          $inc: { 'dispatch.sends': 1 },
        },
        { returnDocument: 'after' }
      );
      remainingCache.delete(sid);
      log(`order ${claimed.code || claimed._id} -> ${c.server.name}${updated?.dispatch?.jobId ? ` (job ${updated.dispatch.jobId})` : ''}, kirim ke-${updated?.dispatch?.sends || 1}, progres ${claimed.clicks || 0}/${claimed.target}`);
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

// Jadwalkan satu putaran lagi dalam ms (satu timer saja; yang paling cepat dipakai)
let wakeTimer = null;
let wakeAt = 0;
function wakeIn(ms) {
  const at = Date.now() + Math.max(0, ms);
  if (wakeTimer && wakeAt <= at) return;
  clearTimeout(wakeTimer);
  wakeAt = at;
  wakeTimer = setTimeout(() => { wakeTimer = null; wakeAt = 0; kick(); }, at - Date.now());
  wakeTimer.unref?.();
}

let started = false;
async function start() {
  if (started) return;
  started = true;
  // Pengiriman yang terputus saat aplikasi mati: antrekan lagi
  const { modifiedCount } = await Order.updateMany({ 'dispatch.status': 'sending' }, { $set: { 'dispatch.status': 'queued', 'dispatch.server': null } });
  if (modifiedCount) log(`${modifiedCount} order yang sedang dikirim saat aplikasi berhenti diantrekan ulang`);
  // Job yang baru dikirim sebelum aplikasi restart: servernya tetap dianggap sibuk selama GRACE_MS
  const recent = await Order.find({ 'dispatch.sentAt': { $gte: new Date(Date.now() - GRACE_MS) } }).select('dispatch.server dispatch.sentAt');
  recent.forEach((o) => {
    const id = String(o.dispatch.server || '');
    const t = new Date(o.dispatch.sentAt).getTime();
    if (id && t > (lastSend.get(id) || 0)) lastSend.set(id, t);
  });
  subscribe(({ channel, payload }) => {
    if (channel === 'order' && payload?.type !== 'dispatch') kick();
  });
  setInterval(run, INTERVAL_MS).unref?.();
  kick();
}

// Info untuk menu Server: antrean, order yang dipegang tiap server, cooldown
async function overview() {
  const [queuedCount, stalledCount, holding] = await Promise.all([
    Order.countDocuments({ 'dispatch.status': 'queued', status: { $in: ACTIVE } }),
    Order.countDocuments({ 'dispatch.status': 'stalled', status: { $in: ACTIVE } }),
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
      sends: o.dispatch.sends || 0,
      sentAt: o.dispatch.sentAt,
    };
  });
  const cool = {};
  cooldown.forEach((v, k) => { if (v.until > Date.now()) cool[k] = v.error; });
  return { queuedCount, stalledCount, byServer, cooldown: cool };
}

module.exports = { start, kick, queue, queueSet, overview, remainingOf };
