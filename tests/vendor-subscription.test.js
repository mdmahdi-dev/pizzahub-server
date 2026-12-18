const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

// The auth middleware reads this at module load time. Values below are
// obvious fakes; no .env file is read and no network call is made.
process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

const TEST_ENV = {
  STRIPE_SECRET_KEY: "sk_test_fake_key",
  STRIPE_PRICE_ID: "price_test_premium",
  STRIPE_WEBHOOK_SECRET: "whsec_test_fake_secret",
  CLIENT_URL: "https://pizzahub-client-eight.vercel.app",
};

const applyTestEnv = () => {
  Object.assign(process.env, TEST_ENV);
};

applyTestEnv();

// ---------------------------------------------------------------------------
// In-memory collections and a controllable Stripe SDK fake.
// ---------------------------------------------------------------------------

const state = {
  users: null,
  transactions: null,
};

const collectionsPath = require.resolve("../src/config/collections");

require.cache[collectionsPath] = {
  id: collectionsPath,
  filename: collectionsPath,
  loaded: true,
  exports: {
    getCollections: () => ({
      users: state.users,
      menuItems: new FakeCollection(),
      orders: new FakeCollection(),
      transactions: state.transactions,
    }),
  },
};

const stripeState = {
  retrieveCalls: [],
  createCustomerCalls: [],
  createSessionCalls: [],
  subscriptionRetrieveCalls: [],
  constructEventCalls: [],
  customerRetrieve: async (id) => ({ id, deleted: false }),
  subscriptionRetrieve: async (id) => ({ id, status: "active" }),
  customerCreate: async () => ({ id: "cus_created_test" }),
  sessionCreate: async () => ({
    id: "cs_test_session",
    url: "https://checkout.stripe.test/cs_test_session",
  }),
  constructEvent: () => {
    throw new Error("constructEvent not configured for this test");
  },
};

class FakeStripe {
  constructor(secretKey) {
    this.secretKey = secretKey;

    this.customers = {
      retrieve: async (...args) => {
        stripeState.retrieveCalls.push(args);

        return stripeState.customerRetrieve(...args);
      },
      create: async (...args) => {
        stripeState.createCustomerCalls.push(args);

        return stripeState.customerCreate(...args);
      },
    };

    this.subscriptions = {
      retrieve: async (...args) => {
        stripeState.subscriptionRetrieveCalls.push(args);

        return stripeState.subscriptionRetrieve(...args);
      },
    };

    this.checkout = {
      sessions: {
        create: async (...args) => {
          stripeState.createSessionCalls.push(args);

          return stripeState.sessionCreate(...args);
        },
      },
    };

    this.webhooks = {
      constructEvent: (...args) => {
        stripeState.constructEventCalls.push(args);

        return stripeState.constructEvent(...args);
      },
    };
  }
}

const stripePath = require.resolve("stripe");

require.cache[stripePath] = {
  id: stripePath,
  filename: stripePath,
  loaded: true,
  exports: FakeStripe,
};

const {
  createSubscriptionCheckout,
  getSubscriptionStatus,
} = require("../src/controllers/vendorSubscription.controller");

const {
  handleStripeWebhook,
} = require("../src/controllers/stripeWebhook.controller");

const subscriptionService = require("../src/services/subscription.service");

const vendorRoutes = require("../src/routes/vendor.routes");
const stripeWebhookRoutes = require("../src/routes/stripeWebhook.routes");
const app = require("../src/app");

// ---------------------------------------------------------------------------
// Minimal in-memory MongoDB collection fake.
// ---------------------------------------------------------------------------

const cloneDoc = (doc) => (doc ? { ...doc } : null);

const toComparableValue = (value) => {
  if (value instanceof Date) {
    return value.getTime();
  }

  if (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(value)
  ) {
    const parsed = new Date(value);

    if (!Number.isNaN(parsed.getTime())) {
      return parsed.getTime();
    }
  }

  return value;
};

const matchesOperator = (actual, operator, expected) => {
  switch (operator) {
    case "$exists":
      return expected ? actual !== undefined : actual === undefined;
    case "$lte":
      return (
        actual !== undefined &&
        actual !== null &&
        toComparableValue(actual) <= toComparableValue(expected)
      );
    case "$lt":
      return (
        actual !== undefined &&
        actual !== null &&
        toComparableValue(actual) < toComparableValue(expected)
      );
    case "$gte":
      return (
        actual !== undefined &&
        actual !== null &&
        toComparableValue(actual) >= toComparableValue(expected)
      );
    case "$gt":
      return (
        actual !== undefined &&
        actual !== null &&
        toComparableValue(actual) > toComparableValue(expected)
      );
    case "$ne":
      return actual !== expected && String(actual) !== String(expected);
    default:
      return false;
  }
};

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") {
      return (
        Array.isArray(expected) &&
        expected.some((subFilter) => matches(doc, subFilter))
      );
    }

    if (key === "$and") {
      return (
        Array.isArray(expected) &&
        expected.every((subFilter) => matches(doc, subFilter))
      );
    }

    const actual = doc[key];

    if (expected instanceof ObjectId) {
      return String(actual) === String(expected);
    }

    if (
      expected &&
      typeof expected === "object" &&
      !Array.isArray(expected)
    ) {
      const operators = Object.keys(expected);

      if (operators.some((operator) => operator.startsWith("$"))) {
        return operators.every((operator) =>
          matchesOperator(actual, operator, expected[operator])
        );
      }

      return false;
    }

    return actual === expected || String(actual) === String(expected);
  });

class FakeCollection {
  constructor(docs = []) {
    this.docs = docs;
  }

  async findOne(filter) {
    return cloneDoc(
      this.docs.find((doc) => matches(doc, filter))
    );
  }

  async insertOne(doc) {
    const stored = { ...doc, _id: doc._id || new ObjectId() };

    this.docs.push(stored);

    return { insertedId: stored._id };
  }

