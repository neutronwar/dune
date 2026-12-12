// Semua tabel DataTables + pembaruan realtime (Server-Sent Events)
(() => {
  if (typeof DataTable === 'undefined' || !document.querySelector('table[data-table]')) return;

  /* ------------------------------ Utilitas ------------------------------ */

  const STATUS_LABEL = { pending: 'Menunggu', processing: 'Diproses', completed: 'Selesai', cancelled: 'Dibatalkan' };
  const PAYMENT_LABEL = { unpaid: 'Belum bayar', pending: 'Menunggu pembayaran', paid: 'Lunas' };
  // Format uang per mata uang (IDR tanpa desimal, USD 2 desimal)
  const CURRENCY = { IDR: { symbol: 'Rp', decimals: 0, locale: 'id-ID' }, USD: { symbol: '$', decimals: 2, locale: 'en-US' } };
  const money = (n, cur = 'IDR') => {
    const c = CURRENCY[cur] || CURRENCY.IDR;
    return `${c.symbol}${Number(n || 0).toLocaleString(c.locale, { minimumFractionDigits: c.decimals, maximumFractionDigits: c.decimals })}`;
  };
  // Total beberapa mata uang { IDR: 20000, USD: 1.5 } -> "Rp20.000 + $1.50"
  const moneyTotals = (t) => {
    const parts = Object.keys(CURRENCY).filter((c) => t?.[c]).map((c) => money(t[c], c));
    return parts.length ? parts.join(' + ') : money(0);
  };
  const rupiah = (n) => money(n, 'IDR');

  const LANG = {
    emptyTable: 'Belum ada data',
    entries: { _: 'data', 1: 'data' },
    info: 'Menampilkan _START_–_END_ dari _TOTAL_ _ENTRIES-TOTAL_',
    infoEmpty: 'Menampilkan 0 dari 0 _ENTRIES-TOTAL_',
    infoFiltered: '(disaring dari _MAX_ _ENTRIES-MAX_)',
    lengthLabels: { '-1': 'Semua' },
    lengthMenu: 'Tampilkan _MENU_ per halaman',
    loadingRecords: 'Memuat…',
    processing: 'Memuat…',
    search: '',
    searchPlaceholder: 'Cari…',
    thousands: '.',
    decimal: ',',
    zeroRecords: 'Tidak ada data yang cocok',
  };

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const shortLink = (l, max = 60) => {
    const s = String(l || '').replace(/^https?:\/\//, '');
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-');
  const fmtTime = (d) => new Date(d).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  const fmtDateTime = (d) =>
    new Date(d).toLocaleString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const initials = (name = '') => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  const debounce = (fn, ms = 300) => {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  };
  const toast = (msg, type) => window.showToast && window.showToast(msg, type);
  // Modal konfirmasi dari app.js (cadangan: confirm bawaan browser)
  const confirmUI = (o) => (window.uiConfirm ? window.uiConfirm(o) : Promise.resolve(o.input ? window.prompt(o.message, '') : window.confirm(o.message)));

  // fetch JSON; lempar Error berisi pesan dari server
  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: body ? new URLSearchParams(body) : undefined,
    });
    if (res.status === 401) { window.location.href = '/login'; throw new Error('Sesi berakhir.'); }
    let data = {};
    try { data = await res.json(); } catch { /* bukan JSON */ }
    if (!res.ok) throw Object.assign(new Error(data.error || 'Terjadi kesalahan.'), { status: res.status, data });
    return data;
  }

  /* ----------------------------- Potongan HTML ---------------------------- */

  const html = {
    badge: (s) => `<span class="badge status-${esc(s)}">${esc(STATUS_LABEL[s] || s)}</span>`,
    progress: (o) => {
      const t = o.target || 10;
      const c = Math.min(o.clicks || 0, t);
      return `<span class="progress ${c >= t ? 'done' : ''}" data-progress title="Klik Go to link: ${c} dari ${t}">
        <span class="progress-text">${c}/${t}</span>
        <span class="progress-bar"><span style="width:${Math.round((c / t) * 100)}%"></span></span></span>`;
    },
    link: (l, max) =>
      `<a href="${esc(l)}" target="_blank" rel="noopener noreferrer nofollow" title="${esc(l)}" class="link-text">${esc(shortLink(l, max))}</a>`,
    go: (l, clickUrl) =>
      `<a href="${esc(l)}" target="_blank" rel="noopener noreferrer nofollow" class="btn btn-sm btn-go" data-click-url="${esc(clickUrl)}">Go to link ↗</a>`,
    statusSelect: (o) =>
      `<select class="status-select status-${esc(o.status)}" data-status-select aria-label="Ubah status">${Object.entries(STATUS_LABEL)
        .map(([k, v]) => `<option value="${k}"${k === o.status ? ' selected' : ''}>${v}</option>`)
        .join('')}</select>`,
    stack: (top, bottom) => `<div class="cell-stack">${top}<br><small class="muted">${bottom}</small></div>`,
    payBadge: (p) => `<span class="badge pay-${esc(p || 'unpaid')}">${esc(PAYMENT_LABEL[p] || PAYMENT_LABEL.unpaid)}</span>`,
    paymentSelect: (o) => {
      const p = o.paymentStatus || 'unpaid';
      return `<select class="status-select pay-${esc(p)}" data-payment-select aria-label="Ubah status pembayaran">${Object.entries(PAYMENT_LABEL)
        .map(([k, v]) => `<option value="${k}"${k === p ? ' selected' : ''}>${v}</option>`)
        .join('')}</select>`;
    },
    // Tanda laporan kurang (tampil selama order belum Selesai lagi)
    reportChip: (o) => (o.report && o.status !== 'completed'
      ? `<span class="report-chip" title="${esc(o.report.note || 'Dilaporkan kurang oleh user')}">⚠ Lapor kurang ${Number(o.report.short) || ''}${o.report.note ? ` · ${esc(o.report.note.length > 40 ? `${o.report.note.slice(0, 40)}…` : o.report.note)}` : ''}</span>`
      : ''),
    roleBadge: (r) => `<span class="badge badge-${esc(r)}">${esc(r)}</span>`,
    // Status pengiriman ke server API (menu Server)
    dispatchChip: (o) => {
      const d = o.dispatch;
      if (!d) return '';
      if (d.status === 'sent') {
        return `<span class="dispatch-chip is-sent" title="Diproses server ${esc(d.server || '')}${d.sentAt ? ` sejak ${esc(fmtDateTime(d.sentAt))}` : ''}${d.resend ? ' · Kirim ulang diminta: job baru dikirim setelah job ini selesai' : ''}">🖥 ${esc(d.server || 'server')}${d.jobId ? ` · job ${esc(d.jobId)}` : ''}${d.resend ? ' · ↻ antre' : ''}</span>`;
      }
      if (d.status === 'done') return `<span class="dispatch-chip is-stalled" title="${esc(d.lastError || 'Job selesai, order belum mencapai target')}">⏹ Job selesai${d.server ? ` di ${esc(d.server)}` : ''}</span>`;
      if (d.status === 'stalled') return `<span class="dispatch-chip is-stalled" title="${esc(d.lastError || 'Pengiriman ulang dihentikan')}">⚠ Macet di server</span>`;
      if (d.status === 'sending') return `<span class="dispatch-chip">⇡ Mengirim ke ${esc(d.server || 'server')}…</span>`;
      const fail = d.attempts ? ` · gagal ${d.attempts}×` : '';
      if (d.assignedServer) return `<span class="dispatch-chip is-queued" title="${esc(d.lastError || `Order ini hanya dikirim ke ${d.assignedServer}: menunggu server itu kosong`)}">⏳ Menunggu ${esc(d.assignedServer)}${fail}</span>`;
      return `<span class="dispatch-chip is-queued" title="${esc(d.lastError || 'Menunggu server yang sedang kosong')}">⏳ Antre server${fail}</span>`;
    },
  };

  // Hanya teks untuk tipe 'display'; tipe lain (sort/filter) pakai nilai mentah
  const displayOnly = (fn, raw = (d) => d) => (d, type, row) => (type === 'display' ? fn(d, row) : raw(d, row));

  /* ------------------------------ Opsi dasar ------------------------------ */

  function baseOptions(table, opts) {
    const titles = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    return {
      language: LANG,
      autoWidth: false,
      rowId: (d) => `row-${d.id}`,
      pageLength: 10,
      // Label kolom untuk tampilan kartu di mobile
      createdRow(row) {
        [...row.cells].forEach((td, i) => { if (titles[i]) td.dataset.label = titles[i]; });
      },
      ...opts,
      columnDefs: [...(opts.columnDefs || []), { targets: '_all', className: 'dt-left' }],
    };
  }

  // Tabel server-side: kirim parameter datar ke endpoint JSON kita
  const serverAjax = (url, extra) => (data, callback) => {
    const ord = data.order && data.order[0];
    const params = new URLSearchParams({
      draw: data.draw,
      start: data.start,
      length: data.length,
      q: data.search.value || '',
      col: ord ? data.columns[ord.column].name || '' : '',
      dir: ord ? ord.dir : 'desc',
      ...extra(),
    });
    api('GET', `${url}?${params}`)
      .then(callback)
      .catch((err) => {
        toast(err.message, 'error');
        callback({ draw: data.draw, recordsTotal: 0, recordsFiltered: 0, data: [] });
      });
  };

  function flashRow(node) {
    if (!node) return;
    node.classList.remove('row-flash');
    void node.offsetWidth;
    node.classList.add('row-flash');
  }

  // Perbarui satu baris di tempat (tanpa memuat ulang tabel). Return false jika baris tidak terlihat.
  function patchRow(dt, patch, { bump = false } = {}) {
    const row = dt.row(`#row-${patch.id}`);
    if (!row.any()) return false;
    const { user, ...changes } = patch; // payload event hanya berisi id user; pertahankan data user di baris
    row.data({ ...row.data(), ...changes });
    const node = row.node();
    flashRow(node);
    if (bump) node?.querySelector('[data-progress]')?.classList.add('bump');
    return true;
  }

  // Kotak pencarian tabel order: jika yang ditempel/diketik berupa link berisi code=, ganti dengan code-nya
  function codeFromSearch(q) {
    const m = /[?&]code=([^&#\s]+)/i.exec(q || '');
    if (!m) return null;
    try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim() || null; } catch { return m[1]; }
  }
  function searchByCode(dt) {
    const box = dt.table().container();
    // capture: berjalan sebelum handler DataTables pada input, jadi DataTables langsung mencari code-nya
    box.addEventListener('input', (e) => {
      const input = e.target;
      if (!input.matches('.dt-search input')) return;
      const code = codeFromSearch(input.value);
      if (code && code !== input.value) input.value = code;
    }, true);
  }

  /* ------------------------------ Realtime ------------------------------ */

  const live = (() => {
    const handlers = [];
    const setState = (state) =>
      document.querySelectorAll('[data-live]').forEach((el) => {
        el.dataset.state = state;
        el.title = state === 'on' ? 'Terhubung: data diperbarui otomatis' : 'Menyambungkan ulang…';
      });
    let wasDown = false;
    const es = new EventSource('/events');
    es.onopen = () => {
      setState('on');
      if (wasDown) handlers.forEach((h) => h('resync', {})); // ambil ulang data setelah koneksi pulih
      wasDown = false;
    };
    es.onerror = () => { setState('off'); wasDown = true; };
    ['order', 'user', 'file', 'payment', 'webhook'].forEach((channel) =>
      es.addEventListener(channel, (e) => {
        let data;
        try { data = JSON.parse(e.data); } catch { return; }
        handlers.forEach((h) => h(channel, data));
      })
    );
    window.addEventListener('pagehide', () => es.close());
    return { on: (h) => handlers.push(h) };
  })();

  /* ------------------------- Admin: tabel order ------------------------- */

  const ordersTable = document.querySelector('table[data-table="admin-orders"]');
  if (ordersTable) {
    let status = ordersTable.dataset.status || '';
    const totalEl = document.querySelector('[data-total]');

    const dt = new DataTable(ordersTable, baseOptions(ordersTable, {
      serverSide: true,
      searchDelay: 350,
      lengthMenu: [10, 25, 50, 100],
      order: [[0, 'desc']],
      language: { ...LANG, searchPlaceholder: 'Cari code, link, nama, atau username…' },
      search: { search: new URLSearchParams(window.location.search).get('q') || '' }, // mis. dari menu Pembayaran
      ajax: serverAjax('/admin/api/orders', () => ({ status })),
      columns: [
        { data: 'createdAt', name: 'createdAt', render: (d) => html.stack(fmtDate(d), fmtTime(d)) },
        {
          data: 'user', orderable: false,
          render: (u) => (u ? html.stack(`<strong>${esc(u.name)}</strong>`, `@${esc(u.username)}`) : '<span class="muted">(dihapus)</span>'),
        },
        {
          data: 'link', name: 'clicks',
          render: (l, t, o) =>
            `<div class="link-stack">${html.link(l, 45)}${o.code ? `<span class="code-chip" title="Code">Code: <b>${esc(o.code)}</b></span>` : ''}${html.reportChip(o)}${html.dispatchChip(o)}<div class="go-row">${html.go(l, `/admin/orders/${o.id}/click`)}${html.progress(o)}</div></div>`,
        },
        { data: 'status', name: 'status', render: (s, t, o) => html.statusSelect(o) },
        { data: 'paymentStatus', name: 'paymentStatus', render: (p, t, o) => html.paymentSelect(o) },
        {
          data: null, orderable: false, className: 'actions dt-right',
          render: (d, t, o) => {
            const active = ['pending', 'processing'].includes(o.status);
            const canSend = active && (!o.dispatch || ['sent', 'done', 'stalled'].includes(o.dispatch.status) && !o.dispatch.resend);
            const send = canSend
              ? `<button type="button" class="btn btn-sm" data-dispatch-order="${esc(o.id)}" title="${o.dispatch && (o.dispatch.assignedServer || o.dispatch.server) ? `Kirim lagi ke ${esc(o.dispatch.assignedServer || o.dispatch.server)} (order tidak dipindah ke server lain)` : 'Kirim order ini ke server yang sedang kosong'}">${o.dispatch ? 'Kirim ulang' : 'Kirim ke server'}</button>`
              : '';
            return `${send}<button type="button" class="btn btn-sm btn-danger" data-delete-order="${esc(o.id)}">Hapus</button>`;
          },
        },
      ],
      drawCallback(settings) { if (totalEl) totalEl.textContent = new DataTable.Api(settings).page.info().recordsDisplay; },
    }));
    searchByCode(dt);

    const reload = debounce(() => dt.ajax.reload(null, false), 250);

    // Tab status tanpa memuat ulang halaman
    document.querySelectorAll('[data-status-tab]').forEach((tab) =>
      tab.addEventListener('click', (e) => {
        e.preventDefault();
        status = tab.dataset.statusTab;
        document.querySelectorAll('[data-status-tab]').forEach((t) => t.classList.toggle('active', t === tab));
        history.replaceState(null, '', status ? `?status=${status}` : window.location.pathname);
        dt.ajax.reload();
      })
    );

    const applyOrder = (o, opts) => {
      const visible = patchRow(dt, o, opts);
      if (!visible || (status && o.status !== status)) reload();
    };

    // Ubah status langsung dari tabel
    ordersTable.addEventListener('change', async (e) => {
      const sel = e.target.closest('[data-status-select], [data-payment-select]');
      if (!sel) return;
      const id = sel.closest('tr').id.replace('row-', '');
      const isPay = sel.matches('[data-payment-select]');
      try {
        const res = isPay
          ? await api('PATCH', `/admin/orders/${id}/payment`, { paymentStatus: sel.value })
          : await api('PATCH', `/admin/orders/${id}/status`, { status: sel.value });
        toast(res.message);
        applyOrder(res.order);
      } catch (err) {
        toast(err.message, 'error');
        reload();
      }
    });

    // Tambah order dari admin
    const orderForm = document.querySelector('[data-order-form]');
    if (orderForm) {
      const formError = orderForm.querySelector('[data-order-form-error]');
      orderForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = orderForm.querySelector('[data-order-submit]');
        const f = orderForm.elements;
        formError.hidden = true;
        btn.disabled = true;
        try {
          const r = await api('POST', '/admin/orders', {
            user: f.user.value, links: f.links.value, target: f.target.value,
            paymentStatus: f.paymentStatus.value, dispatch: f.dispatch.checked ? 'on' : '',
          });
          toast(r.message);
          f.links.value = '';
          orderForm.closest('dialog').close();
          dt.ajax.reload();
        } catch (err) {
          formError.textContent = err.message;
          formError.hidden = false;
        } finally {
          btn.disabled = false;
        }
      });
    }

    ordersTable.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-dispatch-order]');
      if (!btn) return;
      if (btn.textContent === 'Kirim ulang'
        && !(await confirmUI({ title: 'Kirim ulang order?', message: 'Order ini sudah dikirim ke server. Kirim ulang akan mengirimnya lagi ke server yang sama setelah server itu kosong (tidak dipindah ke server lain).', okText: 'Kirim ulang' }))) return;
      btn.disabled = true;
      try {
        toast((await api('POST', `/admin/orders/${btn.dataset.dispatchOrder}/dispatch`)).message);
        reload();
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    });

    ordersTable.addEventListener('click', async (e) => {
      const del = e.target.closest('[data-delete-order]');
      if (!del) return;
      if (!(await confirmUI({ title: 'Hapus order?', message: 'Order ini akan dihapus permanen dan tidak bisa dikembalikan.', tone: 'danger', okText: 'Hapus' }))) return;
      try {
        toast((await api('DELETE', `/admin/orders/${del.dataset.deleteOrder}`)).message);
        reload();
      } catch (err) { toast(err.message, 'error'); }
    });

    // Klik "Go to link": link dibuka browser (tab baru), counter dicatat di server
    const onGo = async (e) => {
      const a = e.target.closest('a[data-click-url]');
      if (!a || (e.type === 'auxclick' && e.button !== 1)) return;
      try {
        const res = await api('POST', a.dataset.clickUrl);
        applyOrder(res.order, { bump: res.counted });
        if (res.counted && res.order.status === 'completed') toast('Order mencapai target dan otomatis dinyatakan Selesai.');
      } catch (err) { toast(err.message, 'error'); }
    };
    ordersTable.addEventListener('click', onGo);
    ordersTable.addEventListener('auxclick', onGo);

    live.on((channel, d) => {
      if (channel === 'resync') return reload();
      if (channel !== 'order') return;
      if (d.type === 'updated' && d.order) applyOrder(d.order, { bump: true });
      else reload();
    });
  }

  /* ------------------------ Admin: history webhook ------------------------ */

  const whTable = document.querySelector('table[data-table="admin-webhooks"]');
  if (whTable) {
    let server = whTable.dataset.server || '';
    let result = whTable.dataset.result || '';
    const totalEl = document.querySelector('[data-total]');
    const RESULT = {
      counted: ['+1 dihitung', 'badge-ok'],
      no_order: ['Order tidak ada', 'badge-danger'],
      order_done: ['Order sudah selesai', 'badge-off'],
      failed: ['Game gagal', 'badge-danger'],
      ignored: ['Diabaikan', 'badge-off'],
    };
    const resultBadge = (e) => {
      const [label, cls] = RESULT[e.result] || [e.result, 'badge-off'];
      const extra = e.resultCode ? ` <small class="muted">${esc(e.message || `code ${e.resultCode}`)}</small>`
        : e.result === 'ignored' && e.event ? ` <small class="muted">${esc(e.event)}</small>` : '';
      return `<span class="badge ${cls}">${esc(label)}</span>${extra}`;
    };
    const num = (v) => (v == null ? '' : Number(v).toLocaleString('id-ID'));
    // Nilai game ini + total akun di bawahnya, mis. "+120" / "total 1.450"
    const gainHtml = (v, total) => {
      if (v == null && total == null) return '<span class="muted">–</span>';
      const top = v == null ? '–' : `${v > 0 ? '+' : ''}${num(v)}`;
      return total == null ? top : html.stack(top, `total ${num(total)}`);
    };
    const sourceHtml = (s, e = {}) => {
      const app = [e.host, e.appVersion ? `v${e.appVersion}` : ''].filter(Boolean).join(' · ');
      const appHtml = app ? `<small class="muted" title="PC · versi aplikasi">${esc(app)}</small>` : '';
      if (!s || !s.ip) return appHtml || '<span class="muted">–</span>';
      return `<div class="source-cell"><span class="code-text">${esc(s.ip)}</span>${s.country ? ` <small class="muted">${esc(s.country)}</small>` : ''}${appHtml ? `<br>${appHtml}` : ''} ${s.userAgent ? `<small class="muted source-ua" title="${esc(s.userAgent)}">${esc(s.userAgent)}</small>` : ''}</div>`;
    };
    const updateCounts = (counts = {}) =>
      document.querySelectorAll('[data-wh-count]').forEach((el) => {
        const n = counts[el.dataset.whCount] || 0;
        el.textContent = n ? n.toLocaleString('id-ID') : '';
      });

    const ajax = serverAjax('/admin/webhooks/api', () => ({ server, result }));
    const dt = new DataTable(whTable, baseOptions(whTable, {
      serverSide: true,
      searchDelay: 350,
      pageLength: 25,
      lengthMenu: [25, 50, 100],
      order: [[0, 'desc']],
      language: { ...LANG, emptyTable: 'Belum ada event webhook.', searchPlaceholder: 'Cari code, IGG ID, IP…' },
      ajax: (data, callback) => ajax(data, (json) => { updateCounts(json.last24h); callback(json); }),
      columns: [
        { data: 'at', name: 'createdAt', className: 'nowrap', render: (d, t, e) => html.stack(fmtDate(e.eventTime || d), new Date(e.eventTime || d).toLocaleTimeString('id-ID')) },
        { data: 'server', orderable: false, render: (s) => (s ? `<a href="/admin/server/${esc(s.id)}">${esc(s.name)}</a>` : '<span class="muted">(dihapus)</span>') },
        { data: 'source', orderable: false, render: (s, t, e) => sourceHtml(s, e) },
        { data: 'iggId', name: 'iggId', render: (v) => (v ? `<span class="code-text">${esc(v)}</span>` : '<span class="muted">–</span>') },
        {
          data: 'urlCode', name: 'urlCode',
          render: (v) => (v ? `<a href="/admin/orders?q=${encodeURIComponent(v)}" class="code-text" title="Lihat order dengan code ini">${esc(v)}</a>` : '<span class="muted">–</span>'),
        },
        { data: 'gems', name: 'gems', className: 'num', render: (v, t, e) => gainHtml(v, e.totalGems) },
        { data: 'marks', name: 'marks', className: 'num', render: (v, t, e) => gainHtml(v, e.allMarks) },
        { data: 'playsLeft', name: 'playsLeft', className: 'num', render: (v) => (v == null ? '<span class="muted">–</span>' : num(v)) },
        { data: 'result', name: 'result', render: (r, t, e) => resultBadge(e) },
        { data: 'progress', orderable: false, render: (v) => esc(v || '–') },
        { data: null, orderable: false, className: 'actions dt-right', render: (d, t, e) => `<button type="button" class="btn btn-sm" data-wh-detail-btn="${esc(e.id)}">Detail</button>` },
      ],
      drawCallback(settings) { if (totalEl) totalEl.textContent = new DataTable.Api(settings).page.info().recordsDisplay.toLocaleString('id-ID'); },
    }));
    searchByCode(dt);
    const reload = debounce(() => dt.ajax.reload(null, false), 400);

    const syncUrl = () => {
      const q = new URLSearchParams();
      if (server) q.set('server', server);
      if (result) q.set('result', result);
      history.replaceState(null, '', q.toString() ? `?${q}` : window.location.pathname);
    };
    document.querySelectorAll('[data-wh-result]').forEach((tab) =>
      tab.addEventListener('click', (e) => {
        e.preventDefault();
        result = tab.dataset.whResult;
        document.querySelectorAll('[data-wh-result]').forEach((t) => t.classList.toggle('active', t === tab));
        syncUrl();
        dt.ajax.reload();
      })
    );
    document.querySelector('[data-wh-server]')?.addEventListener('change', (e) => {
      server = e.target.value;
      syncUrl();
      dt.ajax.reload();
    });

    // Detail event
    const dlg = document.getElementById('wh-dialog');
    const box = dlg.querySelector('[data-wh-detail]');
    const kv = (rows) => `<dl class="kv">${rows.filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
    whTable.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-wh-detail-btn]');
      if (!btn) return;
      box.innerHTML = '<p class="muted">Memuat…</p>';
      dlg.showModal();
      try {
        const d = await api('GET', `/admin/webhooks/api/${btn.dataset.whDetailBtn}`);
        const s = d.source || {};
        box.innerHTML = `
          <div class="data-block">
            ${kv([
              ['Diterima', esc(fmtDateTime(d.at))],
              ['Waktu event', d.eventTime ? esc(fmtDateTime(d.eventTime)) : ''],
              ['Server', d.server ? `<a href="/admin/server/${esc(d.server.id)}">${esc(d.server.name)}</a>` : '(dihapus)'],
              ['Event', esc(d.event || '–')],
              ['Hasil', resultBadge(d)],
              ['Order', d.order ? `<a href="/admin/orders?q=${encodeURIComponent(d.order.code || '')}" class="code-text">${esc(d.order.code || d.order.id)}</a> · ${esc(STATUS_LABEL[d.order.status] || d.order.status)} · ${esc(`${d.order.clicks}/${d.order.target}`)}` : ''],
              ['Progres saat itu', esc(d.progress)],
              ['IGG ID', esc(d.iggId)],
              ['Code', esc(d.urlCode)],
              ['Gems', esc(num(d.gems))],
              ['Total gems', esc(num(d.totalGems))],
              ['Marks', esc(num(d.marks))],
              ['Total marks', esc(num(d.allMarks))],
              ['Sisa main', esc(num(d.playsLeft))],
              ['PC (host)', esc(d.host)],
              ['Versi aplikasi', esc(d.appVersion)],
            ])}
            ${d.text ? `<div class="data-sub"><h3>Pesan</h3><pre class="json-raw">${esc(d.text)}</pre></div>` : ''}
            <div class="data-sub"><h3>Asal request</h3>${kv([
              ['IP pengirim', s.ip ? `<span class="code-text">${esc(s.ip)}</span>` : '–'],
              ['Negara', esc(s.country)],
              ['User-Agent', esc(s.userAgent)],
              ['CF-Connecting-IP', esc(s.cfIp)],
              ['X-Forwarded-For', esc(s.forwardedFor)],
              ['Koneksi dari', esc(s.remoteAddress)],
            ])}</div>
            <div class="data-sub"><h3>Payload</h3><pre class="json-raw">${esc(typeof d.payload === 'string' ? d.payload : JSON.stringify(d.payload, null, 2))}</pre></div>
          </div>`;
      } catch (err) {
        box.innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
      }
    });

    live.on((channel, d) => {
      if (channel === 'resync') return reload();
      if (channel === 'webhook' && (!server || d.server === server)) reload();
    });
  }

  /* ------------------------- Admin: tabel users ------------------------- */

  const usersTable = document.querySelector('table[data-table="admin-users"]');
  if (usersTable) {
    const roleFilter = document.querySelector('[data-role-filter]');
    const totalEl = document.querySelector('[data-total]');

    const dt = new DataTable(usersTable, baseOptions(usersTable, {
      serverSide: true,
      searchDelay: 350,
      lengthMenu: [10, 25, 50, 100],
      order: [[4, 'desc']],
      language: { ...LANG, searchPlaceholder: 'Cari nama atau username…' },
      ajax: serverAjax('/admin/api/users', () => ({ role: roleFilter ? roleFilter.value : '' })),
      columns: [
        {
          data: 'name', name: 'name',
          render: (n, t, u) => `<div class="user-cell"><span class="avatar avatar-sm">${esc(initials(n))}</span>${html.stack(
            `<strong>${esc(n)}</strong>${u.isSelf ? ' <small class="muted">(Anda)</small>' : ''}`, `@${esc(u.username)}`)}</div>`,
        },
        { data: 'role', name: 'role', render: html.roleBadge },
        {
          data: 'isActive', name: 'isActive',
          render: (a) => `<span class="badge ${a ? 'badge-ok' : 'badge-off'}">${a ? 'Aktif' : 'Nonaktif'}</span>`,
        },
        {
          data: 'unpaidTotal', orderable: false,
          render: (v, t, u) => {
            const pending = u.pendingCount ? `${u.pendingCount} menunggu verifikasi` : '';
            const price = `${money(u.price, u.currency)}/order${u.customPrice ? '' : ' (default)'}`;
            if (!v) return html.stack(`<span class="muted">${money(0, u.currency)}</span>`, [price, pending].filter(Boolean).join(' · '));
            return html.stack(`<strong class="money due">${money(v, u.currency)}</strong>`, `${u.unpaidCount} × ${price}${pending ? ` · ${pending}` : ''}`);
          },
        },
        { data: 'createdAt', name: 'createdAt', render: fmtDate },
        { data: 'lastLoginAt', name: 'lastLoginAt', render: fmtDate },
        {
          data: null, orderable: false, className: 'actions dt-right',
          render: (d, t, u) =>
            `<a href="/admin/users/${esc(u.id)}/edit" class="btn btn-sm">Edit</a>${u.isSelf ? '' : `
            <button type="button" class="btn btn-sm btn-ghost" data-toggle-user="${esc(u.id)}">${u.isActive ? 'Nonaktifkan' : 'Aktifkan'}</button>
            <button type="button" class="btn btn-sm btn-danger" data-delete-user="${esc(u.id)}" data-name="${esc(u.name)}">Hapus</button>`}`,
        },
      ],
      drawCallback(settings) { if (totalEl) totalEl.textContent = new DataTable.Api(settings).page.info().recordsDisplay; },
    }));

    const reload = debounce(() => dt.ajax.reload(null, false), 250);

    roleFilter?.addEventListener('change', () => {
      history.replaceState(null, '', roleFilter.value ? `?role=${roleFilter.value}` : window.location.pathname);
      dt.ajax.reload();
    });

    usersTable.addEventListener('click', async (e) => {
      const toggle = e.target.closest('[data-toggle-user]');
      const del = e.target.closest('[data-delete-user]');
      try {
        if (toggle) {
          toast((await api('PATCH', `/admin/users/${toggle.dataset.toggleUser}/toggle`)).message);
          reload();
        } else if (del && await confirmUI({ title: `Hapus user ${del.dataset.name}?`, message: 'Semua order dan bukti bayar milik user ini ikut terhapus. Tindakan ini tidak bisa dibatalkan.', tone: 'danger', okText: 'Hapus user' })) {
          toast((await api('DELETE', `/admin/users/${del.dataset.deleteUser}`)).message);
          reload();
        }
      } catch (err) { toast(err.message, 'error'); }
    });

    live.on((channel) => { if (['user', 'order', 'payment', 'resync'].includes(channel)) reload(); });
  }

  /* ------------------------- Admin: tabel files ------------------------- */

  const filesTable = document.querySelector('table[data-table="admin-files"]');
  if (filesTable) {
    const totalEl = document.querySelector('[data-total]');
    const totalSizeEl = document.querySelector('[data-total-size]');
    const MAX_MB = Number(filesTable.dataset.maxMb) || 50;
    const MAX_FILES = Number(filesTable.dataset.maxFiles) || 10;

    const fmtSize = (b) => {
      if (!b) return '0 B';
      const u = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
      return `${(b / 1024 ** i).toLocaleString('id-ID', { maximumFractionDigits: i ? 1 : 0 })} ${u[i]}`;
    };
    const fileIcon = (name, mime) => {
      const ext = (String(name).split('.').pop() || '').toLowerCase();
      if (/^image\//.test(mime)) return '🖼️';
      if (/^video\//.test(mime)) return '🎬';
      if (/^audio\//.test(mime)) return '🎵';
      if (ext === 'pdf') return '📕';
      if (['zip', 'rar', '7z', 'gz', 'tar'].includes(ext)) return '🗜️';
      if (['xls', 'xlsx', 'csv'].includes(ext)) return '📊';
      if (['doc', 'docx', 'txt', 'md', 'rtf'].includes(ext)) return '📝';
      return '📄';
    };

    const ajax = serverAjax('/admin/files/api', () => ({}));
    const dt = new DataTable(filesTable, baseOptions(filesTable, {
      serverSide: true,
      searchDelay: 350,
      lengthMenu: [10, 25, 50, 100],
      order: [[3, 'desc']],
      language: { ...LANG, searchPlaceholder: 'Cari nama file, tipe, atau pengupload…', emptyTable: 'Belum ada file. Klik Upload file untuk menambahkan.' },
      ajax: (data, callback) => ajax(data, (json) => {
        if (totalSizeEl) totalSizeEl.textContent = fmtSize(json.totalSize || 0);
        callback(json);
      }),
      columns: [
        {
          data: 'name', name: 'name',
          render: (n, t, f) => `<div class="file-cell"><span class="file-icon" aria-hidden="true">${fileIcon(n, f.mimetype)}</span>${html.stack(
            `<strong class="file-name" title="${esc(n)}">${esc(n)}</strong>`, esc(f.mimetype || ''))}</div>`,
        },
        { data: 'size', name: 'size', render: fmtSize },
        {
          data: 'uploadedBy', orderable: false,
          render: (u) => (u ? html.stack(`<strong>${esc(u.name)}</strong>`, `@${esc(u.username)}`) : '<span class="muted">(dihapus)</span>'),
        },
        { data: 'createdAt', name: 'createdAt', render: (d) => html.stack(fmtDate(d), fmtTime(d)) },
        { data: 'downloads', name: 'downloads', render: (n) => `<span class="badge">${Number(n) || 0}×</span>` },
        {
          data: null, orderable: false, className: 'actions dt-right',
          render: (d, t, f) =>
            `<a href="/admin/files/${esc(f.id)}/download" class="btn btn-sm btn-primary" download>⬇ Download</a>
            <button type="button" class="btn btn-sm btn-danger" data-delete-file="${esc(f.id)}" data-name="${esc(f.name)}">Hapus</button>`,
        },
      ],
      drawCallback(settings) { if (totalEl) totalEl.textContent = new DataTable.Api(settings).page.info().recordsDisplay; },
    }));

    const reload = debounce(() => dt.ajax.reload(null, false), 250);

    filesTable.addEventListener('click', async (e) => {
      const del = e.target.closest('[data-delete-file]');
      if (!del) return;
      if (!(await confirmUI({ title: 'Hapus file?', message: `"${del.dataset.name}" akan dihapus permanen dari server.`, tone: 'danger', okText: 'Hapus' }))) return;
      try {
        toast((await api('DELETE', `/admin/files/${del.dataset.deleteFile}`)).message);
        reload();
      } catch (err) { toast(err.message, 'error'); }
    });

    live.on((channel) => { if (channel === 'file' || channel === 'resync') reload(); });

    /* ---- Upload bertahap (chunked): aman dari batas ukuran request Cloudflare ---- */
    const form = document.querySelector('[data-upload-form]');
    if (form) {
      const input = form.querySelector('[data-file-input]');
      const zone = form.querySelector('[data-dropzone]');
      const list = form.querySelector('[data-file-list]');
      const prog = form.querySelector('[data-upload-progress]');
      const bar = form.querySelector('[data-upload-bar]');
      const text = form.querySelector('[data-upload-text]');
      const submit = form.querySelector('[data-upload-submit]');
      const dialog = form.closest('dialog');
      const MAX_RETRY = 6;
      let job = null; // upload yang sedang berjalan

      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const tooBig = (f) => f.size > MAX_MB * 1024 * 1024;
      const problem = (files) => {
        if (!files.length) return 'Pilih minimal satu file.';
        if (files.length > MAX_FILES) return `Maksimal ${MAX_FILES} file sekali upload.`;
        const big = files.find(tooBig);
        if (big) return `"${big.name}" melebihi ${fmtSize(MAX_MB * 1024 * 1024)}.`;
        return null;
      };
      const renderList = () => {
        const files = [...input.files];
        list.hidden = !files.length;
        list.innerHTML = files
          .map((f, i) => `<li data-i="${i}" class="${tooBig(f) ? 'too-big' : ''}"><span>${fileIcon(f.name, f.type)} ${esc(f.name)}</span><small class="muted" data-state>${fmtSize(f.size)}</small></li>`)
          .join('');
      };
      const markFile = (i, cls, label) => {
        const li = list.querySelector(`li[data-i="${i}"]`);
        if (!li) return;
        li.classList.remove('active', 'done', 'failed');
        if (cls) li.classList.add(cls);
        if (label) li.querySelector('[data-state]').textContent = label;
      };
      const setProgress = (done, total, label) => {
        const pct = total ? Math.min(100, Math.floor((done / total) * 100)) : 100;
        bar.style.width = `${pct}%`;
        text.textContent = label || `${pct}%`;
      };
      const reset = () => {
        form.reset();
        submit.textContent = 'Upload';
        renderList();
        prog.hidden = true;
        setProgress(0, 1, '0%');
      };

      input.addEventListener('change', () => { submit.textContent = 'Upload'; renderList(); });
      ['dragenter', 'dragover'].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.add('drag'); }));
      ['dragleave', 'drop'].forEach((t) => zone.addEventListener(t, () => zone.classList.remove('drag')));
      zone.addEventListener('drop', (e) => {
        e.preventDefault();
        if (job) return;
        if (e.dataTransfer?.files?.length) { input.files = e.dataTransfer.files; renderList(); }
      });
      dialog?.addEventListener('close', () => { if (!job) reset(); });

      // Saat upload berjalan: tombol Batal/✕/Esc membatalkan upload (dengan konfirmasi)
      const askCancel = (e) => {
        if (!job) return;
        e.preventDefault();
        e.stopPropagation();
        confirmUI({ title: 'Batalkan upload?', message: 'Upload yang sedang berjalan akan dihentikan. File yang sudah selesai tetap tersimpan.', tone: 'danger', okText: 'Batalkan upload', cancelText: 'Lanjutkan' })
          .then((yes) => { if (yes) job?.cancel(); });
      };
      form.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) askCancel(e); }, true);
      dialog?.addEventListener('cancel', askCancel);
      window.addEventListener('beforeunload', (e) => { if (job) { e.preventDefault(); e.returnValue = ''; } });

      // Kirim satu potongan (PUT byte mentah) dengan progress per byte
      const sendChunk = (url, blob, onProgress) => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        job.xhr = xhr;
        xhr.open('PUT', url);
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (ev) => onProgress(ev.loaded);
        xhr.onloadend = () => {
          job && (job.xhr = null);
          let res = {};
          try { res = JSON.parse(xhr.responseText); } catch { /* bukan JSON */ }
          if (xhr.status >= 200 && xhr.status < 300) return resolve(res);
          reject(Object.assign(new Error(res.error || (xhr.status ? `Gagal (${xhr.status}).` : 'Koneksi terputus.')), { status: xhr.status, data: res }));
        };
        xhr.send(blob);
      });

      async function uploadOne(file, i, doneBefore, totalBytes) {
        const init = await api('POST', '/admin/files/uploads', { name: file.name, size: file.size, type: file.type || '' });
        const url = `/admin/files/uploads/${init.uploadId}`;
        job.uploadUrl = url;
        let received = 0;
        let fails = 0;
        const show = (bytes) => {
          setProgress(doneBefore + bytes, totalBytes,
            `${job.files.length > 1 ? `File ${i + 1}/${job.files.length} · ` : ''}${fmtSize(doneBefore + bytes)} / ${fmtSize(totalBytes)}`);
          markFile(i, 'active', file.size ? `${Math.floor((bytes / file.size) * 100)}%` : '…');
        };
        show(0);

        while (received < file.size) {
          if (job.cancelled) throw new Error('Dibatalkan.');
          const blob = file.slice(received, received + init.chunkSize);
          try {
            const res = await sendChunk(`${url}?offset=${received}`, blob, (loaded) => show(received + loaded));
            received = res.received;
            fails = 0;
          } catch (err) {
            if (job.cancelled) throw new Error('Dibatalkan.');
            if (err.status === 401) { window.location.href = '/login'; throw err; }
            if ([403, 404, 413, 422].includes(err.status)) throw err; // tidak bisa diulang
            if (typeof err.data?.received === 'number') received = err.data.received; // posisi dari server (409)
            if (err.status === 409) { if (++fails > MAX_RETRY) throw err; await sleep(500); continue; }
            if (++fails > MAX_RETRY) throw new Error(`${err.message} Sudah dicoba ${MAX_RETRY} kali.`);
            markFile(i, 'active', `mencoba lagi (${fails})…`);
            await sleep(Math.min(1000 * 2 ** (fails - 1), 15000));
            // Tanyakan ke server sampai mana data sudah diterima, lalu lanjutkan dari sana
            try { received = (await api('GET', url)).received; } catch (e) { if (e.status === 404) throw e; }
          }
          show(received);
        }
        setProgress(doneBefore + file.size, totalBytes, 'Menyimpan…');
        const done = await api('POST', `${url}/complete`);
        job.uploadUrl = null;
        return done;
      }

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (job) return;
        const files = [...input.files];
        const err = problem(files);
        if (err) return toast(err, 'error');

        job = {
          files, cancelled: false, xhr: null, uploadUrl: null,
          cancel() {
            this.cancelled = true;
            this.xhr?.abort();
          },
        };
        submit.disabled = true;
        input.disabled = true;
        prog.hidden = false;

        const totalBytes = files.reduce((n, f) => n + f.size, 0);
        let doneBytes = 0;
        const ok = [];
        const failed = [];
        const failedFiles = [];
        for (let i = 0; i < files.length; i++) {
          if (job.cancelled) { markFile(i, 'failed', 'dibatalkan'); continue; }
          try {
            await uploadOne(files[i], i, doneBytes, totalBytes);
            ok.push(files[i].name);
            markFile(i, 'done', 'selesai ✓');
          } catch (er) {
            failed.push(`${files[i].name}: ${er.message}`);
            failedFiles.push(files[i]);
            markFile(i, 'failed', job.cancelled ? 'dibatalkan' : 'gagal');
            if (job.uploadUrl) api('DELETE', job.uploadUrl).catch(() => {}); // buang potongan di server
            job.uploadUrl = null;
          }
          doneBytes += files[i].size;
        }

        const cancelled = job.cancelled;
        job = null;
        submit.disabled = false;
        input.disabled = false;
        if (ok.length) reload();

        if (cancelled) {
          toast(ok.length ? `Upload dibatalkan. ${ok.length} file sudah tersimpan.` : 'Upload dibatalkan.', 'error');
          reset();
        } else if (!failed.length) {
          toast(ok.length === 1 ? `File "${ok[0]}" berhasil diupload.` : `${ok.length} file berhasil diupload.`);
          dialog?.close();
          reset();
        } else {
          prog.hidden = true;
          toast(`${ok.length ? `${ok.length} file berhasil, ` : ''}${failed.length} gagal. ${failed.join(' · ')}`, 'error');
          // Sisakan hanya file yang gagal agar bisa langsung dicoba lagi dengan tombol Upload
          try {
            const keep = new DataTransfer();
            failedFiles.forEach((f) => keep.items.add(f));
            input.files = keep.files;
            renderList();
            submit.textContent = 'Coba lagi';
          } catch { /* browser lama: pilih ulang file */ }
        }
      });
    }
  }

  /* --------------------------- Admin: pembayaran --------------------------- */

  const payUsersTable = document.querySelector('table[data-table="admin-pay-users"]');
  const payHistoryTable = document.querySelector('table[data-table="admin-pay-history"]');
  if (payUsersTable && payHistoryTable) {
    const showAll = document.querySelector('[data-show-all]');
    const userCell = (u) =>
      u && u.name ? html.stack(`<strong>${esc(u.name)}</strong>`, `@${esc(u.username)}`) : '<span class="muted">(user dihapus)</span>';

    const dtUsers = new DataTable(payUsersTable, baseOptions(payUsersTable, {
      serverSide: true,
      searchDelay: 350,
      lengthMenu: [10, 25, 50, 100],
      order: [[1, 'desc']],
      language: { ...LANG, searchPlaceholder: 'Cari nama atau username…', emptyTable: 'Tidak ada tagihan. Semua order sudah dibayar 🎉', zeroRecords: 'Tidak ada user yang cocok' },
      ajax: serverAjax('/admin/payments/api/users', () => ({ show: showAll?.checked ? 'all' : '' })),
      columns: [
        { data: 'name', name: 'name', render: (n, t, r) => userCell(r) },
        { data: 'unpaidCount', name: 'unpaidCount', render: (n) => (n ? `<span><strong>${n}</strong> order</span>` : '<span class="muted">0</span>') },
        {
          data: 'unpaidTotal', orderable: false,
          render: (v, t, r) => html.stack(v ? `<strong class="money due">${money(v, r.currency)}</strong>` : `<span class="muted">${money(0, r.currency)}</span>`,
            `× ${money(r.price, r.currency)}/order${r.customPrice ? '' : ' (default)'}`),
        },
        { data: 'paidTotals', name: 'paidTotal', render: (v, t, r) => html.stack(`<span class="money">${Object.values(v || {}).some(Boolean) ? moneyTotals(v) : money(0, r.currency)}</span>`, `${r.paidCount} order`) },
        { data: 'lastOrderAt', name: 'lastOrderAt', render: (d) => (d ? html.stack(fmtDate(d), fmtTime(d)) : '-') },
        {
          data: null, orderable: false, className: 'actions dt-right',
          render: (d, t, r) =>
            `<a class="btn btn-sm btn-ghost" href="/admin/orders?q=${encodeURIComponent(r.username || '')}" data-orders-of="${esc(r.username || '')}">Order</a>${r.unpaidCount
              ? ` <button type="button" class="btn btn-sm btn-primary" data-pay-user="${esc(r.id)}" data-name="${esc(r.name || 'user')}" data-count="${r.unpaidCount}" data-total="${r.unpaidTotal}" data-currency="${esc(r.currency)}">✓ Tandai lunas</button>`
              : ''}`,
        },
      ],
    }));

    const dtHistory = new DataTable(payHistoryTable, baseOptions(payHistoryTable, {
      serverSide: true,
      searchDelay: 350,
      lengthMenu: [10, 25, 50, 100],
      order: [[0, 'desc']],
      language: { ...LANG, searchPlaceholder: 'Cari code, nama, atau username…', emptyTable: 'Belum ada pembayaran.' },
      ajax: serverAjax('/admin/payments/api/history', () => ({})),
      columns: [
        { data: 'paidAt', name: 'paidAt', render: (d) => html.stack(fmtDate(d), fmtTime(d)) },
        { data: 'user', orderable: false, render: userCell },
        { data: 'code', name: 'code', render: (c) => (c ? `<span class="code-text">${esc(c)}</span>` : '<span class="muted">—</span>') },
        { data: 'status', orderable: false, render: html.badge },
        { data: 'paidAmount', name: 'paidAmount', render: (v, t, o) => `<strong class="money paid">${money(v, o.paidCurrency)}</strong>` },
        {
          data: null, orderable: false, className: 'actions dt-right',
          render: (d, t, o) => `<button type="button" class="btn btn-sm btn-ghost" data-unpay="${esc(o.id)}" data-code="${esc(o.code || '')}">Batalkan</button>`,
        },
      ],
    }));

    /* ---- Verifikasi bukti bayar ---- */
    const verifyTable = document.querySelector('table[data-table="admin-pay-verify"]');
    const verifyStatus = document.querySelector('[data-verify-status]');
    const REVIEW_LABEL = { pending: 'Menunggu verifikasi', approved: 'Disetujui', rejected: 'Ditolak', expired: 'Kedaluwarsa', cancelled: 'Dibatalkan' };
    const QRIS_LABEL = { pending: 'Menunggu pembayaran', approved: 'Lunas (otomatis)' };
    const isQris = (p) => p.gateway === 'duitku';
    const reviewBadge = (p) => {
      const label = (isQris(p) && QRIS_LABEL[p.status]) || REVIEW_LABEL[p.status] || p.status;
      const b = `<span class="badge review-${esc(p.status)}">${esc(label)}</span>`;
      const by = p.reviewedBy ? `oleh @${esc(p.reviewedBy.username)}` : isQris(p) && p.status === 'pending' && p.expiresAt ? `berlaku s.d. ${esc(fmtTime(p.expiresAt))}` : '';
      const note = p.note ? `“${esc(p.note)}”` : '';
      return [by, note].some(Boolean) ? html.stack(b, [by, note].filter(Boolean).join(' · ')) : b;
    };
    const codesText = (codes) => {
      const list = (codes || []).filter(Boolean);
      return list.length > 3 ? `${list.slice(0, 3).join(', ')} +${list.length - 3}` : list.join(', ');
    };
    const dtVerify = verifyTable && new DataTable(verifyTable, baseOptions(verifyTable, {
      serverSide: true,
      searchDelay: 350,
      lengthMenu: [10, 25, 50, 100],
      order: [[0, 'desc']],
      language: { ...LANG, searchPlaceholder: 'Cari code, nama, atau username…', emptyTable: 'Tidak ada data pembayaran.' },
      ajax: serverAjax('/admin/payments/api/verifications', () => ({ status: verifyStatus ? verifyStatus.value : 'pending' })),
      columns: [
        { data: 'createdAt', name: 'createdAt', render: (d) => html.stack(fmtDate(d), fmtTime(d)) },
        { data: 'user', orderable: false, render: userCell },
        {
          data: 'amount', name: 'amount',
          render: (v, t, p) => html.stack(`<strong class="money">${money(v, p.currency)}</strong>`, `${p.count} order${p.codes?.length ? ` · <span class="code-text">${esc(codesText(p.codes))}</span>` : ''}`),
        },
        {
          data: 'proofUrl', orderable: false,
          render: (u, t, p) => (isQris(p)
            ? html.stack(`<span class="badge gw-qris">QRIS · Duitku</span>`, p.reference ? `<span class="code-text">${esc(p.reference)}</span>` : '')
            : `<button type="button" class="proof-thumb" data-view-proof="${esc(p.id)}" title="Lihat bukti bayar"><img src="${esc(u)}" alt="Bukti bayar" loading="lazy"></button>`),
        },
        { data: 'status', orderable: false, render: (s, t, p) => reviewBadge(p) },
        {
          data: null, orderable: false, className: 'actions dt-right',
          render: (d, t, p) => (isQris(p)
            ? (p.status === 'pending' ? `<button type="button" class="btn btn-sm btn-ghost" data-check-qris="${esc(p.id)}">↻ Cek status</button>` : '')
            : p.status === 'pending'
            ? `<button type="button" class="btn btn-sm btn-primary" data-approve="${esc(p.id)}">✓ Setujui</button> <button type="button" class="btn btn-sm btn-danger" data-reject="${esc(p.id)}">Tolak</button>`
            : `<button type="button" class="btn btn-sm btn-ghost" data-view-proof="${esc(p.id)}">Lihat</button>`),
        },
      ],
    }));

    // Ringkasan angka di atas
    const refreshStats = async () => {
      try {
        const st = await api('GET', '/admin/payments/api/summary');
        Object.entries(st).forEach(([key, value]) =>
          document.querySelectorAll(`[data-pay-stat="${key}"]`).forEach((el) => {
            const text = el.hasAttribute('data-money') ? (value && typeof value === 'object' ? moneyTotals(value) : rupiah(value)) : String(value);
            if (el.hasAttribute('data-hide-zero')) el.hidden = !value;
            if (el.textContent !== text) { el.textContent = text; flashRow(el); }
          })
        );
      } catch (err) { toast(err.message, 'error'); }
    };

    const reloadAll = debounce(() => {
      dtVerify?.ajax.reload(null, false);
      dtUsers.ajax.reload(null, false);
      dtHistory.ajax.reload(null, false);
      refreshStats();
    }, 300);

    // Tab tanpa memuat ulang halaman (#verifikasi / #tagihan / #riwayat)
    const tabs = document.querySelectorAll('[data-pay-tab]');
    const TAB_HASH = { verify: '#verifikasi', bills: '#tagihan', history: '#riwayat' };
    const showTab = (name) => {
      tabs.forEach((t) => t.classList.toggle('active', t.dataset.payTab === name));
      document.querySelectorAll('[data-pay-panel]').forEach((p) => { p.hidden = p.dataset.payPanel !== name; });
      ({ verify: dtVerify, bills: dtUsers, history: dtHistory })[name]?.columns.adjust();
      history.replaceState(null, '', TAB_HASH[name]);
    };
    document.querySelectorAll('[data-pay-tab], [data-pay-tab-link]').forEach((t) => t.addEventListener('click', (e) => {
      e.preventDefault();
      showTab(t.dataset.payTab || t.dataset.payTabLink);
    }));
    const fromHash = Object.keys(TAB_HASH).find((k) => TAB_HASH[k] === window.location.hash);
    if (fromHash) showTab(fromHash);
    document.querySelectorAll('[data-hide-zero]').forEach((el) => { el.hidden = !Number(el.textContent); });

    verifyStatus?.addEventListener('change', () => dtVerify.ajax.reload());

    // Setujui / tolak (dari tabel atau dari dialog bukti)
    const proofDialog = document.getElementById('proof-dialog');
    async function reviewPayment(id, approve) {
      let body;
      const row = dtVerify?.row(`#row-${id}`).data();
      const details = row
        ? [['User', row.user ? `${row.user.name} (@${row.user.username})` : '(user dihapus)'], ['Tagihan', `${row.count} order × ${money(row.price, row.currency)}`], ['Total', money(row.amount, row.currency)]]
        : [];
      if (approve) {
        const ok = await confirmUI({ title: 'Setujui pembayaran?', message: 'Semua order di bukti bayar ini akan ditandai Lunas.', details, tone: 'success', okText: '✓ Setujui' });
        if (!ok) return false;
      } else {
        const note = await confirmUI({
          title: 'Tolak bukti bayar?', message: 'Order di bukti ini kembali menjadi Belum bayar dan user bisa mengirim ulang bukti.', details, tone: 'danger', okText: 'Tolak',
          input: { label: 'Alasan penolakan (opsional, terlihat oleh user)', placeholder: 'Contoh: nominal transfer tidak sesuai', maxlength: 300 },
        });
        if (note === null) return false;
        body = { note };
      }
      try {
        toast((await api('POST', `/admin/payments/${id}/${approve ? 'approve' : 'reject'}`, body)).message);
        reloadAll();
        return true;
      } catch (err) { toast(err.message, 'error'); reloadAll(); return false; }
    }
    function openProof(id) {
      const row = dtVerify.row(`#row-${id}`).data();
      if (!row || !proofDialog) return;
      proofDialog.dataset.id = id;
      proofDialog.querySelector('[data-proof-img]').src = row.proofUrl;
      proofDialog.querySelector('[data-proof-full]').href = row.proofUrl;
      proofDialog.querySelector('[data-proof-info]').innerHTML =
        `<div><strong>${row.user ? `${esc(row.user.name)} (@${esc(row.user.username)})` : '(user dihapus)'}</strong> · ${esc(fmtDateTime(row.createdAt))}</div>
         <div>${row.count} order × ${money(row.price, row.currency)} = <strong class="money">${money(row.amount, row.currency)}</strong> · ${esc(row.method)}</div>
         ${row.codes?.length ? `<div class="code-text small">${esc(row.codes.filter(Boolean).join(', '))}</div>` : ''}
         <div>${reviewBadge(row)}</div>`;
      proofDialog.querySelectorAll('[data-proof-approve], [data-proof-reject]').forEach((b) => { b.hidden = row.status !== 'pending'; });
      proofDialog.showModal();
    }
    verifyTable?.addEventListener('click', async (e) => {
      const view = e.target.closest('[data-view-proof]');
      const ok = e.target.closest('[data-approve]');
      const no = e.target.closest('[data-reject]');
      const check = e.target.closest('[data-check-qris]');
      if (check) {
        check.disabled = true;
        try { toast((await api('POST', `/admin/payments/${check.dataset.checkQris}/check`)).message); } catch (err) { toast(err.message, 'error'); }
        check.disabled = false;
        reloadAll();
      } else if (view) openProof(view.dataset.viewProof);
      else if (ok) { ok.disabled = true; if (!(await reviewPayment(ok.dataset.approve, true))) ok.disabled = false; }
      else if (no) { no.disabled = true; if (!(await reviewPayment(no.dataset.reject, false))) no.disabled = false; }
    });
    proofDialog?.querySelector('[data-proof-approve]')?.addEventListener('click', async () => {
      if (await reviewPayment(proofDialog.dataset.id, true)) proofDialog.close();
    });
    proofDialog?.querySelector('[data-proof-reject]')?.addEventListener('click', async () => {
      if (await reviewPayment(proofDialog.dataset.id, false)) proofDialog.close();
    });

    showAll?.addEventListener('change', () => dtUsers.ajax.reload());

    payUsersTable.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-pay-user]');
      if (!btn) return;
      const { name, count, total, currency } = btn.dataset;
      if (!(await confirmUI({ title: 'Tandai lunas?', message: `Semua tagihan milik ${name} akan ditandai Lunas.`, details: [['Jumlah', `${count} order`], ['Total', money(total, currency)]], tone: 'success', okText: '✓ Tandai lunas' }))) return;
      btn.disabled = true;
      try {
        toast((await api('POST', `/admin/payments/users/${btn.dataset.payUser}/pay`)).message);
        reloadAll();
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    });

    payHistoryTable.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-unpay]');
      if (!btn) return;
      if (!(await confirmUI({ title: 'Batalkan pelunasan?', message: `Order ${btn.dataset.code || ''} akan kembali menjadi Belum bayar.`.replace('  ', ' '), tone: 'danger', okText: 'Batalkan pelunasan', cancelText: 'Tutup' }))) return;
      btn.disabled = true;
      try {
        toast((await api('POST', `/admin/payments/orders/${btn.dataset.unpay}/unpay`)).message);
        reloadAll();
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    });

    live.on((channel) => { if (['order', 'user', 'payment', 'resync'].includes(channel)) reloadAll(); });
  }

  /* ---------------------------- Admin: dashboard --------------------------- */

  const dashOrders = document.querySelector('table[data-table="dash-orders"]');
  const dashUsers = document.querySelector('table[data-table="dash-users"]');
  if (dashOrders && dashUsers) {
    const small = { paging: false, searching: false, info: false, order: [], data: [] };

    const dtOrders = new DataTable(dashOrders, baseOptions(dashOrders, {
      ...small,
      language: { ...LANG, emptyTable: 'Belum ada order.' },
      columns: [
        {
          data: 'createdAt', className: 'nowrap',
          render: displayOnly((d, o) => html.stack(o.user ? esc(o.user.name) : '(dihapus)', `${fmtDate(d)} ${fmtTime(d)}`), (d) => new Date(d).getTime()),
        },
        { data: 'link', className: 'link-cell link-cell-sm', render: displayOnly((l) => html.link(l, 32)) },
        { data: 'clicks', render: displayOnly((c, o) => html.progress(o)) },
        { data: 'status', render: displayOnly(html.badge) },
      ],
    }));

    const dtUsers = new DataTable(dashUsers, baseOptions(dashUsers, {
      ...small,
      columns: [
        { data: 'name', render: displayOnly((n, u) => html.stack(`<strong>${esc(n)}</strong>`, `@${esc(u.username)}`)) },
        { data: 'role', render: displayOnly(html.roleBadge) },
        { data: 'createdAt', render: displayOnly(fmtDate, (d) => new Date(d).getTime()) },
      ],
    }));

    const refresh = async () => {
      try {
        const d = await api('GET', '/admin/api/dashboard');
        Object.entries(d.stats).forEach(([key, value]) =>
          document.querySelectorAll(`[data-stat="${key}"]`).forEach((el) => {
            if (el.textContent !== String(value)) { el.textContent = value; flashRow(el); }
          })
        );
        dtOrders.clear().rows.add(d.recentOrders).draw(false);
        dtUsers.clear().rows.add(d.recentUsers).draw(false);
      } catch (err) { toast(err.message, 'error'); }
    };
    refresh();
    live.on(debounce(refresh, 300));
  }

  /* ---------------------------- User: riwayat order --------------------------- */

  const userOrders = document.querySelector('table[data-table="user-orders"]');
  if (userOrders) {
    const dt = new DataTable(userOrders, baseOptions(userOrders, {
      ajax: { url: '/api/orders', dataSrc: 'data' },
      lengthMenu: [10, 25, 50, 100, -1],
      order: [[2, 'desc']],
      language: { ...LANG, searchPlaceholder: 'Cari code atau tempel link…', emptyTable: 'Belum ada order. Klik + Order untuk memulai.' },
      columns: [
        { data: null, orderable: false, searchable: false, className: 'no-col', render: () => '' },
        // Member hanya melihat code; link disembunyikan (tidak dikirim server)
        { data: 'code', defaultContent: '', render: displayOnly((c) => (c ? `<span class="code-text">${esc(c)}</span>` : '<span class="muted">—</span>'), (c) => c || '') },
        { data: 'createdAt', render: (d, type) => (type === 'display' || type === 'filter' ? fmtDateTime(d) : new Date(d).getTime()) },
        {
          data: 'status',
          render: (s, type, o) => (type === 'display' ? (o.report && s !== 'completed' ? `<div class="cell-stack">${html.badge(s)}<br>${html.reportChip(o)}</div>` : html.badge(s)) : type === 'filter' ? STATUS_LABEL[s] : s),
        },
        {
          data: 'paymentStatus', defaultContent: 'unpaid',
          render: (p, type) => (type === 'display' ? html.payBadge(p) : type === 'filter' ? PAYMENT_LABEL[p] || PAYMENT_LABEL.unpaid : p),
        },
        { data: 'clicks', render: displayOnly((c, o) => html.progress(o)) },
        {
          data: null, orderable: false, searchable: false, className: 'actions dt-right',
          // Selalu tampil; aktif hanya untuk order Selesai (lainnya pudar + penjelasan saat diklik)
          render: (d, t, o) => (o.status === 'completed'
            ? `<button type="button" class="btn btn-sm btn-report" data-report="${esc(o.id)}">⚠ Lapor kurang</button>`
            : `<button type="button" class="btn btn-sm btn-report is-off" data-report="${esc(o.id)}" aria-disabled="true" title="Bisa dilaporkan setelah order Selesai">⚠ Lapor kurang</button>`),
        },
      ],
    }));

    searchByCode(dt);

    // Lapor kurang: order Selesai dibuka lagi (Diproses) untuk diproses ulang
    userOrders.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-report]');
      if (!btn) return;
      const o = dt.row(`#row-${btn.dataset.report}`).data();
      if (!o) return;
      const target = o.target || 10;
      if (o.status !== 'completed') {
        const why = {
          pending: 'order masih Menunggu diproses',
          processing: `order masih Diproses (${Math.min(o.clicks, target)}/${target})`,
          cancelled: 'order sudah Dibatalkan',
        }[o.status] || 'order belum Selesai';
        toast(`Lapor kurang bisa dipakai setelah order Selesai (${target}/${target}). Saat ini ${why}.`, 'error');
        return;
      }
      const v = await confirmUI({
        title: 'Lapor kurang?',
        message: 'Order akan dibuka lagi dengan status Diproses agar admin memproses ulang bagian yang kurang.',
        details: [['Code', o.code || '—'], ['Progres sekarang', `${Math.min(o.clicks, target)}/${target}`]],
        tone: 'danger',
        icon: '⚠',
        okText: 'Kirim laporan',
        fields: [
          { name: 'short', label: 'Kurang berapa?', type: 'number', min: 1, max: target, value: target, required: true, inputmode: 'numeric', hint: `Isi 1–${target}. Progres akan menjadi ${target} − jumlah kurang.` },
          { name: 'note', label: 'Catatan (opsional)', type: 'textarea', maxlength: 300, placeholder: 'Contoh: hadiah baru masuk 7 dari 10' },
        ],
      });
      if (!v) return;
      btn.disabled = true;
      try {
        const res = await api('POST', `/orders/${o.id}/report`, { short: v.short, note: v.note });
        toast(res.message);
        patchRow(dt, res.order, { bump: true });
        dt.draw(false);
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; reload(); }
    });

    // Nomor urut 1..n mengikuti urutan, pencarian & halaman yang tampil
    dt.on('draw', () => {
      const start = dt.page.info().start;
      dt.column(0, { search: 'applied', order: 'applied', page: 'current' }).nodes().each((cell, i) => { cell.textContent = start + i + 1; });
    });

    const reload = debounce(() => dt.ajax.reload(null, false), 250);

    /* ---- Tombol Pay: tagihan = jumlah order belum dibayar x harga per order ---- */
    const payBtn = document.querySelector('[data-pay-open]');
    const payDialog = document.getElementById('pay-dialog');
    const q = (sel) => payDialog?.querySelector(sel);
    let lastPay = null;
    let proofMaxMb = 5; // diperbarui dari server

    function renderPay(p) {
      const prev = lastPay;
      lastPay = p;
      const qr = p.qris || null;
      const amount = document.querySelector('[data-pay-amount]');
      const cur = p.currency || 'IDR';
      const m = (n, c = cur) => money(n, c);
      if (amount) amount.textContent = qr ? '· menunggu QRIS' : p.count ? `· ${m(p.total)}` : '';
      payBtn?.classList.toggle('has-bill', p.count > 0 || Boolean(qr));

      // QR sebelumnya baru saja lunas
      if (prev?.qris && !qr && p.latest?.status === 'approved') toast(`✅ Pembayaran ${m(p.latest.amount, p.latest.currency)} diterima. Order sudah Lunas.`);
      if (!payDialog) return;

      // Ringkasan: saat ada QR aktif, tampilkan isi QR tersebut
      const count = qr ? qr.count : p.count;
      const total = qr ? qr.amount : p.total;
      q('[data-pay-count]').textContent = `${count} order`;
      q('[data-pay-price]').textContent = m(p.price);
      q('[data-pay-total]').textContent = qr ? m(total, qr.currency) : m(total);
      q('[data-pay-formula]').textContent = qr
        ? `${qr.count} × ${m(qr.price, qr.currency)} = ${m(qr.amount, qr.currency)}${p.count ? ` · ${p.count} order baru bisa dibayar setelah QR ini selesai` : ''}`
        : p.count ? `${p.count} × ${m(p.price)} = ${m(p.total)}` : 'Tidak ada tagihan. Semua order sudah dibayar.';
      const codes = q('[data-pay-codes]');
      const list = qr ? qr.codes.map((c) => ({ code: c })) : p.orders;
      codes.hidden = !list.length;
      codes.innerHTML = list
        .map((o) => `<li><span class="code-text">${o.code ? esc(o.code) : '—'}</span>${o.createdAt ? `<small class="muted">${esc(fmtDateTime(o.createdAt))}</small>` : ''}</li>`)
        .join('') + (!qr && p.count > p.orders.length ? `<li class="muted small">…dan ${p.count - p.orders.length} order lainnya</li>` : '');

      // Tujuan transfer (manual)
      if (p.account && q('[data-pay-method]')) {
        q('[data-pay-method]').textContent = p.account.method || 'GoPay';
        q('[data-pay-number]').textContent = p.account.number || '-';
        q('[data-pay-name]').textContent = p.account.name || '-';
      }
      // USDT (Binance): jumlah yang harus dikirim, 1 USDT = 1 USD
      if (q('[data-pay-usdt]')) q('[data-pay-usdt]').textContent = `${Number(p.total || 0).toFixed(2)} USDT`;
      if (p.proofMaxMb) proofMaxMb = p.proofMaxMb;

      // Status pembayaran
      const st = q('[data-pay-status]');
      let msg = '';
      let cls = '';
      if (p.pending?.proofs) {
        msg = `⏳ Bukti bayar <b>${m(p.pending.amount, p.pending.currency)}</b> untuk ${p.pending.orders} order sedang diverifikasi admin.`;
        cls = 'info';
      } else if (qr) {
        msg = '';
      } else if (p.latest?.status === 'rejected') {
        msg = `❌ Bukti bayar terakhir (${m(p.latest.amount, p.latest.currency)}) <b>ditolak</b>${p.latest.note ? `: ${esc(p.latest.note)}` : '.'} Silakan kirim ulang bukti yang benar.`;
        cls = 'error';
      } else if (p.latest?.status === 'expired' && p.count) {
        msg = '⌛ QR sebelumnya sudah kedaluwarsa. Buat QR baru untuk membayar.';
        cls = 'error';
      } else if (p.latest?.status === 'approved' && !p.count) {
        msg = `✅ Pembayaran terakhir ${m(p.latest.amount, p.latest.currency)} sudah ${p.latest.gateway === 'duitku' ? 'diterima' : 'dikonfirmasi'}.`;
        cls = 'ok';
      }
      st.hidden = !msg;
      st.className = `pay-status ${cls}`;
      st.innerHTML = msg;
      if (!p.count && !qr && p.pending?.proofs) q('[data-pay-formula]').textContent = 'Tidak ada tagihan baru.';

      // Form upload hanya jika ada tagihan (manual)
      if (q('[data-pay-form-wrap]')) q('[data-pay-form-wrap]').hidden = !p.count;
      if (q('[data-proof-submit]')) q('[data-proof-submit]').hidden = !p.count;
      if (amount && !p.count && !qr && p.pending?.proofs) amount.textContent = '· diverifikasi';

      renderQris(p);
    }

    /* ---- QRIS (Duitku) ---- */
    const qrisWrap = q('[data-qris-wrap]');
    const qrisCreate = q('[data-qris-create]');
    let qrisTimer = null;
    let qrisPoll = null;
    const qrExpired = (qr) => Boolean(qr?.expiresAt && new Date(qr.expiresAt).getTime() <= Date.now());

    function stopQrisWatch() {
      clearInterval(qrisTimer); qrisTimer = null;
      clearInterval(qrisPoll); qrisPoll = null;
    }
    function tickQris() {
      const qr = lastPay?.qris;
      const el = q('[data-qris-timer]');
      if (!qr || !el) return;
      if (!qr.expiresAt) { el.textContent = ''; return; }
      const left = Math.max(0, Math.floor((new Date(qr.expiresAt).getTime() - Date.now()) / 1000));
      const expired = left <= 0;
      el.textContent = expired ? 'QR sudah kedaluwarsa' : `Berlaku ${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
      el.classList.toggle('is-expired', expired);
      q('[data-qris-img]')?.classList.toggle('is-expired', expired);
      q('[data-qris-box]').classList.toggle('is-expired', expired);
      if (expired && qrisCreate) { qrisCreate.hidden = false; qrisCreate.textContent = 'Buat QR baru'; }
    }

    function renderQris(p) {
      if (!qrisWrap) return;
      const qr = p.qris;
      const expired = qrExpired(qr);
      q('[data-qris-start]').hidden = Boolean(qr) || !p.count;
      q('[data-qris-box]').hidden = !qr;
      qrisCreate.hidden = qr ? !expired : !p.count;
      qrisCreate.textContent = qr ? 'Buat QR baru' : `Bayar ${money(p.total, p.currency)} dengan QRIS`;
      if (qr) {
        const img = q('[data-qris-img]');
        const dl = q('[data-qris-download]');
        const link = q('[data-qris-link]');
        img.hidden = !qr.qrImage;
        dl.hidden = !qr.qrImage;
        if (qr.qrImage && img.getAttribute('src') !== qr.qrImage) { img.src = qr.qrImage; dl.href = qr.qrImage; }
        // Halaman bayar Duitku (berguna di HP: QR tidak bisa di-scan dari layar yang sama)
        const okUrl = /^https:\/\//.test(qr.paymentUrl || '');
        link.hidden = !okUrl;
        if (okUrl) link.href = qr.paymentUrl;
        link.classList.toggle('btn-primary', !qr.qrImage);
        link.classList.toggle('btn-ghost', Boolean(qr.qrImage));
        q('[data-qris-amount]').textContent = money(qr.amount, qr.currency);
        q('[data-qris-meta]').textContent = `${qr.count} order${qr.reference ? ` · Ref ${qr.reference}` : ''}`;
      }
      // Pantau selama dialog terbuka & QR masih menunggu
      if (qr && payDialog.open) {
        if (!qrisTimer) qrisTimer = setInterval(tickQris, 1000);
        if (!qrisPoll) qrisPoll = setInterval(() => { if (!document.hidden) loadPay(); }, 5000);
        tickQris();
      } else stopQrisWatch();
    }

    qrisCreate?.addEventListener('click', async () => {
      qrisCreate.disabled = true;
      const label = qrisCreate.textContent;
      qrisCreate.textContent = 'Membuat QR…';
      try {
        const res = await api('POST', '/payments/qris', {});
        toast(res.message);
        await loadPay();
        reload();
      } catch (err) {
        toast(err.message, 'error');
        qrisCreate.textContent = label;
        loadPay();
      } finally {
        qrisCreate.disabled = false;
      }
    });

    q('[data-qris-cancel]')?.addEventListener('click', async (e) => {
      const qr = lastPay?.qris;
      if (!qr) return;
      if (!(await confirmUI({ title: 'Batalkan QR?', message: 'Jangan batalkan jika Anda sudah membayar. Order di QR ini akan kembali Belum bayar.', details: [['Nominal', money(qr.amount, qr.currency)], ['Order', `${qr.count} order`]], tone: 'danger', okText: 'Batalkan QR', cancelText: 'Kembali' }))) return;
      e.target.disabled = true;
      try {
        const res = await api('POST', `/payments/${qr.id}/cancel`, {});
        toast(res.message, res.status === 'cancelled' || res.status === 'approved' ? undefined : 'error');
        await loadPay();
        reload();
      } catch (err) { toast(err.message, 'error'); } finally { e.target.disabled = false; }
    });

    const loadPay = () => api('GET', '/api/payment').then(renderPay).catch((err) => toast(err.message, 'error'));
    const refreshPay = debounce(loadPay, 300);

    payBtn?.addEventListener('click', async () => {
      payDialog?.showModal();
      if (lastPay) renderPay(lastPay);
      await loadPay(); // hitung ulang dari server setiap kali dibuka
    });
    payDialog?.addEventListener('close', stopQrisWatch);
    loadPay();

    /* ---- Upload bukti bayar ---- */
    const proofForm = q('[data-proof-form]');
    if (proofForm) {
      const input = q('[data-proof-input]');
      const preview = q('[data-proof-preview]');
      const text = q('[data-proof-text]');
      const submit = q('[data-proof-submit]');
      const drop = q('[data-proof-drop]');
      const OK_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
      let previewUrl = null;

      const resetProof = () => {
        proofForm.reset();
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = null;
        preview.hidden = true;
        preview.removeAttribute('src');
        text.hidden = false;
        drop.classList.remove('has-file');
      };
      const problem = (f) => {
        if (!f) return 'Pilih foto/screenshot bukti bayar terlebih dahulu.';
        if (!OK_TYPES.includes(f.type)) return 'Bukti bayar harus berupa gambar (JPG, PNG, atau WEBP).';
        if (f.size > proofMaxMb * 1024 * 1024) return `Ukuran bukti bayar maksimal ${proofMaxMb} MB.`;
        return null;
      };

      input.addEventListener('change', () => {
        const f = input.files[0];
        const err = f && problem(f);
        if (err) { toast(err, 'error'); resetProof(); return; }
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = f ? URL.createObjectURL(f) : null;
        preview.hidden = !f;
        if (f) preview.src = previewUrl;
        text.hidden = Boolean(f);
        drop.classList.toggle('has-file', Boolean(f));
      });
      ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('drag'); }));
      ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('drag')));
      drop.addEventListener('drop', (e) => {
        e.preventDefault();
        if (e.dataTransfer?.files?.length) { input.files = e.dataTransfer.files; input.dispatchEvent(new Event('change')); }
      });
      payDialog.addEventListener('close', resetProof);

      // Tombol Salin: menyalin nomor / Pay ID / alamat di baris yang sama
      payDialog.querySelectorAll('[data-copy-number]').forEach((btn) => btn.addEventListener('click', async () => {
        const num = btn.closest('.pay-account-row')?.querySelector('.pay-number')?.textContent.trim() || '';
        if (!num) return;
        try { await navigator.clipboard.writeText(num); toast(`${num} disalin.`); } catch { toast(num); }
      }));

      proofForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const err = problem(input.files[0]);
        if (err) return toast(err, 'error');
        submit.disabled = true;
        const label = submit.textContent;
        submit.textContent = 'Mengirim…';
        try {
          const res = await fetch(proofForm.action, { method: 'POST', body: new FormData(proofForm), headers: { Accept: 'application/json' } });
          if (res.status === 401) { window.location.href = '/login'; return; }
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Upload bukti bayar gagal.');
          toast(data.message);
          resetProof();
          await loadPay();
          reload();
        } catch (er) {
          toast(er.message, 'error');
        } finally {
          submit.disabled = false;
          submit.textContent = label;
        }
      });
    }

    live.on((channel, d) => {
      if (channel === 'resync') { reload(); return refreshPay(); }
      if (channel !== 'order' || d.type === 'dispatch') return; // info pengiriman ke server khusus admin
      refreshPay(); // order baru / dihapus / status bayar berubah -> tagihan ikut berubah
      if (d.type === 'updated' && d.order && patchRow(dt, d.order, { bump: true })) dt.draw(false);
      else reload();
    });
  }
})();
