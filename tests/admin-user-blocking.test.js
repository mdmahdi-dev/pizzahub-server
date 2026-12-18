const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

// The auth middleware reads this at module load time.
process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

const state = {
  users: null,
  menuItems: null,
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
      orders: {},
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

const {
  blockUser,
  unblockUser,
} = require("../src/controllers/adminUser.controller");

const {
  approveMenuItem,
  rejectMenuItem,
} = require("../src/controllers/adminMenu.controller");

const {
  authenticate,
} = require("../src/middleware/auth.middleware");

const {
  requireAdmin,
} = require("../src/middleware/admin.middleware");

const adminRoutes = require("../src/routes/admin.routes");

const cloneDoc = (doc) => (doc ? { ...doc } : null);

const matches = (doc, filter) =>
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
    }

    return actual === expected || String(actual) === String(expected);
  });

class FakeCollection {
  constructor(docs = []) {
    this.docs = docs;
  }

  async findOne(filter) {
    return cloneDoc(this.docs.find((doc) => matches(doc, filter)));
  }

  async findOneAndUpdate(filter, update) {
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
    return this.docs.filter((doc) => matches(doc, filter)).length;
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

const createCustomer = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Customer",
  email: "customer@example.com",
  role: "customer",
  isBlocked: false,
  ...overrides,
});

const invokeBlockHandler = async (
  handler,
  targetId,
  actingAdminId
) => {
  const res = createRes();

  await handler(
    {
      params: { id: targetId },
      admin: { id: actingAdminId },
    },
    res
  );

  return res;
};

const invokeMenuReviewHandler = async (
  handler,
  targetId,
  reviewerEmail = "admin@example.com"
) => {
  const res = createRes();

  await handler(
    {
      params: { id: targetId },
      user: { email: reviewerEmail, role: "admin" },
    },
    res
  );

  return res;
};

