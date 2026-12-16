const { ObjectId } = require("mongodb");

const { getCollections } = require("../config/collections");

const MIN_ADDRESS_LENGTH = 5;
const MAX_ADDRESS_LENGTH = 300;
const MAX_MESSAGE_LENGTH = 500;
const MAX_QUANTITY = 99;

const isValidObjectId = (value) =>
  typeof value === "string" && /^[0-9a-fA-F]{24}$/.test(value);

const resolveCustomer = async (req) => {
  const { users } = getCollections();

  const customer = await users.findOne({
    email: req.user.email,
  });

  if (!customer) {
    return {
      error: {
        status: 404,
        message: "Customer account could not be found.",
      },
    };
  }

  if (customer.role !== "customer" || customer.isBlocked === true) {
    return {
      error: {
        status: 403,
        message: "You are not authorized to access customer orders.",
      },
    };
  }

  return { customer };
};

const parseDeliveryDate = (value) => {
  if (typeof value !== "string") {
    return { error: "Please provide a valid delivery date." };
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());

  if (!match) {
    return {
      error: "Delivery date must use the YYYY-MM-DD format.",
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const date = new Date(year, month - 1, day);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return { error: "Please provide a valid delivery date." };
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (date < today) {
    return { error: "Delivery date cannot be in the past." };
  }

  return { date };
};

const createOrder = async (req, res) => {
  try {
    const body = req.body || {};

    const { customer, error: customerError } =
      await resolveCustomer(req);

    if (customerError) {
      return res.status(customerError.status).json({
        success: false,
        message: customerError.message,
      });
    }

    const menuItemId =
      typeof body.menuItemId === "string"
        ? body.menuItemId.trim()
        : "";

    if (!isValidObjectId(menuItemId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const deliveryAddress =
      typeof body.deliveryAddress === "string"
        ? body.deliveryAddress.trim()
        : "";

    if (
      deliveryAddress.length < MIN_ADDRESS_LENGTH ||
      deliveryAddress.length > MAX_ADDRESS_LENGTH
    ) {
      return res.status(400).json({
        success: false,
        message: `Delivery address must be between ${MIN_ADDRESS_LENGTH} and ${MAX_ADDRESS_LENGTH} characters.`,
      });
    }

    const message =
      typeof body.message === "string" ? body.message.trim() : "";

    if (message.length > MAX_MESSAGE_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Message cannot exceed ${MAX_MESSAGE_LENGTH} characters.`,
      });
    }

    if (
      typeof body.quantity !== "number" &&
      typeof body.quantity !== "string"
    ) {
      return res.status(400).json({
        success: false,
        message: `Quantity must be a whole number between 1 and ${MAX_QUANTITY}.`,
      });
    }

    const quantity = Number(body.quantity);

    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_QUANTITY
    ) {
      return res.status(400).json({
        success: false,
        message: `Quantity must be a whole number between 1 and ${MAX_QUANTITY}.`,
      });
    }

    const { date: deliveryDate, error: dateError } =
      parseDeliveryDate(body.deliveryDate);

    if (dateError) {
      return res.status(400).json({
        success: false,
        message: dateError,
      });
    }

    const { menuItems, orders } = getCollections();

    const menuItem = await menuItems.findOne({
      _id: new ObjectId(menuItemId),
      status: "approved",
      isActive: true,
    });

    if (!menuItem) {
      return res.status(404).json({
        success: false,
        message: "This pizza is not available for ordering.",
      });
    }

    if (!menuItem.vendorId) {
      return res.status(409).json({
        success: false,
        message: "This pizza's vendor information is unavailable.",
      });
    }

    // Vendors cannot order their own pizzas.
    if (String(menuItem.vendorId) === String(customer._id)) {
      return res.status(403).json({
        success: false,
        message: "You cannot order your own pizza.",
      });
    }

    const unitPrice = Number(menuItem.price);

    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      return res.status(409).json({
        success: false,
        message: "This pizza's price is currently unavailable.",
      });
    }

    const totalPrice =
      Math.round(unitPrice * quantity * 100) / 100;

    const now = new Date();

    const order = {
      customerId: String(customer._id),
      customerName: customer.name || "",
      customerEmail: customer.email,

      vendorId: String(menuItem.vendorId),
      vendorName: menuItem.vendorName || "",

      menuItemId: String(menuItem._id),
      itemName: menuItem.name,
      itemImage: menuItem.imageUrl || "",

      unitPrice,
      quantity,
      totalPrice,

      deliveryAddress,
      deliveryDate,
      message,

      status: "pending",

      createdAt: now,
      updatedAt: now,
    };

    const result = await orders.insertOne(order);

    return res.status(201).json({
      success: true,
      message:
        "Order placed successfully. It is waiting for vendor confirmation.",
      data: {
        id: result.insertedId.toString(),
        ...order,
      },
    });
  } catch (error) {
    console.error("Create order error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to place the order.",
    });
  }
};

const getMyOrders = async (req, res) => {
  try {
    const { customer, error: customerError } =
      await resolveCustomer(req);

    if (customerError) {
      return res.status(customerError.status).json({
        success: false,
        message: customerError.message,
      });
    }

    const { orders } = getCollections();

    const items = await orders
      .find({
        customerId: String(customer._id),
      })
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({
      success: true,
      results: items.length,
      data: items,
    });
  } catch (error) {
    console.error("Get customer orders error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch your orders.",
    });
  }
};

const getMyOrderById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID.",
      });
    }

    const { customer, error: customerError } =
      await resolveCustomer(req);

    if (customerError) {
      return res.status(customerError.status).json({
        success: false,
        message: customerError.message,
      });
    }

    const { orders } = getCollections();

    const order = await orders.findOne({
      _id: new ObjectId(id),
      customerId: String(customer._id),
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
    console.error("Get customer order error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch the order.",
    });
  }
};

const cancelMyOrder = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid order ID.",
      });
    }

    const { customer, error: customerError } =
      await resolveCustomer(req);

    if (customerError) {
      return res.status(customerError.status).json({
        success: false,
        message: customerError.message,
      });
    }

    const { orders } = getCollections();

    const customerId = String(customer._id);
    const now = new Date();

    const cancelledOrder = await orders.findOneAndUpdate(
      {
        _id: new ObjectId(id),
        customerId,
        status: "pending",
      },
      {
        $set: {
          status: "cancelled",
          cancelledAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: "after" }
    );

    if (!cancelledOrder) {
      const existingOrder = await orders.findOne({
        _id: new ObjectId(id),
        customerId,
      });

      if (!existingOrder) {
        return res.status(404).json({
          success: false,
          message: "Order not found.",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Only pending orders can be cancelled.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Order cancelled successfully.",
      data: cancelledOrder,
    });
  } catch (error) {
    console.error("Cancel customer order error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Failed to cancel the order.",
    });
  }
};

module.exports = {
  createOrder,
  getMyOrders,
  getMyOrderById,
  cancelMyOrder,
};
