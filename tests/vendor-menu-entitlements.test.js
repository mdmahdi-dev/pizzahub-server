const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

// ---------------------------------------------------------------------------
// Replace the database-backed collections and the ImgBB client with
// controllable in-memory fakes. No MongoDB connection or network call is
// made by these tests, and no environment file is read.
// ---------------------------------------------------------------------------

const state = {
  users: null,
  menuItems: null,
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
      orders: {},
      transactions: {},
    }),
  },
};

let uploadCalls = 0;

const imgbbPath = require.resolve("../src/utils/imgbb");

require.cache[imgbbPath] = {
  id: imgbbPath,
  filename: imgbbPath,
  loaded: true,
  exports: {
    uploadImageToImgBB: async () => {
      uploadCalls += 1;
      return { imageUrl: "https://example.com/pizza.png" };
    },
  },
};

const {
  createMenuItem,
  updateMenuItemStatus,
} = require("../src/controllers/vendorMenu.controller");

// ---------------------------------------------------------------------------
// Minimal in-memory MongoDB collection fake.
// ---------------------------------------------------------------------------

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
    const stored = {
      ...doc,
      _id: doc._id || new ObjectId(),
    };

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

  async deleteOne(filter) {
    const index = this.docs.findIndex((doc) =>
      matches(doc, filter)
    );

    if (index === -1) {
      return { deletedCount: 0 };
    }

    this.docs.splice(index, 1);

    return { deletedCount: 1 };
  }
}

// ---------------------------------------------------------------------------
// Fixtures and helpers.
// ---------------------------------------------------------------------------

const FUTURE_EXPIRY = new Date(
  Date.now() + 30 * 24 * 60 * 60 * 1000
);

const PAST_EXPIRY = new Date(
  Date.now() - 30 * 24 * 60 * 60 * 1000
);

const createVendor = (overrides = {}) => ({
  _id: new ObjectId(),
  name: "Vendor",
  email: "vendor@example.com",
  role: "vendor",
  businessName: "Pizza Place",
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

const createItem = (vendorId, overrides = {}) => ({
  _id: new ObjectId(),
  vendorId: String(vendorId),
  name: "Menu item",
  description: "A menu item",
  category: "Pizza",
  location: "Dhaka",
  price: 10,
  imageUrl: "https://example.com/pizza.png",
  status: "approved",
  isActive: true,
  ...overrides,
});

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

const setup = (vendor, items = []) => {
  state.users = new FakeCollection([vendor]);
  state.menuItems = new FakeCollection(items);
  uploadCalls = 0;
};

const menuBody = {
  name: "Pepperoni Pizza",
  description: "Spicy pepperoni",
  category: "Pizza",
  location: "Dhaka",
  price: "12.5",
};

const invokeCreate = async (vendor, body = menuBody) => {
  const res = createRes();

  await createMenuItem(
    {
      user: { email: vendor.email },
      body,
      file: {
        buffer: Buffer.from("image-bytes"),
        mimetype: "image/png",
        originalname: "pizza.png",
      },
    },
    res
  );

  return res;
};

const invokeStatusUpdate = async (vendor, itemId, isActive) => {
  const res = createRes();

  await updateMenuItemStatus(
    {
      params: { id: String(itemId) },
      body: { isActive },
      user: { email: vendor.email },
    },
    res
  );

  return res;
};

const findStoredItem = (itemId) =>
  state.menuItems.docs.find(
    (doc) => String(doc._id) === String(itemId)
  );

// ---------------------------------------------------------------------------
// Creation limits.
// ---------------------------------------------------------------------------

test("Free vendor at the 3-item limit cannot create another menu item", async () => {
  const vendor = createFreeVendor();
  const items = [
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ];

  setup(vendor, items);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.match(
    res.body.message,
    /Free plan allows only 3 active menu items/
  );
  assert.equal(uploadCalls, 0);
  assert.equal(state.menuItems.docs.length, 3);
});

test("Free vendor below the limit can create a menu item", async () => {
  const vendor = createFreeVendor();
  const items = [
    createItem(vendor._id),
    createItem(vendor._id),
  ];

  setup(vendor, items);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(uploadCalls, 1);
  assert.equal(state.menuItems.docs.length, 3);
  assert.equal(
    state.menuItems.docs[2].vendorId,
    String(vendor._id)
  );
});

test("inactive menu items do not count toward the Free limit", async () => {
  const vendor = createFreeVendor();
  const items = [
    createItem(vendor._id, { isActive: false }),
    createItem(vendor._id, { isActive: false }),
    createItem(vendor._id, { isActive: false }),
  ];

  setup(vendor, items);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 201);
  assert.equal(state.menuItems.docs.length, 4);
});

test("missing subscription data falls back to the Free limit", async () => {
  const vendor = createVendor();
  const items = [
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ];

  setup(vendor, items);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 403);
  assert.match(
    res.body.message,
    /Free plan allows only 3 active menu items/
  );
});

