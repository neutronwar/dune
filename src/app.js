require('dotenv').config({ quiet: true });

const path = require('path');
const express = require('express');
const session = require('express-session');
const { MongoStore } = require('connect-mongo');
const methodOverride = require('method-override');

const { connectDB, MONGODB_URI, MONGODB_DB } = require('./config/db');
const { runMigrations } = require('./config/migrate');
const { loadUser, requireAuth } = require('./middleware/auth');
const { sseHandler } = require('./realtime');
const qris = require('./qris');
const usdt = require('./usdt');
const dispatcher = require('./dispatcher');
const candy = require('./candy');
const helpers = require('./utils/helpers');
const { asset } = require('./utils/assets');

const isProd = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;

if (isProd && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET is required in production.');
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
// Link webhook server (menu Settings): tanpa login, diamankan token di URL, diterima dari IP mana pun.
// Dipasang sebelum parser form/session agar body diurai sendiri oleh routes/webhook.js.
app.use('/webhook', require('./routes/webhook'));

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

// Session disimpan di MongoDB memakai koneksi mongoose yang sama (dibuat setelah DB terhubung, lihat bawah).
// Dengan begitu tidak ada koneksi kedua yang bisa gagal tanpa tertangani.
let sessionMiddleware = null;
const createSession = (client) =>
  session({
    name: 'duneevent.sid',
    secret: process.env.SESSION_SECRET || 'dev-only-secret-ganti-di-env',
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({ client, dbName: MONGODB_DB, ttl: 60 * 60 * 24 * 7 }),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      maxAge: 1000 * 60 * 60 * 24 * 7,
    },
  });
app.use((req, res, next) => sessionMiddleware(req, res, next));

// Flash message sederhana berbasis session + helper untuk view
app.use((req, res, next) => {
  res.locals.flash = req.session.flash || {};
  delete req.session.flash;
  req.flash = (type, message) => {
    req.session.flash = { ...(req.session.flash || {}), [type]: message };
  };
  res.locals.currentPath = req.path;
  Object.assign(res.locals, helpers, { asset });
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
  if (wantsJson(req)) return res.status(404).json({ ok: false, error: 'Not found.' });
  res.status(404).render('error', { title: 'Not found', status: 404, message: 'The page you are looking for does not exist.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const isNotFound = err.name === 'CastError' || err.status === 404;
  if (!isNotFound) console.error(err);
  const status = isNotFound ? 404 : 500;
  const message = isNotFound ? 'Data not found.' : 'Something went wrong on the server.';
  if (wantsJson(req)) return res.status(status).json({ ok: false, error: message });
  res.status(status).render('error', { title: isNotFound ? 'Not found' : 'Error', status, message });
});

// Tampilkan URI tanpa password di log
const safeUri = (uri) => uri.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:****@');

function explainDbError(err) {
  const lines = [`Failed to connect to MongoDB (${safeUri(MONGODB_URI)}, database "${MONGODB_DB}"): ${err.message}`];
  if (err.code === 18 || /auth/i.test(err.message)) {
    lines.push(
      'Common causes of "Authentication failed":',
      '  1. Wrong username/password in MONGODB_URI.',
      '  2. The URI contains a database name (e.g. .../duneevent) but the user was created in "admin" (e.g. root):',
      '     remove the database name from the URI and set MONGODB_DB, or add ?authSource=admin.',
      '  3. The password contains special characters (@ : / ? # % [ ]): write it URL-encoded,',
      '     e.g. "p@ss#1" -> "p%40ss%231".',
      '  Example: MONGODB_URI=mongodb://root:PASSWORD@127.0.0.1:27017  and  MONGODB_DB=duneevent'
    );
  } else if (/ECONNREFUSED|ENOTFOUND|Server selection timed out/i.test(err.message)) {
    lines.push('MongoDB is unreachable: make sure the MongoDB service is running and the host/port in MONGODB_URI is correct.');
  }
  return lines.join('\n');
}

connectDB()
  .then(async (conn) => {
    sessionMiddleware = createSession(conn.getClient());
    await runMigrations();
    await candy.start(); // tandai pengiriman candy yang terputus
    app.listen(PORT, () => console.log(`Neural Event running at http://localhost:${PORT}`));
    qris.start(); // pembayaran QRIS Duitku (nonaktif jika DUITKU_MERCHANT_CODE / DUITKU_API_KEY kosong)
    usdt.start().catch((e) => console.error('[binance] start failed:', e.message)); // pembayaran USDT otomatis (nonaktif jika BINANCE_API_KEY / BINANCE_API_SECRET kosong)
    dispatcher.start(); // kirim order baru ke server API (menu Settings)
  })
  .catch((err) => {
    console.error(explainDbError(err));
    process.exit(1);
  });