  async findOneAndUpdate(filter, update) {
    const doc = this.docs.find((item) => matches(item, filter));

    if (!doc) {
      return null;
    }

    if (update.$set) {
      Object.assign(doc, update.$set);
    }

    return cloneDoc(doc);
  }
}

// ---------------------------------------------------------------------------
// Fixtures and helpers.
// ---------------------------------------------------------------------------

const DAY_IN_SECONDS = 24 * 60 * 60;
const NOW_IN_SECONDS = Math.floor(Date.now() / 1000);
const FUTURE_PERIOD_END = NOW_IN_SECONDS + 30 * DAY_IN_SECONDS;

const createStripeSubscription = ({
  id = "sub_test_1",
  customer = "cus_test_1",
  status = "active",
  cancelAtPeriodEnd = false,
  metadata = {},
  priceId = "price_test_premium",
  periodEnd = FUTURE_PERIOD_END,
  ...overrides
} = {}) => ({
  id,
  customer,
  status,
  cancel_at_period_end: cancelAtPeriodEnd,
  metadata,
  items: {
    data: [
      {
        price: { id: priceId },
        current_period_start: NOW_IN_SECONDS,
        current_period_end: periodEnd,
      },
    ],
  },
  ...overrides,
});

const createVendor = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Vendor",
  email: "vendor@example.com",
  businessName: "Pizza Place",
  role: "vendor",
  isBlocked: false,
  ...overrides,
});

const createFreeVendor = (overrides = {}) =>
  createVendor({
    subscriptionPlan: "free",
    subscriptionStatus: "inactive",
    subscriptionExpiresAt: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    ...overrides,
  });

const createPremiumVendor = (overrides = {}) =>
  createVendor({
    subscriptionPlan: "premium",
    subscriptionStatus: "active",
    subscriptionExpiresAt: new Date(
      (NOW_IN_SECONDS + 10 * DAY_IN_SECONDS) * 1000
    ),
    stripeCustomerId: "cus_test_existing",
    stripeSubscriptionId: "sub_test_existing",
    ...overrides,
  });

const createRes = () => {
  const res = { statusCode: 200, body: null };

  res.status = (statusCode) => {
    res.statusCode = statusCode;
    return res;
  };

  res.json = (body) => {
    res.body = body;
    return res;
  };

  return res;
};

const setup = ({ users = [], transactions = [] } = {}) => {
  state.users = Array.isArray(users)
    ? new FakeCollection(users)
    : users;
  state.transactions = Array.isArray(transactions)
    ? new FakeCollection(transactions)
    : transactions;
};

const resetStripeState = () => {
  stripeState.retrieveCalls = [];
  stripeState.createCustomerCalls = [];
  stripeState.createSessionCalls = [];
  stripeState.subscriptionRetrieveCalls = [];
  stripeState.constructEventCalls = [];

  stripeState.customerRetrieve = async (id) => ({
    id,
    deleted: false,
  });
  stripeState.subscriptionRetrieve = async (id) =>
    createStripeSubscription({ id });
  stripeState.customerCreate = async () => ({
    id: "cus_created_test",
  });
  stripeState.sessionCreate = async () => ({
    id: "cs_test_session",
    url: "https://checkout.stripe.test/cs_test_session",
  });
  stripeState.constructEvent = () => {
    throw new Error("constructEvent not configured for this test");
  };
};

const invokeCheckout = async (vendor, body = {}) => {
  const res = createRes();

  await createSubscriptionCheckout(
    {
      user: { email: vendor.email, role: "vendor" },
      body,
    },
    res
  );

  return res;
};

const invokeStatus = async (vendor) => {
  const res = createRes();

  await getSubscriptionStatus(
    { user: { email: vendor.email, role: "vendor" } },
    res
  );

  return res;
};

const invokeWebhook = async ({
  event,
  signature = "t=1,v1=fake-signature",
  body = Buffer.from("{}"),
}) => {
  stripeState.constructEvent = () => {
    if (event instanceof Error) {
      throw event;
    }

    return event;
  };

  const res = createRes();

  await handleStripeWebhook(
    {
      body,
      headers: signature === null ? {} : { "stripe-signature": signature },
    },
    res
  );

  return res;
};

const activeSubscriptionEvent = (
  type,
  vendor,
  overrides = {}
) => ({
  id: "evt_subscription_update",
  type,
  created: NOW_IN_SECONDS,
  data: {
    object: {
      id: "sub_test_1",
      customer: "cus_test_1",
      status: "active",
      cancel_at_period_end: false,
      metadata: { vendorId: String(vendor._id) },
      items: {
        data: [
          {
            price: { id: "price_test_premium" },
            current_period_start: NOW_IN_SECONDS,
            current_period_end: FUTURE_PERIOD_END,
          },
        ],
      },
      ...overrides,
    },
  },
});

const paidInvoiceEvent = (vendor, overrides = {}) => ({
  id: "evt_invoice_paid",
  type: "invoice.paid",
  created: NOW_IN_SECONDS,
  data: {
    object: {
      id: "in_test_1",
      customer: "cus_test_1",
      subscription: "sub_test_1",
      amount_paid: 999,
      amount_due: 999,
      currency: "usd",
      status: "paid",
      billing_reason: "subscription_create",
      status_transitions: { paid_at: NOW_IN_SECONDS },
      lines: {
        data: [
          {
            price: { id: "price_test_premium" },
            period: {
              start: NOW_IN_SECONDS,
              end: FUTURE_PERIOD_END,
            },
          },
        ],
      },
      ...overrides,
    },
  },
});

// ---------------------------------------------------------------------------
// Route registration.
// ---------------------------------------------------------------------------

test("vendor subscription routes are authenticated vendor routes", () => {
  const statusRoute = vendorRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === "/subscription" &&
      entry.route.methods.get
  );

  const checkoutRoute = vendorRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === "/subscription/checkout" &&
      entry.route.methods.post
  );

  assert.ok(statusRoute, "GET /subscription should be registered");
  assert.ok(
    checkoutRoute,
    "POST /subscription/checkout should be registered"
  );
  assert.equal(statusRoute.route.stack.length, 3);
  assert.equal(checkoutRoute.route.stack.length, 3);
});

