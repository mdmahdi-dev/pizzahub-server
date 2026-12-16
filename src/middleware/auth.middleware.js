
const { createRemoteJWKSet, jwtVerify } = require("jose");

const { getCollections } = require("../config/collections");

const authBaseUrl = process.env.BETTER_AUTH_URL;

if (!authBaseUrl) {
  throw new Error("BETTER_AUTH_URL is missing from environment variables.");
}

const JWKS = createRemoteJWKSet(
  new URL("/api/auth/jwks", authBaseUrl)
);

const allowedRoles = ["customer", "vendor", "admin"];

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

    if (
      typeof payload.sub !== "string" ||
      typeof payload.email !== "string" ||
      typeof payload.role !== "string" ||
      !allowedRoles.includes(payload.role)
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid authentication token.",
      });
    }

    let account;

    try {
      const { users } = getCollections();

      // The database is the source of truth for block status. Checking
      // it on every protected request makes a block effective
      // immediately, even for an already-issued JWT.
      account = await users.findOne(
        { email: payload.email },
        {
          projection: {
            _id: 1,
            role: 1,
            isBlocked: 1,
          },
        }
      );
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

    if (account.isBlocked === true) {
      return res.status(403).json({
        success: false,
        message: "Your account has been blocked.",
      });
    }

    req.user = {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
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
