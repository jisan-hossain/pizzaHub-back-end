# PizzaHub Backend

Express 5 + MongoDB + Better Auth API for the PizzaHub marketplace. It provides authentication for the separate Next.js frontend, customer/vendor/admin marketplace APIs, ImgBB image uploads, and Stripe one-time Premium checkout without webhooks.

## Demo Accounts (Production Demo)

The production demo environment includes two permanent Better Auth email/password accounts:

| Role | Name | Email | Password | Notification |
| --- | --- | --- | --- | --- |
| Admin | PizzaHub Demo Admin | `demo.admin@pizzahub.com` | `Admin@12345` | Permanent admin account (`role: "admin"`) for Menu Moderation and marketplace management. |
| Vendor | Marco Rossi (Forno Rosso Pizzeria) | `demo.vendor@pizzahub.com` | `Vendor@12345` | Free-plan vendor that owns the three seeded Forno Rosso menu items. |

- **Frontend login:** https://pizza-hub-front-end-ashy.vercel.app/login
- **Admin dashboard route:** https://pizza-hub-front-end-ashy.vercel.app/dashboard/menu (Menu Moderation; overview at `/dashboard`, users at `/dashboard/users`, all orders at `/dashboard/orders`, transactions at `/dashboard/transactions`).
- **Vendor dashboard route:** https://pizza-hub-front-end-ashy.vercel.app/dashboard/menu (Menu Management; overview at `/dashboard`, add item at `/dashboard/menu/new`, restaurant profile at `/dashboard/restaurant`).
- Both credentials were created through Better Auth email signup, so passwords are hashed server-side in the `accounts` collection; the Admin role was promoted directly in the production `pizzaHub.users` collection per the procedure below.
- These credentials are for demo/review use only. Change or remove them before using the deployment for real customer data.

## Tech Stack

- Node.js (tested with Node 24) and ES modules
- Express 5
- MongoDB Node driver with a cached singleton `MongoClient`
- Better Auth 1.7.30 on Express (`betterAuth/node`, `toNodeHandler`)
- Stripe server SDK
- Multer for validated multipart image uploads
- ImgBB for hosted images
- Built-in integration test script using `fetch`

## Project Structure

```text
pizzaHub-back-end/
├── index.js                 # Express app, CORS, Better Auth handler, mounts routes
├── lib/
│   ├── auth.js              # Better Auth config, roles, hooks, Google OAuth
│   ├── constants.js         # Roles, statuses, categories, Free plan limit
│   ├── db.js                # Reusable MongoClient + cached connection/db handle
│   ├── errors.js            # ApiError, asyncHandler, ok envelope, error handlers
│   ├── helpers.js           # Serializers, validation, pagination, password rules
│   ├── indexes.js           # Required unique/query indexes
│   └── stats.js             # Aggregation helpers for dashboard/admin stats
├── middleware/
│   ├── auth.js              # attachUser, requireAuth, requireRole
│   └── upload.js            # Multer memory upload + MIME/size validation
├── routes/                  # users, restaurants, menuItems, orders, stripe,
│                            # upload, dashboard, admin
├── tests/api.test.js        # End-to-end API integration suite (218 checks)
└── .env                     # Local secrets (gitignored; never commit)
```

## Environment Variables

Create `pizzaHub-back-end/.env`. Only variable **names** are listed here; never commit real values.

