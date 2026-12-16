
const express = require("express");
const { getCollections } = require("../config/collections");

const router = express.Router();

// GET /api/categories
router.get("/", async (req, res) => {
  try {
    const { menuItems } = getCollections();

    const categories = await menuItems
      .aggregate([
        {
          $match: {
            status: "approved",
            isActive: true,
          },
        },
        {
          $group: {
            _id: "$category",
          },
        },
        {
          $sort: {
            _id: 1,
          },
        },
      ])
      .toArray();

    res.status(200).json({
      success: true,
      data: categories.map((item) => item._id),
    });
  } catch (error) {
    console.error("Failed to fetch categories:", error.message);

    res.status(500).json({
      success: false,
      message: "Failed to fetch menu categories.",
    });
  }
});

module.exports = router;
