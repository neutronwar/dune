// Bagian bersama pembayaran otomatis (QRIS Duitku: src/qris.js, USDT Binance: src/usdt.js): melunasi / melepas order.
const Order = require('./models/Order');
const Payment = require('./models/Payment');
const { publish } = require('./realtime');

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

const notifyUser = (userId) => publish('order', { type: 'bulk', order: { id: null, user: String(userId) } });
const notifyAdmin = (payment) => publish('payment', { type: 'updated', id: String(payment._id) });

// Kembalikan order milik pembayaran ini ke Belum bayar
const releaseOrders = (payment) =>
  Order.updateMany({ payment: payment._id, paymentStatus: 'pending' }, { $set: { paymentStatus: 'unpaid', payment: null } });

/**
 * Lunasi order milik pembayaran yang uangnya sudah diterima. Mengembalikan jumlah order yang dilunasi.
 * late = pembayaran sudah dianggap kedaluwarsa/dibatalkan: hanya order yang masih Belum bayar yang dilunasi. Order yang
 * sudah masuk pembayaran lain / sudah lunas dibiarkan.
 */
async function applyPaid(payment, { now = new Date(), late = false } = {}) {
  const { modifiedCount } = late
    ? await Order.updateMany(
      { _id: { $in: payment.orders }, paymentStatus: 'unpaid' },
      Order.paidPipeline({ now, price: payment.price, currency: payment.currency, set: { payment: payment._id } }),
      Order.PIPELINE
    )
    : await Order.updateMany(
      { payment: payment._id, paymentStatus: 'pending' },
      Order.paidPipeline({ now, price: payment.price, currency: payment.currency }),
      Order.PIPELINE
    );
  notifyUser(payment.user?._id || payment.user);
  notifyAdmin(payment);
  return modifiedCount;
}

// Order yang terkunci ke pembayaran yang tidak pernah tersimpan (mis. server mati di tengah proses)
async function releaseOrphans(log) {
  const stuck = await Order.distinct('payment', { paymentStatus: 'pending', payment: { $ne: null }, updatedAt: { $lt: new Date(Date.now() - 10 * 60 * 1000) } });
  if (!stuck.length) return;
  const known = new Set((await Payment.find({ _id: { $in: stuck } }).select('_id')).map((p) => String(p._id)));
  const orphan = stuck.filter((id) => !known.has(String(id)));
  if (!orphan.length) return;
  const { modifiedCount } = await Order.updateMany({ payment: { $in: orphan }, paymentStatus: 'pending' }, { $set: { paymentStatus: 'unpaid', payment: null } });
  if (modifiedCount) log(`${modifiedCount} orders without payment data returned to Unpaid`);
}

module.exports = { httpError, notifyUser, notifyAdmin, releaseOrders, applyPaid, releaseOrphans };
