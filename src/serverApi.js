// Klien untuk server API di menu Settings.
// Semua request dikirim dari server aplikasi (bukan browser), jadi API key tidak pernah sampai ke browser.
//   GET <apiUrl>/api/status
//   GET <apiUrl>/api/remaining[?list=0][&tag=Farm]
//   GET <apiUrl>/api/jobs
//   GET <apiUrl>/api/jobs/:id
//   GET <apiUrl>/api/candy/totals  -> total candy semua akun yang terhubung (menu Popularity)
//   POST <apiUrl>/api/candy  {name, amount, itemId, leaveCurrent?, leaveAfter?}  -> kirim candy (menu Popularity):
//        launcher baru menjawab 202 {accepted, last: {id}} langsung dan mengirim di latar belakang
//   GET <apiUrl>/api/candy/status?id=<id>  -> progres / hasil pengiriman candy itu
//   POST <apiUrl>/api/candy/cancel  {id}  -> hentikan pengiriman candy itu; hasil akhirnya tetap dibaca dari status
//   POST <apiUrl>/api/link  {"url": "<link order>", "count": <jumlah yang dibutuhkan>}  -> kirim order ke server
const http = require('http');
const https = require('https');

const TIMEOUT_MS = Math.max(1000, parseInt(process.env.SERVER_API_TIMEOUT_MS, 10) || 10000);
const MAX_BYTES = 5 * 1024 * 1024;
const CANDY_TIMEOUT_MS = 60 * 60 * 1000; // pengiriman candy baru dijawab setelah selesai

class ServerApiError extends Error {
  constructor(message, status = 502, httpStatus = null) {
    super(message);
    this.name = 'ServerApiError';
    this.status = status;
    this.httpStatus = httpStatus; // status HTTP dari server API (null = tidak ada balasan)
  }
}

// Pesan error dari isi respons (jika server mengirim JSON berisi error/message/detail)
function bodyMessage(data) {
  if (!data || typeof data !== 'object') return typeof data === 'string' ? data.slice(0, 200) : '';
  const m = data.error || data.message || data.detail || data.msg;
  return typeof m === 'string' ? m.slice(0, 200) : '';
}

function networkMessage(err) {
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return `Server did not respond within ${TIMEOUT_MS / 1000} seconds.`;
  const code = err.cause?.code || err.code;
  const known = {
    ECONNREFUSED: 'Connection refused (server down or wrong port).',
    ENOTFOUND: 'Host not found (check the URL).',
    EAI_AGAIN: 'Host not found (DNS failed).',
    ECONNRESET: 'Connection reset by the server.',
    EHOSTUNREACH: 'Host unreachable.',
    ETIMEDOUT: 'Connection timed out.',
    CERT_HAS_EXPIRED: 'The server\'s HTTPS certificate has expired.',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'The server\'s HTTPS certificate is self-signed.',
  };
  return known[code] || `Failed to contact the server: ${err.cause?.message || err.message}`;
}

// Isi balasan server; melempar ServerApiError jika status HTTP-nya error
function parseReply(path, status, text) {
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* bukan JSON: kembalikan teks apa adanya */
  }
  if (status >= 400) {
    const detail = bodyMessage(data).replace(/\.+$/, '');
    if (status === 401 || status === 403) throw new ServerApiError(`API key rejected (HTTP ${status})${detail ? `: ${detail}` : ''}.`, 502, status);
    if (status === 404) throw new ServerApiError(`${path}: not found (HTTP 404)${detail ? `: ${detail}` : ''}.`, 502, status);
    throw new ServerApiError(`Server replied HTTP ${status}${detail ? `: ${detail}` : ''}.`, 502, status);
  }
  return data;
}

/**
 * Panggil endpoint API. `server` harus memuat apiUrl dan apiKey. `body` (opsional) dikirim sebagai JSON.
 * Mengembalikan { data, latencyMs }; melempar ServerApiError jika gagal.
 */
