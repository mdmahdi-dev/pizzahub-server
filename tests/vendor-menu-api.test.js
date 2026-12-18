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

// A controllable Multer replacement. The real upload middleware still
// applies its own fileFilter and error mapping around these callbacks.
class FakeMulterError extends Error {
  constructor(code) {
    super(code);
    this.name = "MulterError";
    this.code = code;
  }
}

const uploadState = {
  mode: "file",
  file: null,
  error: null,
  options: null,
};

const fakeMulter = (options) => {
  uploadState.options = options;

  return {
    single(field) {
      return (req, res, callback) => {
        if (field !== "image") {
          return callback(new Error("Unexpected upload field."));
        }

        if (uploadState.mode === "none") {
          return callback(null);
        }

        if (uploadState.mode === "error") {
          return callback(uploadState.error);
        }

        const file = uploadState.file;

        return options.fileFilter(req, file, (filterError, accepted) => {
          if (filterError) {
            return callback(filterError);
          }

          if (accepted) {
            req.file = file;
          }

          return callback(null);
        });
      };
    },
  };
};

fakeMulter.MulterError = FakeMulterError;
fakeMulter.memoryStorage = () => ({ type: "memory" });

const multerPath = require.resolve("multer");

require.cache[multerPath] = {
  id: multerPath,
  filename: multerPath,
  loaded: true,
  exports: fakeMulter,
};

const imgbbState = {
  calls: [],
  error: null,
  imageUrl: "https://imgbb.test/menu-image.png",
};

const imgbbPath = require.resolve("../src/utils/imgbb");

require.cache[imgbbPath] = {
  id: imgbbPath,
  filename: imgbbPath,
  loaded: true,
  exports: {
    uploadImageToImgBB: async (file) => {
      imgbbState.calls.push(file);

      if (imgbbState.error) {
        throw imgbbState.error;
      }

      return { imageUrl: imgbbState.imageUrl };
    },
  },
};

const vendorRoutes = require("../src/routes/vendor.routes");
const {
  uploadMenuImage,
} = require("../src/middleware/upload.middleware");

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

const FUTURE_EXPIRY = new Date(
  Date.now() + 30 * 24 * 60 * 60 * 1000
);

const PAST_EXPIRY = new Date(
  Date.now() - 30 * 24 * 60 * 60 * 1000
);

const createVendor = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Vendor Owner",
  email: `vendor-${new ObjectId().toHexString()}@example.com`,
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
    ...overrides,
  });

