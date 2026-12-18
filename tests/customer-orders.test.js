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

const orderRoutes = require("../src/routes/order.routes");

const cloneDoc = (doc) => (doc ? { ...doc } : null);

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
      if (Object.prototype.hasOwnProperty.call(expected, "$ne")) {
        return String(actual) !== String(expected.$ne);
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

  async findOneAndUpdate(filter = {}, update = {}) {
    maybeThrow(this.name, "findOneAndUpdate");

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

const createRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
  };

  res.status = (statusCode) => {
    res.statusCode = statusCode;
    return res;
  };

  res.json = (body) => {
    res.body = body;
    return res;
  };

  res.setHeader = (name, value) => {
    res.headers[name] = value;
    return res;
  };

  res.getHeader = (name) => res.headers[name];

  return res;
};

const createCustomer = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Customer Name",
  email: `customer-${new ObjectId().toHexString()}@example.com`,
  role: "customer",
  isBlocked: false,
  ...overrides,
});

const createVendor = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Vendor Name",
  email: `vendor-${new ObjectId().toHexString()}@example.com`,
  role: "vendor",
  isBlocked: false,
  ...overrides,
});

const createAdmin = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Admin Name",
  email: `admin-${new ObjectId().toHexString()}@example.com`,
  role: "admin",
  isBlocked: false,
  ...overrides,
});

const createMenuItem = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Margherita",
  imageUrl: "https://example.invalid/margherita.jpg",
  price: 12.99,
  vendorId: String(new ObjectId()),
  vendorName: "Pizza Shop",
  status: "approved",
  isActive: true,
  ...overrides,
});

const createOrder = (customer, overrides = {}) => ({
  _id: new ObjectId(),
  customerId: String(customer._id),
  customerName: customer.name || "",
  customerEmail: customer.email,
  vendorId: String(new ObjectId()),
  vendorName: "Pizza Shop",
  menuItemId: String(new ObjectId()),
  itemName: "Margherita",
  itemImage: "https://example.invalid/margherita.jpg",
  unitPrice: 10,
  quantity: 1,
  totalPrice: 10,
  deliveryAddress: "123 Example Street",
  deliveryDate: new Date(),
  message: "",
  status: "pending",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  ...overrides,
});

const pad = (value) => String(value).padStart(2, "0");

