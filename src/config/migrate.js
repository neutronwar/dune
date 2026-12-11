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
    console.log(`  migrasi user: ${u.email || u._id} -> username "${candidate}"`);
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
  if (modifiedCount) console.log(`  migrasi order: ${modifiedCount} order diberi status pembayaran "unpaid"`);
  return modifiedCount;
}

async function runMigrations() {
  await migrateEmailToUsername();
  await migrateOrderPayment();
}

module.exports = { migrateEmailToUsername, migrateOrderPayment, runMigrations };
