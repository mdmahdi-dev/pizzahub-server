const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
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
} = require("../src/services/subscription.service");

const NOW = new Date("2026-01-01T00:00:00.000Z");
const FUTURE_EXPIRY = "2026-06-01T00:00:00.000Z";
const PAST_EXPIRY = "2025-06-01T00:00:00.000Z";

const createPremiumVendor = (overrides = {}) => ({
  subscriptionPlan: "premium",
  subscriptionStatus: "active",
  subscriptionExpiresAt: FUTURE_EXPIRY,
  ...overrides,
});

test("Free vendor entitlement falls back to Free with a 3-item limit", () => {
  const entitlements = getVendorEntitlements({}, NOW);

  assert.equal(entitlements.effectivePlan, FREE_PLAN);
  assert.equal(entitlements.isPremium, false);
  assert.equal(entitlements.isUnlimited, false);
  assert.equal(entitlements.activeItemLimit, FREE_PLAN_ACTIVE_LIMIT);
  assert.equal(entitlements.activeItemLimit, 3);
});

test("valid Premium entitlement is unlimited", () => {
  const entitlements = getVendorEntitlements(
    createPremiumVendor(),
    NOW
  );

  assert.equal(entitlements.effectivePlan, PREMIUM_PLAN);
  assert.equal(entitlements.isPremium, true);
  assert.equal(entitlements.isUnlimited, true);
  assert.equal(entitlements.activeItemLimit, null);
});

test("trialing Premium subscription is eligible", () => {
  const entitlements = getVendorEntitlements(
    createPremiumVendor({ subscriptionStatus: "trialing" }),
    NOW
  );

  assert.equal(entitlements.effectivePlan, PREMIUM_PLAN);
  assert.equal(entitlements.isPremium, true);
});

test("expired Premium subscription falls back to Free", () => {
  const entitlements = getVendorEntitlements(
    createPremiumVendor({ subscriptionExpiresAt: PAST_EXPIRY }),
    NOW
  );

  assert.equal(entitlements.effectivePlan, FREE_PLAN);
  assert.equal(entitlements.isPremium, false);
  assert.equal(entitlements.activeItemLimit, 3);
  assert.equal(entitlements.hasFutureExpiration, false);
});

test("Premium with a missing expiration date falls back to Free", () => {
  const entitlements = getVendorEntitlements(
    createPremiumVendor({ subscriptionExpiresAt: undefined }),
    NOW
  );

  assert.equal(entitlements.effectivePlan, FREE_PLAN);
  assert.equal(entitlements.isPremium, false);
  assert.equal(entitlements.subscriptionExpiresAt, null);
});

test("Premium with an invalid expiration date falls back to Free", () => {
  const entitlements = getVendorEntitlements(
    createPremiumVendor({ subscriptionExpiresAt: "not-a-date" }),
    NOW
  );

  assert.equal(entitlements.effectivePlan, FREE_PLAN);
  assert.equal(entitlements.isPremium, false);
  assert.equal(entitlements.subscriptionExpiresAt, null);
});

test("cancelled subscription falls back to Free", () => {
  const entitlements = getVendorEntitlements(
    createPremiumVendor({ subscriptionStatus: "canceled" }),
    NOW
  );

  assert.equal(entitlements.effectivePlan, FREE_PLAN);
  assert.equal(entitlements.isPremium, false);
});

test("unpaid and incomplete subscriptions fall back to Free", () => {
  for (const status of [
    "unpaid",
    "incomplete",
    "incomplete_expired",
    "past_due",
  ]) {
    const entitlements = getVendorEntitlements(
      createPremiumVendor({ subscriptionStatus: status }),
      NOW
    );

    assert.equal(
      entitlements.effectivePlan,
      FREE_PLAN,
      `${status} must not grant Premium`
    );
    assert.equal(entitlements.isPremium, false, status);
  }
});

test("missing or unknown subscription status falls back to Free", () => {
  for (const status of [undefined, null, "", "mystery-status"]) {
    const entitlements = getVendorEntitlements(
      createPremiumVendor({ subscriptionStatus: status }),
      NOW
    );

    assert.equal(
      entitlements.effectivePlan,
      FREE_PLAN,
      `status ${String(status)} must not grant Premium`
    );
    assert.equal(entitlements.isPremium, false);
  }
});

test("cancelAtPeriodEnd keeps Premium until the expiration date", () => {
  const entitlements = getVendorEntitlements(
    createPremiumVendor({ cancelAtPeriodEnd: true }),
    NOW
  );

  assert.equal(entitlements.effectivePlan, PREMIUM_PLAN);
  assert.equal(entitlements.isPremium, true);
  assert.equal(entitlements.cancelAtPeriodEnd, true);
});

