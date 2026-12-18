const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { ObjectId } = require("mongodb");

process.env.BETTER_AUTH_URL =
  process.env.BETTER_AUTH_URL || "http://localhost:3001";

// Low limits for integration tests. Each test uses distinct IPs/users so
// limiter state does not leak between tests.
process.env.RATE_LIMIT_PUBLIC_MENU_MAX = "2";
process.env.RATE_LIMIT_PUBLIC_MENU_WINDOW_MS = "60000";
process.env.RATE_LIMIT_ORDER_CREATE_MAX = "1";
process.env.RATE_LIMIT_ORDER_CREATE_WINDOW_MS = "60000";
process.env.RATE_LIMIT_VENDOR_UPLOAD_MAX = "1";
process.env.RATE_LIMIT_VENDOR_UPLOAD_WINDOW_MS = "60000";
process.env.RATE_LIMIT_STRIPE_CHECKOUT_MAX = "1";
process.env.RATE_LIMIT_STRIPE_CHECKOUT_WINDOW_MS = "60000";
process.env.RATE_LIMIT_ADMIN_WRITE_MAX = "1";
process.env.RATE_LIMIT_ADMIN_WRITE_WINDOW_MS = "60000";
process.env.RATE_LIMIT_BUSINESS_API_MAX = "2";
process.env.RATE_LIMIT_BUSINESS_API_WINDOW_MS = "60000";

const state = {
  users: [],
  menuItems: [],
};

const collectionsPath = require.resolve("../src/config/collections");

require.cache[collectionsPath] = {
  id: collectionsPath,
  filename: collectionsPath,
  loaded: true,
  exports: {
    getCollections: () => ({
      users: new FakeCollection(state.users),
      menuItems: new FakeCollection(state.menuItems),
      orders: new FakeCollection([]),
      transactions: new FakeCollection([]),
    }),
  },
};

// Health checks ping MongoDB; tests answer healthy without connecting.
const dbPath = require.resolve("../src/config/db");

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    pingDatabase: async () => true,
  },
};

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

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];

    if (expected instanceof ObjectId) {
      return String(actual) === String(expected);
    }

    if (
      expected &&
      typeof expected === "object" &&
      !Array.isArray(expected)
    ) {
      if (Object.prototype.hasOwnProperty.call(expected, "$ne")) {
        return String(actual) !== String(expected.$ne);
      }

      if (Object.prototype.hasOwnProperty.call(expected, "$regex")) {
        return new RegExp(
          expected.$regex,
          expected.$options || ""
        ).test(String(actual ?? ""));
      }
    }

    return actual === expected || String(actual) === String(expected);
  });

class FakeCollection {
  constructor(docs = []) {
    this.docs = docs;
  }

  async findOne(filter = {}) {
    const doc = this.docs.find((item) => matches(item, filter));
    return doc ? { ...doc } : null;
  }

  find(filter = {}) {
    const collection = this;

    return {
      sort() {
        return this;
      },

      async toArray() {
        return collection.docs
          .filter((doc) => matches(doc, filter))
          .map((doc) => ({ ...doc }));
      },
    };
  }

  async countDocuments(filter = {}) {
    return this.docs.filter((doc) => matches(doc, filter)).length;
  }

  async insertOne(doc) {
    this.docs.push({ ...doc });
    return { insertedId: doc._id };
  }
}

const {
  RATE_LIMIT_MESSAGE,
  rateLimiters,
  resolveRateLimitPolicies,
  resolveTrustProxy,
} = require("../src/middleware/rateLimit.middleware");
const app = require("../src/app");

const createUser = (role, email) => ({
  _id: new ObjectId(),
  name: role,
  email,
  role,
  isBlocked: false,
});

const setAuthUser = (user) => {
  joseState.payload = {
    sub: String(user._id),
    email: user.email,
    role: user.role,
  };
  joseState.error = null;
};

