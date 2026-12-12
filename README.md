# DuneEvent

Sistem order berbasis link dengan **dashboard admin** dan **halaman user** satu halaman.
Dibangun dengan Node.js, Express 5, MongoDB (Mongoose), dan EJS.

## Fitur

**User** (`/dashboard`, satu halaman)
- Tombol **+ Order**: tempel link, lalu kirim (hanya link http/https yang valid diterima)
- Riwayat order dalam DataTable (cari, urutkan kolom, paginasi) beserta statusnya: Menunggu, Diproses, Selesai, Dibatalkan
- Status pembayaran tiap order (default **Belum bayar**) dan tombol **Pay**: menampilkan tagihan = jumlah order belum dibayar × harga per order user tersebut (default `ORDER_PRICE` Rp10.000, atau `ORDER_PRICE_USD` untuk user USD). Order yang dibatalkan tidak ditagihkan.
- **Lapor kurang** pada order yang sudah Selesai: user mengisi jumlah yang kurang (1–target) dan catatan opsional; order kembali **Diproses** dengan progres dimundurkan (mis. kurang 3 → 7/10) agar admin memproses ulang. Laporan tampil di tabel Order admin.
- Di dialog Pay, jika **Duitku** aktif: tombol **Bayar dengan QRIS** membuat QR **ShopeePay QRIS** untuk semua tagihan. User scan QR (atau simpan QR / buka halaman bayar Duitku), dan order otomatis **Lunas** setelah Duitku mengonfirmasi pembayaran, tanpa upload bukti. QR berlaku `DUITKU_EXPIRY_MINUTES` menit dan bisa dibatalkan. Selama menunggu, order berstatus **Menunggu pembayaran**.
- Jika Duitku tidak aktif (pembayaran manual): tujuan transfer (`PAYMENT_METHOD`, `PAYMENT_ACCOUNT`, `PAYMENT_NAME`) dan upload **bukti bayar** (JPG/PNG/WEBP, maks. `PROOF_MAX_MB`). Order menunggu sampai admin menyetujui (Lunas) atau menolak (kembali Belum bayar, alasan terlihat oleh user).

**Admin** (`/admin`)
- Dashboard: total user, total order (dan order hari ini), jumlah per status, order dan user terbaru
- Kelola order: filter status, cari berdasarkan link/code/nama/username, ubah status, tandai pembayaran Lunas/Belum bayar, hapus
- Pembayaran (`/admin/payments`): tab **Verifikasi** bukti bayar manual (lihat foto, Setujui/Tolak) dan transaksi QRIS (QR belum dibayar, lunas, kedaluwarsa, dibatalkan; tombol **Cek status** menanyakan langsung ke Duitku), ringkasan belum dibayar / total lunas / lunas hari ini, tagihan per user (tombol **Tandai lunas** melunasi semua tagihan user sekaligus), riwayat lunas (bisa dibatalkan). Nominal lunas disimpan saat pelunasan, sehingga riwayat tidak berubah jika `ORDER_PRICE` diganti.
- Kelola user: cari/filter, tambah, edit (termasuk role & reset password), aktifkan/nonaktifkan, hapus (order milik user ikut terhapus)
- **Harga per user**: di form user pilih **mata uang tagihan** (Rupiah/IDR atau Dollar/USD) dan **harga per order** khusus (kosong = harga default `ORDER_PRICE` / `ORDER_PRICE_USD`). Harga berlaku untuk semua tagihan user yang belum dibayar; order yang sudah lunas tetap memakai nominal & mata uang saat dilunasi. User USD membayar dengan **USDT lewat Binance** (1 USDT = 1 USD) ke `PAYMENT_BINANCE_PAY_ID` (a.n. `PAYMENT_BINANCE_NAME`) dan/atau alamat deposit `PAYMENT_USDT_ADDRESS` di jaringan `PAYMENT_USDT_NETWORK`, lalu upload bukti bayar dan admin memverifikasi seperti pembayaran manual (QRIS Duitku hanya Rupiah). Total di menu Pembayaran dipisah per mata uang, mis. `Rp100.000 + $12.00`.
- Files (`/admin/files`): upload banyak file sekaligus (klik atau seret & lepas, dengan progress), cari, urutkan, download, hapus. Jumlah download tercatat.
- Server (`/admin/server`): daftar server API eksternal dengan tombol **+ Tambah server** (nama, URL API, API key), edit, dan hapus. Status tiap server (online/offline, latensi, ringkasan `/api/status` dan jumlah `/api/remaining?list=0`) dicek otomatis tiap 30 detik. Halaman detail tiap server membaca `/api/status`, `/api/remaining` (filter tag, opsi hanya jumlah), `/api/jobs`, dan detail `/api/jobs/:id`.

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

