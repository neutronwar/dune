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
    if (wantsJson(req)) return res.status(401).json({ ok: false, error: 'Session expired, please sign in again.' });
    req.flash('error', 'Please sign in first.');
    return res.redirect('/login');
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) {
    if (wantsJson(req)) return res.status(401).json({ ok: false, error: 'Session expired, please sign in again.' });
    req.flash('error', 'Please sign in as an admin.');
    return res.redirect('/login');
  }
  if (req.user.role !== 'admin') {
    if (wantsJson(req)) return res.status(403).json({ ok: false, error: 'Admins only.' });
    return res.status(403).render('error', {
      title: 'Access denied',
      status: 403,
      message: 'This page is for admins only.',
    });
  }
  next();
}

function guestOnly(req, res, next) {
  if (req.user) return res.redirect(req.user.role === 'admin' ? '/admin' : '/dashboard');
  next();
}

module.exports = { loadUser, requireAuth, requireAdmin, guestOnly };