const simulateRequest = ({
  method = "GET",
  url = "/",
  headers = {},
  ip = "127.0.0.1",
  body = null,
}) =>
  new Promise((resolve, reject) => {
    const req = new http.IncomingMessage({ remoteAddress: ip });

    req.method = method;
    req.url = url;
    req.headers = { host: "localhost", ...headers };
    req.httpVersion = "1.1";
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;

    if (body !== null && body !== undefined) {
      const payload = Buffer.isBuffer(body)
        ? body
        : Buffer.from(
            typeof body === "string" ? body : JSON.stringify(body)
          );

      req.headers["content-length"] = String(payload.length);

      if (!req.headers["content-type"]) {
        req.headers["content-type"] = "application/json";
      }

      req.push(payload);
    }

    req.push(null);

    const res = new http.ServerResponse(req);
    let responseBody = "";
    let settled = false;

    const finish = () => {
      if (settled) {
        return;
      }

      settled = true;

      const text = responseBody;
      let parsed = null;

      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }

      resolve({
        statusCode: res.statusCode,
        headers: res.getHeaders(),
        body: parsed,
        text,
      });
    };

    const appendChunk = (chunk, encoding) => {
      if (!chunk) {
        return;
      }

      if (Buffer.isBuffer(chunk)) {
        responseBody += chunk.toString(
          typeof encoding === "string" ? encoding : "utf8"
        );
      } else {
        responseBody += String(chunk);
      }
    };

    res.write = (chunk, encoding, callback) => {
      appendChunk(chunk, encoding);

      if (typeof encoding === "function") {
        encoding();
      }

      if (typeof callback === "function") {
        callback();
      }

      return true;
    };

    res.end = (chunk, encoding, callback) => {
      appendChunk(chunk, encoding);

      if (typeof encoding === "function") {
        encoding();
      }

      if (typeof callback === "function") {
        callback();
      }

      finish();
      return res;
    };

    app.handle(req, res, (error) => {
      if (error && !settled) {
        settled = true;
        reject(error);
      }
    });
  });

const createFakeRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    headersSent: false,
  };

  res.status = (statusCode) => {
    res.statusCode = statusCode;
    return res;
  };

  res.setHeader = (name, value) => {
    res.headers[name.toLowerCase()] = value;
    return res;
  };

  res.getHeader = (name) => res.headers[name.toLowerCase()];

  res.removeHeader = (name) => {
    delete res.headers[name.toLowerCase()];
  };

  res.json = () => res;

  return res;
};

const invokeLimiter = (limiter, req) =>
  new Promise((resolve) => {
    const res = createFakeRes();
    let settled = false;

    const finish = (result) => {
      if (settled) {
        return;
      }

      settled = true;
      resolve(result);
    };

    res.json = (body) => {
      res.body = body;
      res.headersSent = true;
      finish({ res, nextCalled: false });
      return res;
    };

    const next = (error) => {
      finish({
        res,
        nextCalled: !error,
        error: error || null,
      });
    };

    Promise.resolve(
      limiter(
        {
          method: "GET",
          ip: "127.0.0.1",
          headers: {},
          socket: { remoteAddress: "127.0.0.1" },
          app: { get: () => false },
          ...req,
        },
        res,
        next
      )
    ).catch((error) => {
      finish({ res, nextCalled: false, error });
    });
  });

// ---------------------------------------------------------------------------
// Middleware behavior.
// ---------------------------------------------------------------------------

test("limiter allows requests below the limit and returns standard headers", async () => {
  const req = {
    ip: "203.0.113.10",
    socket: { remoteAddress: "203.0.113.10" },
  };

  const first = await invokeLimiter(rateLimiters.publicMenu, req);
  const second = await invokeLimiter(rateLimiters.publicMenu, req);

  assert.equal(first.nextCalled, true);
  assert.equal(first.res.headers["ratelimit-limit"], "2");
  assert.equal(first.res.headers["ratelimit-remaining"], "1");
  assert.ok(first.res.headers["ratelimit-reset"]);
  assert.ok(first.res.headers["ratelimit-policy"]);

  assert.equal(second.nextCalled, true);
  assert.equal(second.res.headers["ratelimit-limit"], "2");
  assert.equal(second.res.headers["ratelimit-remaining"], "0");
});

test("limiter rejects requests over the limit with 429 JSON and headers", async () => {
  const req = {
    ip: "203.0.113.11",
    socket: { remoteAddress: "203.0.113.11" },
  };

  await invokeLimiter(rateLimiters.publicMenu, req);
  await invokeLimiter(rateLimiters.publicMenu, req);

  const exceeded = await invokeLimiter(rateLimiters.publicMenu, req);

  assert.equal(exceeded.nextCalled, false);
  assert.equal(exceeded.res.statusCode, 429);
  assert.deepEqual(exceeded.res.body, {
    success: false,
    message: RATE_LIMIT_MESSAGE,
  });
  assert.equal(exceeded.res.headers["ratelimit-limit"], "2");
  assert.equal(exceeded.res.headers["ratelimit-remaining"], "0");
  assert.ok(exceeded.res.headers["ratelimit-reset"]);
  assert.ok(exceeded.res.headers["retry-after"]);
  assert.equal(
    Object.keys(exceeded.res.headers).some((name) =>
      name.startsWith("x-ratelimit-")
    ),
    false
  );
});

