/**
 * Stripe webhook processing for vendor Premium subscriptions.
 *
 * Vendors are always resolved from server-stored Stripe identifiers (or from
 * metadata this server put on the Stripe object), never from email. Every
 * handler writes the same subscription fields that
 * subscription.service.js understands, so Premium access is only granted when
 * a subscription is genuinely active/trialing with a future expiry.
 *
 * Processing is idempotent: subscription updates are plain $set operations
 * with values derived from the Stripe object, and a successful subscription
 * payment is recorded once per Stripe invoice id.
 */

const { ObjectId } = require("mongodb");

const { getCollections } = require("../config/collections");

const {
  FREE_PLAN,
  PREMIUM_PLAN,
  normalizeSubscriptionStatus,
  getVendorEntitlements,
} = require("./subscription.service");

const {
  retrieveStripeSubscription,
  isMissingStripeResource,
} = require("./stripe.service");

const VENDOR_ROLE = "vendor";

const TRANSACTION_TYPE = "vendor_subscription";
const TRANSACTION_PROVIDER = "stripe";

const isValidObjectId = (value) =>
  typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

// Stripe uses epoch seconds; invalid or missing values become null.
const fromEpochSeconds = (value) => {
  const seconds = Number(value);

  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }

  const date = new Date(seconds * 1000);

  return Number.isNaN(date.getTime()) ? null : date;
};

// Stripe identifiers can be plain strings or expanded objects.
const getExpandableId = (value) => {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (
    value &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    value.id.trim()
  ) {
    return value.id.trim();
  }

  return null;
};

const parseDateValue = (value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  return null;
};

const getEventCreatedAt = (event) => fromEpochSeconds(event?.created);

const isEventOlderThanStoredSubscriptionState = (
  vendor,
  eventCreatedAt
) => {
  if (!vendor || !eventCreatedAt) {
    return false;
  }

  const stored = parseDateValue(
    vendor.stripeSubscriptionEventCreatedAt
  );

  return Boolean(
    stored &&
      eventCreatedAt.getTime() < stored.getTime()
  );
};

const getSubscriptionPriceId = (subscription) => {
  const itemPrice = subscription?.items?.data?.[0]?.price;

  return (
    getExpandableId(itemPrice) ||
    getExpandableId(subscription?.plan) ||
    null
  );
};

const getSubscriptionPeriodStart = (subscription) => {
  const item = subscription?.items?.data?.[0];

  return (
    fromEpochSeconds(item?.current_period_start) ||
    fromEpochSeconds(subscription?.current_period_start)
  );
};

const getSubscriptionPeriodEnd = (subscription) => {
  const item = subscription?.items?.data?.[0];

  return (
    fromEpochSeconds(item?.current_period_end) ||
    fromEpochSeconds(subscription?.current_period_end)
  );
};

const normalizeSubscriptionId = (value) => {
  const subscriptionId = getExpandableId(value);

  if (
    subscriptionId &&
    /^sub_[A-Za-z0-9_-]+$/.test(subscriptionId)
  ) {
    return subscriptionId;
  }

  return null;
};

const getInvoiceSubscriptionId = (invoice) => {
  const direct = normalizeSubscriptionId(invoice?.subscription);

  if (direct) {
    return direct;
  }

  // Newer Stripe API versions expose the subscription under invoice.parent.
  return normalizeSubscriptionId(
    invoice?.parent?.subscription_details?.subscription
  );
};

const getInvoiceMetadataVendorId = (invoice) => {
  const candidates = [
    // Current Stripe API: invoice.parent.subscription_details.metadata
    invoice?.parent?.subscription_details?.metadata?.vendorId,
    // Legacy locations kept for older events / API versions.
    invoice?.subscription_details?.metadata?.vendorId,
    invoice?.metadata?.vendorId,
  ];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }

    const vendorId = candidate.trim();

    if (isValidObjectId(vendorId)) {
      return vendorId;
    }
  }

  return null;
};

const getInvoicePriceId = (invoice) => {
  const line = invoice?.lines?.data?.[0];

  return (
    getExpandableId(line?.price) ||
    getExpandableId(line?.pricing?.price_details?.price) ||
    null
  );
};