| Variable | Purpose |
| --- | --- |
| `PORT` | Express port. Defaults to `5001`. |
| `MONGODB_URI` | MongoDB connection string. If omitted, `MONGODB_CONNECTION_URI` is checked, then legacy `DB_USER` + `DB_PASS`. |
| `MONGODB_CONNECTION_URI` | Optional alias for `MONGODB_URI`. |
| `MONGODB_DB_NAME` | Optional database name override. Otherwise taken from the URI path or `pizzaHub`. |
| `DB_USER`, `DB_PASS` | Legacy fallback credentials used only when no URI variable is set. |
| `CLIENT_URL` | Allowed frontend origin(s), comma-separated (for example `http://localhost:3000`). Used for CORS, Better Auth trusted origins, and Stripe success/cancel redirects. |
| `BETTER_AUTH_URL` | Public base URL of this Express server, including protocol and port (local: `http://localhost:5001`). |
| `BETTER_AUTH_SECRET` | Long random secret for Better Auth session signing/encryption. |
| `OAUTH_CLIENT_ID_GOOGLE` | Google OAuth client ID (fallback alias: `GOOGLE_CLIENT_ID`). |
| `BETTER_AUTH_CLIENT_SECRET_GOOGLE` | Google OAuth client secret (fallback alias: `GOOGLE_CLIENT_SECRET`). |
| `STRIPE_SECRET_KEY` | Stripe secret API key (use a test key in development). |
| `STRIPE_PRICE_ID` | Stripe Price ID for the **one-time lifetime Premium** product, e.g. a USD 29.00 one-time Price. Must be active, `type: "one_time"`, and not recurring. |
| `IMGBB_API_KEY` | ImgBB API key used only on the server for image uploads. Never expose to the frontend. |
| `NODE_ENV` | `production` enables secure cross-site cookies (`secure`, `sameSite: "none"`). |
| `SKIP_LISTEN` | Set to `1` only when importing the app in tooling/tests. |
| `TEST_API_URL` | Optional base URL used by `tests/api.test.js`; defaults to `http://localhost:${PORT || 5001}`. |

Frontend secrets are not needed here. Do **not** put `IMGBB_API_KEY`, `STRIPE_SECRET_KEY`, or `BETTER_AUTH_SECRET` in any `NEXT_PUBLIC_*` variable.

## Setup and Scripts

```bash
cd pizzaHub-back-end
npm install
npm run dev      # node --watch index.js
npm start        # node index.js
npm test         # run integration suite against a running server
```

Health checks:

- `GET /` – basic running status and database connection flag
- `GET /api/health` – JSON service status, `dbConnected`, and timestamp

## Database and Collections

The backend uses one reusable `MongoClient` for the process with a cached connection promise. It is shared by Better Auth and all custom routes; it is never closed per request. The `closeDB()` helper exists only for scripts/tests/shutdown.

Collections used:

- `users` – Better Auth user documents plus role, block flag, plan fields, and restaurant profile fields on the same document (no separate restaurant collection)
- `sessions`, `accounts`, `verifications` – Better Auth collections (`usePlural: true`)
- `menuItems`
- `orders`
- `transactions`

Indexes are created once on connection via `ensureIndexes(db)` and include unique indexes for Stripe identifiers (`stripeSessionId`, sparse unique `stripePaymentIntentId`) and query/sort indexes for marketplace lookups.

Business collections reference user IDs as strings (`vendorId`, `customerId`), while the API exposes each record's own `_id` as `id`.

### Promoting an Admin (MongoDB)

Public signup only allows `customer` or `vendor`; submitting `role: "admin"` is stored as `customer`. Admin promotion is an intentional manual database operation against the actual `users` collection:

```bash
mongosh "$MONGODB_URI" --eval 'db.users.updateOne({ email: "<admin-email>" }, { $set: { role: "admin" } })'
```

If the database is not in the connection string, select it first (`use("pizzaHub")`) or use `db.getSiblingDB("pizzaHub").users.updateOne(...)`. No API permits self-promotion or self-service role/plan changes.

## Authentication and Authorization

Better Auth 1.7.30 is mounted on the Express app and handles all `/api/auth/*` requests (`toNodeHandler(auth)` before `express.json()`).

Key rules:

- Roles are exactly `customer`, `vendor`, `admin`.
- Public email signup accepts a requested role of `customer` or `vendor`; `admin` is coerced to `customer`.
- Password rules: at least 6 characters (max 128), with at least one uppercase and at least one lowercase letter. Login validation is handled by Better Auth.
- Better Auth's create hook also forces `isBlocked: false`, `subscriptionPlan: "free"`, and clears premium fields. Protected fields (`role`, `isBlocked`, `subscriptionPlan`, `premiumSince`, restaurant fields, etc.) are stripped from generic user updates and are not client-writable.
- Blocked accounts cannot sign in (`FORBIDDEN`) and existing sessions are rejected by `requireAuth` with `403`.
- `attachUser` resolves the Better Auth session using Node request headers, then reloads a fresh user document from `users` so blocked/role/plan changes take effect immediately.
- `requireAuth` returns `401` when unauthenticated and `403` for blocked users. `requireRole(...)` enforces roles and returns `403`.
- Google OAuth uses `OAUTH_CLIENT_ID_GOOGLE` + `BETTER_AUTH_CLIENT_SECRET_GOOGLE`. In Google Cloud Console, the authorized redirect URI must point to the **backend**: `http://localhost:5001/api/auth/callback/google` locally (or `https://<backend-host>/api/auth/callback/google` in production).
- In production (`NODE_ENV=production`), cookies are `httpOnly`, `secure`, `sameSite: "none"`, which requires HTTPS on both frontend and backend. In development they are `sameSite: "lax"`.
- Google sign-in creates a customer account. Vendor accounts use email signup with role `vendor`.

## API Overview

### Response Envelope

Custom API routes return:

```json
{ "success": true, "data": { } }
```

Errors return:

```json
{ "success": false, "message": "Human-readable error", "details": { } }
```

Better Auth routes (`/api/auth/*`) use Better Auth's own response shapes and status codes.

### Better Auth

`ALL /api/auth/*` – Better Auth handler (email/password signup and sign-in, Google social sign-in/callback, session lookup, sign-out, etc.). Examples: `POST /api/auth/sign-up/email`, `POST /api/auth/sign-in/email`, `POST /api/auth/sign-in/social`, `GET /api/auth/get-session`, `POST /api/auth/sign-out`.

### Users – `/api/users`

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/users/me` | Authenticated | Fresh current user document from `users`. |
| `PATCH` | `/api/users/me` | Authenticated | Only `{ name, image }`. `name` 2–80 chars; `image` valid URL, or `null`/empty removes it. Protected fields rejected/ignored. |
| `GET` | `/api/users/:id` | Admin | Safe serialized user. |

### Restaurants – `/api/restaurants`

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/restaurants/me` | Vendor | Own restaurant profile (`{ restaurant }`). |
| `PUT` | `/api/restaurants/me` | Vendor | Save `businessName` (2–100), `restaurantDescription` (5–2000), `restaurantLocation` (2–150), `restaurantCity` (2–100), `restaurantImage`, `restaurantContact`, `restaurantPhone`. Returns `{ restaurant, user }`. |
| `GET` | `/api/restaurants` | Public | Public vendor/restaurant list with approved item counts. |
| `GET` | `/api/restaurants/:vendorId` | Public | Restaurant profile + approved, available menu items; hides vendor email/private fields. |

