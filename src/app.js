require('dotenv').config({ quiet: true });

const path = require('path');
const express = require('express');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const methodOverride = require('method-override');

const { connectDB, MONGODB_URI } = require('./config/db');
const { migrateEmailToUsername } = require('./config/migrate');
const { loadUser, requireAuth } = require('./middleware/auth');
const { sseHandler } = require('./realtime');
const helpers = require('./utils/helpers');

const isProd = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;

if (isProd && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET wajib diisi di production.');
}

const app = express();

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');
if (isProd) app.set('trust proxy', 1);

app.use(express.static(path.join(__dirname, '..', 'public')));
// Library DataTables (tanpa CDN)
const nm = (p) => path.join(__dirname, '..', 'node_modules', p);
app.use('/vendor/datatables', express.static(nm('datatables.net/js')));
app.use('/vendor/datatables', express.static(nm('datatables.net-dt/js')));
app.use('/vendor/datatables', express.static(nm('datatables.net-dt/css')));
app.use(express.urlencoded({ extended: false }));
// Express 5: req.body undefined jika request tanpa body (mis. DELETE via fetch)
app.use((req, res, next) => {
  req.body ??= {};
  next();
});

// Form HTML hanya mendukung GET/POST: pakai <input name="_method" value="PUT|DELETE|PATCH">
app.use(
  methodOverride((req) => {
    if (req.body && typeof req.body === 'object' && '_method' in req.body) {
      const method = req.body._method;
      delete req.body._method;
      return method;
    }
  })
);

app.use(
  session({
    name: 'duneevent.sid',
    secret: process.env.SESSION_SECRET || 'dev-only-secret-ganti-di-env',
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({ mongoUrl: MONGODB_URI, ttl: 60 * 60 * 24 * 7 }),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      maxAge: 1000 * 60 * 60 * 24 * 7,
    },
  })
);

// Flash message sederhana berbasis session + helper untuk view
app.use((req, res, next) => {
  res.locals.flash = req.session.flash || {};
  delete req.session.flash;
  req.flash = (type, message) => {
    req.session.flash = { ...(req.session.flash || {}), [type]: message };
  };
  res.locals.currentPath = req.path;
  Object.assign(res.locals, helpers);
  next();
});

app.use(loadUser);

app.get('/', (req, res) => {
  if (!req.user) return res.redirect('/login');
  res.redirect(req.user.role === 'admin' ? '/admin' : '/dashboard');
});

// Stream realtime (Server-Sent Events)
app.get('/events', requireAuth, sseHandler);

app.use('/', require('./routes/auth'));
app.use('/admin', require('./routes/admin'));
app.use('/', require('./routes/user'));

const wantsJson = (req) => (req.get('Accept') || '').includes('application/json');

app.use((req, res) => {
  if (wantsJson(req)) return res.status(404).json({ ok: false, error: 'Tidak ditemukan.' });
  res.status(404).render('error', { title: 'Tidak ditemukan', status: 404, message: 'Halaman yang Anda cari tidak ada.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const isNotFound = err.name === 'CastError' || err.status === 404;
  if (!isNotFound) console.error(err);
  const status = isNotFound ? 404 : 500;
  const message = isNotFound ? 'Data tidak ditemukan.' : 'Terjadi kesalahan pada server.';
  if (wantsJson(req)) return res.status(status).json({ ok: false, error: message });
  res.status(status).render('error', { title: isNotFound ? 'Tidak ditemukan' : 'Error', status, message });
});

connectDB()
  .then(migrateEmailToUsername)
  .then(() => {
    app.listen(PORT, () => console.log(`DuneEvent berjalan di http://localhost:${PORT}`));
  })
  .catch((err) => {
    console.error('Gagal terhubung ke MongoDB:', err.message);
    process.exit(1);
  });
