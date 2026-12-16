const { ObjectId } = require("mongodb");

const { getCollections } = require("../config/collections");

const allowedRoles = ["customer", "vendor", "admin"];

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_PAGE = 1000000;
const MAX_LIMIT = 100;
const MAX_SEARCH_LENGTH = 100;

// Only these fields are ever read from the users collection.
const safeUserProjection = {
  _id: 1,
  name: 1,
  email: 1,
  role: 1,
  businessName: 1,
  subscriptionPlan: 1,
  subscriptionExpiresAt: 1,
  isBlocked: 1,
  blockedAt: 1,
  blockedBy: 1,
  createdAt: 1,
};

const isValidObjectId = (value) =>
  typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

const escapeRegex = (value) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const toSafeUser = (user) => ({
  id: String(user._id),
  name: user.name || "",
  email: user.email || "",
  role: user.role || "customer",
  businessName: user.businessName || null,
  subscriptionPlan: user.subscriptionPlan || "free",
  subscriptionExpiresAt: user.subscriptionExpiresAt || null,
  isBlocked: user.isBlocked === true,
  blockedAt: user.blockedAt || null,
  blockedBy: user.blockedBy || null,
  createdAt: user.createdAt || null,
});

const parsePaginationValue = (value, name, defaultValue, min, max) => {
  if (value === undefined) {
    return { value: defaultValue };
  }

  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    return { error: `${name} must be a whole number.` };
  }

  const parsed = Number(value.trim());

  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return {
      error: `${name} must be between ${min} and ${max}.`,
    };
  }

  return { value: parsed };
};

const getUsers = async (req, res) => {
  try {
    const pageResult = parsePaginationValue(
      req.query.page,
      "Page",
      DEFAULT_PAGE,
      1,
      MAX_PAGE
    );

    if (pageResult.error) {
      return res.status(400).json({
        success: false,
        message: pageResult.error,
      });
    }

    const limitResult = parsePaginationValue(
      req.query.limit,
      "Limit",
      DEFAULT_LIMIT,
      1,
      MAX_LIMIT
    );

    if (limitResult.error) {
      return res.status(400).json({
        success: false,
        message: limitResult.error,
      });
    }

    let search = "";

    if (req.query.search !== undefined) {
      if (typeof req.query.search !== "string") {
        return res.status(400).json({
          success: false,
          message: "Search must be a string.",
        });
      }

      search = req.query.search.trim();

      if (search.length > MAX_SEARCH_LENGTH) {
        return res.status(400).json({
          success: false,
          message: `Search cannot exceed ${MAX_SEARCH_LENGTH} characters.`,
        });
      }
    }

    let role;

    if (req.query.role !== undefined) {
      if (typeof req.query.role !== "string") {
        return res.status(400).json({
          success: false,
          message: "Invalid role filter.",
        });
      }

      const requestedRole = req.query.role.trim().toLowerCase();

      if (requestedRole) {
        if (!allowedRoles.includes(requestedRole)) {
          return res.status(400).json({
            success: false,
            message:
              "Invalid role filter. Use customer, vendor, or admin.",
          });
        }

        role = requestedRole;
      }
    }

    const page = pageResult.value;
    const limit = limitResult.value;

    const filter = {};

    if (role) {
      filter.role = role;
    }

    if (search) {
      const pattern = escapeRegex(search);

      filter.$or = [
        { name: { $regex: pattern, $options: "i" } },
        { email: { $regex: pattern, $options: "i" } },
      ];
    }

    const { users } = getCollections();

    const [total, items] = await Promise.all([
      users.countDocuments(filter),
      users
        .find(filter)
        .project(safeUserProjection)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
    ]);

    return res.status(200).json({
      success: true,
      results: items.length,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      data: items.map(toSafeUser),
    });
  } catch (error) {
    console.error("Get admin users error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch users.",
    });
  }
};

const getUserById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID.",
      });
    }

    const { users } = getCollections();

    const user = await users.findOne(
      { _id: new ObjectId(id) },
      { projection: safeUserProjection }
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    return res.status(200).json({
      success: true,
      data: toSafeUser(user),
    });
  } catch (error) {
    console.error("Get admin user error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch the user.",
    });
  }
};