const getInvoicePeriodStart = (invoice) =>
  fromEpochSeconds(invoice?.lines?.data?.[0]?.period?.start) ||
  fromEpochSeconds(invoice?.period_start);

const getInvoicePeriodEnd = (invoice) =>
  fromEpochSeconds(invoice?.lines?.data?.[0]?.period?.end) ||
  fromEpochSeconds(invoice?.period_end);

const getInvoicePaidAt = (invoice) =>
  fromEpochSeconds(invoice?.status_transitions?.paid_at) ||
  fromEpochSeconds(invoice?.created);

const findVendorByStripeReference = async ({
  customerId,
  subscriptionId,
  vendorId,
}) => {
  const { users } = getCollections();

  if (customerId) {
    const vendor = await users.findOne({
      stripeCustomerId: customerId,
      role: VENDOR_ROLE,
    });

    if (vendor) {
      return vendor;
    }
  }

  if (subscriptionId) {
    const vendor = await users.findOne({
      stripeSubscriptionId: subscriptionId,
      role: VENDOR_ROLE,
    });

    if (vendor) {
      return vendor;
    }
  }

  // Metadata is only trusted because this server writes it onto the Stripe
  // objects it creates.
  if (isValidObjectId(vendorId)) {
    const vendor = await users.findOne({
      _id: new ObjectId(vendorId),
      role: VENDOR_ROLE,
    });

    if (vendor) {
      return vendor;
    }
  }

  return null;
};

const applyVendorSubscriptionUpdate = async (
  vendor,
  fields,
  { eventCreatedAt = null, enforceOrdering = true } = {}
) => {
  const { users } = getCollections();

  const changes = {};

  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      changes[key] = value;
    }
  }

  changes.updatedAt = new Date();

  const filter = { _id: vendor._id, role: VENDOR_ROLE };

  if (eventCreatedAt && enforceOrdering) {
    changes.stripeSubscriptionEventCreatedAt = eventCreatedAt;

    // Older Stripe events may arrive after newer ones. Only apply a state
    // write when its event.created is at least the persisted watermark.
    filter.$or = [
      { stripeSubscriptionEventCreatedAt: { $exists: false } },
      { stripeSubscriptionEventCreatedAt: null },
      { stripeSubscriptionEventCreatedAt: { $lte: eventCreatedAt } },
    ];
  }

  const updated = await users.findOneAndUpdate(
    filter,
    { $set: changes },
    { returnDocument: "after" }
  );

  return updated || null;
};

/**
 * Builds vendor subscription fields from canonical Stripe subscription state.
 * `subscriptionPlan` is only set to Premium when the centralized entitlement
 * rules confirm an eligible status and a future expiry date.
 */
const buildReconciledSubscriptionFields = ({
  subscription,
  invoice = null,
  event = null,
  subscriptionId: fallbackSubscriptionId = null,
  customerId: fallbackCustomerId = null,
}) => {
  const subscriptionId =
    getExpandableId(subscription?.id) ||
    getExpandableId(fallbackSubscriptionId);
  const customerId =
    getExpandableId(subscription?.customer) ||
    getExpandableId(fallbackCustomerId);
  const status = normalizeSubscriptionStatus(subscription?.status);
  const isTerminated =
    status === "canceled" || status === "incomplete_expired";
  const normalizedStatus = isTerminated
    ? "canceled"
    : status || "inactive";
  const periodEnd = getSubscriptionPeriodEnd(subscription);
  const expiresAt =
    periodEnd ||
    (isTerminated ? getEventCreatedAt(event) || new Date() : null);

  const isEligible =
    !isTerminated &&
    getVendorEntitlements({
      subscriptionPlan: PREMIUM_PLAN,
      subscriptionStatus: normalizedStatus,
      subscriptionExpiresAt: expiresAt,
    }).isPremium;

  const fields = {
    subscriptionPlan: isEligible ? PREMIUM_PLAN : FREE_PLAN,
    subscriptionStatus: normalizedStatus,
    cancelAtPeriodEnd: isTerminated
      ? false
      : subscription?.cancel_at_period_end === true,
  };

  if (expiresAt) {
    fields.subscriptionExpiresAt = expiresAt;
  }

  if (customerId) {
    fields.stripeCustomerId = customerId;
  }

  if (isTerminated) {
    // Clear the link so a fresh subscription can be created later.
    fields.stripeSubscriptionId = null;
  } else if (subscriptionId) {
    fields.stripeSubscriptionId = subscriptionId;
  }

  const priceId =
    getSubscriptionPriceId(subscription) ||
    getInvoicePriceId(invoice);

  if (priceId) {
    fields.stripePriceId = priceId;
  }

  return fields;
};

