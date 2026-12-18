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
  transactions: null,
  aggregateError: null,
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

const isPlainObject = (value) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof RegExp) &&
  !(value instanceof ObjectId);

const getPath = (doc, path) =>
  path.split(".").reduce((value, key) => {
    if (value === null || value === undefined) {
      return undefined;
    }

    return value[key];
  }, doc);

const compareValues = (a, b) => {
  if (typeof a === "number" && Number.isNaN(a)) {
    return NaN;
  }

  if (typeof b === "number" && Number.isNaN(b)) {
    return NaN;
  }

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

  if (typeof a === typeof b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  const stringA = String(a);
  const stringB = String(b);

  return stringA < stringB ? -1 : stringA > stringB ? 1 : 0;
};

const mongoEqual = (a, b) => {
  if (a === b) {
    return true;
  }

  if (a === null || a === undefined || b === null || b === undefined) {
    return (
      (a === null || a === undefined) &&
      (b === null || b === undefined)
    );
  }

  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }

  if (a instanceof ObjectId || b instanceof ObjectId) {
    return String(a) === String(b);
  }

  if (
    typeof a === "number" &&
    typeof b === "number" &&
    Number.isNaN(a) &&
    Number.isNaN(b)
  ) {
    return true;
  }

  return false;
};

const matchesCondition = (value, condition) => {
  if (condition instanceof RegExp) {
    return typeof value === "string" && condition.test(value);
  }

  if (isPlainObject(condition)) {
    const keys = Object.keys(condition);

    if (keys.some((key) => key.startsWith("$"))) {
      return keys.every((operator) => {
        const expected = condition[operator];

        switch (operator) {
          case "$eq":
            return mongoEqual(value, expected);
          case "$ne":
            return !mongoEqual(value, expected);
          case "$gt":
            return compareValues(value, expected) > 0;
          case "$gte":
            return compareValues(value, expected) >= 0;
          case "$lt":
            return compareValues(value, expected) < 0;
          case "$lte":
            return compareValues(value, expected) <= 0;
          case "$in":
            return expected.some((item) => mongoEqual(value, item));
          case "$exists":
            return expected ? value !== undefined : value === undefined;
          default:
            throw new Error(
              `Unsupported fake filter operator: ${operator}`
            );
        }
      });
    }
  }

  return mongoEqual(value, condition);
};

const matchesFilter = (doc, filter = {}) => {
  if (!filter) {
    return true;
  }

  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$and") {
      return condition.every((part) => matchesFilter(doc, part));
    }

    if (key === "$or") {
      return condition.some((part) => matchesFilter(doc, part));
    }

    return matchesCondition(getPath(doc, key), condition);
  });
};

