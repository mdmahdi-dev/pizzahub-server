const express = require("express");

const {
  authenticate,
} = require("../middleware/auth.middleware");

const {
  authorize,
} = require("../middleware/role.middleware");

const {
  requireAdmin,
} = require("../middleware/admin.middleware");

const {
  getMenuItems,
  approveMenuItem,
  rejectMenuItem,
} = require("../controllers/adminMenu.controller");

const {
  getUsers,
  getUserById,
  blockUser,
  unblockUser,
} = require("../controllers/adminUser.controller");

const {
  getTransactions,
} = require("../controllers/adminTransaction.controller");

const {
  getAnalytics,
} = require("../controllers/adminAnalytics.controller");

const {
  limitByMethod,
  rateLimiters,
} = require("../middleware/rateLimit.middleware");

const router = express.Router();

// Every admin route requires a verified JWT with the admin role and
// a current database account that is still an unblocked admin.
router.use(authenticate, authorize("admin"), requireAdmin);
router.use(
  limitByMethod(
    {
      POST: rateLimiters.adminWrite,
      PUT: rateLimiters.adminWrite,
      PATCH: rateLimiters.adminWrite,
      DELETE: rateLimiters.adminWrite,
    },
    rateLimiters.businessApi
  )
);

// GET /api/admin/menu - List menu items (pending by default)
router.get("/menu", getMenuItems);

// PATCH /api/admin/menu/:id/approve - Approve a menu item
router.patch("/menu/:id/approve", approveMenuItem);

// PATCH /api/admin/menu/:id/reject - Reject a menu item
router.patch("/menu/:id/reject", rejectMenuItem);

// GET /api/admin/users - List users with pagination, search, and role filter
router.get("/users", getUsers);

// GET /api/admin/users/:id - Get safe details of one user
router.get("/users/:id", getUserById);

// PATCH /api/admin/users/:id/block - Block a user account
router.patch("/users/:id/block", blockUser);

// PATCH /api/admin/users/:id/unblock - Unblock a user account
router.patch("/users/:id/unblock", unblockUser);

// GET /api/admin/transactions - List transactions with pagination and status filter
router.get("/transactions", getTransactions);

// GET /api/admin/analytics - Aggregate dashboard analytics
router.get("/analytics", getAnalytics);

module.exports = router;
