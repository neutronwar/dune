// Menu Files (khusus admin): upload, daftar (DataTables server-side), download, hapus.
// Dipasang di dalam router admin, jadi requireAdmin sudah berlaku untuk semua route di sini.
//
// Upload bertahap (chunked): browser memotong file menjadi potongan kecil (CHUNK_MB) dan mengirimnya
// satu per satu, sehingga tiap request jauh di bawah batas Cloudflare (100 MB / 100 detik per request).
// Potongan disambung di UPLOAD_DIR/.tmp lalu dipindah ke UPLOAD_DIR saat selesai. Upload bisa dilanjutkan
// dari byte terakhir yang diterima jika koneksi putus.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const express = require('express');
const multer = require('multer');
const File = require('../models/File');
const User = require('../models/User');
const { escapeRegex, notFound } = require('../utils/helpers');
const { publish } = require('../realtime');

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', '..', 'uploads'));
const TMP_DIR = path.join(UPLOAD_DIR, '.tmp');
const MB = 1024 * 1024;
const MAX_MB = Math.max(1, parseInt(process.env.MAX_UPLOAD_MB, 10) || 2048); // batas ukuran per file
const CHUNK_MB = Math.min(90, Math.max(1, parseInt(process.env.UPLOAD_CHUNK_MB, 10) || 5)); // ukuran tiap potongan
const DIRECT_MAX_MB = Math.min(MAX_MB, 90); // upload biasa (tanpa JavaScript) tetap di bawah batas Cloudflare
const MAX_FILES = 10;
const STALE_MS = 24 * 60 * 60 * 1000; // upload yang tidak selesai dalam 24 jam dibersihkan
fs.mkdirSync(TMP_DIR, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomUUID()), // nama acak tanpa ekstensi: tidak bisa dieksekusi/ditebak
  }),
  limits: { fileSize: DIRECT_MAX_MB * MB, files: MAX_FILES, fields: 10 },
  defParamCharset: 'utf8', // nama file non-ASCII (mis. "laporan ñ.pdf") tetap benar
}).array('files', MAX_FILES);

const router = express.Router();

const wantsJson = (req) => (req.get('Accept') || '').includes('application/json');
const diskPath = (f) => path.join(UPLOAD_DIR, f.storedName);
const removeFromDisk = (name) => fs.promises.unlink(path.join(UPLOAD_DIR, name)).catch(() => {});
const publishFile = (type, id) => publish('file', { type, id: id ? String(id) : null });

// Buang karakter berbahaya/kontrol dan path dari nama file asli
function cleanName(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim();
  return (cleaned || 'file').slice(0, 255);
}

const fileRow = (f) => ({
  id: String(f._id),
  name: f.originalName,
  mimetype: f.mimetype,
  size: f.size,
  downloads: f.downloads,
  createdAt: f.createdAt,
  uploadedBy: f.uploadedBy && f.uploadedBy.name ? { name: f.uploadedBy.name, username: f.uploadedBy.username } : null,
});

function reply(req, res, { ok = true, status, message, data = {} }) {
  if (wantsJson(req)) return res.status(status || (ok ? 200 : 400)).json(ok ? { ok, message, ...data } : { ok, error: message });
  req.flash(ok ? 'success' : 'error', message);
  res.redirect('/admin/files');
}

const uploadError = (err) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return `Ukuran file maksimal ${DIRECT_MAX_MB} MB (aktifkan JavaScript untuk upload file besar).`;
    if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return `Maksimal ${MAX_FILES} file sekali upload.`;
    return 'Upload gagal: data tidak valid.';
  }
  return null;
};

/* -------------------------------- Halaman -------------------------------- */

router.get('/', (req, res) => {
  res.render('admin/files/index', { title: 'Files', maxMb: MAX_MB, maxFiles: MAX_FILES, chunkMb: CHUNK_MB });
});

router.get('/api', async (req, res) => {
  const start = Math.max(0, parseInt(req.query.start, 10) || 0);
  const length = Math.min(100, Math.max(1, parseInt(req.query.length, 10) || 10));
  const search = String(req.query.q || '').trim().slice(0, 100);
  const sortable = { name: 'originalName', size: 'size', createdAt: 'createdAt', downloads: 'downloads' };
  const field = sortable[req.query.col];
  const sort = { ...(field ? { [field]: req.query.dir === 'asc' ? 1 : -1 } : { createdAt: -1 }), _id: -1 };

  const filter = {};
  if (search) {
    const re = new RegExp(escapeRegex(search), 'i');
    const userIds = await User.find({ $or: [{ name: re }, { username: re }] }).distinct('_id');
    filter.$or = [{ originalName: re }, { mimetype: re }, { uploadedBy: { $in: userIds } }];
  }

  const [recordsTotal, recordsFiltered, files, totalSize] = await Promise.all([
    File.countDocuments(),
    File.countDocuments(filter),
    File.find(filter).sort(sort).skip(start).limit(length).populate('uploadedBy', 'name username'),
    File.aggregate([{ $group: { _id: null, size: { $sum: '$size' } } }]),
  ]);
  res.json({
    draw: parseInt(req.query.draw, 10) || 0,
    recordsTotal,
    recordsFiltered,
    totalSize: totalSize[0]?.size || 0,
    data: files.map(fileRow),
  });
});

