const express = require("express");

const {
  authenticate,
} = require("../middleware/auth.middleware");

const {
  authorize,
} = require("../middleware/role.middleware");

const {
  createOrder,
  getMyOrders,
  getMyOrderById,
  cancelMyOrder,
} = require("../controllers/order.controller");

const router = express.Router();

// Every order route requires a verified JWT with the customer role.
router.use(authenticate, authorize("customer"));

// POST /api/orders - Place a customer order
router.post("/", createOrder);

// GET /api/orders - Customer order history
router.get("/", getMyOrders);

// GET /api/orders/:id - Customer order details
router.get("/:id", getMyOrderById);

// PATCH /api/orders/:id/cancel - Cancel an own pending order
router.patch("/:id/cancel", cancelMyOrder);

module.exports = router;
