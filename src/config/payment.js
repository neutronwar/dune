// Tujuan pembayaran yang ditampilkan ke user (atur di .env)
module.exports = {
  method: (process.env.PAYMENT_METHOD || 'GoPay').trim(),
  account: (process.env.PAYMENT_ACCOUNT || '').trim(),
  name: (process.env.PAYMENT_NAME || '').trim(),
  proofMaxMb: Math.min(20, Math.max(1, parseInt(process.env.PROOF_MAX_MB, 10) || 5)),
};