**Pembayaran QRIS (Duitku)**
- Daftar di Duitku, buat proyek, lalu isi `DUITKU_MERCHANT_CODE` dan `DUITKU_API_KEY` di `.env`. Pastikan metode **ShopeePay QRIS** (kode `SP`) aktif di proyek. Metode lain bisa dipakai lewat `DUITKU_PAYMENT_METHOD`.
- `DUITKU_SANDBOX=true` (default) memakai sandbox untuk uji coba; set `false` untuk production.
- Isi `APP_URL` dengan alamat publik aplikasi. Callback Duitku dikirim ke `APP_URL/payments/duitku/callback` (signature diverifikasi, nominal harus cocok dengan tagihan). Daftarkan URL itu juga di pengaturan proyek Duitku.
- Jika callback tidak bisa sampai (mis. aplikasi di localhost), status tetap dicek ke Duitku secara berkala (tiap ±30 detik di server, dan tiap 5 detik saat dialog Pay terbuka), jadi order tetap Lunas otomatis, hanya sedikit lebih lambat.
- QR yang kedaluwarsa, gagal, atau dibatalkan mengembalikan order ke **Belum bayar**. Jika pembayaran ternyata masuk setelah itu, order tetap dilunasi dan peringatan dicatat di log server (cek kemungkinan bayar ganda).
- Jika `DUITKU_MERCHANT_CODE` / `DUITKU_API_KEY` kosong, aplikasi memakai pembayaran manual (upload bukti bayar) seperti sebelumnya.

**Server API**
- Request ke server API dikirim dari server aplikasi dengan header `X-API-Key`; API key disimpan di MongoDB dan tidak pernah dikirim ke browser (hanya 4 karakter terakhir yang tampil).
- URL diisi alamat dasar tanpa `/api` (mis. `http://1.2.3.4:8000`); `/api` di akhir otomatis dibuang. Redirect tidak diikuti agar API key tidak terkirim ke host lain.
- Respons ditampilkan apa adanya: objek jadi daftar label–nilai, array objek jadi tabel (tombol **Detail** muncul jika ada kolom `id`), dan JSON mentah bisa dilihat lewat **Lihat JSON**.
- Timeout per request `SERVER_API_TIMEOUT_MS` (default 10000).

**Pengiriman order otomatis ke server**
- Setiap order baru masuk antrean lalu dikirim dengan `POST <URL API>/api/link` body `{"url": "<link order>", "count": <target - progres>}` (`count` = jumlah yang masih dibutuhkan order, minimal 1) ke server yang: mengaktifkan **Terima order otomatis** (opsi di form server), sedang tidak memegang order aktif, dan jumlah remaining-nya terbaca. Server dengan remaining 0 tetap dikirimi order; remaining terbanyak didahulukan.
- Remaining dibaca dari `/api/remaining?list=0`: angka langsung, field `remaining`/`total`/`count`/`left`/`available`, atau jumlah semua angka per tag (mis. `{"Farm":40,"Main":12}` = 52). Jika tidak terbaca, server tampil **Remaining tidak terbaca** dan tidak dikirimi order.
- Satu order satu job: order dipegang server sampai job-nya benar-benar selesai, tidak ada job ke-2 otomatis. Job dianggap masih berjalan selama baru dikirim (< `DISPATCH_GRACE_SECONDS`, default 90 detik), server melaporkan `inProgress` > 0 di `/api/remaining?list=0`, `/api/jobs/:id` melaporkan status berjalan (running/queued/pending/...), atau, jika status job tidak terbaca, server belum diam terus-menerus selama `DISPATCH_IDLE_DONE_SECONDS` (default 300 detik; hasil game baru lewat webhook mengulang hitungan). Antrean dicek tiap 30 detik.
- Job selesai tapi order belum mencapai target: order ditandai **⏹ Job selesai** (tampil di tabel Order dan menu Server) dan server dilepas. Klik **Kirim ulang** untuk mengirim job baru. Kirim ulang (atau user lapor kurang) saat job masih berjalan disimpan dan baru dikirim setelah job itu selesai.
- Jika server tidak melaporkan `inProgress`, server dianggap sibuk sampai order-nya Selesai/Dibatalkan/dihapus.
- Gagal kirim (server mati / error): order kembali ke antrean dan server itu dilewati 60 detik. Penyebabnya tampil di chip **Antre server** pada tabel Order admin.
- Tabel Order admin menampilkan tujuan order (🖥 nama server · job) dan tombol **Kirim ke server** (order lama / belum terkirim) atau **Kirim ulang**. Order yang dilaporkan kurang oleh user ikut dikirim ulang.
- Menu Server menampilkan jumlah order yang antre, order yang sedang dipegang tiap server (code, progres, job), dan remaining.
- Order yang dibuat sebelum fitur ini tidak dikirim otomatis; gunakan **Kirim ke server** jika perlu.

