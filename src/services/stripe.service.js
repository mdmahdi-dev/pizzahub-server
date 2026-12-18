/**
 * Stripe integration for vendor Premium subscriptions only.
 *
 * Configuration is read lazily from the environment so the API can boot
 * without billing configured. Any feature that needs Stripe throws a
 * descriptive StripeConfigurationError instead of silently using a bad
 * default. Nothing from a request body (price, amount, customer, or
 * subscription identifiers) is ever accepted by this module.
 *
 * Required environment variable names (values are never logged):
 *   STRIPE_SECRET_KEY      - server-side Stripe API key
 *   STRIPE_PRICE_ID        - server-configured Premium price
 *   STRIPE_WEBHOOK_SECRET  - signing secret for /api/webhooks/stripe
 *   CLIENT_URL             - browser origin used for Checkout redirects
 *   STRIPE_SUCCESS_URL     - optional full success redirect URL
 *   STRIPE_CANCEL_URL      - optional full cancellation redirect URL
 */

const Stripe = require("stripe");

const {
  getAllowedClientOrigins,
  isAllowedClientOrigin,
} = require("../config/clientOrigins");

const STRIPE_ENV = Object.freeze({
  SECRET_KEY: "STRIPE_SECRET_KEY",
  PRICE_ID: "STRIPE_PRICE_ID",
  WEBHOOK_SECRET: "STRIPE_WEBHOOK_SECRET",
  CLIENT_URL: "CLIENT_URL",
  SUCCESS_URL: "STRIPE_SUCCESS_URL",
  CANCEL_URL: "STRIPE_CANCEL_URL",
});

const CHECKOUT_REDIRECT_PATH = "/vendor/subscription";

const PREMIUM_METADATA_KEY = "vendorId";

class StripeConfigurationError extends Error {
  constructor(variable, detail) {
    super(
      `Stripe is not configured: ${variable} is missing or invalid${
        detail ? ` (${detail})` : ""
      }.`
    );

    this.name = "StripeConfigurationError";
    this.code = "STRIPE_NOT_CONFIGURED";
    this.variable = variable;
  }
}

class StripeSignatureError extends Error {
  constructor(message = "Invalid Stripe webhook signature.") {
    super(message);

    this.name = "StripeSignatureError";
    this.code = "STRIPE_INVALID_SIGNATURE";
  }
}

const readEnv = (name) => {
  const value = process.env[name];

  return typeof value === "string" ? value.trim() : "";
};

const requireEnv = (name) => {
  const value = readEnv(name);

  if (!value) {
    throw new StripeConfigurationError(name);
  }

  return value;
};

const isStripeConfigured = () =>
  Boolean(readEnv(STRIPE_ENV.SECRET_KEY) && readEnv(STRIPE_ENV.PRICE_ID));

const getStripePriceId = () => requireEnv(STRIPE_ENV.PRICE_ID);

// The client is cached per secret key so a configuration change (or a test
// isolating its environment) never reuses a stale client.
let cachedClient = null;
let cachedClientKey = "";

const getStripeClient = () => {
  const secretKey = requireEnv(STRIPE_ENV.SECRET_KEY);

  if (!cachedClient || cachedClientKey !== secretKey) {
    cachedClient = new Stripe(secretKey);
    cachedClientKey = secretKey;
  }

  return cachedClient;
};

/**
 * Accepts only absolute http(s) URLs without embedded credentials whose
 * origin is on the shared allowlist. Returns null when the URL is rejected.
 */
const parseAllowedRedirectUrl = (value) => {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  if (!isAllowedClientOrigin(value)) {
    return null;
  }

  try {
    const url = new URL(value.trim());

    if (url.username || url.password) {
      return null;
    }

    return url;
  } catch {
    return null;
  }
};

const getClientBaseUrl = () => {
  const configured = readEnv(STRIPE_ENV.CLIENT_URL);

  if (!configured) {
    throw new StripeConfigurationError(STRIPE_ENV.CLIENT_URL);
  }

  const url = parseAllowedRedirectUrl(configured);

  if (!url) {
    throw new StripeConfigurationError(
      STRIPE_ENV.CLIENT_URL,
      `allowed origins: ${getAllowedClientOrigins().join(", ")}`
    );
  }

  return url.origin;
};

const buildDefaultRedirectUrl = (outcome) => {
  const url = new URL(CHECKOUT_REDIRECT_PATH, getClientBaseUrl());

  url.searchParams.set("checkout", outcome);

  return url.toString();
};

// Stripe replaces the literal {CHECKOUT_SESSION_ID} placeholder. It must not
// be percent-encoded, so the query string is appended after URL building.
const appendCheckoutSessionId = (url) =>
  `${url}${url.includes("?") ? "&" : "?"}session_id={CHECKOUT_SESSION_ID}`;

