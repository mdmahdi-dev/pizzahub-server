const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

// The auth middleware reads this at module load time.
process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

// Keep the shared admin read limiter well above this file's request count.
process.env.RATE_LIMIT_BUSINESS_API_MAX =
  process.env.RATE_LIMIT_BUSINESS_API_MAX || "1000";

const state = {
  users: null,
  menuItems: null,
  orders: null,
  transactions: null,
  failures: {},
  calls: {},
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
      menuItems: state.menuItems,
      orders: state.orders,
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

const applyProjection = (doc, projection) => {
  if (!projection) {
    return doc;
  }

  const projected = {};

  for (const [key, include] of Object.entries(projection)) {
    if (include && Object.prototype.hasOwnProperty.call(doc, key)) {
      projected[key] = doc[key];
    }
  }

  return projected;
};

const matchesCondition = (actual, expected) => {
  if (expected instanceof ObjectId) {
    return String(actual) === String(expected);
  }

  if (expected instanceof Date) {
    return (
      actual instanceof Date &&
      actual.getTime() === expected.getTime()
    );
  }

  if (expected instanceof RegExp) {
    return typeof actual === "string" && expected.test(actual);
  }

  if (
    expected &&
    typeof expected === "object" &&
    !Array.isArray(expected)
  ) {
    if (Object.prototype.hasOwnProperty.call(expected, "$regex")) {
      if (typeof actual !== "string") {
        return false;
      }

      const pattern = new RegExp(
        expected.$regex,
        expected.$options || ""
      );

      return pattern.test(actual);
    }

    if (Object.prototype.hasOwnProperty.call(expected, "$ne")) {
      return (
        actual !== expected.$ne &&
        String(actual) !== String(expected.$ne)
      );
    }
  }

  return actual === expected || String(actual) === String(expected);
};

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return condition.some((part) => matches(doc, part));
    }

    if (key === "$and") {
      return condition.every((part) => matches(doc, part));
    }

    return matchesCondition(doc[key], condition);
  });

const maybeThrow = (collectionName, operation) => {
  const key = `${collectionName}.${operation}`;

  state.calls[key] = (state.calls[key] || 0) + 1;

  const failure = state.failures[key];

  if (!failure) {
    return;
  }

  if (failure instanceof Error) {
    throw failure;
  }

  if (failure.onCall && state.calls[key] !== failure.onCall) {
    return;
  }

  throw failure.error || failure;
};

const compareValues = (a, b) => {
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() - b.getTime();
  }

  if (a === b) {
    return 0;
  }

  if (a === undefined || a === null) {
    return -1;
  }

  if (b === undefined || b === null) {
    return 1;
  }

  return a < b ? -1 : a > b ? 1 : 0;
};

class FakeCollection {
  constructor(name, docs = []) {
    this.name = name;
    this.docs = docs;
  }

  async findOne(filter = {}, options = {}) {
    maybeThrow(this.name, "findOne");

    const doc = this.docs.find((item) => matches(item, filter));

    if (!doc) {
      return null;
    }

    return applyProjection(cloneDoc(doc), options.projection);
  }

  async findOneAndUpdate(filter = {}, update = {}) {
    maybeThrow(this.name, "findOneAndUpdate");

    const doc = this.docs.find((item) => matches(item, filter));

    if (!doc) {
      return null;
    }

    if (update.$set) {
      Object.assign(doc, update.$set);
    }

    if (update.$unset) {
      for (const key of Object.keys(update.$unset)) {
        delete doc[key];
      }
    }

    return cloneDoc(doc);
  }

  async countDocuments(filter = {}) {
    maybeThrow(this.name, "countDocuments");

    return this.docs.filter((doc) => matches(doc, filter)).length;
  }