const invokeAdminMenuEndpoint = async (
  action,
  targetId,
  authorization
) => {
  const path = `/menu/:id/${action}`;
  const routeIndex = adminRoutes.stack.findIndex(
    (entry) =>
      entry.route &&
      entry.route.path === path &&
      entry.route.methods.patch
  );

  assert.ok(routeIndex >= 0, `PATCH ${path} route should exist`);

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
    params: { id: targetId },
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

test("admin block route is registered as PATCH", () => {
  const layer = adminRoutes.stack.find(
    (entry) =>
      entry.route && entry.route.path === "/users/:id/block"
  );

  assert.ok(layer, "block route should be registered");
  assert.equal(layer.route.methods.patch, true);
});

test("admin unblock route is registered as PATCH", () => {
  const layer = adminRoutes.stack.find(
    (entry) =>
      entry.route && entry.route.path === "/users/:id/unblock"
  );

  assert.ok(layer, "unblock route should be registered");
  assert.equal(layer.route.methods.patch, true);
});

test("block rejects an invalid MongoDB ObjectId", async () => {
  const admin = createAdmin();
  state.users = new FakeCollection([admin]);

  const res = await invokeBlockHandler(
    blockUser,
    "not-an-object-id",
    String(admin._id)
  );

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
});

test("block returns 404 for a missing user", async () => {
  const admin = createAdmin();
  state.users = new FakeCollection([admin]);

  const res = await invokeBlockHandler(
    blockUser,
    String(new ObjectId()),
    String(admin._id)
  );

  assert.equal(res.statusCode, 404);
});

test("block prevents an administrator from blocking themselves", async () => {
  const admin = createAdmin();
  state.users = new FakeCollection([admin]);

  const res = await invokeBlockHandler(
    blockUser,
    String(admin._id),
    String(admin._id)
  );

  assert.equal(res.statusCode, 403);
  assert.equal(admin.isBlocked, false);
});

test("block refuses to block the last active administrator", async () => {
  // This simulates the actor's admin privileges changing between
  // requireAdmin and this handler, leaving only the target active.
  const targetAdmin = createAdmin({
    email: "other-admin@example.com",
  });
  state.users = new FakeCollection([targetAdmin]);

  const res = await invokeBlockHandler(
    blockUser,
    String(targetAdmin._id),
    String(new ObjectId())
  );

  assert.equal(res.statusCode, 409);
  assert.equal(targetAdmin.isBlocked, false);
});

test("block allows blocking an administrator when another active admin remains", async () => {
  const actor = createAdmin();
  const targetAdmin = createAdmin({
    email: "other-admin@example.com",
  });
  state.users = new FakeCollection([actor, targetAdmin]);

  const res = await invokeBlockHandler(
    blockUser,
    String(targetAdmin._id),
    String(actor._id)
  );

  assert.equal(res.statusCode, 200);
  assert.equal(targetAdmin.isBlocked, true);
  assert.equal(targetAdmin.blockedBy, String(actor._id));
});

test("block stores audit metadata and blocks a customer", async () => {
  const admin = createAdmin();
  const customer = createCustomer();
  state.users = new FakeCollection([admin, customer]);

  const res = await invokeBlockHandler(
    blockUser,
    String(customer._id),
    String(admin._id)
  );

  assert.equal(res.statusCode, 200);
  assert.equal(customer.isBlocked, true);
  assert.ok(customer.blockedAt instanceof Date);
  assert.equal(customer.blockedBy, String(admin._id));
  assert.ok(customer.updatedAt instanceof Date);
  assert.equal(res.body.data.isBlocked, true);
  assert.equal(res.body.data.blockedBy, String(admin._id));
});

test("repeated block requests are safe and do not change audit data", async () => {
  const admin = createAdmin();
  const customer = createCustomer();
  state.users = new FakeCollection([admin, customer]);

  const first = await invokeBlockHandler(
    blockUser,
    String(customer._id),
    String(admin._id)
  );

  assert.equal(first.statusCode, 200);

  const firstBlockedAt = customer.blockedAt.getTime();

  const second = await invokeBlockHandler(
    blockUser,
    String(customer._id),
    String(admin._id)
  );

  assert.equal(second.statusCode, 200);
  assert.equal(second.body.message, "User is already blocked.");
  assert.equal(customer.blockedAt.getTime(), firstBlockedAt);
});

test("unblock clears block metadata", async () => {
  const admin = createAdmin();
  const customer = createCustomer({
    isBlocked: true,
    blockedAt: new Date(),
    blockedBy: String(admin._id),
  });
  state.users = new FakeCollection([admin, customer]);

  const res = await invokeBlockHandler(
    unblockUser,
    String(customer._id),
    String(admin._id)
  );

  assert.equal(res.statusCode, 200);
  assert.equal(customer.isBlocked, false);
  assert.equal("blockedAt" in customer, false);
  assert.equal("blockedBy" in customer, false);
  assert.ok(customer.updatedAt instanceof Date);
  assert.equal(res.body.data.isBlocked, false);
  assert.equal(res.body.data.blockedAt, null);
  assert.equal(res.body.data.blockedBy, null);
});

test("repeated unblock requests are safe no-ops", async () => {
  const admin = createAdmin();
  const customer = createCustomer();
  state.users = new FakeCollection([admin, customer]);

  const first = await invokeBlockHandler(
    unblockUser,
    String(customer._id),
    String(admin._id)
  );

  assert.equal(first.statusCode, 200);
  assert.equal(first.body.message, "User is already unblocked.");

  const updatedAt = customer.updatedAt;

  const second = await invokeBlockHandler(
    unblockUser,
    String(customer._id),
    String(admin._id)
  );

  assert.equal(second.statusCode, 200);
  assert.equal(customer.updatedAt, updatedAt);
});

test("unblock returns 404 for a missing user", async () => {
  const admin = createAdmin();
  state.users = new FakeCollection([admin]);

  const res = await invokeBlockHandler(
    unblockUser,
    String(new ObjectId()),
    String(admin._id)
  );

  assert.equal(res.statusCode, 404);
});

test("authenticate rejects a blocked user with an existing token", async () => {
  const blockedUser = createCustomer({
    isBlocked: true,
    blockedAt: new Date(),
    blockedBy: String(new ObjectId()),
  });

  state.users = new FakeCollection([blockedUser]);
  joseState.payload = {
    sub: String(blockedUser._id),
    email: blockedUser.email,
    role: "customer",
  };
  joseState.error = null;

  const req = {
    headers: { authorization: "Bearer existing-token" },
  };
  const res = createRes();
  let nextCalled = false;

  await authenticate(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
});

test("authenticate allows an unblocked user even if the token says blocked", async () => {
  const activeUser = createCustomer();

  state.users = new FakeCollection([activeUser]);
  joseState.payload = {
    sub: String(activeUser._id),
    email: activeUser.email,
    role: "customer",
    isBlocked: true,
  };
  joseState.error = null;

  const req = {
    headers: { authorization: "Bearer existing-token" },
  };
  const res = createRes();
  let nextCalled = false;

  await authenticate(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.user.email, activeUser.email);
  assert.equal(req.user.role, "customer");
});

test("authenticate rejects a token whose account no longer exists", async () => {
  state.users = new FakeCollection([]);
  joseState.payload = {
    sub: String(new ObjectId()),
    email: "deleted@example.com",
    role: "customer",
  };
  joseState.error = null;

  const req = {
    headers: { authorization: "Bearer existing-token" },
  };
  const res = createRes();
  let nextCalled = false;

  await authenticate(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test("authenticate returns 500 when the account lookup fails", async () => {
  state.users = {
    findOne: async () => {
      throw new Error("database unavailable");
    },
  };
  joseState.payload = {
    sub: String(new ObjectId()),
    email: "customer@example.com",
    role: "customer",
  };
  joseState.error = null;

  const req = {
    headers: { authorization: "Bearer existing-token" },
  };
  const res = createRes();
  let nextCalled = false;

  await authenticate(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 500);
  assert.equal(nextCalled, false);
});

test("requireAdmin rejects a blocked administrator", async () => {
  const admin = createAdmin({ isBlocked: true });
  state.users = new FakeCollection([admin]);

  const req = {
    user: {
      id: String(admin._id),
      email: admin.email,
      role: "admin",
    },
  };
  const res = createRes();
  let nextCalled = false;

  await requireAdmin(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
});

test("requireAdmin allows an active administrator", async () => {
  const admin = createAdmin();
  state.users = new FakeCollection([admin]);

  const req = {
    user: {
      id: String(admin._id),
      email: admin.email,
      role: "admin",
    },
  };
  const res = createRes();
  let nextCalled = false;

  await requireAdmin(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.admin.id, String(admin._id));
});

test("existing admin menu approval behavior is unchanged", async () => {
  const menuItemId = new ObjectId();
  const menuItem = {
    _id: menuItemId,
    name: "Test Pizza",
    status: "pending",
    createdAt: new Date(),
  };

  state.menuItems = new FakeCollection([menuItem]);

  const req = {
    params: { id: String(menuItemId) },
    user: { email: "admin@example.com", role: "admin" },
  };
  const res = createRes();

  await approveMenuItem(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(menuItem.status, "approved");
  assert.equal(menuItem.reviewedBy, "admin@example.com");
  assert.ok(menuItem.reviewedAt instanceof Date);
});

// ---------------------------------------------------------------------------
// Admin menu review state transitions.
// ---------------------------------------------------------------------------

test("admin can approve a pending menu item", async () => {
  const menuItemId = new ObjectId();
  const menuItem = {
    _id: menuItemId,
    name: "Pending Pizza",
    status: "pending",
    createdAt: new Date(),
  };

  state.menuItems = new FakeCollection([menuItem]);

  const res = await invokeMenuReviewHandler(
    approveMenuItem,
    String(menuItemId),
    "reviewer@example.com"
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "Menu item approved successfully.");
  assert.equal(menuItem.status, "approved");
  assert.equal(menuItem.reviewedBy, "reviewer@example.com");
  assert.ok(menuItem.reviewedAt instanceof Date);
  assert.ok(menuItem.updatedAt instanceof Date);
  assert.equal(res.body.data.status, "approved");
});

test("admin can reject a pending menu item", async () => {
  const menuItemId = new ObjectId();
  const menuItem = {
    _id: menuItemId,
    name: "Pending Pizza",
    status: "pending",
    createdAt: new Date(),
  };

  state.menuItems = new FakeCollection([menuItem]);

  const res = await invokeMenuReviewHandler(
    rejectMenuItem,
    String(menuItemId),
    "reviewer@example.com"
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "Menu item rejected successfully.");
  assert.equal(menuItem.status, "rejected");
  assert.equal(menuItem.reviewedBy, "reviewer@example.com");
  assert.ok(menuItem.reviewedAt instanceof Date);
  assert.ok(menuItem.updatedAt instanceof Date);
  assert.equal(res.body.data.status, "rejected");
});

test("approving an already-approved item returns 409 without changing it", async () => {
  const menuItemId = new ObjectId();
  const originalReviewedAt = new Date("2026-01-01T00:00:00.000Z");
  const menuItem = {
    _id: menuItemId,
    name: "Approved Pizza",
    status: "approved",
    reviewedBy: "first-admin@example.com",
    reviewedAt: originalReviewedAt,
    createdAt: new Date(),
  };

  state.menuItems = new FakeCollection([menuItem]);

  const res = await invokeMenuReviewHandler(
    approveMenuItem,
    String(menuItemId),
    "second-admin@example.com"
  );

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /pending/i);
  assert.equal(menuItem.status, "approved");
  assert.equal(menuItem.reviewedBy, "first-admin@example.com");
  assert.equal(menuItem.reviewedAt.getTime(), originalReviewedAt.getTime());
});

test("rejecting an already-rejected item returns 409 without changing it", async () => {
  const menuItemId = new ObjectId();
  const originalReviewedAt = new Date("2026-01-01T00:00:00.000Z");
  const menuItem = {
    _id: menuItemId,
    name: "Rejected Pizza",
    status: "rejected",
    reviewedBy: "first-admin@example.com",
    reviewedAt: originalReviewedAt,
    createdAt: new Date(),
  };

  state.menuItems = new FakeCollection([menuItem]);

  const res = await invokeMenuReviewHandler(
    rejectMenuItem,
    String(menuItemId),
    "second-admin@example.com"
  );

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /pending/i);
  assert.equal(menuItem.status, "rejected");
  assert.equal(menuItem.reviewedBy, "first-admin@example.com");
  assert.equal(menuItem.reviewedAt.getTime(), originalReviewedAt.getTime());
});

test("rejecting an approved item returns 409 without changing it", async () => {
  const menuItemId = new ObjectId();
  const originalReviewedAt = new Date("2026-01-01T00:00:00.000Z");
  const menuItem = {
    _id: menuItemId,
    name: "Approved Pizza",
    status: "approved",
    reviewedBy: "first-admin@example.com",
    reviewedAt: originalReviewedAt,
    createdAt: new Date(),
  };

  state.menuItems = new FakeCollection([menuItem]);

  const res = await invokeMenuReviewHandler(
    rejectMenuItem,
    String(menuItemId),
    "second-admin@example.com"
  );

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /pending/i);
  assert.equal(menuItem.status, "approved");
  assert.equal(menuItem.reviewedBy, "first-admin@example.com");
  assert.equal(menuItem.reviewedAt.getTime(), originalReviewedAt.getTime());
});

test("concurrent approve and reject requests cannot both succeed", async () => {
  const menuItemId = new ObjectId();
  const menuItem = {
    _id: menuItemId,
    name: "Pending Pizza",
    status: "pending",
    createdAt: new Date(),
  };

  state.menuItems = new FakeCollection([menuItem]);

  const [approveRes, rejectRes] = await Promise.all([
    invokeMenuReviewHandler(
      approveMenuItem,
      String(menuItemId),
      "approve-admin@example.com"
    ),
    invokeMenuReviewHandler(
      rejectMenuItem,
      String(menuItemId),
      "reject-admin@example.com"
    ),
  ]);

  const statusCodes = [
    approveRes.statusCode,
    rejectRes.statusCode,
  ].sort((a, b) => a - b);

  assert.deepEqual(statusCodes, [200, 409]);

  const approved = approveRes.statusCode === 200;

  assert.equal(menuItem.status, approved ? "approved" : "rejected");
  assert.equal(
    menuItem.reviewedBy,
    approved ? "approve-admin@example.com" : "reject-admin@example.com"
  );

  const loser = approved ? rejectRes : approveRes;

  assert.equal(loser.body.success, false);
  assert.match(loser.body.message, /pending/i);
});

test("missing menu items preserve the 404 response for approve and reject", async () => {
  state.menuItems = new FakeCollection([]);

  for (const handler of [approveMenuItem, rejectMenuItem]) {
    const res = await invokeMenuReviewHandler(
      handler,
      String(new ObjectId())
    );

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, "Menu item not found.");
  }
});

test("unauthenticated requests cannot approve a menu item", async () => {
  const menuItemId = new ObjectId();
  const menuItem = {
    _id: menuItemId,
    name: "Pending Pizza",
    status: "pending",
    createdAt: new Date(),
  };

  state.users = new FakeCollection([]);
  state.menuItems = new FakeCollection([menuItem]);

  const res = await invokeAdminMenuEndpoint(
    "approve",
    String(menuItemId)
  );

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
  assert.equal(menuItem.status, "pending");
});

test("non-admin users cannot reject a menu item", async () => {
  const customer = createCustomer();
  const menuItemId = new ObjectId();
  const menuItem = {
    _id: menuItemId,
    name: "Pending Pizza",
    status: "pending",
    createdAt: new Date(),
  };

  state.users = new FakeCollection([customer]);
  state.menuItems = new FakeCollection([menuItem]);
  joseState.payload = {
    sub: String(customer._id),
    email: customer.email,
    role: customer.role,
  };
  joseState.error = null;

  const res = await invokeAdminMenuEndpoint(
    "reject",
    String(menuItemId),
    "Bearer test-token"
  );

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.equal(menuItem.status, "pending");
});
