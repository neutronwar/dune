// Membuat akun admin awal + data contoh (hanya jika belum ada).
// Jalankan: npm run seed
require('dotenv').config({ quiet: true });

const mongoose = require('mongoose');
const { connectDB } = require('./config/db');
const User = require('./models/User');
const Order = require('./models/Order');
const { runMigrations } = require('./config/migrate');

async function run() {
  await connectDB();
  await runMigrations(); // juga memastikan index username unik & status pembayaran order lama
  await Order.init();

  const adminUsername = User.sanitizeUsername(process.env.ADMIN_USERNAME || 'admin');
  let admin = await User.findOne({ username: adminUsername });
  if (admin) {
    console.log(`• Admin already exists: ${adminUsername}`);
  } else {
    admin = await User.create({
      name: process.env.ADMIN_NAME || 'Administrator',
      username: adminUsername,
      password: process.env.ADMIN_PASSWORD || 'admin12345',
      role: 'admin',
    });
    console.log(`✓ Admin created: ${adminUsername}`);
  }

  const demoUsername = 'user';
  let demo = await User.findOne({ username: demoUsername });
  if (!demo) {
    demo = await User.create({ name: 'Demo User', username: demoUsername, password: 'user12345' });
    console.log(`✓ Demo user created: ${demoUsername} / user12345`);
  }

  if ((await Order.countDocuments({ user: demo._id })) === 0) {
    const pricing = Order.priceFields(demo);
    await Order.insertMany([
      { user: demo._id, link: 'https://example.com/product/123', status: 'completed', clicks: 10, ...pricing },
      { user: demo._id, link: 'https://example.com/product/456', status: 'processing', clicks: 4, ...pricing },
      { user: demo._id, link: 'https://example.com/product/789', status: 'pending', ...pricing },
    ]);
    console.log('✓ 3 sample orders created');
  }

  console.log('Seed finished.');
}

run()
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
