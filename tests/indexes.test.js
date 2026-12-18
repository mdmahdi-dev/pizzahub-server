const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  INDEX_DEFINITIONS,
  DuplicateIndexValueError,
  initializeIndexes,
} = require("../src/config/indexes");

const COLLECTION_NAMES = [
  "users",
  "menuItems",
  "orders",
  "transactions",
];

const sameKey = (left, right) =>
  JSON.stringify(left) === JSON.stringify(right);

const sameSpec = (left, right) => {
  return (
    sameKey(left.key, right.key) &&
    Boolean(left.unique) === Boolean(right.unique) &&
    Boolean(left.sparse) === Boolean(right.sparse)
  );
};

class FakeIndexCollection {
  constructor(docs = []) {
    this.docs = docs.map((doc) => ({ ...doc }));
    this.indexes = new Map();
    this.createIndexesCalls = [];
    this.aggregateCalls = [];
    this.createError = null;
    this.aggregateError = null;
  }

  aggregate(pipeline) {
    this.aggregateCalls.push(pipeline);

    if (this.aggregateError) {
      throw this.aggregateError;
    }

    const matchStage = pipeline.find(
      (stage) =>
        stage.$match &&
        Object.keys(stage.$match).length === 1
    );
    const field = matchStage
      ? Object.keys(matchStage.$match)[0]
      : null;

    if (!field) {
      throw new Error("Unsupported aggregate pipeline in fake.");
    }

    const counts = new Map();

    for (const doc of this.docs) {
      if (!Object.prototype.hasOwnProperty.call(doc, field)) {
        continue;
      }

      const value = doc[field];
      counts.set(value, (counts.get(value) || 0) + 1);
    }

    const duplicates = [...counts.entries()]
      .filter(([, count]) => count > 1)
      .map(([value, count]) => ({ _id: value, count }));

    return {
      toArray: async () => duplicates.slice(0, 1),
    };
  }

  async createIndexes(specs) {
    this.createIndexesCalls.push(
      specs.map((spec) => ({
        ...spec,
        key: { ...spec.key },
      }))
    );

    if (this.createError) {
      throw this.createError;
    }

    for (const spec of specs) {
      const existing = this.indexes.get(spec.name);

      if (existing) {
        if (!sameSpec(existing, spec)) {
          throw new Error(
            `Index "${spec.name}" already exists with different options.`
          );
        }

        continue;
      }

      for (const [otherName, otherSpec] of this.indexes.entries()) {
        if (sameKey(otherSpec.key, spec.key)) {
          throw new Error(
            `Equivalent index already exists as "${otherName}".`
          );
        }
      }

      this.indexes.set(spec.name, {
        ...spec,
        key: { ...spec.key },
      });
    }

    return specs.map((spec) => ({ name: spec.name }));
  }
}

const createFakeDb = ({ docs = {} } = {}) => {
  const collections = {};

  for (const name of COLLECTION_NAMES) {
    collections[name] = new FakeIndexCollection(docs[name] || []);
  }

  return {
    collections,
    db: {
      collection(name) {
        return collections[name];
      },
    },
  };
};

test("initializeIndexes creates the expected indexes for every collection", async () => {
  const { db, collections } = createFakeDb();

  const result = await initializeIndexes({ db });

  assert.deepEqual(
    [...collections.users.indexes.keys()].sort(),
    INDEX_DEFINITIONS.users.map((definition) => definition.name).sort()
  );
  assert.deepEqual(
    [...collections.menuItems.indexes.keys()].sort(),
    INDEX_DEFINITIONS.menuItems.map((definition) => definition.name).sort()
  );
  assert.deepEqual(
    [...collections.orders.indexes.keys()].sort(),
    INDEX_DEFINITIONS.orders.map((definition) => definition.name).sort()
  );
  assert.deepEqual(
    [...collections.transactions.indexes.keys()].sort(),
    INDEX_DEFINITIONS.transactions
      .map((definition) => definition.name)
      .sort()
  );

  assert.deepEqual(collections.users.indexes.get("users_email_idx").key, {
    email: 1,
  });

  assert.deepEqual(
    collections.menuItems.indexes.get(
      "menuItems_vendor_active_status_created_at_idx"
    ).key,
    { vendorId: 1, isActive: 1, status: 1, createdAt: -1 }
  );
  assert.deepEqual(
    collections.menuItems.indexes.get("menuItems_public_category_idx")
      .key,
    { status: 1, isActive: 1, category: 1 }
  );

  assert.deepEqual(
    collections.orders.indexes.get("orders_customer_status_created_at_idx")
      .key,
    { customerId: 1, status: 1, createdAt: -1 }
  );
  assert.deepEqual(
    collections.orders.indexes.get("orders_vendor_status_created_at_idx")
      .key,
    { vendorId: 1, status: 1, createdAt: -1 }
  );

  assert.deepEqual(
    collections.transactions.indexes.get(
      "transactions_status_created_at_idx"
    ).key,
    { status: 1, createdAt: -1 }
  );
  assert.deepEqual(
    collections.transactions.indexes.get(
      "transactions_vendor_created_at_idx"
    ).key,
    { vendorId: 1, createdAt: -1 }
  );

  const invoiceIndex = collections.transactions.indexes.get(
    "stripeInvoiceId_1"
  );

  assert.deepEqual(invoiceIndex.key, { stripeInvoiceId: 1 });
  assert.equal(invoiceIndex.unique, true);
  assert.equal(invoiceIndex.sparse, true);

  assert.equal(result.users.includes("users_email_idx"), true);
  assert.equal(
    result.menuItems.includes("menuItems_public_category_idx"),
    true
  );
  assert.equal(
    result.transactions.includes("stripeInvoiceId_1"),
    true
  );
});

