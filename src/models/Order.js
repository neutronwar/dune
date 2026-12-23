const mongoose = require('mongoose');

const ORDER_STATUSES = ['pending', 'processing', 'completed', 'cancelled'];
// Status "tutup": order selesai/dibatalkan. Waktunya dicatat di closedAt (null selama order masih terbuka).
const CLOSED_STATUSES = ['completed', 'cancelled'];
const DEFAULT_TARGET = 10; // jumlah klik "Go to link" sampai order otomatis selesai
// unpaid = belum bayar, pending = bukti bayar dikirim & menunggu verifikasi admin, paid = lunas
const PAYMENT_STATUSES = ['unpaid', 'pending', 'paid'];
// Harga default per order (Rupiah). Harga & mata uang bisa diatur per user (src/utils/money.js).
// Harga & mata uang disalin ke order saat order dibuat (price/currency), jadi tagihan order Unpaid
// tidak ikut berubah jika harga user diganti. Tagihan user = jumlah harga order belum dibayar.
const { DEFAULT_PRICE, CURRENCY_CODES, priceOf, roundMoney } = require('../utils/money');

const ORDER_PRICE = DEFAULT_PRICE.IDR;

// Ambil parameter ?code=... dari link, mis. https://lordsmobile.igg.com/event/x/?code=19774_2347fi -> "19774_2347fi"
function extractCode(link) {
  try {
    const code = new URL(link).searchParams.get('code');
    return code ? code.trim().slice(0, 200) || null : null;
  } catch {
    return null;
  }
}