  find(filter = {}) {
    maybeThrow(this.name, "find");

    const collection = this;

    return {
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
          matches(doc, filter)
        );

        if (this.sortSpec) {
          const entries = Object.entries(this.sortSpec);

          docs = docs.slice().sort((a, b) => {
            for (const [key, direction] of entries) {
              const comparison = compareValues(a[key], b[key]);

              if (comparison !== 0) {
                return comparison * direction;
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

        return docs.map((doc) =>
          applyProjection(cloneDoc(doc), this.projection)
        );
      },
    };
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

const createUser = ({
  role = "customer",
  name = "Test User",
  email = `user-${new ObjectId().toHexString()}@example.com`,
  createdAt = new Date("2026-01-01T00:00:00.000Z"),
  ...overrides
} = {}) => ({
  _id: new ObjectId(),
  name,
  email,
  role,
  isBlocked: false,
  createdAt,
  password: "hashed-password-value",
  passwordHash: "hashed-password-value",
  accessToken: "sensitive-access-token",
  refreshToken: "sensitive-refresh-token",
  sessionToken: "sensitive-session-token",
  stripeCustomerId: "cus_sensitive_value",
  stripeSubscriptionId: "sub_sensitive_value",
  stripeSecretKey: "sk_test_sensitive_value",
  internalNotes: "sensitive-internal-notes",
  ...overrides,
});

const createAdmin = (overrides = {}) =>
  createUser({
    role: "admin",
    name: "Admin User",
    email: `admin-${new ObjectId().toHexString()}@example.com`,
    ...overrides,
  });

const createMenuItem = (status, createdAt, overrides = {}) => ({
  _id: new ObjectId(),
  name: "Pizza",
  description: "Cheese pizza",
  category: "Pizza",
  location: "Dhaka",
  price: 12.5,
  imageUrl: "https://imgbb.test/pizza.png",
  vendorId: String(new ObjectId()),
  vendorName: "Pizza Place",
  status,
  isActive: true,
  createdAt,
  updatedAt: createdAt,
  ...overrides,
});

const createTransaction = (overrides = {}) => ({
  _id: new ObjectId(),
  type: "vendor_subscription",
  provider: "stripe",
  description: "Vendor Premium subscription payment",
  status: "paid",
  vendorId: String(new ObjectId()),
  vendorName: "Pizza Place",
  vendorEmail: "vendor@example.com",
  plan: "premium",
  amountPaid: 999,
  currency: "usd",
  billingReason: "subscription_cycle",
  stripeCustomerId: "cus_sensitive_value",
  stripeSubscriptionId: "sub_sensitive_value",
  stripeInvoiceId: "in_test_reference",
  stripePaymentIntentId: "pi_sensitive_value",
  stripePriceId: "price_sensitive_value",
  stripeEventId: "evt_sensitive_value",
  rawStripeObject: { customer: "cus_sensitive_value" },
  stripeSecretKey: "sk_test_sensitive_value",
  webhookSecret: "whsec_sensitive_value",
  periodStart: new Date("2026-01-01T00:00:00.000Z"),
  periodEnd: new Date("2026-02-01T00:00:00.000Z"),
  paidAt: new Date("2026-01-01T00:00:00.000Z"),
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  ...overrides,
});

const setup = ({
  users = [],
  menuItems = [],
  orders = [],
  transactions = [],
  failures = {},
} = {}) => {
  state.failures = failures;
  state.calls = {};
  state.users = new FakeCollection("users", users);
  state.menuItems = new FakeCollection("menuItems", menuItems);
  state.orders = new FakeCollection("orders", orders);
  state.transactions = new FakeCollection(
    "transactions",
    transactions
  );
};

const findRoute = (method, path) =>
  adminRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === path &&
      entry.route.methods[method]
  );

const invokeAdminEndpoint = async ({
  method,
  path,
  authorization,
  params = {},
  query = {},
  body = {},
}) => {
  const routeIndex = adminRoutes.stack.findIndex(
    (entry) =>
      entry.route &&
      entry.route.path === path &&
      entry.route.methods[method]
  );

  assert.ok(
    routeIndex >= 0,
    `${method.toUpperCase()} ${path} route should exist`
  );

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
    method: method.toUpperCase(),
    headers: authorization ? { authorization } : {},
    params,
    query,
    body,
    ip: "127.0.0.1",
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

const invokeSilently = async (options) => {
  const originalError = console.error;
  console.error = () => {};

  try {
    return await invokeAdminEndpoint(options);
  } finally {
    console.error = originalError;
  }
};

// ---------------------------------------------------------------------------
// Route registration.
// ---------------------------------------------------------------------------

test("admin menu, user list, and user detail routes are registered", () => {
  assert.ok(findRoute("get", "/menu"));
  assert.ok(findRoute("get", "/users"));
  assert.ok(findRoute("get", "/users/:id"));
});

// ---------------------------------------------------------------------------
// Admin menu listing.
// ---------------------------------------------------------------------------

test("admin menu listing requires an unblocked administrator", async () => {
  const admin = createAdmin();
  const blockedAdmin = createAdmin({ isBlocked: true });
  const customer = createUser({ role: "customer" });
  const vendor = createUser({ role: "vendor" });

  setup({ users: [admin, blockedAdmin, customer, vendor] });

  const unauthenticated = await invokeAdminEndpoint({
    method: "get",
    path: "/menu",
  });

  assert.equal(unauthenticated.statusCode, 401);

  for (const user of [customer, vendor, blockedAdmin]) {
    const res = await invokeAdminEndpoint({
      method: "get",
      path: "/menu",
      authorization: loginAs(user),
    });

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  }
});

test("admin menu defaults to pending items sorted newest first", async () => {
  const admin = createAdmin();
  const olderPending = createMenuItem(
    "pending",
    new Date("2026-01-01T00:00:00.000Z")
  );
  const newerPending = createMenuItem(
    "pending",
    new Date("2026-02-01T00:00:00.000Z")
  );
  const approved = createMenuItem(
    "approved",
    new Date("2026-03-01T00:00:00.000Z")
  );
  const rejected = createMenuItem(
    "rejected",
    new Date("2026-04-01T00:00:00.000Z")
  );

  setup({
    users: [admin],
    menuItems: [olderPending, newerPending, approved, rejected],
  });

  const res = await invokeAdminEndpoint({
    method: "get",
    path: "/menu",
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 2);
  assert.deepEqual(
    res.body.data.map((item) => String(item._id)),
    [String(newerPending._id), String(olderPending._id)]
  );
});

test("admin menu filters by approved, rejected, and all statuses", async () => {
  const admin = createAdmin();
  const pending = createMenuItem(
    "pending",
    new Date("2026-01-01T00:00:00.000Z")
  );
  const approved = createMenuItem(
    "approved",
    new Date("2026-02-01T00:00:00.000Z")
  );
  const rejected = createMenuItem(
    "rejected",
    new Date("2026-03-01T00:00:00.000Z")
  );

  setup({
    users: [admin],
    menuItems: [pending, approved, rejected],
  });

  const approvedRes = await invokeAdminEndpoint({
    method: "get",
    path: "/menu",
    authorization: loginAs(admin),
    query: { status: " APPROVED " },
  });

  assert.equal(approvedRes.statusCode, 200);
  assert.equal(approvedRes.body.results, 1);
  assert.equal(
    String(approvedRes.body.data[0]._id),
    String(approved._id)
  );

  const rejectedRes = await invokeAdminEndpoint({
    method: "get",
    path: "/menu",
    authorization: loginAs(admin),
    query: { status: "rejected" },
  });

  assert.equal(rejectedRes.statusCode, 200);
  assert.equal(rejectedRes.body.results, 1);
  assert.equal(
    String(rejectedRes.body.data[0]._id),
    String(rejected._id)
  );

  const allRes = await invokeAdminEndpoint({
    method: "get",
    path: "/menu",
    authorization: loginAs(admin),
    query: { status: "all" },
  });

  assert.equal(allRes.statusCode, 200);
  assert.equal(allRes.body.results, 3);
  assert.deepEqual(
    allRes.body.data.map((item) => String(item._id)),
    [String(rejected._id), String(approved._id), String(pending._id)]
  );
});

test("admin menu rejects invalid status filters", async () => {
  const admin = createAdmin();

  setup({ users: [admin] });

  for (const status of ["archived", "PENDING!", "unknown"]) {
    const res = await invokeAdminEndpoint({
      method: "get",
      path: "/menu",
      authorization: loginAs(admin),
      query: { status },
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "Invalid status filter. Use pending, approved, rejected, or all."
    );
  }
});

test("admin menu returns an empty result for no matching items", async () => {
  const admin = createAdmin();

  setup({
    users: [admin],
    menuItems: [
      createMenuItem(
        "approved",
        new Date("2026-01-01T00:00:00.000Z")
      ),
    ],
  });

  const res = await invokeAdminEndpoint({
    method: "get",
    path: "/menu",
    authorization: loginAs(admin),
    query: { status: "pending" },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 0);
  assert.deepEqual(res.body.data, []);
});

test("admin menu database failures return a safe error", async () => {
  const admin = createAdmin();

  setup({
    users: [admin],
    failures: {
      "menuItems.find": new Error(
        "MongoServerError: secret menu failure"
      ),
    },
  });

  const res = await invokeSilently({
    method: "get",
    path: "/menu",
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to fetch menu items.");
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
});

test("admin menu review rejects invalid IDs and database failures safely", async () => {
  const admin = createAdmin();
  const item = createMenuItem(
    "pending",
    new Date("2026-01-01T00:00:00.000Z")
  );

  setup({ users: [admin], menuItems: [item] });

  for (const action of ["approve", "reject"]) {
    const invalid = await invokeAdminEndpoint({
      method: "patch",
      path: `/menu/:id/${action}`,
      authorization: loginAs(admin),
      params: { id: "not-an-object-id" },
    });

    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.body.message, "Invalid menu item ID.");
  }

  const cases = [
    {
      action: "approve",
      message: "Failed to approve the menu item.",
    },
    {
      action: "reject",
      message: "Failed to reject the menu item.",
    },
  ];

  for (const testCase of cases) {
    setup({
      users: [admin],
      menuItems: [item],
      failures: {
        "menuItems.findOneAndUpdate": new Error(
          "MongoServerError: secret review failure"
        ),
      },
    });

    const res = await invokeSilently({
      method: "patch",
      path: `/menu/:id/${testCase.action}`,
      authorization: loginAs(admin),
      params: { id: String(item._id) },
    });

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, testCase.message);
    assert.equal(
      JSON.stringify(res.body).includes("secret"),
      false
    );
  }
});

// ---------------------------------------------------------------------------
// Admin user listing, search, filters, pagination, and detail.
// ---------------------------------------------------------------------------

test("admin user endpoints require an unblocked administrator", async () => {
  const admin = createAdmin();
  const blockedAdmin = createAdmin({ isBlocked: true });
  const customer = createUser({ role: "customer" });
  const vendor = createUser({ role: "vendor" });
  const target = createUser({ role: "customer" });

  setup({
    users: [admin, blockedAdmin, customer, vendor, target],
  });

  const endpoints = [
    { path: "/users", params: {} },
    { path: "/users/:id", params: { id: String(target._id) } },
  ];

  for (const endpoint of endpoints) {
    const unauthenticated = await invokeAdminEndpoint({
      method: "get",
      path: endpoint.path,
      params: endpoint.params,
    });

    assert.equal(unauthenticated.statusCode, 401);

    for (const user of [customer, vendor, blockedAdmin]) {
      const res = await invokeAdminEndpoint({
        method: "get",
        path: endpoint.path,
        authorization: loginAs(user),
        params: endpoint.params,
      });

      assert.equal(res.statusCode, 403);
      assert.equal(res.body.success, false);
    }
  }
});

test("admin lists users with safe fields and default pagination", async () => {
  const admin = createAdmin({
    createdAt: new Date("2025-12-31T00:00:00.000Z"),
  });
  const older = createUser({
    role: "customer",
    name: "Older User",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const newer = createUser({
    role: "vendor",
    name: "Newer User",
    businessName: "Newer Pizza",
    createdAt: new Date("2026-02-01T00:00:00.000Z"),
  });

  setup({ users: [admin, older, newer] });

  const res = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 3);
  assert.deepEqual(res.body.pagination, {
    page: 1,
    limit: 20,
    total: 3,
    totalPages: 1,
  });
  assert.deepEqual(
    res.body.data.map((user) => user.id),
    [String(newer._id), String(older._id), String(admin._id)]
  );

  const safeKeys = [
    "id",
    "name",
    "email",
    "role",
    "businessName",
    "subscriptionPlan",
    "subscriptionExpiresAt",
    "isBlocked",
    "blockedAt",
    "blockedBy",
    "createdAt",
  ];

  for (const user of res.body.data) {
    assert.deepEqual(Object.keys(user).sort(), safeKeys.slice().sort());
  }

  assert.equal(res.body.data[0].businessName, "Newer Pizza");
  assert.equal(res.body.data[1].subscriptionPlan, "free");

  const serialized = JSON.stringify(res.body);

  for (const value of [
    "hashed-password-value",
    "sensitive-access-token",
    "sensitive-refresh-token",
    "sensitive-session-token",
    "cus_sensitive_value",
    "sub_sensitive_value",
    "sk_test_sensitive_value",
    "sensitive-internal-notes",
  ]) {
    assert.equal(
      serialized.includes(value),
      false,
      `${value} must not be exposed`
    );
  }
});

test("admin user search matches name and email case-insensitively", async () => {
  const admin = createAdmin({ name: "Admin User" });
  const alice = createUser({
    name: "Alice Kumar",
    email: "alice@example.com",
  });
  const bob = createUser({
    name: "Bob Smith",
    email: "bob@other.test",
  });

  setup({ users: [admin, alice, bob] });

  const byName = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { search: "  alice  " },
  });

  assert.equal(byName.statusCode, 200);
  assert.equal(byName.body.results, 1);
  assert.equal(byName.body.data[0].id, String(alice._id));

  const byEmail = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { search: "BOB@OTHER" },
  });

  assert.equal(byEmail.statusCode, 200);
  assert.equal(byEmail.body.results, 1);
  assert.equal(byEmail.body.data[0].id, String(bob._id));
});

test("admin user search treats regex metacharacters literally", async () => {
  const admin = createAdmin();
  const literalPlus = createUser({
    name: "a+b Pizza",
    email: "plus@example.com",
  });
  const repeatedA = createUser({
    name: "aaab Pizza",
    email: "aaa@example.com",
  });
  const literalDot = createUser({
    name: "A.B Pizza",
    email: "dot@example.com",
  });
  const anyCharacter = createUser({
    name: "AXB Pizza",
    email: "axb@example.com",
  });

  setup({
    users: [
      admin,
      literalPlus,
      repeatedA,
      literalDot,
      anyCharacter,
    ],
  });

  const plusSearch = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { search: "a+b" },
  });

  assert.equal(plusSearch.statusCode, 200);
  assert.equal(plusSearch.body.results, 1);
  assert.equal(
    plusSearch.body.data[0].id,
    String(literalPlus._id)
  );

  const dotSearch = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { search: "A.B" },
  });

  assert.equal(dotSearch.statusCode, 200);
  assert.equal(dotSearch.body.results, 1);
  assert.equal(dotSearch.body.data[0].id, String(literalDot._id));

  const wildcardSearch = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { search: ".*" },
  });

