// Pengiriman order otomatis ke server API (menu Server).
// Order baru masuk antrean (dispatch.status = queued). Dispatcher mengirimnya dengan
// POST <apiUrl>/api/link {"url": link, "count": target - progres} (jumlah yang masih dibutuhkan order) ke server yang:
//   - mengaktifkan "Terima order otomatis",
//   - tidak sedang memproses order: tidak memegang job yang masih berjalan, dan inProgress dari server = 0,
//   - jumlah remaining terbaca dari GET /api/remaining?list=0; remaining terbanyak didahulukan. Remaining 0 tetap dikirimi
//     order (server dengan remaining > 0 tetap didahulukan).
//
// Satu order satu job: order dikirim sekali, lalu dipegang server itu sampai job-nya BENAR-BENAR selesai.
// Tidak ada pengiriman ulang otomatis (job ke-2) walau order belum mencapai target. Job dianggap masih berjalan selama:
//   - baru dikirim (< GRACE_MS), atau server melaporkan inProgress > 0, atau
//   - GET /api/jobs/:id melaporkan job masih berjalan (running/queued/pending/...), atau
//   - status job tidak terbaca dan server belum diam terus-menerus selama IDLE_DONE_MS (progres order yang bertambah
//     lewat webhook mengulang hitungan diam).
// Jika /api/jobs/:id melaporkan job selesai (done/completed/failed/...), job dianggap selesai setelah server terlihat diam
// selama IDLE_CONFIRM_MS. Jika server tidak melaporkan inProgress dan status job tidak terbaca, server dianggap sibuk
// sampai order Selesai/Dibatalkan/dihapus.
// Job selesai tapi order belum mencapai target: order ditandai "Job selesai" (dispatch.status = done) dan server dilepas.
// Job baru hanya dikirim jika diminta (Kirim ulang dari admin, atau user lapor kurang); permintaan selama job masih
// berjalan disimpan (dispatch.resend) dan baru dikirim setelah job itu benar-benar selesai.
//
// Pencegahan proses ganda (satu server hanya memproses satu job):
//   - sebelum mengirim, remaining server dicek ulang tanpa cache dan harus inProgress = 0 (atau tidak dilaporkan);
//   - server yang baru dikirimi job (< GRACE_MS) tetap dianggap sibuk walau ordernya sudah Selesai/Dibatalkan/dihapus;
//   - "Kirim ulang" pada order yang sedang dipegang server tidak melepasnya: order dikirim lagi setelah job selesai.
//
// Satu order satu server: setelah pertama kali berhasil dikirim, order terikat ke server itu (dispatch.assignedServer).
// Job berikutnya hanya dikirim ke server yang sama; jika server itu sibuk/offline, order menunggu.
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
// Status job tidak terbaca: server harus diam terus-menerus selama ini sebelum job dianggap selesai
const IDLE_DONE_MS = Math.max(30, parseInt(process.env.DISPATCH_IDLE_DONE_SECONDS, 10) || 300) * 1000;
const IDLE_CONFIRM_MS = 15 * 1000; // /api/jobs/:id bilang selesai: server harus terlihat diam selama ini
const HELD = ['sending', 'sent'];
const log = (...a) => console.log('[dispatch]', ...a);

const remainingCache = new Map(); // serverId -> { count, inProgress, error, until }
const cooldown = new Map(); // serverId -> { until, error }
const lastSend = new Map(); // serverId -> waktu job terakhir dikirim (tetap ada walau order selesai/dihapus)
const idleSince = new Map(); // orderId -> { at, clicks }: pertama kali server pemegangnya terlihat diam, dan progres saat itu

const notify = (order) => publish('order', { type: 'dispatch', order: { id: String(order._id), user: String(order.user?._id || order.user) } });

// Antrekan order untuk dikirim (order baru, laporan kurang, atau "Kirim ke server" dari admin)
function queueSet() {
  return {
    dispatch: {
      status: 'queued', server: null, assignedServer: null, queuedAt: new Date(), sentAt: null, jobId: '', response: '',
      attempts: 0, lastError: '', sends: 0, clicksAtSend: 0, idleJobs: 0, resend: false,
    },
  };
}

