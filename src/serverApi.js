// Klien untuk server API eksternal di menu Server.
// Semua request dikirim dari server aplikasi (bukan browser), jadi API key tidak pernah sampai ke browser.
//   GET <apiUrl>/api/status
//   GET <apiUrl>/api/remaining[?list=0][&tag=Farm]
//   GET <apiUrl>/api/jobs
//   GET <apiUrl>/api/jobs/:id
//   POST <apiUrl>/api/link  {"url": "<link order>", "count": <jumlah yang dibutuhkan>}  -> kirim order ke server
const TIMEOUT_MS = Math.max(1000, parseInt(process.env.SERVER_API_TIMEOUT_MS, 10) || 10000);
const MAX_BYTES = 5 * 1024 * 1024;

class ServerApiError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'ServerApiError';
    this.status = status;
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

  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* bukan JSON: kembalikan teks apa adanya */
  }

  if (!res.ok) {
    const detail = bodyMessage(data);
    if (res.status === 401 || res.status === 403) throw new ServerApiError(`API key rejected (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`);
    if (res.status === 404) throw new ServerApiError(`${path}: not found (HTTP 404)${detail ? `: ${detail}` : ''}.`);
    throw new ServerApiError(`Server replied HTTP ${res.status}${detail ? `: ${detail}` : ''}.`);
  }
  return { data, latencyMs };
}

const api = {
  status: (server) => call(server, '/api/status'),
  remaining: (server, { list, tag } = {}) => call(server, '/api/remaining', { list, tag }),
  jobs: (server) => call(server, '/api/jobs'),
  job: (server, id) => call(server, `/api/jobs/${encodeURIComponent(id)}`),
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

module.exports = { ...api, call, remainingCount, inProgressCount, jobIdOf, jobState, ServerApiError, TIMEOUT_MS };
