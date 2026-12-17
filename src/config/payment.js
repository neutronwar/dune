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

const config = {
  gateway: duitku.enabled ? 'duitku' : 'manual',
  duitku,
  // Pembayaran manual (dipakai jika Duitku tidak aktif)
  method: env('PAYMENT_METHOD', 'GoPay') || 'GoPay',
  account: env('PAYMENT_ACCOUNT'),
  name: env('PAYMENT_NAME'),
  // User bermata uang USD membayar dengan USDT lewat Binance lalu upload bukti bayar (QRIS Duitku hanya Rupiah).
  // Isi Binance Pay ID dan/atau alamat deposit USDT (minimal salah satu). 1 USDT dihitung = 1 USD.
  binance: {
    payId: env('PAYMENT_BINANCE_PAY_ID'),
    name: env('PAYMENT_BINANCE_NAME'),
    address: env('PAYMENT_USDT_ADDRESS'),
    network: env('PAYMENT_USDT_NETWORK', 'TRC20') || 'TRC20',
  },
  proofMaxMb: Math.min(20, Math.max(1, parseInt(process.env.PROOF_MAX_MB, 10) || 5)),
  // Biaya gateway (%) yang ditambahkan ke setiap pembayaran (QRIS, transfer manual, USDT): bayar = tagihan + fee.
  // Fee dibulatkan ke atas sesuai desimal mata uang. 0 = tanpa fee.
  feePercent: (() => {
    const n = Number.parseFloat(env('PAYMENT_FEE_PERCENT', '1'));
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 1;
  })(),
  feeLabel: env('PAYMENT_FEE_LABEL', 'Gateway fee') || 'Gateway fee',
  // Batas tagihan belum lunas per mata uang (0 = tanpa batas). User USD tidak bisa order lagi jika
  // tagihan belum lunas (Unpaid + bukti bayar menunggu verifikasi) + harga order baru melebihi batas ini.
  unpaidLimit: {
    IDR: 0,
    USD: Math.max(0, Number.parseFloat(env('ORDER_UNPAID_LIMIT_USD', '10'))) || 0,
  },
};

// Cara bayar untuk mata uang tertentu: { gateway, method, account, name }
config.forCurrency = (currency) =>
  currency === 'USD'
    ? {
      gateway: 'manual',
      method: 'USDT (Binance)',
      account: config.binance.payId || config.binance.address,
      name: config.binance.name,
      binance: config.binance,
    }
    : { gateway: config.gateway, method: config.method, account: config.account, name: config.name, binance: null };

module.exports = config;
