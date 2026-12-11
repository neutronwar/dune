// Lokasi penyimpanan file di disk (menu Files & bukti bayar)
const fs = require('fs');
const path = require('path');

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', '..', 'uploads'));
const PROOF_DIR = path.join(UPLOAD_DIR, 'proofs');
fs.mkdirSync(PROOF_DIR, { recursive: true });

module.exports = { UPLOAD_DIR, PROOF_DIR };
