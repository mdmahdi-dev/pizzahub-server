const { getCollections } = require("../config/collections");

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_PAGE = 1000000;
const MAX_LIMIT = 100;

const allowedStatuses = [
  "paid",
  "pending",
  "failed",
  "refunded",
  "cancelled",
  "canceled",
  "unpaid",
  "incomplete",
  "open",
  "draft",
  "void",
  "uncollectible",
  "past_due",
];

// Only these fields are ever read from the transactions collection. Stripe
// identifiers that are not needed by administrators (customer, subscription,
// payment intent, price, event) are deliberately excluded.
const safeTransactionProjection = {
  _id: 1,
  type: 1,
  provider: 1,
  description: 1,
  status: 1,
  vendorId: 1,
  vendorName: 1,
  vendorEmail: 1,
  plan: 1,
  amountPaid: 1,
  currency: 1,
  billingReason: 1,
  stripeInvoiceId: 1,
  periodStart: 1,
  periodEnd: 1,
  paidAt: 1,
  createdAt: 1,
  updatedAt: 1,
};

const parsePaginationValue = (value, name, defaultValue, min, max) => {
  if (value === undefined) {
    return { value: defaultValue };
  }

  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    return { error: `${name} must be a whole number.` };
  }

  const parsed = Number(value.trim());

  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return {
      error: `${name} must be between ${min} and ${max}.`,
    };
  }

  return { value: parsed };
};

const toSafeTransaction = (transaction) => {
  const amount = Number(transaction.amountPaid);

  return {
    id: String(transaction._id),
    type: transaction.type || null,
    provider: transaction.provider || null,
    description: transaction.description || "",
    status: transaction.status || null,

    vendorId: transaction.vendorId
      ? String(transaction.vendorId)
      : null,
    vendorName: transaction.vendorName || "",
    vendorEmail: transaction.vendorEmail || "",
    plan: transaction.plan || null,

    amount: Number.isFinite(amount) ? amount : 0,
    amountPaid: Number.isFinite(amount) ? amount : 0,
    currency: transaction.currency || "",
    billingReason: transaction.billingReason || null,
    invoiceId: transaction.stripeInvoiceId || null,

    periodStart: transaction.periodStart || null,
    periodEnd: transaction.periodEnd || null,
    paidAt: transaction.paidAt || null,

    createdAt: transaction.createdAt || null,
    updatedAt: transaction.updatedAt || null,
  };
};

const getTransactions = async (req, res) => {
  try {
    const pageResult = parsePaginationValue(
      req.query.page,
      "Page",
      DEFAULT_PAGE,
      1,
      MAX_PAGE
    );

    if (pageResult.error) {
      return res.status(400).json({
        success: false,
        message: pageResult.error,
      });
    }

    const limitResult = parsePaginationValue(
      req.query.limit,
      "Limit",
      DEFAULT_LIMIT,
      1,
      MAX_LIMIT
    );

    if (limitResult.error) {
      return res.status(400).json({
        success: false,
        message: limitResult.error,
      });
    }

    let status;

    if (req.query.status !== undefined) {
      if (typeof req.query.status !== "string") {
        return res.status(400).json({
          success: false,
          message: "Invalid status filter.",
        });
      }

      const requestedStatus = req.query.status.trim().toLowerCase();

      if (requestedStatus && requestedStatus !== "all") {
        if (!allowedStatuses.includes(requestedStatus)) {
          return res.status(400).json({
            success: false,
            message: "Invalid status filter.",
          });
        }

        status = requestedStatus;
      }
    }

    const page = pageResult.value;
    const limit = limitResult.value;

    const filter = {};

    if (status) {
      filter.status = status;
    }

    const { transactions } = getCollections();

    const [total, items] = await Promise.all([
      transactions.countDocuments(filter),
      transactions
        .find(filter)
        .project(safeTransactionProjection)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
    ]);

    return res.status(200).json({
      success: true,
      results: items.length,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      data: items.map(toSafeTransaction),
    });
  } catch (error) {
    console.error("Get admin transactions error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch transactions.",
    });
  }
};

module.exports = {
  getTransactions,
};
