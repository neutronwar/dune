const mongoose = require('mongoose');

// Pengaturan aplikasi yang bisa diubah admin tanpa restart (satu dokumen per key).
//   orderCloseAt = batas waktu order: setelah waktu ini user tidak bisa membuat order baru (null = tanpa batas)
//   popularityCloseAt = batas waktu Popularity: setelah waktu ini order candy baru & kirim manual ditolak (null = tanpa batas)
//   candyOrders = cara mengirim order candy: { auto, leaveCurrent, leaveAfter } (auto = tanpa persetujuan admin, bawaan: aktif)
const settingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, maxlength: 100 },
    value: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true }
);

const Setting = mongoose.model('Setting', settingSchema);

Setting.get = async (key, fallback = null) => {
  const doc = await Setting.findOne({ key }).lean();
  return doc && doc.value != null ? doc.value : fallback;
};

Setting.put = (key, value) => Setting.updateOne({ key }, { $set: { value } }, { upsert: true });

// Batas waktu tersimpan: { at: Date|null, closed: boolean }
const deadline = async (key, now) => {
  const raw = await Setting.get(key);
  const at = raw ? new Date(raw) : null;
  const valid = at && !Number.isNaN(at.getTime()) ? at : null;
  return { at: valid, closed: Boolean(valid && now >= valid) };
};
const setDeadline = (key, date) => Setting.put(key, date ? new Date(date) : null);

Setting.orderClose = (now = new Date()) => deadline('orderCloseAt', now);
Setting.setOrderCloseAt = (date) => setDeadline('orderCloseAt', date);
Setting.popularityClose = (now = new Date()) => deadline('popularityCloseAt', now);
Setting.setPopularityCloseAt = (date) => setDeadline('popularityCloseAt', date);

Setting.candyOrders = async () => ({ auto: true, leaveCurrent: false, leaveAfter: true, ...(await Setting.get('candyOrders')) });
Setting.setCandyOrders = ({ auto, leaveCurrent, leaveAfter }) => Setting.put('candyOrders', { auto, leaveCurrent, leaveAfter });

module.exports = Setting;
