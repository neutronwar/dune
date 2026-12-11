// Bukti bayar: hanya gambar JPG/PNG/WEBP, dicek dari isi file (magic bytes), bukan dari nama/ekstensi.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PROOF_DIR } = require('../config/storage');

function detectImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const proofPath = (storedName) => path.join(PROOF_DIR, storedName);

async function saveProof(buffer) {
  const storedName = crypto.randomUUID();
  await fs.promises.writeFile(proofPath(storedName), buffer, { flag: 'wx' });
  return storedName;
}

const removeProof = (storedName) => (storedName ? fs.promises.unlink(proofPath(storedName)).catch(() => {}) : Promise.resolve());

module.exports = { detectImage, proofPath, saveProof, removeProof };
