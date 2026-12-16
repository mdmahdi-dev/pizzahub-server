
const express = require("express");
const { authenticate } = require("../middleware/auth.middleware");

const router = express.Router();

// GET /api/auth/me
router.get("/me", authenticate, (req, res) => {
  res.status(200).json({
    success: true,
    message: "Authenticated successfully.",
    data: {
      user: req.user,
    },
  });
});

module.exports = router;
