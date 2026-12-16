# PizzaHub Backend — Agent Notes

## Project overview

- Stack: Node.js, Express 5, MongoDB official driver, Better Auth JWT verification via `jose`.
- Module system: CommonJS (`"type": "commonjs"`).
- Entry point: `src/index.js`.
- Express app and route mounting: `src/app.js`.
- Route groups: `/api/auth`, `/api/categories`, `/api/menu`, `/api/vendor`, `/api/admin`, `/api/orders`.
- Collections are exposed through `src/config/collections.js`: `users`, `menuItems`, `orders`, `transactions`.
- Authentication verifies the Better Auth JWT, then re-checks the current account role and blocked status from MongoDB.

## Commands

```bash
npm run dev
npm start
npm test
find src tests -name "*.js" -exec node --check {} \;
```

`npm test` runs every file matching `tests/*.test.js`.

## Conventions

- Do not read or expose `.env`, `.env.*`, API keys, or secrets.
- Do not modify Better Auth configuration.
- Do not commit or push unless explicitly asked.
- Ownership checks belong in the database query (for example `vendorId`), so another vendor receives `404`.
- Controllers that resolve a vendor re-check the database role and `isBlocked` state; do not trust the JWT alone.
- Tests use in-memory collection fakes and `require.cache` stubs. They must not connect to MongoDB or make network calls.
- Keep existing response shapes and status codes stable unless the task requires a change.

## Latest work — Stripe vendor subscriptions

Date: 2026-12-14

Backend-only Stripe integration for vendor Premium subscriptions. No frontend, billing portal, or admin transaction UI exists yet, and payments are **not** live: no Stripe account, price, or webhook endpoint has been configured in this repository.

### Changed files

- `src/config/clientOrigins.js` (new) — one allowlist of browser origins shared by CORS and Checkout redirects.
- `src/services/stripe.service.js` (new) — lazy Stripe client, server-configured price, redirect allowlist, signature verification, customer + Checkout Session helpers.
- `src/services/stripeWebhook.service.js` (new) — event handling, vendor resolution, subscription field writes, transaction recording.
- `src/controllers/vendorSubscription.controller.js` (new) — `GET /api/vendor/subscription` and `POST /api/vendor/subscription/checkout`.
- `src/controllers/stripeWebhook.controller.js` (new) — `POST /api/webhooks/stripe`.
- `src/routes/stripeWebhook.routes.js` (new), `src/routes/vendor.routes.js` — route registration.
- `src/app.js` — mounts `express.raw({ type: "application/json" })` for `/api/webhooks/stripe` **before** `express.json()`; CORS now reads the shared origin allowlist.
- `tests/vendor-subscription.test.js` (new) — checkout, status, and webhook tests with a stubbed Stripe SDK.
- `package.json` / `package-lock.json` — added `stripe`.

### Endpoints

- `POST /api/vendor/subscription/checkout` — authenticated vendor. Re-checks role/blocked state, rejects a live subscription with `409`, reuses or creates the Stripe customer, and creates a subscription-mode Checkout Session with the server price. Responds `{ success, data: { sessionId, url } }` only.
- `GET /api/vendor/subscription` — authenticated vendor. Returns the effective entitlement (`plan`, `isPremium`, `activeItemLimit`, ...) plus normalized subscription fields. Stripe IDs are omitted.
- `POST /api/webhooks/stripe` — public, signature-verified with `STRIPE_WEBHOOK_SECRET`.

### Required environment variable names

- `STRIPE_SECRET_KEY` — Stripe API key (server only).
- `STRIPE_PRICE_ID` — the single server-configured Premium price.
- `STRIPE_WEBHOOK_SECRET` — signing secret for the webhook endpoint.
- `CLIENT_URL` — browser origin used to build Checkout success/cancel URLs.
- `STRIPE_SUCCESS_URL` / `STRIPE_CANCEL_URL` — optional full redirect URLs; must belong to an allowed client origin.
- `CLIENT_ALLOWED_ORIGINS` — optional comma-separated extra origins merged with the defaults.

Missing configuration makes the affected endpoint return `503` with a clear server log; it never falls back to a default price.

### Security rules implemented

- Price, amount, customer id, and subscription id are never read from a request body.
- Redirect URLs are built from server config and must match the shared origin allowlist.
- Webhooks are verified against the raw body before JSON parsing; invalid signatures return `400`.
- Vendors are resolved from stored `stripeCustomerId` / `stripeSubscriptionId` (or server-written Stripe metadata), never from email.
- A Checkout success redirect never grants Premium; only verified webhooks write `subscriptionPlan` / `subscriptionStatus` / `subscriptionExpiresAt`, and `getVendorEntitlements()` still gates access.
- Successful subscription payments are recorded in `transactions` once per Stripe invoice id; database failures return `500` so Stripe retries.
- No card data is stored.