test("repeated initialization is idempotent and does not duplicate indexes", async () => {
  const docs = {
    users: [{ email: "vendor@example.com", role: "vendor" }],
    menuItems: [{ vendorId: "vendor-1", isActive: true }],
    orders: [{ customerId: "customer-1", status: "pending" }],
    transactions: [
      { status: "paid", stripeInvoiceId: "in_repeat_1" },
    ],
  };
  const { db, collections } = createFakeDb({ docs });

  await initializeIndexes({ db });

  const firstSnapshot = Object.fromEntries(
    COLLECTION_NAMES.map((name) => [
      name,
      [...collections[name].indexes.entries()].map(([indexName, spec]) => [
        indexName,
        spec,
      ]),
    ])
  );

  await initializeIndexes({ db });

  for (const name of COLLECTION_NAMES) {
    assert.equal(
      collections[name].indexes.size,
      INDEX_DEFINITIONS[name].length
    );
    assert.equal(collections[name].createIndexesCalls.length, 2);
    assert.deepEqual(
      [...collections[name].indexes.entries()],
      firstSnapshot[name]
    );
    assert.deepEqual(collections[name].docs, docs[name]);
  }
});

test("duplicate stripeInvoiceId values block unique index creation without changing data", async () => {
  const docs = {
    transactions: [
      { status: "paid", stripeInvoiceId: "in_duplicate_1" },
      { status: "paid", stripeInvoiceId: "in_duplicate_1" },
    ],
  };
  const { db, collections } = createFakeDb({ docs });
  const before = JSON.stringify(collections.transactions.docs);

  await assert.rejects(
    () => initializeIndexes({ db }),
    (error) => {
      assert.equal(error instanceof DuplicateIndexValueError, true);
      assert.match(error.message, /transactions\.stripeInvoiceId/);
      assert.match(error.message, /duplicate/i);
      return true;
    }
  );

  assert.equal(collections.transactions.createIndexesCalls.length, 0);
  assert.equal(collections.transactions.indexes.has("stripeInvoiceId_1"), false);
  assert.equal(JSON.stringify(collections.transactions.docs), before);
});

test("unique sparse invoice index allows documents missing stripeInvoiceId", async () => {
  const { db, collections } = createFakeDb({
    docs: {
      transactions: [
        { status: "paid" },
        { status: "paid", stripeInvoiceId: "in_unique_1" },
      ],
    },
  });

  await initializeIndexes({ db });

  const invoiceIndex = collections.transactions.indexes.get(
    "stripeInvoiceId_1"
  );

  assert.equal(invoiceIndex.unique, true);
  assert.equal(invoiceIndex.sparse, true);
  assert.equal(collections.transactions.createIndexesCalls.length, 1);
});

test("index creation failures are surfaced instead of silently ignored", async () => {
  const { db, collections } = createFakeDb({
    docs: {
      menuItems: [{ name: "Margherita", status: "approved" }],
    },
  });
  const originalError = new Error("simulated index build failure");

  collections.menuItems.createError = originalError;

  await assert.rejects(
    () => initializeIndexes({ db }),
    (error) => {
      assert.match(error.message, /collection "menuItems"/);
      assert.match(error.message, /simulated index build failure/);
      assert.equal(error.cause, originalError);
      return true;
    }
  );

  assert.equal(collections.menuItems.createIndexesCalls.length, 1);
  assert.equal(collections.transactions.createIndexesCalls.length, 0);
  assert.deepEqual(collections.menuItems.docs, [
    { name: "Margherita", status: "approved" },
  ]);
});

test("duplicate verification failures are surfaced before unique index creation", async () => {
  const { db, collections } = createFakeDb();
  const verificationError = new Error("aggregate unavailable");

  collections.transactions.aggregateError = verificationError;

  await assert.rejects(
    () => initializeIndexes({ db }),
    (error) => {
      assert.match(error.message, /verify duplicate values/);
      assert.match(error.message, /transactions\.stripeInvoiceId/);
      assert.equal(error.cause, verificationError);
      return true;
    }
  );

  assert.equal(collections.transactions.createIndexesCalls.length, 0);
});
