const User = require('../models/User');

// Memuat user yang sedang login ke req.user dan res.locals.currentUser
async function loadUser(req, res, next) {
  req.user = null;
  res.locals.currentUser = null;
  if (req.session.userId) {
    const user = await User.findById(req.session.userId);
    if (user && user.isActive) {
      req.user = user;
      res.locals.currentUser = user;
    } else {
      // Akun dihapus atau dinonaktifkan: putuskan sesi
      delete req.session.userId;
    }
  }
  next();
}

const wantsJson = (req) => (req.get('Accept') || '').includes('application/json');

function requireAuth(req, res, next) {
  if (!req.user) {
    if (wantsJson(req)) return res.status(401).json({ ok: false, error: 'Sesi berakhir, silakan masuk lagi.' });
    req.flash('error', 'Silakan masuk terlebih dahulu.');
    return res.redirect('/login');
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) {
    if (wantsJson(req)) return res.status(401).json({ ok: false, error: 'Sesi berakhir, silakan masuk lagi.' });
    req.flash('error', 'Silakan masuk sebagai admin.');
    return res.redirect('/login');
  }
  if (req.user.role !== 'admin') {
    if (wantsJson(req)) return res.status(403).json({ ok: false, error: 'Khusus admin.' });
    return res.status(403).render('error', {
      title: 'Akses ditolak',
      status: 403,
      message: 'Halaman ini hanya untuk admin.',
    });
  }
  next();
}

function guestOnly(req, res, next) {
  if (req.user) return res.redirect(req.user.role === 'admin' ? '/admin' : '/dashboard');
  next();
}

module.exports = { loadUser, requireAuth, requireAdmin, guestOnly };
