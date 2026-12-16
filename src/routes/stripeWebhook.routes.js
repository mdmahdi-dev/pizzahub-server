
const express = require("express");

const {
  handleStripeWebhook,
} = require("../controllers/stripeWebhook.controller");

const router = express.Router();

// POST /api/webhooks/stripe - Stripe subscription events
// The raw body parser is applied in app.js before express.json() because the
// signature is computed over the unparsed payload.
router.post("/", handleStripeWebhook);

module.exports = router;