  assert.equal(wildcardSearch.statusCode, 200);
  assert.equal(wildcardSearch.body.results, 0);
  assert.deepEqual(wildcardSearch.body.data, []);
});

test("admin user role filter is case-insensitive and validated", async () => {
  const admin = createAdmin();
  const customer = createUser({ role: "customer" });
  const vendor = createUser({ role: "vendor" });

  setup({ users: [admin, customer, vendor] });

  const vendorRes = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { role: " VENDOR " },
  });

  assert.equal(vendorRes.statusCode, 200);
  assert.equal(vendorRes.body.results, 1);
  assert.equal(vendorRes.body.data[0].id, String(vendor._id));

  const invalidRole = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { role: "superadmin" },
  });

  assert.equal(invalidRole.statusCode, 400);
  assert.equal(
    invalidRole.body.message,
    "Invalid role filter. Use customer, vendor, or admin."
  );

  const nonStringRole = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { role: ["vendor"] },
  });

  assert.equal(nonStringRole.statusCode, 400);
  assert.equal(nonStringRole.body.message, "Invalid role filter.");
});

test("admin user search rejects invalid input", async () => {
  const admin = createAdmin();

  setup({ users: [admin] });

  const tooLong = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { search: "a".repeat(101) },
  });

  assert.equal(tooLong.statusCode, 400);
  assert.equal(
    tooLong.body.message,
    "Search cannot exceed 100 characters."
  );

  const nonString = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { search: ["alice"] },
  });

  assert.equal(nonString.statusCode, 400);
  assert.equal(nonString.body.message, "Search must be a string.");
});