const createPremiumVendor = (overrides = {}) =>
  createVendor({
    subscriptionPlan: "premium",
    subscriptionStatus: "active",
    subscriptionExpiresAt: FUTURE_EXPIRY,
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

const createMenuItem = (vendorId, overrides = {}) => ({
  _id: new ObjectId(),
  name: "Margherita",
  description: "Cheese pizza",
  category: "Pizza",
  location: "Dhaka",
  price: 12.5,
  imageUrl: "https://imgbb.test/existing.png",
  vendorId: String(vendorId),
  vendorName: "Pizza Place",
  status: "approved",
  isActive: true,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  ...overrides,
});

const defaultFile = () => ({
  buffer: Buffer.from("fake-image-bytes"),
  mimetype: "image/png",
  originalname: "pizza.png",
  size: 1024,
});

const menuBody = (overrides = {}) => ({
  name: "Pepperoni Pizza",
  description: "Spicy pepperoni",
  category: "Pizza",
  location: "Dhaka",
  price: "15.5",
  ...overrides,
});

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

  uploadState.mode = "file";
  uploadState.file = defaultFile();
  uploadState.error = null;

  imgbbState.calls = [];
  imgbbState.error = null;
  imgbbState.imageUrl = "https://imgbb.test/menu-image.png";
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

const invokeUpload = async ({ mode = "file", file, error } = {}) => {
  uploadState.mode = mode;
  uploadState.file = file || defaultFile();
  uploadState.error = error || null;

  const req = {};
  const res = createRes();
  let nextCalled = false;

  await uploadMenuImage(req, res, () => {
    nextCalled = true;
  });

  return { req, res, nextCalled };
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

const findStoredItem = (itemId) =>
  state.menuItems.docs.find(
    (doc) => String(doc._id) === String(itemId)
  );

// ---------------------------------------------------------------------------
// Route registration, creation, and access control.
// ---------------------------------------------------------------------------

test("vendor menu routes are registered with upload middleware where expected", () => {
  assert.ok(findRoute("get", "/menu"));
  assert.ok(findRoute("post", "/menu"));
  assert.ok(findRoute("put", "/menu/:id"));
  assert.ok(findRoute("delete", "/menu/:id"));
  assert.ok(findRoute("patch", "/menu/:id/status"));

  assert.equal(findRoute("post", "/menu").route.stack.length, 4);
  assert.equal(findRoute("put", "/menu/:id").route.stack.length, 4);
  assert.equal(findRoute("delete", "/menu/:id").route.stack.length, 3);
  assert.equal(
    findRoute("patch", "/menu/:id/status").route.stack.length,
    3
  );
});

test("vendor creates a menu item successfully", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });

  const res = await invokeVendorEndpoint({
    method: "post",
    path: "/menu",
    authorization: loginAs(vendor),
    body: menuBody({
      name: "  Pepperoni Pizza  ",
      description: "  Spicy pepperoni  ",
      category: "  Pizza  ",
      location: "  Dhaka  ",
    }),
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(
    res.body.message,
    "Menu item created successfully. It is waiting for admin approval."
  );

  const item = res.body.data;

  assert.equal(item.id, String(state.menuItems.docs[0]._id));
  assert.equal(item.name, "Pepperoni Pizza");
  assert.equal(item.description, "Spicy pepperoni");
  assert.equal(item.category, "Pizza");
  assert.equal(item.location, "Dhaka");
  assert.equal(item.price, 15.5);
  assert.equal(item.imageUrl, imgbbState.imageUrl);
  assert.equal(item.vendorId, String(vendor._id));
  assert.equal(item.vendorName, vendor.businessName);
  assert.equal(item.status, "pending");
  assert.equal(item.isActive, true);
  assert.ok(item.createdAt instanceof Date);
  assert.ok(item.updatedAt instanceof Date);

  assert.equal(state.menuItems.docs.length, 1);
  assert.equal(state.menuItems.docs[0].status, "pending");
  assert.equal(state.menuItems.docs[0].isActive, true);
  assert.equal(imgbbState.calls.length, 1);
});

test("unauthenticated and non-vendor users cannot create menu items", async () => {
  const vendor = createFreeVendor();
  const customer = createCustomer();
  const admin = createAdmin();

  setup({ users: [vendor, customer, admin] });

  const unauthenticated = await invokeVendorEndpoint({
    method: "post",
    path: "/menu",
    body: menuBody(),
  });

  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(unauthenticated.body.success, false);

  for (const user of [customer, admin]) {
    const res = await invokeVendorEndpoint({
      method: "post",
      path: "/menu",
      authorization: loginAs(user),
      body: menuBody(),
    });

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  }

  assert.equal(state.menuItems.docs.length, 0);
});

test("menu item required fields are validated", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });

  for (const field of [
    "name",
    "description",
    "category",
    "location",
  ]) {
    const res = await invokeVendorEndpoint({
      method: "post",
      path: "/menu",
      authorization: loginAs(vendor),
      body: menuBody({ [field]: "   " }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "Please provide all required menu item details."
    );
  }

  assert.equal(state.menuItems.docs.length, 0);
});

test("invalid menu item prices are rejected", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });

  for (const price of [0, -5, "not-a-price", null, Infinity]) {
    const res = await invokeVendorEndpoint({
      method: "post",
      path: "/menu",
      authorization: loginAs(vendor),
      body: menuBody({ price }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "Please provide a valid price greater than zero."
    );
  }

  assert.equal(state.menuItems.docs.length, 0);
});