test("stripe webhook route is registered as POST", () => {
  const route = stripeWebhookRoutes.stack.find(
    (layer) => layer.route && layer.route.path === "/"
  );

  assert.ok(route, "webhook route should be registered");
  assert.equal(route.route.methods.post, true);
});

test("stripe webhook raw parser runs before express.json()", () => {
  const layers = app.router.stack;

  const rawIndex = layers.findIndex(
    (layer) => layer.name === "rawParser"
  );
  const jsonIndex = layers.findIndex(
    (layer) => layer.name === "jsonParser"
  );

  assert.ok(rawIndex >= 0, "express.raw should be mounted");
  assert.ok(jsonIndex >= 0, "express.json should be mounted");
  assert.ok(
    rawIndex < jsonIndex,
    "express.raw must be mounted before express.json"
  );
});

// ---------------------------------------------------------------------------
// Checkout.
// ---------------------------------------------------------------------------

test("checkout returns 503 when Stripe configuration is missing", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const savedKey = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;

  try {
    const res = await invokeCheckout(vendor);

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "Subscription billing is not configured."
    );
    assert.equal(stripeState.createSessionCalls.length, 0);
    assert.equal(vendor.stripeCustomerId, null);
  } finally {
    process.env.STRIPE_SECRET_KEY = savedKey;
  }
});

test("checkout returns 503 when CLIENT_URL is missing", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const savedClientUrl = process.env.CLIENT_URL;
  delete process.env.CLIENT_URL;

  try {
    const res = await invokeCheckout(vendor);

    assert.equal(res.statusCode, 503);
    assert.equal(stripeState.createCustomerCalls.length, 0);
    assert.equal(stripeState.createSessionCalls.length, 0);
  } finally {
    process.env.CLIENT_URL = savedClientUrl;
  }
});

test("checkout rejects a redirect URL outside the client allowlist", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  process.env.STRIPE_SUCCESS_URL =
    "https://evil.example.com/steal";

  try {
    const res = await invokeCheckout(vendor);

    assert.equal(res.statusCode, 503);
    assert.equal(stripeState.createSessionCalls.length, 0);
  } finally {
    delete process.env.STRIPE_SUCCESS_URL;
  }
});

test("checkout rejects non-vendor accounts", async () => {
  const customer = createVendor({
    email: "customer@example.com",
    role: "customer",
  });

  setup({ users: [customer] });
  resetStripeState();

  const res = await invokeCheckout(customer);

  assert.equal(res.statusCode, 403);
  assert.equal(stripeState.createSessionCalls.length, 0);
});

test("checkout rejects blocked vendors", async () => {
  const vendor = createFreeVendor({ isBlocked: true });

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 403);
  assert.equal(stripeState.createSessionCalls.length, 0);
});

test("checkout creates a customer and session with server-side values", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(res.body.data).sort(), [
    "sessionId",
    "url",
  ]);
  assert.equal(res.body.data.sessionId, "cs_test_session");
  assert.equal(
    res.body.data.url,
    "https://checkout.stripe.test/cs_test_session"
  );

  assert.equal(stripeState.createCustomerCalls.length, 1);
  const customerParams = stripeState.createCustomerCalls[0][0];
  assert.equal(customerParams.email, vendor.email);
  assert.equal(customerParams.metadata.vendorId, String(vendor._id));

  // The new Stripe customer is persisted for later webhook resolution.
  assert.equal(vendor.stripeCustomerId, "cus_created_test");

  assert.equal(stripeState.createSessionCalls.length, 1);
  const sessionParams = stripeState.createSessionCalls[0][0];

  assert.equal(sessionParams.mode, "subscription");
  assert.equal(sessionParams.customer, "cus_created_test");
  assert.equal(sessionParams.line_items.length, 1);
  assert.equal(
    sessionParams.line_items[0].price,
    TEST_ENV.STRIPE_PRICE_ID
  );
  assert.equal(sessionParams.line_items[0].quantity, 1);
  assert.equal(sessionParams.metadata.vendorId, String(vendor._id));
  assert.equal(
    sessionParams.subscription_data.metadata.vendorId,
    String(vendor._id)
  );
  assert.equal(sessionParams.client_reference_id, String(vendor._id));
  assert.ok(
    sessionParams.success_url.startsWith(
      "https://pizzahub-client-eight.vercel.app"
    ),
    "success URL must use an allowed client origin"
  );
  assert.ok(
    sessionParams.cancel_url.startsWith(
      "https://pizzahub-client-eight.vercel.app"
    ),
    "cancel URL must use an allowed client origin"
  );
  assert.ok(
    sessionParams.success_url.includes("{CHECKOUT_SESSION_ID}")
  );
});

test("checkout ignores price, amount, and Stripe IDs from the client", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeCheckout(vendor, {
    price: "price_attacker",
    priceId: "price_attacker",
    amount: 1,
    customer: "cus_attacker",
    stripeCustomerId: "cus_attacker",
    stripeSubscriptionId: "sub_attacker",
    plan: "premium",
  });

  assert.equal(res.statusCode, 200);

  const customerParams = stripeState.createCustomerCalls[0][0];
  assert.equal(customerParams.email, vendor.email);
  assert.equal(
    Object.prototype.hasOwnProperty.call(customerParams, "customer"),
    false
  );

  const sessionParams = stripeState.createSessionCalls[0][0];
  assert.equal(
    sessionParams.line_items[0].price,
    TEST_ENV.STRIPE_PRICE_ID
  );
  assert.equal(sessionParams.customer, "cus_created_test");
  assert.equal(
    Object.prototype.hasOwnProperty.call(sessionParams, "amount"),
    false
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(sessionParams, "price"),
    false
  );

  // Request-supplied values never reach the vendor document.
  assert.equal(vendor.stripeCustomerId, "cus_created_test");
  assert.equal(vendor.subscriptionPlan, "free");
});

