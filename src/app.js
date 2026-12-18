
const express = require("express");
const cors = require("cors");

const { getAllowedClientOrigins } = require("./config/clientOrigins");
const { pingDatabase } = require("./config/db");
const {
  configureTrustProxy,
  limitByMethod,
  limitMethods,
  rateLimiters,
} = require("./middleware/rateLimit.middleware");

const app = express();

configureTrustProxy(app);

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

// Rate limiting policies for public and sensitive API traffic.
// Stripe webhooks are mounted above and health checks are mounted below, so
// neither is subject to these limiters.
app.use(
  "/api/categories",
  limitMethods("GET", rateLimiters.publicMenu)
);
app.use("/api/menu", limitMethods("GET", rateLimiters.publicMenu));

app.use(
  "/api/auth",
  limitMethods("GET", rateLimiters.businessApi)
);

app.use(
  "/api/vendor/menu",
  limitByMethod(
    {
      POST: rateLimiters.vendorUpload,
      PUT: rateLimiters.vendorUpload,
    },
    rateLimiters.businessApi
  )
);
app.use(
  "/api/vendor/subscription/checkout",
  limitMethods("POST", rateLimiters.stripeCheckout)
);
app.use(
  "/api/vendor/subscription",
  limitMethods("GET", rateLimiters.businessApi)
);
app.use("/api/vendor/orders", rateLimiters.businessApi);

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
app.get("/api/health", async (req, res) => {
  const timestamp = new Date().toISOString();
  let databaseAvailable = false;

  try {
    databaseAvailable = await pingDatabase();
  } catch {
    databaseAvailable = false;
  }

  if (!databaseAvailable) {
    return res.status(503).json({
      success: false,
      message: "PizzaHub server is unhealthy.",
      database: "unavailable",
      timestamp,
    });
  }

  return res.status(200).json({
    success: true,
    message: "PizzaHub server is healthy.",
    database: "connected",
    timestamp,
  });
});

module.exports = app;
