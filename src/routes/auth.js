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
  res.render('auth/login', { title: 'Masuk', values: {} });
});

router.post('/login', guestOnly, async (req, res) => {
  const username = User.sanitizeUsername(req.body.username);
  const password = String(req.body.password || '');
  const fail = (status, error) => res.status(status).render('auth/login', { title: 'Masuk', error, values: { username } });

  const user = username ? await User.findOne({ username }).select('+password') : null;
  if (!user || !(await user.comparePassword(password))) return fail(401, 'Username atau password salah.');
  if (!user.isActive) return fail(403, 'Akun Anda dinonaktifkan. Hubungi admin.');

  await User.updateOne({ _id: user._id }, { lastLoginAt: new Date() });
  publishUser('updated', user._id);
  await startSession(req, user);
  req.flash('success', `Selamat datang, ${user.name}!`);
  res.redirect(user.role === 'admin' ? '/admin' : '/dashboard');
});

router.get('/register', guestOnly, (req, res) => {
  res.render('auth/register', { title: 'Daftar', values: {} });
});

router.post('/register', guestOnly, async (req, res) => {
  const name = String(req.body.name || '').trim();
  const username = User.sanitizeUsername(req.body.username);
  const password = String(req.body.password || '');
  const confirm = String(req.body.confirm || '');
  const fail = (error) => res.status(422).render('auth/register', { title: 'Daftar', error, values: { name, username } });

  if (name.length < 2) return fail('Nama minimal 2 karakter.');
  const usernameError = User.usernameError(username);
  if (usernameError) return fail(usernameError);
  if (password.length < 6) return fail('Password minimal 6 karakter.');
  if (password !== confirm) return fail('Konfirmasi password tidak cocok.');
  if (await User.exists({ username })) return fail(`Username "${username}" sudah dipakai.`);

  const user = await User.create({ name, username, password, role: 'user' });
  publishUser('created', user._id);
  await startSession(req, user);
  req.flash('success', `Akun berhasil dibuat. Username Anda: ${username}`);
  res.redirect('/dashboard');
});

router.post('/logout', (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie('duneevent.sid');
    res.redirect('/login');
  });
});

module.exports = router;
