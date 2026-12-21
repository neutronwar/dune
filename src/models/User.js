const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { CURRENCY_CODES } = require('../utils/money');

// Username: huruf kecil semua, spasi & simbol dihapus (hanya a-z dan 0-9)
function sanitizeUsername(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    username: {
      type: String,
      required: true,
      unique: true,
      set: sanitizeUsername,
      minlength: 3,
      maxlength: 30,
      match: /^[a-z0-9]+$/,
    },
    password: { type: String, required: true, minlength: 6, select: false },
    role: { type: String, enum: ['user', 'admin'], default: 'user' },
    isActive: { type: Boolean, default: true },
    // Harga per order khusus user ini (null = harga default mata uangnya, lihat src/utils/money.js)
    price: { type: Number, min: 0, default: null },
    // Harga Popularity per 1.000 candy, dalam mata uang user (null = belum diatur, tidak ada harga default)
    candyPrices: {
      candyCane: { type: Number, min: 0, default: null },
      winterGiftBox: { type: Number, min: 0, default: null },
    },
    // Mata uang tagihan user: IDR (bisa QRIS Duitku) atau USD (selalu pembayaran manual)
    currency: { type: String, enum: CURRENCY_CODES, default: 'IDR' },
    lastLoginAt: { type: Date },
  },
  { timestamps: true }
);

userSchema.pre('save', async function hashPassword() {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 10);
});

userSchema.methods.comparePassword = function comparePassword(plain) {
  return bcrypt.compare(plain, this.password);
};

const User = mongoose.model('User', userSchema);
User.sanitizeUsername = sanitizeUsername;

// Validasi username yang sudah dibersihkan; return pesan error atau null
User.usernameError = (username) => {
  if (username.length < 3) return 'Username must be at least 3 characters (lowercase letters/numbers).';
  if (username.length > 30) return 'Username must be at most 30 characters.';
  return null;
};

module.exports = User;
