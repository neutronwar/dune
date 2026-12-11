const mongoose = require('mongoose');

// Bukti pembayaran yang diupload user untuk melunasi tagihannya (order belum dibayar).
// pending -> menunggu verifikasi admin; approved -> order jadi Lunas; rejected -> order kembali Belum bayar.
const PAYMENT_REVIEW = ['pending', 'approved', 'rejected'];

const paymentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    orders: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Order' }],
    codes: [{ type: String }], // code order saat bukti dikirim (untuk riwayat)
    count: { type: Number, required: true, min: 0 },
    price: { type: Number, required: true, min: 0 }, // harga per order saat bukti dikirim
    amount: { type: Number, required: true, min: 0 },
    method: { type: String, default: 'GoPay', maxlength: 50 },
    proof: {
      storedName: { type: String, required: true, match: /^[a-f0-9-]{36}$/ },
      originalName: { type: String, maxlength: 255 },
      mimetype: { type: String, required: true },
      size: { type: Number, required: true },
    },
    status: { type: String, enum: PAYMENT_REVIEW, default: 'pending', index: true },
    note: { type: String, maxlength: 300, default: '' }, // alasan penolakan
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

paymentSchema.index({ createdAt: -1 });

const Payment = mongoose.model('Payment', paymentSchema);
Payment.STATUSES = PAYMENT_REVIEW;
module.exports = Payment;
