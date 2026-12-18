const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const RATE_LIMIT_MESSAGE =
  "Too many requests. Please try again later.";

const MINUTE_MS = 60 * 1000;

const DEFAULT_POLICY_DEFINITIONS = Object.freeze({
  publicMenu: {
    envPrefix: "PUBLIC_MENU",
    windowMs: 15 * MINUTE_MS,
    limit: 300,
  },
  orderCreate: {
    envPrefix: "ORDER_CREATE",
    windowMs: 15 * MINUTE_MS,
    limit: 20,
  },
  vendorUpload: {
    envPrefix: "VENDOR_UPLOAD",
    windowMs: 15 * MINUTE_MS,
    limit: 30,
  },
  stripeCheckout: {
    envPrefix: "STRIPE_CHECKOUT",
    windowMs: 60 * MINUTE_MS,
    limit: 10,
  },
  adminWrite: {
    envPrefix: "ADMIN_WRITE",
    windowMs: 15 * MINUTE_MS,
    limit: 100,
  },
  businessApi: {
    envPrefix: "BUSINESS_API",
    windowMs: 15 * MINUTE_MS,
    limit: 120,
  },
});

const readPositiveInteger = (value, fallback) => {
  if (typeof value !== "string") {
    return fallback;
  }

  const trimmed = value.trim();

  if (!/^[1-9]\d*$/.test(trimmed)) {
    return fallback;
  }

  const parsed = Number(trimmed);

  return Number.isSafeInteger(parsed) ? parsed : fallback;
};

const resolveRateLimitPolicies = (
  env = process.env,
  definitions = DEFAULT_POLICY_DEFINITIONS
) => {
  const policies = {};

  for (const [name, definition] of Object.entries(definitions)) {
    const prefix = `RATE_LIMIT_${definition.envPrefix}`;

    policies[name] = Object.freeze({
      name,
      windowMs: readPositiveInteger(
        env[`${prefix}_WINDOW_MS`],
        definition.windowMs
      ),
      limit: readPositiveInteger(
        env[`${prefix}_MAX`],
        definition.limit
      ),
    });
  }

  return Object.freeze(policies);
};

const rateLimitPolicies = resolveRateLimitPolicies();

const getRateLimitKey = (req) => {
  if (
    req.user &&
    typeof req.user.id === "string" &&
    req.user.id.trim() !== ""
  ) {
    return `user:${req.user.id}`;
  }

  const ip =
    req.ip ||
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    "unknown";

  return `ip:${ipKeyGenerator(ip)}`;
};

const createRateLimiter = (policy) =>
  rateLimit({
    windowMs: policy.windowMs,
    limit: policy.limit,
    standardHeaders: "draft-6",
    legacyHeaders: false,
    // Proxy handling is validated centrally by resolveTrustProxy()/configureTrustProxy().
    // Disable request-shape checks that assume a full Express request object so
    // the limiter also works in isolated unit tests with minimal request fakes.
    validate: {
      trustProxy: false,
      xForwardedForHeader: false,
      ip: false,
      forwardedHeader: false,
    },
    keyGenerator: getRateLimitKey,
    handler: (req, res, next, options) => {
      res.status(options.statusCode).json({
        success: false,
        message: RATE_LIMIT_MESSAGE,
      });
    },
  });

const rateLimiters = Object.freeze({
  publicMenu: createRateLimiter(rateLimitPolicies.publicMenu),
  orderCreate: createRateLimiter(rateLimitPolicies.orderCreate),
  vendorUpload: createRateLimiter(rateLimitPolicies.vendorUpload),
  stripeCheckout: createRateLimiter(rateLimitPolicies.stripeCheckout),
  adminWrite: createRateLimiter(rateLimitPolicies.adminWrite),
  businessApi: createRateLimiter(rateLimitPolicies.businessApi),
});

const normalizeMethods = (methods) =>
  new Set(
    (Array.isArray(methods) ? methods : [methods]).map((method) =>
      String(method).toUpperCase()
    )
  );

const limitMethods = (methods, limiter) => {
  const allowedMethods = normalizeMethods(methods);

  return (req, res, next) => {
    if (allowedMethods.has(String(req.method).toUpperCase())) {
      return limiter(req, res, next);
    }

    return next();
  };
};

const limitByMethod = (methodLimiters, fallbackLimiter) => {
  const normalized = Object.fromEntries(
    Object.entries(methodLimiters).map(([method, limiter]) => [
      String(method).toUpperCase(),
      limiter,
    ])
  );

  return (req, res, next) => {
    const limiter =
      normalized[String(req.method).toUpperCase()] || fallbackLimiter;

    if (!limiter) {
      return next();
    }

    return limiter(req, res, next);
  };
};

const resolveTrustProxy = (
  value = process.env.TRUST_PROXY,
  env = process.env
) => {
  if (typeof value === "string" && value.trim() !== "") {
    const normalized = value.trim().toLowerCase();

    if (
      normalized === "false" ||
      normalized === "off" ||
      normalized === "0"
    ) {
      return false;
    }

    if (/^\d+$/.test(normalized)) {
      const hops = Number(normalized);

      if (Number.isSafeInteger(hops) && hops > 0) {
        return hops;
      }
    }

    // Never enable Express's permissive `trust proxy = true` mode from a
    // malformed value. Fall through to the safe environment default.
  }

  const isRender =
    env.RENDER === "true" || env.RENDER === "1";
  const isProduction = env.NODE_ENV === "production";

  return isRender || isProduction ? 1 : false;
};

const configureTrustProxy = (app, env = process.env) => {
  const trustProxy = resolveTrustProxy(env.TRUST_PROXY, env);
  app.set("trust proxy", trustProxy);
  return trustProxy;
};

module.exports = {
  RATE_LIMIT_MESSAGE,
  configureTrustProxy,
  createRateLimiter,
  limitByMethod,
  limitMethods,
  rateLimitPolicies,
  rateLimiters,
  resolveRateLimitPolicies,
  resolveTrustProxy,
};
