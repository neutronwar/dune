// Konfigurasi pembayaran (atur di .env)
// - Duitku aktif jika DUITKU_MERCHANT_CODE dan DUITKU_API_KEY diisi: user membayar lewat QRIS (default ShopeePay QRIS)
//   dan order otomatis Lunas setelah Duitku mengonfirmasi pembayaran.
// - Jika tidak, dipakai pembayaran manual: transfer ke PAYMENT_ACCOUNT lalu upload bukti bayar.
const env = (k, d = '') => String(process.env[k] ?? d).trim();
const APP_URL = env('APP_URL').replace(/\/+$/, '');
const PORT = env('PORT', '3000');

const duitku = {
  merchantCode: env('DUITKU_MERCHANT_CODE'),
  apiKey: env('DUITKU_API_KEY'),
  // Default sandbox; set DUITKU_SANDBOX=false untuk production (passport.duitku.com)
  sandbox: env('DUITKU_SANDBOX', 'true').toLowerCase() !== 'false',
  // Kode metode Duitku: SP = ShopeePay QRIS
  method: env('DUITKU_PAYMENT_METHOD', 'SP') || 'SP',
  methodLabel: env('DUITKU_METHOD_LABEL', 'QRIS ShopeePay') || 'QRIS ShopeePay',
  // Masa berlaku QR (menit)
  expiryMinutes: Math.min(1440, Math.max(1, parseInt(env('DUITKU_EXPIRY_MINUTES'), 10) || 15)),
  // Email pelanggan yang dikirim ke Duitku (user aplikasi ini tidak punya email)
  email: env('DUITKU_EMAIL'),
  // Callback harus bisa diakses publik oleh server Duitku
  callbackUrl: env('DUITKU_CALLBACK_URL') || `${APP_URL || `http://localhost:${PORT}`}/payments/duitku/callback`,
  returnUrl: env('DUITKU_RETURN_URL') || `${APP_URL || `http://localhost:${PORT}`}/dashboard`,
};
duitku.enabled = Boolean(duitku.merchantCode && duitku.apiKey);

module.exports = {
  gateway: duitku.enabled ? 'duitku' : 'manual',
  duitku,
  // Pembayaran manual (dipakai jika Duitku tidak aktif)
  method: env('PAYMENT_METHOD', 'GoPay') || 'GoPay',
  account: env('PAYMENT_ACCOUNT'),
  name: env('PAYMENT_NAME'),
  proofMaxMb: Math.min(20, Math.max(1, parseInt(process.env.PROOF_MAX_MB, 10) || 5)),
};
