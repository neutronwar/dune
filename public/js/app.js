// Modal konfirmasi bergaya aplikasi (pengganti window.confirm / window.prompt)
//   await uiConfirm({ title, message, okText, tone: 'primary'|'danger'|'success', details: [[label, nilai]] })  -> true/false
//   await uiConfirm({ ..., input: { label, placeholder, maxlength } })  -> string (boleh kosong) atau null jika batal
//   await uiConfirm({ ..., fields: [{ name, label, type: 'number'|'textarea'|'text', min, max, value, hint }] }) -> objek atau null
window.uiConfirm = (() => {
  let dlg;
  let settle = null;
  const ICON = { danger: '!', success: '✓', primary: '?' };

  function build() {
    dlg = document.createElement('dialog');
    dlg.className = 'dialog ui-dialog';
    dlg.innerHTML = `
      <form method="dialog" class="ui-dialog-body">
        <div class="ui-dialog-head">
          <span class="ui-dialog-icon" aria-hidden="true"></span>
          <h2 class="ui-dialog-title"></h2>
        </div>
        <p class="ui-dialog-message"></p>
        <dl class="ui-dialog-details" hidden></dl>
        <div class="ui-dialog-fields" hidden></div>
        <label class="ui-dialog-field" hidden><span class="ui-dialog-label"></span>
          <textarea rows="3" class="ui-dialog-input"></textarea>
          <small class="muted ui-dialog-count"></small>
        </label>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" data-ui-cancel></button>
          <button type="submit" class="btn" data-ui-ok></button>
        </div>
      </form>`;
    document.body.appendChild(dlg);
    const input = dlg.querySelector('.ui-dialog-input');
    const count = dlg.querySelector('.ui-dialog-count');
    input.addEventListener('input', () => { count.textContent = input.maxLength > 0 ? `${input.value.length}/${input.maxLength}` : ''; });
    // Enter = kirim, Shift+Enter = baris baru
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); dlg.querySelector('form').requestSubmit(); } });
    dlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const box = dlg.querySelector('.ui-dialog-fields');
      if (!box.hidden) {
        const values = {};
        box.querySelectorAll('[name]').forEach((el) => { values[el.name] = el.type === 'number' ? Number(el.value) : el.value.trim(); });
        return finish(values);
      }
      finish(dlg.querySelector('.ui-dialog-field').hidden ? true : input.value.trim());
    });
    dlg.querySelector('[data-ui-cancel]').addEventListener('click', () => finish(null));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); }); // tombol Esc
    dlg.addEventListener('click', (e) => { if (e.target === dlg) finish(null); }); // klik di luar
  }

  function finish(value) {
    if (!settle) return;
    const done = settle;
    settle = null;
    dlg.close();
    done(value);
  }

  return function uiConfirm(opts = {}) {
    if (!dlg) build();
    if (settle) finish(null); // tutup modal sebelumnya jika masih terbuka
    const tone = opts.tone || 'primary';
    const field = dlg.querySelector('.ui-dialog-field');
    const input = dlg.querySelector('.ui-dialog-input');
    const details = dlg.querySelector('.ui-dialog-details');

    dlg.dataset.tone = tone;
    dlg.querySelector('.ui-dialog-icon').textContent = opts.icon || ICON[tone] || '?';
    dlg.querySelector('.ui-dialog-title').textContent = opts.title || 'Confirm';
    const msg = dlg.querySelector('.ui-dialog-message');
    msg.textContent = opts.message || '';
    msg.hidden = !opts.message;

    details.hidden = !opts.details?.length;
    details.replaceChildren(...(opts.details || []).flatMap(([k, v]) => {
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v;
      return [dt, dd];
    }));

    field.hidden = !opts.input;
    input.value = '';

    // Beberapa isian (dibuat dengan DOM, bukan innerHTML, agar teks aman)
    const box = dlg.querySelector('.ui-dialog-fields');
    box.hidden = !opts.fields?.length;
    box.replaceChildren(...(opts.fields || []).map((f) => {
      const label = document.createElement('label');
      label.className = 'ui-dialog-field';
      const span = document.createElement('span');
      span.className = 'ui-dialog-label';
      span.textContent = f.label || '';
      const el = document.createElement(['textarea', 'select'].includes(f.type) ? f.type : 'input');
      el.name = f.name;
      el.className = f.type === 'textarea' ? 'ui-dialog-input' : '';
      if (!['textarea', 'select'].includes(f.type)) el.type = f.type || 'text';
      if (f.type === 'textarea') el.rows = 2;
      // Pilihan: options = [[value, teks], ...]
      if (f.type === 'select') {
        el.append(...(f.options || []).map(([value, text]) => {
          const opt = document.createElement('option');
          opt.value = value;
          opt.textContent = text;
          return opt;
        }));
      }
      ['min', 'max', 'step', 'placeholder', 'maxLength'].forEach((k) => { if (f[k] !== undefined) el[k] = f[k]; });
      if (f.maxlength) el.maxLength = f.maxlength;
      if (f.required) el.required = true;
      if (f.inputmode) el.inputMode = f.inputmode;
      el.value = f.value ?? '';
      label.append(span, el);
      if (f.hint) {
        const hint = document.createElement('small');
        hint.className = 'muted ui-dialog-hint';
        hint.textContent = f.hint;
        label.append(hint);
      }
      return label;
    }));
    if (opts.input) {
      dlg.querySelector('.ui-dialog-label').textContent = opts.input.label || '';
      input.placeholder = opts.input.placeholder || '';
      input.maxLength = opts.input.maxlength || 300;
      input.value = opts.input.value || '';
      input.dispatchEvent(new Event('input'));
    }

    const ok = dlg.querySelector('[data-ui-ok]');
    ok.textContent = opts.okText || 'Yes';
    ok.className = `btn ${tone === 'danger' ? 'btn-danger-solid' : tone === 'success' ? 'btn-success' : 'btn-primary'}`;
    dlg.querySelector('[data-ui-cancel]').textContent = opts.cancelText || 'Cancel';

    return new Promise((resolve) => {
      settle = (v) => resolve(opts.input || opts.fields?.length ? v : v === true);
      dlg.showModal();
      const first = box.querySelector('[name]');
      (first || (opts.input ? input : ok)).focus();
      if (first?.select) first.select();
    });
  };
})();

