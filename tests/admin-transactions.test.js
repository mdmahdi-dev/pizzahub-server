const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

// The auth middleware reads this at module load time.
process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

const state = {
  users: null,
  transactions: null,
};

// Replace the database-backed collections with controllable in-memory
// fakes. No real MongoDB connection or .env values are used by tests.
const collectionsPath = require.resolve("../src/config/collections");

require.cache[collectionsPath] = {
  id: collectionsPath,
  filename: collectionsPath,
  loaded: true,
  exports: {
    getCollections: () => ({
      users: state.users,
      menuItems: {},
      orders: {},
      transactions: state.transactions,
    }),
  },
};

// Replace JWT verification so tests can supply a verified payload
// without contacting the Better Auth JWKS endpoint.
const joseState = {
  payload: null,
  error: null,
};

const josePath = require.resolve("jose");

require.cache[josePath] = {
  id: josePath,
  filename: josePath,
  loaded: true,
  exports: {
    createRemoteJWKSet: () => ({}),
    jwtVerify: async () => {
      if (joseState.error) {
        throw joseState.error;
      }

      return { payload: joseState.payload };
    },
  },
};

const adminRoutes = require("../src/routes/admin.routes");

const cloneDoc = (doc) => (doc ? { ...doc } : null);

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(
    ([key, expected]) =>
      doc[key] === expected || String(doc[key]) === String(expected)
  );

class FakeTransactionsCollection {
  constructor(docs = []) {
    this.docs = docs;
  }

  async countDocuments(filter = {}) {
    return this.docs.filter((doc) => matches(doc, filter)).length;
  }

  find(filter = {}) {
    const collection = this;
    const cursor = {
      filter,
      projection: null,
      sortSpec: null,
      skipCount: 0,
      limitCount: null,

      project(projection) {
        this.projection = projection;
        return this;
      },

      sort(sortSpec) {
        this.sortSpec = sortSpec;
        return this;
      },

      skip(count) {
        this.skipCount = count;
        return this;
      },

      limit(count) {
        this.limitCount = count;
        return this;
      },

      async toArray() {
        let docs = collection.docs.filter((doc) =>
          matches(doc, this.filter)
        );

        if (this.sortSpec) {
          const entries = Object.entries(this.sortSpec);

          docs = [...docs].sort((a, b) => {
            for (const [key, direction] of entries) {
              const aValue = a[key];
              const bValue = b[key];

              if (aValue instanceof Date && bValue instanceof Date) {
                if (aValue.getTime() !== bValue.getTime()) {
                  return (aValue.getTime() - bValue.getTime()) * direction;
                }

                continue;
              }

              if (aValue !== bValue) {
                return (aValue < bValue ? -1 : 1) * direction;
              }
            }

            return 0;
          });
        }

        docs = docs.slice(
          this.skipCount,
          this.limitCount === null
            ? undefined
            : this.skipCount + this.limitCount
        );

        return docs.map((doc) => {
          const cloned = cloneDoc(doc);

          if (!this.projection) {
            return cloned;
          }

          const projected = {};

          for (const [key, include] of Object.entries(this.projection)) {
            if (include && Object.prototype.hasOwnProperty.call(cloned, key)) {
              projected[key] = cloned[key];
            }
          }

          return projected;
        });
      },
    };

    return cursor;
  }
}

class FakeUsersCollection {
  constructor(docs = []) {
    this.docs = docs;
  }

  async findOne(filter = {}) {
    return cloneDoc(
      this.docs.find((doc) => matches(doc, filter))
    );
  }
}

const createRes = () => {
  const res = {
    statusCode: 200,
    body: null,
  };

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

const createAdmin = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Admin",
  email: "admin@example.com",
  role: "admin",
  isBlocked: false,
  ...overrides,
});

const createUser = (role, email, overrides = {}) => ({
  _id: new ObjectId(),
  name: role,
  email,
  role,
  isBlocked: false,
  ...overrides,
});