const isDuplicateKeyError = (error) =>
  Boolean(error) && (error.code === 11000 || error.code === 11001);

/**
 * Inserts one transaction per Stripe invoice. The invoice id is checked
 * first, and a unique index backs the insert, so replaying the same
 * invoice.paid event (or receiving it concurrently) never creates a
 * duplicate record.
 */
const recordSubscriptionPayment = async ({
  event,
  invoice,
  vendor,
  subscriptionId,
  priceId,
  paidAt,
}) => {
  const { transactions } = getCollections();

  if (!transactions || typeof transactions.insertOne !== "function") {
    return { recorded: false, reason: "transactions-unavailable" };
  }

  const stripeInvoiceId = getExpandableId(invoice?.id);

  if (!stripeInvoiceId) {
    return { recorded: false, reason: "missing-invoice-id" };
  }

  const amountPaid = Number(invoice?.amount_paid);

  // $0 invoices (trials, proration credits) are not payments.
  if (!Number.isFinite(amountPaid) || amountPaid <= 0) {
    return { recorded: false, reason: "no-payment-amount" };
  }

  if (typeof transactions.findOne === "function") {
    const existing = await transactions.findOne({ stripeInvoiceId });

    if (existing) {
      return { recorded: false, reason: "duplicate-invoice" };
    }
  }

  const now = new Date();

  const transaction = {
    type: TRANSACTION_TYPE,
    provider: TRANSACTION_PROVIDER,
    description: "Vendor Premium subscription payment",
    status: "paid",

    vendorId: String(vendor._id),
    vendorName: vendor.businessName || vendor.name || "",
    vendorEmail: vendor.email || "",
    plan: PREMIUM_PLAN,

    // Stripe amounts are integers in the currency's smallest unit.
    amountPaid: Number.isFinite(amountPaid) ? amountPaid : 0,
    currency:
      typeof invoice?.currency === "string"
        ? invoice.currency.toLowerCase()
        : "",
    billingReason:
      typeof invoice?.billing_reason === "string"
        ? invoice.billing_reason
        : null,

    stripeCustomerId: getExpandableId(invoice?.customer),
    stripeSubscriptionId: subscriptionId,
    stripeInvoiceId,
    stripePaymentIntentId: getExpandableId(invoice?.payment_intent),
    stripePriceId: priceId || null,

    periodStart: getInvoicePeriodStart(invoice),
    periodEnd: getInvoicePeriodEnd(invoice),
    paidAt: paidAt || now,

    stripeEventId: typeof event?.id === "string" ? event.id : null,

    createdAt: now,
    updatedAt: now,
  };

  let result;

  try {
    result = await transactions.insertOne(transaction);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return { recorded: false, reason: "duplicate-invoice" };
    }

    throw error;
  }

  return {
    recorded: true,
    transactionId: result?.insertedId
      ? String(result.insertedId)
      : null,
  };
};