test("checkout reuses an existing Stripe customer", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_existing",
  });

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 200);
  assert.equal(stripeState.retrieveCalls.length, 1);
  assert.equal(stripeState.retrieveCalls[0][0], "cus_test_existing");
  assert.equal(stripeState.createCustomerCalls.length, 0);
  assert.equal(
    stripeState.createSessionCalls[0][0].customer,
    "cus_test_existing"
  );
});

test("checkout replaces a Stripe customer that no longer exists", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_deleted_test",
  });

  setup({ users: [vendor] });
  resetStripeState();

  stripeState.customerRetrieve = async () => ({ deleted: true });

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 200);
  assert.equal(stripeState.createCustomerCalls.length, 1);
  assert.equal(vendor.stripeCustomerId, "cus_created_test");
  assert.equal(
    stripeState.createSessionCalls[0][0].customer,
    "cus_created_test"
  );
});

test("checkout reuses the stored customer when Stripe reports it missing", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_missing_test",
  });

  setup({ users: [vendor] });
  resetStripeState();

  stripeState.customerRetrieve = async () => {
    const error = new Error("No such customer");
    error.code = "resource_missing";
    throw error;
  };

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 200);
  assert.equal(stripeState.createCustomerCalls.length, 1);
});

test("checkout blocks duplicate active subscriptions", async () => {
  const vendor = createPremiumVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 409);
  assert.equal(stripeState.createSessionCalls.length, 0);

  const entitlements = subscriptionService.getVendorEntitlements(
    vendor
  );
  assert.equal(entitlements.isPremium, true);
});

test("expired Premium vendor can check out again", async () => {
  const vendor = createPremiumVendor({
    subscriptionExpiresAt: new Date(
      (NOW_IN_SECONDS - 10 * DAY_IN_SECONDS) * 1000
    ),
    stripeSubscriptionId: null,
  });

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 200);
  assert.equal(stripeState.createSessionCalls.length, 1);
});

test("checkout returns 500 when Stripe calls fail", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  stripeState.sessionCreate = async () => {
    throw new Error("stripe unavailable");
  };

  const res = await invokeCheckout(vendor);

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
});

// ---------------------------------------------------------------------------
// Subscription status.
// ---------------------------------------------------------------------------

test("subscription status returns a safe Premium snapshot", async () => {
  const vendor = createPremiumVendor({
    lastPaymentAt: new Date(NOW_IN_SECONDS * 1000),
    cancelAtPeriodEnd: true,
  });

  setup({ users: [vendor] });

  const res = await invokeStatus(vendor);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.plan, "premium");
  assert.equal(res.body.data.isPremium, true);
  assert.equal(res.body.data.isUnlimited, true);
  assert.equal(res.body.data.activeItemLimit, null);
  assert.equal(res.body.data.subscriptionStatus, "active");
  assert.equal(res.body.data.cancelAtPeriodEnd, true);
  assert.ok(res.body.data.subscriptionExpiresAt);

  const serialized = JSON.stringify(res.body);

  assert.equal(serialized.includes("cus_"), false);
  assert.equal(serialized.includes("sub_"), false);
});

test("subscription status falls back to Free for an expired plan", async () => {
  const vendor = createPremiumVendor({
    subscriptionExpiresAt: new Date(
      (NOW_IN_SECONDS - 10 * DAY_IN_SECONDS) * 1000
    ),
  });

  setup({ users: [vendor] });

  const res = await invokeStatus(vendor);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.plan, "free");
  assert.equal(res.body.data.isPremium, false);
  assert.equal(res.body.data.activeItemLimit, 3);
});

test("subscription status rejects non-vendor accounts", async () => {
  const customer = createVendor({
    email: "customer@example.com",
    role: "customer",
  });

  setup({ users: [customer] });

  const res = await invokeStatus(customer);

  assert.equal(res.statusCode, 403);
});

// ---------------------------------------------------------------------------
// Webhook signature handling.
// ---------------------------------------------------------------------------

test("webhook rejects an invalid signature with 400", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeWebhook({
    event: new Error("bad signature"),
  });

  assert.equal(res.statusCode, 400);
  assert.equal(vendor.subscriptionPlan, "free");
});

test("webhook rejects a missing signature header with 400", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeWebhook({
    event: paidInvoiceEvent(vendor),
    signature: null,
  });

  assert.equal(res.statusCode, 400);
  assert.equal(stripeState.constructEventCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Webhook processing.
// ---------------------------------------------------------------------------

test("checkout completion links IDs but does not grant Premium", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
  });

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeWebhook({
    event: {
      id: "evt_checkout",
      type: "checkout.session.completed",
      created: NOW_IN_SECONDS,
      data: {
        object: {
          id: "cs_test_1",
          mode: "subscription",
          customer: "cus_test_1",
          subscription: "sub_test_1",
          metadata: { vendorId: String(vendor._id) },
          client_reference_id: String(vendor._id),
        },
      },
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.received, true);
  assert.equal(res.body.handled, true);
  assert.equal(vendor.stripeSubscriptionId, "sub_test_1");
  assert.equal(vendor.subscriptionPlan, "premium");

  // The success redirect alone must never unlock Premium.
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
});

test("subscription creation activates Premium with a future expiry", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
  });

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeWebhook({
    event: activeSubscriptionEvent(
      "customer.subscription.created",
      vendor
    ),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(vendor.subscriptionStatus, "active");
  assert.equal(vendor.subscriptionPlan, "premium");
  assert.equal(vendor.stripeSubscriptionId, "sub_test_1");
  assert.equal(vendor.stripePriceId, "price_test_premium");
  assert.equal(vendor.cancelAtPeriodEnd, false);
  assert.equal(
    vendor.subscriptionExpiresAt.getTime(),
    FUTURE_PERIOD_END * 1000
  );

  const entitlements = subscriptionService.getVendorEntitlements(
    vendor
  );
  assert.equal(entitlements.isPremium, true);
});

