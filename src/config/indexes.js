/**
 * Centralized MongoDB index definitions and idempotent initialization.
 *
 * Every index is named so repeated initialization is safe and does not create
 * duplicate indexes. Index creation never modifies or deletes documents.
 *
 * The unique sparse transactions.stripeInvoiceId index keeps the name MongoDB
 * assigned to the previous lazy createIndex call ("stripeInvoiceId_1") so
 * existing deployments do not end up with an equivalent index under a
 * different name.
 */

const { COLLECTION_NAMES } = require("./collections");
const { getDB } = require("./db");

const INDEX_DEFINITIONS = Object.freeze({
  users: Object.freeze([
    {
      name: "users_email_idx",
      key: { email: 1 },
    },
    {
      name: "users_stripe_customer_id_idx",
      key: { stripeCustomerId: 1 },
      sparse: true,
    },
    {
      name: "users_stripe_subscription_id_idx",
      key: { stripeSubscriptionId: 1 },
      sparse: true,
    },
    {
      name: "users_role_blocked_idx",
      key: { role: 1, isBlocked: 1 },
    },
    {
      name: "users_role_created_at_idx",
      key: { role: 1, createdAt: -1 },
    },
    {
      name: "users_created_at_idx",
      key: { createdAt: -1 },
    },
  ]),
  menuItems: Object.freeze([
    {
      name: "menuItems_vendor_active_status_created_at_idx",
      key: {
        vendorId: 1,
        isActive: 1,
        status: 1,
        createdAt: -1,
      },
    },
    {
      name: "menuItems_vendor_created_at_idx",
      key: { vendorId: 1, createdAt: -1 },
    },
    {
      name: "menuItems_public_category_idx",
      key: { status: 1, isActive: 1, category: 1 },
    },
    {
      name: "menuItems_public_created_at_idx",
      key: { status: 1, isActive: 1, createdAt: -1 },
    },
    {
      name: "menuItems_public_price_idx",
      key: { status: 1, isActive: 1, price: 1 },
    },
    {
      name: "menuItems_status_created_at_idx",
      key: { status: 1, createdAt: -1 },
    },
  ]),
  orders: Object.freeze([
    {
      name: "orders_customer_status_created_at_idx",
      key: { customerId: 1, status: 1, createdAt: -1 },
    },
    {
      name: "orders_customer_created_at_idx",
      key: { customerId: 1, createdAt: -1 },
    },
    {
      name: "orders_vendor_status_created_at_idx",
      key: { vendorId: 1, status: 1, createdAt: -1 },
    },
    {
      name: "orders_vendor_created_at_idx",
      key: { vendorId: 1, createdAt: -1 },
    },
  ]),
  transactions: Object.freeze([
    {
      name: "transactions_status_created_at_idx",
      key: { status: 1, createdAt: -1 },
    },
    {
      name: "transactions_vendor_created_at_idx",
      key: { vendorId: 1, createdAt: -1 },
    },
    {
      name: "transactions_created_at_idx",
      key: { createdAt: -1 },
    },
    {
      name: "stripeInvoiceId_1",
      key: { stripeInvoiceId: 1 },
      unique: true,
      sparse: true,
      duplicateCheckField: "stripeInvoiceId",
    },
  ]),
});

class DuplicateIndexValueError extends Error {
  constructor(collectionName, field) {
    super(
      `Cannot create unique index for ${collectionName}.${field}: duplicate values exist. Resolve the duplicate documents before starting the server.`
    );

    this.name = "DuplicateIndexValueError";
    this.code = "DUPLICATE_INDEX_VALUES";
    this.collectionName = collectionName;
    this.field = field;
  }
}

const assertNoDuplicateValues = async (
  collection,
  collectionName,
  field
) => {
  if (typeof collection.aggregate !== "function") {
    throw new Error(
      `Cannot verify duplicate values for ${collectionName}.${field}: aggregation is unavailable.`
    );
  }

  let duplicates;

  try {
    duplicates = await collection
      .aggregate([
        {
          $match: {
            [field]: { $exists: true },
          },
        },
        {
          $group: {
            _id: `$${field}`,
            count: { $sum: 1 },
          },
        },
        {
          $match: {
            count: { $gt: 1 },
          },
        },
        {
          $limit: 1,
        },
      ])
      .toArray();
  } catch (error) {
    const verificationError = new Error(
      `Failed to verify duplicate values for ${collectionName}.${field}: ${error.message}`
    );
    verificationError.cause = error;
    throw verificationError;
  }

  if (Array.isArray(duplicates) && duplicates.length > 0) {
    throw new DuplicateIndexValueError(collectionName, field);
  }
};

const toIndexSpec = (definition) => {
  const { duplicateCheckField, ...spec } = definition;

  return spec;
};

/**
 * Creates all configured indexes. Safe to call repeatedly: MongoDB treats
 * createIndexes with matching names/specifications as a no-op. Throws on any
 * critical failure instead of silently ignoring it.
 */
const initializeIndexes = async ({ db = getDB() } = {}) => {
  if (!db || typeof db.collection !== "function") {
    throw new Error("Cannot initialize database indexes without a database.");
  }

  const initialized = {};

  for (const [key, definitions] of Object.entries(
    INDEX_DEFINITIONS
  )) {
    const collectionName = COLLECTION_NAMES[key];
    const collection = db.collection(collectionName);

    if (
      !collection ||
      typeof collection.createIndexes !== "function"
    ) {
      throw new Error(
        `Cannot initialize indexes for collection "${collectionName}": collection is unavailable.`
      );
    }

    for (const definition of definitions) {
      if (definition.duplicateCheckField) {
        await assertNoDuplicateValues(
          collection,
          collectionName,
          definition.duplicateCheckField
        );
      }
    }

    const specs = definitions.map(toIndexSpec);

    try {
      await collection.createIndexes(specs);
    } catch (error) {
      const indexError = new Error(
        `Failed to initialize indexes for collection "${collectionName}": ${error.message}`
      );
      indexError.cause = error;
      throw indexError;
    }

    initialized[collectionName] = specs.map((spec) => spec.name);
  }

  return initialized;
};

module.exports = {
  INDEX_DEFINITIONS,
  DuplicateIndexValueError,
  assertNoDuplicateValues,
  initializeIndexes,
};