// Konfirmasi sebelum submit untuk form dengan atribut data-confirm
document.addEventListener('submit', async (e) => {
  const form = e.target;
  const msg = form.dataset.confirm;
  if (!msg || form.dataset.confirmed === '1') return;
  e.preventDefault();
  const ok = await window.uiConfirm({ title: form.dataset.confirmTitle || 'Confirm', message: msg, tone: form.dataset.confirmTone || 'danger', okText: form.dataset.confirmOk || 'Yes, continue' });
  if (!ok) return;
  form.dataset.confirmed = '1';
  form.requestSubmit(e.submitter || undefined);
  delete form.dataset.confirmed;
});

// Sembunyikan notifikasi sukses otomatis
document.querySelectorAll('[data-autohide]').forEach((el) => {
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 400);
  }, 4000);
});

// Dialog: tombol [data-open="id"] membuka, [data-close] menutup
document.querySelectorAll('[data-open]').forEach((btn) => {
  btn.addEventListener('click', () => document.getElementById(btn.dataset.open)?.showModal());
});
document.querySelectorAll('dialog').forEach((dlg) => {
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close()));
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }); // klik di luar
  if (dlg.hasAttribute('data-autoopen')) dlg.showModal();
});

// Mobile: menu admin geser
(() => {
  const btn = document.querySelector('[data-sidebar-toggle]');
  if (!btn) return;
  const setOpen = (open) => {
    document.body.classList.toggle('sidebar-open', open);
    btn.setAttribute('aria-expanded', String(open));
  };
  btn.addEventListener('click', () => setOpen(!document.body.classList.contains('sidebar-open')));
  document.querySelectorAll('[data-sidebar-close]').forEach((el) => el.addEventListener('click', () => setOpen(false)));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
  window.matchMedia('(min-width: 901px)').addEventListener('change', (e) => { if (e.matches) setOpen(false); });
})();

// Notifikasi kecil di pojok kanan bawah: showToast('pesan') / showToast('pesan', 'error')
window.showToast = function showToast(message, type = 'success') {
  const el = document.createElement('div');
  el.className = `alert alert-${type === 'error' ? 'error' : 'success'} toast`;
  el.setAttribute('role', 'status');
  el.textContent = message;
  let stack = document.querySelector('.toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'toast-stack';
    document.body.appendChild(stack);
  }
  stack.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 400); }, 3500);
};

// Username: huruf kecil, spasi & simbol langsung dihapus saat mengetik
document.querySelectorAll('input[data-username]').forEach((input) => {
  input.addEventListener('input', () => {
    const clean = input.value.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (clean !== input.value) input.value = clean;
  });
});

// Form user: placeholder harga default mengikuti mata uang yang dipilih
document.querySelectorAll('select[data-currency-select]').forEach((select) => {
  const price = select.form?.querySelector('[data-price-input]');
  if (!price) return;
  select.addEventListener('change', () => {
    price.placeholder = `Default ${select.selectedOptions[0]?.dataset.default || ''}`;
  });
});

// Waktu dari server (ISO) ditampilkan dalam zona waktu browser: <b data-local-time="2026-12-18T04:45:00.000Z">
const fmtLocalTime = (iso) =>
  new Date(iso).toLocaleString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
document.querySelectorAll('[data-local-time]').forEach((el) => {
  if (el.dataset.localTime) el.textContent = fmtLocalTime(el.dataset.localTime);
});

// Batas waktu order (admin): isian datetime-local memakai zona waktu browser, dikirim sebagai ISO
document.querySelectorAll('form[data-deadline-form]').forEach((form) => {
  const local = form.querySelector('[data-local-input]');
  const pad = (n) => String(n).padStart(2, '0');
  if (local.dataset.localInput) {
    const d = new Date(local.dataset.localInput);
    local.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  form.addEventListener('submit', (e) => {
    const iso = local.value ? new Date(local.value) : null;
    form.querySelector('[name="closeAt"]').value = e.submitter?.value !== 'clear' && iso && !Number.isNaN(iso.getTime()) ? iso.toISOString() : '';
  });
});

// Batas waktu order (user): saat waktunya lewat, tombol order dimatikan tanpa memuat ulang halaman
(() => {
  const box = document.querySelector('[data-order-close]');
  const at = box && Date.parse(box.dataset.orderClose);
  if (!at) return;
  const apply = () => {
    const closed = Date.now() >= at;
    box.querySelector('[data-deadline-open]')?.toggleAttribute('hidden', closed);
    box.querySelector('[data-deadline-closed]')?.toggleAttribute('hidden', !closed);
    if (closed) document.querySelectorAll('[data-order-btn]').forEach((b) => { b.disabled = true; });
    return closed;
  };
  if (!apply()) {
    const timer = setInterval(() => { if (apply()) clearInterval(timer); }, 5000);
  }
})();
