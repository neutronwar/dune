// Menu Popularity admin: total candy dari server di Settings (dimuat ulang tiap 30 detik selama halaman terlihat),
// form kirim candy, dan riwayat pengirimannya (dicek tiap 3 detik selama ada yang berjalan).
(() => {
  const REFRESH_MS = 30000;
  const $ = (sel) => document.querySelector(sel);
  const meta = $('[data-candy-meta]');
  const errorBox = $('[data-candy-error]');
  const reloadBtn = $('[data-candy-reload]');
  if (!meta) return;

  const fmt = (n) => (typeof n === 'number' ? n.toLocaleString() : '–');

  function showError(message) {
    errorBox.textContent = message || '';
    errorBox.hidden = !message;
  }

  function render({ totals }) {
    document.querySelectorAll('[data-candy]').forEach((el) => { el.textContent = fmt(totals[el.dataset.candy]); });
    showError('');
    meta.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  }

  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    reloadBtn.disabled = true;
    try {
      const res = await fetch('/admin/popularity/api/candy', { headers: { Accept: 'application/json' } });
      if (res.status === 401) { window.location.href = '/login'; return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Something went wrong (HTTP ${res.status}).`);
      render(data);
    } catch (err) {
      // Angka terakhir dibiarkan; waktu "updated" menunjukkan kapan angka itu dibaca
      showError(`Could not read the candy totals: ${err.message}`);
      if (meta.textContent.startsWith('Loading')) meta.textContent = 'Candy totals are not available.';
    } finally {
      loading = false;
      reloadBtn.disabled = false;
    }
  }

  /* ------------------------------ Kirim candy ----------------------------- */

  const form = $('[data-candy-form]');
  const submitBtn = $('[data-candy-submit]');
  const formError = $('[data-candy-form-error]');
  const sendsBody = $('[data-candy-sends]');
  const STATUS = {
    sending: ['Sending…', 'badge-processing'],
    complete: ['Complete', 'badge-ok'],
    partial: ['Partly sent', 'badge-warn'],
    stopped: ['Stopped', 'badge-off'],
    uncertain: ['Uncertain', 'badge-warn'],
    rejected: ['Not sent', 'badge-danger'],
    unknown: ['Unknown', 'badge-warn'],
  };
  let sends = [];
  let posting = false;
  let pollTimer = null;

  // Elemen DOM; teks selalu lewat append/textContent, jadi nama & pesan dari server aman
  function el(tag, cls, ...children) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    node.append(...children.filter((c) => c !== null && c !== undefined));
    return node;
  }
  function cell(label, ...content) {
    const td = el('td', '', ...content);
    td.dataset.label = label;
    return td;
  }

  const setFormError = (message) => { formError.textContent = message || ''; formError.hidden = !message; };
  const isSending = () => sends.some((s) => s.status === 'sending');
  // Batas waktu Popularity; server juga menolak setelah waktu ini
  const closeAt = Date.parse(form.dataset.closeAt);
  const isClosed = () => Date.now() >= closeAt; // tanpa batas: NaN, selalu false
  function syncButton() {
    const busy = posting || isSending();
    submitBtn.disabled = busy || isClosed();
    submitBtn.textContent = busy ? 'Sending…' : isClosed() ? 'Closed' : 'Send candy';
  }
  if (closeAt && !isClosed()) {
    const closeTimer = setInterval(() => { if (isClosed()) { clearInterval(closeTimer); syncButton(); } }, 5000);
  }

  function sendRow(s) {
    const [label, cls] = STATUS[s.status] || [s.status, 'badge-off'];
    let failed = null;
    if (s.failures) {
      failed = el('details', 'small candy-failures', el('summary', '', `${fmt(s.failures)} account(s) failed`),
        el('ul', '', ...s.accountErrors.map((e) => el('li', '', `${e.iggId}: ${e.error}`))));
    }
    const time = new Date(s.createdAt).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return el('tr', '',
      cell('Time', time),
      cell('Recipient', el('strong', '', s.recipient)),
      cell('Candy', s.candy),
      cell('Sent', `${s.sent === null ? '?' : fmt(s.sent)} / ${fmt(s.amount)}`),
      cell('Status', el('div', 'cell-stack', el('span', `badge ${cls}`, label), s.error ? el('div', 'small candy-note', s.error) : null, failed)),
      cell('By', s.order ? `Order · ${s.by || 'automatic'}` : s.by || '–'));
  }

  function renderSends(list) {
    const before = new Map(sends.map((s) => [s.id, s.status]));
    const changed = JSON.stringify(list) !== JSON.stringify(sends);
    sends = list;
    syncButton();
    if (!list.length) {
      const td = el('td', 'muted', 'No candy has been sent yet.');
      td.colSpan = 6;
      sendsBody.replaceChildren(el('tr', '', td));
    } else if (changed) sendsBody.replaceChildren(...list.map(sendRow));
    // Baru selesai: beri tahu hasilnya dan muat ulang total
    list.filter((s) => before.get(s.id) === 'sending' && s.status !== 'sending').forEach((s) => {
      const [label] = STATUS[s.status] || [s.status];
      window.showToast?.(`${label}: ${s.sent === null ? '?' : fmt(s.sent)} / ${fmt(s.amount)} ${s.candy} to ${s.recipient}.`, s.status === 'complete' ? 'success' : 'error');
      load();
    });
  }

  async function request(url, options = {}) {
    const res = await fetch(url, { ...options, headers: { Accept: 'application/json', ...options.headers } });
    if (res.status === 401) { window.location.href = '/login'; throw new Error('Session expired.'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Something went wrong (HTTP ${res.status}).`);
    return data;
  }

  async function loadSends() {
    clearTimeout(pollTimer);
    try {
      renderSends((await request('/admin/popularity/api/sends')).data);
    } catch (err) {
      setFormError(`Could not read the send history: ${err.message}`);
    }
    if (isSending() && !document.hidden) pollTimer = setTimeout(loadSends, 3000);
  }

  const syncGuild = () => { $('[data-candy-guild]').hidden = form.elements.itemId.value !== '840'; };
  form.elements.itemId.addEventListener('change', syncGuild);
  syncGuild();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    setFormError('');
    const f = form.elements;
    const name = f.name.value.trim();
    const body = new URLSearchParams({ name, amount: f.amount.value, itemId: f.itemId.value });
    if (f.leaveCurrent.checked) body.set('leaveCurrent', 'on');
    if (f.leaveAfter.checked) body.set('leaveAfter', 'on');
    const last = sends.find((s) => s.recipient === name && String(s.itemId) === f.itemId.value);
    const risky = last && ['uncertain', 'unknown'].includes(last.status);
    const ok = await window.uiConfirm({
      title: 'Send candy?',
      message: `${fmt(Number(f.amount.value))} ${f.itemId.selectedOptions[0].text} will be sent to ${name}. This cannot be undone.${risky ? ' The result of the last send to this player is not certain: check the balance in the game first, or the candy may be sent twice.' : ''}`,
      tone: risky ? 'danger' : 'primary',
      okText: 'Send',
    });
    if (!ok || submitBtn.disabled) return;
    posting = true;
    syncButton();
    try {
      await request('/admin/popularity/send', { method: 'POST', body });
      f.name.value = '';
    } catch (err) {
      setFormError(err.message);
    }
    await loadSends();
    posting = false;
    syncButton();
  });

  let timer = null;
  const schedule = () => { clearInterval(timer); timer = document.hidden ? null : setInterval(() => { load(); loadSends(); }, REFRESH_MS); };
  document.addEventListener('visibilitychange', () => { schedule(); if (!document.hidden) { load(); loadSends(); } });
  document.addEventListener('candy-orders', loadSends); // order candy berubah (tables.js)
  reloadBtn.addEventListener('click', () => { load(); loadSends(); });
  schedule();
  load();
  loadSends();
})();