const handleCheckoutSessionCompleted = async (event) => {
  const session = event?.data?.object || {};

  if (session.mode !== "subscription") {
    return { handled: false, reason: "unsupported-checkout-mode" };
  }

  const customerId = getExpandableId(session.customer);
  const subscriptionId = getExpandableId(session.subscription);

  const vendor = await findVendorByStripeReference({
    customerId,
    subscriptionId,
    vendorId:
      session.metadata?.vendorId || session.client_reference_id || null,
  });

  if (!vendor) {
    return { handled: false, reason: "vendor-not-found" };
  }

  // A completed Checkout only links identifiers. Premium access still waits
  // for a subscription event with an eligible status and a future expiry.
  const fields = { subscriptionPlan: PREMIUM_PLAN };

  if (customerId) {
    fields.stripeCustomerId = customerId;
  }

  if (subscriptionId) {
    fields.stripeSubscriptionId = subscriptionId;
  }

  const updated = await applyVendorSubscriptionUpdate(vendor, fields, {
    eventCreatedAt: getEventCreatedAt(event),
  });

  if (!updated) {
    return {
      handled: false,
      reason: "stale-subscription-event",
      vendorId: String(vendor._id),
    };
  }

  return { handled: true, vendorId: String(vendor._id) };
};

const handleSubscriptionChanged = async (
  event,
  { terminated = false } = {}
) => {
  const subscription = event?.data?.object || {};

  const subscriptionId = getExpandableId(subscription.id);
  const customerId = getExpandableId(subscription.customer);

  const vendor = await findVendorByStripeReference({
    customerId,
    subscriptionId,
    vendorId: subscription.metadata?.vendorId || null,
  });

  if (!vendor) {
    return { handled: false, reason: "vendor-not-found" };
  }

  const status = normalizeSubscriptionStatus(subscription.status);
  const isTerminated =
    terminated ||
    status === "canceled" ||
    status === "incomplete_expired";

  const fields = {
    subscriptionPlan: isTerminated ? FREE_PLAN : PREMIUM_PLAN,
    subscriptionStatus: isTerminated
      ? "canceled"
      : status || "inactive",
    // cancelAtPeriodEnd is informational; entitlement still requires an
    // eligible status and a future expiry date.
    cancelAtPeriodEnd: isTerminated
      ? false
      : subscription.cancel_at_period_end === true,
  };

  const periodEnd = getSubscriptionPeriodEnd(subscription);

  if (periodEnd) {
    fields.subscriptionExpiresAt = periodEnd;
  } else if (isTerminated) {
    fields.subscriptionExpiresAt =
      fromEpochSeconds(event?.created) || new Date();
  }

  if (customerId) {
    fields.stripeCustomerId = customerId;
  }

  if (isTerminated) {
    // Clear the link so a fresh subscription can be created later.
    fields.stripeSubscriptionId = null;
  } else if (subscriptionId) {
    fields.stripeSubscriptionId = subscriptionId;
  }

  const priceId = getSubscriptionPriceId(subscription);

  if (priceId) {
    fields.stripePriceId = priceId;
  }

  const updated = await applyVendorSubscriptionUpdate(vendor, fields, {
    eventCreatedAt: getEventCreatedAt(event),
  });

  if (!updated) {
    return {
      handled: false,
      reason: "stale-subscription-event",
      vendorId: String(vendor._id),
    };
  }

  return { handled: true, vendorId: String(vendor._id) };
};

