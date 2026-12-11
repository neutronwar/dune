# DuneEvent

Sistem order berbasis link dengan **dashboard admin** dan **halaman user** satu halaman.
Dibangun dengan Node.js, Express 5, MongoDB (Mongoose), dan EJS.

## Fitur

**User** (`/dashboard`, satu halaman)
- Tombol **+ Order**: tempel link, lalu kirim (hanya link http/https yang valid diterima)
- Riwayat order dalam DataTable (cari, urutkan kolom, paginasi) beserta statusnya: Menunggu, Diproses, Selesai, Dibatalkan

**Admin** (`/admin`)
- Dashboard: total user, total order (dan order hari ini), jumlah per status, order dan user terbaru
- Kelola order: filter status, cari berdasarkan link/code/nama/username, ubah status, hapus
- Kelola user: cari/filter, tambah, edit (termasuk role & reset password), aktifkan/nonaktifkan, hapus (order milik user ikut terhapus)
- Files (`/admin/files`): upload banyak file sekaligus (klik atau seret & lepas, dengan progress), cari, urutkan, download, hapus. Jumlah download tercatat.

**Tabel & realtime**
- Semua tabel memakai DataTables (cari, urutkan, paginasi). Tabel Users & Order admin diproses di server (`/admin/api/*`), sehingga tetap ringan untuk data besar.
- Data realtime lewat Server-Sent Events (`/events`): klik Go to link, perubahan status, order baru/dihapus, dan perubahan user langsung tampil di semua perangkat yang sedang membuka halaman, tanpa refresh. User hanya menerima event order miliknya.
- Event disiarkan dari memori proses; jika aplikasi dijalankan lebih dari satu instance, ganti bus di `src/realtime.js` dengan Redis pub/sub atau MongoDB change streams.

**Files**
- Hanya admin yang bisa upload, melihat, dan download file.
- Isi file disimpan di folder `uploads/` (bisa diganti lewat `UPLOAD_DIR`) dengan nama acak; nama asli, ukuran, tipe, dan pengupload disimpan di MongoDB.
- Batas: `MAX_UPLOAD_MB` per file (default 2048 MB), maksimal 10 file sekali upload.
- **Upload bertahap (chunked)**: browser memotong file per `UPLOAD_CHUNK_MB` (default 5 MB) dan mengirimnya satu per satu, jadi tiap request jauh di bawah batas Cloudflare (100 MB dan 100 detik per request). Potongan disambung di `uploads/.tmp/`. Jika koneksi putus, upload otomatis mencoba lagi dan melanjutkan dari byte terakhir yang diterima server. Upload bisa dibatalkan, dan potongan yang ditinggalkan dihapus otomatis setelah 24 jam.
- Jika memakai nginx di depan aplikasi, set `client_max_body_size` sedikit di atas `UPLOAD_CHUNK_MB` (mis. `10m`); default nginx hanya 1 MB.
- File selalu dikirim sebagai unduhan (`Content-Disposition: attachment`, `nosniff`), tidak pernah dibuka langsung di browser.
- Folder `uploads/` tidak ikut git; sertakan dalam backup bersama database.

**Username**
- Login memakai username (bukan email). Username otomatis dibuat huruf kecil; spasi dan simbol dihapus (hanya `a-z0-9`, 3–30 karakter).
- Data lama dengan email dimigrasi otomatis saat server start (`src/config/migrate.js`).

**Keamanan**
- Password di-hash dengan bcrypt, session disimpan di MongoDB (`connect-mongo`)
- Session di-regenerate saat login, cookie `httpOnly` + `sameSite=lax`
- Akun yang dinonaktifkan/dihapus langsung kehilangan akses
- Admin tidak bisa menghapus, menonaktifkan, atau menurunkan role dirinya sendiri

## Menjalankan

Prasyarat: Node.js 20+ dan MongoDB berjalan di `localhost:27017`.

```bash
npm install
cp .env.example .env      # lalu ubah SESSION_SECRET & password admin
npm run seed              # buat admin + data contoh
npm run dev               # http://localhost:3000
```

Akun bawaan dari seed:

| Role  | Username | Password   |
|-------|----------|------------|
| Admin | admin    | admin12345 |
| User  | user     | user12345  |

Segera ganti password tersebut setelah login.

## Struktur

```
src/
  app.js               # setup Express, session, routing, error handler
  realtime.js          # Server-Sent Events: publish & stream /events
  seed.js              # admin awal + data contoh
  config/db.js         # koneksi MongoDB
  models/              # User, Order, File
  middleware/auth.js   # loadUser, requireAuth, requireAdmin, guestOnly
  routes/              # auth.js, admin.js, files.js, user.js
  utils/helpers.js     # label status, helper pencarian, dll.
  views/               # template EJS (admin/, user/, auth/, partials/)
public/                # CSS & JS (js/tables.js = semua DataTables + realtime)
uploads/               # isi file dari menu Files (dibuat otomatis)
```