test("admin user pagination handles boundaries and metadata", async () => {
  const admin = createAdmin({
    createdAt: new Date("2025-12-31T00:00:00.000Z"),
  });
  const users = [1, 2, 3, 4, 5].map((day) =>
    createUser({
      name: `User ${day}`,
      createdAt: new Date(`2026-01-0${day}T00:00:00.000Z`),
    })
  );

  setup({ users: [admin, ...users] });

  const secondPage = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { page: "2", limit: "2" },
  });

  assert.equal(secondPage.statusCode, 200);
  assert.equal(secondPage.body.results, 2);
  assert.deepEqual(secondPage.body.pagination, {
    page: 2,
    limit: 2,
    total: 6,
    totalPages: 3,
  });
  assert.deepEqual(
    secondPage.body.data.map((user) => user.name),
    ["User 3", "User 2"]
  );

  const lastPage = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { page: "3", limit: "2" },
  });

  assert.equal(lastPage.statusCode, 200);
  assert.equal(lastPage.body.results, 2);
  assert.deepEqual(
    lastPage.body.data.map((user) => user.name),
    ["User 1", "Admin User"]
  );

  const beyondLastPage = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { page: "4", limit: "2" },
  });

  assert.equal(beyondLastPage.statusCode, 200);
  assert.equal(beyondLastPage.body.results, 0);
  assert.deepEqual(beyondLastPage.body.data, []);
  assert.deepEqual(beyondLastPage.body.pagination, {
    page: 4,
    limit: 2,
    total: 6,
    totalPages: 3,
  });

  const maximumLimit = await invokeAdminEndpoint({
    method: "get",
    path: "/users",
    authorization: loginAs(admin),
    query: { limit: "100" },
  });

  assert.equal(maximumLimit.statusCode, 200);
  assert.equal(maximumLimit.body.results, 6);
  assert.equal(maximumLimit.body.pagination.limit, 100);
  assert.equal(maximumLimit.body.pagination.totalPages, 1);
});

