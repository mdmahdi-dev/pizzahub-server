const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

// The auth middleware reads this at module load time.
process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

const state = {
  users: null,
  menuItems: null,
  orders: null,
  failures: {},
};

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
      transactions: {},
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

const vendorRoutes = require("../src/routes/vendor.routes");

const cloneDoc = (doc) => (doc ? { ...doc } : null);

const matchesOperator = (actual, operator, expected) => {
  switch (operator) {
    case "$ne":
      return actual !== expected && String(actual) !== String(expected);
    case "$exists":
      return expected ? actual !== undefined : actual === undefined;
    case "$in":
      return (
        Array.isArray(expected) &&
        expected.some(
          (value) => actual === value || String(actual) === String(value)
        )
      );
    default:
      return false;
  }
};

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];

    if (expected instanceof ObjectId) {
      return String(actual) === String(expected);
    }

    if (expected instanceof Date) {
      return (
        actual instanceof Date &&
        actual.getTime() === expected.getTime()
      );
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

const maybeThrow = (collectionName, operation) => {
  const error = state.failures[`${collectionName}.${operation}`];

  if (error) {
    throw error;
  }
};

class FakeCollection {
  constructor(name, docs = []) {
    this.name = name;
    this.docs = docs;
  }

  async findOne(filter = {}) {
    maybeThrow(this.name, "findOne");

    return cloneDoc(
      this.docs.find((doc) => matches(doc, filter))
    );
  }

  async insertOne(doc) {
    maybeThrow(this.name, "insertOne");

    const stored = {
      ...doc,
      _id: doc._id || new ObjectId(),
    };

    this.docs.push(stored);

    return { insertedId: stored._id };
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

  async deleteOne(filter = {}) {
    maybeThrow(this.name, "deleteOne");

    const index = this.docs.findIndex((doc) =>
      matches(doc, filter)
    );

    if (index === -1) {
      return { deletedCount: 0 };
    }

    this.docs.splice(index, 1);

    return { deletedCount: 1 };
  }

  find(filter = {}) {
    maybeThrow(this.name, "find");

    const collection = this;

    return {
      sortSpec: null,

      sort(sortSpec) {
        this.sortSpec = sortSpec;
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
              const aValue = a[key];
              const bValue = b[key];

              if (
                aValue instanceof Date &&
                bValue instanceof Date
              ) {
                const difference =
                  aValue.getTime() - bValue.getTime();

                if (difference !== 0) {
                  return difference * direction;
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

        return docs.map(cloneDoc);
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

const createVendor = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Vendor Owner",
  email: `vendor-${new ObjectId().toHexString()}@example.com`,
  businessName: "Pizza Place",
  role: "vendor",
  isBlocked: false,
  ...overrides,
});

const createCustomer = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Customer",
  email: `customer-${new ObjectId().toHexString()}@example.com`,
  role: "customer",
  isBlocked: false,
  ...overrides,
});

const createAdmin = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Admin",
  email: `admin-${new ObjectId().toHexString()}@example.com`,
  role: "admin",
  isBlocked: false,
  ...overrides,
});

const createOrder = (vendorId, overrides = {}) => ({
  _id: new ObjectId(),
  vendorId: String(vendorId),
  vendorName: "Pizza Place",
  customerId: String(new ObjectId()),
  customerName: "Customer",
  customerEmail: "customer@example.com",
  menuItemId: String(new ObjectId()),
  itemName: "Margherita",
  unitPrice: 12.5,
  quantity: 2,
  totalPrice: 25,
  deliveryAddress: "123 Example Street",
  deliveryDate: new Date("2026-02-01T00:00:00.000Z"),
  message: "",
  status: "pending",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  ...overrides,
});

const setup = ({
  users = [],
  orders = [],
  failures = {},
} = {}) => {
  state.failures = failures;
  state.users = new FakeCollection("users", users);
  state.menuItems = new FakeCollection("menuItems", []);
  state.orders = new FakeCollection("orders", orders);
};

const findRoute = (method, path) =>
  vendorRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === path &&
      entry.route.methods[method]
  );

const invokeVendorEndpoint = async ({
  method,
  path,
  authorization,
  body = {},
  params = {},
  query = {},
}) => {
  const routeIndex = vendorRoutes.stack.findIndex(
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

  for (const layer of vendorRoutes.stack.slice(0, routeIndex)) {
    if (!layer.route && typeof layer.handle === "function") {
      handlers.push(layer.handle);
    }
  }

  const route = vendorRoutes.stack[routeIndex];

  for (const layer of route.route.stack) {
    handlers.push(layer.handle);
  }

  const req = {
    method: method.toUpperCase(),
    headers: authorization ? { authorization } : {},
    body,
    params,
    query,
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
    if (typeof options === "function") {
      return await options();
    }

    return await invokeVendorEndpoint(options);
  } finally {
    console.error = originalError;
  }
};

const findStoredOrder = (orderId) =>
  state.orders.docs.find(
    (doc) => String(doc._id) === String(orderId)
  );

// ---------------------------------------------------------------------------
// Route registration and access control.
// ---------------------------------------------------------------------------

test("vendor order routes are registered", () => {
  assert.ok(findRoute("get", "/orders"));
  assert.ok(findRoute("get", "/orders/:id"));
  assert.ok(findRoute("patch", "/orders/:id/accept"));
  assert.ok(findRoute("patch", "/orders/:id/reject"));
});

test("unauthenticated and non-vendor users cannot access vendor orders", async () => {
  const vendor = createVendor();
  const customer = createCustomer();
  const admin = createAdmin();

  setup({ users: [vendor, customer, admin] });

  const unauthenticated = await invokeVendorEndpoint({
    method: "get",
    path: "/orders",
  });

  assert.equal(unauthenticated.statusCode, 401);

  for (const user of [customer, admin]) {
    const res = await invokeVendorEndpoint({
      method: "get",
      path: "/orders",
      authorization: loginAs(user),
    });

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  }
});

test("blocked vendors cannot access vendor orders", async () => {
  const vendor = createVendor({ isBlocked: true });

  setup({ users: [vendor] });

  const res = await invokeVendorEndpoint({
    method: "get",
    path: "/orders",
    authorization: loginAs(vendor),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Your account has been blocked.");
});

// ---------------------------------------------------------------------------
// Listing, filtering, and ownership.
// ---------------------------------------------------------------------------

test("vendor retrieves only their own orders newest first", async () => {
  const vendor = createVendor();
  const otherVendor = createVendor();
  const older = createOrder(vendor._id, {
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const newer = createOrder(vendor._id, {
    createdAt: new Date("2026-02-01T00:00:00.000Z"),
  });
  const other = createOrder(otherVendor._id, {
    createdAt: new Date("2026-03-01T00:00:00.000Z"),
  });

  setup({
    users: [vendor, otherVendor],
    orders: [older, newer, other],
  });

  const res = await invokeVendorEndpoint({
    method: "get",
    path: "/orders",
    authorization: loginAs(vendor),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 2);
  assert.deepEqual(
    res.body.data.map((order) => String(order._id)),
    [String(newer._id), String(older._id)]
  );
});

test("vendor can filter orders by status", async () => {
  const vendor = createVendor();
  const pending = createOrder(vendor._id, { status: "pending" });
  const accepted = createOrder(vendor._id, { status: "accepted" });
  const rejected = createOrder(vendor._id, { status: "rejected" });

  setup({ users: [vendor], orders: [pending, accepted, rejected] });

  const res = await invokeVendorEndpoint({
    method: "get",
    path: "/orders",
    authorization: loginAs(vendor),
    query: { status: " ACCEPTED " },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.results, 1);
  assert.equal(String(res.body.data[0]._id), String(accepted._id));

  const invalid = await invokeVendorEndpoint({
    method: "get",
    path: "/orders",
    authorization: loginAs(vendor),
    query: { status: "not-a-status" },
  });

  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.success, false);
});

test("vendor retrieves an owned order", async () => {
  const vendor = createVendor();
  const order = createOrder(vendor._id);

  setup({ users: [vendor], orders: [order] });

  const res = await invokeVendorEndpoint({
    method: "get",
    path: "/orders/:id",
    authorization: loginAs(vendor),
    params: { id: String(order._id) },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(String(res.body.data._id), String(order._id));
});

test("vendor cannot access another vendor's order", async () => {
  const vendor = createVendor();
  const otherVendor = createVendor();
  const order = createOrder(otherVendor._id);

  setup({
    users: [vendor, otherVendor],
    orders: [order],
  });

  const res = await invokeVendorEndpoint({
    method: "get",
    path: "/orders/:id",
    authorization: loginAs(vendor),
    params: { id: String(order._id) },
  });

  assert.equal(res.statusCode, 404);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Order not found.");
});

// ---------------------------------------------------------------------------
// Accept and reject transitions.
// ---------------------------------------------------------------------------

test("vendor accepts a pending order", async () => {
  const vendor = createVendor();
  const order = createOrder(vendor._id, { status: "pending" });

  setup({ users: [vendor], orders: [order] });

  const res = await invokeVendorEndpoint({
    method: "patch",
    path: "/orders/:id/accept",
    authorization: loginAs(vendor),
    params: { id: String(order._id) },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "Order accepted successfully.");
  assert.equal(res.body.data.status, "accepted");
  assert.ok(res.body.data.acceptedAt instanceof Date);
  assert.ok(res.body.data.updatedAt instanceof Date);

  const stored = findStoredOrder(order._id);

  assert.equal(stored.status, "accepted");
  assert.ok(stored.acceptedAt instanceof Date);
});

test("vendor rejects a pending order with and without a reason", async () => {
  const vendor = createVendor();

  const withReason = createOrder(vendor._id, { status: "pending" });

  setup({ users: [vendor], orders: [withReason] });

  const reasonRes = await invokeVendorEndpoint({
    method: "patch",
    path: "/orders/:id/reject",
    authorization: loginAs(vendor),
    params: { id: String(withReason._id) },
    body: { rejectionReason: "  Too busy tonight  " },
  });

  assert.equal(reasonRes.statusCode, 200);
  assert.equal(reasonRes.body.success, true);
  assert.equal(reasonRes.body.message, "Order rejected successfully.");
  assert.equal(reasonRes.body.data.status, "rejected");
  assert.equal(
    reasonRes.body.data.rejectionReason,
    "Too busy tonight"
  );
  assert.ok(reasonRes.body.data.rejectedAt instanceof Date);

  const withoutReason = createOrder(vendor._id, { status: "pending" });

  setup({ users: [vendor], orders: [withoutReason] });

  const noReasonRes = await invokeVendorEndpoint({
    method: "patch",
    path: "/orders/:id/reject",
    authorization: loginAs(vendor),
    params: { id: String(withoutReason._id) },
    body: {},
  });

  assert.equal(noReasonRes.statusCode, 200);
  assert.equal(noReasonRes.body.data.status, "rejected");
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      noReasonRes.body.data,
      "rejectionReason"
    ),
    false
  );

  const stored = findStoredOrder(withoutReason._id);

  assert.equal(stored.status, "rejected");
  assert.equal(stored.rejectionReason, undefined);
});

test("rejection reasons are validated", async () => {
  const vendor = createVendor();
  const order = createOrder(vendor._id, { status: "pending" });

  setup({ users: [vendor], orders: [order] });

  const tooLong = await invokeVendorEndpoint({
    method: "patch",
    path: "/orders/:id/reject",
    authorization: loginAs(vendor),
    params: { id: String(order._id) },
    body: { rejectionReason: "a".repeat(501) },
  });

  assert.equal(tooLong.statusCode, 400);
  assert.equal(tooLong.body.success, false);
  assert.equal(
    tooLong.body.message,
    "Rejection reason cannot exceed 500 characters."
  );

  const nonString = await invokeVendorEndpoint({
    method: "patch",
    path: "/orders/:id/reject",
    authorization: loginAs(vendor),
    params: { id: String(order._id) },
    body: { rejectionReason: 123 },
  });

  assert.equal(nonString.statusCode, 400);
  assert.equal(nonString.body.success, false);
  assert.equal(
    nonString.body.message,
    "Rejection reason must be a string."
  );
  assert.equal(findStoredOrder(order._id).status, "pending");
});

test("invalid order status transitions are rejected", async () => {
  const vendor = createVendor();

  for (const status of ["accepted", "rejected", "cancelled"]) {
    for (const action of ["accept", "reject"]) {
      const order = createOrder(vendor._id, { status });

      setup({ users: [vendor], orders: [order] });

      const res = await invokeVendorEndpoint({
        method: "patch",
        path: `/orders/:id/${action}`,
        authorization: loginAs(vendor),
        params: { id: String(order._id) },
        body: { rejectionReason: "Not possible" },
      });

      assert.equal(res.statusCode, 409);
      assert.equal(res.body.success, false);
      assert.equal(
        res.body.message,
        `Only pending orders can be ${action}ed.`
      );
      assert.equal(findStoredOrder(order._id).status, status);
    }
  }
});

test("missing orders return 404 for accept and reject", async () => {
  const vendor = createVendor();
  const missingId = new ObjectId();

  setup({ users: [vendor] });

  for (const action of ["accept", "reject"]) {
    const res = await invokeVendorEndpoint({
      method: "patch",
      path: `/orders/:id/${action}`,
      authorization: loginAs(vendor),
      params: { id: String(missingId) },
    });

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.message, "Order not found.");
  }
});

test("concurrent accept and reject attempts cannot both succeed", async () => {
  const vendor = createVendor();
  const order = createOrder(vendor._id, { status: "pending" });

  setup({ users: [vendor], orders: [order] });

  const [acceptRes, rejectRes] = await Promise.all([
    invokeVendorEndpoint({
      method: "patch",
      path: "/orders/:id/accept",
      authorization: loginAs(vendor),
      params: { id: String(order._id) },
    }),
    invokeVendorEndpoint({
      method: "patch",
      path: "/orders/:id/reject",
      authorization: loginAs(vendor),
      params: { id: String(order._id) },
      body: { rejectionReason: "Concurrent rejection" },
    }),
  ]);

  const statusCodes = [acceptRes.statusCode, rejectRes.statusCode].sort(
    (a, b) => a - b
  );

  assert.deepEqual(statusCodes, [200, 409]);

  const stored = findStoredOrder(order._id);

  assert.ok(["accepted", "rejected"].includes(stored.status));

  const loser = acceptRes.statusCode === 409 ? acceptRes : rejectRes;

  assert.equal(loser.body.success, false);
  assert.match(loser.body.message, /Only pending orders can be/);
});

// ---------------------------------------------------------------------------
// Database failure handling.
// ---------------------------------------------------------------------------

test("vendor order database failures return safe errors", async () => {
  const vendor = createVendor();
  const order = createOrder(vendor._id, { status: "pending" });
  const secretError = (operation) =>
    new Error(`MongoServerError: secret ${operation} failure`);

  const cases = [
    {
      name: "list",
      failures: { "orders.find": secretError("find") },
      invoke: () =>
        invokeVendorEndpoint({
          method: "get",
          path: "/orders",
          authorization: loginAs(vendor),
        }),
      message: "Failed to fetch your orders.",
    },
    {
      name: "detail",
      failures: { "orders.findOne": secretError("detail") },
      invoke: () =>
        invokeVendorEndpoint({
          method: "get",
          path: "/orders/:id",
          authorization: loginAs(vendor),
          params: { id: String(order._id) },
        }),
      message: "Failed to fetch the order.",
    },
    {
      name: "accept",
      failures: {
        "orders.findOneAndUpdate": secretError("accept"),
      },
      invoke: () =>
        invokeVendorEndpoint({
          method: "patch",
          path: "/orders/:id/accept",
          authorization: loginAs(vendor),
          params: { id: String(order._id) },
        }),
      message: "Failed to accept the order.",
    },
    {
      name: "reject",
      failures: {
        "orders.findOneAndUpdate": secretError("reject"),
      },
      invoke: () =>
        invokeVendorEndpoint({
          method: "patch",
          path: "/orders/:id/reject",
          authorization: loginAs(vendor),
          params: { id: String(order._id) },
          body: { rejectionReason: "Cannot process" },
        }),
      message: "Failed to reject the order.",
    },
  ];

  for (const testCase of cases) {
    setup({
      users: [vendor],
      orders: [order],
      failures: testCase.failures,
    });

    const res = await invokeSilently(() => testCase.invoke());

    assert.equal(res.statusCode, 500, testCase.name);
    assert.equal(res.body.success, false, testCase.name);
    assert.equal(res.body.message, testCase.message, testCase.name);
    assert.equal(
      JSON.stringify(res.body).includes("secret"),
      false,
      testCase.name
    );
  }
});