const blockUser = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID.",
      });
    }

    if (!req.admin || typeof req.admin.id !== "string") {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const targetId = new ObjectId(id);

    // An administrator must never be able to lock themselves out.
    if (String(targetId) === req.admin.id) {
      return res.status(403).json({
        success: false,
        message: "You cannot block your own account.",
      });
    }

    const { users } = getCollections();

    const target = await users.findOne(
      { _id: targetId },
      { projection: safeUserProjection }
    );

    if (!target) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    // Repeated block requests are safe no-ops.
    if (target.isBlocked === true) {
      return res.status(200).json({
        success: true,
        message: "User is already blocked.",
        data: toSafeUser(target),
      });
    }

    // Never allow the final active administrator to be blocked.
    if (target.role === "admin") {
      const activeAdmins = await users.countDocuments({
        role: "admin",
        isBlocked: { $ne: true },
      });

      if (activeAdmins <= 1) {
        return res.status(409).json({
          success: false,
          message:
            "The last active administrator account cannot be blocked.",
        });
      }
    }

    const now = new Date();

    // The isBlocked condition makes concurrent block requests harmless.
    const blockedUser = await users.findOneAndUpdate(
      { _id: targetId, isBlocked: { $ne: true } },
      {
        $set: {
          isBlocked: true,
          blockedAt: now,
          blockedBy: req.admin.id,
          updatedAt: now,
        },
      },
      {
        returnDocument: "after",
        projection: safeUserProjection,
      }
    );

    if (!blockedUser) {
      const currentUser = await users.findOne(
        { _id: targetId },
        { projection: safeUserProjection }
      );

      if (!currentUser) {
        return res.status(404).json({
          success: false,
          message: "User not found.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "User is already blocked.",
        data: toSafeUser(currentUser),
      });
    }

    // Guard against two administrators blocking each other at the same
    // time and leaving the system without an active administrator.
    if (blockedUser.role === "admin") {
      const remainingAdmins = await users.countDocuments({
        role: "admin",
        isBlocked: { $ne: true },
      });

      if (remainingAdmins === 0) {
        await users.findOneAndUpdate(
          {
            _id: targetId,
            isBlocked: true,
            blockedAt: now,
            blockedBy: req.admin.id,
          },
          {
            $set: {
              isBlocked: false,
              updatedAt: new Date(),
            },
            $unset: {
              blockedAt: "",
              blockedBy: "",
            },
          }
        );

        return res.status(409).json({
          success: false,
          message:
            "The last active administrator account cannot be blocked.",
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "User blocked successfully.",
      data: toSafeUser(blockedUser),
    });
  } catch (error) {
    console.error("Block user error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to block the user.",
    });
  }
};

const unblockUser = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID.",
      });
    }

    if (!req.admin || typeof req.admin.id !== "string") {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const targetId = new ObjectId(id);

    const { users } = getCollections();

    const target = await users.findOne(
      { _id: targetId },
      { projection: safeUserProjection }
    );

    if (!target) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    // Repeated unblock requests are safe no-ops. Stale block metadata
    // is still cleaned up if it exists without an active block.
    if (
      target.isBlocked !== true &&
      target.blockedAt == null &&
      target.blockedBy == null
    ) {
      return res.status(200).json({
        success: true,
        message: "User is already unblocked.",
        data: toSafeUser(target),
      });
    }

    const now = new Date();

    const unblockedUser = await users.findOneAndUpdate(
      { _id: targetId },
      {
        $set: {
          isBlocked: false,
          updatedAt: now,
        },
        $unset: {
          blockedAt: "",
          blockedBy: "",
        },
      },
      {
        returnDocument: "after",
        projection: safeUserProjection,
      }
    );

    if (!unblockedUser) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "User unblocked successfully.",
      data: toSafeUser(unblockedUser),
    });
  } catch (error) {
    console.error("Unblock user error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to unblock the user.",
    });
  }
};

module.exports = {
  getUsers,
  getUserById,
  blockUser,
  unblockUser,
};