test("plan and status normalization is case and whitespace insensitive", () => {
  assert.equal(normalizeSubscriptionPlan(" Premium "), PREMIUM_PLAN);
  assert.equal(normalizeSubscriptionPlan("FREE"), FREE_PLAN);
  assert.equal(normalizeSubscriptionPlan("gold"), FREE_PLAN);
  assert.equal(normalizeSubscriptionStatus(" ACTIVE "), "active");
  assert.equal(normalizeSubscriptionStatus(undefined), null);

  const entitlements = getVendorEntitlements(
    {
      subscriptionPlan: " Premium ",
      subscriptionStatus: " Active ",
      subscriptionExpiresAt: FUTURE_EXPIRY,
    },
    NOW
  );

  assert.equal(entitlements.isPremium, true);
});

test("convenience helpers expose the same entitlement decision", () => {
  const freeVendor = {};
  const premiumVendor = createPremiumVendor();

  assert.equal(isPremiumVendor(freeVendor, NOW), false);
  assert.equal(getActiveItemLimit(freeVendor, NOW), 3);
  assert.equal(isPremiumVendor(premiumVendor, NOW), true);
  assert.equal(getActiveItemLimit(premiumVendor, NOW), null);

  assert.equal(canAddActiveItem(freeVendor, 2, NOW), true);
  assert.equal(canAddActiveItem(freeVendor, 3, NOW), false);
  assert.equal(canAddActiveItem(premiumVendor, 50, NOW), true);
});

test("active-item limit message is only produced for limited plans", () => {
  const freeEntitlements = getVendorEntitlements({}, NOW);
  const premiumEntitlements = getVendorEntitlements(
    createPremiumVendor(),
    NOW
  );

  assert.equal(
    getActiveItemLimitMessage(freeEntitlements),
    "Your Free plan allows only 3 active menu items. Upgrade to Premium to add more."
  );
  assert.equal(getActiveItemLimitMessage(premiumEntitlements), null);
});

test("subscription field contract is consistent", () => {
  assert.deepEqual(SUBSCRIPTION_FIELDS, [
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

  const defaults = createDefaultSubscriptionFields();

  for (const field of SUBSCRIPTION_FIELDS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(defaults, field),
      `defaults should include ${field}`
    );
  }

  assert.equal(defaults.subscriptionPlan, FREE_PLAN);
  assert.equal(defaults.subscriptionStatus, "inactive");
  assert.equal(defaults.subscriptionExpiresAt, null);
  assert.equal(defaults.stripeCustomerId, null);
  assert.equal(defaults.stripeSubscriptionId, null);
  assert.equal(defaults.stripePriceId, null);
  assert.equal(defaults.cancelAtPeriodEnd, false);
  assert.equal(defaults.lastPaymentAt, null);
  assert.ok(defaults.updatedAt instanceof Date);
});

test("subscription snapshot normalizes stored values", () => {
  const snapshot = getSubscriptionSnapshot({
    subscriptionPlan: "Premium",
    subscriptionStatus: "ACTIVE",
    subscriptionExpiresAt: FUTURE_EXPIRY,
    stripeCustomerId: "cus_123",
    stripeSubscriptionId: "sub_123",
    stripePriceId: "price_123",
    cancelAtPeriodEnd: true,
    lastPaymentAt: PAST_EXPIRY,
    updatedAt: NOW,
  });

  assert.equal(snapshot.subscriptionPlan, PREMIUM_PLAN);
  assert.equal(snapshot.subscriptionStatus, "active");
  assert.ok(snapshot.subscriptionExpiresAt instanceof Date);
  assert.equal(snapshot.stripeCustomerId, "cus_123");
  assert.equal(snapshot.stripeSubscriptionId, "sub_123");
  assert.equal(snapshot.stripePriceId, "price_123");
  assert.equal(snapshot.cancelAtPeriodEnd, true);
  assert.ok(snapshot.lastPaymentAt instanceof Date);
  assert.ok(snapshot.updatedAt instanceof Date);
});

test("date parsing accepts Date, ISO string, and epoch milliseconds", () => {
  assert.equal(
    parseSubscriptionDate(FUTURE_EXPIRY).toISOString(),
    FUTURE_EXPIRY
  );
  assert.ok(parseSubscriptionDate(0) instanceof Date);
  assert.equal(parseSubscriptionDate(""), null);
  assert.equal(parseSubscriptionDate("invalid"), null);
  assert.equal(parseSubscriptionDate(null), null);
  assert.equal(parseSubscriptionDate(undefined), null);
});

test("eligible Premium statuses are centralized", () => {
  assert.deepEqual(ELIGIBLE_PREMIUM_STATUSES, ["active", "trialing"]);
  assert.equal(isEligiblePremiumStatus("active"), true);
  assert.equal(isEligiblePremiumStatus("TRIALING"), true);
  assert.equal(isEligiblePremiumStatus("canceled"), false);
  assert.equal(isEligiblePremiumStatus(undefined), false);
});