/* --------------- Upload biasa (fallback tanpa JavaScript, file kecil) --------------- */

router.post('/', (req, res, next) => {
  upload(req, res, async (err) => {
    const files = req.files || [];
    if (err) {
      await Promise.all(files.map((f) => removeFromDisk(f.filename)));
      const message = uploadError(err);
      if (!message) return next(err);
      return reply(req, res, { ok: false, status: 413, message });
    }
    if (!files.length) return reply(req, res, { ok: false, status: 422, message: 'Pilih minimal satu file.' });

    try {
      const docs = await File.insertMany(
        files.map((f) => ({
          originalName: cleanName(f.originalname),
          storedName: f.filename,
          mimetype: String(f.mimetype || 'application/octet-stream').slice(0, 200),
          size: f.size,
          uploadedBy: req.user._id,
        }))
      );
      publishFile('created');
      const message = docs.length === 1 ? `File "${docs[0].originalName}" berhasil diupload.` : `${docs.length} file berhasil diupload.`;
      reply(req, res, { status: 201, message, data: { files: docs.map((d) => fileRow({ ...d.toObject(), uploadedBy: req.user })) } });
    } catch (e) {
      await Promise.all(files.map((f) => removeFromDisk(f.filename)));
      next(e);
    }
  });
});

/* ------------------------- Upload bertahap (chunked) ------------------------- */

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const partPath = (id) => path.join(TMP_DIR, `${id}.part`);
const metaPath = (id) => path.join(TMP_DIR, `${id}.json`);
const writing = new Set(); // cegah dua potongan ditulis bersamaan ke upload yang sama

async function sizeOnDisk(file) {
  try { return (await fs.promises.stat(file)).size; } catch { return null; }
}

async function removeUpload(id) {
  await Promise.all([fs.promises.unlink(partPath(id)).catch(() => {}), fs.promises.unlink(metaPath(id)).catch(() => {})]);
}

// Ambil sesi upload milik admin ini; lempar 404 jika tidak ada/kedaluwarsa
async function loadUpload(req) {
  const { id } = req.params;
  if (!UUID_RE.test(id)) throw notFound('Sesi upload tidak ditemukan.');
  let meta;
  try { meta = JSON.parse(await fs.promises.readFile(metaPath(id), 'utf8')); } catch { throw notFound('Sesi upload tidak ditemukan atau sudah kedaluwarsa.'); }
  if (meta.user !== String(req.user._id)) throw notFound('Sesi upload tidak ditemukan.');
  const received = await sizeOnDisk(partPath(id));
  if (received === null) throw notFound('Sesi upload tidak ditemukan.');
  return { id, meta, received };
}

// 1) Mulai upload: kirim nama, ukuran, tipe -> dapat uploadId & ukuran potongan
router.post('/uploads', async (req, res) => {
  const name = cleanName(req.body.name);
  const size = Number(req.body.size);
  if (!Number.isSafeInteger(size) || size < 0) return res.status(422).json({ ok: false, error: 'Ukuran file tidak valid.' });
  if (size > MAX_MB * MB) return res.status(413).json({ ok: false, error: `"${name}" melebihi batas ${MAX_MB} MB.` });

  const id = crypto.randomUUID();
  const meta = {
    name,
    size,
    mimetype: String(req.body.type || '').slice(0, 200) || 'application/octet-stream',
    user: String(req.user._id),
    startedAt: Date.now(),
  };
  await fs.promises.writeFile(partPath(id), '');
  await fs.promises.writeFile(metaPath(id), JSON.stringify(meta));
  res.status(201).json({ ok: true, uploadId: id, chunkSize: CHUNK_MB * MB, received: 0 });
});

// Status upload (untuk melanjutkan setelah koneksi putus)
router.get('/uploads/:id', async (req, res) => {
  const { meta, received } = await loadUpload(req);
  res.json({ ok: true, received, size: meta.size });
});