### Menu Items – `/api/menu-items`

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/menu-items` | Public | Only `status: "approved"` and `isAvailable: true`. Query: `page`, `limit` (default 9, max 50), `search`/`q`, `category`, `location`, `minPrice`, `maxPrice`, `sort` (`newest`, `price_asc`, `price_desc`). Returns `{ items, pagination, query }`. |
| `GET` | `/api/menu-items/featured` | Public | Featured/approved items for homepage; supports `limit`. |
| `GET` | `/api/menu-items/filters` | Public | Filter metadata/categories/locations/price range. |
| `GET` | `/api/menu-items/vendor/mine` | Vendor | Own items + pagination + summary: `{ totalItems, pending, approved, rejected, inactive, activeItems, limitUsed, maxItems, isPremium, subscriptionPlan }`. |
| `GET` | `/api/menu-items/vendor/:id` | Vendor (owner) | Own item regardless of review status. |
| `GET` | `/api/menu-items/:id` | Public | Detail for an approved and available item, with vendor/restaurant public info. |
| `POST` | `/api/menu-items` | Vendor | Create item. Always starts `status: "pending"`; client status is ignored. Requires `itemName`, `category` (one of allowed categories), `description`, `price`, `location`, at least one valid HTTP(S) image URL (max 6). |
| `PATCH` | `/api/menu-items/:id` | Vendor (owner) | Edit item. Editing an approved item resets status to `pending` for admin re-review. |
| `PATCH` | `/api/menu-items/:id/availability` | Vendor (owner) | Body `{ isAvailable: boolean }`. |
| `DELETE` | `/api/menu-items/:id` | Vendor (owner) | Delete own item. |

**Menu statuses:** `pending`, `approved`, `rejected`, `inactive`. New items are `pending`; approved edits return to `pending`; only approved+available items are public.

**Free plan limit:** A Free vendor may have at most **3** items with status `pending` or `approved` (pending submissions reserve slots; rejected/inactive do not count). The backend enforces this. **Premium** (lifetime one-time purchase) removes the limit, shows a Premium badge, and gets featured placement.

### Orders – `/api/orders`

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/orders` | Customer | Body `{ itemId, deliveryDate, deliveryAddress, message? }`. Item must be approved+available. Prices/name/images are snapshotted from the database; no Stripe payment is involved. Returns `{ order }`. |
| `GET` | `/api/orders/my` | Customer | Own orders with pagination/stats. Query includes `page`, `limit`, `status`, `search`. |
| `GET` | `/api/orders/my/:id` | Customer (owner) | Own order detail. |
| `PATCH` | `/api/orders/my/:id/cancel` | Customer (owner) | Only while order is `pending`. |
| `GET` | `/api/orders/vendor` | Vendor | Orders containing own menu items, with pagination/stats/filtering. |
| `GET` | `/api/orders/vendor/:id` | Vendor (owner item) | Order detail for own item. |
| `PATCH` | `/api/orders/vendor/:id/accept` | Vendor (owner item) | Only from `pending` to `accepted`. |
| `PATCH` | `/api/orders/vendor/:id/reject` | Vendor (owner item) | Only from `pending` to `rejected`. |
| `GET` | `/api/orders/stats` | Authenticated | Role-scoped order stats. |
| `GET` | `/api/orders/admin` | Admin | All orders with filters/pagination/stats. |
| `GET` | `/api/orders/admin/:id` | Admin | Any order detail. |

**Order statuses:** `pending`, `accepted`, `rejected`, `cancelled`. Customers may only view/cancel their own pending orders. Vendors may only act on orders for their own menu items while pending. Prices and snapshots come from the database, never from client totals. Food orders never use Stripe.

### Upload – `/api/upload`

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/upload/image` | Public (multipart) | Field name `image`. Allows JPEG/JPG/PNG/WEBP/GIF up to 5 MB; MIME and size are validated server-side by Multer before upload. Server sends the file to ImgBB using `IMGBB_API_KEY` and returns `{ url, displayUrl, thumbUrl, deleteUrl, width, height, size, mimeType, maxAllowedBytes }`. Public so signup avatars work before an account exists. |

### Stripe Premium – `/api/stripe`

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/stripe/create-checkout-session` | Vendor | Creates a Stripe Checkout Session with `mode: "payment"`, quantity `1`, the authenticated user's email, `STRIPE_PRICE_ID`, metadata (`userId`, `email`, `plan: "premium"`), and `client_reference_id`. Blocks vendors who are already Premium. Returns `{ sessionId, url, mode, amount, currency }`. |
| `POST` | `/api/stripe/verify-payment` | Vendor | Body `{ sessionId }`. Retrieves the session from Stripe server-side (never trusts the client), verifies ownership, metadata, paid status, Price ID, quantity, amount, and currency using the configured Premium Price. On success atomically activates lifetime Premium (`subscriptionPlan: "premium"`, `isPremium`, `premiumSince`) and stores a unique verified transaction record. Idempotent for retries and concurrent verification. Returns `{ premium, alreadyVerified, message, user, transaction }`. |
| `GET` | `/api/stripe/status` | Vendor | Plan/usage summary: `{ isPremium, subscriptionPlan, premiumSince, limitUsed, activeItems, maxItems, remaining, transactions, ... }`. Optional `?session_id=` includes a non-mutating `session` summary. |
| `GET` | `/api/stripe/transactions` | Admin | Query `page`, `limit`, `status` (`verified`, `pending`, `failed`), `vendorId`, `search`. Returns `{ transactions, pagination, summary }`; amounts are in cents and summary is `{ totalTransactions, verifiedTransactions, totalAmount, currency: "usd" }`. |

