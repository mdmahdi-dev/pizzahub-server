
const express = require("express");
const { ObjectId } = require("mongodb");
const { getCollections } = require("../config/collections");

const router = express.Router();

// GET /api/menu
router.get("/", async (req, res) => {
  try {
    const { menuItems } = getCollections();

    const { search, category, location, sort } = req.query;

    const filter = {
      status: "approved",
      isActive: true,
    };

    if (search) {
      filter.name = {
        $regex: String(search),
        $options: "i",
      };
    }

    if (category) {
      filter.category = String(category);
    }

    if (location) {
      filter.location = {
        $regex: String(location),
        $options: "i",
      };
    }

    let sortOption = { createdAt: -1 };

    if (sort === "price-asc") {
      sortOption = { price: 1 };
    } else if (sort === "price-desc") {
      sortOption = { price: -1 };
    }

    const items = await menuItems
      .find(filter)
      .sort(sortOption)
      .toArray();

    res.status(200).json({
      success: true,
      results: items.length,
      data: items,
    });
  } catch (error) {
    console.error("Failed to fetch menu items:", error.message);

    res.status(500).json({
      success: false,
      message: "Failed to fetch menu items.",
    });
  }
});

// GET /api/menu/:id
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (
      typeof id !== "string" ||
      !/^[0-9a-fA-F]{24}$/.test(id)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const { menuItems } = getCollections();

    const item = await menuItems.findOne({
      _id: new ObjectId(id),
      status: "approved",
      isActive: true,
    });

    if (!item) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found or is not available.",
      });
    }

    res.status(200).json({
      success: true,
      data: item,
    });
  } catch (error) {
    console.error("Failed to fetch menu item:", error.message);

    res.status(500).json({
      success: false,
      message: "Failed to fetch the menu item.",
    });
  }
});

module.exports = router;
