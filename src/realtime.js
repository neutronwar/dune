// Realtime sederhana dengan Server-Sent Events (SSE).
// Setiap perubahan data dipublikasikan ke semua browser yang sedang terbuka:
// - admin menerima semua event
// - user hanya menerima event order miliknya sendiri (event user & file khusus admin)
// Catatan: bus ini ada di memori proses. Jika aplikasi dijalankan lebih dari satu instance,
// ganti dengan Redis pub/sub atau MongoDB change streams.
const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(0);

function publish(channel, payload) {
  bus.emit('event', { channel, payload });
}

function orderPayload(order) {
  return {
    id: String(order._id),
    user: String(order.user?._id || order.user),
    clicks: order.clicks ?? 0,
    target: order.target ?? 10,
    status: order.status,
    closedAt: order.closedAt || null,
    paymentStatus: order.paymentStatus || 'unpaid',
    report: order.report && order.report.at ? { short: order.report.short, note: order.report.note || '', at: order.report.at } : null,
    reportCount: order.reportCount || 0,
  };
}

// Dengarkan semua event di proses ini (mis. dispatcher order)
const subscribe = (fn) => bus.on('event', fn);

const publishOrder = (type, order) => publish('order', { type, order: order ? orderPayload(order) : null });
const publishUser = (type, userId) => publish('user', { type, id: userId ? String(userId) : null });

function sseHandler(req, res) {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // matikan buffering di reverse proxy (nginx)
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  const isAdmin = req.user.role === 'admin';
  const uid = String(req.user._id);

  const send = ({ channel, payload }) => {
    if (!isAdmin && (channel !== 'order' || payload.order?.user !== uid)) return;
    res.write(`event: ${channel}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  bus.on('event', send);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    bus.off('event', send);
  });
}

module.exports = { publish, subscribe, publishOrder, publishUser, orderPayload, sseHandler };