const createTransaction = (overrides = {}) => {
  const vendorId = String(new ObjectId());

  return {
    _id: new ObjectId(),
    type: "vendor_subscription",
    provider: "stripe",
    description: "Vendor Premium subscription payment",
    status: "paid",
    vendorId,
    vendorName: "Pizza Place",
    vendorEmail: "vendor@example.com",
    plan: "premium",
    amountPaid: 999,
    currency: "usd",
    billingReason: "subscription_create",
    stripeCustomerId: "cus_sensitive_value",
    stripeSubscriptionId: "sub_sensitive_value",
    stripeInvoiceId: "in_test_reference",
    stripePaymentIntentId: "pi_sensitive_value",
    stripePriceId: "price_sensitive_value",
    periodStart: new Date("2026-01-01T00:00:00.000Z"),
    periodEnd: new Date("2026-02-01T00:00:00.000Z"),
    paidAt: new Date("2026-01-01T00:00:00.000Z"),
    stripeEventId: "evt_sensitive_value",
    rawStripeObject: {
      id: "in_test_reference",
      customer: "cus_sensitive_value",
    },
    stripeSecretKey: "sk_test_sensitive_value",
    webhookSecret: "whsec_sensitive_value",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
};

const setup = ({ users = [], transactions = [] } = {}) => {
  state.users = new FakeUsersCollection(users);
  state.transactions = new FakeTransactionsCollection(transactions);
};

const getTransactionsRoute = () =>
  adminRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === "/transactions" &&
      entry.route.methods.get
  );

// Runs the exact admin router middleware layers registered before and on
// GET /transactions, without opening a socket.
const invokeTransactionsEndpoint = async ({
  authorization,
  query = {},
} = {}) => {
  const routeIndex = adminRoutes.stack.findIndex(
    (entry) =>
      entry.route &&
      entry.route.path === "/transactions" &&
      entry.route.methods.get
  );

  assert.ok(routeIndex >= 0, "GET /transactions route should exist");

  const handlers = [];

  for (const layer of adminRoutes.stack.slice(0, routeIndex)) {
    if (!layer.route && typeof layer.handle === "function") {
      handlers.push(layer.handle);
    }
  }

  const route = adminRoutes.stack[routeIndex];

  for (const layer of route.route.stack) {
    handlers.push(layer.handle);
  }

  const req = {
    headers: authorization ? { authorization } : {},
    query,
  };
  const res = createRes();

  for (const handler of handlers) {
    let nextCalled = false;

    await handler(req, res, () => {
      nextCalled = true;
    });

    if (!nextCalled || res.body !== null) {
      break;
    }
  }

  return res;
};

const loginAs = (user, token = "Bearer test-token") => {
  joseState.payload = {
    sub: String(user._id),
    email: user.email,
    role: user.role,
  };
  joseState.error = null;

  return token;
};

// ---------------------------------------------------------------------------
// Route registration and access control.
// ---------------------------------------------------------------------------

test("admin transactions route is registered as GET", () => {
  const route = getTransactionsRoute();

  assert.ok(route, "GET /transactions should be registered");
  assert.equal(route.route.methods.get, true);
});

test("admin can retrieve transactions", async () => {
  const admin = createAdmin();
  const transaction = createTransaction();

  setup({ users: [admin], transactions: [transaction] });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 1);
  assert.equal(res.body.data[0].id, String(transaction._id));
  assert.equal(res.body.data[0].vendorId, transaction.vendorId);
  assert.equal(res.body.data[0].vendorName, transaction.vendorName);
  assert.equal(res.body.data[0].vendorEmail, transaction.vendorEmail);
  assert.equal(res.body.data[0].amount, 999);
  assert.equal(res.body.data[0].currency, "usd");
  assert.equal(res.body.data[0].status, "paid");
  assert.equal(res.body.data[0].invoiceId, "in_test_reference");
  assert.equal(
    res.body.data[0].createdAt.toISOString(),
    transaction.createdAt.toISOString()
  );
});

test("unauthenticated requests are rejected", async () => {
  setup({ transactions: [createTransaction()] });

  const res = await invokeTransactionsEndpoint();

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
});

