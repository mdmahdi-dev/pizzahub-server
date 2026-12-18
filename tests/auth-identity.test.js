const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

// The auth middleware reads this at module load time.
process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

const state = {
  users: null,
  lookupFilters: [],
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
  authenticate,
} = require("../src/middleware/auth.middleware");
const {
  authorize,
} = require("../src/middleware/role.middleware");
const {
  requireAdmin,
} = require("../src/middleware/admin.middleware");
const authRoutes = require("../src/routes/auth.routes");

const cloneDoc = (doc) => (doc ? { ...doc } : null);

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];

    if (expected instanceof ObjectId) {
      return String(actual) === String(expected);
    }

    return actual === expected || String(actual) === String(expected);
  });

class FakeUsersCollection {
  constructor(docs = []) {
    this.docs = docs;
  }

  async findOne(filter = {}) {
    state.lookupFilters.push(filter);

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

const createUser = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "User",
  email: "user@example.com",
  role: "customer",
  isBlocked: false,
  ...overrides,
});

const setup = (users = []) => {
  state.users = new FakeUsersCollection(users);
  state.lookupFilters = [];
};

const setPayload = (payload, error = null) => {
  joseState.payload = payload;
  joseState.error = error;
};

const payloadFor = (user, overrides = {}) => ({
  sub: String(user._id),
  email: user.email,
  role: user.role,
  ...overrides,
});

const invoke = async (middleware, req = {}) => {
  const res = createRes();
  let nextCalled = false;

  await middleware(
    {
      headers: { authorization: "Bearer test-token" },
      ...req,
    },
    res,
    () => {
      nextCalled = true;
    }
  );

  return { res, nextCalled };
};

const authenticatedReq = async (user, overrides = {}) => {
  setup([user]);
  setPayload(payloadFor(user, overrides));

  const req = {
    headers: { authorization: "Bearer test-token" },
  };
  const res = createRes();

  await authenticate(req, res, () => {});

  assert.equal(res.statusCode, 200);
  assert.equal(res.body, null);

  return req;
};

// ---------------------------------------------------------------------------
// Subject and database identity binding.
// ---------------------------------------------------------------------------

test("valid subject and existing user authenticates with database identity", async () => {
  const user = createUser({
    email: "vendor@example.com",
    role: "vendor",
  });

  setup([user]);
  setPayload(payloadFor(user));

  const { res, nextCalled } = await invoke(authenticate);

  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, null);

  const req = {
    headers: { authorization: "Bearer test-token" },
  };

  setup([user]);
  setPayload(payloadFor(user));

  const nextRes = createRes();

  await authenticate(req, nextRes, () => {});

  assert.deepEqual(req.user, {
    id: String(user._id),
    email: user.email,
    role: "vendor",
  });
  assert.equal(
    state.lookupFilters.some((filter) => "email" in filter),
    false,
    "authentication must not look up accounts by email"
  );
});

