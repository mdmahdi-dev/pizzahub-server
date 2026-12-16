
const { ObjectId } = require("mongodb");

const { getCollections } = require("../config/collections");
const { uploadImageToImgBB } = require("../utils/imgbb");
const {
  getVendorEntitlements,
  getActiveItemLimitMessage,
} = require("../services/subscription.service");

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
  if (vendor.role !== "vendor") {
    return {
      error: {
        status: 403,
        message: "Only vendors can manage menu items.",
      },
    };
  }

  if (vendor.isBlocked === true) {
    return {
      error: {
        status: 403,
        message: "Your account has been blocked.",
      },
    };
  }

  return { vendor };
};

const createMenuItem = async (req, res) => {
  try {
    const name =
      typeof req.body.name === "string" ? req.body.name.trim() : "";

    const description =
      typeof req.body.description === "string"
        ? req.body.description.trim()
        : "";

    const category =
      typeof req.body.category === "string"
        ? req.body.category.trim()
        : "";

    const location =
      typeof req.body.location === "string"
        ? req.body.location.trim()
        : "";

    const price = Number(req.body.price);

    if (!name || !description || !category || !location) {
      return res.status(400).json({
        success: false,
        message: "Please provide all required menu item details.",
      });
    }

    if (
      name.length > 100 ||
      description.length > 1000 ||
      category.length > 50 ||
      location.length > 100
    ) {
      return res.status(400).json({
        success: false,
        message: "One or more fields exceed the allowed length.",
      });
    }

    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid price greater than zero.",
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Please upload a pizza image.",
      });
    }

    const { users, menuItems } = getCollections();

    // Find the account using the email from the verified JWT.
    const vendor = await users.findOne({
      email: req.user.email,
    });

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor account could not be found.",
      });
    }

    // Verify the current database role as well.
    if (vendor.role !== "vendor") {
      return res.status(403).json({
        success: false,
        message: "Only vendors can create menu items.",
      });
    }

    if (vendor.isBlocked === true) {
      return res.status(403).json({
        success: false,
        message: "Your account has been blocked.",
      });
    }

    // Use the actual MongoDB document ID consistently.
    const vendorId = String(vendor._id);

    // Centralized entitlement check: Free vendors can have up to 3
    // active menu items, valid Premium vendors are unlimited.
    const entitlements = getVendorEntitlements(vendor);

    if (entitlements.activeItemLimit !== null) {
      const activeItems = await menuItems.countDocuments({
        vendorId,
        isActive: true,
      });

      if (activeItems >= entitlements.activeItemLimit) {
        return res.status(403).json({
          success: false,
          message: getActiveItemLimitMessage(entitlements),
        });
      }
    }

    // Upload the image to ImgBB.
    const uploadedImage = await uploadImageToImgBB(req.file);

    const now = new Date();

    const newMenuItem = {
      name,
      description,
      category,
      location,
      price,
      imageUrl: uploadedImage.imageUrl,

      vendorId,
      vendorName: vendor.businessName || vendor.email,

      status: "pending",
      isActive: true,

      createdAt: now,
      updatedAt: now,
    };

    const result = await menuItems.insertOne(newMenuItem);

    return res.status(201).json({
      success: true,
      message:
        "Menu item created successfully. It is waiting for admin approval.",
      data: {
        id: result.insertedId.toString(),
        ...newMenuItem,
      },
    });
  } catch (error) {
    console.error("Create menu item error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to create menu item.",
    });
  }
};

const getMyMenuItems = async (req, res) => {
  try {
    const { users, menuItems } = getCollections();

    // Find the currently authenticated vendor.
    const vendor = await users.findOne({
      email: req.user.email,
    });

    if (!vendor) {
      return res.status(404).json({
        success: false,
        message: "Vendor account could not be found.",
      });
    }

    if (vendor.role !== "vendor" || vendor.isBlocked === true) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to access these menu items.",
      });
    }

    // Retrieve only this vendor's menu items.
    const items = await menuItems
      .find({
        vendorId: String(vendor._id),
      })
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({
      success: true,
      results: items.length,
      data: items,
    });
  } catch (error) {
    console.error("Get vendor menu error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch your menu items.",
    });
  }
};

