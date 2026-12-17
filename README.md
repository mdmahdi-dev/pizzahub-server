# PizzaHub Backend

Backend API for the PizzaHub pizza ordering and delivery platform. It provides public menu browsing, customer ordering, vendor menu and order management, vendor Premium subscriptions through Stripe, and administrative moderation and reporting.

The API is built with Node.js, Express 5, the official MongoDB driver, and Better Auth JWT verification using `jose`. Authentication is delegated to Better Auth; this service verifies Better Auth-issued JWTs and enforces roles, account block status, and resource ownership against MongoDB.

## Table of Contents

- [Project Overview](#project-overview)
- [Key Features](#key-features)
- [Technology Stack](#technology-stack)
- [Project Structure](#project-structure)
- [Installation and Local Development](#installation-and-local-development)
- [Environment Variables](#environment-variables)
- [MongoDB Connection and Collections](#mongodb-connection-and-collections)
- [Authentication and Authorization Flow](#authentication-and-authorization-flow)
- [Vendor Plans and Menu Limits](#vendor-plans-and-menu-limits)
- [Stripe Checkout and Webhook Flow](#stripe-checkout-and-webhook-flow)
- [API Reference](#api-reference)
  - [General API Conventions](#general-api-conventions)
  - [System and Health](#system-and-health)
  - [Authentication](#authentication)
  - [Public Menu and Categories](#public-menu-and-categories)
  - [Customer Orders](#customer-orders)
  - [Vendor Menu Management](#vendor-menu-management)
  - [Vendor Order Management](#vendor-order-management)
  - [Vendor Subscriptions and Stripe](#vendor-subscriptions-and-stripe)
  - [Admin Menu Management](#admin-menu-management)
  - [Admin User Management](#admin-user-management)
  - [Admin Transactions](#admin-transactions)
- [Testing](#testing)
- [Deployment on Render](#deployment-on-render)
- [Security Notes](#security-notes)
- [Error Handling](#error-handling)

## Project Overview

PizzaHub Backend is an Express REST API backed by MongoDB. It does not implement registration or login itself. Clients authenticate through Better Auth, receive a JWT, and send it to this API as a Bearer token. Every protected request is verified with Better Auth's remote JWKS endpoint, and the account is checked in MongoDB on every request so blocking and role changes take effect immediately.

The application has four roles stored on user documents:

| Role | Purpose |
| --- | --- |
| `customer` | Browse the public menu and place, view, and cancel their own orders. |
| `vendor` | Manage their own menu items, handle orders placed with them, and manage a Premium subscription. |
| `admin` | Review menu items, manage user accounts, and view subscription transactions. |

## Key Features

- Public menu browsing with search, category, location, and price sorting filters.
- Category listing derived from approved and active menu items.
- Customer order placement with server-side menu, price, address, quantity, and delivery-date validation.
- Customer order history, order details, and pending-order cancellation.
- Vendor menu CRUD with ImgBB image uploads (JPG, PNG, WebP up to 5 MB).
- Vendor menu activation/deactivation with Free/Premium active-item limits.
- Vendor order listing, details, acceptance, and rejection with an optional rejection reason.
- Stripe Checkout for vendor Premium subscriptions using a server-configured price.
- Signature-verified Stripe webhooks for subscription state and invoice payment tracking.
- Idempotent subscription payment recording in the `transactions` collection.
- Admin menu approval/rejection workflow.
- Admin user listing, search, role filtering, detail view, blocking, and unblocking.
- Admin transaction listing with pagination, status filtering, and safe field projections.
- Account block status and admin role re-verified against MongoDB on protected requests.
- Ownership checks embedded in database queries so cross-account access returns `404`.

## Technology Stack

| Category | Technology |
| --- | --- |
| Runtime | Node.js, CommonJS (`"type": "commonjs"`) |
| Web framework | Express `^5.1.0` |
| Database driver | MongoDB official Node.js driver `^7.0.0` |
| Authentication | Better Auth JWTs verified with `jose` `^6.1.3` |
| Billing | Stripe Node.js SDK `^23.3.0` |
| File uploads | `multer` `^2.5.0` (in-memory storage) and ImgBB |
| CORS | `cors` `^2.8.5` |
| Environment loading | `dotenv` `^17.2.3` |
| Testing | Node.js built-in test runner (`node --test`) |

## Project Structure

```text
pizzahub-server/
├── scripts/
│   ├── promote-admin.js          # Promote an existing user account to admin
│   └── promote-vendor.js         # Promote an existing user account to vendor
├── src/
│   ├── app.js                    # Express app, CORS, middleware order, route mounts
│   ├── index.js                  # Environment loading, DB connection, server startup
│   ├── config/
│   │   ├── clientOrigins.js      # Shared browser-origin allowlist for CORS and Stripe redirects
│   │   ├── collections.js        # MongoDB collection accessors
│   │   └── db.js                 # MongoDB client connection helpers
│   ├── controllers/
│   │   ├── adminMenu.controller.js
│   │   ├── adminTransaction.controller.js
│   │   ├── adminUser.controller.js
│   │   ├── order.controller.js
│   │   ├── stripeWebhook.controller.js
│   │   ├── vendorMenu.controller.js
│   │   ├── vendorOrder.controller.js
│   │   └── vendorSubscription.controller.js
│   ├── middleware/
│   │   ├── admin.middleware.js   # Database-backed admin verification
│   │   ├── auth.middleware.js    # Bearer JWT verification and account checks
│   │   ├── role.middleware.js    # Role authorization
│   │   └── upload.middleware.js  # Multer image upload validation
│   ├── routes/
│   │   ├── admin.routes.js
│   │   ├── auth.routes.js
│   │   ├── category.routes.js
│   │   ├── menu.routes.js
│   │   ├── order.routes.js
│   │   ├── stripeWebhook.routes.js
│   │   └── vendor.routes.js
│   ├── services/
│   │   ├── stripe.service.js     # Lazy Stripe client, configuration, Checkout helpers
│   │   ├── stripeWebhook.service.js # Stripe event handlers and transaction recording
│   │   └── subscription.service.js  # Vendor subscription state and entitlement rules
│   └── utils/
│       └── imgbb.js              # ImgBB image upload helper
├── tests/
│   ├── admin-transactions.test.js
│   ├── admin-user-blocking.test.js
│   ├── subscription.service.test.js
│   ├── vendor-menu-entitlements.test.js
│   └── vendor-subscription.test.js
├── .gitignore
├── .env.example
├── package.json
└── package-lock.json
```

## Installation and Local Development

### Prerequisites

- Node.js and npm.
- A MongoDB deployment (local MongoDB or MongoDB Atlas).
- A Better Auth deployment that issues JWTs and exposes a JWKS endpoint at `BETTER_AUTH_URL/api/auth/jwks`.
- An ImgBB API key for menu image uploads.
- A Stripe account, Premium recurring price, and webhook endpoint if vendor subscriptions are needed.
- User documents in the `users` collection with matching `email` and `role` values. This backend does not create accounts or implement signup/login.

### Steps

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create a local environment file from the example and fill in safe local values:

   ```bash
   cp .env.example .env
   ```

   Never commit `.env` or real credentials. Use the variable reference in [Environment Variables](#environment-variables).

3. Make sure the local Better Auth service is running and its JWKS endpoint is reachable at `BETTER_AUTH_URL/api/auth/jwks`.

4. Start the development server with Node watch mode:

   ```bash
   npm run dev
   ```

   The development script runs `node --watch src/index.js`.

5. Start the server without watch mode:

   ```bash
   npm start
   ```

   The production script runs `node src/index.js`.

6. Verify the API is running:

   ```bash
   curl http://localhost:5000/api/health
   ```

The server connects to MongoDB before listening. If the database connection fails, the process logs an error and exits with code `1`. `MONGODB_URI` and `BETTER_AUTH_URL` are required at startup.

### Promoting User Accounts

After a user account exists in the `users` collection, use the scripts to assign a role:

```bash
node scripts/promote-admin.js "user@example.com"
node scripts/promote-vendor.js "user@example.com" "Pizza Shop Name"
```

- `promote-admin.js` changes an existing account's `role` to `admin`.
- `promote-vendor.js` refuses to change an admin account, then sets `role` to `vendor`, stores `businessName`, and sets `subscriptionPlan` to `free`.
- Both scripts require `MONGODB_URI` and use `DB_NAME` (default `pizzahub`).
- Both scripts support `USE_CUSTOM_DNS=true` to set DNS servers to `1.1.1.1` and `8.8.8.8`.

## Environment Variables

Values below are safe placeholder examples only. Never commit real credentials, API keys, tokens, or private keys.

| Variable | Required | Purpose | Safe example |
| --- | --- | --- | --- |
| `PORT` | No | HTTP port. Defaults to `5000`. Render provides this automatically. | `5000` |
| `DB_NAME` | No | MongoDB database name. Defaults to `pizzahub`. | `pizzahub` |
| `MONGODB_URI` | Yes | MongoDB connection string. Required at startup and by role scripts. | `mongodb+srv://<username>:<password>@<cluster-host>/<database>?retryWrites=true&w=majority` |
| `BETTER_AUTH_URL` | Yes | Better Auth base URL. Used as JWT issuer and audience and to build the JWKS URL `BETTER_AUTH_URL/api/auth/jwks`. | `http://localhost:3001` |
| `CLIENT_URL` | Yes for Stripe Checkout | Browser origin used to build default Checkout success/cancel URLs. Must be on the allowed client-origin list. | `http://localhost:3000` |
| `IMGBB_API_KEY` | Yes for image uploads | API key used by the ImgBB upload helper for vendor menu images. | `<your-imgbb-api-key>` |
| `STRIPE_SECRET_KEY` | Yes for billing | Server-side Stripe API key. Never sent to clients. | `<your-stripe-secret-key>` |
| `STRIPE_PRICE_ID` | Yes for billing | Server-configured Stripe recurring price ID for vendor Premium. The server never accepts a price from a request body. | `<your-stripe-premium-price-id>` |
| `STRIPE_WEBHOOK_SECRET` | Yes for webhooks | Signing secret used to verify `Stripe-Signature` on `/api/webhooks/stripe`. | `<your-stripe-webhook-signing-secret>` |
| `STRIPE_SUCCESS_URL` | No | Optional full Checkout success redirect URL. Must use an allowed client origin. Defaults to `CLIENT_URL/vendor/subscription?checkout=success` with Stripe's session ID placeholder appended. | `http://localhost:3000/vendor/subscription?checkout=success` |
| `STRIPE_CANCEL_URL` | No | Optional full Checkout cancel redirect URL. Must use an allowed client origin. Defaults to `CLIENT_URL/vendor/subscription?checkout=cancelled`. | `http://localhost:3000/vendor/subscription?checkout=cancelled` |
| `CLIENT_ALLOWED_ORIGINS` | No | Comma-separated extra browser origins merged with the built-in defaults for CORS and Stripe redirect validation. | `http://localhost:5173,https://your-frontend.example.com` |
| `USE_CUSTOM_DNS` | No | Set to `true` so the role-promotion scripts use DNS servers `1.1.1.1` and `8.8.8.8`. | `false` |

### Default Client Origins

The shared allowlist in `src/config/clientOrigins.js` always includes:

- `http://localhost:3000`
- `https://pizzahub-client-eight.vercel.app`

`CLIENT_ALLOWED_ORIGINS` adds extra origins to this list. Origins are normalized to their URL origin, and only `http:` and `https:` origins are accepted. The same allowlist controls CORS and Stripe Checkout redirect URLs.

### Billing Configuration Behavior

Stripe configuration is read lazily so the server can boot without billing configured. The vendor subscription status endpoint reports `billingConfigured: true` only when `STRIPE_SECRET_KEY` and `STRIPE_PRICE_ID` are present. Starting Checkout additionally requires `CLIENT_URL`, `STRIPE_WEBHOOK_SECRET` is required for webhook verification, and redirect URLs must be valid and on the allowlist. Missing or invalid configuration returns `503` for Checkout and `500` for webhook verification; the server never falls back to a default price.

## MongoDB Connection and Collections

`src/config/db.js` creates a single `MongoClient` with MongoDB stable API v1 (`strict: true`, `deprecationErrors: true`), connects, pings the `admin` database, and selects the `DB_NAME` database (default `pizzahub`). `getDB()` throws if the database is not connected.

Collections are accessed through `src/config/collections.js`:

| Collection | Accessor | Purpose |
| --- | --- | --- |
| `users` | `users` | User accounts, roles, block status, vendor business name, and vendor subscription state. |
| `menuItems` | `menuItems` | Vendor pizza/menu items and admin review state. |
| `orders` | `orders` | Customer orders and vendor order status transitions. |
| `transactions` | `transactions` | Recorded Stripe subscription payments. |

### Expected Document Shapes

Field names below reflect what this backend reads and writes. Additional fields may exist in MongoDB, but API responses use explicit projections where applicable.

#### `users`

| Field | Description |
| --- | --- |
| `_id` | MongoDB `ObjectId`. Used to identify customers, vendors, and admins. |
| `name`, `email` | Account identity fields. Email is matched against the verified JWT email. |
| `role` | `customer`, `vendor`, or `admin`. |
| `businessName` | Vendor display name; falls back to email for menu items when absent. |
| `isBlocked` | Boolean. Checked on every authenticated request and by controllers. |
| `blockedAt`, `blockedBy` | Block audit metadata; cleared on unblock. |
| `createdAt`, `updatedAt` | Timestamps. |
| `subscriptionPlan` | `free` or `premium`. Any other value is normalized to Free. |
| `subscriptionStatus` | Normalized subscription status; only `active` and `trialing` grant Premium. |
| `subscriptionExpiresAt` | Expiry date; Premium also requires a valid future date. |
| `stripeCustomerId`, `stripeSubscriptionId`, `stripePriceId` | Stripe linkage fields written by Checkout/webhooks. |
| `cancelAtPeriodEnd` | Informational flag from Stripe; does not revoke Premium before expiry. |
| `lastPaymentAt` | Last successful paid invoice date written by webhook processing. |

#### `menuItems`

| Field | Description |
| --- | --- |
| `_id` | MongoDB `ObjectId`. |
| `name`, `description`, `category`, `location` | Menu item details. |
| `price` | Positive numeric price. |
| `imageUrl` | ImgBB image URL. |
| `vendorId`, `vendorName` | Owning vendor ID as a string and vendor display name. |
| `status` | `pending`, `approved`, or `rejected`. Only approved items appear publicly. |
| `isActive` | Boolean. Only active items appear publicly and active items count toward the Free limit. |
| `reviewedBy`, `reviewedAt` | Admin review metadata; cleared when an updated item returns to review. |
| `createdAt`, `updatedAt` | Timestamps. |

#### `orders`

| Field | Description |
| --- | --- |
| `_id` | MongoDB `ObjectId`. |
| `customerId`, `customerName`, `customerEmail` | Customer snapshot and ownership key. |
| `vendorId`, `vendorName` | Vendor ownership key and snapshot. |
| `menuItemId`, `itemName`, `itemImage` | Ordered item snapshot. |
| `unitPrice`, `quantity`, `totalPrice` | Server-calculated pricing snapshot. |
| `deliveryAddress`, `deliveryDate`, `message` | Delivery details. `deliveryDate` is stored as a `Date`. |
| `status` | `pending`, `accepted`, `rejected`, or `cancelled`. |
| `acceptedAt`, `rejectedAt`, `rejectionReason`, `cancelledAt` | Transition metadata added when applicable. |
| `createdAt`, `updatedAt` | Timestamps. |

#### `transactions`

| Field | Description |
| --- | --- |
| `_id` | MongoDB `ObjectId`. |
| `type`, `provider` | `vendor_subscription` and `stripe`. |
| `description`, `status` | Description and payment status (`paid` for recorded subscription payments). |
| `vendorId`, `vendorName`, `vendorEmail` | Vendor snapshot. |
| `plan` | `premium`. |
| `amountPaid` | Integer amount in the currency's smallest unit from Stripe. |
| `currency`, `billingReason` | Invoice currency and billing reason. |
| `stripeCustomerId`, `stripeSubscriptionId`, `stripeInvoiceId`, `stripePaymentIntentId`, `stripePriceId`, `stripeEventId` | Stripe references stored for reconciliation. |
| `periodStart`, `periodEnd`, `paidAt` | Invoice billing period and payment timestamps. |
| `createdAt`, `updatedAt` | Timestamps. |

The webhook service lazily attempts to create a unique, sparse index on `transactions.stripeInvoiceId` to prevent duplicate payment records for the same Stripe invoice. Admin transaction responses omit several Stripe identifiers through a safe projection.

## Authentication and Authorization Flow

1. **Client obtains JWT from Better Auth.** The client signs in with Better Auth and receives a JWT. This backend does not implement registration, login, or password storage.
2. **Client sends Bearer token.** Protected requests include:

   ```http
   Authorization: Bearer <better-auth-jwt>
   ```

3. **Express verifies JWT using `jose`.** `src/middleware/auth.middleware.js` creates a remote JWKS client for `new URL("/api/auth/jwks", BETTER_AUTH_URL)` and verifies the token with:

   - `issuer: BETTER_AUTH_URL`
   - `audience: BETTER_AUTH_URL`
   - signature via the remote JWKS

   Missing bearer headers, empty tokens, invalid/expired tokens, or tokens with invalid claims return `401`.

4. **Payload validation.** The token must contain string `sub`, string `email`, and string `role` where `role` is one of `customer`, `vendor`, or `admin`.

5. **Database account and block check.** The middleware looks up the user by `email` in the `users` collection. Missing accounts return `401`; blocked accounts (`isBlocked === true`) return `403` immediately, even if the JWT was issued earlier. Database failures during this lookup return `500`.

6. **Role authorization.** `authorize(...roles)` checks `req.user.role` from the verified token and returns `403` if the role is not allowed. Routes then typically perform a second database check:

   - Customer and vendor controllers resolve the account by email and re-check current database `role` and `isBlocked`.
   - Admin routes use `requireAdmin`, which looks up the account by email and verifies `role === "admin"` and `isBlocked !== true`.

7. **Resource ownership validation.** Ownership conditions are included in MongoDB queries:

   - Customers query orders with `{ customerId: String(customer._id) }`.
   - Vendors query/update menu items and orders with `vendorId: String(vendor._id)`.
   - Orders/menu updates use atomic `findOneAndUpdate` filters including ownership and expected status.
   - Unauthorized access to another account's resource returns `404` rather than revealing that it exists.

8. **Admin safety checks.** Admins cannot block their own account, and the last active administrator cannot be blocked, including a concurrent double-block rollback guard.

### Common Authorization Statuses

| Status | Meaning |
| --- | --- |
| `401` | Missing/invalid/expired JWT, invalid claims, missing account, or missing authentication. |
| `403` | Valid token but blocked account, wrong role, unauthorized resource/action, or Free plan limit reached. |
| `404` | Resource not found or owned by another account (ownership is part of the query). |

## Vendor Plans and Menu Limits

Entitlement logic is centralized in `src/services/subscription.service.js`.

| Plan | Entitlement | Active menu item limit |
| --- | --- | --- |
| Free | Default for missing, invalid, expired, cancelled, unpaid, incomplete, past-due, or unknown subscription states. | Maximum **3** active menu items. |
| Premium | Requires `subscriptionPlan === "premium"` **and** `subscriptionStatus` is `active` or `trialing` **and** `subscriptionExpiresAt` is a valid future date. | Unlimited (`activeItemLimit: null`). |

Rules enforced by the menu controller:

- Creating a menu item counts the vendor's existing items with `isActive: true`. At or above the limit, creation returns `403` with an upgrade message.
- Reactivating an inactive item counts active items excluding the item being reactivated. At or above the limit, reactivation returns `403`.
- Deactivating an item is always allowed, even when the vendor is over the limit.
- Inactive items do not count toward the limit.
- `cancelAtPeriodEnd` is informational and does not revoke Premium before the expiry date.
- Vendors downgraded while holding more than 3 active items keep those items active, but cannot create or reactivate items until below the limit.
- Subscription fields are written only by verified Stripe webhooks, never by a Checkout success redirect or client request body.
- Existing vendor documents without subscription fields safely resolve to Free.

## Stripe Checkout and Webhook Flow

### Checkout Flow

1. Authenticated vendor calls `POST /api/vendor/subscription/checkout`.
2. The controller re-checks database role and block status, then rejects the request with `409` if the vendor already has Premium entitlements or a live subscription (`active`/`trialing` with a stored `stripeSubscriptionId`).
3. `assertCheckoutConfigured()` validates Stripe secret key, price ID, `CLIENT_URL`, and redirect URLs. Invalid or missing configuration returns `503`.
4. `ensureStripeCustomer()` reuses the stored `stripeCustomerId` if it still exists in Stripe, or creates a new customer with the vendor's email/name and server-written metadata `{ vendorId, plan: "premium" }`. The customer ID is saved on the vendor document.
5. A subscription-mode Checkout Session is created with:
   - the server-configured `STRIPE_PRICE_ID` and quantity `1`
   - the Stripe customer ID
   - server-built success and cancel URLs (with `{CHECKOUT_SESSION_ID}` appended to the success URL when absent)
   - `client_reference_id` and metadata containing the vendor ID and plan
6. The response contains only `{ sessionId, url }`. The client's request body is not read for price, amount, customer ID, or subscription ID.

A successful Checkout redirect does **not** grant Premium. `checkout.session.completed` only links Stripe identifiers and sets `subscriptionPlan: "premium"`; effective Premium access still requires subscription state with an eligible status and future expiry from verified webhooks.

### Webhook Verification

- `src/app.js` mounts `/api/webhooks/stripe` with `express.raw({ type: "application/json", limit: "1mb" })` **before** the global `express.json()` middleware so Stripe signature verification receives the exact raw bytes.
- `POST /api/webhooks/stripe` is public but requires a valid `Stripe-Signature` header.
- `stripe.webhooks.constructEvent(payload, signature, STRIPE_WEBHOOK_SECRET)` verifies the signature.
- Invalid/missing signatures or a non-Buffer body return `400`.
- Missing/invalid Stripe configuration during verification returns `500`.
- Handler database failures return `500` so Stripe retries delivery.
- Unknown event types and unknown vendors are acknowledged with `200` and `handled: false`.
- Vendors are resolved by stored `stripeCustomerId`, then stored `stripeSubscriptionId`, then server-written metadata `vendorId` (validated as an ObjectId and vendor role). Email is never used to resolve webhook vendors.

### Handled Stripe Events

| Event | Behavior |
| --- | --- |
| `checkout.session.completed` | Only for `mode: "subscription"`. Finds vendor, stores customer/subscription IDs, sets `subscriptionPlan: "premium"`. Does not by itself grant entitlements without eligible status and future expiry. |
| `customer.subscription.created` | Updates plan, status, expiry from subscription period end, customer/subscription/price IDs, and `cancelAtPeriodEnd`. |
| `customer.subscription.updated` | Same update logic as created; `cancel_at_period_end` keeps Premium until expiry while status remains eligible. |
| `customer.subscription.deleted` | Marks subscription terminated: plan `free`, status `canceled`, clears `stripeSubscriptionId`, sets expiry to subscription period end, event creation time, or current time. |
| `invoice.paid` | Ignores non-subscription invoices. Updates plan, IDs, expiry, and `lastPaymentAt` (when paid with positive amount). Records one transaction per Stripe invoice ID when `amount_paid > 0`; `$0` invoices do not record a payment. Duplicate deliveries are idempotent. |
| `invoice.payment_failed` | Ignores non-subscription invoices. Sets status `past_due`, which is not an eligible Premium status, so entitlements fall back to Free until a successful payment/subscription update. |
| Other events | Acknowledged with `200` and ignored (`handled: false`). |

## API Reference

### General API Conventions

- Base URL locally: `http://localhost:5000`
- JSON request/response content type: `application/json`
- Exception: vendor menu create/update accepts `multipart/form-data` for image uploads.
- Successful responses use `{ "success": true, ... }`; errors use `{ "success": false, "message": "..." }`.
- List responses commonly include `results` (returned item count) and `data`.
- Paginated admin responses include `pagination: { page, limit, total, totalPages }`.
- MongoDB IDs are validated as 24-character hexadecimal strings and invalid IDs return `400`.
- `401` = authentication failure; `403` = forbidden/role/blocked/plan limit; `404` = not found or not owned; `409` = state conflict; `503` = missing Stripe configuration.

### System and Health

#### `GET /`

- **Authentication:** Public
- **Role:** None
- **Query/Body:** None
- **Response:** `200`

```json
{
  "success": true,
  "message": "PizzaHub API is running!"
}
```

#### `GET /api/health`

- **Authentication:** Public
- **Role:** None
- **Query/Body:** None
- **Response:** `200` with an ISO timestamp.

```json
{
  "success": true,
  "message": "PizzaHub server is healthy.",
  "timestamp": "2026-01-01T00:00:00.000Z"
}
```

### Authentication

#### `GET /api/auth/me`

- **Authentication:** Bearer JWT required
- **Role:** Any allowed role (`customer`, `vendor`, `admin`)
- **Query/Body:** None
- **Response:** `200`

```json
{
  "success": true,
  "message": "Authenticated successfully.",
  "data": {
    "user": {
      "id": "<jwt-subject>",
      "email": "user@example.com",
      "role": "customer"
    }
  }
}
```

- **Errors:** `401` for missing/invalid/expired token, invalid claims, or missing account; `403` for a blocked account; `500` if the account-status lookup fails.

### Public Menu and Categories

#### `GET /api/categories`

- **Authentication:** Public
- **Role:** None
- **Query/Body:** None
- **Response:** `200` with distinct sorted category names from menu items that are both `status: "approved"` and `isActive: true`.

```json
{
  "success": true,
  "data": ["Pizza", "Sides"]
}
```

- **Errors:** `500` if the query fails.

#### `GET /api/menu`

- **Authentication:** Public
- **Role:** None
- **Query parameters:**

| Parameter | Description |
| --- | --- |
| `search` | Case-insensitive regex match against `name`. |
| `category` | Exact `category` match. |
| `location` | Case-insensitive regex match against `location`. |
| `sort` | `price-asc` sorts by price ascending; `price-desc` sorts by price descending; default sorts by `createdAt` descending. |

- **Behavior:** Always filters to `status: "approved"` and `isActive: true`.
- **Response:** `200`

```json
{
  "success": true,
  "results": 1,
  "data": [
    {
      "_id": "<menu-item-object-id>",
      "name": "Margherita",
      "description": "Tomato, mozzarella, basil",
      "category": "Pizza",
      "location": "Downtown",
      "price": 12.99,
      "imageUrl": "https://example.invalid/image.jpg",
      "vendorId": "<vendor-object-id>",
      "vendorName": "Pizza Shop",
      "status": "approved",
      "isActive": true,
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

- **Errors:** `500` if the query fails.

#### `GET /api/menu/:id`

- **Authentication:** Public
- **Role:** None
- **Path parameters:** `id` must be a valid 24-character MongoDB ObjectId.
- **Query/Body:** None
- **Response:** `200` with `{ success: true, data: <menu item> }` only if the item is `approved` and `isActive: true`.
- **Errors:** `400` invalid menu item ID; `404` item not found or unavailable; `500` query failure.

### Customer Orders

All customer order routes require a valid Bearer JWT with role `customer`. Controllers also resolve the user by email and verify the database role is `customer` and the account is not blocked; missing account returns `404`, unauthorized/blocked returns `403`.

#### `POST /api/orders`

- **Authentication:** Bearer JWT required
- **Role:** `customer`
- **Body (`application/json`):**

| Field | Required | Validation |
| --- | --- | --- |
| `menuItemId` | Yes | Valid 24-character MongoDB ObjectId string. |
| `deliveryAddress` | Yes | Trimmed string between 5 and 300 characters. |
| `message` | No | Trimmed string, maximum 500 characters; defaults to `""`. |
| `quantity` | Yes | Number or numeric string; whole integer between 1 and 99. |
| `deliveryDate` | Yes | String in `YYYY-MM-DD` format, must be a real calendar date and not before today's date. |

- **Behavior:**
  - Looks up the menu item by ID with `status: "approved"` and `isActive: true`.
  - Rejects items without vendor information (`409`) or with a non-positive/non-finite price (`409`).
  - Rejects ordering the customer's own item (`403`).
  - Calculates `totalPrice` server-side as `unitPrice * quantity`, rounded to 2 decimals.
  - Inserts the order with `status: "pending"` and snapshots of customer, vendor, and item details.
- **Response:** `201`

```json
{
  "success": true,
  "message": "Order placed successfully. It is waiting for vendor confirmation.",
  "data": {
    "id": "<new-order-id>",
    "customerId": "<customer-id>",
    "customerName": "Customer Name",
    "customerEmail": "customer@example.com",
    "vendorId": "<vendor-id>",
    "vendorName": "Pizza Shop",
    "menuItemId": "<menu-item-id>",
    "itemName": "Margherita",
    "itemImage": "https://example.invalid/image.jpg",
    "unitPrice": 12.99,
    "quantity": 2,
    "totalPrice": 25.98,
    "deliveryAddress": "123 Example Street",
    "deliveryDate": "2026-01-02T00:00:00.000Z",
    "message": "Ring the bell",
    "status": "pending",
    "createdAt": "2026-01-01T00:00:00.000Z",
    "updatedAt": "2026-01-01T00:00:00.000Z"
  }
}
```

- **Errors:** `400` validation failures; `403` customer not authorized or ordering own item; `404` customer/menu item unavailable; `409` missing vendor or price unavailable; `500` insert/query failure.

#### `GET /api/orders`

- **Authentication:** Bearer JWT required
- **Role:** `customer`
- **Query/Body:** None
- **Behavior:** Returns only orders with `customerId: String(customer._id)`, sorted by `createdAt` descending.
- **Response:** `200` with `{ success: true, results, data: [orders] }`.
- **Errors:** `403`, `404`, `500`.

#### `GET /api/orders/:id`

- **Authentication:** Bearer JWT required
- **Role:** `customer`
- **Path parameters:** `id` valid ObjectId.
- **Query/Body:** None
- **Behavior:** Queries `{ _id: ObjectId(id), customerId: String(customer._id) }`.
- **Response:** `200` with `{ success: true, data: <order> }`.
- **Errors:** `400` invalid order ID; `403`/`404` account or ownership failure; `404` order not found; `500`.

#### `PATCH /api/orders/:id/cancel`

- **Authentication:** Bearer JWT required
- **Role:** `customer`
- **Path parameters:** `id` valid ObjectId.
- **Body:** None required.
- **Behavior:** Atomically updates only an order matching `{ _id, customerId, status: "pending" }` to `status: "cancelled"` with `cancelledAt` and `updatedAt`.
- **Response:** `200`

```json
{
  "success": true,
  "message": "Order cancelled successfully.",
  "data": {
    "_id": "<order-id>",
    "status": "cancelled",
    "cancelledAt": "2026-01-01T00:00:00.000Z"
  }
}
```

- **Errors:** `400` invalid order ID; `403`/`404` account or ownership failure; `404` order not found; `409` order exists but is not pending; `500`.

### Vendor Menu Management

All vendor menu routes require a Bearer JWT with role `vendor`. Controllers re-check the database account by email for `role === "vendor"` and `isBlocked !== true`. Missing account returns `404`; non-vendor or blocked returns `403`.

Upload routes accept `multipart/form-data` with a single `image` file field. Multer stores the file in memory with a 5 MB limit and accepts only `image/jpeg`, `image/png`, and `image/webp`. Invalid file type or size returns `400`.

#### `GET /api/vendor/menu`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Query/Body:** None
- **Behavior:** Returns only menu items with `vendorId: String(vendor._id)`, sorted by `createdAt` descending. Includes pending, approved, rejected, active, and inactive items.
- **Response:** `200` with `{ success: true, results, data: [items] }`.
- **Errors:** `403`, `404`, `500`.

#### `POST /api/vendor/menu`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Content-Type:** `multipart/form-data`
- **Form fields:**

| Field | Required | Validation |
| --- | --- | --- |
| `name` | Yes | Non-empty trimmed string, maximum 100 characters. |
| `description` | Yes | Non-empty trimmed string, maximum 1000 characters. |
| `category` | Yes | Non-empty trimmed string, maximum 50 characters. |
| `location` | Yes | Non-empty trimmed string, maximum 100 characters. |
| `price` | Yes | Finite number greater than 0. |
| `image` | Yes | Single JPG, PNG, or WebP file, maximum 5 MB. |

- **Behavior:**
  - Enforces the vendor's active-item limit (Free: 3 active items).
  - Uploads the image to ImgBB and stores the returned URL.
  - Creates the item with `status: "pending"`, `isActive: true`, and `vendorName` set to `businessName` or email.
- **Response:** `201` with `{ success: true, message: "Menu item created successfully. It is waiting for admin approval.", data: { id, ...newMenuItem } }`.
- **Errors:** `400` missing/invalid fields, invalid image, or upload validation failure; `403` non-vendor, blocked, or active-item limit reached; `404` vendor account missing; `500` upload or database failure.

#### `PUT /api/vendor/menu/:id`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Path parameters:** `id` valid ObjectId owned by the vendor.
- **Content-Type:** `multipart/form-data`
- **Form fields:** Same required `name`, `description`, `category`, `location`, and `price` validation as create. `image` is optional; if supplied, it must pass the same image rules and replaces `imageUrl`.
- **Behavior:**
  - Ownership is part of the lookup; another vendor's item returns `404`.
  - If any public content changes (name, description, category, location, price, or replacement image) on an `approved` or `rejected` item, status resets to `pending` and `reviewedBy`/`reviewedAt` are removed.
  - If nothing public changes, the current status is preserved.
- **Response:** `200` with `{ success: true, message, data: <updated item> }`. The message indicates the item is waiting for admin approval when review was triggered.
- **Errors:** `400` invalid ID, fields, price, or image; `403` non-vendor/blocked; `404` item not found/not owned or account missing; `500`.

#### `DELETE /api/vendor/menu/:id`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Path parameters:** `id` valid ObjectId.
- **Query/Body:** None
- **Behavior:** Deletes only `{ _id, vendorId: String(vendor._id) }`.
- **Response:** `200` with `{ success: true, message: "Menu item deleted successfully.", data: { id } }`.
- **Errors:** `400` invalid ID; `403` non-vendor/blocked; `404` item not found/not owned or account missing; `500`.

#### `PATCH /api/vendor/menu/:id/status`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Path parameters:** `id` valid ObjectId.
- **Body (`application/json`):**

```json
{
  "isActive": true
}
```

- **Validation:** `isActive` must be a boolean; otherwise `400`.
- **Behavior:**
  - Deactivating an already inactive item returns `200` with a no-op message.
  - Deactivating an active item always succeeds and preserves the item status.
  - Activating an already active item returns `200` with a no-op message.
  - Activating an inactive item enforces the vendor active-item limit, excluding the current item from the count.
- **Response:** `200` with `{ success: true, message, data: <item> }`.
- **Errors:** `400` invalid ID or `isActive`; `403` non-vendor/blocked or limit reached; `404` item not found/not owned or account missing; `500`.

### Vendor Order Management

All vendor order routes require a Bearer JWT with role `vendor`. Controllers re-check the database vendor role and block status; missing account returns `404`, non-vendor/blocked returns `403`.

#### `GET /api/vendor/orders`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Query parameters:**

| Parameter | Description |
| --- | --- |
| `status` | Optional. One of `pending`, `accepted`, `rejected`, `cancelled`, `all`. Case-insensitive and trimmed. Defaults to `all`. |

- **Behavior:** Returns only orders with `vendorId: String(vendor._id)`, optionally filtered by status, sorted by `createdAt` descending.
- **Response:** `200` with `{ success: true, results, data: [orders] }`.
- **Errors:** `400` invalid status filter; `403`/`404` vendor account issue; `500`.

#### `GET /api/vendor/orders/:id`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Path parameters:** `id` valid ObjectId.
- **Query/Body:** None
- **Behavior:** Queries `{ _id: ObjectId(id), vendorId: String(vendor._id) }`.
- **Response:** `200` with `{ success: true, data: <order> }`.
- **Errors:** `400` invalid order ID; `403`/`404` vendor account issue; `404` order not found/not owned; `500`.

#### `PATCH /api/vendor/orders/:id/accept`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Path parameters:** `id` valid ObjectId.
- **Body:** None required.
- **Behavior:** Atomically updates only an order matching `{ _id, vendorId, status: "pending" }` to `status: "accepted"` with `acceptedAt` and `updatedAt`.
- **Response:** `200` with `{ success: true, message: "Order accepted successfully.", data: <order> }`.
- **Errors:** `400` invalid order ID; `403`/`404` vendor account issue; `404` order not found/not owned; `409` order is not pending; `500`.

#### `PATCH /api/vendor/orders/:id/reject`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Path parameters:** `id` valid ObjectId.
- **Body (`application/json`, optional):**

```json
{
  "rejectionReason": "Out of delivery area"
}
```

- **Validation:** If present and not null, `rejectionReason` must be a string, trimmed, maximum 500 characters.
- **Behavior:** Atomically updates only a pending owned order to `status: "rejected"` with `rejectedAt` and `updatedAt`. Stores `rejectionReason` only when non-empty.
- **Response:** `200` with `{ success: true, message: "Order rejected successfully.", data: <order> }`.
- **Errors:** `400` invalid order ID or rejection reason; `403`/`404` vendor account issue; `404` order not found/not owned; `409` order is not pending; `500`.

### Vendor Subscriptions and Stripe

All vendor subscription routes require a Bearer JWT with role `vendor`. Controllers re-check the database account is a vendor and not blocked; missing account returns `404`, non-vendor or blocked returns `403`.

#### `GET /api/vendor/subscription`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Query/Body:** None
- **Behavior:** Returns the effective entitlement and a safe normalized subscription snapshot. Stripe IDs are intentionally omitted.
- **Response:** `200`

```json
{
  "success": true,
  "data": {
    "plan": "free",
    "isPremium": false,
    "isUnlimited": false,
    "activeItemLimit": 3,
    "subscriptionPlan": "free",
    "subscriptionStatus": "inactive",
    "subscriptionExpiresAt": null,
    "cancelAtPeriodEnd": false,
    "lastPaymentAt": null,
    "updatedAt": null,
    "billingConfigured": false
  }
}
```

- `plan` is the effective plan (`free` or `premium`).
- `activeItemLimit` is `3` for Free or `null` when unlimited.
- Date fields are ISO strings or `null`.
- `billingConfigured` reflects whether `STRIPE_SECRET_KEY` and `STRIPE_PRICE_ID` are present, not whether every Checkout/webhook setting is valid.
- **Errors:** `403` non-vendor/blocked; `404` account missing; `500`.

#### `POST /api/vendor/subscription/checkout`

- **Authentication:** Bearer JWT required
- **Role:** `vendor`
- **Body:** None required; any price, amount, customer, or subscription identifiers in the body are ignored.
- **Behavior:**
  - Rejects with `409` when the vendor has effective Premium entitlements or a live subscription (`active`/`trialing` with `stripeSubscriptionId`).
  - Validates Stripe configuration and redirect allowlist.
  - Reuses or creates the Stripe customer and stores `stripeCustomerId`.
  - Creates a subscription-mode Checkout Session with the server-configured price, metadata, and allowed redirect URLs.
- **Response:** `200`

```json
{
  "success": true,
  "data": {
    "sessionId": "<stripe-checkout-session-id>",
    "url": "https://checkout.stripe.com/..."
  }
}
```

- **Errors:** `403` non-vendor/blocked; `404` account missing; `409` existing live Premium subscription; `503` Stripe configuration missing/invalid; `500` Stripe/database failure.

#### `POST /api/webhooks/stripe`

- **Authentication:** Stripe webhook signature (`Stripe-Signature` header) using `STRIPE_WEBHOOK_SECRET`; no Bearer JWT.
- **Role:** Public endpoint protected by signature verification.
- **Body:** Raw request bytes parsed by `express.raw()` before `express.json()`. Must be the exact payload Stripe signed.
- **Responses:**
  - `200`:

    ```json
    {
      "success": true,
      "received": true,
      "handled": true
    }
    ```

    `handled` is `false` for ignored event types, non-subscription invoices, or unknown vendors.
  - `400` invalid/missing signature or non-Buffer payload:

    ```json
    {
      "success": false,
      "received": false,
      "message": "Invalid Stripe webhook signature."
    }
    ```

  - `500` verification configuration error or database processing failure:

    ```json
    {
      "success": false,
      "received": false,
      "message": "Stripe webhook processing failed."
    }
    ```

See [Stripe Checkout and Webhook Flow](#stripe-checkout-and-webhook-flow) for event handling details.

### Admin Menu Management

All admin routes require a valid Bearer JWT with role `admin`, then pass through `requireAdmin`, which looks up the user by email in MongoDB and verifies the account still has `role === "admin"` and is not blocked. The admin context is attached as `req.admin = { id, email, role }`.

#### `GET /api/admin/menu`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Query parameters:**

| Parameter | Description |
| --- | --- |
| `status` | Optional. One of `pending`, `approved`, `rejected`, `all`. Case-insensitive and trimmed. Defaults to `pending`. `all` returns every status. |

- **Behavior:** Returns matching menu items sorted by `createdAt` descending.
- **Response:** `200` with `{ success: true, results, data: [items] }`.
- **Errors:** `400` invalid status filter; `401`/`403` authentication/admin check; `500`.

#### `PATCH /api/admin/menu/:id/approve`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Path parameters:** `id` valid ObjectId.
- **Body:** None required.
- **Behavior:** Updates the item to `status: "approved"`, sets `updatedAt`, `reviewedBy: req.user.email`, and `reviewedAt`.
- **Response:** `200` with `{ success: true, message: "Menu item approved successfully.", data: <item> }`.
- **Errors:** `400` invalid ID; `404` not found; `401`/`403` auth/admin failure; `500`.

#### `PATCH /api/admin/menu/:id/reject`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Path parameters:** `id` valid ObjectId.
- **Body:** None required.
- **Behavior:** Updates the item to `status: "rejected"` with the same review metadata.
- **Response:** `200` with `{ success: true, message: "Menu item rejected successfully.", data: <item> }`.
- **Errors:** `400` invalid ID; `404` not found; `401`/`403` auth/admin failure; `500`.

### Admin User Management

All admin user routes require `authenticate`, `authorize("admin")`, and `requireAdmin` as described above. Responses use a safe user projection and omit sensitive internal fields.

Safe user fields returned: `id`, `name`, `email`, `role`, `businessName`, `subscriptionPlan`, `subscriptionExpiresAt`, `isBlocked`, `blockedAt`, `blockedBy`, `createdAt`.

#### `GET /api/admin/users`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Query parameters:**

| Parameter | Default | Validation / Behavior |
| --- | --- | --- |
| `page` | `1` | Whole number between `1` and `1,000,000`. |
| `limit` | `20` | Whole number between `1` and `100`. |
| `search` | None | Optional string, trimmed, maximum 100 characters. Escaped case-insensitive regex match against `name` or `email`. |
| `role` | None | Optional `customer`, `vendor`, or `admin` (case-insensitive). |

- **Behavior:** Returns users sorted by `createdAt` descending with pagination metadata.
- **Response:** `200`

```json
{
  "success": true,
  "results": 1,
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 1,
    "totalPages": 1
  },
  "data": [
    {
      "id": "<user-object-id>",
      "name": "User Name",
      "email": "user@example.com",
      "role": "customer",
      "businessName": null,
      "subscriptionPlan": "free",
      "subscriptionExpiresAt": null,
      "isBlocked": false,
      "blockedAt": null,
      "blockedBy": null,
      "createdAt": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

- **Errors:** `400` invalid pagination, search, or role filter; `401`/`403` auth/admin failure; `500`.

#### `GET /api/admin/users/:id`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Path parameters:** `id` valid ObjectId.
- **Query/Body:** None
- **Response:** `200` with `{ success: true, data: <safe user> }`.
- **Errors:** `400` invalid user ID; `404` user not found; `401`/`403` auth/admin failure; `500`.

#### `PATCH /api/admin/users/:id/block`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Path parameters:** `id` valid ObjectId.
- **Body:** None required.
- **Behavior:**
  - Prevents an admin from blocking themselves (`403`).
  - Missing target returns `404`.
  - Already blocked target returns `200` with `"User is already blocked."` and no audit changes.
  - Refuses to block the last active administrator (`409`), including a concurrent double-block rollback guard.
  - Sets `isBlocked: true`, `blockedAt`, `blockedBy: req.admin.id`, and `updatedAt`.
- **Response:** `200` with `{ success: true, message: "User blocked successfully.", data: <safe user> }`.
- **Errors:** `400` invalid user ID; `401` missing admin context; `403` self-block; `404` target missing; `409` last active admin; `500`.

#### `PATCH /api/admin/users/:id/unblock`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Path parameters:** `id` valid ObjectId.
- **Body:** None required.
- **Behavior:**
  - Missing target returns `404`.
  - If already unblocked with no block metadata, returns `200` with `"User is already unblocked."`.
  - Sets `isBlocked: false` and `updatedAt`, and removes `blockedAt` and `blockedBy`.
- **Response:** `200` with `{ success: true, message: "User unblocked successfully.", data: <safe user> }`.
- **Errors:** `400` invalid user ID; `401` missing admin context; `404` target missing; `500`.

### Admin Transactions

All admin transaction routes pass through the same admin authentication and database verification middleware.

#### `GET /api/admin/transactions`

- **Authentication:** Bearer JWT required
- **Role:** `admin`
- **Query parameters:**

| Parameter | Default | Validation / Behavior |
| --- | --- | --- |
| `page` | `1` | Whole number between `1` and `1,000,000`. |
| `limit` | `20` | Whole number between `1` and `100`. |
| `status` | None | Optional case-insensitive status filter. Empty string or `all` means no status filter. Allowed: `paid`, `pending`, `failed`, `refunded`, `cancelled`, `canceled`, `unpaid`, `incomplete`, `open`, `draft`, `void`, `uncollectible`, `past_due`. |

- **Behavior:** Counts and lists transactions sorted by `createdAt` descending with pagination. Only a safe projection is read from MongoDB; sensitive Stripe identifiers such as customer, subscription, payment intent, price, and event IDs are excluded.
- **Response:** `200`

```json
{
  "success": true,
  "results": 1,
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 1,
    "totalPages": 1
  },
  "data": [
    {
      "id": "<transaction-object-id>",
      "type": "vendor_subscription",
      "provider": "stripe",
      "description": "Vendor Premium subscription payment",
      "status": "paid",
      "vendorId": "<vendor-object-id>",
      "vendorName": "Pizza Shop",
      "vendorEmail": "vendor@example.com",
      "plan": "premium",
      "amount": 999,
      "amountPaid": 999,
      "currency": "usd",
      "billingReason": "subscription_cycle",
      "invoiceId": "<stripe-invoice-id>",
      "periodStart": "2026-01-01T00:00:00.000Z",
      "periodEnd": "2026-02-01T00:00:00.000Z",
      "paidAt": "2026-01-01T00:00:00.000Z",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

`amount` and `amountPaid` are numeric values from `amountPaid` (Stripe reports these as integer amounts in the currency's smallest unit). The response maps missing values to `null`, empty strings, or `0` as appropriate.

- **Errors:** `400` invalid pagination or status filter; `401`/`403` auth/admin failure; `500`.

## Testing

The test script uses Node.js's built-in test runner and runs every `tests/*.test.js` file:

```bash
npm test
```

The suite uses in-memory collection fakes and `require.cache` stubs. Tests do not connect to MongoDB or make network calls.

Current test files:

- `tests/admin-transactions.test.js` — admin transaction access, pagination, filtering, and safe projection.
- `tests/admin-user-blocking.test.js` — blocking/unblocking rules, last-admin protection, block metadata, authentication block checks, and admin re-verification.
- `tests/subscription.service.test.js` — Free/Premium entitlement rules, normalisation, expiry handling, and subscription field contract.
- `tests/vendor-menu-entitlements.test.js` — menu creation and reactivation limits for Free, Premium, expired, and invalid subscription states.
- `tests/vendor-subscription.test.js` — vendor subscription endpoints, Stripe Checkout validation, webhook signature rejection, event handling, transaction idempotency, and retryable failures.

Optional JavaScript syntax check for all source and test files:

```bash
find src tests -name "*.js" -exec node --check {} \;
```

Other package scripts:

```bash
npm run dev    # node --watch src/index.js
npm start      # node src/index.js
```

There is no configured lint script.

## Deployment on Render

1. Create a **Web Service** in Render pointing to this repository.
2. Use the repository root as the root directory.
3. Configure:
   - **Build command:** `npm install` (or `npm ci`)
   - **Start command:** `npm start`
   - **Health check path:** `/api/health`
4. Set environment variables in the Render dashboard. Do not commit real values. At minimum configure:
   - `MONGODB_URI`
   - `DB_NAME` (optional; defaults to `pizzahub`)
   - `BETTER_AUTH_URL`
   - `CLIENT_URL`
   - `IMGBB_API_KEY`
   - Stripe variables if billing is enabled: `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`, `STRIPE_WEBHOOK_SECRET`, optional `STRIPE_SUCCESS_URL`, optional `STRIPE_CANCEL_URL`
   - `CLIENT_ALLOWED_ORIGINS` if the deployed frontend origin is not one of the built-in defaults
   - Render provides `PORT`; the app also defaults to `5000`
5. Make sure MongoDB Atlas/network access allows the Render service, and that Better Auth is reachable at `BETTER_AUTH_URL/api/auth/jwks`.
6. In Stripe, configure the webhook endpoint as:

   ```text
   https://<your-render-service>.onrender.com/api/webhooks/stripe
   ```

   Subscribe it to the handled events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, and `invoice.payment_failed`. Store Stripe's signing secret in `STRIPE_WEBHOOK_SECRET`.
7. Configure `STRIPE_SUCCESS_URL` and `STRIPE_CANCEL_URL` so their origins are in the allowed client-origin list, or rely on the defaults built from `CLIENT_URL`.
8. Verify deployment with `GET /api/health` and test an authenticated request against `GET /api/auth/me`.

## Security Notes

- **JWT verification:** Uses `jose` remote JWKS with issuer and audience tied to `BETTER_AUTH_URL`. Missing/invalid/expired tokens are rejected with `401`.
- **Database-backed account checks:** Account existence and `isBlocked` are checked on every authenticated request. Admin routes re-check the current database role; vendor/customer controllers also re-check role and block status. A role or block change applies immediately without waiting for token expiry.
- **Ownership in queries:** Customer order and vendor menu/order operations include ownership IDs in MongoDB queries, returning `404` for resources owned by another account.
- **No client-supplied billing values:** Stripe price, amount, customer ID, and subscription ID are never accepted from request bodies. Checkout uses server configuration and server-written metadata.
- **Redirect allowlist:** Stripe Checkout success/cancel URLs must use an origin allowed by the shared CORS allowlist and cannot contain embedded URL credentials. `CLIENT_URL` is validated the same way.
- **Raw webhook verification:** The Stripe webhook route is mounted with `express.raw()` before `express.json()`, and signatures are verified against the raw bytes. Invalid signatures return `400`.
- **Webhook vendor resolution:** Vendors are resolved from stored Stripe identifiers or server-written metadata, never from email. Premium access is derived only from webhook-written subscription state and checked by `getVendorEntitlements()`.
- **Idempotent payment recording:** Subscription payments are recorded once per Stripe invoice ID using a pre-insert lookup and a lazy unique sparse index on `transactions.stripeInvoiceId`. Duplicate key errors are treated as already recorded.
- **Safe projections:** Admin user and transaction endpoints use explicit projections and mapping, and vendor subscription responses omit Stripe IDs. Card data is never stored.
- **Upload restrictions:** Menu image uploads accept only JPG, PNG, and WebP, one file, maximum 5 MB, stored in memory before ImgBB upload.
- **Admin safety:** Admins cannot block themselves and the last active administrator cannot be blocked.
- **Regex escaping:** Admin user search escapes regex metacharacters before building a case-insensitive match.
- **CORS:** Browser origins are restricted to the shared allowlist with credentials enabled.
- **Validation:** MongoDB ObjectIds are validated before conversion; pagination is bounded; strings and prices have length/value checks; order transitions use atomic filters on expected status and ownership.

### Operational Notes and Limitations

- This repository has no rate-limiting or request-throttling middleware.
- The Free active-item limit uses a count followed by a write, not a database transaction, so concurrent create/reactivate requests could race.
- Concurrent Checkout requests by the same vendor could create more than one session; duplicate live subscriptions are rejected after the first recorded state, but no idempotency lock is implemented in the repository.
- The unique `transactions.stripeInvoiceId` index is ensured lazily and logs but does not fail startup if index creation is not possible. Existing databases may need the index created ahead of time for strict concurrent idempotency.
- There is no Billing Portal, cancel/resume endpoint, admin transaction update endpoint, or frontend upgrade flow in this repository.
- The application sets DNS servers to `1.1.1.1` and `8.8.8.8` at startup; promotion scripts only do so when `USE_CUSTOM_DNS=true`.
- Subscription fields on pre-existing vendor documents are not automatically backfilled; missing values resolve safely to Free.

## Error Handling

- Route handlers use `try/catch` blocks, log a server-side error message, and return JSON with `success: false` and a safe client message. Internal stack traces and credentials are not returned.
- Authentication errors return `401` for missing/invalid/expired tokens or missing accounts, `403` for blocked accounts, and `500` if MongoDB account verification fails.
- Authorization errors return `403` for wrong roles or forbidden actions.
- Ownership/not-found errors return `404` for missing resources and resources owned by another account.
- State conflicts return `409` (for example, cancelling a non-pending order, accepting/rejecting a non-pending order, duplicate Premium Checkout, or blocking the last active admin).
- Stripe configuration errors during Checkout return `503`. Stripe webhook signature errors return `400`; configuration or database processing errors return `500` so Stripe can retry delivery.
- Validation errors return `400` with descriptive messages for invalid IDs, fields, pagination, filters, uploads, and dates.
- The app defines no custom global error-handling middleware; individual controllers and middleware perform their own error handling and response formatting.