test("admin user pagination rejects malformed and out-of-range values", async () => {
  const admin = createAdmin();

  setup({ users: [admin] });

  const cases = [
    { query: { page: "abc" }, message: "Page must be a whole number." },
    { query: { page: "1.5" }, message: "Page must be a whole number." },
    { query: { page: "-1" }, message: "Page must be a whole number." },
    { query: { page: "" }, message: "Page must be a whole number." },
    {
      query: { page: "1000001" },
      message: "Page must be between 1 and 1000000.",
    },
    { query: { limit: "abc" }, message: "Limit must be a whole number." },
    { query: { limit: "1.5" }, message: "Limit must be a whole number." },
    { query: { limit: "-1" }, message: "Limit must be a whole number." },
    { query: { limit: "" }, message: "Limit must be a whole number." },
    {
      query: { limit: "0" },
      message: "Limit must be between 1 and 100.",
    },
  ];

  for (const testCase of cases) {
    const res = await invokeAdminEndpoint({
      method: "get",
      path: "/users",
      authorization: loginAs(admin),
      query: testCase.query,
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, testCase.message);
  }
});

test("admin retrieves a user by ID with safe fields", async () => {
  const admin = createAdmin();
  const target = createUser({
    role: "vendor",
    name: "Vendor Owner",
    email: "vendor-owner@example.com",
    businessName: "Vendor Pizza",
    subscriptionPlan: "premium",
    subscriptionExpiresAt: new Date("2026-12-31T00:00:00.000Z"),
    isBlocked: true,
    blockedAt: new Date("2026-02-01T00:00:00.000Z"),
    blockedBy: String(admin._id),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });

  setup({ users: [admin, target] });

  const res = await invokeAdminEndpoint({
    method: "get",
    path: "/users/:id",
    authorization: loginAs(admin),
    params: { id: String(target._id) },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.data, {
    id: String(target._id),
    name: "Vendor Owner",
    email: "vendor-owner@example.com",
    role: "vendor",
    businessName: "Vendor Pizza",
    subscriptionPlan: "premium",
    subscriptionExpiresAt: new Date("2026-12-31T00:00:00.000Z"),
    isBlocked: true,
    blockedAt: new Date("2026-02-01T00:00:00.000Z"),
    blockedBy: String(admin._id),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });

  const serialized = JSON.stringify(res.body);

  for (const value of [
    "hashed-password-value",
    "sensitive-access-token",
    "sensitive-refresh-token",
    "sensitive-session-token",
    "cus_sensitive_value",
    "sub_sensitive_value",
    "sk_test_sensitive_value",
    "sensitive-internal-notes",
  ]) {
    assert.equal(
      serialized.includes(value),
      false,
      `${value} must not be exposed`
    );
  }
});

test("admin user detail rejects invalid and missing IDs", async () => {
  const admin = createAdmin();

  setup({ users: [admin] });

  const invalid = await invokeAdminEndpoint({
    method: "get",
    path: "/users/:id",
    authorization: loginAs(admin),
    params: { id: "not-an-object-id" },
  });

  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.message, "Invalid user ID.");

  const missing = await invokeAdminEndpoint({
    method: "get",
    path: "/users/:id",
    authorization: loginAs(admin),
    params: { id: String(new ObjectId()) },
  });

  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.message, "User not found.");
});