const evalExpr = (expr, doc) => {
  if (typeof expr === "string" && expr.startsWith("$")) {
    return getPath(doc, expr.slice(1));
  }

  if (
    expr instanceof Date ||
    expr instanceof RegExp ||
    expr instanceof ObjectId
  ) {
    return expr;
  }

  if (Array.isArray(expr)) {
    return expr.map((item) => evalExpr(item, doc));
  }

  if (isPlainObject(expr)) {
    const keys = Object.keys(expr);

    if (keys.length === 1 && keys[0].startsWith("$")) {
      const operator = keys[0];
      const arg = expr[operator];

      switch (operator) {
        case "$literal":
          return arg;
        case "$type": {
          const value = evalExpr(arg, doc);

          if (value === undefined) {
            return "missing";
          }

          if (value === null) {
            return "null";
          }

          if (value instanceof Date) {
            return "date";
          }

          if (value instanceof ObjectId) {
            return "objectId";
          }

          if (value instanceof RegExp) {
            return "regex";
          }

          if (Array.isArray(value)) {
            return "array";
          }

          return typeof value;
        }
        case "$eq": {
          const [a, b] = arg.map((item) => evalExpr(item, doc));
          return mongoEqual(a, b);
        }
        case "$ne": {
          const [a, b] = arg.map((item) => evalExpr(item, doc));
          return !mongoEqual(a, b);
        }
        case "$gt": {
          const [a, b] = arg.map((item) => evalExpr(item, doc));
          return compareValues(a, b) > 0;
        }
        case "$gte": {
          const [a, b] = arg.map((item) => evalExpr(item, doc));
          return compareValues(a, b) >= 0;
        }
        case "$lt": {
          const [a, b] = arg.map((item) => evalExpr(item, doc));
          return compareValues(a, b) < 0;
        }
        case "$lte": {
          const [a, b] = arg.map((item) => evalExpr(item, doc));
          return compareValues(a, b) <= 0;
        }
        case "$and":
          return arg.every((item) => Boolean(evalExpr(item, doc)));
        case "$or":
          return arg.some((item) => Boolean(evalExpr(item, doc)));
        case "$not": {
          const operand = Array.isArray(arg) ? arg[0] : arg;
          return !Boolean(evalExpr(operand, doc));
        }
        case "$cond": {
          if (Array.isArray(arg)) {
            const [condition, whenTrue, whenFalse] = arg;

            return Boolean(evalExpr(condition, doc))
              ? evalExpr(whenTrue, doc)
              : evalExpr(whenFalse, doc);
          }

          return Boolean(evalExpr(arg.if, doc))
            ? evalExpr(arg.then, doc)
            : evalExpr(arg.else, doc);
        }
        case "$ifNull": {
          const value = evalExpr(arg[0], doc);
          return value === null || value === undefined
            ? evalExpr(arg[1], doc)
            : value;
        }
        case "$isNumber": {
          const value = evalExpr(arg, doc);
          return typeof value === "number";
        }
        case "$toLower": {
          const value = evalExpr(arg, doc);
          return typeof value === "string" ? value.toLowerCase() : value;
        }
        case "$trim": {
          const input = isPlainObject(arg)
            ? evalExpr(arg.input, doc)
            : evalExpr(arg, doc);

          return typeof input === "string" ? input.trim() : "";
        }
        case "$dateToString": {
          const date = evalExpr(arg.date, doc);

          if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
            return null;
          }

          if (arg.format !== "%Y-%m") {
            throw new Error(
              `Unsupported fake date format: ${arg.format}`
            );
          }

          const year = String(date.getUTCFullYear()).padStart(4, "0");
          const month = String(date.getUTCMonth() + 1).padStart(2, "0");

          return `${year}-${month}`;
        }
        default:
          throw new Error(
            `Unsupported fake aggregation expression: ${operator}`
          );
      }
    }

    const result = {};

    for (const key of keys) {
      result[key] = evalExpr(expr[key], doc);
    }

    return result;
  }

  return expr;
};

const runPipeline = (docs, pipeline) => {
  let current = docs.map((doc) => ({ ...doc }));

  for (const stage of pipeline) {
    const keys = Object.keys(stage);

    if (keys.length !== 1) {
      throw new Error("Fake aggregation stages must have one key");
    }

    const operator = keys[0];
    const spec = stage[operator];

    switch (operator) {
      case "$match":
        current = current.filter((doc) => matchesFilter(doc, spec));
        break;

      case "$addFields":
        current = current.map((doc) => {
          const next = { ...doc };

          for (const [field, expression] of Object.entries(spec)) {
            next[field] = evalExpr(expression, doc);
          }

          return next;
        });
        break;

      case "$count":
        current =
          current.length === 0 ? [] : [{ [spec]: current.length }];
        break;

      case "$group": {
        const groups = new Map();

        for (const doc of current) {
          const id = evalExpr(spec._id, doc);
          const key =
            id instanceof ObjectId
              ? String(id)
              : JSON.stringify(id);
          const groupKey = key === undefined ? "__undefined__" : key;

          if (!groups.has(groupKey)) {
            groups.set(groupKey, { _id: id });
          }

          const group = groups.get(groupKey);

          for (const [field, accumulator] of Object.entries(spec)) {
            if (field === "_id") {
              continue;
            }

            if (
              !isPlainObject(accumulator) ||
              Object.keys(accumulator).length !== 1 ||
              !Object.prototype.hasOwnProperty.call(accumulator, "$sum")
            ) {
              throw new Error(
                `Unsupported fake group accumulator for ${field}`
              );
            }

            const value = evalExpr(accumulator.$sum, doc);
            const numeric =
              typeof value === "number" && Number.isFinite(value)
                ? value
                : 0;

            group[field] = (group[field] || 0) + numeric;
          }
        }

        current = [...groups.values()];
        break;
      }

      case "$sort": {
        const entries = Object.entries(spec);

        current = current.slice().sort((a, b) => {
          for (const [key, direction] of entries) {
            const comparison = compareValues(
              getPath(a, key),
              getPath(b, key)
            );

            if (Number.isNaN(comparison)) {
              continue;
            }

            if (comparison !== 0) {
              return comparison * direction;
            }
          }

          return 0;
        });
        break;
      }

      case "$project": {
        const explicitKeys = Object.keys(spec);

        current = current.map((doc) => {
          const projected = {};

          if (
            spec._id !== 0 &&
            !explicitKeys.includes("_id") &&
            doc._id !== undefined
          ) {
            projected._id = doc._id;
          }

          for (const [field, value] of Object.entries(spec)) {
            if (field === "_id" && value === 0) {
              continue;
            }

            if (value === 1) {
              if (Object.prototype.hasOwnProperty.call(doc, field)) {
                projected[field] = doc[field];
              }
            } else if (value === 0) {
              continue;
            } else {
              const evaluated = evalExpr(value, doc);

              if (evaluated !== undefined) {
                projected[field] = evaluated;
              }
            }
          }

          return projected;
        });
        break;
      }

      default:
        throw new Error(
          `Unsupported fake aggregation stage: ${operator}`
        );
    }
  }

  return current;
};

