// Konfirmasi sebelum submit untuk form dengan atribut data-confirm
document.addEventListener('submit', (e) => {
  const msg = e.target.dataset.confirm;
  if (msg && !window.confirm(msg)) e.preventDefault();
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