const getCheckoutRedirectUrls = () => {
  const configuredSuccess = readEnv(STRIPE_ENV.SUCCESS_URL);
  const configuredCancel = readEnv(STRIPE_ENV.CANCEL_URL);

  let successUrl = configuredSuccess
    ? parseAllowedRedirectUrl(configuredSuccess)
    : buildDefaultRedirectUrl("success");

  const cancelUrl = configuredCancel
    ? parseAllowedRedirectUrl(configuredCancel)
    : buildDefaultRedirectUrl("cancelled");

  if (!successUrl) {
    throw new StripeConfigurationError(
      STRIPE_ENV.SUCCESS_URL,
      `allowed origins: ${getAllowedClientOrigins().join(", ")}`
    );
  }

  if (!cancelUrl) {
    throw new StripeConfigurationError(
      STRIPE_ENV.CANCEL_URL,
      `allowed origins: ${getAllowedClientOrigins().join(", ")}`
    );
  }

  const successUrlString = successUrl.toString();

  successUrl =
    successUrlString.includes("{CHECKOUT_SESSION_ID}")
      ? successUrlString
      : appendCheckoutSessionId(successUrlString);

  return {
    successUrl,
    cancelUrl: cancelUrl.toString(),
  };
};

const assertCheckoutConfigured = () => {
  getStripeClient();
  getStripePriceId();

  return getCheckoutRedirectUrls();
};

const getStripeWebhookSecret = () =>
  requireEnv(STRIPE_ENV.WEBHOOK_SECRET);

/**
 * Verifies a webhook payload against the signing secret. The payload must be
 * the raw request body (a Buffer); JSON must not be parsed before this step.
 */
const constructStripeWebhookEvent = (payload, signature) => {
  const stripe = getStripeClient();
  const webhookSecret = getStripeWebhookSecret();

  if (!Buffer.isBuffer(payload)) {
    throw new StripeSignatureError(
      "Stripe webhook payload must be a raw Buffer."
    );
  }

  if (typeof signature !== "string" || !signature.trim()) {
    throw new StripeSignatureError(
      "Missing Stripe webhook signature header."
    );
  }

  try {
    return stripe.webhooks.constructEvent(
      payload,
      signature,
      webhookSecret
    );
  } catch {
    throw new StripeSignatureError();
  }
};

const buildVendorMetadata = (vendorId) => ({
  [PREMIUM_METADATA_KEY]: String(vendorId),
  plan: "premium",
});

const isMissingStripeResource = (error) =>
  error &&
  (error.code === "resource_missing" ||
    error.statusCode === 404 ||
    error.statusCode === "404");

/**
 * Retrieves the canonical current state of a Stripe subscription. Webhook
 * invoice events use this instead of trusting an invoice's snapshot, which
 * may predate the subscription's latest status or period.
 */
const retrieveStripeSubscription = async (subscriptionId) => {
  const normalizedId =
    typeof subscriptionId === "string" ? subscriptionId.trim() : "";

  if (!normalizedId) {
    throw new Error("A Stripe subscription id is required.");
  }

  const stripe = getStripeClient();

  return stripe.subscriptions.retrieve(normalizedId);
};

/**
 * Returns a reusable Stripe customer for the vendor, creating one only when
 * the stored customer is absent or no longer exists in Stripe.
 */
const ensureStripeCustomer = async (vendor) => {
  const stripe = getStripeClient();

  const storedCustomerId =
    typeof vendor.stripeCustomerId === "string"
      ? vendor.stripeCustomerId.trim()
      : "";

  if (storedCustomerId) {
    try {
      const existing = await stripe.customers.retrieve(
        storedCustomerId
      );

      if (existing && existing.deleted !== true) {
        return { customerId: existing.id, created: false };
      }
    } catch (error) {
      if (!isMissingStripeResource(error)) {
        throw error;
      }
    }
  }

  const created = await stripe.customers.create({
    email: vendor.email,
    name: vendor.businessName || vendor.name || undefined,
    metadata: buildVendorMetadata(vendor._id),
  });

  return { customerId: created.id, created: true };
};

/**
 * Creates a subscription-mode Checkout Session using the server-configured
 * price. Only the session id and hosted URL are returned to the caller.
 */
const createVendorSubscriptionCheckoutSession = async ({
  vendor,
  customerId,
}) => {
  const stripe = getStripeClient();
  const priceId = getStripePriceId();
  const { successUrl, cancelUrl } = getCheckoutRedirectUrls();
  const metadata = buildVendorMetadata(vendor._id);

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: String(vendor._id),
    metadata,
    subscription_data: { metadata },
  });

  return {
    sessionId: session.id,
    url: session.url,
  };
};

module.exports = {
  STRIPE_ENV,
  StripeConfigurationError,
  StripeSignatureError,

  isStripeConfigured,
  getStripePriceId,
  getStripeClient,
  getCheckoutRedirectUrls,
  assertCheckoutConfigured,
  getStripeWebhookSecret,
  constructStripeWebhookEvent,
  retrieveStripeSubscription,
  isMissingStripeResource,
  ensureStripeCustomer,
  createVendorSubscriptionCheckoutSession,
};
