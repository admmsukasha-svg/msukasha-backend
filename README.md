# MSUKASHA Backend (Express + MongoDB Atlas on Vercel)

Matches every endpoint that `api.js`, `advertise.html`, `payment.html` and `admin_ads.html` call.

## 1. Setup

```bash
npm install
cp .env.example .env      # replace <db_password> in MONGODB_URI and set JWT_SECRET
npm run dev               # http://localhost:5000/api/health
```

The backend already uses Mongoose for its MongoDB models and caches its Atlas connection across serverless invocations; a separate `MongoClient` setup is not needed. Replace `<db_password>` in the example URI with the database user's password. URL-encode reserved characters in the password. Keep the real URI in `.env` or your deployment's environment variables, never in source control.

## 2. Deploy on Vercel

1. Push this folder to GitHub (the `.env` file is ignored by git).
2. Vercel -> Add New Project -> import the repo (Framework: Other).
3. Settings -> Environment Variables: set `MONGODB_URI` to the Atlas URI from `.env.example` with the actual password, and set `JWT_SECRET`, `CORS_ORIGINS`, `REQUIRE_PAYMENT_FOR_APPROVAL`. If both MongoDB variables are set, `MONGODB_URI_MONGODB_URI` takes precedence.
4. MongoDB Atlas -> Network Access: allow `0.0.0.0/0` (Vercel has no fixed IP).
5. Deploy, then open `https://YOUR-PROJECT.vercel.app/api/health`.
6. In `api.js` the API base URL must be this Vercel URL (or set `window.MSUKASHA_API_BASE`).

## WATI WhatsApp setup

Set these environment variables in Vercel:

- `WATI_API_KEY`: the WATI API key.
- `WATI_BASE_URL`: `https://live-mt-server.wati.io/api/ext/v3`.
- `WATI_CUSTOMER_SERVICE_PHONE`: `15559305251`.

Form submissions will be sent to the configured WATI session as a customer-service notification when the WATI variables are set. Never commit the API key to Git.

## Facebook Login setup

In Meta for Developers, enable Facebook Login for the app and allow these domains:

- `https://msukasha.com`
- `https://www.msukasha.com`
- `https://admmsukasha-svg.github.io`

Set `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET` as environment variables in Vercel.
Do not commit the app secret to the repository.

## X Login setup

Enable OAuth 2.0 user authentication in the X Developer Portal. Set the callback URL
to `https://www.msukasha.com/Pages/login.html`, then configure `X_CLIENT_ID` and
`X_REDIRECT_URI` in Vercel. Set `X_CLIENT_SECRET` only for a confidential client;
the login flow uses authorization code with PKCE (S256). Grant the `users.read`
scope. New X users are asked for an email address; X does not verify that email for
the application.

## 3. Make yourself admin

Register on the website first, then:

```bash
node scripts/make-admin.js you@example.com
```

Log out and log in again. `admin_ads.html` works only for admin accounts.

## 4. Change the package prices

`src/config/packages.js` holds the advertising prices (PKR) and durations. The values there are
placeholders. Prices are always read on the server, never from the browser.

## 5. Endpoints

| Area | Endpoints |
|---|---|
| Auth | POST `/api/register`, POST `/api/login`, GET `/api/google-client-id`, POST `/api/auth/google`, GET `/api/facebook-app-id`, POST `/api/auth/facebook`, GET `/api/x-client-id`, POST `/api/auth/x`, POST `/api/auth/x/register`, GET/PUT `/api/profile`, PUT `/api/password` |
| Cart / Wishlist | POST `/api/cart/sync`, GET `/api/cart/:uid`, same for `/api/wishlist` |
| Products | GET/POST `/api/products`, GET `/api/products/my`, GET/PUT/DELETE `/api/products/:id` |
| C2C ads | POST/GET `/api/ads`, GET `/api/ads/my` |
| Orders | POST `/api/orders` (authenticated, database-priced active listings, MOQ/stock checked), GET `/api/orders/my`, GET `/api/orders/seller`, PATCH `/api/orders/:id/status` |
| Seller | GET `/api/seller/stats`, GET `/api/seller/wallet` |
| C2C COD admin | GET `/api/admin/cod/dashboard`, `/orders`, `/settlements`, `/settings`, `/audit`; POST `/settlements`; PATCH order `/status` and `/reconcile`; PATCH settlement `/approve` and `/pay`; POST seller `/adjustments` |
| Courier events | POST `/api/courier/webhooks/:provider` (HMAC-signed and duplicate-protected) |
| Scheduled settlements | GET `/api/cod/weekly-settlements` (Vercel Cron; `CRON_SECRET` required) |
| Messages | POST `/api/messages`, GET `/api/messages/:conversationId` |
| Forms | POST `/api/contact`, `/api/job-application`, `/api/verification`, `/api/partner`, `/api/book-call` |
| Business ads | POST/GET `/api/business-ads`, GET `/active`, `/my`, `/:id`, PUT/DELETE `/:id`, POST `/:id/payment`, `/:id/impression`, `/:id/click` |
| Admin | GET `/api/admin/business-ads`, PATCH `.../:id/approve`, `.../:id/reject`, `.../:id/payment`, PUT `.../:id`, plus `/products`, `/products/:id/approve`, `/products/:id/reject`, `/ads`, `/submissions`, `/users` |