**Webhook hasil game**
- Tiap server punya link webhook unik `APP_URL/webhook/<token>` (tampil di halaman detail server, tombol **Salin**; juga **Salin webhook** di daftar). Isi `APP_URL` agar link memakai alamat publik; tanpa itu dipakai alamat yang sedang dibuka admin.
- Server mengirim `POST` JSON, mis. `{"event":"game_result","urlCode":"42310_46jsxy","iggId":2185774002,"code":0,"message":"OK","gems":1010,"time":"..."}`.
- Event `game_result` dengan `code` 0 menambah progres **+1** pada order aktif (Menunggu/Diproses) tertua yang code-nya sama dengan `urlCode`, sama seperti klik Go to link: order jadi Diproses, lalu Selesai saat mencapai target. Jika order itu penuh, dilanjutkan ke order berikutnya dengan code yang sama.
- Kiriman ulang event yang sama (server, event, `iggId`, `urlCode`, `time` sama) hanya dihitung sekali. `code` selain 0 dicatat sebagai **Game gagal** dan tidak dihitung.
- Semua event tercatat di halaman detail server (hasil: +1 dihitung, order tidak ada, order sudah selesai, game gagal, diabaikan) dan dihapus otomatis setelah 30 hari.
- Asal tiap request dicatat: IP pengirim, User-Agent, negara (`CF-IPCountry`), header `X-Forwarded-For` / `CF-Connecting-IP`, dan alamat koneksi langsung. IP dicocokkan dengan host di URL API server (di-resolve lewat DNS): **✓ server** jika sama, **⚠ IP lain** jika berbeda. Ringkasan sumber per IP (24 jam) tampil di atas log; arahkan kursor ke sumber untuk detail header.
- IP pengirim: tanpa proxy dipakai alamat koneksi langsung. Dengan `NODE_ENV=production` (`trust proxy` aktif) IP diambil dari `X-Forwarded-For`, atau `CF-Connecting-IP` jika lewat Cloudflare. Jangan jalankan production tanpa reverse proxy, karena header itu bisa dipalsukan pengirim.
- Menu **🪝 Webhook** (`/admin/webhooks`): history semua event dari semua server, diperbarui realtime. Filter per server dan per hasil (tab menampilkan jumlah 24 jam terakhir), cari berdasarkan code (atau tempel link order), IGG ID, IP, atau teks pesan, urutkan per kolom. Tombol **Detail** menampilkan payload mentah, asal request (IP, User-Agent, header proxy), dan order terkait; klik code untuk membuka order-nya.
- Link diamankan oleh token di URL: jaga kerahasiaannya. **Buat link baru** membuat link lama langsung tidak berlaku.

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

Koneksi database diatur di `.env`, URI dan nama database dipisah:

```env
MONGODB_URI=mongodb://user:password@host:27017   # tanpa nama database
MONGODB_DB=duneevent
```

Tanpa nama database di URI, login dicek di database `admin` (cocok untuk user `root`). Jika user dibuat di database lain, tambahkan `?authSource=<nama_db>`. Karakter khusus di password ditulis URL-encoded (`@` → `%40`).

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
  serverApi.js         # klien server API menu Server (status, remaining, jobs, link)
  dispatcher.js        # antrean & pengiriman order otomatis ke server (POST /api/link)
  duitku.js            # klien API Duitku (buat transaksi, cek status, validasi callback)
  qris.js              # alur QRIS: buat/batalkan QR, callback, pengecek status berkala
  seed.js              # admin awal + data contoh
  config/db.js         # koneksi MongoDB
  models/              # User, Order, Payment, File, Server, WebhookEvent
  middleware/auth.js   # loadUser, requireAuth, requireAdmin, guestOnly
  routes/              # auth.js, admin.js, files.js, payments.js, server.js, webhook.js, webhooks.js, user.js
  utils/helpers.js     # label status, helper pencarian, dll.
  views/               # template EJS (admin/, user/, auth/, partials/)
public/                # CSS & JS (js/tables.js = semua DataTables + realtime)
uploads/               # isi file dari menu Files (dibuat otomatis)
```
