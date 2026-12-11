const mongoose = require('mongoose');

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/duneevent';

async function connectDB() {
  await mongoose.connect(MONGODB_URI);
  console.log(`MongoDB terhubung: ${mongoose.connection.host}/${mongoose.connection.name}`);
  return mongoose.connection;
}

module.exports = { connectDB, MONGODB_URI };