test("oversized name, description, category, and location are rejected", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });

  for (const overrides of [
    { name: "a".repeat(101) },
    { description: "a".repeat(1001) },
    { category: "a".repeat(51) },
    { location: "a".repeat(101) },
  ]) {
    const res = await invokeVendorEndpoint({
      method: "post",
      path: "/menu",
      authorization: loginAs(vendor),
      body: menuBody(overrides),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(
      res.body.message,
      "One or more fields exceed the allowed length."
    );
  }

  assert.equal(state.menuItems.docs.length, 0);
});

// ---------------------------------------------------------------------------
// Ownership, review, and activation behavior.
// ---------------------------------------------------------------------------

test("vendor can update and delete their own menu item", async () => {
  const vendor = createFreeVendor();
  const item = createMenuItem(vendor._id, { status: "pending" });

  setup({ users: [vendor], menuItems: [item] });

  uploadState.mode = "none";

  const updateRes = await invokeVendorEndpoint({
    method: "put",
    path: "/menu/:id",
    authorization: loginAs(vendor),
    params: { id: String(item._id) },
    body: menuBody({ name: "Updated Pizza", price: 18 }),
  });

  assert.equal(updateRes.statusCode, 200);
  assert.equal(updateRes.body.success, true);
  assert.equal(updateRes.body.message, "Menu item updated successfully.");
  assert.equal(updateRes.body.data.name, "Updated Pizza");
  assert.equal(updateRes.body.data.price, 18);

  const deleteRes = await invokeVendorEndpoint({
    method: "delete",
    path: "/menu/:id",
    authorization: loginAs(vendor),
    params: { id: String(item._id) },
  });

  assert.equal(deleteRes.statusCode, 200);
  assert.equal(deleteRes.body.success, true);
  assert.equal(
    deleteRes.body.message,
    "Menu item deleted successfully."
  );
  assert.equal(deleteRes.body.data.id, String(item._id));
  assert.equal(state.menuItems.docs.length, 0);
});

test("vendors cannot update, delete, or change status of another vendor's item", async () => {
  const vendor = createFreeVendor();
  const otherVendor = createFreeVendor();
  const item = createMenuItem(otherVendor._id);

  setup({ users: [vendor], menuItems: [item] });

  uploadState.mode = "none";

  const updateRes = await invokeVendorEndpoint({
    method: "put",
    path: "/menu/:id",
    authorization: loginAs(vendor),
    params: { id: String(item._id) },
    body: menuBody(),
  });

  const deleteRes = await invokeVendorEndpoint({
    method: "delete",
    path: "/menu/:id",
    authorization: loginAs(vendor),
    params: { id: String(item._id) },
  });

  const statusRes = await invokeVendorEndpoint({
    method: "patch",
    path: "/menu/:id/status",
    authorization: loginAs(vendor),
    params: { id: String(item._id) },
    body: { isActive: false },
  });

  assert.equal(updateRes.statusCode, 404);
  assert.equal(deleteRes.statusCode, 404);
  assert.equal(statusRes.statusCode, 404);
  assert.equal(updateRes.body.message, "Menu item not found.");
  assert.equal(deleteRes.body.message, "Menu item not found.");
  assert.equal(statusRes.body.message, "Menu item not found.");
  assert.equal(state.menuItems.docs.length, 1);
  assert.equal(findStoredItem(item._id).status, "approved");
  assert.equal(findStoredItem(item._id).isActive, true);
});

