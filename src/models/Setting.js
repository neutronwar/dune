const mongoose = require('mongoose');

// Pengaturan aplikasi yang bisa diubah admin tanpa restart (satu dokumen per key).
//   orderCloseAt = batas waktu order: setelah waktu ini user tidak bisa membuat order baru (null = tanpa batas)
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

// Batas waktu order: { at: Date|null, closed: boolean }
Setting.orderClose = async (now = new Date()) => {
  const raw = await Setting.get('orderCloseAt');
  const at = raw ? new Date(raw) : null;
  const valid = at && !Number.isNaN(at.getTime()) ? at : null;
  return { at: valid, closed: Boolean(valid && now >= valid) };
};

Setting.setOrderCloseAt = (date) => Setting.put('orderCloseAt', date ? new Date(date) : null);

module.exports = Setting;
