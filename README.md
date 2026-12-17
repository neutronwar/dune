# DuneEvent

A link-based order system with an **admin dashboard** and a single-page **user page**.
Built with Node.js, Express 5, MongoDB (Mongoose), and EJS.

## Features

**User** (`/dashboard`, single page)
- Accounts are created by the admin only (public sign-up is closed); users sign in at `/login`
- **+ Order** button: paste a link, then submit (only valid http/https links are accepted)
- **Unpaid limit for USD users**: a new order is refused when the outstanding bill (Unpaid + payment proofs awaiting verification) plus the new order's price would exceed `ORDER_UNPAID_LIMIT_USD` (default 10 USDT). The order dialog shows how much of the limit is used; after paying, the user can order again. Orders added by the admin are not limited.
- Order history in a DataTable (search, sort columns, pagination) with its status: Pending, Processing, Completed, Cancelled
- Payment status per order (default **Unpaid**) and a **Pay** button: shows the bill = the sum of the prices of the unpaid orders. Each order stores the user's price & currency at the moment it is created (default `ORDER_PRICE` Rp10,000, or `ORDER_PRICE_USD` for USD users), so changing a user's price later does not change bills that already exist. Cancelled orders are not billed.
- **Gateway fee**: every payment (QRIS, manual transfer, USDT) adds `PAYMENT_FEE_PERCENT` (default 1%) on top of the bill, rounded up (IDR: whole rupiah, USD: cents). The Pay dialog shows Subtotal, the fee line (`PAYMENT_FEE_LABEL`, default "Gateway fee") and the Total to pay; the fee is stored on each payment, so the admin sees it in the payment verification list. Order revenue (Paid totals) stays the order price, without the fee.
- **Report short** on Completed orders: the user enters how many are missing (1–target) and an optional note; the order goes back to **Processing** with its progress rolled back (e.g. 3 short → 7/10) so the admin can redo it. Reports show up in the admin Orders table.
- In the Pay dialog, when **Duitku** is active: the **Pay with QRIS** button creates a **ShopeePay QRIS** QR for all bills. The user scans the QR (or saves it / opens the Duitku payment page), and orders become **Paid** automatically once Duitku confirms the payment, with no proof upload. The QR is valid for `DUITKU_EXPIRY_MINUTES` minutes and can be cancelled. While waiting, orders have the status **Awaiting payment**.
- When Duitku is not active (manual payment): the transfer destination (`PAYMENT_METHOD`, `PAYMENT_ACCOUNT`, `PAYMENT_NAME`) and a **payment proof** upload (JPG/PNG/WEBP, max. `PROOF_MAX_MB`). Orders wait until the admin approves (Paid) or rejects (back to Unpaid, with the reason visible to the user).