test("vendor can list only their own menu items newest first", async () => {
  const vendor = createFreeVendor();
  const otherVendor = createFreeVendor();
  const older = createMenuItem(vendor._id, {
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const newer = createMenuItem(vendor._id, {
    createdAt: new Date("2026-02-01T00:00:00.000Z"),
  });
  const other = createMenuItem(otherVendor._id);

  setup({
    users: [vendor, otherVendor],
    menuItems: [older, newer, other],
  });

  const res = await invokeVendorEndpoint({
    method: "get",
    path: "/menu",
    authorization: loginAs(vendor),
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.results, 2);
  assert.deepEqual(
    res.body.data.map((item) => String(item._id)),
    [String(newer._id), String(older._id)]
  );
});

test("approved and rejected edits return items to pending review", async () => {
  const vendor = createFreeVendor();

  for (const status of ["approved", "rejected"]) {
    const item = createMenuItem(vendor._id, {
      status,
      reviewedBy: "admin@example.com",
      reviewedAt: new Date("2026-01-02T00:00:00.000Z"),
    });

    setup({ users: [vendor], menuItems: [item] });

    uploadState.mode = "none";

    const res = await invokeVendorEndpoint({
      method: "put",
      path: "/menu/:id",
      authorization: loginAs(vendor),
      params: { id: String(item._id) },
      body: menuBody({ name: "Changed Pizza" }),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(
      res.body.message,
      "Menu item updated successfully. It is waiting for admin approval."
    );
    assert.equal(res.body.data.status, "pending");
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        res.body.data,
        "reviewedBy"
      ),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        res.body.data,
        "reviewedAt"
      ),
      false
    );

    const stored = findStoredItem(item._id);

    assert.equal(stored.status, "pending");
    assert.equal(stored.reviewedBy, undefined);
    assert.equal(stored.reviewedAt, undefined);
  }
});

test("vendor can activate and deactivate menu items", async () => {
  const vendor = createFreeVendor();

  const activeItem = createMenuItem(vendor._id, {
    isActive: true,
  });

  setup({ users: [vendor], menuItems: [activeItem] });

  const deactivated = await invokeVendorEndpoint({
    method: "patch",
    path: "/menu/:id/status",
    authorization: loginAs(vendor),
    params: { id: String(activeItem._id) },
    body: { isActive: false },
  });

  assert.equal(deactivated.statusCode, 200);
  assert.equal(
    deactivated.body.message,
    "Menu item deactivated successfully."
  );
  assert.equal(deactivated.body.data.isActive, false);
  assert.equal(findStoredItem(activeItem._id).isActive, false);

  const alreadyInactive = await invokeVendorEndpoint({
    method: "patch",
    path: "/menu/:id/status",
    authorization: loginAs(vendor),
    params: { id: String(activeItem._id) },
    body: { isActive: false },
  });

  assert.equal(alreadyInactive.statusCode, 200);
  assert.equal(
    alreadyInactive.body.message,
    "Menu item is already inactive."
  );

  const activated = await invokeVendorEndpoint({
    method: "patch",
    path: "/menu/:id/status",
    authorization: loginAs(vendor),
    params: { id: String(activeItem._id) },
    body: { isActive: true },
  });

  assert.equal(activated.statusCode, 200);
  assert.equal(
    activated.body.message,
    "Menu item activated successfully."
  );
  assert.equal(activated.body.data.isActive, true);
  assert.equal(findStoredItem(activeItem._id).isActive, true);

  const alreadyActive = await invokeVendorEndpoint({
    method: "patch",
    path: "/menu/:id/status",
    authorization: loginAs(vendor),
    params: { id: String(activeItem._id) },
    body: { isActive: true },
  });

  assert.equal(alreadyActive.statusCode, 200);
  assert.equal(
    alreadyActive.body.message,
    "Menu item is already active."
  );
});

// ---------------------------------------------------------------------------
// Subscription limits.
// ---------------------------------------------------------------------------

test("Free vendors cannot exceed three active menu items", async () => {
  const vendor = createFreeVendor();
  const items = Array.from({ length: 3 }, () =>
    createMenuItem(vendor._id)
  );

  setup({ users: [vendor], menuItems: items });

  const res = await invokeVendorEndpoint({
    method: "post",
    path: "/menu",
    authorization: loginAs(vendor),
    body: menuBody(),
  });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.match(
    res.body.message,
    /Free plan allows only 3 active menu items/
  );
  assert.equal(state.menuItems.docs.length, 3);
  assert.equal(imgbbState.calls.length, 0);
});

test("Premium vendors can exceed three active menu items", async () => {
  const vendor = createPremiumVendor();
  const items = Array.from({ length: 3 }, () =>
    createMenuItem(vendor._id)
  );

  setup({ users: [vendor], menuItems: items });

  const res = await invokeVendorEndpoint({
    method: "post",
    path: "/menu",
    authorization: loginAs(vendor),
    body: menuBody(),
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(state.menuItems.docs.length, 4);
});

test("expired and invalid Premium subscriptions fall back to Free limits", async () => {
  const expiredVendor = createPremiumVendor({
    subscriptionExpiresAt: PAST_EXPIRY,
  });
  const invalidVendor = createPremiumVendor({
    subscriptionExpiresAt: "not-a-date",
  });

  for (const vendor of [expiredVendor, invalidVendor]) {
    setup({
      users: [vendor],
      menuItems: Array.from({ length: 3 }, () =>
        createMenuItem(vendor._id)
      ),
    });

    const res = await invokeVendorEndpoint({
      method: "post",
      path: "/menu",
      authorization: loginAs(vendor),
      body: menuBody(),
    });

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
    assert.match(
      res.body.message,
      /Free plan allows only 3 active menu items/
    );
    assert.equal(state.menuItems.docs.length, 3);
  }
});

// ---------------------------------------------------------------------------
// Upload and ImgBB handling.
// ---------------------------------------------------------------------------

test("upload middleware enforces image types, size, and upload errors", async () => {
  assert.ok(uploadState.options);
  assert.equal(
    uploadState.options.limits.fileSize,
    5 * 1024 * 1024
  );
  assert.equal(uploadState.options.limits.files, 1);

  for (const mimetype of [
    "image/jpeg",
    "image/png",
    "image/webp",
  ]) {
    const file = { ...defaultFile(), mimetype };
    const result = await invokeUpload({ mode: "file", file });

    assert.equal(result.nextCalled, true);
    assert.equal(result.req.file, file);
    assert.equal(result.res.body, null);
  }

  const wrongType = await invokeUpload({
    mode: "file",
    file: { ...defaultFile(), mimetype: "image/gif" },
  });

  assert.equal(wrongType.nextCalled, false);
  assert.equal(wrongType.res.statusCode, 400);
  assert.equal(
    wrongType.res.body.message,
    "Only JPG, PNG, and WebP images are allowed."
  );

  const tooLarge = await invokeUpload({
    mode: "error",
    error: new FakeMulterError("LIMIT_FILE_SIZE"),
  });

  assert.equal(tooLarge.nextCalled, false);
  assert.equal(tooLarge.res.statusCode, 400);
  assert.equal(
    tooLarge.res.body.message,
    "Image size must not exceed 5 MB."
  );

  const otherMulterError = await invokeUpload({
    mode: "error",
    error: new FakeMulterError("LIMIT_UNEXPECTED_FILE"),
  });

  assert.equal(otherMulterError.res.statusCode, 400);
  assert.equal(
    otherMulterError.res.body.message,
    "Image upload failed."
  );

  const genericError = await invokeUpload({
    mode: "error",
    error: new Error("Upload parser failed."),
  });

  assert.equal(genericError.res.statusCode, 400);
  assert.equal(
    genericError.res.body.message,
    "Upload parser failed."
  );
});

test("upload failures prevent menu item creation", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });

  uploadState.mode = "error";
  uploadState.error = new FakeMulterError("LIMIT_FILE_SIZE");

  const res = await invokeVendorEndpoint({
    method: "post",
    path: "/menu",
    authorization: loginAs(vendor),
    body: menuBody(),
  });

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
  assert.equal(
    res.body.message,
    "Image size must not exceed 5 MB."
  );
  assert.equal(state.menuItems.docs.length, 0);
  assert.equal(imgbbState.calls.length, 0);
});

test("missing images and ImgBB failures return safe errors", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });

  uploadState.mode = "none";

  const missingImage = await invokeVendorEndpoint({
    method: "post",
    path: "/menu",
    authorization: loginAs(vendor),
    body: menuBody(),
  });

  assert.equal(missingImage.statusCode, 400);
  assert.equal(
    missingImage.body.message,
    "Please upload a pizza image."
  );

  setup({ users: [vendor] });

  imgbbState.error = new Error("ImgBB secret failure");

  const failedUpload = await invokeSilently({
    method: "post",
    path: "/menu",
    authorization: loginAs(vendor),
    body: menuBody(),
  });

  assert.equal(failedUpload.statusCode, 500);
  assert.equal(failedUpload.body.success, false);
  assert.equal(
    failedUpload.body.message,
    "Failed to create menu item."
  );
  assert.equal(
    JSON.stringify(failedUpload.body).includes("secret"),
    false
  );
  assert.equal(state.menuItems.docs.length, 0);
});