test("admin user list database failures return safe errors", async () => {
  const admin = createAdmin();

  const cases = [
    {
      name: "count",
      failures: {
        "users.countDocuments": new Error(
          "MongoServerError: secret user count failure"
        ),
      },
    },
    {
      name: "find",
      failures: {
        "users.find": new Error(
          "MongoServerError: secret user find failure"
        ),
      },
    },
  ];

  for (const testCase of cases) {
    setup({
      users: [admin],
      failures: testCase.failures,
    });

    const res = await invokeSilently({
      method: "get",
      path: "/users",
      authorization: loginAs(admin),
    });

    assert.equal(res.statusCode, 500, testCase.name);
    assert.equal(res.body.success, false, testCase.name);
    assert.equal(
      res.body.message,
      "Failed to fetch users.",
      testCase.name
    );
    assert.equal(
      JSON.stringify(res.body).includes("secret"),
      false,
      testCase.name
    );
  }
});

test("admin user detail database failure returns a safe error", async () => {
  const admin = createAdmin();
  const target = createUser();

  setup({
    users: [admin, target],
    failures: {
      "users.findOne": {
        onCall: 3,
        error: new Error(
          "MongoServerError: secret user detail failure"
        ),
      },
    },
  });

  const res = await invokeSilently({
    method: "get",
    path: "/users/:id",
    authorization: loginAs(admin),
    params: { id: String(target._id) },
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to fetch the user.");
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
});

// ---------------------------------------------------------------------------
// Admin transactions: missing filter, pagination, and failure coverage.
// ---------------------------------------------------------------------------

test("admin transaction status filters trim, lowercase, and accept all", async () => {
  const admin = createAdmin();
  const paid = createTransaction({ status: "paid" });
  const failed = createTransaction({ status: "failed" });
  const pending = createTransaction({ status: "pending" });

  setup({
    users: [admin],
    transactions: [paid, failed, pending],
  });

  const trimmed = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { status: " PAID " },
  });

  assert.equal(trimmed.statusCode, 200);
  assert.equal(trimmed.body.pagination.total, 1);
  assert.equal(trimmed.body.data[0].id, String(paid._id));

  const mixedCase = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { status: "Failed" },
  });

  assert.equal(mixedCase.statusCode, 200);
  assert.equal(mixedCase.body.pagination.total, 1);
  assert.equal(mixedCase.body.data[0].id, String(failed._id));

  const all = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { status: "all" },
  });

  assert.equal(all.statusCode, 200);
  assert.equal(all.body.pagination.total, 3);

  const blank = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { status: "   " },
  });

  assert.equal(blank.statusCode, 200);
  assert.equal(blank.body.pagination.total, 3);
});