**Admin** (`/admin`)
- Dashboard: total users, total orders (and orders today), count per status, latest orders and users
- Manage orders: filter by status, search by link/code/name/username, change status, mark payment Paid/Unpaid, **change owner** (move an order from user A to user B: unpaid orders move to B's bill at B's price & currency, paid orders keep their paid amount; refused while the order's payment is still awaiting verification or in an active QRIS), delete
- Payments (`/admin/payments`): **Verification** tab for manual payment proofs (view photo, Approve/Reject) and QRIS transactions (unpaid, paid, expired, cancelled QR; the **Check status** button asks Duitku directly), summary of unpaid / total paid / paid today, bills per user (the **Mark paid** button settles all of a user's bills at once), payment history (can be undone). The paid amount is stored at settlement, so history does not change when `ORDER_PRICE` changes.
- Manage users: search/filter, add, edit (including role & password reset), activate/deactivate, delete (the user's orders are deleted too)
- **Price per user**: in the user form choose the **billing currency** (Rupiah/IDR or Dollar/USD) and a custom **price per order** (empty = default price `ORDER_PRICE` / `ORDER_PRICE_USD`). The price applies to orders created after the change; existing orders (unpaid or paid) keep the price & currency stored when they were created. If the currency is changed while old orders are still unpaid, those old orders are paid first, in their own currency, and the new-currency orders after them (one payment covers one currency). USD users pay with **USDT via Binance** (1 USDT = 1 USD) to `PAYMENT_BINANCE_PAY_ID` (name `PAYMENT_BINANCE_NAME`) and/or the deposit address `PAYMENT_USDT_ADDRESS` on the `PAYMENT_USDT_NETWORK` network, then upload a payment proof that the admin verifies like a manual payment (Duitku QRIS is Rupiah only). Totals in the Payments menu are split per currency, e.g. `Rp100.000 + $12.00`.
- Files (`/admin/files`): upload many files at once (click or drag & drop, with progress), search, sort, download, delete. Download counts are tracked.
- Servers (`/admin/server`): list of external API servers with an **+ Add server** button (name, API URL, API key), edit, and delete. Each server's status (online/offline, latency, `/api/status` summary and `/api/remaining?list=0` count) is checked automatically every 30 seconds. Each server's detail page reads `/api/status`, `/api/remaining` (tag filter, counts-only option), `/api/jobs`, and `/api/jobs/:id` details.

**Tables & realtime**
- All tables use DataTables (search, sort, pagination). The admin Users & Orders tables are processed on the server (`/admin/api/*`), so they stay light with large data.
- Realtime data via Server-Sent Events (`/events`): Go to link clicks, status changes, new/deleted orders, and user changes appear instantly on every device that has the page open, without refreshing. Users only receive events for their own orders.
- Events are broadcast from process memory; if the app runs as more than one instance, replace the bus in `src/realtime.js` with Redis pub/sub or MongoDB change streams.

**Files**
- Only admins can upload, view, and download files.
- File contents are stored in the `uploads/` folder (configurable via `UPLOAD_DIR`) under random names; the original name, size, type, and uploader are stored in MongoDB.
- Limits: `MAX_UPLOAD_MB` per file (default 2048 MB), at most 10 files per upload.
- **Chunked upload**: the browser splits files into `UPLOAD_CHUNK_MB` chunks (default 5 MB) and sends them one by one, so each request stays well under Cloudflare's limits (100 MB and 100 seconds per request). Chunks are joined in `uploads/.tmp/`. If the connection drops, the upload retries automatically and resumes from the last byte the server received. Uploads can be cancelled, and abandoned chunks are deleted automatically after 24 hours.
- When nginx sits in front of the app, set `client_max_body_size` slightly above `UPLOAD_CHUNK_MB` (e.g. `10m`); nginx's default is only 1 MB.
- Files are always sent as downloads (`Content-Disposition: attachment`, `nosniff`), never opened directly in the browser.
- The `uploads/` folder is not tracked by git; include it in backups together with the database.

**QRIS payment (Duitku)**
- Sign up at Duitku, create a project, then set `DUITKU_MERCHANT_CODE` and `DUITKU_API_KEY` in `.env`. Make sure the **ShopeePay QRIS** method (code `SP`) is enabled for the project. Other methods can be used via `DUITKU_PAYMENT_METHOD`.
- `DUITKU_SANDBOX=true` (default) uses the sandbox for testing; set `false` for production.
- Set `APP_URL` to the app's public address. Duitku callbacks are sent to `APP_URL/payments/duitku/callback` (the signature is verified and the amount must match the bill). Register that URL in the Duitku project settings as well.
- If callbacks cannot arrive (e.g. the app runs on localhost), the status is still checked with Duitku periodically (about every 30 seconds on the server, and every 5 seconds while the Pay dialog is open), so orders still become Paid automatically, just a little later.
- An expired, failed, or cancelled QR returns its orders to **Unpaid**. If a payment arrives after that anyway, the orders are still settled and a warning is written to the server log (check for possible double payment).
- If `DUITKU_MERCHANT_CODE` / `DUITKU_API_KEY` is empty, the app uses manual payment (payment proof upload) as before.

**Server API**
- Requests to the server API are sent from the app server with the `X-API-Key` header; the API key is stored in MongoDB and never sent to the browser (only the last 4 characters are shown).
- Enter the base address without `/api` (e.g. `http://1.2.3.4:8000`); a trailing `/api` is removed automatically. Redirects are not followed so the API key is never sent to another host.
- Responses are shown as-is: objects become label–value lists, arrays of objects become tables (a **Detail** button appears when there is an `id` column), and the raw JSON is available via **View JSON**.
- Per-request timeout `SERVER_API_TIMEOUT_MS` (default 10000).

**Automatic order dispatch to servers**
- Every new order is queued and then sent with `POST <API URL>/api/link` and body `{"url": "<order link>", "count": <target - progress>}` (`count` = how many the order still needs, at least 1) to a server that: has **Accept orders automatically** enabled (option in the server form), is not holding an active order, and has a readable remaining count. Servers with remaining 0 still receive orders; the highest remaining goes first.
- Remaining is read from `/api/remaining?list=0`: a plain number, a `remaining`/`total`/`count`/`left`/`available` field, or the sum of all numbers per tag (e.g. `{"Farm":40,"Main":12}` = 52). If it cannot be read, the server shows **Remaining unreadable** and receives no orders.
- One order, one job: the order is held by the server until its job has fully finished, with no automatic second job. A job is considered still running while it was just sent (< `DISPATCH_GRACE_SECONDS`, default 90 seconds), the server reports `inProgress` > 0 in `/api/remaining?list=0`, `/api/jobs/:id` reports a running status (running/queued/pending/...), or, if the job status cannot be read, the server has not been idle continuously for `DISPATCH_IDLE_DONE_SECONDS` (default 300 seconds; new game results via the webhook reset the timer). The queue is checked every 30 seconds.
- Job finished but the order has not reached its target: the order is marked **⏹ Job finished** (shown in the Orders table and the Servers menu) and the server is released. Click **Resend** to send a new job. A resend (or a user's shortfall report) while the job is still running is saved and only sent after that job finishes.
- If a server does not report `inProgress`, it is considered busy until its order is Completed/Cancelled/deleted.
- Send failure (server down / error): the order goes back to the queue and that server is skipped for 60 seconds. The cause is shown in the **Queued for server** chip in the admin Orders table.
- The admin Orders table shows each order's target (🖥 server name · job) and a **Send to server** button (old / unsent orders) or **Resend**. Orders reported short by users are resent too.
- The Servers menu shows the number of queued orders, the order each server is holding (code, progress, job), and remaining.
- Orders created before this feature are not sent automatically; use **Send to server** if needed.

**Game result webhook**
- Each server has a unique webhook link `APP_URL/webhook/<token>` (shown on the server detail page with a **Copy** button; also **Copy webhook** in the list). Set `APP_URL` so the link uses the public address; otherwise the address the admin is currently browsing is used.
- The server sends `POST` JSON, e.g. `{"event":"game_result","urlCode":"42310_46jsxy","iggId":2185774002,"code":0,"message":"OK","gems":1010,"time":"..."}`.
- A `game_result` event with `code` 0 adds **+1** progress to the oldest active order (Pending/Processing) whose code matches `urlCode`, just like a Go to link click: the order becomes Processing, then Completed when it reaches its target. If that order is full, it continues to the next order with the same code.
- Resends of the same event (same server, event, `iggId`, `urlCode`, `time`) are counted only once. A `code` other than 0 is logged as **Game failed** and not counted.
- All events are logged on the server detail page (results: +1 counted, no order, order already done, game failed, ignored) and deleted automatically after 30 days.
- The origin of each request is logged: sender IP, User-Agent, country (`CF-IPCountry`), `X-Forwarded-For` / `CF-Connecting-IP` headers, and the direct connection address. The IP is matched against the host in the server's API URL (resolved via DNS): **✓ server** if it matches, **⚠ other IP** if it differs. A per-IP source summary (24 hours) is shown above the log; hover over a source for header details.
- Sender IP: without a proxy, the direct connection address is used. With `NODE_ENV=production` (`trust proxy` enabled) the IP is taken from `X-Forwarded-For`, or `CF-Connecting-IP` when behind Cloudflare. Do not run production without a reverse proxy, because those headers can be spoofed by the sender.
- The **🪝 Webhooks** menu (`/admin/webhooks`): history of all events from all servers, updated in realtime. Filter per server and per result (tabs show the count for the last 24 hours), search by code (or paste an order link), IGG ID, IP, or message text, sort per column. The **Detail** button shows the raw payload, request origin (IP, User-Agent, proxy headers), and the related order; click a code to open its order.
- The link is secured by the token in the URL: keep it secret. **Create new link** invalidates the old link immediately.

**Username**
- Login uses a username (not an email). Usernames are lowercased automatically; spaces and symbols are removed (only `a-z0-9`, 3–30 characters).
- Old data with emails is migrated automatically when the server starts (`src/config/migrate.js`).

**Security**
- Passwords are hashed with bcrypt, sessions are stored in MongoDB (`connect-mongo`)
- The session is regenerated on login, cookies are `httpOnly` + `sameSite=lax`
- Deactivated/deleted accounts lose access immediately
- Admins cannot delete, deactivate, or downgrade the role of their own account

## Running

Requirements: Node.js 20+ and MongoDB running on `localhost:27017`.

The database connection is configured in `.env`, with the URI and database name kept separate:

```env
MONGODB_URI=mongodb://user:password@host:27017   # without the database name
MONGODB_DB=duneevent
```

Without a database name in the URI, login is checked against the `admin` database (suitable for a `root` user). If the user was created in another database, add `?authSource=<db_name>`. Special characters in the password must be URL-encoded (`@` → `%40`).

```bash
npm install
cp .env.example .env      # then change SESSION_SECRET & the admin password
npm run seed              # create the admin + sample data
npm run dev               # http://localhost:3000
```

Default accounts from the seed:

| Role  | Username | Password   |
|-------|----------|------------|
| Admin | admin    | admin12345 |
| User  | user     | user12345  |

Change these passwords right after signing in.

## Structure

```
src/
  app.js               # Express setup, session, routing, error handler
  realtime.js          # Server-Sent Events: publish & stream /events
  serverApi.js         # server API client for the Servers menu (status, remaining, jobs, link)
  dispatcher.js        # queue & automatic order dispatch to servers (POST /api/link)
  duitku.js            # Duitku API client (create transaction, check status, validate callback)
  qris.js              # QRIS flow: create/cancel QR, callback, periodic status checker
  seed.js              # initial admin + sample data
  config/db.js         # MongoDB connection
  models/              # User, Order, Payment, File, Server, WebhookEvent
  middleware/auth.js   # loadUser, requireAuth, requireAdmin, guestOnly
  routes/              # auth.js, admin.js, files.js, payments.js, server.js, webhook.js, webhooks.js, user.js
  utils/helpers.js     # status labels, search helpers, etc.
  utils/money.js       # currencies & price per user (IDR/USD)
  views/               # EJS templates (admin/, user/, auth/, partials/)
public/                # CSS & JS (js/tables.js = all DataTables + realtime)
uploads/               # file contents from the Files menu (created automatically)
```
