const mongoose = require('mongoose');

// Metadata file yang diupload admin. Isi file disimpan di disk (UPLOAD_DIR) dengan nama acak `storedName`.
const fileSchema = new mongoose.Schema(
  {
    originalName: { type: String, required: true, trim: true, maxlength: 255 },
    storedName: { type: String, required: true, unique: true, match: /^[a-f0-9-]{36}$/ },
    mimetype: { type: String, default: 'application/octet-stream', maxlength: 200 },
    size: { type: Number, required: true, min: 0 },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    downloads: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

fileSchema.index({ createdAt: -1 });

module.exports = mongoose.model('File', fileSchema);