test("admin transaction status rejects non-string values", async () => {
  const admin = createAdmin();

  setup({ users: [admin], transactions: [createTransaction()] });

  const res = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { status: ["paid"] },
  });

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Invalid status filter.");
});

test("admin transaction pagination handles boundaries beyond the last page", async () => {
  const admin = createAdmin();
  const transactions = [1, 2, 3].map((day) =>
    createTransaction({
      createdAt: new Date(`2026-01-0${day}T00:00:00.000Z`),
      amountPaid: day * 100,
    })
  );

  setup({ users: [admin], transactions });

  const secondPage = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { page: "2", limit: "2" },
  });

  assert.equal(secondPage.statusCode, 200);
  assert.equal(secondPage.body.results, 1);
  assert.equal(secondPage.body.data[0].amount, 100);
  assert.deepEqual(secondPage.body.pagination, {
    page: 2,
    limit: 2,
    total: 3,
    totalPages: 2,
  });

  const beyondLastPage = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { page: "3", limit: "2" },
  });

  assert.equal(beyondLastPage.statusCode, 200);
  assert.equal(beyondLastPage.body.results, 0);
  assert.deepEqual(beyondLastPage.body.data, []);
  assert.deepEqual(beyondLastPage.body.pagination, {
    page: 3,
    limit: 2,
    total: 3,
    totalPages: 2,
  });

  const maximumLimit = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
    query: { limit: "100" },
  });

  assert.equal(maximumLimit.statusCode, 200);
  assert.equal(maximumLimit.body.results, 3);
  assert.equal(maximumLimit.body.pagination.limit, 100);
  assert.equal(maximumLimit.body.pagination.totalPages, 1);
});