// Order candy (menu Popularity) memakai koleksi yang sama supaya tagihan & pembayaran berlaku juga untuknya.
// Isinya ada di field candy (null = order Invite Link); price = total order; code = keterangan untuk daftar tagihan.
// Pengirimannya diatur src/candy.js, bukan dispatcher. candy.state:
//   waiting = menunggu disetujui admin
//   queued  = disetujui, menunggu giliran kirim (satu per satu)
//   sending = sedang dikirim server
//   review  = berhenti di tengah / hasilnya tidak pasti: admin harus mengecek lalu menyelesaikan atau mengirim sisanya
//   done    = selesai
const CANDY_STATES = ['waiting', 'queued', 'sending', 'review', 'done'];
const candySchema = new mongoose.Schema(
  {
    itemId: { type: Number, required: true, enum: [840, 841] },
    recipient: { type: String, required: true, maxlength: 50 },
    amount: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true, min: 0 }, // harga per 1.000 candy saat order dibuat
    state: { type: String, enum: CANDY_STATES, default: 'waiting' },
    sent: { type: Number, default: 0, min: 0 }, // jumlah yang diketahui sudah terkirim
    error: { type: String, default: '' }, // khusus admin
    note: { type: String, default: '', maxlength: 300 }, // alasan penolakan, tampil ke user
    queuedAt: { type: Date, default: null },
    resends: { type: Number, default: 0, min: 0 }, // kirim ulang otomatis sisa setelah Partly sent (lihat src/candy.js)
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // null = otomatis
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // admin yang menambahkan order ini (null = user sendiri)
    // Pilihan guild khusus order ini (dari form admin); null = pengaturan order candy di menu Popularity
    leaveCurrent: { type: Boolean, default: null },
    leaveAfter: { type: Boolean, default: null },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    link: { type: String, required() { return !this.candy; }, trim: true, maxlength: 2048 },
    candy: { type: candySchema, default: null },
    code: { type: String, trim: true, maxlength: 200, default: null, index: true },
    status: { type: String, enum: ORDER_STATUSES, default: 'pending', index: true },
    // Waktu order ditutup (jadi Completed/Cancelled); dikosongkan lagi jika order dibuka kembali
    closedAt: { type: Date, default: null, index: true },
    clicks: { type: Number, default: 0, min: 0 },
    target: { type: Number, default: DEFAULT_TARGET, min: 1 },
    // Harga per order saat order dibuat (harga user saat itu); null hanya pada data lama sebelum migrasi
    price: { type: Number, default: null, min: 0 },
    currency: { type: String, enum: [...CURRENCY_CODES, null], default: null },
    paymentStatus: { type: String, enum: PAYMENT_STATUSES, default: 'unpaid', index: true },
    paidAt: { type: Date, default: null, index: true },
    paidAmount: { type: Number, default: null, min: 0 }, // nominal saat ditandai lunas (tetap walau harga berubah)
    paidCurrency: { type: String, enum: [...CURRENCY_CODES, null], default: null }, // mata uang paidAmount (null = IDR, data lama)
    payment: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', default: null, index: true }, // bukti bayar terkait
    // Laporan "kurang" terakhir dari user: order Selesai dibuka lagi (Diproses) untuk diproses ulang
    report: {
      type: new mongoose.Schema({ short: Number, note: String, at: Date }, { _id: false }),
      default: null,
    },
    reportCount: { type: Number, default: 0, min: 0 },
    // Pengiriman otomatis ke server API (menu Settings), lihat src/dispatcher.js
    //   queued  = menunggu server yang sedang kosong
    //   sending = sedang dikirim (POST /api/link)
    //   sent    = sudah diterima server; order dipegang server itu sampai job-nya benar-benar selesai.
    //   done    = job selesai tapi order belum mencapai target; tidak dikirim ulang otomatis (klik Kirim ulang)
    //   stalled = (versi lama) berhenti dikirim ulang karena beberapa job selesai tanpa menambah progres
    dispatch: {
      type: new mongoose.Schema(
        {
          status: { type: String, enum: ['queued', 'sending', 'sent', 'done', 'stalled'], default: 'queued' },
          server: { type: mongoose.Schema.Types.ObjectId, ref: 'Server', default: null },
          // Server tetap order ini: diisi saat pertama kali berhasil dikirim. Job berikutnya (kirim ulang, lapor kurang,
          // Kirim ulang dari admin) hanya dikirim ke server ini, tidak ke server lain. Dilepas hanya jika server dihapus.
          assignedServer: { type: mongoose.Schema.Types.ObjectId, ref: 'Server', default: null },
          queuedAt: { type: Date, default: null },
          sentAt: { type: Date, default: null },
          jobId: { type: String, default: '' }, // ID job dari balasan server (jika ada)
          response: { type: String, default: '' }, // balasan server (JSON, dipotong)
          attempts: { type: Number, default: 0 }, // jumlah percobaan kirim yang gagal
          sends: { type: Number, default: 0 }, // jumlah job yang sudah dikirim untuk order ini
          clicksAtSend: { type: Number, default: 0 }, // progres saat job terakhir dikirim
          idleJobs: { type: Number, default: 0 }, // (versi lama, tidak dipakai lagi)
          resend: { type: Boolean, default: false }, // Kirim ulang diminta saat job masih berjalan: job baru dikirim setelah job itu selesai
          lastError: { type: String, default: '' },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps: true }
);

orderSchema.index({ 'dispatch.status': 1, createdAt: 1 });
orderSchema.index({ 'dispatch.server': 1, status: 1 });
orderSchema.index({ 'candy.state': 1, 'candy.queuedAt': 1 });

// Code selalu mengikuti link
orderSchema.pre('validate', function setCode() {
  if (this.isModified('link')) this.code = extractCode(this.link);
});

// closedAt mengikuti status untuk order yang disimpan lewat save()/create()
orderSchema.pre('validate', function setClosedAt() {
  if (!this.isNew && !this.isModified('status')) return;
  if (!CLOSED_STATUSES.includes(this.status)) this.closedAt = null;
  else if (!this.closedAt || !this.isNew) this.closedAt = new Date();
});

// Filter jenis order
const LINK = { candy: null }; // order Invite Link
const CANDY = { 'candy.itemId': { $in: [840, 841] } }; // order candy (Popularity)

/**
 * Catat satu klik "Go to link" secara atomik.
 * - Hanya order berstatus Menunggu/Diproses yang belum mencapai target yang dihitung.
 * - Klik pertama memindahkan status ke "processing"; saat clicks == target status jadi "completed".
 * Mengembalikan { order, counted } atau null jika order tidak ada.
 */
orderSchema.statics.registerClick = async function registerClick(id) {
  const clicks = { $ifNull: ['$clicks', 0] };
  const target = { $ifNull: ['$target', DEFAULT_TARGET] };

  const updated = await this.findOneAndUpdate(
    { _id: id, ...LINK, status: { $in: ['pending', 'processing'] }, $expr: { $lt: [clicks, target] } },
    [
      { $set: { clicks: { $add: [clicks, 1] }, target, updatedAt: '$$NOW' } },
      {
        $set: {
          status: { $cond: [{ $gte: ['$clicks', '$target'] }, 'completed', 'processing'] },
          closedAt: { $cond: [{ $gte: ['$clicks', '$target'] }, '$$NOW', null] },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true, timestamps: false }
  );
  if (updated) return { order: updated, counted: true };

  const order = await this.findById(id);
  return order ? { order, counted: false } : null;
};

const Order = mongoose.model('Order', orderSchema);
Order.STATUSES = ORDER_STATUSES;
Order.CLOSED_STATUSES = CLOSED_STATUSES;
Order.DEFAULT_TARGET = DEFAULT_TARGET;
Order.PAYMENT_STATUSES = PAYMENT_STATUSES;
Order.PRICE = ORDER_PRICE;
Order.LINK = LINK;
Order.CANDY = CANDY;
// Order yang ditagihkan: belum dibayar dan tidak dibatalkan
Order.billableFilter = (userId) => ({ user: userId, paymentStatus: 'unpaid', status: { $ne: 'cancelled' } });

// Field harga untuk order baru milik user: { price, currency } (harga user saat ini)
Order.priceFields = (user) => {
  const { price, currency } = priceOf(user);
  return { price, currency };
};

// Update pipeline untuk menandai lunas. Nominal = harga yang tersimpan di order (atau price/currency
// pembayaran jika diberikan), jadi tidak ikut harga user saat ini. Pakai dengan Order.PIPELINE.
Order.paidPipeline = ({ now = new Date(), price = null, currency = null, set = {} } = {}) => [
  {
    $set: {
      paymentStatus: 'paid',
      paidAt: now,
      paidAmount: price != null ? price : { $ifNull: ['$price', ORDER_PRICE] },
      paidCurrency: price != null ? currency || 'IDR' : { $ifNull: ['$currency', 'IDR'] },
      updatedAt: '$$NOW',
      ...set,
    },
  },
];
Order.PIPELINE = { updatePipeline: true, timestamps: false };

// Update pipeline untuk mengganti status. closedAt diisi waktu sekarang saat order ditutup
// (Completed/Cancelled), tetap jika statusnya tidak berubah, dan dikosongkan saat order dibuka lagi.
Order.statusPipeline = (status) => [
  {
    $set: {
      status,
      closedAt: CLOSED_STATUSES.includes(status)
        ? { $cond: [{ $and: [{ $eq: ['$status', status] }, { $ne: [{ $ifNull: ['$closedAt', null] }, null] }] }, '$closedAt', '$$NOW'] }
        : null,
      updatedAt: '$$NOW',
    },
  },
];

/**
 * Tagihan Unpaid seorang user, dikelompokkan per mata uang order.
 * Satu pembayaran hanya untuk satu mata uang: mata uang order Unpaid tertua didahulukan
 * (mis. sisa tagihan Rupiah setelah mata uang user diganti ke USD).
 * Hasil: { currency, count, total, price, filter, totals, otherCount }
 *   price  = harga per order jika semua order sama harganya, selain itu null
 *   filter = filter order yang ditagih pada pembayaran berikutnya
 */
Order.billOf = async function billOf(userId) {
  const base = Order.billableFilter(new mongoose.Types.ObjectId(String(userId)));
  const rows = await Order.aggregate([
    { $match: base },
    {
      $group: {
        _id: { $ifNull: ['$currency', 'IDR'] },
        count: { $sum: 1 },
        total: { $sum: { $ifNull: ['$price', 0] } },
        minPrice: { $min: '$price' },
        maxPrice: { $max: '$price' },
        first: { $min: '$createdAt' },
      },
    },
    { $sort: { first: 1 } },
  ]);
  const totals = Object.fromEntries(rows.map((r) => [r._id, roundMoney(r.total, r._id)]));
  const top = rows[0];
  if (!top) return { currency: null, count: 0, total: 0, price: null, filter: base, totals, otherCount: 0 };
  return {
    currency: top._id,
    count: top.count,
    total: totals[top._id],
    price: top.minPrice === top.maxPrice ? top.minPrice : null,
    filter: { ...Order.billableFilter(userId), currency: top._id },
    totals,
    otherCount: rows.slice(1).reduce((n, r) => n + r.count, 0),
  };
};
Order.extractCode = extractCode;

module.exports = Order;