async function call(server, path, query = {}, { method = 'GET', body } = {}) {
  const url = new URL(`${server.apiUrl}${path}`);
  Object.entries(query).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  });

  const t0 = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'X-API-Key': server.apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // Jangan ikuti redirect: header X-API-Key bisa ikut terkirim ke host lain
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new ServerApiError(networkMessage(err));
  }
  const latencyMs = Date.now() - t0;

  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get('location');
    throw new ServerApiError(`Server redirected to ${to || 'another address'} (HTTP ${res.status}): update the server URL.`);
  }

  const size = Number(res.headers.get('content-length'));
  if (size > MAX_BYTES) throw new ServerApiError('Server response is too large.');
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new ServerApiError('Server response is too large.');

  return { data: parseReply(path, res.status, text), latencyMs };
}

/**
 * Kirim candy: POST /api/candy. Launcher baru langsung menjawab 202 {accepted: true, last: {id}} (hasilnya dibaca lewat
 * candyStatus); launcher lama baru menjawab setelah pengiriman selesai, dengan hasilnya.
 * Memakai http(s) langsung karena fetch bawaan Node memutus setelah 5 menit tanpa balasan (launcher lama).
 * Jika gagal, error.notSent = true berarti pasti belum ada yang terkirim (tidak tersambung, atau ditolak server).
 */
function candySend(server, payload) {
  const path = '/api/candy';
  const url = new URL(`${server.apiUrl}${path}`);
  const secure = url.protocol === 'https:';
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    let connected = false;
    // temporary = pasti tidak terkirim dan hanya perlu ditunggu (server mati / sedang mengirim yang lain)
    const fail = (message, notSent, temporary = false) => reject(Object.assign(new ServerApiError(message), { notSent, temporary }));
    const lost = (err) => fail(connected ? 'The connection to the server was lost while sending.' : networkMessage(err), !connected, !connected);
    const req = (secure ? https : http).request(url, {
      method: 'POST',
      agent: false, // koneksi baru, supaya "connected" bisa dipercaya
      headers: { 'X-API-Key': server.apiKey, Accept: 'application/json', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (text.length <= MAX_BYTES) text += c; });
      res.on('error', lost);
      res.on('end', () => {
        const status = res.statusCode;
        // 3xx/4xx = permintaan ditolak sebelum mengirim; 5xx bisa terjadi di tengah pengiriman
        if (status >= 300 && status < 400) return fail(`Server redirected (HTTP ${status}): update the server URL.`, true);
        try {
          resolve(parseReply(path, status, text));
        } catch (err) {
          fail(err.message, status < 500 && status !== 408, status === 409);
        }
      });
    });
    req.on('socket', (socket) => {
      socket.setKeepAlive(true, 30000);
      socket.once(secure ? 'secureConnect' : 'connect', () => { connected = true; clearTimeout(connectTimer); });
    });
    req.on('error', lost);
    const connectTimer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), TIMEOUT_MS);
    const timer = setTimeout(() => req.destroy(new Error('timeout')), CANDY_TIMEOUT_MS);
    req.on('close', () => { clearTimeout(connectTimer); clearTimeout(timer); });
    req.end(body);
  });
}

const api = {
  status: (server) => call(server, '/api/status'),
  remaining: (server, { list, tag } = {}) => call(server, '/api/remaining', { list, tag }),
  jobs: (server) => call(server, '/api/jobs'),
  job: (server, id) => call(server, `/api/jobs/${encodeURIComponent(id)}`),
  candyTotals: (server) => call(server, '/api/candy/totals'),
  candyStatus: (server, id) => call(server, '/api/candy/status', { id }),
  candyCancel: (server, id) => call(server, '/api/candy/cancel', {}, { method: 'POST', body: { id } }),
  link: (server, url, count) => call(server, '/api/link', {}, { method: 'POST', body: count > 0 ? { url, count } : { url } }),
};

/**
 * Ambil angka remaining dari respons /api/remaining?list=0 (bentuknya bebas):
 * - angka langsung -> angka itu
 * - objek dengan key remaining/total/count/left/available (angka) -> nilai itu
 * - objek berisi angka per tag, mis. {"Farm":40,"Main":12} -> dijumlah (52)
 * - array -> jumlah item
 * Mengembalikan null jika tidak ada angka yang bisa dibaca.
 */
