// Migrasi sekali jalan (aman dijalankan berulang): email -> username.
// - User lama tanpa username diberi username dari bagian depan email (dibersihkan & unik)
// - Field email dan index email_1 dihapus
const User = require('../models/User');

async function migrateEmailToUsername() {
  const col = User.collection;

  // Hapus index unik email lebih dulu; jika tidak, menghapus field email dari >1 user bentrok (dup key null)
  const indexes = await col.indexes().catch(() => []);
  if (indexes.some((i) => i.name === 'email_1')) await col.dropIndex('email_1');

  const pending = await col.find({ username: { $exists: false } }).toArray();

  for (const u of pending) {
    let base = User.sanitizeUsername(String(u.email || u.name || '').split('@')[0]).slice(0, 26) || 'user';
    if (base.length < 3) base = base.padEnd(3, '0');
    let candidate = base;
    for (let i = 2; await col.findOne({ username: candidate }); i++) candidate = `${base}${i}`;
    await col.updateOne({ _id: u._id }, { $set: { username: candidate }, $unset: { email: '' } });
    console.log(`  migrating user: ${u.email || u._id} -> username "${candidate}"`);
  }

  await col.updateMany({ email: { $exists: true } }, { $unset: { email: '' } });
  await User.syncIndexes(); // hapus index email_1, buat index unik username
  return pending.length;
}

// Order lama (sebelum ada fitur pembayaran) -> status pembayaran "unpaid"
async function migrateOrderPayment() {
  const Order = require('../models/Order');
  const { modifiedCount } = await Order.collection.updateMany(
    { paymentStatus: { $exists: false } },
    { $set: { paymentStatus: 'unpaid', paidAt: null } }
  );
  if (modifiedCount) console.log(`  migrating orders: ${modifiedCount} orders given payment status "unpaid"`);
  return modifiedCount;
}

// Server (menu Settings) yang dibuat sebelum ada webhook -> beri token webhook
async function migrateServerWebhook() {
  const Server = require('../models/Server');
  const servers = await Server.collection.find({ webhookToken: { $exists: false } }).project({ _id: 1 }).toArray();
  for (const s of servers) await Server.collection.updateOne({ _id: s._id }, { $set: { webhookToken: Server.newWebhookToken() } });
  if (servers.length) console.log(`  migrating servers: ${servers.length} servers given a webhook token`);
  return servers.length;
}

// Order sebelum harga disimpan per order -> isi price/currency:
// - Lunas: nominal saat dilunasi (paidAmount/paidCurrency, data lama tanpa itu = harga default Rupiah)
// - Terkunci di pembayaran (pending): harga pembayaran itu
// - Lainnya: harga user saat ini
async function migrateOrderPrice() {
  const Order = require('../models/Order');
  const Payment = require('../models/Payment');
  const { priceOf } = require('../utils/money');
  const col = Order.collection;
  const missing = { price: null };
  let n = 0;

  n += (await col.updateMany({ ...missing, paymentStatus: 'paid' }, [
    {
      $set: {
        price: { $ifNull: ['$paidAmount', Order.PRICE] },
        currency: { $cond: [{ $eq: [{ $ifNull: ['$paidAmount', null] }, null] }, 'IDR', { $ifNull: ['$paidCurrency', 'IDR'] }] },
      },
    },
  ])).modifiedCount;

  const paymentIds = await col.distinct('payment', { ...missing, payment: { $ne: null } });
  for (const p of await Payment.find({ _id: { $in: paymentIds } }).select('price currency')) {
    if (p.price == null) continue;
    n += (await col.updateMany({ ...missing, payment: p._id }, { $set: { price: p.price, currency: p.currency || 'IDR' } })).modifiedCount;
  }

  const userIds = await col.distinct('user', missing);
  const users = new Map((await User.find({ _id: { $in: userIds } }).select('price currency')).map((u) => [String(u._id), u]));
  for (const id of userIds) {
    const { price, currency } = priceOf(users.get(String(id)));
    n += (await col.updateMany({ ...missing, user: id }, { $set: { price, currency } })).modifiedCount;
  }
  if (n) console.log(`  migrating orders: ${n} orders given a stored price`);
  return n;
}

// Order yang sudah Completed/Cancelled sebelum ada closedAt -> perkiraan waktu tutup = updatedAt terakhir
async function migrateOrderClosedAt() {
  const Order = require('../models/Order');
  const col = Order.collection;
  const missing = { closedAt: { $exists: false } };
  const { modifiedCount } = await col.updateMany(
    { ...missing, status: { $in: Order.CLOSED_STATUSES } },
    [{ $set: { closedAt: { $ifNull: ['$updatedAt', '$createdAt'] } } }]
  );
  await col.updateMany(missing, { $set: { closedAt: null } });
  if (modifiedCount) console.log(`  migrating orders: ${modifiedCount} closed orders given a close time`);
  return modifiedCount;
}

async function runMigrations() {
  await migrateEmailToUsername();
  await migrateOrderPayment();
  await migrateServerWebhook();
  await migrateOrderPrice();
  await migrateOrderClosedAt();
}

module.exports = { migrateEmailToUsername, migrateOrderPayment, migrateServerWebhook, migrateOrderPrice, migrateOrderClosedAt, runMigrations };