test("separate policies keep independent counters", async () => {
  const req = {
    ip: "203.0.113.12",
    socket: { remoteAddress: "203.0.113.12" },
  };

  await invokeLimiter(rateLimiters.publicMenu, req);
  await invokeLimiter(rateLimiters.publicMenu, req);
  const exhausted = await invokeLimiter(rateLimiters.publicMenu, req);

  assert.equal(exhausted.res.statusCode, 429);

  const orderResult = await invokeLimiter(
    rateLimiters.orderCreate,
    req
  );
  const checkoutResult = await invokeLimiter(
    rateLimiters.stripeCheckout,
    req
  );

  assert.equal(orderResult.nextCalled, true);
  assert.equal(checkoutResult.nextCalled, true);
  assert.equal(orderResult.res.headers["ratelimit-limit"], "1");
  assert.equal(checkoutResult.res.headers["ratelimit-limit"], "1");
});

test("authenticated users are keyed by verified user id", async () => {
  const reqForUser = (id, ip) => ({
    ip,
    user: { id },
    socket: { remoteAddress: ip },
  });

  const first = await invokeLimiter(
    rateLimiters.orderCreate,
    reqForUser("user-a", "203.0.113.13")
  );
  const secondDifferentIp = await invokeLimiter(
    rateLimiters.orderCreate,
    reqForUser("user-a", "203.0.113.14")
  );
  const otherUserSameIp = await invokeLimiter(
    rateLimiters.orderCreate,
    reqForUser("user-b", "203.0.113.13")
  );

  assert.equal(first.nextCalled, true);
  assert.equal(secondDifferentIp.res.statusCode, 429);
  assert.equal(otherUserSameIp.nextCalled, true);
});

// ---------------------------------------------------------------------------
// Configuration and proxy handling.
// ---------------------------------------------------------------------------

test("policy limits and windows are configurable with safe fallbacks", () => {
  const policies = resolveRateLimitPolicies({
    RATE_LIMIT_ORDER_CREATE_MAX: "7",
    RATE_LIMIT_ORDER_CREATE_WINDOW_MS: "30000",
    RATE_LIMIT_PUBLIC_MENU_MAX: "0",
    RATE_LIMIT_VENDOR_UPLOAD_MAX: "not-a-number",
  });

  assert.equal(policies.orderCreate.limit, 7);
  assert.equal(policies.orderCreate.windowMs, 30000);
  assert.equal(policies.publicMenu.limit, 300);
  assert.equal(policies.vendorUpload.limit, 30);
});

test("trust proxy configuration supports Render with bounded hops only", () => {
  assert.equal(resolveTrustProxy(undefined, {}), false);
  assert.equal(
    resolveTrustProxy(undefined, { NODE_ENV: "production" }),
    1
  );
  assert.equal(resolveTrustProxy(undefined, { RENDER: "true" }), 1);
  assert.equal(resolveTrustProxy("2", {}), 2);
  assert.equal(
    resolveTrustProxy("false", { NODE_ENV: "production" }),
    false
  );
  assert.equal(
    resolveTrustProxy("true", { NODE_ENV: "production" }),
    1
  );
  assert.equal(resolveTrustProxy("true", {}), false);
});

// ---------------------------------------------------------------------------
// App integration and exclusions.
// ---------------------------------------------------------------------------

test("public menu requests below and above the limit use the API error format", async () => {
  state.menuItems = [
    {
      _id: new ObjectId(),
      name: "Margherita",
      status: "approved",
      isActive: true,
    },
  ];

  const ip = "198.51.100.1";

  const first = await simulateRequest({
    url: "/api/menu",
    ip,
  });
  const second = await simulateRequest({
    url: "/api/menu",
    ip,
  });
  const third = await simulateRequest({
    url: "/api/menu",
    ip,
  });

  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["ratelimit-limit"], "2");
  assert.equal(first.headers["ratelimit-remaining"], "1");

  assert.equal(second.statusCode, 200);
  assert.equal(second.headers["ratelimit-remaining"], "0");

  assert.equal(third.statusCode, 429);
  assert.deepEqual(third.body, {
    success: false,
    message: RATE_LIMIT_MESSAGE,
  });
  assert.equal(third.headers["ratelimit-limit"], "2");
  assert.equal(third.headers["ratelimit-remaining"], "0");
});

test("health endpoint is never rate limited even from an exhausted IP", async () => {
  const ip = "198.51.100.1";

  // The public menu limiter is already exhausted for this IP above.
  for (let i = 0; i < 5; i += 1) {
    const res = await simulateRequest({
      url: "/api/health",
      ip,
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        res.headers,
        "ratelimit-limit"
      ),
      false
    );
  }
});