class FakeCollection {
  constructor(name, docs = []) {
    this.name = name;
    this.docs = docs;
  }

  async findOne(filter = {}) {
    const found = this.docs.find((doc) => matchesFilter(doc, filter));
    return found ? { ...found } : null;
  }

  aggregate(pipeline, options) {
    const { name, docs } = this;

    return {
      async toArray() {
        if (state.aggregateError) {
          throw state.aggregateError;
        }

        assert.ok(
          Array.isArray(pipeline) && pipeline.length > 0,
          `${name} aggregate pipeline must not be empty`
        );
        assert.ok(
          options &&
            Number.isInteger(options.maxTimeMS) &&
            options.maxTimeMS > 0 &&
            options.maxTimeMS <= 30000,
          `${name} aggregate must set a bounded maxTimeMS`
        );

        return runPipeline(docs, pipeline);
      },
    };
  }
}

const adminRoutes = require("../src/routes/admin.routes");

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
  ...overrides
} = {}) => ({
  _id: new ObjectId(),
  name,
  email,
  role,
  isBlocked: false,
  ...overrides,
});

const createAdmin = (overrides = {}) =>
  createUser({
    role: "admin",
    name: "Admin User",
    email: `admin-${new ObjectId().toHexString()}@example.com`,
    ...overrides,
  });

const createMenuItem = (status) => {
  const item = {
    _id: new ObjectId(),
    name: "Pizza",
    vendorId: String(new ObjectId()),
  };

  if (status !== undefined) {
    item.status = status;
  }

  return item;
};

const createOrder = (status) => {
  const order = {
    _id: new ObjectId(),
    customerId: String(new ObjectId()),
    vendorId: String(new ObjectId()),
  };

  if (status !== undefined) {
    order.status = status;
  }

  return order;
};

const createTransaction = (overrides = {}) => {
  const now = new Date();

  return {
    _id: new ObjectId(),
    type: "vendor_subscription",
    provider: "stripe",
    description: "Vendor Premium subscription payment",
    status: "paid",
    vendorId: String(new ObjectId()),
    vendorName: "Sensitive Vendor Name",
    vendorEmail: "vendor-owner@example.com",
    plan: "premium",
    amountPaid: 999,
    currency: "usd",
    billingReason: "subscription_cycle",
    stripeCustomerId: "cus_sensitive_value",
    stripeSubscriptionId: "sub_sensitive_value",
    stripeInvoiceId: `in_${new ObjectId().toHexString()}`,
    stripePaymentIntentId: "pi_sensitive_value",
    stripePriceId: "price_sensitive_value",
    stripeEventId: "evt_sensitive_value",
    rawStripeObject: {
      id: "in_sensitive_value",
      customer: "cus_sensitive_value",
    },
    paidAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
};

const dateInMonthOffset = (offset, day = 15) => {
  const current = new Date();

  return new Date(
    Date.UTC(
      current.getUTCFullYear(),
      current.getUTCMonth() + offset,
      day,
      12,
      0,
      0
    )
  );
};

const monthKey = (offset) => {
  const date = dateInMonthOffset(offset, 1);
  return `${date.getUTCFullYear()}-${String(
    date.getUTCMonth() + 1
  ).padStart(2, "0")}`;
};

const setup = ({
  users = [],
  menuItems = [],
  orders = [],
  transactions = [],
  aggregateError = null,
} = {}) => {
  state.aggregateError = aggregateError;
  state.users = new FakeCollection("users", users);
  state.menuItems = new FakeCollection("menuItems", menuItems);
  state.orders = new FakeCollection("orders", orders);
  state.transactions = new FakeCollection(
    "transactions",
    transactions
  );
};

const getAnalyticsRoute = () =>
  adminRoutes.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === "/analytics" &&
      entry.route.methods.get
  );