// 2) Kirim satu potongan: body = byte mentah, ?offset = posisi awal potongan di file
router.put('/uploads/:id', async (req, res) => {
  const { id, meta, received } = await loadUpload(req);
  const offset = Number(req.query.offset);
  const maxBytes = Math.min(CHUNK_MB * MB, meta.size - received); // tidak boleh lebih dari potongan / sisa file

  // Offset harus tepat di akhir data yang sudah diterima; jika tidak, beri tahu posisi yang benar
  if (offset !== received) return res.status(409).json({ ok: false, error: 'Posisi potongan tidak sesuai.', received });
  if (Number(req.get('Content-Length')) > maxBytes) return res.status(413).json({ ok: false, error: 'Potongan terlalu besar.', received });
  if (writing.has(id)) return res.status(409).json({ ok: false, error: 'Potongan lain sedang diproses.', received });

  writing.add(id);
  let tooBig = false;
  try {
    let bytes = 0;
    const limit = new Transform({
      transform(buf, enc, cb) {
        bytes += buf.length;
        if (bytes > maxBytes) { tooBig = true; return cb(new Error('Potongan terlalu besar.')); }
        cb(null, buf);
      },
    });
    await pipeline(req, limit, fs.createWriteStream(partPath(id), { flags: 'a' }));
  } catch {
    if (tooBig) { // data melebihi batas: buang seluruh upload agar file tidak rusak
      await removeUpload(id);
      return res.status(413).json({ ok: false, error: 'Potongan terlalu besar. Upload dibatalkan.' });
    }
    // Koneksi putus di tengah potongan: data parsial tetap tersimpan, klien melanjutkan dari 'received'
    if (!res.headersSent && !req.destroyed) {
      return res.status(400).json({ ok: false, error: 'Potongan gagal diterima.', received: await sizeOnDisk(partPath(id)) });
    }
    return;
  } finally {
    writing.delete(id);
  }

  const now = await sizeOnDisk(partPath(id));
  if (now > meta.size) { // tidak seharusnya terjadi; batalkan agar file tidak rusak
    await removeUpload(id);
    return res.status(422).json({ ok: false, error: 'Data melebihi ukuran file. Upload dibatalkan.' });
  }
  res.json({ ok: true, received: now, size: meta.size });
});

// 3) Selesai: pindahkan file ke penyimpanan & catat di database
router.post('/uploads/:id/complete', async (req, res) => {
  const { id, meta, received } = await loadUpload(req);
  if (writing.has(id)) return res.status(409).json({ ok: false, error: 'Potongan masih diproses.', received });
  if (received !== meta.size) {
    return res.status(409).json({ ok: false, error: `Upload belum lengkap (${received} dari ${meta.size} byte).`, received });
  }

  const storedName = crypto.randomUUID();
  await fs.promises.rename(partPath(id), path.join(UPLOAD_DIR, storedName));
  await fs.promises.unlink(metaPath(id)).catch(() => {});
  let doc;
  try {
    doc = await File.create({ originalName: meta.name, storedName, mimetype: meta.mimetype, size: meta.size, uploadedBy: req.user._id });
  } catch (e) {
    await removeFromDisk(storedName);
    throw e;
  }
  publishFile('created');
  res.status(201).json({
    ok: true,
    message: `File "${doc.originalName}" berhasil diupload.`,
    file: fileRow({ ...doc.toObject(), uploadedBy: req.user }),
  });
});

// Batalkan upload yang belum selesai
router.delete('/uploads/:id', async (req, res) => {
  const { id } = await loadUpload(req);
  if (writing.has(id)) return res.status(409).json({ ok: false, error: 'Potongan masih diproses, coba lagi.' });
  await removeUpload(id);
  res.json({ ok: true, message: 'Upload dibatalkan.' });
});

// Bersihkan potongan upload yang ditinggalkan (lebih dari 24 jam)
async function cleanStaleUploads() {
  let names = [];
  try { names = await fs.promises.readdir(TMP_DIR); } catch { return; }
  const now = Date.now();
  await Promise.all(names.map(async (n) => {
    const id = n.replace(/\.(part|json)$/, '');
    if (!UUID_RE.test(id) || writing.has(id)) return;
    try {
      const st = await fs.promises.stat(path.join(TMP_DIR, n));
      if (now - st.mtimeMs > STALE_MS) await fs.promises.unlink(path.join(TMP_DIR, n));
    } catch { /* sudah terhapus */ }
  }));
}
cleanStaleUploads();
setInterval(cleanStaleUploads, 60 * 60 * 1000).unref();

/* -------------------------------- Download ------------------------------- */

router.get('/:id/download', async (req, res) => {
  const file = await File.findById(req.params.id);
  if (!file) throw notFound('File tidak ditemukan.');
  try {
    await fs.promises.access(diskPath(file));
  } catch {
    throw notFound('File tidak ada di server (mungkin sudah dihapus dari disk).');
  }

  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'private, no-store');
  // Content-Disposition: attachment -> selalu diunduh, tidak dibuka di browser (aman dari HTML/SVG berbahaya)
  res.download(diskPath(file), file.originalName, { dotfiles: 'deny' }, async (err) => {
    if (err) {
      if (!res.headersSent) res.status(500).end();
      return;
    }
    await File.updateOne({ _id: file._id }, { $inc: { downloads: 1 } }, { timestamps: false });
    publishFile('updated', file._id);
  });
});

/* ---------------------------------- Hapus -------------------------------- */

router.delete('/:id', async (req, res) => {
  const file = await File.findByIdAndDelete(req.params.id);
  if (!file) throw notFound('File tidak ditemukan.');
  await removeFromDisk(file.storedName);
  publishFile('deleted', file._id);
  reply(req, res, { message: `File "${file.originalName}" berhasil dihapus.` });
});

module.exports = router;
module.exports.UPLOAD_DIR = UPLOAD_DIR;
