const { getCollections } = require("../config/collections");

const ANALYTICS_MAX_TIME_MS = 10000;
const REVENUE_MONTHS = 6;

const SUBSCRIPTION_TRANSACTION_TYPE = "vendor_subscription";
const PAID_TRANSACTION_STATUS = "paid";
const MAX_TRANSACTION_AMOUNT = Number.MAX_SAFE_INTEGER;

const SAFE_STATUS_PATTERN = /^[a-z0-9_-]{1,40}$/;
const SAFE_CURRENCY_PATTERN = /^[a-z]{3}$/;
const MONTH_PATTERN = /^\d{4}-\d{2}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const toSafeCount = (value) => {
  const number = Number(value);

  if (!Number.isFinite(number) || number < 0) {
    return 0;
  }

  return Math.trunc(number);
};

const normalizeStatusKey = (value) => {
  if (typeof value !== "string") {
    return "unknown";
  }

  const status = value.trim().toLowerCase();

  if (
    !status ||
    !SAFE_STATUS_PATTERN.test(status) ||
    RESERVED_KEYS.has(status)
  ) {
    return "unknown";
  }

  return status;
};

const buildStatusExpression = () => ({
  $cond: [
    { $eq: [{ $type: "$status" }, "string"] },
    {
      $cond: [
        { $eq: [{ $trim: { input: "$status" } }, ""] },
        "unknown",
        { $toLower: { $trim: { input: "$status" } } },
      ],
    },
    "unknown",
  ],
});

const buildStatusPipeline = () => [
  {
    $group: {
      _id: buildStatusExpression(),
      count: { $sum: 1 },
    },
  },
  { $sort: { _id: 1 } },
];

const usersPipeline = [
  {
    $group: {
      _id: null,
      totalUsers: { $sum: 1 },
      customerCount: {
        $sum: { $cond: [{ $eq: ["$role", "customer"] }, 1, 0] },
      },
      vendorCount: {
        $sum: { $cond: [{ $eq: ["$role", "vendor"] }, 1, 0] },
      },
    },
  },
  {
    $project: {
      _id: 0,
      totalUsers: 1,
      customerCount: 1,
      vendorCount: 1,
    },
  },
];

const paidSubscriptionCountPipeline = [
  {
    $match: {
      type: SUBSCRIPTION_TRANSACTION_TYPE,
      status: PAID_TRANSACTION_STATUS,
    },
  },
  { $count: "count" },
];

const getRevenuePeriod = (now = new Date()) => {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();

  return {
    periodStart: new Date(
      Date.UTC(year, month - (REVENUE_MONTHS - 1), 1)
    ),
    periodEnd: new Date(Date.UTC(year, month + 1, 1)),
  };
};

const buildMonthlyRevenuePipeline = (periodStart, periodEnd) => [
  {
    $match: {
      type: SUBSCRIPTION_TRANSACTION_TYPE,
      status: PAID_TRANSACTION_STATUS,
    },
  },
  {
    $addFields: {
      effectiveDate: {
        $cond: [
          { $eq: [{ $type: "$paidAt" }, "date"] },
          "$paidAt",
          {
            $cond: [
              { $eq: [{ $type: "$createdAt" }, "date"] },
              "$createdAt",
              null,
            ],
          },
        ],
      },
      normalizedCurrency: {
        $cond: [
          { $eq: [{ $type: "$currency" }, "string"] },
          { $toLower: { $trim: { input: "$currency" } } },
          "",
        ],
      },
      hasValidAmount: {
        $cond: [
          { $isNumber: "$amountPaid" },
          {
            $and: [
              { $gt: ["$amountPaid", 0] },
              { $lte: ["$amountPaid", MAX_TRANSACTION_AMOUNT] },
            ],
          },
          false,
        ],
      },
    },
  },
  {
    $match: {
      effectiveDate: { $gte: periodStart, $lt: periodEnd },
      normalizedCurrency: { $ne: "" },
      hasValidAmount: true,
    },
  },
  {
    $group: {
      _id: {
        month: {
          $dateToString: {
            format: "%Y-%m",
            date: "$effectiveDate",
            timezone: "UTC",
          },
        },
        currency: "$normalizedCurrency",
      },
      amount: { $sum: "$amountPaid" },
      transactionCount: { $sum: 1 },
    },
  },
  { $sort: { "_id.month": 1, "_id.currency": 1 } },
  {
    $project: {
      _id: 0,
      month: "$_id.month",
      currency: "$_id.currency",
      amount: 1,
      transactionCount: 1,
    },
  },
];