test("subscription update with cancel_at_period_end keeps Premium until expiry", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
  });

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeWebhook({
    event: activeSubscriptionEvent(
      "customer.subscription.updated",
      vendor,
      { cancel_at_period_end: true }
    ),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(vendor.cancelAtPeriodEnd, true);
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    true
  );
});

test("subscription deletion downgrades the vendor to Free", async () => {
  const vendor = createPremiumVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const res = await invokeWebhook({
    event: activeSubscriptionEvent(
      "customer.subscription.deleted",
      vendor,
      { customer: "cus_test_existing", status: "canceled" }
    ),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(vendor.subscriptionPlan, "free");
  assert.equal(vendor.subscriptionStatus, "canceled");
  assert.equal(vendor.stripeSubscriptionId, null);
  assert.equal(vendor.cancelAtPeriodEnd, false);
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
});

test("subscription past_due status does not grant Premium", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
  });

  setup({ users: [vendor] });
  resetStripeState();

  await invokeWebhook({
    event: activeSubscriptionEvent(
      "customer.subscription.updated",
      vendor,
      { status: "past_due" }
    ),
  });

  assert.equal(vendor.subscriptionStatus, "past_due");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
});

test("invoice.paid records one transaction and updates payment state", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const res = await invokeWebhook({
    event: paidInvoiceEvent(vendor),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, true);
  assert.equal(state.transactions.docs.length, 1);

  const transaction = state.transactions.docs[0];

  assert.equal(transaction.type, "vendor_subscription");
  assert.equal(transaction.provider, "stripe");
  assert.equal(transaction.status, "paid");
  assert.equal(transaction.vendorId, String(vendor._id));
  assert.equal(transaction.stripeInvoiceId, "in_test_1");
  assert.equal(transaction.stripeSubscriptionId, "sub_test_1");
  assert.equal(transaction.stripePriceId, "price_test_premium");
  assert.equal(transaction.amountPaid, 999);
  assert.equal(transaction.currency, "usd");
  assert.equal(transaction.stripeEventId, "evt_invoice_paid");
  assert.equal(
    Object.prototype.hasOwnProperty.call(transaction, "card"),
    false
  );

  assert.ok(vendor.lastPaymentAt instanceof Date);
  assert.equal(
    vendor.lastPaymentAt.getTime(),
    NOW_IN_SECONDS * 1000
  );
  assert.equal(
    vendor.subscriptionExpiresAt.getTime(),
    FUTURE_PERIOD_END * 1000
  );
});

test("invoice.paid records one transaction from the newer parent.subscription_details structure", async () => {
  const vendor = createPremiumVendor({
    _id: new ObjectId("6b1deefd169910cb5ed0af56"),
    stripeCustomerId: null,
    stripeSubscriptionId: null,
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  stripeState.subscriptionRetrieve = async (id) =>
    createStripeSubscription({
      id,
      customer: "cus_test_parent",
    });

  const event = {
    id: "evt_invoice_paid_parent",
    type: "invoice.paid",
    created: NOW_IN_SECONDS,
    data: {
      object: {
        id: "in_1UmvP2AA5LV9HCDK8yJ1yDjD",
        object: "invoice",
        status: "paid",
        amount_paid: 500,
        currency: "usd",
        billing_reason: "subscription_create",
        customer: "cus_test_parent",
        metadata: {},
        status_transitions: { paid_at: NOW_IN_SECONDS },
        parent: {
          type: "subscription_details",
          subscription_details: {
            metadata: {
              plan: "premium",
              vendorId: "6b1deefd169910cb5ed0af56",
            },
            subscription: "sub_1UmvP4AA5LV9HCDKju3RNkzM",
          },
        },
        lines: {
          data: [
            {
              pricing: {
                price_details: {
                  price: "price_test_premium",
                },
              },
              period: {
                start: NOW_IN_SECONDS,
                end: FUTURE_PERIOD_END,
              },
            },
          ],
        },
      },
    },
  };

  const res = await invokeWebhook({ event });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, true);
  assert.equal(state.transactions.docs.length, 1);

  const transaction = state.transactions.docs[0];

  assert.equal(transaction.type, "vendor_subscription");
  assert.equal(transaction.provider, "stripe");
  assert.equal(transaction.status, "paid");
  assert.equal(transaction.stripeInvoiceId, "in_1UmvP2AA5LV9HCDK8yJ1yDjD");
  assert.equal(transaction.stripeSubscriptionId, "sub_1UmvP4AA5LV9HCDKju3RNkzM");
  assert.equal(transaction.vendorId, "6b1deefd169910cb5ed0af56");
  assert.equal(transaction.amountPaid, 500);
  assert.equal(transaction.currency, "usd");
  assert.equal(transaction.billingReason, "subscription_create");
  assert.equal(transaction.stripePriceId, "price_test_premium");
  assert.equal(transaction.periodEnd.getTime(), FUTURE_PERIOD_END * 1000);

  assert.equal(vendor.subscriptionPlan, "premium");
  assert.equal(vendor.stripeSubscriptionId, "sub_1UmvP4AA5LV9HCDKju3RNkzM");
  assert.equal(vendor.stripePriceId, "price_test_premium");
  assert.equal(vendor.stripeCustomerId, "cus_test_parent");
  assert.equal(vendor.lastPaymentAt.getTime(), NOW_IN_SECONDS * 1000);
  assert.equal(
    vendor.subscriptionExpiresAt.getTime(),
    FUTURE_PERIOD_END * 1000
  );

  const duplicate = await invokeWebhook({ event });

  assert.equal(duplicate.statusCode, 200);
  assert.equal(state.transactions.docs.length, 1);
});

test("a duplicated invoice.paid event does not create a second transaction", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const event = paidInvoiceEvent(vendor);

  const first = await invokeWebhook({ event });
  const second = await invokeWebhook({ event });

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(state.transactions.docs.length, 1);
});

