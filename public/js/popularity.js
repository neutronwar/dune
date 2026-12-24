// Menu Popularity admin: total candy dari server di Settings (dimuat ulang tiap 30 detik selama halaman terlihat),
// form tambah order candy untuk user yang dipilih, dan riwayat pengiriman (dicek tiap 3 detik selama ada yang berjalan atau
// menunggu di antrean). Kirim manual lama di riwayat masih bisa dibatalkan, diganti nickname-nya, atau dikirim ulang.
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
    pending: ['Queued', 'badge-off'],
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
  const ACTIVE = ['pending', 'sending'];
  const isActive = () => sends.some((s) => ACTIVE.includes(s.status));
  // Batas waktu Popularity; server juga menolak setelah waktu ini
  const closeAt = Date.parse(form.dataset.closeAt);
  const isClosed = () => Date.now() >= closeAt; // tanpa batas: NaN, selalu false
  function syncButton() {
    submitBtn.disabled = posting || isClosed();
    submitBtn.textContent = posting ? 'Adding…' : isClosed() ? 'Closed' : 'Add order';
  }
  if (closeAt && !isClosed()) {
    const closeTimer = setInterval(() => { if (isClosed()) { clearInterval(closeTimer); syncButton(); } }, 5000);
  }

  // Tombol per kirim manual: yang belum mulai bisa diganti nickname-nya / dibatalkan, yang selesai tapi tidak lengkap
  // bisa dikirim ulang (sama dengan RESENDABLE di src/candy.js)
  const RESENDABLE = ['partial', 'stopped', 'uncertain', 'unknown', 'rejected'];
  function actionBtn(s, act, text, cls = 'btn btn-sm') {
    const btn = el('button', cls, text);
    btn.type = 'button';
    btn.dataset.sendAct = act;
    btn.dataset.id = s.id;
    return btn;
  }
  function sendActions(s) {
    if (s.status === 'sending') return s.stopping ? null : el('div', 'candy-actions', actionBtn(s, 'stop', 'Stop', 'btn btn-sm btn-danger'));
    if (s.order) return null;
    if (s.status === 'pending') return el('div', 'candy-actions', actionBtn(s, 'edit', 'Edit'), actionBtn(s, 'cancel', 'Cancel', 'btn btn-sm btn-danger'));
    if (RESENDABLE.includes(s.status)) return el('div', 'candy-actions', actionBtn(s, 'resend', 'Resend'));
    return null;
  }

  function sendRow(s) {
    const [label, cls] = s.stopping ? ['Stopping…', 'badge-warn'] : STATUS[s.status] || [s.status, 'badge-off'];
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
      cell('Sent', `${s.status === 'pending' && !s.sent ? '–' : s.sent === null ? '?' : fmt(s.sent)} / ${fmt(s.amount)}`),
      cell('Status', el('div', 'cell-stack', el('span', `badge ${cls}`, label),
        s.resends ? el('div', 'small candy-note', `Continued ${s.resends}× (the rest was resent)`) : null,
        s.legacyResend ? el('div', 'small candy-note', 'Resend of an earlier send') : null,
        s.error ? el('div', 'small candy-note', s.error) : null,
        s.reason && !String(s.error).includes(s.reason) ? el('div', 'small candy-note', `Launcher: ${s.reason}`) : null,
        failed, sendActions(s))),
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
    list.filter((s) => ACTIVE.includes(before.get(s.id)) && !ACTIVE.includes(s.status)).forEach((s) => {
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
    if (isActive() && !document.hidden) pollTimer = setTimeout(loadSends, 3000);
  }

  const syncGuild = () => { $('[data-candy-guild]').hidden = form.elements.itemId.value !== '840'; };
  form.elements.itemId.addEventListener('change', syncGuild);
  syncGuild();

  /* ------------------------- Tambah order candy ------------------------- */

  // Tagihan sama dengan candyTotal() di src/utils/money.js (dibulatkan ke atas sesuai desimal mata uang)
  const CURRENCY = { IDR: { symbol: 'Rp', decimals: 0, locale: 'id-ID' }, USD: { symbol: '$', decimals: 2, locale: 'en-US' } };
  const money = (n, cur) => {
    const c = CURRENCY[cur] || CURRENCY.IDR;
    return `${c.symbol}${Number(n || 0).toLocaleString(c.locale, { minimumFractionDigits: c.decimals, maximumFractionDigits: c.decimals })}`;
  };
  const candyTotal = (amount, unit, cur) => {
    const f = 10 ** (CURRENCY[cur] || CURRENCY.IDR).decimals;
    return Math.ceil(Number(((amount * unit * f) / 1000).toFixed(6))) / f;
  };
  // Harga pemilik order untuk jenis candy terpilih: { unit, currency } atau null
  function priceNow() {
    const opt = form.elements.user.selectedOptions[0];
    if (!opt?.value) return null;
    const raw = opt.getAttribute(`data-price-${form.elements.itemId.value}`);
    return raw === '' || raw === null ? { unit: null, currency: opt.dataset.currency } : { unit: Number(raw), currency: opt.dataset.currency };
  }
  const billEl = $('[data-candy-bill]');
  const unitEl = $('[data-candy-unit]');
  function syncBill() {
    const p = priceNow();
    const amount = Number(form.elements.amount.value);
    unitEl.textContent = !p ? '' : p.unit === null ? 'no price set for this user' : `${money(p.unit, p.currency)} per 1,000`;
    billEl.textContent = p && p.unit !== null && amount >= 1 ? money(candyTotal(amount, p.unit, p.currency), p.currency) : '–';
  }
  ['user', 'itemId', 'amount'].forEach((n) => form.elements[n].addEventListener('input', syncBill));
  form.elements.user.addEventListener('change', syncBill);
  form.elements.itemId.addEventListener('change', syncBill);
  syncBill();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    setFormError('');
    const f = form.elements;
    const name = f.name.value.trim();
    const p = priceNow();
    if (p?.unit === null) {
      setFormError(`No ${f.itemId.selectedOptions[0].text} price is set for this user. Set it in the user form first.`);
      return;
    }
    const amount = Number(f.amount.value);
    const paid = f.paymentStatus.value === 'paid';
    const body = new URLSearchParams({ user: f.user.value, paymentStatus: f.paymentStatus.value, name, amount: f.amount.value, itemId: f.itemId.value });
    if (f.leaveCurrent.checked) body.set('leaveCurrent', 'on');
    if (f.leaveAfter.checked) body.set('leaveAfter', 'on');
    const same = sends.filter((s) => s.recipient === name && String(s.itemId) === f.itemId.value);
    const last = same.find((s) => !ACTIVE.includes(s.status));
    const risky = last && ['uncertain', 'unknown'].includes(last.status);
    const queued = same.some((s) => ACTIVE.includes(s.status));
    const ok = await window.uiConfirm({
      title: 'Add this order?',
      message: `${fmt(amount)} ${f.itemId.selectedOptions[0].text} is sent to ${name} as soon as the server is free. This cannot be undone once it starts.`
        + (queued ? ` A send of this candy to ${name} is already queued or running: check that this is not the same order.` : '')
        + (risky ? ' The result of the last send to this player is not certain: check the balance in the game first, or the candy may be sent twice.' : ''),
      details: [
        ['Owner', f.user.selectedOptions[0].text],
        ['Bill', `${p ? money(candyTotal(amount, p.unit, p.currency), p.currency) : '–'} · ${paid ? 'Paid' : 'Unpaid'}`],
      ],
      tone: risky || queued ? 'danger' : 'primary',
      okText: 'Add order',
    });
    if (!ok || submitBtn.disabled) return;
    posting = true;
    syncButton();
    try {
      window.showToast?.((await request('/admin/popularity/orders', { method: 'POST', body })).message, 'success');
      f.name.value = '';
    } catch (err) {
      setFormError(err.message);
    }
    await loadSends();
    posting = false;
    syncButton();
  });

  const sendApi = (id, act, body) => request(`/admin/popularity/sends/${encodeURIComponent(id)}/${act}`, { method: 'POST', body: body && new URLSearchParams(body) });
  const nameField = (value) => ({ name: 'name', label: 'Recipient nickname', value, maxlength: 13, required: true, hint: 'Must match the in-game nickname exactly.' });

  async function cancelSend(s) {
    const ok = await window.uiConfirm({
      title: 'Cancel this send?',
      message: s.continued
        ? `The resend of ${fmt(s.amount - (s.sent || 0))} ${s.candy} to ${s.recipient} is cancelled and this row goes back to its last result.`
        : `${fmt(s.amount)} ${s.candy} to ${s.recipient} is removed from the queue. Nothing has been sent yet.`,
      tone: 'danger',
      okText: 'Cancel send',
      cancelText: 'Keep it',
    });
    return ok && ['cancel']; // [aksi, isian] untuk sendApi
  }

  async function stopSend(s) {
    const ok = await window.uiConfirm({
      title: 'Stop this send?',
      message: `${fmt(s.sent)} of ${fmt(s.amount)} ${s.candy} was sent to ${s.recipient} so far. Candy that was already sent cannot be taken back, and accounts that are sending right now finish first.`
        + (s.order ? ' The order then waits under Needs review.' : ' You can resend the rest later.'),
      tone: 'danger',
      okText: 'Stop sending',
      cancelText: 'Keep sending',
    });
    return ok && ['stop'];
  }

  async function editSend(s) {
    const v = await window.uiConfirm({
      title: 'Edit nickname',
      message: `${fmt(s.amount)} ${s.candy} is still waiting in the queue. The new nickname is used when it is sent.`,
      fields: [nameField(s.recipient)],
      okText: 'Save',
    });
    return v && v.name !== s.recipient && ['edit', { name: v.name }];
  }

  async function resendSend(s) {
    // Jumlah awal: sisanya jika jumlah terkirim pasti, selain itu seluruhnya (cek dulu di game)
    const known = s.sent !== null && !['uncertain', 'unknown'].includes(s.status);
    const rest = known && s.sent < s.amount ? s.amount - s.sent : s.amount;
    const v = await window.uiConfirm({
      title: 'Resend candy?',
      message: (known ? `${fmt(s.sent)} of ${fmt(s.amount)} ${s.candy} was sent to ${s.recipient}. The rest is filled in below.`
        : `The result of this send is not certain. Check the balance in the game first and enter only what is still missing, or candy may be sent twice.`)
        + ' This row continues with the amount below (sent counts are added up) and goes to the end of the queue.',
      details: [['Candy', s.candy]],
      fields: [
        nameField(s.recipient),
        { name: 'amount', label: 'Amount to send now', type: 'number', value: rest, min: 1, max: Number(form.elements.amount.max), step: 1, required: true, inputmode: 'numeric' },
      ],
      tone: known ? 'primary' : 'danger',
      okText: 'Resend',
    });
    return v && ['resend', { name: v.name, amount: v.amount }];
  }

  const ACTIONS = { cancel: cancelSend, stop: stopSend, edit: editSend, resend: resendSend };
  sendsBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-send-act]');
    const s = btn && sends.find((x) => x.id === btn.dataset.id);
    if (!s) return;
    const todo = await ACTIONS[btn.dataset.sendAct](s);
    if (!todo || btn.disabled) return;
    btn.disabled = true;
    try {
      window.showToast?.((await sendApi(s.id, ...todo)).message, 'success');
    } catch (err) {
      window.showToast?.(err.message, 'error');
    }
    await loadSends();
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
