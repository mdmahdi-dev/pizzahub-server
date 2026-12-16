/**
 * Central vendor subscription and entitlement rules.
 *
 * This module only reads the subscription state persisted on a vendor user
 * document (written by the Stripe webhook handlers) and turns it into one
 * consistent, server-side entitlement decision. Every menu limit check
 * must go through this module so the rules cannot drift between
 * controllers.
 */

const FREE_PLAN = "free";
const PREMIUM_PLAN = "premium";

// Free vendors may have at most this many active menu items.
const FREE_PLAN_ACTIVE_LIMIT = 3;

// Only these subscription statuses grant Premium access. Anything else
// (missing, canceled, unpaid, incomplete, past_due, etc.) falls back to
// the Free plan.
const ELIGIBLE_PREMIUM_STATUSES = Object.freeze([
  "active",
  "trialing",
]);

// Canonical shape of the subscription fields stored on vendor documents.
const SUBSCRIPTION_FIELDS = Object.freeze([
  "subscriptionPlan",
  "subscriptionStatus",
  "subscriptionExpiresAt",
  "stripeCustomerId",
  "stripeSubscriptionId",
  "stripePriceId",
  "cancelAtPeriodEnd",
  "lastPaymentAt",
  "updatedAt",
]);

const normalizeText = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

/**
 * Any plan that is not explicitly "premium" is treated as Free.
 */
const normalizeSubscriptionPlan = (value) =>
  normalizeText(value) === PREMIUM_PLAN ? PREMIUM_PLAN : FREE_PLAN;

const normalizeSubscriptionStatus = (value) => {
  const status = normalizeText(value);
  return status || null;
};

const isEligiblePremiumStatus = (value) =>
  ELIGIBLE_PREMIUM_STATUSES.includes(
    normalizeSubscriptionStatus(value)
  );

/**
 * Accepts the date representations MongoDB may return (Date, ISO string,
 * or epoch milliseconds). Returns null for missing/invalid values.
 */
const parseSubscriptionDate = (value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === "string") {
    if (!value.trim()) {
      return null;
    }

    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return null;
    }

    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  return null;
};

const resolveReferenceDate = (now) =>
  parseSubscriptionDate(now) || new Date();

/**
 * Default subscription fields for a newly promoted vendor. Kept in one
 * place so every writer persists the same document shape.
 */
const createDefaultSubscriptionFields = (overrides = {}) => ({
  subscriptionPlan: FREE_PLAN,
  subscriptionStatus: "inactive",
  subscriptionExpiresAt: null,
  stripeCustomerId: null,
  stripeSubscriptionId: null,
  stripePriceId: null,
  cancelAtPeriodEnd: false,
  lastPaymentAt: null,
  updatedAt: new Date(),
  ...overrides,
});

/**
 * Normalized, serializable view of a vendor's stored subscription state.
 */
const getSubscriptionSnapshot = (vendor = {}) => {
  const source = vendor && typeof vendor === "object" ? vendor : {};

  return {
    subscriptionPlan: normalizeSubscriptionPlan(
      source.subscriptionPlan
    ),
    subscriptionStatus: normalizeSubscriptionStatus(
      source.subscriptionStatus
    ),
    subscriptionExpiresAt: parseSubscriptionDate(
      source.subscriptionExpiresAt
    ),
    stripeCustomerId: source.stripeCustomerId || null,
    stripeSubscriptionId: source.stripeSubscriptionId || null,
    stripePriceId: source.stripePriceId || null,
    cancelAtPeriodEnd: source.cancelAtPeriodEnd === true,
    lastPaymentAt: parseSubscriptionDate(source.lastPaymentAt),
    updatedAt: parseSubscriptionDate(source.updatedAt),
  };
};

/**
 * Evaluate a vendor's effective plan.
 *
 * Premium requires all three of:
 *   1. subscriptionPlan === "premium"
 *   2. an eligible status ("active" or "trialing")
 *   3. a valid expiration date in the future
 *
 * Everything else resolves to Free. `cancelAtPeriodEnd` is informational:
 * an active subscription that is set to cancel at period end keeps
 * Premium until its expiration date.
 */
const getVendorEntitlements = (vendor, now = new Date()) => {
  const source = vendor && typeof vendor === "object" ? vendor : {};
  const referenceNow = resolveReferenceDate(now);

  const requestedPlan = normalizeSubscriptionPlan(
    source.subscriptionPlan
  );
  const subscriptionStatus = normalizeSubscriptionStatus(
    source.subscriptionStatus
  );
  const expiresAt = parseSubscriptionDate(
    source.subscriptionExpiresAt
  );

  const isPremiumPlan = requestedPlan === PREMIUM_PLAN;
  const hasEligibleStatus =
    subscriptionStatus !== null &&
    ELIGIBLE_PREMIUM_STATUSES.includes(subscriptionStatus);
  const hasFutureExpiration =
    expiresAt !== null &&
    expiresAt.getTime() > referenceNow.getTime();

  const isPremium =
    isPremiumPlan && hasEligibleStatus && hasFutureExpiration;

  return {
    effectivePlan: isPremium ? PREMIUM_PLAN : FREE_PLAN,
    isPremium,
    isUnlimited: isPremium,
    activeItemLimit: isPremium
      ? null
      : FREE_PLAN_ACTIVE_LIMIT,

    // Normalized inputs, useful for API responses and debugging.
    requestedPlan,
    subscriptionPlan: requestedPlan,
    subscriptionStatus,
    subscriptionExpiresAt: expiresAt,
    isPremiumPlan,
    hasEligibleStatus,
    hasFutureExpiration,

    // Informational only; does not revoke Premium before expiry.
    cancelAtPeriodEnd: source.cancelAtPeriodEnd === true,
  };
};

const isPremiumVendor = (vendor, now = new Date()) =>
  getVendorEntitlements(vendor, now).isPremium;

const getActiveItemLimit = (vendor, now = new Date()) =>
  getVendorEntitlements(vendor, now).activeItemLimit;

/**
 * True when the vendor may have one more active menu item.
 * A null limit means unlimited.
 */
const canAddActiveItem = (
  vendor,
  activeItemCount = 0,
  now = new Date()
) => {
  const { activeItemLimit } = getVendorEntitlements(vendor, now);

  if (activeItemLimit === null) {
    return true;
  }

  const count = Number.isFinite(Number(activeItemCount))
    ? Number(activeItemCount)
    : 0;

  return count < activeItemLimit;
};

/**
 * Shared upgrade message for Free vendors at the active-item limit.
 * Returns null when the vendor has no active-item limit.
 */
const getActiveItemLimitMessage = (entitlements) => {
  if (!entitlements || entitlements.activeItemLimit === null) {
    return null;
  }

  return `Your Free plan allows only ${entitlements.activeItemLimit} active menu items. Upgrade to Premium to add more.`;
};

module.exports = {
  FREE_PLAN,
  PREMIUM_PLAN,
  FREE_PLAN_ACTIVE_LIMIT,
  ELIGIBLE_PREMIUM_STATUSES,
  SUBSCRIPTION_FIELDS,

  normalizeSubscriptionPlan,
  normalizeSubscriptionStatus,
  isEligiblePremiumStatus,
  parseSubscriptionDate,

  createDefaultSubscriptionFields,
  getSubscriptionSnapshot,
  getVendorEntitlements,
  getActiveItemLimit,
  getActiveItemLimitMessage,
  isPremiumVendor,
  canAddActiveItem,
};
