/**
 * Vendor-facing Premium subscription endpoints.
 *
 * Only two operations exist here: start a Stripe Checkout Session and read a
 * safe subscription snapshot. Premium access itself is never granted from an
 * HTTP response; it always comes from verified Stripe webhooks.
 */

const { getCollections } = require("../config/collections");

const {
  getVendorEntitlements,
  getSubscriptionSnapshot,
} = require("../services/subscription.service");

const {
  StripeConfigurationError,
  assertCheckoutConfigured,
  ensureStripeCustomer,
  createVendorSubscriptionCheckoutSession,
  isStripeConfigured,
} = require("../services/stripe.service");

const VENDOR_ROLE = "vendor";

const LIVE_SUBSCRIPTION_STATUSES = Object.freeze([
  "active",
  "trialing",
]);

const resolveVendor = async (req) => {
  const { users } = getCollections();

  // Find the account using the email from the verified JWT.
  const vendor = await users.findOne({
    email: req.user.email,
  });

  if (!vendor) {
    return {
      error: {
        status: 404,
        message: "Vendor account could not be found.",
      },
    };
  }

  // Verify the current database role and block status as well.
  if (vendor.role !== VENDOR_ROLE) {
    return {
      error: {
        status: 403,
        message: "Only vendors can manage subscriptions.",
      },
    };
  }

  if (vendor.isBlocked === true) {
    return {
      error: {
        status: 403,
        message: "Your account has been blocked.",
      },
    };
  }

  return { vendor };
};

const toIsoString = (value) =>
  value instanceof Date ? value.toISOString() : null;

const hasLiveSubscription = (vendor) => {
  const snapshot = getSubscriptionSnapshot(vendor);

  return (
    LIVE_SUBSCRIPTION_STATUSES.includes(
      snapshot.subscriptionStatus
    ) && Boolean(snapshot.stripeSubscriptionId)
  );
};

/**
 * Safe, client-facing view: the effective entitlement plus normalized
 * subscription state. Stripe identifiers are intentionally omitted.
 */
const buildSubscriptionStatus = (vendor) => {
  const snapshot = getSubscriptionSnapshot(vendor);
  const entitlements = getVendorEntitlements(vendor);

  return {
    plan: entitlements.effectivePlan,
    isPremium: entitlements.isPremium,
    isUnlimited: entitlements.isUnlimited,
    activeItemLimit: entitlements.activeItemLimit,
    subscriptionPlan: snapshot.subscriptionPlan,
    subscriptionStatus: snapshot.subscriptionStatus,
    subscriptionExpiresAt: toIsoString(
      snapshot.subscriptionExpiresAt
    ),
    cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
    lastPaymentAt: toIsoString(snapshot.lastPaymentAt),
    updatedAt: toIsoString(snapshot.updatedAt),
    billingConfigured: isStripeConfigured(),
  };
};

const getSubscriptionStatus = async (req, res) => {
  try {
    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    return res.status(200).json({
      success: true,
      data: buildSubscriptionStatus(vendor),
    });
  } catch (error) {
    console.error(
      "Get subscription status error:",
      error.message
    );

    return res.status(500).json({
      success: false,
      message: "Failed to fetch subscription status.",
    });
  }
};

const createSubscriptionCheckout = async (req, res) => {
  try {
    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const entitlements = getVendorEntitlements(vendor);

    // Prevent stacking subscriptions. Expired or cancelled subscriptions may
    // check out again, but a live one must be managed, not duplicated.
    if (entitlements.isPremium || hasLiveSubscription(vendor)) {
      return res.status(409).json({
        success: false,
        message:
          "You already have an active Premium subscription.",
      });
    }

    // Validates every required setting before any Stripe object is created.
    assertCheckoutConfigured();

    const { customerId, created } = await ensureStripeCustomer(
      vendor
    );

    if (created || customerId !== vendor.stripeCustomerId) {
      const { users } = getCollections();

      await users.findOneAndUpdate(
        { _id: vendor._id, role: VENDOR_ROLE },
        {
          $set: {
            stripeCustomerId: customerId,
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" }
      );
    }

    const session = await createVendorSubscriptionCheckoutSession({
      vendor,
      customerId,
    });

    return res.status(200).json({
      success: true,
      data: {
        sessionId: session.sessionId,
        url: session.url,
      },
    });
  } catch (error) {
    if (error instanceof StripeConfigurationError) {
      console.error(
        "Stripe checkout configuration error:",
        error.message
      );

      return res.status(503).json({
        success: false,
        message: "Subscription billing is not configured.",
      });
    }

    console.error(
      "Create subscription checkout error:",
      error.message
    );

    return res.status(500).json({
      success: false,
      message: "Failed to start the subscription checkout.",
    });
  }
};

module.exports = {
  getSubscriptionStatus,
  createSubscriptionCheckout,
};
