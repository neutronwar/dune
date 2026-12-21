// Menu Settings: ringkasan server (koneksi, order, antrean, remaining) dan datanya (status, remaining, link jobs).
// Respons yang dikenal (DuneEvent Launcher) ditampilkan rapi; bentuk lain memakai renderer JSON generik.
(() => {
  /* ------------------------------ Utilitas ------------------------------ */




  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: body ? new URLSearchParams(body) : undefined,
    });
    if (res.status === 401) { window.location.href = '/login'; throw new Error('Session expired.'); }
    let data = {};
    try { data = await res.json(); } catch { /* bukan JSON */ }
    if (!res.ok) throw Object.assign(new Error(data.error || `Something went wrong (HTTP ${res.status}).`), { status: res.status, data });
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
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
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
    if (data === null || data === undefined || data === '') return h('p', { class: 'muted', text: 'Empty.' });
    if (isPrim(data)) return h('pre', { class: 'json-raw', text: String(data) });
    if (depth > 3) return h('pre', { class: 'json-raw', text: JSON.stringify(data, null, 2) });

    if (Array.isArray(data)) {
      if (!data.length) return h('p', { class: 'muted', text: 'Empty (0 items).' });
      if (data.every(isObj)) return renderTable(data, opts);
      if (data.every(isPrim)) return h('div', { class: 'chips' }, data.map((v) => h('span', { class: 'chip', text: fmt(v) })));
      return h('div', { class: 'data-list' }, data.map((v) => renderData(v, opts, depth + 1)));
    }

    const entries = Object.entries(data);
    if (!entries.length) return h('p', { class: 'muted', text: 'Empty.' });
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
    if (rows.length > LIMIT) notes.push(`Showing ${LIMIT} of ${rows.length.toLocaleString('id-ID')} rows.`);
    if (cols.length > shown.length) notes.push(`${cols.length - shown.length} more columns in the JSON.`);
    if (notes.length) box.append(h('p', { class: 'muted small', text: notes.join(' ') }));
    return box;
  }

  // Data + tombol "Lihat JSON"
  const withRaw = (data, opts) => h('div', {},
    renderData(data, opts),
    h('details', { class: 'json-details' }, h('summary', { text: 'View JSON' }), h('pre', { class: 'json-raw', text: JSON.stringify(data, null, 2) })));

  // Jalankan fn tiap `ms` selama tab terlihat; segarkan langsung saat tab kembali
  function poll(fn, ms) {
    let timer = null;
    const schedule = () => { clearInterval(timer); timer = document.hidden ? null : setInterval(fn, ms); };
    document.addEventListener('visibilitychange', () => { schedule(); if (!document.hidden) fn(); });
    schedule();
  }

  /* ------------------------------- Halaman ------------------------------- */

  const detail = document.querySelector('[data-server-detail]');
  if (detail) {
    const base = '/admin/settings/api';
    const panel = (name) => {
      const el = detail.querySelector(`[data-panel="${name}"]`);
      return { body: el.querySelector('[data-panel-body]'), meta: el.querySelector('[data-panel-meta]') };
    };

    // Ringkasan di atas halaman
    const ov = (name, text, cls) => {
      const el = detail.querySelector(`[data-ov="${name}"]`);
      el.textContent = text;
      if (cls !== undefined) el.classList.toggle('error-text', cls === 'error');
    };
    async function loadOverview() {
      try {
        const r = await api('GET', `${base}/overview`);
        const c = r.check;
        const o = r.order;
        ov('connection', c.ok ? 'Online' : 'Offline', c.ok ? '' : 'error');
        ov('connectionSub', c.ok ? `${c.latencyMs} ms` : c.error);
        ov('order', o ? `${o.code || '–'} · ${o.clicks ?? 0}/${o.target ?? 10}` : 'None');
        if (o) ov('orderSub', `${o.dispatchStatus === 'sending' ? 'sending…' : 'processing'}${o.jobId ? ` · job ${o.jobId}` : ''}${o.resend ? ' · resend after finish' : ''}`, '');
        else if (!r.autoDispatch) ov('orderSub', 'automatic sending is off', '');
        else if (r.cooldown) ov('orderSub', `send failed: ${r.cooldown}`, 'error');
        else ov('orderSub', c.ok && c.remainingCount !== null ? 'ready for orders' : 'cannot receive orders', '');
        ov('queued', r.queuedCount.toLocaleString('id-ID'));
        ov('remaining', c.remainingCount !== null ? c.remainingCount.toLocaleString('id-ID') : '–');
        ov('remainingSub', c.remainingError || (c.remainingCount === null ? 'count could not be read' : ''), c.remainingCount === null ? 'error' : '');
        // Angka di panel Remaining ikut diperbarui (daftar akunnya hanya dimuat saat diminta)
        const counts = panel('remaining').body.querySelector('[data-counts]');
        if (counts && !activeTag && isCounts(c.remaining)) counts.replaceWith(countsView(c.remaining));
        const stalled = detail.querySelector('[data-stalled]');
        stalled.hidden = !r.stalledCount;
        stalled.querySelector('b').textContent = r.stalledCount;
      } catch (err) {
        ov('connection', 'Unknown', 'error');
        ov('connectionSub', err.message);
      }
    }

    // Isi panel dari data; tampilan khusus (view) jika bentuknya dikenal, selain itu renderer generik
    function show(name, data, view, opts) {
      const p = panel(name);
      const rawOpen = p.body.querySelector('.json-details')?.open;
      p.body.replaceChildren(view(data) || withRaw(data, opts));
      if (rawOpen && p.body.querySelector('.json-details')) p.body.querySelector('.json-details').open = true;
    }

    async function load(name, url, view, opts) {
      const p = panel(name);
      p.body.classList.add('is-loading');
      try {
        const r = await api('GET', url);
        show(name, r.data, view, opts);
        p.meta.textContent = `${r.latencyMs} ms · ${new Date().toLocaleTimeString('id-ID')}`;
      } catch (err) {
        p.body.replaceChildren(h('div', { class: 'alert alert-error', text: err.message }));
        p.meta.textContent = '';
      } finally {
        p.body.classList.remove('is-loading');
      }
    }

    const num = (n) => (typeof n === 'number' ? n.toLocaleString('id-ID') : '–');
    const onOff = (on) => h('span', { class: `badge ${on ? 'badge-ok' : 'badge-off'}`, text: on ? 'On' : 'Off' });
    const infoBox = (title, rows) => h('div', { class: 'info-box' },
      h('h3', { text: title }),
      h('dl', { class: 'kv' }, rows.filter(Boolean).flatMap(([k, val]) => [h('dt', { text: k }), h('dd', {}, val)])));

    /* Status: aplikasi, fitur, proxy, auto-create (jumlah akun ada di panel Remaining) */
    const FEATURES = { autoPlay: 'Auto play', autoRemove: 'Auto remove', candyMission: 'Candy mission', webhook: 'Webhook', telegram: 'Telegram' };
    const words = (k) => k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
    function statusView(d) {
      if (!isObj(d) || !isObj(d.settings) || !isObj(d.jobs)) return null;
      const appId = detail.dataset.appId;
      const mismatch = d.appId && d.appId !== appId;
      const ac = d.autoCreate;
      const px = d.proxy;
      const paused = isObj(ac) && ac.pausedUntil && new Date(ac.pausedUntil) > new Date();
      return h('div', {},
        mismatch ? h('div', { class: 'alert alert-error' },
          h('strong', { text: 'App ID does not match. ' }),
          'This server reports ', h('code', { text: d.appId }), appId ? [', but Settings has ', h('code', { text: appId })] : ', but the App ID in Settings is empty',
          '. Game results are not counted until both are the same.') : null,
        h('div', { class: 'info-grid' },
          infoBox('Application', [
            ['App ID', h('span', { class: 'code-text', text: d.appId || '–' })],
            ['Computer', d.host || '–'],
            ['Accounts per link', num(d.accountsPerLink)],
            ['Running jobs', num(d.jobs.running)],
          ]),
          infoBox('Features', Object.entries(d.settings).map(([k, on]) => [FEATURES[k] || words(k), typeof on === 'boolean' ? onOff(on) : fmt(on, k)])),
          isObj(px) ? infoBox('Proxy', [
            ['Enabled', onOff(px.enabled)],
            typeof px.active === 'boolean' ? ['Active', onOff(px.active)] : null,
            ['Proxies loaded', num(px.count)],
            ['Assigned', num(px.assigned)],
          ]) : null,
          isObj(ac) ? infoBox('Auto-create accounts', [
            ['Enabled', onOff(ac.enabled)],
            ['Create when below', num(ac.min)],
            ['Fill up to', num(ac.target)],
            ['Tag', ac.tag || 'None'],
            ['Now', paused ? `Paused until ${timeShort(ac.pausedUntil)}` : ac.creating ? 'Creating…' : 'Idle'],
          ]) : null));
    }

    /* Remaining: jumlah akun per keadaan + daftar akun tersedia per tag (tertutup) */
    const COUNTS = [
      ['remaining', 'Available', 'ok'],
      ['inProgress', 'In progress', 'info'],
      ['used', 'Used', 'used'],
      ['failedThisSession', 'Failed', 'danger'],
      ['noAccessKey', 'No access key', 'warn'],
    ];
    const isCounts = (d) => isObj(d) && typeof d.remaining === 'number' && typeof d.total === 'number';
    function countsView(d) {
      const list = COUNTS.filter(([k]) => typeof d[k] === 'number');
      return h('div', { 'data-counts': true },
        h('div', { class: 'stack-bar', 'aria-hidden': 'true' }, list.filter(([k]) => d[k] > 0).map(([k, , tone]) => h('span', { class: `tone-${tone}`, style: `flex-grow:${d[k]}` }))),
        h('dl', { class: 'count-list' },
          list.map(([k, label, tone]) => h('div', {}, h('dt', {}, h('i', { class: `dot tone-${tone}` }), label), h('dd', { text: num(d[k]) }))),
          h('div', {}, h('dt', { text: 'Total' }), h('dd', { text: num(d.total) }))));
    }
    const openTags = new Set();
    let activeTag = ''; // tag yang sedang ditampilkan
    function remainingView(d) {
      if (!isCounts(d)) return null;
      const groups = new Map();
      (Array.isArray(d.accounts) ? d.accounts : []).forEach((acc) => {
        const tag = acc.tag || 'None';
        if (!groups.has(tag)) groups.set(tag, []);
        groups.get(tag).push(acc.iggId);
      });
      if (!activeTag) document.getElementById('remaining-tags').replaceChildren(...[...groups.keys()].map((t) => h('option', { value: t })));
      return h('div', {}, countsView(d),
        groups.size
          ? h('div', { class: 'tag-list' }, [...groups].map(([tag, ids]) => {
            const box = h('details', { open: openTags.has(tag) },
              h('summary', {}, h('span', { text: `Tag: ${tag}` }), h('span', { class: 'muted', text: `${num(ids.length)} available` })),
              h('div', { class: 'id-grid' }, ids.map((id) => h('span', { class: 'code-text', text: id }))));
            box.addEventListener('toggle', () => (box.open ? openTags.add(tag) : openTags.delete(tag)));
            return box;
          }))
          : h('p', { class: 'muted panel-empty', text: activeTag ? `No available accounts with tag "${activeTag}".` : 'No available accounts.' }));
    }

    /* Link jobs */
    const JOB_STATUS = { running: ['Starting', 'badge-processing'], opened: ['Opened', 'badge-ok'], partial: ['Partly opened', 'badge-warn'], failed: ['Failed', 'badge-danger'] };
    const SLOT_STATUS = { ...JOB_STATUS, starting: ['Starting', 'badge-processing'], creating: ['Creating account', 'badge-processing'], replacing: ['Replacing', 'badge-warn'] };
    const jobBadge = (map, s) => { const [label, cls] = map[s] || [s || '–', 'badge-off']; return h('span', { class: `badge ${cls}`, text: label }); };
    const codeLink = (code) => (code ? h('a', { href: `/admin/orders?q=${encodeURIComponent(code)}`, class: 'code-text', title: 'View orders with this code', text: code }) : '–');
    const openedCell = (j) => h('span', { class: `progress${j.opened >= j.requested ? ' done' : ''}` },
      h('span', { class: 'progress-text', text: `${num(j.opened)}/${num(j.requested)}` }),
      h('span', { class: 'progress-bar' }, h('span', { style: `width:${j.requested ? Math.min(100, (j.opened / j.requested) * 100) : 0}%` })));
    const isJob = (j) => isObj(j) && j.id !== undefined && typeof j.status === 'string' && typeof j.requested === 'number' && typeof j.opened === 'number';

    const JOBS_SHOWN = 10;
    let allJobs = false;
    function jobsView(d) {
      const jobs = isObj(d) ? d.jobs : null;
      if (!Array.isArray(jobs) || !jobs.every(isJob)) return null;
      if (!jobs.length) return h('p', { class: 'muted panel-empty', text: 'No link jobs yet. Jobs appear here once an order is sent to the server.' });
      const box = h('div', {}, h('div', { class: 'data-table-wrap' }, h('table', { class: 'table data-table' },
        h('thead', {}, h('tr', {}, ['Job', 'Order code', 'Accounts opened', 'Status', 'Started'].map((t) => h('th', { text: t })), h('th', { class: 'actions-col' }))),
        h('tbody', {}, (allJobs ? jobs : jobs.slice(0, JOBS_SHOWN)).map((j) => h('tr', {},
          h('td', { 'data-label': 'Job' }, h('strong', { text: `#${j.id}` })),
          h('td', { 'data-label': 'Order code', class: 'nowrap' }, codeLink(j.urlCode)),
          h('td', { 'data-label': 'Accounts opened' }, openedCell(j)),
          h('td', { 'data-label': 'Status' }, h('div', { class: 'cell-stack' }, jobBadge(JOB_STATUS, j.status), j.error ? h('div', { class: 'small error-text job-error', title: j.error, text: j.error }) : null)),
          h('td', { 'data-label': 'Started', class: 'nowrap', text: j.createdAt ? timeShort(j.createdAt) : '–' }),
          h('td', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-sm', text: 'Detail', onclick: () => openJob(j.id) }))))))));
      if (jobs.length > JOBS_SHOWN) {
        box.append(h('button', { type: 'button', class: 'btn btn-sm btn-ghost panel-more', text: allJobs ? 'Show fewer' : `Show all ${num(jobs.length)} jobs`, onclick: () => { allJobs = !allJobs; show('jobs', d, jobsView); } }));
      }
      return box;
    }

    function jobView(d) {
      const j = isObj(d) ? d.job : null;
      if (!isJob(j)) return null;
      const accounts = Array.isArray(j.accounts) ? j.accounts : [];
      return h('div', { class: 'data-block' },
        h('dl', { class: 'kv' }, [
          ['Status', jobBadge(JOB_STATUS, j.status)],
          ['Order code', codeLink(j.urlCode)],
          ['Accounts opened', `${num(j.opened)} of ${num(j.requested)}`],
          ['Started', j.createdAt ? timeShort(j.createdAt) : '–'],
          ['Last update', j.updatedAt ? timeShort(j.updatedAt) : '–'],
          j.error ? ['Last error', h('span', { class: 'error-text', text: j.error })] : null,
        ].filter(Boolean).flatMap(([k, val]) => [h('dt', { text: k }), h('dd', {}, val)])),
        accounts.length ? h('div', { class: 'data-table-wrap' }, h('table', { class: 'table data-table' },
          h('thead', {}, h('tr', {}, ['IGG ID', 'Status', 'Proxy'].map((t) => h('th', { text: t })))),
          h('tbody', {}, accounts.map((acc) => h('tr', {},
            h('td', { 'data-label': 'IGG ID' }, h('span', { class: 'code-text', text: acc.iggId ?? '–' })),
            h('td', { 'data-label': 'Status' }, h('div', { class: 'cell-stack' }, jobBadge(SLOT_STATUS, acc.status), acc.error ? h('div', { class: 'small error-text', text: acc.error }) : null)),
            h('td', { 'data-label': 'Proxy' }, acc.proxy ? h('span', { class: 'code-text', text: acc.proxy }) : '–')))))) : null,
        h('details', { class: 'json-details' }, h('summary', { text: 'View JSON' }), h('pre', { class: 'json-raw', text: JSON.stringify(j, null, 2) })));
    }

    // Detail satu job (dialog)
    const jobDialog = document.getElementById('job-dialog');
    async function openJob(id) {
      jobDialog.querySelector('[data-job-title]').textContent = `#${id}`;
      const body = jobDialog.querySelector('[data-job-body]');
      body.replaceChildren(h('p', { class: 'muted', text: 'Loading…' }));
      if (!jobDialog.open) jobDialog.showModal();
      try {
        const r = await api('GET', `${base}/jobs/${encodeURIComponent(id)}`);
        body.replaceChildren(jobView(r.data) || withRaw(r.data));
      } catch (err) {
        body.replaceChildren(h('div', { class: 'alert alert-error', text: err.message }));
      }
    }

    const remainingForm = detail.querySelector('[data-remaining-form]');
    const remainingUrl = () => `${base}/remaining${activeTag ? `?${new URLSearchParams({ tag: activeTag })}` : ''}`;

    const timeShort = (d) => new Date(d).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

    const loadStatus = () => load('status', `${base}/status`, statusView);
    const loadRemaining = () => load('remaining', remainingUrl(), remainingView);
    const loadJobs = () => load('jobs', `${base}/jobs`, jobsView, { onRow: openJob });
    const loadAll = () => Promise.all([loadOverview(), loadStatus(), loadRemaining(), loadJobs()]);

    remainingForm.addEventListener('submit', (e) => { e.preventDefault(); activeTag = remainingForm.elements.tag.value.trim(); loadRemaining(); });
    // Tombol x di kotak pencarian: kembali ke semua tag
    remainingForm.elements.tag.addEventListener('search', (e) => { if (!e.target.value && activeTag) { activeTag = ''; loadRemaining(); } });
    const reloadBtn = document.querySelector('[data-reload-all]');
    reloadBtn.addEventListener('click', async () => {
      reloadBtn.disabled = true;
      await loadAll();
      reloadBtn.disabled = false;
    });

    loadAll();
    // Ringkasan, status & jobs diperbarui otomatis; daftar akun (bisa panjang) hanya saat diminta
    poll(() => { loadOverview(); loadStatus(); loadJobs(); }, 15000);
  }
})();