test("ImgBB failure during update leaves the item unchanged", async () => {
  const vendor = createFreeVendor();
  const item = createMenuItem(vendor._id, { status: "approved" });

  setup({ users: [vendor], menuItems: [item] });

  imgbbState.error = new Error("ImgBB secret update failure");

  const res = await invokeSilently({
    method: "put",
    path: "/menu/:id",
    authorization: loginAs(vendor),
    params: { id: String(item._id) },
    body: menuBody({ name: "Changed Pizza" }),
  });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.success, false);
  assert.equal(
    res.body.message,
    "Failed to update menu item."
  );
  assert.equal(JSON.stringify(res.body).includes("secret"), false);
  assert.equal(findStoredItem(item._id).name, item.name);
  assert.equal(findStoredItem(item._id).status, "approved");
});

// ---------------------------------------------------------------------------
// Deletion and database failures.
// ---------------------------------------------------------------------------

test("deleting a missing item or using an invalid ID returns safe errors", async () => {
  const vendor = createFreeVendor();

  setup({ users: [vendor] });

  const invalidId = await invokeVendorEndpoint({
    method: "delete",
    path: "/menu/:id",
    authorization: loginAs(vendor),
    params: { id: "not-an-object-id" },
  });

  const missing = await invokeVendorEndpoint({
    method: "delete",
    path: "/menu/:id",
    authorization: loginAs(vendor),
    params: { id: String(new ObjectId()) },
  });

  assert.equal(invalidId.statusCode, 400);
  assert.equal(invalidId.body.message, "Invalid menu item ID.");
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.message, "Menu item not found.");
});