const toYmd = (date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )}`;

const deliveryDateIn = (days) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return toYmd(date);
};

const setup = ({
  users = [],
  menuItems = [],
  orders = [],
  failures = {},
} = {}) => {
  state.failures = failures;
  state.users = new FakeCollection("users", users);
  state.menuItems = new FakeCollection("menuItems", menuItems);
  state.orders = new FakeCollection("orders", orders);
};

const findRoute = (method, path) =>
  orderRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === path &&
      entry.route.methods[method]
  );

const invokeOrderEndpoint = async ({
  method,
  path,
  authorization,
  body = {},
  params = {},
}) => {
  const routeIndex = orderRoutes.stack.findIndex(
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

  for (const layer of orderRoutes.stack.slice(0, routeIndex)) {
    if (!layer.route && typeof layer.handle === "function") {
      handlers.push(layer.handle);
    }
  }

  const route = orderRoutes.stack[routeIndex];

  for (const layer of route.route.stack) {
    handlers.push(layer.handle);
  }

  const req = {
    method: method.toUpperCase(),
    headers: authorization ? { authorization } : {},
    body,
    params,
    query: {},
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

const validOrderBody = (menuItem, overrides = {}) => ({
  menuItemId: String(menuItem._id),
  deliveryAddress: "123 Example Street",
  quantity: 2,
  deliveryDate: deliveryDateIn(3),
  ...overrides,
});

const invokeSilently = async (options) => {
  const originalError = console.error;
  console.error = () => {};

  try {
    return await invokeOrderEndpoint(options);
  } finally {
    console.error = originalError;
  }
};

// ---------------------------------------------------------------------------
// Route registration and access control.
// ---------------------------------------------------------------------------

test("customer order routes are registered", () => {
  assert.ok(findRoute("post", "/"));
  assert.ok(findRoute("get", "/"));
  assert.ok(findRoute("get", "/:id"));
  assert.ok(findRoute("patch", "/:id/cancel"));
});

test("customer creates a valid order successfully", async () => {
  const customer = createCustomer();
  const menuItem = createMenuItem({ price: 12.99 });

  setup({ users: [customer], menuItems: [menuItem] });

  const res = await invokeOrderEndpoint({
    method: "post",
    path: "/",
    authorization: loginAs(customer),
    body: validOrderBody(menuItem, {
      deliveryAddress: "  123 Example Street  ",
      quantity: "2",
      message: "  Ring the bell  ",
    }),
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(
    res.body.message,
    "Order placed successfully. It is waiting for vendor confirmation."
  );

  const order = res.body.data;

  assert.equal(order.id, String(state.orders.docs[0]._id));
  assert.equal(order.customerId, String(customer._id));
  assert.equal(order.customerName, customer.name);
  assert.equal(order.customerEmail, customer.email);
  assert.equal(order.vendorId, menuItem.vendorId);
  assert.equal(order.vendorName, menuItem.vendorName);
  assert.equal(order.menuItemId, String(menuItem._id));
  assert.equal(order.itemName, menuItem.name);
  assert.equal(order.itemImage, menuItem.imageUrl);
  assert.equal(order.unitPrice, 12.99);
  assert.equal(order.quantity, 2);
  assert.equal(order.totalPrice, 25.98);
  assert.equal(order.deliveryAddress, "123 Example Street");
  assert.equal(order.message, "Ring the bell");
  assert.equal(order.status, "pending");
  assert.ok(order.deliveryDate instanceof Date);
  assert.ok(order.createdAt instanceof Date);
  assert.ok(order.updatedAt instanceof Date);

  assert.equal(state.orders.docs.length, 1);
  assert.equal(state.orders.docs[0].status, "pending");
});

test("unauthenticated users cannot create orders", async () => {
  const menuItem = createMenuItem();

  setup({ menuItems: [menuItem] });

  const res = await invokeOrderEndpoint({
    method: "post",
    path: "/",
    body: validOrderBody(menuItem),
  });

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
  assert.equal(state.orders.docs.length, 0);
});

test("vendors and admins cannot place customer orders", async () => {
  const menuItem = createMenuItem();
  const users = [createVendor(), createAdmin()];

  for (const user of users) {
    setup({ users: [user], menuItems: [menuItem] });

    const res = await invokeOrderEndpoint({
      method: "post",
      path: "/",
      authorization: loginAs(user),
      body: validOrderBody(menuItem),
    });

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
    assert.equal(state.orders.docs.length, 0);
  }
});

// ---------------------------------------------------------------------------
// Menu item validation.
// ---------------------------------------------------------------------------

test("missing or invalid menu items are rejected", async () => {
  const customer = createCustomer();

  setup({ users: [customer], menuItems: [] });

  const missing = await invokeOrderEndpoint({
    method: "post",
    path: "/",
    authorization: loginAs(customer),
    body: validOrderBody({ _id: new ObjectId() }, {
      menuItemId: undefined,
    }),
  });

  const invalid = await invokeOrderEndpoint({
    method: "post",
    path: "/",
    authorization: loginAs(customer),
    body: validOrderBody({ _id: new ObjectId() }, {
      menuItemId: "not-an-object-id",
    }),
  });

  const notFound = await invokeOrderEndpoint({
    method: "post",
    path: "/",
    authorization: loginAs(customer),
    body: validOrderBody({ _id: new ObjectId() }),
  });

  assert.equal(missing.statusCode, 400);
  assert.equal(invalid.statusCode, 400);
  assert.equal(notFound.statusCode, 404);
  assert.equal(notFound.body.success, false);
  assert.equal(state.orders.docs.length, 0);
});

test("unapproved or inactive menu items cannot be ordered", async () => {
  const customer = createCustomer();
  const unavailableItems = [
    createMenuItem({ status: "pending", isActive: true }),
    createMenuItem({ status: "rejected", isActive: true }),
    createMenuItem({ status: "approved", isActive: false }),
  ];

  setup({
    users: [customer],
    menuItems: unavailableItems,
  });

  for (const menuItem of unavailableItems) {
    const res = await invokeOrderEndpoint({
      method: "post",
      path: "/",
      authorization: loginAs(customer),
      body: validOrderBody(menuItem),
    });

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "This pizza is not available for ordering."
    );
  }

  assert.equal(state.orders.docs.length, 0);
});

// ---------------------------------------------------------------------------
// Body and server-side pricing validation.
// ---------------------------------------------------------------------------

test("invalid quantities are rejected", async () => {
  const customer = createCustomer();
  const menuItem = createMenuItem();

  setup({ users: [customer], menuItems: [menuItem] });

  for (const quantity of [0, 100, 2.5, "2.5", "not-a-number", null, true]) {
    const res = await invokeOrderEndpoint({
      method: "post",
      path: "/",
      authorization: loginAs(customer),
      body: validOrderBody(menuItem, { quantity }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /Quantity must be a whole number/);
  }

  assert.equal(state.orders.docs.length, 0);
});

test("invalid delivery addresses are rejected", async () => {
  const customer = createCustomer();
  const menuItem = createMenuItem();

  setup({ users: [customer], menuItems: [menuItem] });

  for (const deliveryAddress of [
    "abc",
    "   abc   ",
    "a".repeat(301),
    123,
    undefined,
  ]) {
    const res = await invokeOrderEndpoint({
      method: "post",
      path: "/",
      authorization: loginAs(customer),
      body: validOrderBody(menuItem, { deliveryAddress }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /Delivery address must be between/);
  }

  assert.equal(state.orders.docs.length, 0);
});

test("invalid delivery dates are rejected", async () => {
  const customer = createCustomer();
  const menuItem = createMenuItem();

  setup({ users: [customer], menuItems: [menuItem] });

  for (const deliveryDate of [
    "not-a-date",
    "2026-02-30",
    "2026-13-01",
    deliveryDateIn(-1),
    undefined,
  ]) {
    const res = await invokeOrderEndpoint({
      method: "post",
      path: "/",
      authorization: loginAs(customer),
      body: validOrderBody(menuItem, { deliveryDate }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
  }

  assert.equal(state.orders.docs.length, 0);
});

test("menu items with invalid prices are rejected", async () => {
  const customer = createCustomer();

  for (const price of [0, -5, "not-a-price", Infinity, NaN]) {
    const menuItem = createMenuItem({ price });

    setup({ users: [customer], menuItems: [menuItem] });

    const res = await invokeOrderEndpoint({
      method: "post",
      path: "/",
      authorization: loginAs(customer),
      body: validOrderBody(menuItem),
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "This pizza's price is currently unavailable."
    );
  }

  assert.equal(state.orders.docs.length, 0);
});

test("server calculates the order total and ignores client totals", async () => {
  const customer = createCustomer();
  const menuItem = createMenuItem({ price: 19.99 });

  setup({ users: [customer], menuItems: [menuItem] });

  const res = await invokeOrderEndpoint({
    method: "post",
    path: "/",
    authorization: loginAs(customer),
    body: validOrderBody(menuItem, {
      quantity: 3,
      unitPrice: 1,
      totalPrice: 0.01,
    }),
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.unitPrice, 19.99);
  assert.equal(res.body.data.quantity, 3);
  assert.equal(res.body.data.totalPrice, 59.97);
  assert.equal(state.orders.docs[0].unitPrice, 19.99);
  assert.equal(state.orders.docs[0].totalPrice, 59.97);
});

// ---------------------------------------------------------------------------
// Order history and details.
// ---------------------------------------------------------------------------

test("customer retrieves only their own order history newest first", async () => {
  const customer = createCustomer();
  const otherCustomer = createCustomer();
  const older = createOrder(customer, {
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const newer = createOrder(customer, {
    createdAt: new Date("2026-02-01T00:00:00.000Z"),
  });
  const other = createOrder(otherCustomer, {
    createdAt: new Date("2026-03-01T00:00:00.000Z"),
  });

  setup({
    users: [customer, otherCustomer],
    orders: [older, newer, other],
  });

  const res = await invokeOrderEndpoint({
    method: "get",
    path: "/",
    authorization: loginAs(customer),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 2);
  assert.deepEqual(
    res.body.data.map((order) => String(order._id)),
    [String(newer._id), String(older._id)]
  );
  assert.equal(
    res.body.data.some(
      (order) => String(order._id) === String(other._id)
    ),
    false
  );
});

test("customer retrieves their own order details", async () => {
  const customer = createCustomer();
  const order = createOrder(customer);

  setup({ users: [customer], orders: [order] });

  const res = await invokeOrderEndpoint({
    method: "get",
    path: "/:id",
    authorization: loginAs(customer),
    params: { id: String(order._id) },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(String(res.body.data._id), String(order._id));
  assert.equal(res.body.data.customerId, String(customer._id));
});

test("customer cannot access another customer's order", async () => {
  const customer = createCustomer();
  const otherCustomer = createCustomer();
  const otherOrder = createOrder(otherCustomer);

  setup({
    users: [customer, otherCustomer],
    orders: [otherOrder],
  });

  const res = await invokeOrderEndpoint({
    method: "get",
    path: "/:id",
    authorization: loginAs(customer),
    params: { id: String(otherOrder._id) },
  });

  assert.equal(res.statusCode, 404);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Order not found.");
});

// ---------------------------------------------------------------------------
// Cancellation.
// ---------------------------------------------------------------------------

test("customer can cancel a pending order", async () => {
  const customer = createCustomer();
  const order = createOrder(customer, { status: "pending" });

  setup({ users: [customer], orders: [order] });

  const res = await invokeOrderEndpoint({
    method: "patch",
    path: "/:id/cancel",
    authorization: loginAs(customer),
    params: { id: String(order._id) },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "Order cancelled successfully.");
  assert.equal(res.body.data.status, "cancelled");
  assert.ok(res.body.data.cancelledAt instanceof Date);
  assert.ok(res.body.data.updatedAt instanceof Date);

  const stored = state.orders.docs.find(
    (doc) => String(doc._id) === String(order._id)
  );

  assert.equal(stored.status, "cancelled");
  assert.ok(stored.cancelledAt instanceof Date);
});

test("customer cannot cancel an accepted or rejected order", async () => {
  const customer = createCustomer();

  for (const status of ["accepted", "rejected"]) {
    const order = createOrder(customer, { status });

    setup({ users: [customer], orders: [order] });

    const res = await invokeOrderEndpoint({
      method: "patch",
      path: "/:id/cancel",
      authorization: loginAs(customer),
      params: { id: String(order._id) },
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "Only pending orders can be cancelled."
    );

    const stored = state.orders.docs.find(
      (doc) => String(doc._id) === String(order._id)
    );

    assert.equal(stored.status, status);
    assert.equal(stored.cancelledAt, undefined);
  }
});

test("two concurrent cancellation attempts cannot both succeed", async () => {
  const customer = createCustomer();
  const order = createOrder(customer, { status: "pending" });

  setup({ users: [customer], orders: [order] });

  const [first, second] = await Promise.all([
    invokeOrderEndpoint({
      method: "patch",
      path: "/:id/cancel",
      authorization: loginAs(customer),
      params: { id: String(order._id) },
    }),
    invokeOrderEndpoint({
      method: "patch",
      path: "/:id/cancel",
      authorization: loginAs(customer),
      params: { id: String(order._id) },
    }),
  ]);

  const statusCodes = [first.statusCode, second.statusCode].sort(
    (a, b) => a - b
  );

  assert.deepEqual(statusCodes, [200, 409]);

  const stored = state.orders.docs.find(
    (doc) => String(doc._id) === String(order._id)
  );

  assert.equal(stored.status, "cancelled");

  const loser = first.statusCode === 409 ? first : second;

  assert.equal(loser.body.success, false);
  assert.equal(
    loser.body.message,
    "Only pending orders can be cancelled."
  );
});

// ---------------------------------------------------------------------------
// Database failure handling.
// ---------------------------------------------------------------------------

test("menu lookup database failures return a safe create-order error", async () => {
  const customer = createCustomer();
  const menuItem = createMenuItem();

  setup({
    users: [customer],
    menuItems: [menuItem],
    failures: {
      "menuItems.findOne": new Error(
        "MongoServerError: secret menu failure"
      ),
    },
  });

  const res = await invokeSilently({
    method: "post",
    path: "/",
    authorization: loginAs(customer),
    body: validOrderBody(menuItem),
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to place the order.");
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
  assert.equal(state.orders.docs.length, 0);
});

test("order insert database failures return a safe create-order error", async () => {
  const customer = createCustomer();
  const menuItem = createMenuItem();

  setup({
    users: [customer],
    menuItems: [menuItem],
    failures: {
      "orders.insertOne": new Error(
        "MongoServerError: secret insert failure"
      ),
    },
  });

  const res = await invokeSilently({
    method: "post",
    path: "/",
    authorization: loginAs(customer),
    body: validOrderBody(menuItem),
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to place the order.");
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
  assert.equal(state.orders.docs.length, 0);
});

test("order history database failures return a safe error", async () => {
  const customer = createCustomer();

  setup({
    users: [customer],
    failures: {
      "orders.find": new Error(
        "MongoServerError: secret history failure"
      ),
    },
  });

  const res = await invokeSilently({
    method: "get",
    path: "/",
    authorization: loginAs(customer),
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to fetch your orders.");
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
});

test("order detail database failures return a safe error", async () => {
  const customer = createCustomer();

  setup({
    users: [customer],
    failures: {
      "orders.findOne": new Error(
        "MongoServerError: secret detail failure"
      ),
    },
  });

  const res = await invokeSilently({
    method: "get",
    path: "/:id",
    authorization: loginAs(customer),
    params: { id: String(new ObjectId()) },
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to fetch the order.");
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
});

test("order cancellation database failures return a safe error", async () => {
  const customer = createCustomer();
  const order = createOrder(customer, { status: "pending" });

  setup({
    users: [customer],
    orders: [order],
    failures: {
      "orders.findOneAndUpdate": new Error(
        "MongoServerError: secret cancellation failure"
      ),
    },
  });

  const res = await invokeSilently({
    method: "patch",
    path: "/:id/cancel",
    authorization: loginAs(customer),
    params: { id: String(order._id) },
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to cancel the order.");
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
  assert.equal(state.orders.docs[0].status, "pending");
});
