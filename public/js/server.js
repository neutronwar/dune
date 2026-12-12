// Menu Server: daftar server API (tambah/edit/hapus, cek status) dan halaman detail
// (status, remaining, link jobs). Bentuk respons API bebas: ditampilkan dengan renderer JSON generik.
(() => {
  /* ------------------------------ Utilitas ------------------------------ */

  const toast = (msg, type) => window.showToast && window.showToast(msg, type);
  const confirmUI = (o) => (window.uiConfirm ? window.uiConfirm(o) : Promise.resolve(window.confirm(o.message)));

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: body ? new URLSearchParams(body) : undefined,
    });
    if (res.status === 401) { window.location.href = '/login'; throw new Error('Sesi berakhir.'); }
    let data = {};
    try { data = await res.json(); } catch { /* bukan JSON */ }
    if (!res.ok) throw Object.assign(new Error(data.error || `Terjadi kesalahan (HTTP ${res.status}).`), { status: res.status, data });
    return data;
  }

  // Buat elemen DOM (teks selalu lewat textContent, jadi data dari server API aman)
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    Object.entries(attrs).forEach(([k, v]) => {
      if (v === undefined || v === null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    children.flat().forEach((c) => { if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c)); });
    return el;
  }

  const ISO_DATE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isPrim = (v) => v === null || typeof v !== 'object';
  const ID_KEYS = ['id', 'job_id', 'jobId', '_id', 'jobid'];

  // Teks satu nilai sederhana
  function fmt(v, key = '') {
    if (v === null || v === undefined || v === '') return '–';
    if (typeof v === 'boolean') return v ? 'Ya' : 'Tidak';
    if (typeof v === 'number') return /id$/i.test(key) ? String(v) : v.toLocaleString('id-ID');
    if (typeof v === 'string' && ISO_DATE.test(v) && !Number.isNaN(Date.parse(v))) {
      return new Date(v).toLocaleString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    if (typeof v === 'object') {
      const s = JSON.stringify(v);
      return s.length > 80 ? `${s.slice(0, 79)}…` : s;
    }
    return String(v);
  }

  // Sel nilai: boolean jadi badge, lainnya teks
  function valueNode(v, key) {
    if (typeof v === 'boolean') return h('span', { class: `badge ${v ? 'badge-ok' : 'badge-off'}`, text: fmt(v) });
    return document.createTextNode(fmt(v, key));
  }

  /**
   * Render data JSON apa pun:
   * - objek  -> daftar label: nilai; field berisi objek/array jadi sub-bagian
   * - array objek -> tabel (kolom = gabungan key); opsi onRow(row) menambah tombol Detail
   * - array nilai -> chip
   */
  function renderData(data, opts = {}, depth = 0) {
    if (data === null || data === undefined || data === '') return h('p', { class: 'muted', text: 'Kosong.' });
    if (isPrim(data)) return h('pre', { class: 'json-raw', text: String(data) });
    if (depth > 3) return h('pre', { class: 'json-raw', text: JSON.stringify(data, null, 2) });

    if (Array.isArray(data)) {
      if (!data.length) return h('p', { class: 'muted', text: 'Kosong (0 item).' });
      if (data.every(isObj)) return renderTable(data, opts);
      if (data.every(isPrim)) return h('div', { class: 'chips' }, data.map((v) => h('span', { class: 'chip', text: fmt(v) })));
      return h('div', { class: 'data-list' }, data.map((v) => renderData(v, opts, depth + 1)));
    }

    const entries = Object.entries(data);
    if (!entries.length) return h('p', { class: 'muted', text: 'Kosong.' });
    const simple = entries.filter(([, v]) => isPrim(v) || (Array.isArray(v) && v.every(isPrim) && v.length <= 10));
    const complex = entries.filter((e) => !simple.includes(e));
    const wrap = h('div', { class: 'data-block' });
    if (simple.length) {
      wrap.append(h('dl', { class: 'kv' }, simple.flatMap(([k, v]) => [
        h('dt', { text: k }),
        h('dd', {}, Array.isArray(v) ? (v.length ? v.map((x) => fmt(x)).join(', ') : '–') : valueNode(v, k)),
      ])));
    }
    complex.forEach(([k, v]) => {
      const count = Array.isArray(v) ? ` (${v.length})` : '';
      wrap.append(h('div', { class: 'data-sub' }, h('h3', { text: `${k}${count}` }), renderData(v, opts, depth + 1)));
    });
    return wrap;
  }

  function renderTable(rows, opts) {
    const cols = [];
    rows.forEach((r) => Object.keys(r).forEach((k) => { if (!cols.includes(k)) cols.push(k); }));
    const shown = cols.slice(0, 12);
    const idKey = opts.onRow ? ID_KEYS.find((k) => cols.includes(k)) : null;
    const LIMIT = 500;
    const table = h('table', { class: 'table data-table' },
      h('thead', {}, h('tr', {}, shown.map((c) => h('th', { text: c })), idKey ? h('th', { class: 'actions-col' }) : null)),
      h('tbody', {}, rows.slice(0, LIMIT).map((r) => h('tr', {},
        shown.map((c) => h('td', { 'data-label': c }, valueNode(r[c], c))),
        idKey ? h('td', { class: 'actions' }, r[idKey] !== undefined && r[idKey] !== null
          ? h('button', { type: 'button', class: 'btn btn-sm', text: 'Detail', onclick: () => opts.onRow(r[idKey]) })
          : null) : null))));
    const box = h('div', { class: 'data-table-wrap' }, table);
    const notes = [];
    if (rows.length > LIMIT) notes.push(`Menampilkan ${LIMIT} dari ${rows.length.toLocaleString('id-ID')} baris.`);
    if (cols.length > shown.length) notes.push(`${cols.length - shown.length} kolom lain ada di JSON.`);
    if (notes.length) box.append(h('p', { class: 'muted small', text: notes.join(' ') }));
    return box;
  }

  // Data + tombol "Lihat JSON"
  const withRaw = (data, opts) => h('div', {},
    renderData(data, opts),
    h('details', { class: 'json-details' }, h('summary', { text: 'Lihat JSON' }), h('pre', { class: 'json-raw', text: JSON.stringify(data, null, 2) })));

  // Ringkasan singkat (chip) untuk tabel daftar server
  function summarize(data, max = 6) {
    if (data === null || data === undefined) return [];
    if (isPrim(data)) return [['', data]];
    if (Array.isArray(data)) return [['item', data.length]];
    const out = [];
    Object.entries(data).forEach(([k, v]) => {
      if (isPrim(v)) out.push([k, v]);
      else if (Array.isArray(v)) out.push([k, `${v.length} item`]);
      else Object.entries(v).forEach(([k2, v2]) => { if (isPrim(v2)) out.push([`${k}.${k2}`, v2]); });
    });
    return out.length > max ? [...out.slice(0, max), ['', `+${out.length - max} lainnya`]] : out;
  }
  const chips = (data) => {
    const items = summarize(data);
    if (!items.length) return h('span', { class: 'muted', text: '–' });
    return h('div', { class: 'chips' }, items.map(([k, v]) => h('span', { class: 'chip' }, k ? h('span', { class: 'muted', text: `${k} ` }) : null, h('b', { text: fmt(v, k) }))));
  };

  const live = document.querySelector('[data-live]');
  const setLive = (on, title) => {
    if (!live) return;
    live.dataset.state = on ? 'on' : 'off';
    live.title = title || '';
  };

  // Jalankan fn tiap `ms` selama tab terlihat; segarkan langsung saat tab kembali
  function poll(fn, ms) {
    let timer = null;
    const schedule = () => { clearInterval(timer); timer = document.hidden ? null : setInterval(fn, ms); };
    document.addEventListener('visibilitychange', () => { schedule(); if (!document.hidden) fn(); });
    schedule();
  }

  // Salin teks ke clipboard (cadangan untuk HTTP non-localhost: execCommand)
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = h('textarea', { style: 'position:fixed;opacity:0' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Link webhook disalin.');
  }

  /* --------------------------- Halaman: daftar --------------------------- */

  const listData = document.getElementById('server-list');
  if (listData) {
    let servers = JSON.parse(listData.textContent);
    const checks = {};
    const tbody = document.querySelector('[data-server-rows]');
    const empty = document.querySelector('[data-server-empty]');
    const count = document.querySelector('[data-server-count]');
    const dialog = document.getElementById('server-dialog');
    const form = dialog.querySelector('[data-server-form]');
    const formError = form.querySelector('[data-server-form-error]');
    let editing = null;

    const statusCell = (c) => {
      if (!c) return h('span', { class: 'badge badge-off', text: 'Memeriksa…' });
      if (c.ok) return h('div', {}, h('span', { class: 'badge badge-ok', text: 'Online' }), h('br'), h('small', { class: 'muted', text: `${c.latencyMs} ms` }));
      return h('div', { class: 'cell-stack' }, h('span', { class: 'badge badge-danger', text: 'Offline' }), h('br'), h('small', { class: 'error-text', text: c.error }));
    };

    // Order yang sedang dipegang server / status penerimaan order
    const orderCell = (s) => {
      if (!s.autoDispatch) return h('span', { class: 'badge badge-off', text: 'Tidak menerima order' });
      const o = s.order;
      if (o) {
        return h('div', { class: 'cell-stack' },
          h('span', { class: 'badge badge-processing', text: o.dispatchStatus === 'sending' ? 'Mengirim…' : 'Memproses' }), h('br'),
          h('span', { class: 'code-text', text: o.code || '–' }),
          h('small', { class: 'muted', text: ` ${o.clicks ?? 0}/${o.target ?? 10}${o.jobId ? ` · job ${o.jobId}` : ''}${o.sends > 1 ? ` · kirim ke-${o.sends}` : ''}` }));
      }
      if (s.cooldown) return h('div', { class: 'cell-stack' }, h('span', { class: 'badge badge-danger', text: 'Gagal kirim' }), h('br'), h('small', { class: 'error-text', text: s.cooldown }));
      const c = s.check;
      if (!c || !c.ok) return h('span', { class: 'muted', text: 'Tidak terjangkau' });
      if (c && c.ok && c.remainingCount === 0) return h('span', { class: 'badge badge-off', text: 'Remaining habis' });
      if (c && c.ok && c.remainingCount === null && !c.remainingError) return h('span', { class: 'badge badge-warn', text: 'Remaining tidak terbaca', title: 'Jumlah remaining tidak bisa dibaca dari /api/remaining?list=0, jadi server ini tidak dikirimi order.' });
      return h('span', { class: 'badge badge-ok', text: 'Siap terima order' });
    };

    function renderRows() {
      tbody.replaceChildren(...servers.map((s) => {
        const c = checks[s.id];
        return h('tr', { 'data-id': s.id },
          h('td', { 'data-label': 'Server' },
            h('a', { href: `/admin/server/${s.id}` }, h('strong', { text: s.name })), h('br'),
            h('small', { class: 'muted', text: s.apiUrl })),
          h('td', { 'data-label': 'Status' }, statusCell(c)),
          h('td', { 'data-label': 'Order' }, c ? orderCell(s) : h('span', { class: 'muted', text: '–' })),
          h('td', { 'data-label': 'Remaining' }, c && c.ok
            ? (c.remainingError
              ? h('small', { class: 'error-text', text: c.remainingError })
              : h('div', {}, c.remainingCount !== null ? h('strong', { class: 'remaining-total', text: c.remainingCount.toLocaleString('id-ID') }) : null, chips(c.remaining)))
            : h('span', { class: 'muted', text: '–' })),
          h('td', { 'data-label': 'Info status' }, c && c.ok ? chips(c.status) : h('span', { class: 'muted', text: '–' })),
          h('td', { class: 'actions' },
            h('a', { href: `/admin/server/${s.id}`, class: 'btn btn-sm', text: 'Detail' }),
            s.webhookUrl ? h('button', { type: 'button', class: 'btn btn-sm', text: 'Salin webhook', title: s.webhookUrl, onclick: async () => {
              await copyText(s.webhookUrl);
              if (s.webhookLocal) toast('Link memakai alamat lokal, server game tidak bisa menjangkaunya. Isi APP_URL dengan alamat publik aplikasi.', 'error');
            } }) : null,
            h('button', { type: 'button', class: 'btn btn-sm', text: 'Edit', onclick: () => openForm(s) }),
            h('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Hapus', onclick: () => remove(s) })));
      }));
      empty.hidden = servers.length > 0;
      tbody.closest('table').hidden = servers.length === 0;
      count.textContent = servers.length;
    }

    let busy = false;
    async function refresh() {
      if (busy) return;
      busy = true;
      try {
        const { data, queuedCount, stalledCount } = await api('GET', '/admin/server/api/list');
        servers = data;
        document.querySelector('[data-queue-count]').textContent = queuedCount.toLocaleString('id-ID');
        const stalled = document.querySelector('[data-stalled]');
        stalled.hidden = !stalledCount;
        stalled.querySelector('b').textContent = stalledCount;
        data.forEach((s) => { checks[s.id] = s.check; });
        renderRows();
        const off = data.filter((s) => !s.check.ok).length;
        setLive(true, `Dicek ${new Date().toLocaleTimeString('id-ID')}${off ? ` · ${off} server offline` : ''}`);
      } catch (err) {
        setLive(false, err.message);
      } finally {
        busy = false;
      }
    }

    function openForm(server) {
      editing = server || null;
      form.reset();
      formError.hidden = true;
      dialog.querySelector('[data-server-form-title]').textContent = editing ? `Edit ${editing.name}` : 'Tambah server';
      form.elements.name.value = editing ? editing.name : '';
      form.elements.apiUrl.value = editing ? editing.apiUrl : '';
      form.elements.autoDispatch.checked = editing ? editing.autoDispatch !== false : true;
      const key = form.elements.apiKey;
      key.required = !editing;
      key.placeholder = editing ? `Kosongkan agar tetap ${editing.keyHint}` : '';
      dialog.showModal();
      form.elements.name.focus();
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('[data-server-submit]');
      const body = { name: form.elements.name.value, apiUrl: form.elements.apiUrl.value, apiKey: form.elements.apiKey.value, autoDispatch: form.elements.autoDispatch.checked ? 'on' : '' };
      btn.disabled = true;
      btn.textContent = 'Menyimpan & menguji…';
      formError.hidden = true;
      try {
        const r = await api(editing ? 'PUT' : 'POST', editing ? `/admin/server/${editing.id}` : '/admin/server', body);
        dialog.close();
        toast(r.message, r.tested ? 'success' : 'error');
        const i = servers.findIndex((s) => s.id === r.server.id);
        if (i >= 0) servers[i] = r.server; else servers.push(r.server);
        delete checks[r.server.id];
        renderRows();
        refresh();
      } catch (err) {
        formError.textContent = err.message;
        formError.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Simpan';
      }
    });

    async function remove(s) {
      const ok = await confirmUI({ title: 'Hapus server?', message: `Server ${s.name} akan dihapus dari daftar. Server aslinya tidak terpengaruh.`, tone: 'danger', okText: 'Hapus' });
      if (!ok) return;
      try {
        toast((await api('DELETE', `/admin/server/${s.id}`)).message);
        servers = servers.filter((x) => x.id !== s.id);
        renderRows();
      } catch (err) { toast(err.message, 'error'); }
    }

    document.querySelectorAll('[data-server-add]').forEach((b) => b.addEventListener('click', () => openForm(null)));
    renderRows();
    refresh();
    poll(refresh, 30000);
  }

  /* --------------------------- Halaman: detail --------------------------- */

  const detail = document.querySelector('[data-server-id]');
  if (detail) {
    const base = `/admin/server/${detail.dataset.serverId}/api`;
    const panel = (name) => {
      const el = detail.querySelector(`[data-panel="${name}"]`);
      return { body: el.querySelector('[data-panel-body]'), meta: el.querySelector('[data-panel-meta]') };
    };

    async function load(name, url, opts) {
      const p = panel(name);
      p.body.classList.add('is-loading');
      try {
        const r = await api('GET', url);
        const rawOpen = p.body.querySelector('.json-details')?.open;
        p.body.replaceChildren(withRaw(r.data, opts));
        if (rawOpen) p.body.querySelector('.json-details').open = true;
        p.meta.textContent = `${r.latencyMs} ms · ${new Date().toLocaleTimeString('id-ID')}`;
        return true;
      } catch (err) {
        p.body.replaceChildren(h('div', { class: 'alert alert-error', text: err.message }));
        p.meta.textContent = '';
        return false;
      } finally {
        p.body.classList.remove('is-loading');
      }
    }

    // Detail satu job (dialog)
    const jobDialog = document.getElementById('job-dialog');
    async function openJob(id) {
      jobDialog.querySelector('[data-job-title]').textContent = `#${id}`;
      const body = jobDialog.querySelector('[data-job-body]');
      body.replaceChildren(h('p', { class: 'muted', text: 'Memuat…' }));
      if (!jobDialog.open) jobDialog.showModal();
      try {
        const r = await api('GET', `${base}/jobs/${encodeURIComponent(id)}`);
        body.replaceChildren(withRaw(r.data));
      } catch (err) {
        body.replaceChildren(h('div', { class: 'alert alert-error', text: err.message }));
      }
    }

    const remainingForm = detail.querySelector('[data-remaining-form]');
    const remainingUrl = () => {
      const q = new URLSearchParams();
      const tag = remainingForm.elements.tag.value.trim();
      if (tag) q.set('tag', tag);
      if (remainingForm.elements.countsOnly.checked) q.set('list', '0');
      return `${base}/remaining${q.toString() ? `?${q}` : ''}`;
    };

    // Webhook: log event + ringkasan
    const RESULT = {
      counted: ['+1 dihitung', 'badge-ok'],
      no_order: ['Order tidak ada', 'badge-danger'],
      order_done: ['Order sudah selesai', 'badge-off'],
      failed: ['Game gagal', 'badge-danger'],
      ignored: ['Diabaikan', 'badge-off'],
      duplicate: ['Duplikat', 'badge-off'],
    };
    const wh = document.querySelector('[data-webhook]');
    const whUrl = wh.querySelector('[data-webhook-url]');
    const timeShort = (d) => new Date(d).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

    // Asal request: IP + tanda cocok/tidak dengan host server; detail header di tooltip
    const MATCH = {
      true: ['✓ server', 'badge-ok', 'IP pengirim sama dengan host di URL API server ini'],
      false: ['⚠ IP lain', 'badge-warn', 'IP pengirim berbeda dengan host di URL API server ini: pastikan memang dari server Anda'],
    };
    const sourceTitle = (s) => [
      s.userAgent && `User-Agent: ${s.userAgent}`,
      s.country && `Negara: ${s.country}`,
      s.cfIp && `CF-Connecting-IP: ${s.cfIp}`,
      s.forwardedFor && `X-Forwarded-For: ${s.forwardedFor}`,
      s.remoteAddress && s.remoteAddress !== s.ip && `Koneksi dari: ${s.remoteAddress}`,
    ].filter(Boolean).join('\n');
    const matchBadge = (m) => {
      const b = MATCH[String(m)];
      return b ? h('span', { class: `badge ${b[1]}`, text: b[0], title: b[2] }) : null;
    };
    function sourceCell(s) {
      if (!s || !s.ip) return h('span', { class: 'muted', text: '–' });
      return h('div', { class: 'source-cell', title: sourceTitle(s) },
        h('span', { class: 'code-text', text: s.ip }), s.country ? h('small', { class: 'muted', text: ` ${s.country}` }) : null, ' ',
        matchBadge(s.matchesServer),
        s.userAgent ? h('small', { class: 'muted source-ua', text: s.userAgent }) : null);
    }
    function renderSources(list) {
      const box = wh.querySelector('[data-webhook-sources]');
      box.replaceChildren(...(list.length ? [h('span', { class: 'muted small', text: 'Sumber 24 jam:' }), ...list.map((s) =>
        h('span', { class: 'chip', title: sourceTitle(s) || '' },
          h('b', { class: 'code-text', text: s.ip || '(tanpa IP)' }),
          h('span', { class: 'muted', text: ` · ${s.count.toLocaleString('id-ID')} event` }),
          s.matchesServer === false ? h('span', { class: 'chip-warn', text: ' ⚠' }) : null))] : []));
    }

    async function loadWebhook() {
      const box = wh.querySelector('[data-webhook-events]');
      try {
        const r = await api('GET', `${base}/webhook-events`);
        const stats = Object.entries(RESULT).filter(([k]) => r.last24h[k]).map(([k, [label]]) =>
          h('span', { class: 'chip' }, h('span', { class: 'muted', text: `${label} ` }), h('b', { text: r.last24h[k].toLocaleString('id-ID') })));
        wh.querySelector('[data-webhook-stats]').replaceChildren(...(stats.length ? [h('span', { class: 'muted small', text: '24 jam terakhir:' }), ...stats] : []));
        renderSources(r.sources);
        wh.querySelector('[data-webhook-meta]').textContent = r.lastAt ? `event terakhir ${timeShort(r.lastAt)}` : 'belum ada event';
        if (!r.data.length) {
          box.replaceChildren(h('p', { class: 'muted', text: 'Belum ada event masuk. Setelah link dipasang di server, hasil game akan tampil di sini.' }));
          return;
        }
        box.replaceChildren(h('div', { class: 'data-table-wrap' }, h('table', { class: 'table data-table' },
          h('thead', {}, h('tr', {}, ['Waktu', 'Sumber', 'IGG ID', 'Code', 'Gems', 'Hasil', 'Progres'].map((t) => h('th', { text: t })))),
          h('tbody', {}, r.data.map((e) => {
            const [label, cls] = RESULT[e.result] || [e.result, 'badge-off'];
            return h('tr', { title: e.text || '' },
              h('td', { 'data-label': 'Waktu', class: 'nowrap', text: timeShort(e.eventTime || e.at) }),
              h('td', { 'data-label': 'Sumber' }, sourceCell(e.source)),
              h('td', { 'data-label': 'IGG ID', text: e.iggId || '–' }),
              h('td', { 'data-label': 'Code' }, h('span', { class: 'code-text', text: e.urlCode || '–' })),
              h('td', { 'data-label': 'Gems', text: e.gems == null ? '–' : e.gems.toLocaleString('id-ID') }),
              h('td', { 'data-label': 'Hasil' }, h('span', { class: `badge ${cls}`, text: label }),
                e.resultCode ? h('small', { class: 'muted', text: ` ${e.message || `code ${e.resultCode}`}` }) : null,
                e.result === 'ignored' && e.event ? h('small', { class: 'muted', text: ` ${e.event}` }) : null),
              h('td', { 'data-label': 'Progres', text: e.progress || '–' }));
          })))));
      } catch (err) {
        box.replaceChildren(h('div', { class: 'alert alert-error', text: err.message }));
      }
    }

    wh.querySelector('[data-copy-webhook]').addEventListener('click', () => copyText(whUrl.value));
    whUrl.addEventListener('focus', () => whUrl.select());
    wh.querySelector('[data-regen-webhook]').addEventListener('click', async (e) => {
      const ok = await confirmUI({
        title: 'Buat link webhook baru?',
        message: 'Link lama langsung tidak berlaku. Server yang masih memakai link lama tidak bisa mengirim hasil game sampai linknya diperbarui.',
        tone: 'danger',
        okText: 'Buat link baru',
      });
      if (!ok) return;
      e.target.disabled = true;
      try {
        const r = await api('POST', `/admin/server/${detail.dataset.serverId}/webhook/regenerate`);
        whUrl.value = r.webhookUrl;
        toast(r.message);
      } catch (err) { toast(err.message, 'error'); } finally { e.target.disabled = false; }
    });

    const loadStatus = () => load('status', `${base}/status`);
    const loadRemaining = () => load('remaining', remainingUrl());
    const loadJobs = () => load('jobs', `${base}/jobs`, { onRow: openJob });
    const loadAll = () => Promise.all([loadWebhook(), loadStatus(), loadRemaining(), loadJobs()]);

    remainingForm.addEventListener('submit', (e) => { e.preventDefault(); loadRemaining(); });
    const jobForm = detail.querySelector('[data-job-form]');
    jobForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const id = jobForm.elements.jobId.value.trim();
      if (id) openJob(id);
    });
    const reloadBtn = document.querySelector('[data-reload-all]');
    reloadBtn.addEventListener('click', async () => {
      reloadBtn.disabled = true;
      await loadAll();
      reloadBtn.disabled = false;
    });

    loadAll();
    // Webhook, status & jobs diperbarui otomatis; remaining (bisa berupa daftar panjang) hanya saat diminta
    poll(() => { loadWebhook(); loadStatus(); loadJobs(); }, 15000);
  }
})();
