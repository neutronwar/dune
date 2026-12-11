const mongoose = require('mongoose');

// Chat Telegram yang menerima notifikasi pembayaran (didaftarkan dengan /set, dimatikan dengan /unset)
const telegramChatSchema = new mongoose.Schema(
  {
    chatId: { type: String, required: true, unique: true },
    type: { type: String, default: 'private' }, // private | group | supergroup | channel
    title: { type: String, default: '' }, // nama grup atau nama/username pengguna
    active: { type: Boolean, default: true, index: true },
    setBy: { type: String, default: '' }, // username Telegram yang menjalankan /set
  },
  { timestamps: true }
);

module.exports = mongoose.model('TelegramChat', telegramChatSchema);
