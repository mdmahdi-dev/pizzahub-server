const { getCollections } = require("../config/collections");
const { findUserById } = require("../utils/userLookup");

const requireAdmin = async (req, res, next) => {
  try {
    if (
      !req.user ||
      typeof req.user.id !== "string" ||
      req.user.id.trim() === ""
    ) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const { users } = getCollections();

    // Re-check authorization against the exact database user ID instead of
    // trusting the role and block status embedded in the JWT.
    const admin = await findUserById(users, req.user.id);

    if (
      !admin ||
      String(admin._id) !== req.user.id ||
      admin.role !== "admin" ||
      admin.isBlocked === true
    ) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to access this resource.",
      });
    }

    req.admin = {
      id: String(admin._id),
      email: admin.email,
      role: admin.role,
    };

    next();
  } catch (error) {
    console.error("Admin verification error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to verify administrator access.",
    });
  }
};

module.exports = { requireAdmin };