test("vendor menu database failures return safe errors", async () => {
  const vendor = createFreeVendor();
  const item = createMenuItem(vendor._id, { isActive: false });
  const secretError = (operation) =>
    new Error(`MongoServerError: secret ${operation} failure`);

  const cases = [
    {
      name: "create insert",
      failures: { "menuItems.insertOne": secretError("insert") },
      invoke: () =>
        invokeVendorEndpoint({
          method: "post",
          path: "/menu",
          authorization: loginAs(vendor),
          body: menuBody(),
        }),
      message: "Failed to create menu item.",
    },
    {
      name: "list",
      failures: { "menuItems.find": secretError("find") },
      invoke: () =>
        invokeVendorEndpoint({
          method: "get",
          path: "/menu",
          authorization: loginAs(vendor),
        }),
      message: "Failed to fetch your menu items.",
    },
    {
      name: "update lookup",
      failures: { "menuItems.findOne": secretError("lookup") },
      invoke: () =>
        invokeVendorEndpoint({
          method: "put",
          path: "/menu/:id",
          authorization: loginAs(vendor),
          params: { id: String(item._id) },
          body: menuBody(),
        }),
      message: "Failed to update menu item.",
    },
    {
      name: "delete",
      failures: { "menuItems.deleteOne": secretError("delete") },
      invoke: () =>
        invokeVendorEndpoint({
          method: "delete",
          path: "/menu/:id",
          authorization: loginAs(vendor),
          params: { id: String(item._id) },
        }),
      message: "Failed to delete menu item.",
    },
    {
      name: "status count",
      failures: {
        "menuItems.countDocuments": secretError("count"),
      },
      invoke: () =>
        invokeVendorEndpoint({
          method: "patch",
          path: "/menu/:id/status",
          authorization: loginAs(vendor),
          params: { id: String(item._id) },
          body: { isActive: true },
        }),
      message: "Failed to update menu item status.",
    },
  ];

  for (const testCase of cases) {
    setup({
      users: [vendor],
      menuItems: [item],
      failures: testCase.failures,
    });

    if (testCase.name === "update lookup") {
      uploadState.mode = "none";
    }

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
