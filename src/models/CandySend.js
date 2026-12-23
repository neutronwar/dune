const mongoose = require('mongoose');

// Riwayat pengiriman candy dari menu Popularity (POST /api/candy di server), lihat src/candy.js.
// status:
//   pending   = kirim manual yang menunggu giliran di antrean (bisa dibatalkan admin; belum ada yang dikirim)
//   sending   = sedang berjalan (hanya boleh ada satu, dijaga index unik di bawah)
//   complete  = semua terkirim
//   partial   = sebagian terkirim
//   stopped   = dihentikan di server
//   uncertain = server kehilangan sebagian balasan game: jumlah terkirim belum tentu benar
//   rejected  = ditolak / server tidak terhubung: tidak ada yang terkirim
//   unknown   = koneksi ke server putus di tengah jalan: hasilnya tidak diketahui
const STATUSES = ['pending', 'sending', 'complete', 'partial', 'stopped', 'uncertain', 'rejected', 'unknown'];
const ITEMS = { 840: 'Candy Cane', 841: 'Winter Gift Box' };

const candySendSchema = new mongoose.Schema(
  {
    recipient: { type: String, required: true, maxlength: 50 },
    itemId: { type: Number, required: true, enum: Object.keys(ITEMS).map(Number) },
    amount: { type: Number, required: true, min: 1 },
    leaveCurrent: { type: Boolean, default: false },
    leaveAfter: { type: Boolean, default: true },
    status: { type: String, enum: STATUSES, default: 'sending' },
    sent: { type: Number, default: null }, // null = tidak diketahui
    failures: { type: Number, default: 0 },
    accountErrors: { type: [new mongoose.Schema({ iggId: String, error: String }, { _id: false })], default: [] },
    error: { type: String, default: '' },
    remoteId: { type: String, default: '' }, // id pengiriman di server (POST /api/candy 202), untuk GET /api/candy/status?id=
    progress: { type: Number, default: null }, // jumlah terkirim menurut server selama status sending
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null }, // null = kirim manual dari form admin
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

candySendSchema.index({ createdAt: -1 });
candySendSchema.index({ status: 1, createdAt: 1 }); // antrean pending
candySendSchema.index({ status: 1 }, { unique: true, partialFilterExpression: { status: 'sending' } });

const CandySend = mongoose.model('CandySend', candySendSchema);
CandySend.ITEMS = ITEMS;

module.exports = CandySend;
