
const { createRemoteJWKSet, jwtVerify } = require("jose");

const { getCollections } = require("../config/collections");
const { findUserById } = require("../utils/userLookup");

const authBaseUrl = process.env.BETTER_AUTH_URL;

if (!authBaseUrl) {
  throw new Error("BETTER_AUTH_URL is missing from environment variables.");
}

const JWKS = createRemoteJWKSet(
  new URL("/api/auth/jwks", authBaseUrl)
);

const allowedRoles = ["customer", "vendor", "admin"];

const emailsMatch = (tokenEmail, accountEmail) =>
  tokenEmail.trim().toLowerCase() ===
  accountEmail.trim().toLowerCase();

const authenticate = async (req, res, next) => {
  try {
    const authorization = req.headers.authorization;

    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const token = authorization.slice(7).trim();

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication token is missing.",
      });
    }

    const { payload } = await jwtVerify(token, JWKS, {
      issuer: authBaseUrl,
      audience: authBaseUrl,
    });

    // The subject is the account identity. Role claims are not trusted.
    if (
      typeof payload.sub !== "string" ||
      payload.sub.trim() === "" ||
      typeof payload.email !== "string" ||
      payload.email.trim() === ""
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid authentication token.",
      });
    }

    let account;

    try {
      const { users } = getCollections();

      // The database is the source of truth for identity, role, and block
      // status. Checking it on every protected request makes changes and
      // blocks effective immediately, even for an already-issued JWT.
      account = await findUserById(users, payload.sub);
    } catch (databaseError) {
      console.error(
        "Account status check failed:",
        databaseError.message
      );

      return res.status(500).json({
        success: false,
        message: "Failed to verify account status.",
      });
    }

    if (!account) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const accountId = String(account._id);

    if (accountId !== payload.sub) {
      return res.status(401).json({
        success: false,
        message: "Invalid authentication token.",
      });
    }

    if (
      typeof account.email !== "string" ||
      account.email.trim() === "" ||
      typeof account.role !== "string" ||
      !allowedRoles.includes(account.role)
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid authentication token.",
      });
    }

    if (!emailsMatch(payload.email, account.email)) {
      return res.status(401).json({
        success: false,
        message: "Invalid authentication token.",
      });
    }

    if (account.isBlocked === true) {
      return res.status(403).json({
        success: false,
        message: "Your account has been blocked.",
      });
    }

    req.user = {
      id: accountId,
      email: account.email,
      role: account.role,
    };

    next();
  } catch (error) {
    console.error("Authentication failed:", error.message);

    return res.status(401).json({
      success: false,
      message: "Invalid or expired authentication token.",
    });
  }
};

module.exports = { authenticate };