test("zero-amount invoices do not record a payment", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const res = await invokeWebhook({
    event: paidInvoiceEvent(vendor, {
      id: "in_test_trial",
      amount_paid: 0,
    }),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(state.transactions.docs.length, 0);
  assert.equal(vendor.lastPaymentAt, undefined);
  assert.equal(
    vendor.subscriptionExpiresAt.getTime(),
    FUTURE_PERIOD_END * 1000
  );
});

test("invoices that are not subscription invoices are ignored", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const event = paidInvoiceEvent(vendor, { subscription: null });

  const res = await invokeWebhook({ event });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, false);
  assert.equal(state.transactions.docs.length, 0);
});

test("invoice.payment_failed marks the subscription past_due", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const res = await invokeWebhook({
    event: {
      id: "evt_invoice_failed",
      type: "invoice.payment_failed",
      created: NOW_IN_SECONDS,
      data: {
        object: {
          id: "in_test_failed",
          customer: "cus_test_1",
          subscription: "sub_test_1",
          currency: "usd",
          status: "open",
          lines: {
            data: [
              {
                price: { id: "price_test_premium" },
                period: {
                  start: NOW_IN_SECONDS,
                  end: FUTURE_PERIOD_END,
                },
              },
            ],
          },
        },
      },
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(vendor.subscriptionStatus, "past_due");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
  assert.equal(state.transactions.docs.length, 0);
});

test("vendors are resolved by Stripe customer id, not email", async () => {
  const vendor = createFreeVendor({
    email: "real-vendor@example.com",
    stripeCustomerId: "cus_test_1",
  });

  const impostor = createFreeVendor({
    email: "attacker@example.com",
    stripeCustomerId: null,
  });

  setup({ users: [vendor, impostor] });
  resetStripeState();

  const res = await invokeWebhook({
    event: paidInvoiceEvent(vendor, {
      customer: "cus_test_1",
      customer_email: "attacker@example.com",
    }),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, true);
  assert.equal(state.transactions.docs.length, 1);
  assert.equal(state.transactions.docs[0].vendorId, String(vendor._id));
  assert.equal(impostor.subscriptionPlan, "free");
  assert.equal(impostor.lastPaymentAt, undefined);
});

test("unknown vendors and unknown event types are acknowledged", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const unknownVendor = await invokeWebhook({
    event: activeSubscriptionEvent(
      "customer.subscription.created",
      vendor,
      { customer: "cus_unknown", id: "sub_unknown", metadata: {} }
    ),
  });

  assert.equal(unknownVendor.statusCode, 200);
  assert.equal(unknownVendor.body.handled, false);

  const unknownEvent = await invokeWebhook({
    event: {
      id: "evt_other",
      type: "payment_intent.succeeded",
      data: { object: {} },
    },
  });

  assert.equal(unknownEvent.statusCode, 200);
  assert.equal(unknownEvent.body.handled, false);
  assert.equal(vendor.subscriptionPlan, "free");
});

test("database failures return a retryable 500", async () => {
  const failingUsers = {
    findOne: async () => {
      throw new Error("database unavailable");
    },
    findOneAndUpdate: async () => {
      throw new Error("database unavailable");
    },
  };

  setup({ users: failingUsers, transactions: [] });
  resetStripeState();

  const vendor = createFreeVendor();

  const res = await invokeWebhook({
    event: activeSubscriptionEvent(
      "customer.subscription.created",
      vendor
    ),
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.received, false);
});

test("webhook processing is rejected when the signing secret is missing", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });
  resetStripeState();

  const savedSecret = process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_WEBHOOK_SECRET;

  try {
    const res = await invokeWebhook({
      event: paidInvoiceEvent(vendor),
    });

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.received, false);
  } finally {
    process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
  }
});

// ---------------------------------------------------------------------------
// Subscription reconciliation and event ordering.
// ---------------------------------------------------------------------------

test("invoice.paid after past_due restores Premium when Stripe confirms active", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const failed = await invokeWebhook({
    event: {
      id: "evt_invoice_failed_before_recovery",
      type: "invoice.payment_failed",
      created: NOW_IN_SECONDS,
      data: {
        object: {
          id: "in_failed_before_recovery",
          customer: "cus_test_1",
          subscription: "sub_test_1",
          currency: "usd",
          status: "open",
          lines: {
            data: [
              {
                price: { id: "price_test_premium" },
                period: {
                  start: NOW_IN_SECONDS,
                  end: FUTURE_PERIOD_END,
                },
              },
            ],
          },
        },
      },
    },
  });

  assert.equal(failed.statusCode, 200);
  assert.equal(vendor.subscriptionStatus, "past_due");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );

  stripeState.subscriptionRetrieve = async (id) =>
    createStripeSubscription({
      id,
      customer: "cus_test_1",
      status: "active",
    });

  const recoveredAt = NOW_IN_SECONDS + 60;
  const event = {
    ...paidInvoiceEvent(vendor, {
      id: "in_recovered_after_failure",
      status_transitions: { paid_at: recoveredAt },
    }),
    id: "evt_invoice_paid_recovered",
    created: recoveredAt,
  };

  const res = await invokeWebhook({ event });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, true);
  assert.equal(stripeState.subscriptionRetrieveCalls.length, 1);
  assert.equal(stripeState.subscriptionRetrieveCalls[0][0], "sub_test_1");
  assert.equal(vendor.subscriptionPlan, "premium");
  assert.equal(vendor.subscriptionStatus, "active");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    true
  );
  assert.equal(vendor.lastPaymentAt.getTime(), recoveredAt * 1000);
  assert.equal(state.transactions.docs.length, 1);
  assert.equal(
    state.transactions.docs[0].stripeInvoiceId,
    "in_recovered_after_failure"
  );
});

