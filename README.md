# Neural Event

A link-based order system with an **admin dashboard** and a **user page**.
Built with Node.js, Express 5, MongoDB (Mongoose), and EJS.

## Features

**User** (menus: **Invite Link** at `/dashboard`, **Popularity** at `/popularity`)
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
- Dashboard: total users, total orders (and orders today), count per status, latest Invite Link orders, latest Popularity orders and users
- Invite Link (`/admin/orders`): manage orders, filter by status, search by link/code/name/username, change status, mark payment Paid/Unpaid, **change owner** (move an order from user A to user B: unpaid orders move to B's bill at B's price & currency, paid orders keep their paid amount; refused while the order's payment is still awaiting verification or in an active QRIS), delete
- Popularity (`/admin/popularity`): total **Candy Cane**, **Winter Gift Box** and connected accounts, read from the server in Settings (`GET <API URL>/api/candy/totals`) and refreshed every 30 seconds, plus an **Add candy order** form: order owner (any user), payment status (Unpaid = billed to the user, or Paid), recipient nickname, amount, Candy Cane / Winter Gift Box and guild options. It creates a real candy order for that user, billed at their price per 1,000 (a bill preview is shown; an order for a candy type without a price for that user is refused), marked *added by admin*, and queued right away without approval or unpaid limit. All candy is sent with `POST <API URL>/api/candy` and listed in the send history. The server runs one send at a time, so orders go into a queue and several can be added at once without waiting; the queue sends them one by one, oldest first (older manual sends without an order, from before this form, still work from the history: **Queued** ones can be cancelled). A **Partly sent** result (the sent count is known) is followed right away by an automatic resend of the rest, up to 3 times, stopping when a resend sends nothing (for example no stock left); a resend continues the same row in the send history (the sent counts are added up, e.g. 17,963 + 2,037 = 20,000 / 20,000), and orders keep the same order row. In the history a **Queued** send has **Edit** (change the nickname) and **Cancel**; a finished send that did not arrive in full (Partly sent, Not sent, Stopped, Uncertain, Unknown) has **Resend**, which puts the same row back at the end of the queue to continue it, with the same candy and a nickname and amount (to send now) the admin can change: the rest is filled in when the sent count is known; when it is not (Uncertain / Unknown) the amount entered counts as what is missing. Cancelling a queued resend puts the row back to its last result. In the candy orders table **Edit** changes the nickname, amount and candy type of an order that is awaiting approval, queued or needs review: the bill is recalculated at the order's price per 1,000 (another candy type: the user's current price for it) while it is unpaid, and stays the same once it is paid or in a payment; the amount must stay above what was already sent, and the candy type can only change while nothing was sent. If the server is down or busy a queued send waits and is tried again, because nothing was sent. Sending runs in the background and is never retried automatically after it started: the server only accepts the send (`202` with an id) and this app reads its progress and result every 5 seconds from `GET <API URL>/api/candy/status?id=`, so no request waits long enough for Cloudflare to cut it (HTTP 524); a send that was accepted is followed again after this app restarts; `candy_sent` / `candy_send_finished` webhooks from the launcher (`POST /webhook`, same appId as game results) raise the running send's progress right away (History Webhook: **Candy progress**); `candy_send_failed` (for example the recipient's guild is closed) is logged as **Candy failed** and its `error` is kept with the matching send (nickname, candy, amount; the running send, or one that finished in the last 10 minutes) and shown in the send history as *Launcher: …*, and added to the order's message if the order waits for the admin; **Uncertain** / **Unknown** results must be checked in the game before sending again. A **Popularity deadline** (separate from the Invite Link order deadline) rejects new user orders and manual sends after the chosen time; orders placed before it can still be sent
- **Candy orders** (`/popularity` for users): nickname, candy type and amount, billed at the user's own price per 1,000 (rounded up to the smallest unit). Only candy types with a price and a stock of at least 1,000 (the totals from the server, connected accounts only) can be ordered. Candy still to be sent for unfinished orders (awaiting approval, queued, sending, needs review) and queued manual sends is subtracted from the stock first, and a new order above what is left is rejected, also when the admin adds it (the admin may use a rest below 1,000); if the stock cannot be read, orders are accepted and wait for the server. The bill is shared with Invite Link: same Pay button, QRIS / payment proof, and USD unpaid limit. New orders are sent right away, one by one, before they are paid. Turn off *Send new orders right away* on `/admin/popularity` to approve each order first (**Send** / **Reject**). An order the server refuses (for example not enough stock) shows **Not sent** and waits for the admin. If the server is down or busy the order waits and is tried again, because nothing was sent; any other incomplete result stops at **Needs review**, where the admin enters how much arrived and then sends the rest or finishes the order (an unpaid bill is lowered to what arrived). **Stop** on an order (or a row in the send history) that is being sent asks the server to stop it (`POST <API URL>/api/candy/cancel` with `{"id"}`; a launcher without this endpoint is reported and the send continues); the order then waits at **Needs review**. **Cancel order** closes a queued order, or stops a running one first: with nothing sent it becomes Cancelled and is not billed, otherwise it is Completed and an unpaid bill is lowered to what was sent. If the sent count is not certain after stopping, the order waits at **Needs review** instead. **Mark paid** on a completed, unpaid order settles just that order (undo it in Payments > Paid orders)
- Payments (`/admin/payments`): **Verification** tab for manual payment proofs (view photo, Approve/Reject) and QRIS transactions (unpaid, paid, expired, cancelled QR; the **Check status** button asks Duitku directly), summary of unpaid / total paid / paid today, bills per user (the **Mark paid** button settles all of a user's bills at once), **Payment history** (every Duitku, Binance and manual transfer payment, with method, reference, fee, proof, filters and the total received) and **Paid orders** (per order, can be undone; also includes orders marked paid by the admin). Users see their own payments, including rejected and expired ones, at `/payments`.
- **Automatic USDT (Binance)**: with `BINANCE_API_KEY` / `BINANCE_API_SECRET` of a normal account (read-only key) plus `PAYMENT_BINANCE_PAY_ID` and/or `PAYMENT_USDT_ADDRESS`, a USD user gets a unique amount (bill + up to 0.0099 USDT). Incoming Binance Pay transfers and deposits are checked every 30 seconds, and the one with exactly that amount settles the payment. A request is valid for `BINANCE_EXPIRY_MINUTES` (default 60), and money arriving up to 24 hours later is still recognised. If the amount differs, the user uploads a proof for the admin. Problems with the key are shown on `/admin/payments`. The paid amount is stored at settlement, so history does not change when `ORDER_PRICE` changes.
- Manage users: search/filter, add, edit (including role & password reset), activate/deactivate, delete (the user's orders are deleted too)
- **Price per user**: in the user form choose the **billing currency** (Rupiah/IDR or Dollar/USD) and a custom **price per order** (empty = default price `ORDER_PRICE` / `ORDER_PRICE_USD`). The price applies to orders created after the change; existing orders (unpaid or paid) keep the price & currency stored when they were created. If the currency is changed while old orders are still unpaid, those old orders are paid first, in their own currency, and the new-currency orders after them (one payment covers one currency). USD users pay with **USDT via Binance** (1 USDT = 1 USD) to `PAYMENT_BINANCE_PAY_ID` (name `PAYMENT_BINANCE_NAME`) and/or the deposit address `PAYMENT_USDT_ADDRESS` on the `PAYMENT_USDT_NETWORK` network, then upload a payment proof that the admin verifies like a manual payment (Duitku QRIS is Rupiah only). Totals in the Payments menu are split per currency, e.g. `Rp100.000 + $12.00`.
- **Popularity price per user**: in the user form, a price per 1,000 Candy Cane and per 1,000 Winter Gift Box in the user's billing currency (empty = not set: the user cannot order that candy). Shown in the Users table. Each candy order keeps the price it was placed with.
- Files (`/admin/files`): upload many files at once (click or drag & drop, with progress), search, sort, download, delete. Download counts are tracked.
- Settings (`/admin/settings`): the single API server that processes all orders (name, App ID, API URL, API key, send orders automatically). The same page shows the connection, the order being processed, the queue and remaining, the server status (`/api/status`: application, features, proxy, auto-create; warns when the server's App ID differs from Settings), remaining accounts (`/api/remaining`: counts and available accounts per tag), and link jobs (`/api/jobs`, `/api/jobs/:id`). If older data contains more servers, the first one created is used; the others receive no orders and can be deleted here.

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
- Known responses (DuneEvent Launcher) are shown in dedicated layouts. Any other response shape is shown as-is: objects become label–value lists, arrays of objects become tables, and the raw JSON is available via **View JSON**.
- Per-request timeout `SERVER_API_TIMEOUT_MS` (default 10000).

**Automatic order dispatch to the server**
- Every new order is queued and then sent with `POST <API URL>/api/link` and body `{"url": "<order link>", "count": <target - progress>}` (`count` = how many the order still needs, at least 1) to the server in Settings when it: has **Send orders to this server automatically** enabled, is not processing another order, and has a readable remaining count. Remaining 0 still receives orders.
- Remaining is read from `/api/remaining?list=0`: a plain number, a `remaining`/`total`/`count`/`left`/`available` field, or the sum of all numbers per tag (e.g. `{"Farm":40,"Main":12}` = 52). If it cannot be read, the Settings page says so and the server receives no orders.
- One order, one job: the order is held by the server until its job has fully finished, with no automatic second job. A job is considered still running while it was just sent (< `DISPATCH_GRACE_SECONDS`, default 90 seconds), the server reports `inProgress` > 0 in `/api/remaining?list=0`, `/api/jobs/:id` reports a running status (running/queued/pending/...), or, if the job status cannot be read, the server has not been idle continuously for `DISPATCH_IDLE_DONE_SECONDS` (default 300 seconds; new game results via the webhook reset the timer). The queue is checked every 30 seconds.
- Job finished but the order has not reached its target: the order is marked **⏹ Job finished** (shown in the Orders table and the Settings menu) and the server is released. Click **Resend** to send a new job. A resend (or a user's shortfall report) while the job is still running is saved and only sent after that job finishes.
- If a server does not report `inProgress`, it is considered busy until its order is Completed/Cancelled/deleted.
- Send failure (server down / error): the order goes back to the queue and is retried after 60 seconds. The cause is shown in the **Queued for server** chip in the admin Orders table.
- The admin Orders table shows each order's target (🖥 server name · job) and a **Send to server** button (old / unsent orders) or **Resend**. Orders reported short by users are resent too.
- The Settings menu shows the number of queued orders, the order the server is holding (code, progress, job), and remaining.
- Orders created before this feature are not sent automatically; use **Send to server** if needed.

**Game result webhook**
- The webhook link to set on the server is `<public address of the app>/webhook`; the server is recognized by the `appId` in the JSON body, which must match the App ID in Settings. The address must be reachable from the server.
- The server sends `POST` JSON, e.g. `{"event":"game_result","urlCode":"42310_46jsxy","iggId":2185774002,"code":0,"message":"OK","gems":1010,"time":"..."}`.
- A `game_result` event with `code` 0 adds **+1** progress to the oldest active order (Pending/Processing) whose code matches `urlCode`, just like a Go to link click: the order becomes Processing, then Completed when it reaches its target. If that order is full, it continues to the next order with the same code.
- Resends of the same event (same server, event, `iggId`, `urlCode`, `time`) are counted only once. A `code` other than 0 is logged as **Game failed** and not counted.
- All events are logged in the Webhooks menu (results: +1 counted, no order, order already done, game failed, ignored) and deleted automatically after 30 days.
- The origin of each request is logged: sender IP, User-Agent, country (`CF-IPCountry`), `X-Forwarded-For` / `CF-Connecting-IP` headers, and the direct connection address. The IP is matched against the host in the server's API URL (resolved via DNS): **✓ server** if it matches, **⚠ other IP** if it differs. Hover over a source for header details.
- Sender IP: without a proxy, the direct connection address is used. With `NODE_ENV=production` (`trust proxy` enabled) the IP is taken from `X-Forwarded-For`, or `CF-Connecting-IP` when behind Cloudflare. Do not run production without a reverse proxy, because those headers can be spoofed by the sender.
- The **🪝 Webhooks** menu (`/admin/webhooks`): history of all events, updated in realtime. Filter per result (tabs show the count for the last 24 hours), search by code (or paste an order link), IGG ID, IP, or message text, sort per column. The **Detail** button shows the raw payload, request origin (IP, User-Agent, proxy headers), and the related order; click a code to open its order.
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
  serverApi.js         # server API client for the Settings menu (status, remaining, jobs, link, candy totals)
  candy.js             # candy sending for the Popularity menu (POST /api/candy)
  dispatcher.js        # queue & automatic order dispatch to servers (POST /api/link)
  duitku.js            # Duitku API client (create transaction, check status, validate callback)
  qris.js              # QRIS flow: create/cancel QR, callback, periodic status checker
  binance.js           # Binance API client (read-only key: Pay history, deposit history)
  usdt.js              # automatic USDT: unique amount, matching incoming transfers, expiry
  settle.js            # shared by qris.js and usdt.js: settle / release orders
  seed.js              # initial admin + sample data
  config/db.js         # MongoDB connection
  models/              # User, Order, Payment, File, Server, CandySend, WebhookEvent
  middleware/auth.js   # loadUser, requireAuth, requireAdmin, guestOnly
  routes/              # auth.js, admin.js, files.js, payments.js, popularity.js, settings.js, webhook.js, webhooks.js, user.js
  utils/helpers.js     # status labels, search helpers, etc.
  utils/money.js       # currencies & price per user (IDR/USD)
  views/               # EJS templates (admin/, user/, auth/, partials/)
public/                # CSS & JS (js/tables.js = all DataTables + realtime)
uploads/               # file contents from the Files menu (created automatically)
```