function remainingCount(data, depth = 0) {
  if (typeof data === 'number' && Number.isFinite(data)) return data;
  if (typeof data === 'string' && data.trim() !== '' && Number.isFinite(Number(data))) return Number(data);
  if (Array.isArray(data)) return data.length;
  if (!data || typeof data !== 'object' || depth > 2) return null;
  for (const k of ['remaining', 'total', 'count', 'left', 'available']) {
    const v = remainingCount(data[k], depth + 1);
    if (typeof data[k] !== 'object' && v !== null) return v;
  }
  for (const k of ['counts', 'tags', 'data', 'remaining']) {
    if (data[k] && typeof data[k] === 'object') {
      const v = remainingCount(data[k], depth + 1);
      if (v !== null) return v;
    }
  }
  const nums = Object.values(data).filter((v) => typeof v === 'number' && Number.isFinite(v));
  return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
}

/**
 * Jumlah yang sedang diproses server (mis. "inProgress": 0 di /api/remaining atau /api/status).
 * Mencari key inProgress/in_progress/running/active/busy/processing di level atas atau di dalam "accounts"/"jobs".
 * Boolean dianggap 1/0. Mengembalikan null jika tidak ada.
 */
function inProgressCount(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const KEYS = ['inProgress', 'in_progress', 'running', 'active', 'busy', 'processing'];
  for (const obj of [data, data.accounts, data.jobs]) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    for (const k of KEYS) {
      const v = obj[k];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'boolean') return v ? 1 : 0;
    }
  }
  return null;
}

/**
 * Baca balasan GET /api/candy/totals:
 *   {"ok": true, "connectedAccounts": 3, "totals": {"candyCane": 18, "winterGiftBox": 7}}
 * Melempar ServerApiError jika "ok" false atau angkanya tidak ada (supaya tidak tampil sebagai 0).
 */
function parseCandyTotals(data) {
  if (data && data.ok === false) throw new ServerApiError(bodyMessage(data) || 'Server could not read the candy totals.');
  const out = {
    candyCane: data?.totals?.candyCane,
    winterGiftBox: data?.totals?.winterGiftBox,
    connectedAccounts: data?.connectedAccounts,
  };
  if (!Object.values(out).every(Number.isFinite)) throw new ServerApiError('Unexpected response from /api/candy/totals.');
  return out;
}

// ID job dari balasan POST /api/link (jika ada)
function jobIdOf(data) {
  if (!data || typeof data !== 'object') return '';
  const v = data.id ?? data.jobId ?? data.job_id ?? data.job?.id ?? data.job;
  return v === undefined || v === null || typeof v === 'object' ? '' : String(v).slice(0, 100);
}

/**
 * Status satu job dari balasan GET /api/jobs/:id (bentuknya bebas):
 * - field status/state/phase/result (di level atas atau di dalam "job"/"data") berisi teks seperti
 *   running/queued/pending -> 'running', done/completed/finished/failed/cancelled -> 'finished'
 * - atau boolean done/finished/completed (true -> 'finished') / running/active/busy (true -> 'running')
 * Mengembalikan null jika tidak bisa dipastikan. ("ok"/"success" tidak dipakai: sering berarti request-nya berhasil.)
 */
const FINISHED_WORDS = /^(done|complete|completed|finish|finished|succeeded|failed|failure|fail|error|errored|cancel|cancelled|canceled|stopped|stop|ended|end|aborted|killed|timeout|timed_out|expired|exited|closed)$/;
const RUNNING_WORDS = /^(running|run|queued|queue|pending|waiting|wait|processing|process|in_progress|inprogress|started|start|active|busy|playing|working|created|new|scheduled|retrying)$/;
function jobState(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  for (const obj of [data.job, data.data, data]) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    for (const k of ['status', 'state', 'phase', 'result']) {
      const v = typeof obj[k] === 'string' ? obj[k].trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
      if (FINISHED_WORDS.test(v)) return 'finished';
      if (RUNNING_WORDS.test(v)) return 'running';
    }
    for (const k of ['done', 'finished', 'completed', 'isDone', 'isFinished']) if (obj[k] === true) return 'finished';
    for (const k of ['running', 'active', 'busy', 'inProgress', 'isRunning']) if (obj[k] === true) return 'running';
    for (const k of ['done', 'finished', 'completed']) if (obj[k] === false) return 'running';
  }
  return null;
}

module.exports = { ...api, call, candySend, parseCandyTotals, remainingCount, inProgressCount, jobIdOf, jobState, ServerApiError, TIMEOUT_MS };
