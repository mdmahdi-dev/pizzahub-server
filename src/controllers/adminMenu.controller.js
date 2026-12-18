const { ObjectId } = require("mongodb");

const { getCollections } = require("../config/collections");

const allowedStatuses = ["pending", "approved", "rejected", "all"];

const isValidObjectId = (value) =>
  typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

const getMenuItems = async (req, res) => {
  try {
    const requestedStatus =
      typeof req.query.status === "string"
        ? req.query.status.trim().toLowerCase()
        : "pending";

    const status = requestedStatus || "pending";

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid status filter. Use pending, approved, rejected, or all.",
      });
    }

    const { menuItems } = getCollections();

    const filter = status === "all" ? {} : { status };

    const items = await menuItems
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({
      success: true,
      results: items.length,
      data: items,
    });
  } catch (error) {
    console.error("Get admin menu error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch menu items.",
    });
  }
};

const reviewMenuItem = async (req, res, status) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const { menuItems } = getCollections();

    const menuItemId = new ObjectId(id);
    const now = new Date();

    // Only pending items may transition to approved or rejected. Keeping
    // the status check in the update filter makes concurrent review
    // requests atomic: at most one transition can succeed.
    const item = await menuItems.findOneAndUpdate(
      { _id: menuItemId, status: "pending" },
      {
        $set: {
          status,
          updatedAt: now,
          reviewedBy: req.user.email,
          reviewedAt: now,
        },
      },
      { returnDocument: "after" }
    );

    if (!item) {
      const existingItem = await menuItems.findOne({ _id: menuItemId });

      if (!existingItem) {
        return res.status(404).json({
          success: false,
          message: "Menu item not found.",
        });
      }

      const currentStatus =
        typeof existingItem.status === "string" &&
        existingItem.status.trim()
          ? existingItem.status.trim()
          : "unknown";

      return res.status(409).json({
        success: false,
        message: `Only pending menu items can be ${status}. Current status is ${currentStatus}.`,
      });
    }

    return res.status(200).json({
      success: true,
      message: `Menu item ${status} successfully.`,
      data: item,
    });
  } catch (error) {
    console.error(`Review menu item (${status}) error:`, error.message);

    return res.status(500).json({
      success: false,
      message: `Failed to ${status === "approved" ? "approve" : "reject"} the menu item.`,
    });
  }
};

const approveMenuItem = (req, res) => {
  return reviewMenuItem(req, res, "approved");
};

const rejectMenuItem = (req, res) => {
  return reviewMenuItem(req, res, "rejected");
};

module.exports = {
  getMenuItems,
  approveMenuItem,
  rejectMenuItem,
};