const updateMenuItem = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const { menuItems } = getCollections();

    const vendorId = String(vendor._id);
    const itemId = new ObjectId(id);

    // Ownership is part of the lookup so other vendors get a 404.
    const existingItem = await menuItems.findOne({
      _id: itemId,
      vendorId,
    });

    if (!existingItem) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found.",
      });
    }

    const body = req.body || {};

    const name =
      typeof body.name === "string" ? body.name.trim() : "";

    const description =
      typeof body.description === "string"
        ? body.description.trim()
        : "";

    const category =
      typeof body.category === "string"
        ? body.category.trim()
        : "";

    const location =
      typeof body.location === "string"
        ? body.location.trim()
        : "";

    const price =
      typeof body.price === "string"
        ? Number(body.price.trim())
        : body.price;

    if (!name || !description || !category || !location) {
      return res.status(400).json({
        success: false,
        message: "Please provide all required menu item details.",
      });
    }

    if (
      name.length > 100 ||
      description.length > 1000 ||
      category.length > 50 ||
      location.length > 100
    ) {
      return res.status(400).json({
        success: false,
        message: "One or more fields exceed the allowed length.",
      });
    }

    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid price greater than zero.",
      });
    }

    // A replacement image changes public content and may trigger review.
    const hasReplacementImage = Boolean(req.file);

    const publicContentChanged =
      existingItem.name !== name ||
      existingItem.description !== description ||
      existingItem.category !== category ||
      existingItem.location !== location ||
      Number(existingItem.price) !== price ||
      hasReplacementImage;

    const now = new Date();

    const updateFields = {
      name,
      description,
      category,
      location,
      price,
      updatedAt: now,
    };

    if (hasReplacementImage) {
      const uploadedImage = await uploadImageToImgBB(req.file);

      updateFields.imageUrl = uploadedImage.imageUrl;
    }

    // Approved or rejected items return to the admin review queue only
    // when their public content actually changes.
    const requiresReview =
      publicContentChanged &&
      (existingItem.status === "approved" ||
        existingItem.status === "rejected");

    if (requiresReview) {
      updateFields.status = "pending";
    }

    const update = { $set: updateFields };

    if (requiresReview) {
      update.$unset = {
        reviewedBy: "",
        reviewedAt: "",
      };
    }

    const updatedItem = await menuItems.findOneAndUpdate(
      { _id: itemId, vendorId },
      update,
      { returnDocument: "after" }
    );

    if (!updatedItem) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found.",
      });
    }

    return res.status(200).json({
      success: true,
      message: requiresReview
        ? "Menu item updated successfully. It is waiting for admin approval."
        : "Menu item updated successfully.",
      data: updatedItem,
    });
  } catch (error) {
    console.error("Update menu item error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to update menu item.",
    });
  }
};

const deleteMenuItem = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const { menuItems } = getCollections();

    const result = await menuItems.deleteOne({
      _id: new ObjectId(id),
      vendorId: String(vendor._id),
    });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Menu item deleted successfully.",
      data: { id },
    });
  } catch (error) {
    console.error("Delete menu item error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to delete menu item.",
    });
  }
};

const updateMenuItemStatus = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const body = req.body || {};

    if (typeof body.isActive !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "isActive must be true or false.",
      });
    }

    const { vendor, error: vendorError } = await resolveVendor(req);

    if (vendorError) {
      return res.status(vendorError.status).json({
        success: false,
        message: vendorError.message,
      });
    }

    const { menuItems } = getCollections();

    const vendorId = String(vendor._id);
    const itemId = new ObjectId(id);

    // Ownership is part of the lookup so other vendors get a 404.
    const existingItem = await menuItems.findOne({
      _id: itemId,
      vendorId,
    });

    if (!existingItem) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found.",
      });
    }

    const now = new Date();

    if (body.isActive === false) {
      if (existingItem.isActive === false) {
        return res.status(200).json({
          success: true,
          message: "Menu item is already inactive.",
          data: existingItem,
        });
      }

      const updatedItem = await menuItems.findOneAndUpdate(
        { _id: itemId, vendorId },
        {
          $set: {
            isActive: false,
            updatedAt: now,
          },
        },
        { returnDocument: "after" }
      );

      if (!updatedItem) {
        return res.status(404).json({
          success: false,
          message: "Menu item not found.",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Menu item deactivated successfully.",
        data: updatedItem,
      });
    }

    if (existingItem.isActive === true) {
      return res.status(200).json({
        success: true,
        message: "Menu item is already active.",
        data: existingItem,
      });
    }

    // Centralized entitlement check. The current item is excluded so an
    // already-active item never blocks itself.
    const entitlements = getVendorEntitlements(vendor);

    if (entitlements.activeItemLimit !== null) {
      const activeItems = await menuItems.countDocuments({
        vendorId,
        isActive: true,
        _id: { $ne: itemId },
      });

      if (activeItems >= entitlements.activeItemLimit) {
        return res.status(403).json({
          success: false,
          message: getActiveItemLimitMessage(entitlements),
        });
      }
    }

    const updatedItem = await menuItems.findOneAndUpdate(
      { _id: itemId, vendorId },
      {
        $set: {
          isActive: true,
          updatedAt: now,
        },
      },
      { returnDocument: "after" }
    );

    if (!updatedItem) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Menu item activated successfully.",
      data: updatedItem,
    });
  } catch (error) {
    console.error("Update menu item status error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to update menu item status.",
    });
  }
};

module.exports = {
  createMenuItem,
  getMyMenuItems,
  updateMenuItem,
  deleteMenuItem,
  updateMenuItemStatus,
};