test("valid subject works with a non-ObjectId string database user id", async () => {
  const user = createUser({
    _id: "user_string_id_123",
    email: "string@example.com",
    role: "customer",
  });

  setup([user]);
  setPayload(payloadFor(user));

  const { res, nextCalled } = await invoke(authenticate);

  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test("missing or empty subject is rejected", async () => {
  const user = createUser();

  setup([user]);
  setPayload({
    email: user.email,
    role: user.role,
  });

  const missing = await invoke(authenticate);

  assert.equal(missing.res.statusCode, 401);
  assert.equal(missing.nextCalled, false);

  setPayload({
    sub: "   ",
    email: user.email,
    role: user.role,
  });

  const empty = await invoke(authenticate);

  assert.equal(empty.res.statusCode, 401);
  assert.equal(empty.nextCalled, false);
});

test("unknown subject is rejected", async () => {
  const user = createUser();

  setup([user]);
  setPayload({
    sub: String(new ObjectId()),
    email: user.email,
    role: user.role,
  });

  const { res, nextCalled } = await invoke(authenticate);

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test("subject/email mismatch is rejected even when the subject exists", async () => {
  const user = createUser({ email: "owner@example.com" });

  setup([user]);
  setPayload({
    sub: String(user._id),
    email: "other@example.com",
    role: user.role,
  });

  const { res, nextCalled } = await invoke(authenticate);

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test("email alone cannot authenticate without the matching subject", async () => {
  const user = createUser({ email: "owner@example.com" });

  setup([user]);
  setPayload({
    sub: String(new ObjectId()),
    email: user.email,
    role: user.role,
  });

  const { res, nextCalled } = await invoke(authenticate);

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

// ---------------------------------------------------------------------------
// Database role source of truth and role authorization.
// ---------------------------------------------------------------------------

test("token role differing from database role uses the database role", async () => {
  const user = createUser({ role: "customer" });

  const req = await authenticatedReq(user, {
    role: "admin",
  });

  assert.equal(req.user.role, "customer");

  const adminOnly = authorize("admin");
  const res = createRes();
  let nextCalled = false;

  adminOnly(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
});

test("GET /api/auth/me returns the actual database role", async () => {
  const user = createUser({
    email: "vendor@example.com",
    role: "vendor",
  });

  setup([user]);
  setPayload(payloadFor(user, { role: "admin" }));

  const route = authRoutes.stack.find(
    (entry) => entry.route && entry.route.path === "/me"
  );

  assert.ok(route, "GET /me route should exist");

  const req = {
    headers: { authorization: "Bearer test-token" },
  };
  const res = createRes();

  for (const layer of route.route.stack) {
    let nextCalled = false;

    await layer.handle(req, res, () => {
      nextCalled = true;
    });

    if (!nextCalled || res.body !== null) {
      break;
    }
  }

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data.user, {
    id: String(user._id),
    email: user.email,
    role: "vendor",
  });
});

test("vendor authorization allows database vendors and denies other roles", async () => {
  const vendor = createUser({
    email: "vendor@example.com",
    role: "vendor",
  });

  const vendorReq = await authenticatedReq(vendor, {
    role: "customer",
  });
  const vendorRes = createRes();
  let vendorNext = false;

  authorize("vendor")(vendorReq, vendorRes, () => {
    vendorNext = true;
  });

  assert.equal(vendorNext, true);

  const customer = createUser({
    email: "customer@example.com",
    role: "customer",
  });

  const customerReq = await authenticatedReq(customer, {
    role: "vendor",
  });
  const customerRes = createRes();
  let customerNext = false;

  authorize("vendor")(customerReq, customerRes, () => {
    customerNext = true;
  });

  assert.equal(customerRes.statusCode, 403);
  assert.equal(customerNext, false);
});

test("admin authorization uses the verified database role", async () => {
  const admin = createUser({
    email: "admin@example.com",
    role: "admin",
  });

  const adminReq = await authenticatedReq(admin, {
    role: "customer",
  });

  const authorizeRes = createRes();
  let authorizeNext = false;

  authorize("admin")(adminReq, authorizeRes, () => {
    authorizeNext = true;
  });

  assert.equal(authorizeNext, true);

  const requireAdminRes = createRes();
  let requireAdminNext = false;

  await requireAdmin(adminReq, requireAdminRes, () => {
    requireAdminNext = true;
  });

  assert.equal(requireAdminNext, true);
  assert.deepEqual(adminReq.admin, {
    id: String(admin._id),
    email: admin.email,
    role: "admin",
  });

  const customer = createUser({
    email: "customer@example.com",
    role: "customer",
  });

  const customerReq = await authenticatedReq(customer, {
    role: "admin",
  });
  const deniedRes = createRes();
  let deniedNext = false;

  authorize("admin")(customerReq, deniedRes, () => {
    deniedNext = true;
  });

  assert.equal(deniedRes.statusCode, 403);
  assert.equal(deniedNext, false);
});

test("requireAdmin rejects a user whose database role is not admin", async () => {
  const admin = createUser({ role: "admin" });

  const req = await authenticatedReq(admin);

  // Simulate the role changing in the database after authentication.
  state.users.docs[0].role = "customer";

  const res = createRes();
  let nextCalled = false;

  await requireAdmin(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
});

// ---------------------------------------------------------------------------
// Blocked accounts and database failures.
// ---------------------------------------------------------------------------

test("blocked account is rejected immediately with a valid token", async () => {
  const blocked = createUser({
    isBlocked: true,
  });

  setup([blocked]);
  setPayload(payloadFor(blocked));

  const { res, nextCalled } = await invoke(authenticate);

  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
});

test("database lookup failure during authentication returns 500", async () => {
  state.users = {
    findOne: async () => {
      throw new Error("database unavailable");
    },
  };
  setPayload({
    sub: String(new ObjectId()),
    email: "user@example.com",
    role: "customer",
  });

  const { res, nextCalled } = await invoke(authenticate);

  assert.equal(res.statusCode, 500);
  assert.equal(nextCalled, false);
});

test("database lookup failure during admin verification returns 500", async () => {
  state.users = {
    findOne: async () => {
      throw new Error("database unavailable");
    },
  };

  const req = {
    user: {
      id: String(new ObjectId()),
      email: "admin@example.com",
      role: "admin",
    },
  };
  const res = createRes();
  let nextCalled = false;

  await requireAdmin(req, res, () => {
    nextCalled = true;
  });

  assert.equal(res.statusCode, 500);
  assert.equal(nextCalled, false);
});

test("requireAdmin requires the database user id on the verified user", async () => {
  const admin = createUser({ role: "admin" });

  setup([admin]);

  const res = createRes();
  let nextCalled = false;

  await requireAdmin(
    { user: { email: admin.email, role: "admin" } },
    res,
    () => {
      nextCalled = true;
    }
  );

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});
