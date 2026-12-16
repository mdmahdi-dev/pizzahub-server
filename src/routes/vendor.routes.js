
const express = require("express");

const {
  authenticate,
} = require("../middleware/auth.middleware");

const {
  authorize,
} = require("../middleware/role.middleware");

const {
  uploadMenuImage,
} = require("../middleware/upload.middleware");

const {
  createMenuItem,
  getMyMenuItems,
  updateMenuItem,
  deleteMenuItem,
  updateMenuItemStatus,
} = require("../controllers/vendorMenu.controller");

const {
  getMyVendorOrders,
  getMyVendorOrderById,
  acceptOrder,
  rejectOrder,
} = require("../controllers/vendorOrder.controller");

const {
  getSubscriptionStatus,
  createSubscriptionCheckout,
} = require("../controllers/vendorSubscription.controller");

const router = express.Router();

// GET /api/vendor/subscription - Get the vendor's Premium entitlement
router.get(
  "/subscription",
  authenticate,
  authorize("vendor"),
  getSubscriptionStatus
);

// POST /api/vendor/subscription/checkout - Start Stripe Checkout
router.post(
  "/subscription/checkout",
  authenticate,
  authorize("vendor"),
  createSubscriptionCheckout
);

// GET /api/vendor/menu - Get the logged-in vendor's products
router.get(
  "/menu",
  authenticate,
  authorize("vendor"),
  getMyMenuItems
);

// POST /api/vendor/menu - Create a new menu item
router.post(
  "/menu",
  authenticate,
  authorize("vendor"),
  uploadMenuImage,
  createMenuItem
);

// PUT /api/vendor/menu/:id - Update an own menu item
router.put(
  "/menu/:id",
  authenticate,
  authorize("vendor"),
  uploadMenuImage,
  updateMenuItem
);

// DELETE /api/vendor/menu/:id - Delete an own menu item
router.delete(
  "/menu/:id",
  authenticate,
  authorize("vendor"),
  deleteMenuItem
);

// PATCH /api/vendor/menu/:id/status - Activate or deactivate an own menu item
router.patch(
  "/menu/:id/status",
  authenticate,
  authorize("vendor"),
  updateMenuItemStatus
);

// GET /api/vendor/orders - Get orders belonging to this vendor
router.get(
  "/orders",
  authenticate,
  authorize("vendor"),
  getMyVendorOrders
);

// PATCH /api/vendor/orders/:id/accept - Accept an own pending order
router.patch(
  "/orders/:id/accept",
  authenticate,
  authorize("vendor"),
  acceptOrder
);

// PATCH /api/vendor/orders/:id/reject - Reject an own pending order
router.patch(
  "/orders/:id/reject",
  authenticate,
  authorize("vendor"),
  rejectOrder
);

// GET /api/vendor/orders/:id - Get one own order
router.get(
  "/orders/:id",
  authenticate,
  authorize("vendor"),
  getMyVendorOrderById
);

module.exports = router;