### Webhook events handled

`checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`. Other events are acknowledged and ignored. Invoices without a subscription are ignored.

### Verification

- `npm test`: **86 tests passed, 0 failed**.
- `node --check` passed for every JavaScript file under `src/` and `tests/`.
- Manual local check: unsigned/invalid webhook requests return `400`; a correctly signed unhandled event returns `200`. No Stripe network calls were made.
- No linter is configured in this repository.

### Remaining tasks

- Configure a real Stripe account, price, and webhook endpoint (dashboard or CLI) and set the environment variables listed above.
- Add a unique index on `transactions.stripeInvoiceId` to close the concurrent duplicate-delivery race (the current check-then-insert is idempotent for sequential duplicates only).
- Two simultaneous checkout requests can still create two sessions; add an idempotency key or short-lived lock if that matters.
- Billing Portal (self-service cancel/resume), admin transaction UI, and the frontend upgrade flow are not implemented.
- Existing vendor documents were not migrated or backfilled; missing subscription fields safely resolve to Free.
- The Free-limit count-then-write race remains because no transaction or atomic reservation is used.
- Vendors downgraded while holding more than 3 active items keep those items active, but cannot create or reactivate items until below the limit.

## Previous work — vendor subscription entitlements

Date: 2026-12-14

Implemented the foundational vendor subscription state and centralized entitlement logic.

### Changed files

- `src/services/subscription.service.js` (new) — centralized subscription and entitlement rules.
- `src/controllers/vendorMenu.controller.js` — uses `getVendorEntitlements()` for menu creation and reactivation; removed duplicated Premium checks.
- `tests/subscription.service.test.js` (new) — entitlement unit tests.
- `tests/vendor-menu-entitlements.test.js` (new) — vendor menu controller integration tests.
- `package.json` — the `test` script now runs all files in `tests/`.

### Entitlement rules

- Free vendors: maximum of **3 active menu items**.
- Premium vendors: unlimited active items only when all of these are true:
  - `subscriptionPlan` is `"premium"`.
  - `subscriptionStatus` is `"active"` or `"trialing"`.
  - `subscriptionExpiresAt` is a valid expiry date in the future.
- Missing, invalid, expired, cancelled (`canceled`), unpaid, incomplete, or unknown states fall back to Free.
- `cancelAtPeriodEnd` is informational and does not revoke Premium before expiry.
- `getVendorEntitlements()` returns the effective plan, Premium flag, unlimited flag, active-item limit (`3` or `null` for unlimited), normalized status, and expiration.
- Convenience helpers: `isPremiumVendor`, `getActiveItemLimit`, `canAddActiveItem`, `getActiveItemLimitMessage`.

### Subscription field contract

`SUBSCRIPTION_FIELDS` in the service defines the canonical vendor document fields:

- `subscriptionPlan`
- `subscriptionStatus`
- `subscriptionExpiresAt`
- `stripeCustomerId`
- `stripeSubscriptionId`
- `stripePriceId`
- `cancelAtPeriodEnd`
- `lastPaymentAt`
- `updatedAt`

`createDefaultSubscriptionFields()` creates a consistent Free vendor shape, and `getSubscriptionSnapshot()` normalizes stored values. `subscriptionExpiresAt` accepts a `Date`, ISO string, or epoch milliseconds; invalid values fall back to Free.

### Verification

- `npm test`: **51 tests passed, 0 failed**.
- `node --check` passed for every JavaScript file under `src/` and `tests/`.
- Existing menu CRUD, ownership checks, ImgBB uploads, validation, and admin approval behavior are preserved.

### Known limitations and next steps

- Stripe SDK, Checkout, Billing Portal, and webhook handling are not implemented.
- Existing vendor documents were not migrated or backfilled; missing subscription fields safely resolve to Free.
- The Free-limit count-then-write race remains because no transaction or atomic reservation is used.
- Vendors downgraded while holding more than 3 active items keep those items active, but cannot create or reactivate items until below the limit.
- Future Stripe webhooks must be registered with `express.raw({ type: "application/json" })` before the global `express.json()` middleware and must verify the Stripe signature.
- Do not store card data. Store only Stripe customer/subscription identifiers and subscription state.