test("customer cannot access admin transactions", async () => {
  const customer = createUser("customer", "customer@example.com");

  setup({ users: [customer], transactions: [createTransaction()] });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(customer),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

test("vendor cannot access admin transactions", async () => {
  const vendor = createUser("vendor", "vendor@example.com");

  setup({ users: [vendor], transactions: [createTransaction()] });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(vendor),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

test("blocked administrator cannot access admin transactions", async () => {
  const admin = createAdmin({ isBlocked: true });

  setup({ users: [admin], transactions: [createTransaction()] });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

// ---------------------------------------------------------------------------
// Pagination, filtering, and empty results.
// ---------------------------------------------------------------------------

test("transactions are paginated and sorted newest first", async () => {
  const admin = createAdmin();
  const transactions = [1, 2, 3, 4, 5].map((day) =>
    createTransaction({
      createdAt: new Date(`2026-01-0${day}T00:00:00.000Z`),
      amountPaid: day * 100,
    })
  );

  setup({ users: [admin], transactions });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
    query: { page: "2", limit: "2" },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results, 2);
  assert.deepEqual(res.body.pagination, {
    page: 2,
    limit: 2,
    total: 5,
    totalPages: 3,
  });
  assert.deepEqual(
    res.body.data.map((item) => item.amount),
    [300, 200]
  );
});

test("transactions can be filtered by status", async () => {
  const admin = createAdmin();
  const paid = createTransaction({ status: "paid", amountPaid: 999 });
  const failed = createTransaction({
    status: "failed",
    amountPaid: 500,
  });

  setup({ users: [admin], transactions: [paid, failed] });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
    query: { status: "paid" },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.pagination.total, 1);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].id, String(paid._id));
  assert.equal(res.body.data[0].status, "paid");
});

test("invalid pagination and status filters return 400", async () => {
  const admin = createAdmin();

  setup({ users: [admin], transactions: [createTransaction()] });

  const badPage = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
    query: { page: "0" },
  });
  const badLimit = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
    query: { limit: "101" },
  });
  const badStatus = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
    query: { status: "not-a-status" },
  });

  assert.equal(badPage.statusCode, 400);
  assert.equal(badLimit.statusCode, 400);
  assert.equal(badStatus.statusCode, 400);
});

test("empty transaction collection returns a valid empty result", async () => {
  const admin = createAdmin();

  setup({ users: [admin], transactions: [] });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 0);
  assert.deepEqual(res.body.data, []);
  assert.deepEqual(res.body.pagination, {
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 0,
  });
});

// ---------------------------------------------------------------------------
// Sensitive data protection.
// ---------------------------------------------------------------------------

test("sensitive Stripe and payment fields are not exposed", async () => {
  const admin = createAdmin();
  const transaction = createTransaction();

  setup({ users: [admin], transactions: [transaction] });

  const res = await invokeTransactionsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);

  const item = res.body.data[0];
  const serialized = JSON.stringify(res.body);

  const forbiddenKeys = [
    "stripeCustomerId",
    "stripeSubscriptionId",
    "stripePaymentIntentId",
    "stripePriceId",
    "stripeEventId",
    "rawStripeObject",
    "stripeSecretKey",
    "webhookSecret",
  ];

  for (const key of forbiddenKeys) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(item, key),
      false,
      `${key} must not be exposed`
    );
  }

  const forbiddenValues = [
    "cus_sensitive_value",
    "sub_sensitive_value",
    "pi_sensitive_value",
    "price_sensitive_value",
    "evt_sensitive_value",
    "sk_test_sensitive_value",
    "whsec_sensitive_value",
  ];

  for (const value of forbiddenValues) {
    assert.equal(
      serialized.includes(value),
      false,
      `${value} must not be exposed`
    );
  }

  for (const key of Object.keys(item)) {
    assert.equal(
      /stripe/i.test(key),
      false,
      `${key} should not use a raw Stripe field name`
    );
  }
});