**Premium is a lifetime one-time purchase**, not a recurring subscription. Amounts are stored in cents. Only server-verified paid sessions create verified transactions.

**No webhooks:** There is no Stripe webhook route or webhook code. The frontend sends the returning Checkout Session ID (from Stripe's success redirect) to `POST /api/stripe/verify-payment`, which retrieves and verifies it directly from Stripe. Success/cancel URLs are built from `CLIENT_URL`; success includes `session_id`.

**Duplicate protection:** Unique indexes on `stripeSessionId` and sparse unique `stripePaymentIntentId` plus atomic vendor activation prevent duplicate Premium purchases from retries/races.

### Dashboards

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/dashboard/customer` | Customer | `{ stats, orderStats, recentOrders, chart }` scoped to the customer. |
| `GET` | `/api/dashboard/vendor` | Vendor | `{ stats, menuStats, orderStats, subscription, recentOrders, recentItems, charts: { menuStatus, orderStatus }, user }` scoped to the vendor. |

### Admin – `/api/admin` (all routes require `admin` role)

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/admin/users` | Query `role`, `premium`, `blocked`, `search`, `page`, `limit`. Returns `{ users, pagination, summary: { totalUsers, vendors, customers, admins, premiumVendors } }`. |
| `GET` | `/api/admin/vendors` | Vendor-filtered variant of the users list. |
| `GET` | `/api/admin/customers` | Customer-filtered variant of the users list. |
| `GET` | `/api/admin/users/:id` | `{ user, menuStats?, orderStats?, paymentSummary?, recentTransactions? }`. |
| `PATCH` | `/api/admin/users/:id/block` | Blocks non-admin user; returns `{ user, message }`. Admin accounts cannot be blocked/self-blocked. |
| `PATCH` | `/api/admin/users/:id/unblock` | Unblocks user; returns `{ user, message }`. |
| `GET` | `/api/admin/menu-items` | Query `status`, `category`, `vendorId`, `search`, `page`, `limit`. Returns `{ items, pagination, summary }`. |
| `GET` | `/api/admin/menu-items/:id` | `{ item }`. |
| `PATCH` | `/api/admin/menu-items/:id/approve` | Approve pending item (body `{}` or `{ reason? }`); returns `{ item, message }`. |
| `PATCH` | `/api/admin/menu-items/:id/reject` | Body `{ reason? }`; returns `{ item, message }`. |
| `PATCH` | `/api/admin/menu-items/:id/status` | Body `{ status, reason? }` where status is `pending`, `approved`, `rejected`, or `inactive`. |
| `DELETE` | `/api/admin/menu-items/:id` | Delete item; returns `{ id, deleted: true }`. |
| `GET` | `/api/admin/stats` | `{ users, menuItems, orders, transactions, charts: { usersByRole, menuByCategory, menuByStatus, ordersByStatus, monthlyOrders }, recentOrders, recentTransactions }`. |

Unknown routes return a JSON `404` through the error handlers.

## Stripe and ImgBB Flows

### Premium Checkout (no webhooks)

1. Vendor clicks Upgrade; frontend calls `POST /api/stripe/create-checkout-session` with session cookies.
2. Backend authenticates the vendor, blocks already-Premium accounts, retrieves `STRIPE_PRICE_ID` from Stripe, verifies it is active and one-time, and creates a Checkout Session (`mode: "payment"`, qty 1, customer email, metadata, `client_reference_id`).
3. Vendor pays on Stripe-hosted Checkout. Stripe redirects back to `${CLIENT_URL}/payment/success?session_id=...` (or `/payment/cancel` on cancel).
4. For authenticated vendors, the success page calls `POST /api/stripe/verify-payment`. The server retrieves the session with the Stripe secret key and validates ownership, metadata, `payment_status === "paid"`, Price ID, quantity, amount, and currency.
5. On success the server atomically activates lifetime Premium on the vendor and inserts one unique verified transaction record (idempotent on repeat calls). No webhook endpoint exists.

### ImgBB Upload

1. Browser sends `multipart/form-data` with field `image` to Express `POST /api/upload/image` (signup avatar, profile photo, restaurant cover, or menu images).
2. Multer validates allowed MIME types and 5 MB maximum size in memory.
3. Express sends the file to ImgBB using server-only `IMGBB_API_KEY` and returns hosted URLs.
4. The frontend stores the returned URL through normal authenticated API payloads (avatar/name via `/api/users/me`, restaurant profile via `/api/restaurants/me`, menu item `images`). The API key is never sent to the browser.

## Deployment Notes

- Set `CLIENT_URL` to the deployed frontend origin(s), comma-separated and without trailing slashes.
- Set `BETTER_AUTH_URL` to the public HTTPS backend URL and ensure `BETTER_AUTH_SECRET` is strong.
- Set `NODE_ENV=production`; cross-site auth cookies become `secure` + `sameSite: "none"`, so serve both frontend and backend over HTTPS.
- Add `https://<backend-host>/api/auth/callback/google` to the Google OAuth client's authorized redirect URIs.
- Configure Stripe with a live/test one-time Premium Price and set `STRIPE_PRICE_ID` accordingly. Success/cancel URLs derive from the first `CLIENT_URL` origin.
- Keep `STRIPE_SECRET_KEY`, `IMGBB_API_KEY`, `BETTER_AUTH_SECRET`, and Google secrets only on the backend. Never expose them as `NEXT_PUBLIC_*`.
- Allow the backend server's IP in MongoDB Atlas (or network) and use a least-privilege database user.
- There is no webhook endpoint to register with Stripe by design.

## Testing and Verification

The integration suite is `tests/api.test.js`; it makes real HTTP requests against a running server and real configured MongoDB/ImgBB/Stripe test configuration. It creates uniquely prefixed records (`ph_test_*`) and removes test users, menu items, orders, and transactions at the end.

```bash
npm start            # in one terminal
npm test             # in another terminal
```

**Verified result:** `218/218 passed, 0 failed` (after the final backend code changes). Coverage includes Better Auth signup/signin/session behavior, password/role rules, Google login configuration presence, upload validation, restaurant profiles, menu CRUD, Free-plan limit, approval/edit-reset workflow, search/filter/sort/pagination, order ownership/status transitions, Stripe checkout-session creation and unpaid-session verification rejection/already-Premium guards/no webhook route, admin users/menu/stats, dashboards, and cleanup.

A headless Chrome browser verification was also run from the frontend against this running API using temporary `ph_e2e_*` accounts (since removed): role logins/logout, customer order creation, vendor order acceptance, customer timeline update, restaurant/settings saves, admin block/unblock, and transaction/user admin pages all succeeded with no console errors.

**Not verified end-to-end automatically:**

- Completing a real paid Stripe Checkout payment in a browser and observing the live Premium activation from that paid session. The server-side verification guards and unpaid rejection path are covered by tests, but actual card payment requires a human in Stripe Checkout.
- Completing Google OAuth consent in a browser; configuration/env wiring exists, but full Google consent flow depends on Google Cloud Console redirect URI setup and credentials.

## Manual Setup Checklist

1. Copy required values into `pizzaHub-back-end/.env` (never commit `.env`).
2. Configure MongoDB Atlas/network access; start the server and confirm `/api/health` reports `dbConnected: true`.
3. Add backend Google redirect URI `http://localhost:5001/api/auth/callback/google` for local development.
4. Promote an admin manually in MongoDB `users` collection with the `updateOne` command above.
5. Start the frontend with `NEXT_PUBLIC_SERVER_URL=http://localhost:5001` and `CLIENT_URL=http://localhost:3000` matching its origin.
6. To test a real Premium purchase, use Stripe test mode and a test card in Checkout; the success page will call `POST /api/stripe/verify-payment`.