// Runs the exact admin router middleware layers registered before and on
// GET /analytics, without opening a socket.
const invokeAnalyticsEndpoint = async ({ authorization } = {}) => {
  const routeIndex = adminRoutes.stack.findIndex(
    (entry) =>
      entry.route &&
      entry.route.path === "/analytics" &&
      entry.route.methods.get
  );

  assert.ok(routeIndex >= 0, "GET /analytics route should exist");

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
    query: {},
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

test("admin analytics route is registered as GET", () => {
  const route = getAnalyticsRoute();

  assert.ok(route, "GET /analytics should be registered");
  assert.equal(route.route.methods.get, true);
});

test("admin can retrieve aggregated analytics without sensitive data", async () => {
  const admin = createAdmin();
  const customers = [
    createUser({ role: "customer" }),
    createUser({ role: "customer" }),
  ];
  const vendor = createUser({
    role: "vendor",
    name: "Vendor Owner",
    email: "vendor-person@example.com",
  });
  const unknownRole = createUser({ role: null });

  const menuItems = [
    createMenuItem("approved"),
    createMenuItem("approved"),
    createMenuItem(" Approved "),
    createMenuItem("pending"),
    createMenuItem("rejected"),
    createMenuItem(undefined),
  ];

  const orders = [
    createOrder("pending"),
    createOrder("accepted"),
    createOrder("rejected"),
    createOrder("cancelled"),
    createOrder("cancelled"),
    createOrder(undefined),
  ];

  const transactions = [
    createTransaction({
      amountPaid: 999,
      currency: "usd",
      paidAt: dateInMonthOffset(0),
    }),
    createTransaction({
      amountPaid: 1000,
      currency: "usd",
      paidAt: dateInMonthOffset(0),
    }),
    createTransaction({
      amountPaid: 50000,
      currency: "bdt",
      paidAt: dateInMonthOffset(0),
    }),
    createTransaction({
      amountPaid: 500,
      currency: "usd",
      paidAt: dateInMonthOffset(-1),
    }),
    createTransaction({
      amountPaid: 700,
      currency: "usd",
      paidAt: dateInMonthOffset(-5),
    }),
    createTransaction({
      amountPaid: 900,
      currency: "usd",
      paidAt: dateInMonthOffset(-6),
    }),
    createTransaction({
      amountPaid: 300,
      currency: "usd",
      paidAt: dateInMonthOffset(1),
    }),
    createTransaction({
      status: "failed",
      amountPaid: 400,
      currency: "usd",
      paidAt: dateInMonthOffset(0),
    }),
    createTransaction({
      type: "other_transaction",
      amountPaid: 600,
      currency: "usd",
      paidAt: dateInMonthOffset(0),
    }),
  ];

  setup({
    users: [admin, ...customers, vendor, unknownRole],
    menuItems,
    orders,
    transactions,
  });

  const res = await invokeAnalyticsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.data, {
    totalUsers: 5,
    customerCount: 2,
    vendorCount: 1,
    totalMenuItems: 6,
    menuItemsByStatus: {
      approved: 3,
      pending: 1,
      rejected: 1,
      unknown: 1,
    },
    totalOrders: 6,
    ordersByStatus: {
      accepted: 1,
      cancelled: 2,
      pending: 1,
      rejected: 1,
      unknown: 1,
    },
    paidSubscriptionTransactionCount: 7,
    monthlyRevenue: [
      {
        month: monthKey(-5),
        currency: "usd",
        amount: 700,
        transactionCount: 1,
      },
      {
        month: monthKey(-1),
        currency: "usd",
        amount: 500,
        transactionCount: 1,
      },
      {
        month: monthKey(0),
        currency: "bdt",
        amount: 50000,
        transactionCount: 1,
      },
      {
        month: monthKey(0),
        currency: "usd",
        amount: 1999,
        transactionCount: 2,
      },
    ],
  });

  const serialized = JSON.stringify(res.body);

  const forbiddenValues = [
    admin.email,
    admin.name,
    vendor.email,
    vendor.name,
    "vendor-owner@example.com",
    "Sensitive Vendor Name",
    "cus_sensitive_value",
    "sub_sensitive_value",
    "pi_sensitive_value",
    "price_sensitive_value",
    "evt_sensitive_value",
  ];

  for (const value of forbiddenValues) {
    assert.equal(
      serialized.includes(value),
      false,
      `${value} must not be exposed`
    );
  }

  for (const key of Object.keys(res.body.data)) {
    assert.equal(
      /stripe|email|name/i.test(key),
      false,
      `${key} should not expose sensitive fields`
    );
  }
});