test("valid Premium vendor can exceed the Free limit", async () => {
  const vendor = createPremiumVendor();
  const items = Array.from({ length: 5 }, () =>
    createItem(vendor._id)
  );

  setup(vendor, items);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(uploadCalls, 1);
  assert.equal(state.menuItems.docs.length, 6);
});

test("expired Premium vendor falls back to the Free limit", async () => {
  const vendor = createPremiumVendor({
    subscriptionExpiresAt: PAST_EXPIRY,
  });

  setup(vendor, [
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 403);
  assert.match(
    res.body.message,
    /Free plan allows only 3 active menu items/
  );
  assert.equal(uploadCalls, 0);
});

test("Premium vendor with an invalid expiration falls back to Free", async () => {
  const vendor = createPremiumVendor({
    subscriptionExpiresAt: "not-a-date",
  });

  setup(vendor, [
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 403);
});

test("Premium vendor with a missing expiration falls back to Free", async () => {
  const vendor = createPremiumVendor({
    subscriptionExpiresAt: undefined,
  });

  setup(vendor, [
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 403);
});

test("cancelled Premium vendor falls back to the Free limit", async () => {
  const vendor = createPremiumVendor({
    subscriptionStatus: "canceled",
  });

  setup(vendor, [
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 403);
});

test("unpaid Premium vendor falls back to the Free limit", async () => {
  const vendor = createPremiumVendor({
    subscriptionStatus: "unpaid",
  });

  setup(vendor, [
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeCreate(vendor);

  assert.equal(res.statusCode, 403);
});

// ---------------------------------------------------------------------------
// Reactivation limits.
// ---------------------------------------------------------------------------

test("Free vendor cannot reactivate a fourth menu item", async () => {
  const vendor = createFreeVendor();
  const inactiveItem = createItem(vendor._id, {
    isActive: false,
  });

  setup(vendor, [
    inactiveItem,
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeStatusUpdate(
    vendor,
    inactiveItem._id,
    true
  );

  assert.equal(res.statusCode, 403);
  assert.match(
    res.body.message,
    /Free plan allows only 3 active menu items/
  );
  assert.equal(findStoredItem(inactiveItem._id).isActive, false);
});

test("Free vendor can reactivate a menu item below the limit", async () => {
  const vendor = createFreeVendor();
  const inactiveItem = createItem(vendor._id, {
    isActive: false,
  });

  setup(vendor, [
    inactiveItem,
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeStatusUpdate(
    vendor,
    inactiveItem._id,
    true
  );

  assert.equal(res.statusCode, 200);
  assert.equal(findStoredItem(inactiveItem._id).isActive, true);
});

test("valid Premium vendor can reactivate beyond the Free limit", async () => {
  const vendor = createPremiumVendor();
  const inactiveItem = createItem(vendor._id, {
    isActive: false,
  });

  setup(vendor, [
    inactiveItem,
    ...Array.from({ length: 5 }, () =>
      createItem(vendor._id)
    ),
  ]);

  const res = await invokeStatusUpdate(
    vendor,
    inactiveItem._id,
    true
  );

  assert.equal(res.statusCode, 200);
  assert.equal(findStoredItem(inactiveItem._id).isActive, true);
});

test("expired Premium vendor cannot reactivate beyond the Free limit", async () => {
  const vendor = createPremiumVendor({
    subscriptionExpiresAt: PAST_EXPIRY,
  });
  const inactiveItem = createItem(vendor._id, {
    isActive: false,
  });

  setup(vendor, [
    inactiveItem,
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeStatusUpdate(
    vendor,
    inactiveItem._id,
    true
  );

  assert.equal(res.statusCode, 403);
  assert.equal(findStoredItem(inactiveItem._id).isActive, false);
});

test("Free vendor at the limit can still deactivate a menu item", async () => {
  const vendor = createFreeVendor();
  const activeItem = createItem(vendor._id);

  setup(vendor, [
    activeItem,
    createItem(vendor._id),
    createItem(vendor._id),
    createItem(vendor._id),
  ]);

  const res = await invokeStatusUpdate(
    vendor,
    activeItem._id,
    false
  );

  assert.equal(res.statusCode, 200);
  assert.equal(findStoredItem(activeItem._id).isActive, false);
});