const handleInvoicePaid = async (event) => {
  const invoice = event?.data?.object || {};

  const subscriptionId = getInvoiceSubscriptionId(invoice);

  // Stripe is used for vendor subscriptions only. Invoices that are not
  // tied to a subscription are acknowledged and ignored.
  if (!subscriptionId) {
    return { handled: false, reason: "not-a-subscription-invoice" };
  }

  const customerId = getExpandableId(invoice.customer);

  const vendor = await findVendorByStripeReference({
    customerId,
    subscriptionId,
    vendorId: getInvoiceMetadataVendorId(invoice),
  });

  if (!vendor) {
    return { handled: false, reason: "vendor-not-found" };
  }

  const priceId = getInvoicePriceId(invoice);
  const paidAt = getInvoicePaidAt(invoice);
  const amountPaid = Number(invoice?.amount_paid);
  const hasPayment = Number.isFinite(amountPaid) && amountPaid > 0;
  const eventCreatedAt = getEventCreatedAt(event);
  const isStaleStateEvent = isEventOlderThanStoredSubscriptionState(
    vendor,
    eventCreatedAt
  );

  // Reconcile from Stripe's current subscription state rather than trusting
  // the invoice snapshot. Older invoice events may still record their payment
  // below, but they must not overwrite newer subscription state.
  if (!isStaleStateEvent) {
    let subscription;

    try {
      subscription = await retrieveStripeSubscription(subscriptionId);
    } catch (error) {
      if (isMissingStripeResource(error)) {
        subscription = {
          id: subscriptionId,
          customer: customerId || undefined,
          status: "canceled",
          cancel_at_period_end: false,
          items: { data: [] },
        };
      } else {
        throw error;
      }
    }

    if (
      !subscription ||
      typeof subscription !== "object" ||
      Array.isArray(subscription)
    ) {
      throw new Error(
        "Stripe returned an invalid subscription response."
      );
    }

    const fields = buildReconciledSubscriptionFields({
      subscription,
      invoice,
      event,
      subscriptionId,
      customerId,
    });

    // A $0 invoice (trial or credit) is settled without a payment.
    if (paidAt && hasPayment) {
      fields.lastPaymentAt = paidAt;
    }

    await applyVendorSubscriptionUpdate(vendor, fields, {
      eventCreatedAt,
    });
  }

  const transaction = hasPayment
    ? await recordSubscriptionPayment({
        event,
        invoice,
        vendor,
        subscriptionId,
        priceId,
        paidAt,
      })
    : { recorded: false, reason: "no-payment-amount" };

  return {
    handled: true,
    vendorId: String(vendor._id),
    transactionRecorded: transaction.recorded,
  };
};

const handleInvoicePaymentFailed = async (event) => {
  const invoice = event?.data?.object || {};

  const subscriptionId = getInvoiceSubscriptionId(invoice);

  if (!subscriptionId) {
    return { handled: false, reason: "not-a-subscription-invoice" };
  }

  const customerId = getExpandableId(invoice.customer);

  const vendor = await findVendorByStripeReference({
    customerId,
    subscriptionId,
    vendorId: getInvoiceMetadataVendorId(invoice),
  });

  if (!vendor) {
    return { handled: false, reason: "vendor-not-found" };
  }

  const fields = {
    subscriptionPlan: PREMIUM_PLAN,
    // Not an eligible Premium status, so entitlements fall back to Free
    // until a successful payment or subscription update arrives.
    subscriptionStatus: "past_due",
    stripeSubscriptionId: subscriptionId,
  };

  if (customerId) {
    fields.stripeCustomerId = customerId;
  }

  const periodEnd = getInvoicePeriodEnd(invoice);

  if (periodEnd) {
    fields.subscriptionExpiresAt = periodEnd;
  }

  const priceId = getInvoicePriceId(invoice);

  if (priceId) {
    fields.stripePriceId = priceId;
  }

  const updated = await applyVendorSubscriptionUpdate(vendor, fields, {
    eventCreatedAt: getEventCreatedAt(event),
  });

  if (!updated) {
    return {
      handled: false,
      reason: "stale-subscription-event",
      vendorId: String(vendor._id),
    };
  }

  return { handled: true, vendorId: String(vendor._id) };
};

/**
 * Dispatches a verified Stripe event. Throws when database processing fails
 * so the controller can answer with a retryable 5xx.
 */
const handleStripeEvent = async (event) => {
  if (!event || typeof event.type !== "string") {
    return { handled: false, reason: "invalid-event" };
  }

  switch (event.type) {
    case "checkout.session.completed":
      return handleCheckoutSessionCompleted(event);

    case "customer.subscription.created":
    case "customer.subscription.updated":
      return handleSubscriptionChanged(event);

    case "customer.subscription.deleted":
      return handleSubscriptionChanged(event, { terminated: true });

    case "invoice.paid":
      return handleInvoicePaid(event);

    case "invoice.payment_failed":
      return handleInvoicePaymentFailed(event);

    default:
      return { handled: false, reason: "unhandled-event-type" };
  }
};

module.exports = {
  handleStripeEvent,

  // Exported for focused unit tests.
  fromEpochSeconds,
  getExpandableId,
  getSubscriptionPeriodEnd,
  getInvoiceSubscriptionId,
  getInvoicePeriodEnd,
  getEventCreatedAt,
  buildReconciledSubscriptionFields,
  findVendorByStripeReference,
};
