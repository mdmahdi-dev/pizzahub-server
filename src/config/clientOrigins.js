/**
 * Single source of truth for the browser origins this API trusts.
 *
 * The same list drives CORS and the Stripe Checkout redirect allowlist so a
 * redirect can never point at an origin that the API does not already allow.
 * Additional origins can be supplied with CLIENT_ALLOWED_ORIGINS
 * (comma-separated). The defaults are always kept for local development.
 */

const DEFAULT_CLIENT_ORIGINS = Object.freeze([
  "http://localhost:3000",
  "https://pizzahub-client-eight.vercel.app",
]);

const normalizeOrigin = (value) => {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  try {
    const url = new URL(value.trim());

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }

    return url.origin;
  } catch {
    return null;
  }
};

const getConfiguredClientOrigins = () => {
  const raw = typeof process.env.CLIENT_ALLOWED_ORIGINS === "string"
    ? process.env.CLIENT_ALLOWED_ORIGINS
    : "";

  return raw
    .split(",")
    .map(normalizeOrigin)
    .filter(Boolean);
};

const getAllowedClientOrigins = () => [
  ...new Set([
    ...DEFAULT_CLIENT_ORIGINS,
    ...getConfiguredClientOrigins(),
  ]),
];

const isAllowedClientOrigin = (value) => {
  const origin = normalizeOrigin(value);

  return origin !== null && getAllowedClientOrigins().includes(origin);
};

module.exports = {
  DEFAULT_CLIENT_ORIGINS,
  normalizeOrigin,
  getAllowedClientOrigins,
  isAllowedClientOrigin,
};
