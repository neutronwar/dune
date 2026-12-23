const mongoose = require('mongoose');

// Log event yang masuk lewat link webhook server (menu Settings), dihapus otomatis setelah KEEP_DAYS hari.
// result:
//   counted   = progres order +1
//   duplicate = (hanya di balasan, tidak disimpan) event yang sama sudah pernah diterima, tidak dihitung lagi
//   no_order  = tidak ada order dengan code tersebut
//   order_done = order sudah Selesai/Dibatalkan atau sudah mencapai target
//   failed    = hasil game gagal (code != 0), tidak dihitung
//   candy     = candy_sent / candy_send_finished: progres pengiriman candy yang sedang berjalan diperbarui
//   candy_failed = candy_send_failed: pengiriman candy gagal di launcher; alasannya disimpan di pengiriman yang cocok
//   ignored   = event selain game_result / tanpa urlCode, atau event candy tanpa pengiriman yang cocok
const RESULTS = ['counted', 'duplicate', 'no_order', 'order_done', 'failed', 'candy', 'candy_failed', 'ignored'];
const KEEP_DAYS = 30;
const RESULT_LABEL = {
  counted: '+1 counted',
  no_order: 'No order',
  order_done: 'Order already done',
  failed: 'Game failed',
  candy: 'Candy progress',
  candy_failed: 'Candy failed',
  ignored: 'Ignored',
};

const webhookEventSchema = new mongoose.Schema(
  {
    server: { type: mongoose.Schema.Types.ObjectId, ref: 'Server', required: true },
    event: { type: String, default: '', maxlength: 100 },
    iggId: { type: String, default: '', maxlength: 50 },
    urlCode: { type: String, default: '', maxlength: 200 },
    resultCode: { type: Number, default: null }, // field "code" dari payload (0 = OK)
    message: { type: String, default: '', maxlength: 300 }, // juga "error" dari candy_send_failed
    text: { type: String, default: '', maxlength: 1000 },
    gems: { type: Number, default: null }, // gems yang didapat di game ini
    totalGems: { type: Number, default: null }, // total gems akun setelah game ini
    marks: { type: Number, default: null }, // marks yang didapat di game ini
    allMarks: { type: Number, default: null }, // total marks akun
    playsLeft: { type: Number, default: null }, // sisa kesempatan main
    host: { type: String, default: '', maxlength: 100 }, // nama PC pengirim
    appVersion: { type: String, default: '', maxlength: 50 }, // versi aplikasi pengirim
    eventTime: { type: Date, default: null },
    payload: { type: String, default: '', maxlength: 20000 }, // JSON mentah
    dedupeKey: { type: String, required: true, unique: true },
    result: { type: String, enum: RESULTS, default: 'ignored' },
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    progress: { type: String, default: '' }, // mis. "7/10" setelah dihitung
    // Asal request
    source: {
      type: new mongoose.Schema(
        {
          ip: String, // IP pengirim (lihat routes/webhook.js: clientIp)
          remoteAddress: String, // alamat koneksi langsung (bisa IP proxy/Cloudflare)
          forwardedFor: String, // header X-Forwarded-For
          cfIp: String, // header CF-Connecting-IP
          country: String, // header CF-IPCountry (jika lewat Cloudflare)
          userAgent: String,
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps: true }
);

webhookEventSchema.index({ server: 1, createdAt: -1 });
webhookEventSchema.index({ server: 1, 'source.ip': 1, createdAt: -1 });
webhookEventSchema.index({ result: 1, createdAt: -1 });
webhookEventSchema.index({ urlCode: 1, createdAt: -1 });
webhookEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: KEEP_DAYS * 24 * 60 * 60 });

const WebhookEvent = mongoose.model('WebhookEvent', webhookEventSchema);
WebhookEvent.RESULTS = RESULTS;
WebhookEvent.KEEP_DAYS = KEEP_DAYS;
WebhookEvent.RESULT_LABEL = RESULT_LABEL;

module.exports = WebhookEvent;
