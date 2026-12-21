const mongoose = require('mongoose');
const { CURRENCY_CODES, roundMoney, feeOf } = require('../utils/money');
const payConfig = require('../config/payment');

// Pembayaran user untuk melunasi tagihannya (order belum dibayar). Jenisnya:
// - manual: user upload bukti transfer; admin menyetujui/menolak.
// - duitku: user membayar QRIS lewat Duitku; status diperbarui otomatis dari callback / cek status Duitku.
// - binance: user mengirim USDT dengan nominal unik; lunas otomatis saat uangnya terlihat di akun Binance (src/usdt.js).
// pending  -> manual: menunggu verifikasi admin; duitku: menunggu user membayar QR
// approved -> order jadi Lunas
// rejected -> (manual) ditolak admin, order kembali Belum bayar
// expired  -> (duitku) QR kedaluwarsa / gagal, order kembali Belum bayar
// cancelled-> (duitku) dibatalkan user, order kembali Belum bayar
const PAYMENT_REVIEW = ['pending', 'approved', 'rejected', 'expired', 'cancelled'];
const GATEWAYS = ['manual', 'duitku', 'binance'];

function needsProof() {
  return this.gateway === 'manual';
}

const paymentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    orders: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Order' }],
    codes: [{ type: String }], // code order saat pembayaran dibuat (untuk riwayat)
    count: { type: Number, required: true, min: 0 },
    price: { type: Number, default: null, min: 0 }, // harga per order (dari order yang dibayar); null jika harganya berbeda-beda
    // amount = nominal yang dibayar user = subtotal (jumlah harga order) + fee gateway.
    // Data lama tanpa subtotal: subtotal = amount, fee = 0.
    subtotal: { type: Number, default: null, min: 0 },
    fee: { type: Number, default: 0, min: 0 },
    feePercent: { type: Number, default: 0, min: 0 },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, enum: CURRENCY_CODES, default: 'IDR' }, // mata uang price & amount
    method: { type: String, default: 'GoPay', maxlength: 50 },
    gateway: { type: String, enum: GATEWAYS, default: 'manual', index: true },
    // Bukti bayar (hanya pembayaran manual)
    proof: {
      storedName: { type: String, required: needsProof, match: /^[a-f0-9-]{36}$/ },
      originalName: { type: String, maxlength: 255 },
      mimetype: { type: String, required: needsProof },
      size: { type: Number, required: needsProof },
    },
    // Transaksi Duitku (merchantOrderId = _id pembayaran ini)
    duitku: {
      reference: { type: String, maxlength: 100 },
      paymentMethod: { type: String, maxlength: 10 },
      qrString: { type: String, maxlength: 2000 },
      paymentUrl: { type: String, maxlength: 2048 },
      expiresAt: { type: Date },
      statusCode: { type: String, maxlength: 10 }, // status terakhir dari Duitku (00 sukses, 01 proses, 02 gagal)
      checkedAt: { type: Date, default: null }, // terakhir cek status ke Duitku
      paidAt: { type: Date },
    },
    // USDT otomatis (akun Binance)
    binance: {
      payAmount: { type: String, maxlength: 30 }, // nominal unik yang harus dikirim, mis. "2.2837"
      slot: { type: String, maxlength: 30 }, // = payAmount selama nominal ini masih dipegang pembayaran ini
      since: { type: Date }, // transaksi sebelum waktu ini bukan untuk pembayaran ini
      expiresAt: { type: Date },
      transactionId: { type: String, maxlength: 200 },
      source: { type: String, maxlength: 50 }, // Binance Pay / Deposit <jaringan>
      paidAt: { type: Date },
    },
    status: { type: String, enum: PAYMENT_REVIEW, default: 'pending', index: true },
    note: { type: String, maxlength: 300, default: '' }, // alasan penolakan / catatan
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

paymentSchema.index({ createdAt: -1 });
paymentSchema.index({ 'binance.slot': 1 }, { unique: true, partialFilterExpression: { 'binance.slot': { $type: 'string' } } });
paymentSchema.index({ 'binance.transactionId': 1 }, { unique: true, partialFilterExpression: { 'binance.transactionId': { $type: 'string' } } });

const Payment = mongoose.model('Payment', paymentSchema);
Payment.STATUSES = PAYMENT_REVIEW;
Payment.GATEWAYS = GATEWAYS;
// Rincian nominal dari subtotal tagihan: { subtotal, fee, feePercent, amount } (amount = subtotal + fee gateway)
Payment.withFee = (subtotal, currency) => {
  const sub = roundMoney(subtotal, currency);
  const fee = feeOf(sub, currency, payConfig.feePercent);
  return { subtotal: sub, fee, feePercent: payConfig.feePercent, amount: roundMoney(sub + fee, currency) };
};
// Field tagihan pembayaran dari order yang dikunci (harga tersimpan di tiap order):
// { orders, codes, count, price, subtotal, fee, feePercent, amount, currency }; price null jika harga order berbeda-beda
Payment.billOf = (orders, currency) => {
  const prices = orders.map((o) => Number(o.price) || 0);
  return {
    orders: orders.map((o) => o._id),
    codes: orders.map((o) => o.code || ''),
    count: orders.length,
    price: prices.length && prices.every((p) => p === prices[0]) ? prices[0] : null,
    ...Payment.withFee(prices.reduce((a, b) => a + b, 0), currency),
    currency,
  };
};
// Rincian untuk tampilan (data lama tanpa subtotal = tanpa fee)
Payment.breakdown = (p) => ({
  subtotal: p.subtotal ?? p.amount,
  fee: p.fee || 0,
  feePercent: p.feePercent || 0,
  feeLabel: payConfig.feeLabel,
});
// Bukti manual (data lama tanpa field gateway dianggap manual)
Payment.AUTO = { gateway: { $in: ['duitku', 'binance'] } };
Payment.MANUAL = { gateway: { $nin: ['duitku', 'binance'] } };
Payment.referenceOf = (p) => p.duitku?.reference || p.binance?.transactionId || '';
// Jalur pembayaran untuk riwayat: duitku (QRIS), binance (USDT, semua tagihan USD), transfer (GoPay/bank, Rupiah)
Payment.CHANNELS = {
  duitku: { gateway: 'duitku' },
  binance: { gateway: { $ne: 'duitku' }, currency: 'USD' },
  transfer: { gateway: { $ne: 'duitku' }, currency: { $ne: 'USD' } },
};
Payment.channelOf = (p) => (p.gateway === 'duitku' ? 'duitku' : p.currency === 'USD' ? 'binance' : 'transfer');
// Waktu uang diterima/disetujui; null jika belum atau tidak jadi dibayar
Payment.paidAtOf = (p) => (p.status === 'approved' ? p.duitku?.paidAt || p.binance?.paidAt || p.reviewedAt || null : null);
module.exports = Payment;