test("invoice.paid does not grant Premium when the current subscription is canceled", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  stripeState.subscriptionRetrieve = async (id) =>
    createStripeSubscription({
      id,
      customer: "cus_test_1",
      status: "canceled",
    });

  const res = await invokeWebhook({
    event: {
      ...paidInvoiceEvent(vendor, { id: "in_canceled_subscription" }),
      id: "evt_invoice_paid_canceled",
      created: NOW_IN_SECONDS + 120,
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, true);
  assert.equal(vendor.subscriptionPlan, "free");
  assert.equal(vendor.subscriptionStatus, "canceled");
  assert.equal(vendor.stripeSubscriptionId, null);
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
  assert.equal(state.transactions.docs.length, 1);
});

test("invoice.paid does not grant Premium when the current subscription remains past_due", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  stripeState.subscriptionRetrieve = async (id) =>
    createStripeSubscription({
      id,
      customer: "cus_test_1",
      status: "past_due",
    });

  const res = await invokeWebhook({
    event: {
      ...paidInvoiceEvent(vendor, {
        id: "in_past_due_subscription",
      }),
      id: "evt_invoice_paid_past_due",
      created: NOW_IN_SECONDS + 150,
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, true);
  assert.equal(vendor.subscriptionPlan, "free");
  assert.equal(vendor.subscriptionStatus, "past_due");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
  assert.equal(state.transactions.docs.length, 1);
});

test("invoice.paid does not grant Premium when the current subscription expiry has passed", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  stripeState.subscriptionRetrieve = async (id) =>
    createStripeSubscription({
      id,
      customer: "cus_test_1",
      status: "active",
      periodEnd: NOW_IN_SECONDS - DAY_IN_SECONDS,
    });

  const res = await invokeWebhook({
    event: {
      ...paidInvoiceEvent(vendor, {
        id: "in_expired_current_subscription",
      }),
      id: "evt_invoice_paid_expired_subscription",
      created: NOW_IN_SECONDS + 180,
    },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.handled, true);
  assert.equal(vendor.subscriptionPlan, "free");
  assert.equal(vendor.subscriptionStatus, "active");
  assert.equal(
    vendor.subscriptionExpiresAt.getTime(),
    (NOW_IN_SECONDS - DAY_IN_SECONDS) * 1000
  );
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
});

test("invoice.paid ignores missing or invalid subscription details", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const invalidInvoices = [
    { subscription: null },
    { subscription: "" },
    { subscription: "not-a-subscription-id" },
    { subscription: { id: "" } },
    {
      subscription: null,
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: { id: null } },
      },
    },
  ];

  for (let index = 0; index < invalidInvoices.length; index += 1) {
    const res = await invokeWebhook({
      event: {
        ...paidInvoiceEvent(vendor, {
          id: `in_invalid_subscription_${index}`,
          ...invalidInvoices[index],
        }),
        id: `evt_invoice_paid_invalid_${index}`,
        created: NOW_IN_SECONDS + 200 + index,
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.handled, false);
  }

  assert.equal(stripeState.subscriptionRetrieveCalls.length, 0);
  assert.equal(state.transactions.docs.length, 0);
  assert.equal(vendor.subscriptionPlan, "premium");
  assert.equal(vendor.subscriptionStatus, "active");
});

test("invoice.paid returns retryable 500 on Stripe retrieval failure without losing idempotency", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  stripeState.subscriptionRetrieve = async () => {
    throw new Error("Stripe API temporarily unavailable");
  };

  const event = {
    ...paidInvoiceEvent(vendor, { id: "in_retry_after_stripe_failure" }),
    id: "evt_invoice_paid_retry",
    created: NOW_IN_SECONDS + 240,
  };

  const failed = await invokeWebhook({ event });

  assert.equal(failed.statusCode, 500);
  assert.equal(failed.body.success, false);
  assert.equal(failed.body.received, false);
  assert.equal(vendor.subscriptionPlan, "free");
  assert.equal(vendor.subscriptionStatus, "inactive");
  assert.equal(vendor.subscriptionExpiresAt, null);
  assert.equal(vendor.stripeSubscriptionEventCreatedAt, undefined);
  assert.equal(state.transactions.docs.length, 0);

  stripeState.subscriptionRetrieve = async (id) =>
    createStripeSubscription({
      id,
      customer: "cus_test_1",
      status: "active",
    });

  const retried = await invokeWebhook({ event });

  assert.equal(retried.statusCode, 200);
  assert.equal(retried.body.handled, true);
  assert.equal(vendor.subscriptionPlan, "premium");
  assert.equal(vendor.subscriptionStatus, "active");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    true
  );
  assert.equal(state.transactions.docs.length, 1);

  const duplicate = await invokeWebhook({ event });

  assert.equal(duplicate.statusCode, 200);
  assert.equal(state.transactions.docs.length, 1);
  assert.equal(
    state.transactions.docs[0].stripeInvoiceId,
    "in_retry_after_stripe_failure"
  );
});

