const mongoose = require('mongoose');

// URI koneksi dan nama database dipisah:
//   MONGODB_URI=mongodb://user:password@host:port   (tanpa nama database)
//   MONGODB_DB=duneevent
// Tanpa nama database di URI, login dicek di database "admin" (cocok untuk user root/admin).
// Jika user dibuat di database lain, tambahkan ?authSource=<nama_db> di URI.
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';

// Nama database: MONGODB_DB; jika kosong, pakai nama di path URI (format lama); jika tidak ada juga, "duneevent"
function dbNameFromUri(uri) {
  const m = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/.exec(uri);
  return m ? decodeURIComponent(m[1]) : '';
}
const MONGODB_DB = (process.env.MONGODB_DB || '').trim() || dbNameFromUri(MONGODB_URI) || 'duneevent';

async function connectDB() {
  await mongoose.connect(MONGODB_URI, { dbName: MONGODB_DB });
  console.log(`MongoDB terhubung: ${mongoose.connection.host}/${mongoose.connection.name}`);
  return mongoose.connection;
}

module.exports = { connectDB, MONGODB_URI, MONGODB_DB };