test("unauthenticated requests are rejected", async () => {
  const admin = createAdmin();

  setup({ users: [admin] });

  const res = await invokeAnalyticsEndpoint();

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
});

test("customer cannot access admin analytics", async () => {
  const customer = createUser({ role: "customer" });

  setup({ users: [customer] });

  const res = await invokeAnalyticsEndpoint({
    authorization: loginAs(customer),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

test("vendor cannot access admin analytics", async () => {
  const vendor = createUser({ role: "vendor" });

  setup({ users: [vendor] });

  const res = await invokeAnalyticsEndpoint({
    authorization: loginAs(vendor),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

test("blocked administrator cannot access admin analytics", async () => {
  const admin = createAdmin({ isBlocked: true });

  setup({ users: [admin] });

  const res = await invokeAnalyticsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

// ---------------------------------------------------------------------------
// Empty data, invalid fields, currency grouping, and errors.
// ---------------------------------------------------------------------------

test("empty business collections return zeroed analytics", async () => {
  const admin = createAdmin();

  setup({
    users: [admin],
    menuItems: [],
    orders: [],
    transactions: [],
  });

  const res = await invokeAnalyticsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.data, {
    totalUsers: 1,
    customerCount: 0,
    vendorCount: 0,
    totalMenuItems: 0,
    menuItemsByStatus: {},
    totalOrders: 0,
    ordersByStatus: {},
    paidSubscriptionTransactionCount: 0,
    monthlyRevenue: [],
  });
});

test("monthly revenue excludes invalid dates, amounts, and currencies while falling back to createdAt", async () => {
  const admin = createAdmin();
  const currentMonth = dateInMonthOffset(0);
  const previousMonth = dateInMonthOffset(-1);

  const transactions = [
    // Invalid paidAt falls back to a valid createdAt.
    createTransaction({
      amountPaid: 100,
      currency: "USD",
      paidAt: "not-a-date",
      createdAt: currentMonth,
    }),
    // Missing paidAt falls back to a valid createdAt.
    createTransaction({
      amountPaid: 200,
      currency: "usd",
      paidAt: undefined,
      createdAt: currentMonth,
    }),
    // Valid paidAt wins over createdAt.
    createTransaction({
      amountPaid: 50,
      currency: " usd ",
      paidAt: previousMonth,
      createdAt: currentMonth,
    }),
    // Invalid amounts and currencies are excluded from revenue.
    createTransaction({
      amountPaid: "400",
      currency: "usd",
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: -100,
      currency: "usd",
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: 0,
      currency: "usd",
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: undefined,
      currency: "usd",
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: NaN,
      currency: "usd",
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: Infinity,
      currency: "usd",
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: 500,
      currency: undefined,
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: 500,
      currency: "   ",
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: 500,
      currency: 840,
      paidAt: currentMonth,
    }),
    createTransaction({
      amountPaid: 600,
      currency: "us dollars",
      paidAt: currentMonth,
    }),
    // Invalid or missing dates are excluded from revenue.
    createTransaction({
      amountPaid: 700,
      currency: "usd",
      paidAt: "bad-date",
      createdAt: "also-bad",
    }),
    createTransaction({
      amountPaid: 800,
      currency: "usd",
      paidAt: undefined,
      createdAt: undefined,
    }),
    createTransaction({
      amountPaid: 900,
      currency: "usd",
      paidAt: dateInMonthOffset(-6),
      createdAt: currentMonth,
    }),
    createTransaction({
      amountPaid: 1000,
      currency: "usd",
      paidAt: dateInMonthOffset(1),
      createdAt: currentMonth,
    }),
  ];

  setup({ users: [admin], transactions });

  const res = await invokeAnalyticsEndpoint({
    authorization: loginAs(admin),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.paidSubscriptionTransactionCount, 17);
  assert.deepEqual(res.body.data.monthlyRevenue, [
    {
      month: monthKey(-1),
      currency: "usd",
      amount: 50,
      transactionCount: 1,
    },
    {
      month: monthKey(0),
      currency: "usd",
      amount: 300,
      transactionCount: 2,
    },
  ]);
});

test("database errors return a generic 500 response", async () => {
  const admin = createAdmin();

  setup({
    users: [admin],
    aggregateError: new Error(
      "MongoServerError: secret connection string"
    ),
  });

  const originalError = console.error;
  console.error = () => {};

  let res;

  try {
    res = await invokeAnalyticsEndpoint({
      authorization: loginAs(admin),
    });
  } finally {
    console.error = originalError;
  }

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Failed to fetch analytics.");

  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes("secret"), false);
  assert.equal(serialized.includes("MongoServerError"), false);
});
