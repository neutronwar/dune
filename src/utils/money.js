// Mata uang & harga per order.
// Tiap user punya mata uang (IDR / USD) dan harga per order sendiri. Harga kosong = harga default mata uang itu:
//   IDR -> ORDER_PRICE (default 10000), USD -> ORDER_PRICE_USD (default 1).
const CURRENCIES = {
  IDR: { label: 'Rupiah (IDR)', symbol: 'Rp', decimals: 0, locale: 'id-ID' },
  USD: { label: 'Dollar (USD) · paid in USDT via Binance', symbol: '$', decimals: 2, locale: 'en-US' },
};
const CURRENCY_CODES = Object.keys(CURRENCIES);

const normCurrency = (c) => (CURRENCIES[c] ? c : 'IDR');

// Bulatkan sesuai jumlah desimal mata uang (IDR tanpa desimal, USD 2 desimal)
function roundMoney(n, currency) {
  const f = 10 ** CURRENCIES[normCurrency(currency)].decimals;
  return Math.round((Number(n) || 0) * f) / f;
}

const DEFAULT_PRICE = {
  IDR: Math.max(0, roundMoney(parseInt(process.env.ORDER_PRICE, 10) || 10000, 'IDR')),
  USD: Math.max(0, roundMoney(parseFloat(process.env.ORDER_PRICE_USD) || 1, 'USD')),
};

function formatMoney(n, currency = 'IDR') {
  const cur = normCurrency(currency);
  const c = CURRENCIES[cur];
  return `${c.symbol}${roundMoney(n, cur).toLocaleString(c.locale, { minimumFractionDigits: c.decimals, maximumFractionDigits: c.decimals })}`;
}

// Total beberapa mata uang { IDR: 20000, USD: 1.5 } -> "Rp20.000 + $1.50"
function formatTotals(totals) {
  const parts = CURRENCY_CODES.filter((c) => totals?.[c]).map((c) => formatMoney(totals[c], c));
  return parts.length ? parts.join(' + ') : formatMoney(0, 'IDR');
}

// Tambahkan nominal ke peta total per mata uang
function addTotal(totals, amount, currency) {
  const cur = normCurrency(currency);
  totals[cur] = roundMoney((totals[cur] || 0) + (Number(amount) || 0), cur);
  return totals;
}

// Harga per order seorang user: { price, currency, custom }
function priceOf(user) {
  const currency = normCurrency(user?.currency);
  const custom = typeof user?.price === 'number' && user.price >= 0;
  return { price: custom ? roundMoney(user.price, currency) : DEFAULT_PRICE[currency], currency, custom };
}

// Harga Popularity seorang user per 1.000 candy; null = belum diatur
function candyPricesOf(user) {
  const currency = normCurrency(user?.currency);
  const of = (v) => (typeof v === 'number' && v >= 0 ? roundMoney(v, currency) : null);
  return { candyCane: of(user?.candyPrices?.candyCane), winterGiftBox: of(user?.candyPrices?.winterGiftBox) };
}

// Total harga candy dari harga per 1.000, dibulatkan ke ATAS supaya jumlah kecil tidak menjadi gratis.
// public/js/tables.js memakai hitungan yang sama untuk pratinjau total.
function candyTotal(amount, unitPrice, currency) {
  const f = 10 ** CURRENCIES[normCurrency(currency)].decimals;
  return Math.ceil(Number(((amount * unitPrice * f) / 1000).toFixed(6))) / f;
}

// Nominal tagihan: jumlah order x harga
const amountFor = (count, { price, currency }) => roundMoney(count * price, currency);

// Fee persen dari nominal, dibulatkan ke ATAS sesuai desimal mata uang (mis. 1% dari Rp10.050 = Rp101)
function feeOf(amount, currency, percent) {
  const cur = normCurrency(currency);
  const f = 10 ** CURRENCIES[cur].decimals;
  const raw = ((Number(amount) || 0) * (Number(percent) || 0) * f) / 100;
  // toFixed menghilangkan galat floating point (mis. 3 x 0.01 = 3.0000000000000004) sebelum ceil
  return raw > 0 ? Math.ceil(Number(raw.toFixed(6))) / f : 0;
}

module.exports = { CURRENCIES, CURRENCY_CODES, DEFAULT_PRICE, normCurrency, roundMoney, formatMoney, formatTotals, addTotal, priceOf, candyPricesOf, candyTotal, amountFor, feeOf };
