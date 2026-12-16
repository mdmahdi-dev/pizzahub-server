
const express = require("express");
const cors = require("cors");

const { getAllowedClientOrigins } = require("./config/clientOrigins");

const app = express();

// Route imports
const categoryRoutes = require("./routes/category.routes");
const menuRoutes = require("./routes/menu.routes");
const authRoutes = require("./routes/auth.routes");
const vendorRoutes = require("./routes/vendor.routes");
const adminRoutes = require("./routes/admin.routes");
const orderRoutes = require("./routes/order.routes");
const stripeWebhookRoutes = require("./routes/stripeWebhook.routes");

app.use(
  cors({
    origin: getAllowedClientOrigins(),
    credentials: true,
  })
);

// Stripe webhooks must be verified against the raw request bytes, so this
// route is mounted with express.raw() BEFORE express.json().
app.use(
  "/api/webhooks/stripe",
  express.raw({ type: "application/json", limit: "1mb" }),
  stripeWebhookRoutes
);

app.use(express.json());

// API routes
app.use("/api/auth", authRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/vendor", vendorRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/orders", orderRoutes);

// Root endpoint
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "PizzaHub API is running!",
  });
});

// Health endpoint
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "PizzaHub server is healthy.",
    timestamp: new Date().toISOString(),
  });
});

module.exports = app;