const mapStatusRows = (rows) => {
  if (!Array.isArray(rows)) {
    return { total: 0, byStatus: {} };
  }

  const counts = new Map();
  let total = 0;

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      continue;
    }

    const status = normalizeStatusKey(row._id);
    const count = toSafeCount(row.count);

    if (count === 0) {
      continue;
    }

    counts.set(status, (counts.get(status) || 0) + count);
    total += count;
  }

  return {
    total,
    byStatus: Object.fromEntries(counts),
  };
};

const mapMonthlyRevenueRows = (rows) => {
  if (!Array.isArray(rows)) {
    return [];
  }

  const monthlyRevenue = [];

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      continue;
    }

    const month =
      typeof row.month === "string" && MONTH_PATTERN.test(row.month)
        ? row.month
        : null;
    const currency =
      typeof row.currency === "string"
        ? row.currency.trim().toLowerCase()
        : "";
    const amount = Number(row.amount);
    const transactionCount = toSafeCount(row.transactionCount);

    if (
      !month ||
      !SAFE_CURRENCY_PATTERN.test(currency) ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      transactionCount === 0
    ) {
      continue;
    }

    monthlyRevenue.push({
      month,
      currency,
      amount,
      transactionCount,
    });
  }

  return monthlyRevenue;
};

const getAnalytics = async (req, res) => {
  try {
    const { users, menuItems, orders, transactions } = getCollections();
    const { periodStart, periodEnd } = getRevenuePeriod();
    const aggregateOptions = { maxTimeMS: ANALYTICS_MAX_TIME_MS };
    const statusPipeline = buildStatusPipeline();

    const [
      userRows,
      menuRows,
      orderRows,
      paidRows,
      revenueRows,
    ] = await Promise.all([
      users.aggregate(usersPipeline, aggregateOptions).toArray(),
      menuItems.aggregate(statusPipeline, aggregateOptions).toArray(),
      orders.aggregate(statusPipeline, aggregateOptions).toArray(),
      transactions
        .aggregate(paidSubscriptionCountPipeline, aggregateOptions)
        .toArray(),
      transactions
        .aggregate(
          buildMonthlyRevenuePipeline(periodStart, periodEnd),
          aggregateOptions
        )
        .toArray(),
    ]);

    const userRow =
      Array.isArray(userRows) && userRows[0] ? userRows[0] : {};
    const paidRow =
      Array.isArray(paidRows) && paidRows[0] ? paidRows[0] : {};
    const menu = mapStatusRows(menuRows);
    const order = mapStatusRows(orderRows);

    return res.status(200).json({
      success: true,
      data: {
        totalUsers: toSafeCount(userRow.totalUsers),
        customerCount: toSafeCount(userRow.customerCount),
        vendorCount: toSafeCount(userRow.vendorCount),
        totalMenuItems: menu.total,
        menuItemsByStatus: menu.byStatus,
        totalOrders: order.total,
        ordersByStatus: order.byStatus,
        paidSubscriptionTransactionCount: toSafeCount(paidRow.count),
        monthlyRevenue: mapMonthlyRevenueRows(revenueRows),
      },
    });
  } catch (error) {
    console.error("Get admin analytics error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch analytics.",
    });
  }
};

module.exports = {
  getAnalytics,
};
