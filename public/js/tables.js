// Semua tabel DataTables + pembaruan realtime (Server-Sent Events)
(() => {
  if (typeof DataTable === 'undefined' || !document.querySelector('table[data-table]')) return;

  /* ------------------------------ Utilitas ------------------------------ */

  const STATUS_LABEL = { pending: 'Menunggu', processing: 'Diproses', completed: 'Selesai', cancelled: 'Dibatalkan' };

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
    roleBadge: (r) => `<span class="badge badge-${esc(r)}">${esc(r)}</span>`,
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
    ['order', 'user', 'file'].forEach((channel) =>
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
            `<div class="link-stack">${html.link(l, 45)}${o.code ? `<span class="code-chip" title="Code">Code: <b>${esc(o.code)}</b></span>` : ''}<div class="go-row">${html.go(l, `/admin/orders/${o.id}/click`)}${html.progress(o)}</div></div>`,
        },
        { data: 'status', name: 'status', render: (s, t, o) => html.statusSelect(o) },
        {
          data: null, orderable: false, className: 'actions dt-right',
          render: (d, t, o) => `<button type="button" class="btn btn-sm btn-danger" data-delete-order="${esc(o.id)}">Hapus</button>`,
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
      const sel = e.target.closest('[data-status-select]');
      if (!sel) return;
      const id = sel.closest('tr').id.replace('row-', '');
      try {
        const res = await api('PATCH', `/admin/orders/${id}/status`, { status: sel.value });
        toast(res.message);
        applyOrder(res.order);
      } catch (err) {
        toast(err.message, 'error');
        reload();
      }
    });

    ordersTable.addEventListener('click', async (e) => {
      const del = e.target.closest('[data-delete-order]');
      if (!del || !window.confirm('Hapus order ini?')) return;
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

  /* ------------------------- Admin: tabel users ------------------------- */

  const usersTable = document.querySelector('table[data-table="admin-users"]');
  if (usersTable) {
    const roleFilter = document.querySelector('[data-role-filter]');
    const totalEl = document.querySelector('[data-total]');

    const dt = new DataTable(usersTable, baseOptions(usersTable, {
      serverSide: true,
      searchDelay: 350,
      lengthMenu: [10, 25, 50, 100],
      order: [[3, 'desc']],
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
        } else if (del && window.confirm(`Hapus user ${del.dataset.name}? Semua order miliknya ikut terhapus.`)) {
          toast((await api('DELETE', `/admin/users/${del.dataset.deleteUser}`)).message);
          reload();
        }
      } catch (err) { toast(err.message, 'error'); }
    });

    live.on((channel) => { if (channel === 'user' || channel === 'resync') reload(); });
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
      if (!del || !window.confirm(`Hapus file "${del.dataset.name}"?`)) return;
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
        if (window.confirm('Batalkan upload yang sedang berjalan?')) job.cancel();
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
        { data: 'status', render: (s, type) => (type === 'display' ? html.badge(s) : type === 'filter' ? STATUS_LABEL[s] : s) },
        { data: 'clicks', render: displayOnly((c, o) => html.progress(o)) },
      ],
    }));

    searchByCode(dt);

    // Nomor urut 1..n mengikuti urutan, pencarian & halaman yang tampil
    dt.on('draw', () => {
      const start = dt.page.info().start;
      dt.column(0, { search: 'applied', order: 'applied', page: 'current' }).nodes().each((cell, i) => { cell.textContent = start + i + 1; });
    });

    const reload = debounce(() => dt.ajax.reload(null, false), 250);
    live.on((channel, d) => {
      if (channel === 'resync') return reload();
      if (channel !== 'order') return;
      if (d.type === 'updated' && d.order && patchRow(dt, d.order, { bump: true })) dt.draw(false);
      else reload();
    });
  }
})();