test("older subscription update cannot overwrite newer state", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
  });

  setup({ users: [vendor] });
  resetStripeState();

  const newerEvent = {
    ...activeSubscriptionEvent(
      "customer.subscription.updated",
      vendor,
      {
        customer: "cus_test_1",
        id: "sub_test_1",
        status: "active",
        cancel_at_period_end: false,
        items: {
          data: [
            {
              price: { id: "price_test_premium" },
              current_period_start: NOW_IN_SECONDS,
              current_period_end: FUTURE_PERIOD_END,
            },
          ],
        },
      }
    ),
    id: "evt_newer_subscription_update",
    created: NOW_IN_SECONDS + 100,
  };

  const newer = await invokeWebhook({ event: newerEvent });

  assert.equal(newer.statusCode, 200);
  assert.equal(newer.body.handled, true);
  assert.equal(vendor.subscriptionPlan, "premium");
  assert.equal(vendor.subscriptionStatus, "active");
  assert.equal(vendor.stripePriceId, "price_test_premium");
  assert.equal(vendor.cancelAtPeriodEnd, false);

  const olderEvent = {
    ...activeSubscriptionEvent(
      "customer.subscription.updated",
      vendor,
      {
        customer: "cus_test_1",
        id: "sub_test_1",
        status: "past_due",
        cancel_at_period_end: true,
        items: {
          data: [
            {
              price: { id: "price_old_should_not_win" },
              current_period_start: NOW_IN_SECONDS,
              current_period_end:
                FUTURE_PERIOD_END + DAY_IN_SECONDS,
            },
          ],
        },
      }
    ),
    id: "evt_older_subscription_update",
    created: NOW_IN_SECONDS + 50,
  };

  const older = await invokeWebhook({ event: olderEvent });

  assert.equal(older.statusCode, 200);
  assert.equal(older.body.handled, false);
  assert.equal(vendor.subscriptionPlan, "premium");
  assert.equal(vendor.subscriptionStatus, "active");
  assert.equal(vendor.stripePriceId, "price_test_premium");
  assert.equal(vendor.cancelAtPeriodEnd, false);
  assert.equal(
    vendor.subscriptionExpiresAt.getTime(),
    FUTURE_PERIOD_END * 1000
  );
  assert.equal(
    vendor.stripeSubscriptionEventCreatedAt.getTime(),
    (NOW_IN_SECONDS + 100) * 1000
  );
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    true
  );
});

test("newer subscription update is applied after older state", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
  });

  setup({ users: [vendor] });
  resetStripeState();

  const olderEvent = {
    ...activeSubscriptionEvent(
      "customer.subscription.updated",
      vendor,
      {
        customer: "cus_test_1",
        id: "sub_test_1",
        status: "active",
      }
    ),
    id: "evt_initial_subscription_update",
    created: NOW_IN_SECONDS + 300,
  };

  await invokeWebhook({ event: olderEvent });

  const newerEvent = {
    ...activeSubscriptionEvent(
      "customer.subscription.updated",
      vendor,
      {
        customer: "cus_test_1",
        id: "sub_test_1",
        status: "past_due",
        cancel_at_period_end: true,
        items: {
          data: [
            {
              price: { id: "price_newer_update" },
              current_period_start: NOW_IN_SECONDS,
              current_period_end:
                FUTURE_PERIOD_END + DAY_IN_SECONDS,
            },
          ],
        },
      }
    ),
    id: "evt_newer_subscription_update_applied",
    created: NOW_IN_SECONDS + 400,
  };

  const newer = await invokeWebhook({ event: newerEvent });

  assert.equal(newer.statusCode, 200);
  assert.equal(newer.body.handled, true);
  assert.equal(vendor.subscriptionStatus, "past_due");
  assert.equal(vendor.stripePriceId, "price_newer_update");
  assert.equal(vendor.cancelAtPeriodEnd, true);
  assert.equal(
    vendor.subscriptionExpiresAt.getTime(),
    (FUTURE_PERIOD_END + DAY_IN_SECONDS) * 1000
  );
  assert.equal(
    vendor.stripeSubscriptionEventCreatedAt.getTime(),
    (NOW_IN_SECONDS + 400) * 1000
  );
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
});

test("older invoice.paid still records its transaction without overwriting newer state", async () => {
  const vendor = createPremiumVendor({
    stripeCustomerId: "cus_test_1",
    stripeSubscriptionId: "sub_test_1",
  });

  setup({ users: [vendor], transactions: [] });
  resetStripeState();

  const deletion = await invokeWebhook({
    event: {
      ...activeSubscriptionEvent(
        "customer.subscription.deleted",
        vendor,
        {
          customer: "cus_test_1",
          id: "sub_test_1",
          status: "canceled",
        }
      ),
      id: "evt_newer_subscription_deleted",
      created: NOW_IN_SECONDS + 520,
    },
  });

  assert.equal(deletion.statusCode, 200);
  assert.equal(deletion.body.handled, true);
  assert.equal(vendor.subscriptionPlan, "free");
  assert.equal(vendor.subscriptionStatus, "canceled");
  assert.equal(vendor.stripeSubscriptionId, null);

  const oldPaid = await invokeWebhook({
    event: {
      ...paidInvoiceEvent(vendor, {
        id: "in_older_than_deletion",
      }),
      id: "evt_older_invoice_paid",
      created: NOW_IN_SECONDS + 500,
    },
  });

  assert.equal(oldPaid.statusCode, 200);
  assert.equal(oldPaid.body.handled, true);
  assert.equal(stripeState.subscriptionRetrieveCalls.length, 0);
  assert.equal(state.transactions.docs.length, 1);
  assert.equal(
    state.transactions.docs[0].stripeInvoiceId,
    "in_older_than_deletion"
  );
  assert.equal(vendor.subscriptionPlan, "free");
  assert.equal(vendor.subscriptionStatus, "canceled");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    false
  );
  assert.equal(
    vendor.stripeSubscriptionEventCreatedAt.getTime(),
    (NOW_IN_SECONDS + 520) * 1000
  );
});

test("subscription lifecycle still ignores unhandled events and duplicate updates are idempotent", async () => {
  const vendor = createFreeVendor({
    stripeCustomerId: "cus_test_1",
  });

  setup({ users: [vendor] });
  resetStripeState();

  const event = {
    ...activeSubscriptionEvent(
      "customer.subscription.created",
      vendor,
      {
        customer: "cus_test_1",
        id: "sub_test_1",
      }
    ),
    id: "evt_duplicate_subscription_created",
    created: NOW_IN_SECONDS + 600,
  };

  const first = await invokeWebhook({ event });
  const second = await invokeWebhook({ event });

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(first.body.handled, true);
  assert.equal(second.body.handled, true);
  assert.equal(vendor.subscriptionStatus, "active");
  assert.equal(
    subscriptionService.getVendorEntitlements(vendor).isPremium,
    true
  );
});