test("admin transaction pagination rejects malformed and out-of-range values", async () => {
  const admin = createAdmin();

  setup({ users: [admin], transactions: [createTransaction()] });

  const cases = [
    { query: { page: "abc" }, message: "Page must be a whole number." },
    { query: { page: "1.5" }, message: "Page must be a whole number." },
    { query: { page: "-1" }, message: "Page must be a whole number." },
    { query: { page: "" }, message: "Page must be a whole number." },
    {
      query: { page: "1000001" },
      message: "Page must be between 1 and 1000000.",
    },
    { query: { limit: "abc" }, message: "Limit must be a whole number." },
    { query: { limit: "1.5" }, message: "Limit must be a whole number." },
    { query: { limit: "-1" }, message: "Limit must be a whole number." },
    { query: { limit: "" }, message: "Limit must be a whole number." },
    {
      query: { limit: "0" },
      message: "Limit must be between 1 and 100.",
    },
  ];

  for (const testCase of cases) {
    const res = await invokeAdminEndpoint({
      method: "get",
      path: "/transactions",
      authorization: loginAs(admin),
      query: testCase.query,
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, testCase.message);
  }
});

test("admin transaction serialization normalizes missing fields safely", async () => {
  const admin = createAdmin();
  const sparse = {
    _id: new ObjectId(),
    status: "paid",
    amountPaid: "not-a-number",
    vendorId: null,
    description: undefined,
    createdAt: undefined,
  };

  setup({ users: [admin], transactions: [sparse] });

  const res = await invokeAdminEndpoint({
    method: "get",
    path: "/transactions",
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results, 1);

  const item = res.body.data[0];

  assert.equal(item.id, String(sparse._id));
  assert.equal(item.type, null);
  assert.equal(item.provider, null);
  assert.equal(item.description, "");
  assert.equal(item.status, "paid");
  assert.equal(item.vendorId, null);
  assert.equal(item.vendorName, "");
  assert.equal(item.vendorEmail, "");
  assert.equal(item.plan, null);
  assert.equal(item.amount, 0);
  assert.equal(item.amountPaid, 0);
  assert.equal(item.currency, "");
  assert.equal(item.billingReason, null);
  assert.equal(item.invoiceId, null);
  assert.equal(item.periodStart, null);
  assert.equal(item.periodEnd, null);
  assert.equal(item.paidAt, null);
  assert.equal(item.createdAt, null);
  assert.equal(item.updatedAt, null);
});

test("admin transaction database failures return safe errors", async () => {
  const admin = createAdmin();

  const cases = [
    {
      name: "count",
      failures: {
        "transactions.countDocuments": new Error(
          "MongoServerError: secret transaction count failure"
        ),
      },
    },
    {
      name: "find",
      failures: {
        "transactions.find": new Error(
          "MongoServerError: secret transaction find failure"
        ),
      },
    },
  ];

  for (const testCase of cases) {
    setup({
      users: [admin],
      transactions: [createTransaction()],
      failures: testCase.failures,
    });

    const res = await invokeSilently({
      method: "get",
      path: "/transactions",
      authorization: loginAs(admin),
    });

    assert.equal(res.statusCode, 500, testCase.name);
    assert.equal(res.body.success, false, testCase.name);
    assert.equal(
      res.body.message,
      "Failed to fetch transactions.",
      testCase.name
    );
    assert.equal(
      JSON.stringify(res.body).includes("secret"),
      false,
      testCase.name
    );
  }
});
