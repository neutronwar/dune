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
    reason: { type: String, default: '', maxlength: 500 }, // alasan gagal dari launcher (webhook candy_send_failed)
    remoteId: { type: String, default: '' }, // id pengiriman di server (POST /api/candy 202), untuk GET /api/candy/status?id=
    progress: { type: Number, default: null }, // jumlah terkirim menurut server selama status sending
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null }, // null = kirim manual dari form admin
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Urutan di antrean; kirim ulang sisa memakai waktu kiriman asalnya supaya langsung dikirim berikutnya
    queuedAt: { type: Date, default: Date.now },
    // Kirim ulang (otomatis setelah Partly sent, atau tombol Resend) melanjutkan baris yang sama: amount = total tujuan,
    // base = yang sudah terkirim sebelum putaran ini, jadi putaran ini mengirim amount - base; sent = total semua putaran.
    base: { type: Number, default: 0 },
    resends: { type: Number, default: 0 }, // berapa kali baris ini dilanjutkan
    attempt: { type: Number, default: 0 }, // kirim ulang otomatis sejak tindakan admin terakhir (batas MAX_RESENDS)
    // Hasil sebelum kirim ulang yang masih pending, dikembalikan jika dibatalkan
    previous: { type: mongoose.Schema.Types.Mixed, default: null },
    retryOf: { type: mongoose.Schema.Types.ObjectId, ref: 'CandySend', default: null }, // data lama: kirim ulang di baris baru
    // Admin meminta pengiriman yang berjalan dihentikan: stop = hentikan saja, cancel = hentikan lalu tutup order-nya
    stop: { type: String, enum: ['', 'stop', 'cancel'], default: '' },
    stopNote: { type: String, default: '', maxlength: 300 }, // alasan pembatalan, tampil ke user
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

candySendSchema.index({ createdAt: -1 });
candySendSchema.index({ status: 1, queuedAt: 1 }); // antrean pending
candySendSchema.index({ status: 1 }, { unique: true, partialFilterExpression: { status: 'sending' } });

const CandySend = mongoose.model('CandySend', candySendSchema);
CandySend.ITEMS = ITEMS;

module.exports = CandySend;