### C2C COD commission and settlements

- COD is accepted only for C2C orders. The checkout hides COD for B2B orders, and `POST /api/orders` rejects B2B COD even if a client bypasses the page. Other existing payment choices remain available.
- C2C COD orders remain financially pending until an administrator confirms delivery and reconciles collection. Commission is calculated from product line amounts only, using the configured C2C rate (default 2%); shipping is excluded.
- Reconciliation writes unique seller wallet credits and commission deductions in the same MongoDB transaction. Repeating reconciliation is rejected. Returns create append-only seller/commission reversals; unpaid statements are cancelled and released.
- New MongoDB collections hold wallet transactions, settlements, C2C settings, courier webhook event IDs, and C2C audit entries. Existing order and user documents remain compatible; no destructive migration is required.
- Sellers save their payout method and bank/mobile-wallet details in `Pages/seller-wallet.html`. Those details are returned only to the authenticated account owner and owner-authorized admin settlement endpoints.
- The Vercel Cron creates pending settlement statements on the configured weekly, biweekly, or monthly cycle; it never marks a payout paid. Set `CRON_SECRET` in Vercel and configure the scheduled endpoint. The administrator must approve the statement and record an actual payment reference or proof URL before wallet balances are updated.
- When a courier is configured in C2C COD settings, signed webhook events can be sent to `/api/courier/webhooks/:provider`. Configure a separate `COURIER_WEBHOOK_SECRET_<PROVIDER>` value. Send `X-Courier-Signature: sha256=<HMAC-SHA256 of raw JSON body>` and an `X-Courier-Event-ID` (or JSON `eventId`), `trackingNumber`, and supported `status`. Duplicate provider/event IDs are ignored. A webhook can mark courier collection as reported, but it does not prove that the courier transferred funds to msukasha; admin reconciliation is still required.
- No Leopards, PostEx, or Trax booking/tracking API credentials or transfer confirmation integrations are configured in this repository. Shipment booking and proof of funds received remain manual until a real provider integration is added. CSV exports are Excel-compatible; the admin page can also use browser Print / Save as PDF.
- Order/seller/admin notifications use the existing WATI integration when configured. Set `ADMIN_NOTIFICATION_PHONE` for new COD order alerts.

### Product review

New seller listings are saved as `pending` and are excluded from public product and store listings until an admin approves them. Sellers can edit or hide their own listings; changes to product details send an approved listing back for review. Existing products retain their approved state.

## 6. Ad flow

1. Advertiser submits `advertise.html` -> ad saved as `pending` / `unpaid`, price taken from the server.
2. `payment.html` -> `POST /:id/payment` -> `paymentStatus = pending_verification` (needs a logged-in user).
3. Admin checks the bank transfer, then presses Approve in `admin_ads.html` -> ad becomes `approved`, payment `paid`, dates set from the package duration.
4. Homepage shows only approved ads inside their start/end dates.

## 7. Small frontend changes needed

### advertise.html: pass amount and duration to the payment page
Inside the `sessionStorage.setItem("msukasha_pending_ad_payment", ...)` object add:

```js
amount: result.amount,
duration: result.duration,
```

Without this the payment page shows "PKR 0".

### main.js: homepage must load ads from the API and escape text
`renderAdvertisingAds()` currently reads `localStorage`, so approved ads from the database never appear,
and it puts `ad.title` / `ad.description` straight into `innerHTML`. Replace the start of the function with:

```js
async function renderAdvertisingAds() {
  const container = document.getElementById('msukasha-advertising');
  if (!container || typeof apiGetActiveBusinessAds !== 'function') return;
  let ads = [];
  try { ads = await apiGetActiveBusinessAds(); } catch (e) { return; }
  if (!ads.length) return;
  const ad = ads[0];
  const id = String(ad.id || '');
  // ... keep the rest, but wrap every ${ad.title}, ${ad.description} in escHtml(...)
  // and use apiRecordAdClick(id) / apiRecordAdImpression(id) instead of the localStorage versions.
}
```

## 8. Security notes

- Passwords hashed with bcrypt; JWT expires after 7 days.
- Clients cannot choose `admin` at registration, and cannot set `status`, `paymentStatus`, price or `userId`.
- Ad links must be http(s) (blocks `javascript:`), and `< >` is stripped from text fields.
- Rate limits are in memory, so on Vercel they apply per server instance. Use Upstash/Redis for strict limits.
- Impression/click counters are public and can be inflated. Do not bill advertisers on these numbers yet.
- Card numbers are never stored. The "card" method on orders needs a real gateway before it can take money.
- Orders accept only active database-backed seller listings; submitted browser prices and names are ignored.
- Order quantities are validated against the product's stock and B2B minimum order quantity. Inventory is reserved atomically with order creation.
- After a cancellation, the seller must adjust available stock from the seller dashboard; no inventory is silently restored.
- New C2C single-item classifieds default to one available unit when the seller does not provide stock; an explicit zero remains out of stock.
- B2B and C2C products must be checked out as separate orders because they use different marketplace pricing rules.
