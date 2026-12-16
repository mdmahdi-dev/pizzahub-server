const { getCollections } = require("../config/collections");

const requireAdmin = async (req, res, next) => {
  try {
    if (!req.user || typeof req.user.email !== "string") {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const { users } = getCollections();

    // Re-check authorization against the database instead of trusting
    // the role and block status embedded in the JWT.
    const admin = await users.findOne({
      email: req.user.email,
    });

    if (
      !admin ||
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
