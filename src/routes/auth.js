const express = require('express');
const User = require('../models/User');
const { guestOnly } = require('../middleware/auth');
const { publishUser } = require('../realtime');

const router = express.Router();

// Buat sesi baru saat login (mencegah session fixation)
function startSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = user._id.toString();
      req.session.save((err2) => (err2 ? reject(err2) : resolve()));
    });
  });
}

router.get('/login', guestOnly, (req, res) => {
  res.render('auth/login', { title: 'Sign in', values: {} });
});

router.post('/login', guestOnly, async (req, res) => {
  const username = User.sanitizeUsername(req.body.username);
  const password = String(req.body.password || '');
  const fail = (status, error) => res.status(status).render('auth/login', { title: 'Sign in', error, values: { username } });

  const user = username ? await User.findOne({ username }).select('+password') : null;
  if (!user || !(await user.comparePassword(password))) return fail(401, 'Wrong username or password.');
  if (!user.isActive) return fail(403, 'Your account has been deactivated. Contact the admin.');

  await User.updateOne({ _id: user._id }, { lastLoginAt: new Date() });
  publishUser('updated', user._id);
  await startSession(req, user);
  req.flash('success', `Welcome, ${user.name}!`);
  res.redirect(user.role === 'admin' ? '/admin' : '/dashboard');
});

// Pendaftaran publik ditutup: akun hanya dibuat oleh admin (menu Users). Link lama /register diarahkan ke login.
router.get('/register', (req, res) => {
  req.flash('error', 'Sign-up is closed. Accounts are created by the admin.');
  res.redirect('/login');
});

router.post('/logout', (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie('duneevent.sid');
    res.redirect('/login');
  });
});

module.exports = router;