test("Stripe webhook route is not rate limited", async () => {
  const ip = "198.51.100.2";

  for (let i = 0; i < 4; i += 1) {
    const res = await simulateRequest({
      method: "POST",
      url: "/api/webhooks/stripe",
      ip,
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    assert.notEqual(res.statusCode, 429);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        res.headers,
        "ratelimit-limit"
      ),
      false
    );
  }
});

test("customer order creation is limited per authenticated user", async () => {
  const userA = createUser("customer", "customer-a@example.com");
  const userB = createUser("customer", "customer-b@example.com");

  state.users = [userA, userB];
  state.menuItems = [];

  const ip = "198.51.100.3";

  setAuthUser(userA);

  const first = await simulateRequest({
    method: "POST",
    url: "/api/orders",
    ip,
    headers: { authorization: "Bearer test-token" },
    body: {},
  });

  assert.notEqual(first.statusCode, 429);
  assert.equal(first.body.success, false);

  const second = await simulateRequest({
    method: "POST",
    url: "/api/orders",
    ip,
    headers: { authorization: "Bearer test-token" },
    body: {},
  });

  assert.equal(second.statusCode, 429);
  assert.deepEqual(second.body, {
    success: false,
    message: RATE_LIMIT_MESSAGE,
  });

  // Same user from another IP still shares the user-scoped counter.
  const sameUserOtherIp = await simulateRequest({
    method: "POST",
    url: "/api/orders",
    ip: "198.51.100.4",
    headers: { authorization: "Bearer test-token" },
    body: {},
  });

  assert.equal(sameUserOtherIp.statusCode, 429);

  // A different authenticated user from the same IP has a separate counter.
  setAuthUser(userB);

  const otherUser = await simulateRequest({
    method: "POST",
    url: "/api/orders",
    ip,
    headers: { authorization: "Bearer test-token" },
    body: {},
  });

  assert.notEqual(otherUser.statusCode, 429);
  assert.equal(otherUser.body.success, false);
});

test("vendor upload and Stripe checkout policies are wired independently", async () => {
  const ip = "198.51.100.5";

  const firstCheckout = await simulateRequest({
    method: "POST",
    url: "/api/vendor/subscription/checkout",
    ip,
    body: {},
  });

  assert.notEqual(firstCheckout.statusCode, 429);

  const secondCheckout = await simulateRequest({
    method: "POST",
    url: "/api/vendor/subscription/checkout",
    ip,
    body: {},
  });

  assert.equal(secondCheckout.statusCode, 429);
  assert.deepEqual(secondCheckout.body, {
    success: false,
    message: RATE_LIMIT_MESSAGE,
  });

  // Exhausting checkout does not affect the vendor upload policy.
  const firstUpload = await simulateRequest({
    method: "POST",
    url: "/api/vendor/menu",
    ip,
    body: {},
  });

  assert.notEqual(firstUpload.statusCode, 429);

  const secondUpload = await simulateRequest({
    method: "POST",
    url: "/api/vendor/menu",
    ip,
    body: {},
  });

  assert.equal(secondUpload.statusCode, 429);
});

test("admin write and admin read policies are independent", async () => {
  const admin = createUser("admin", "admin-rate@example.com");

  state.users = [admin];
  state.menuItems = [];

  const ip = "198.51.100.6";

  setAuthUser(admin);

  const firstWrite = await simulateRequest({
    method: "PATCH",
    url: "/api/admin/users/not-an-object-id/block",
    ip,
    headers: { authorization: "Bearer test-token" },
  });

  assert.equal(firstWrite.statusCode, 400);

  const secondWrite = await simulateRequest({
    method: "PATCH",
    url: "/api/admin/users/not-an-object-id/block",
    ip,
    headers: { authorization: "Bearer test-token" },
  });

  assert.equal(secondWrite.statusCode, 429);
  assert.deepEqual(secondWrite.body, {
    success: false,
    message: RATE_LIMIT_MESSAGE,
  });

  // Admin reads use the separate business API policy.
  const firstRead = await simulateRequest({
    method: "GET",
    url: "/api/admin/menu?status=all",
    ip,
    headers: { authorization: "Bearer test-token" },
  });

  assert.equal(firstRead.statusCode, 200);
  assert.notEqual(firstRead.statusCode, 429);
  assert.equal(firstRead.headers["ratelimit-limit"], "2");
  assert.equal(firstRead.headers["ratelimit-remaining"], "1");
});
