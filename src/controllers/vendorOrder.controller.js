const { ObjectId } = require("mongodb");

const { getCollections } = require("../config/collections");

const allowedStatuses = [
  "pending",
  "accepted",
  "rejected",
  "cancelled",
  "all",
];

const MAX_REJECTION_REASON_LENGTH = 500;

const isValidObjectId = (value) =>
  typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

const resolveVendor = async (req) => {
  const { users } = getCollections();

  // Find the account using the email from the verified JWT.
  const vendor = await users.findOne({
    email: req.user.email,
  });

  if (!vendor) {
    return {
      error: {
        status: 404,
        message: "Vendor account could not be found.",
      },
    };
  }

  // Verify the current database role and block status as well.
  if (vendor.role !== "vendor" || vendor.isBlocked === true) {
    return {
      error: {
        status: 403,
        message: "You are not authorized to access vendor orders.",
      },
    };
  }

  return { vendor };
};

const getMyVendorOrders = async (req, res) => {
  try {
    const requestedStatus =
      typeof req.query.status === "string"
        ? req.query.status.trim().toLowerCase()
        : "";

    const status = requestedStatus || "all";

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid status filter. Use pending, accepted, rejected, cancelled, or all.",
      });
    }

    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const { orders } = getCollections();

    const filter = {
      vendorId: String(vendor._id),
    };

    if (status !== "all") {
      filter.status = status;
    }

    const items = await orders
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({
      success: true,
      results: items.length,
      data: items,
    });
  } catch (error) {
    console.error("Get vendor orders error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch your orders.",
    });
  }
};

const getMyVendorOrderById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID.",
      });
    }

    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const { orders } = getCollections();

    const order = await orders.findOne({
      _id: new ObjectId(id),
      vendorId: String(vendor._id),
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found.",
      });
    }

    return res.status(200).json({
      success: true,
      data: order,
    });
  } catch (error) {
    console.error("Get vendor order error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch the order.",
    });
  }
};

const acceptOrder = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID.",
      });
    }

    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const { orders } = getCollections();

    const vendorId = String(vendor._id);
    const now = new Date();

    // The ownership and pending checks are part of the atomic update.
    const acceptedOrder = await orders.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        vendorId,
        status: "pending",
      },
      {
        $set: {
          status: "accepted",
          acceptedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: "after" }
    );

    if (!acceptedOrder) {
      const existingOrder = await orders.findOne({
        _id: new ObjectId(id),
        vendorId,
      });

      if (!existingOrder) {
        return res.status(404).json({
          success: false,
          message: "Order not found.",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Only pending orders can be accepted.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Order accepted successfully.",
      data: acceptedOrder,
    });
  } catch (error) {
    console.error("Accept vendor order error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to accept the order.",
    });
  }
};

const rejectOrder = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID.",
      });
    }

    const body = req.body || {};
    let rejectionReason;

    if (
      body.rejectionReason !== undefined &&
      body.rejectionReason !== null
    ) {
      if (typeof body.rejectionReason !== "string") {
        return res.status(400).json({
          success: false,
          message: "Rejection reason must be a string.",
        });
      }

      rejectionReason = body.rejectionReason.trim();

      if (rejectionReason.length > MAX_REJECTION_REASON_LENGTH) {
        return res.status(400).json({
          success: false,
          message: `Rejection reason cannot exceed ${MAX_REJECTION_REASON_LENGTH} characters.`,
        });
      }
    }

    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const { orders } = getCollections();

    const vendorId = String(vendor._id);
    const now = new Date();

    const update = {
      status: "rejected",
      rejectedAt: now,
      updatedAt: now,
    };

    if (rejectionReason) {
      update.rejectionReason = rejectionReason;
    }

    // The ownership and pending checks are part of the atomic update.
    const rejectedOrder = await orders.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        vendorId,
        status: "pending",
      },
      { $set: update },
      { returnDocument: "after" }
    );

    if (!rejectedOrder) {
      const existingOrder = await orders.findOne({
        _id: new ObjectId(id),
        vendorId,
      });

      if (!existingOrder) {
        return res.status(404).json({
          success: false,
          message: "Order not found.",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Only pending orders can be rejected.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Order rejected successfully.",
      data: rejectedOrder,
    });
  } catch (error) {
    console.error("Reject vendor order error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to reject the order.",
    });
  }
};

module.exports = {
  getMyVendorOrders,
  getMyVendorOrderById,
  acceptOrder,
  rejectOrder,
};