async function queue(orderId) {
  const current = await Order.findOne({ _id: orderId, status: { $in: ACTIVE } });
  if (!current) return null;

  // Order ini masih dipegang server: jangan dilepas (job bisa saja masih berjalan walau server sesaat terlihat diam,
  // lalu terproses dobel). Cukup tandai minta kirim ulang; reviewHeld mengirimnya setelah job benar-benar selesai.
  if (HELD.includes(current.dispatch?.status)) {
    const held = await Order.findOneAndUpdate(
      { _id: current._id, status: { $in: ACTIVE }, 'dispatch.status': { $in: HELD } },
      { $set: { 'dispatch.resend': true, 'dispatch.lastError': '' } },
      { returnDocument: 'after' }
    );
    if (held) {
      log(`order ${held.code || held._id} is still held by a server, a new job will be sent once the running job has fully finished (${held.clicks || 0}/${held.target})`);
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
    log(`order ${order.code || order._id} queued (${order.clicks || 0}/${order.target})`);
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

// Jumlah yang masih dibutuhkan order (dikirim sebagai "count" ke /api/link), minimal 1
function needOf(order) {
  return Math.max(1, (order.target || Order.DEFAULT_TARGET) - (order.clicks || 0));
}

// Status job di server dari GET /api/jobs/:id: 'running' | 'finished' | null (tidak terbaca)
async function jobStateOf(server, jobId) {
  if (!jobId) return null;
  try {
    const { data } = await serverApi.job(server, jobId);
    return serverApi.jobState(data);
  } catch {
    return null;
  }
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
      error: count === null ? 'Could not read the remaining count from /api/remaining?list=0.' : '',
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
 * Periksa order yang sedang dipegang server. Order tetap dipegang selama job-nya masih berjalan. Job yang benar-benar
 * selesai: kirim job baru hanya jika diminta (dispatch.resend), selain itu tandai "Job selesai" dan lepas servernya.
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
      await requeue(order, 'Target server was deleted.', { release: true });
      log(`job ${order.dispatch.jobId || '-'} order ${order.code || order._id}: target server deleted (${order.clicks || 0}/${order.target}), sending to another server`);
      continue;
    }
    if (order.dispatch.status === 'sending' || age < GRACE_MS) {
      busy.add(sid);
      if (age < GRACE_MS) wakeIn(GRACE_MS - age + 500); // cek lagi tepat setelah masa tunggu habis
      continue;
    }
    // Dibaca langsung dari server (tanpa cache): angka lama bisa membuat job dianggap selesai/berjalan padahal tidak
    const r = await remainingOf(server, { fresh: true });
    if (r.unreachable || r.inProgress > 0) {
      // Masih berjalan, atau tidak bisa dipastikan: biarkan server memegang order ini
      idleSince.delete(oid);
      busy.add(sid);
      continue;
    }
    const state = await jobStateOf(server, order.dispatch.jobId);
    if (state === 'running' || (r.inProgress === null && state !== 'finished')) {
      idleSince.delete(oid);
      busy.add(sid);
      continue;
    }
    // Diam sesaat (mis. jeda antar game) belum tentu selesai: server harus diam terus-menerus. Progres yang bertambah
    // (hasil game masuk lewat webhook) berarti job masih jalan, hitungan diam diulang.
    const need = state === 'finished' ? IDLE_CONFIRM_MS : IDLE_DONE_MS;
    const clicks = order.clicks || 0;
    const idle = idleSince.get(oid);
    if (!idle || idle.clicks !== clicks) idleSince.set(oid, { at: Date.now(), clicks });
    const idleFor = Date.now() - idleSince.get(oid).at;
    if (idleFor < need) {
      busy.add(sid);
      wakeIn(need - idleFor + 500);
      continue;
    }
    idleSince.delete(oid);

    // Job benar-benar selesai, order belum mencapai target
    const how = state === 'finished' ? 'per /api/jobs' : `server idle for ${Math.round(need / 60000)} min`;
    if (order.dispatch.resend) {
      await requeue(order, '');
      log(`job ${order.dispatch.jobId || '-'} order ${order.code || order._id} finished on ${server.name} (${how}, ${clicks}/${order.target}), sending a new job as requested`);
    } else {
      await Order.updateOne(
        { _id: order._id, 'dispatch.status': 'sent', 'dispatch.resend': { $ne: true } },
        {
          $set: {
            'dispatch.status': 'done',
            'dispatch.lastError': `Job${order.dispatch.jobId ? ` ${order.dispatch.jobId}` : ''} finished on ${server.name} with progress ${clicks}/${order.target}. Click Resend to send a new job.`,
          },
        }
      );
      log(`job ${order.dispatch.jobId || '-'} order ${order.code || order._id} finished on ${server.name} (${how}, ${clicks}/${order.target}), not resent automatically`);
      notify(order);
    }
  }
  return busy;
}

// Kembalikan order ke antrean (urutan antrean lama tetap, jadi didahulukan). Server tetapnya dipertahankan,
// kecuali release (server dihapus).
async function requeue(order, lastError, { release = false } = {}) {
  await Order.updateOne(
    { _id: order._id, 'dispatch.status': order.dispatch.status },
    {
      $set: {
        'dispatch.status': 'queued',
        'dispatch.server': null,
        'dispatch.assignedServer': release ? null : assignedOf(order),
        'dispatch.lastError': lastError,
        'dispatch.resend': false,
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
  // Server yang sedang memproses job lain (inProgress > 0) atau remaining-nya tidak terbaca tidak dikirimi order.
  // Remaining 0 tetap dikirimi; remaining terbanyak didahulukan.
  const candidates = checked.filter((c) => c.count !== null && !(c.inProgress > 0)).sort((a, b) => b.count - a.count);

  for (const order of queued) {
    if (!candidates.length) break;
    let assigned = String(order.dispatch.assignedServer || '');
    if (assigned && !serversById.has(assigned)) {
      // Server tetapnya sudah dihapus: boleh ke server lain
      await Order.updateOne({ _id: order._id, 'dispatch.status': 'queued' }, { $set: { 'dispatch.assignedServer': null } });
      log(`order ${order.code || order._id}: its assigned server was deleted, may be sent to another server`);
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
      const count = needOf(claimed);
      const { data } = await serverApi.link(c.server, claimed.link, count);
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
      log(`order ${claimed.code || claimed._id} -> ${c.server.name}${updated?.dispatch?.jobId ? ` (job ${updated.dispatch.jobId})` : ''}, count ${count}, send #${updated?.dispatch?.sends || 1}, progress ${claimed.clicks || 0}/${claimed.target}`);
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
      log(`failed to send order ${claimed.code || claimed._id} to ${c.server.name}: ${err.message}`);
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
  if (modifiedCount) log(`${modifiedCount} orders that were being sent when the app stopped have been requeued`);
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
    Order.countDocuments({ 'dispatch.status': { $in: ['stalled', 'done'] }, status: { $in: ACTIVE } }),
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
      resend: Boolean(o.dispatch.resend),
      sentAt: o.dispatch.sentAt,
    };
  });
  const cool = {};
  cooldown.forEach((v, k) => { if (v.until > Date.now()) cool[k] = v.error; });
  return { queuedCount, stalledCount, byServer, cooldown: cool };
}

module.exports = { start, kick, queue, queueSet, overview, remainingOf };
