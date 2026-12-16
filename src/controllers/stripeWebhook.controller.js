/**
 * Stripe webhook HTTP handler.
 *
 * The route is mounted with express.raw() before express.json() so the exact
 * bytes Stripe signed reach signature verification. Invalid signatures are
 * rejected with 400; database failures return 500 so Stripe retries.
 */

const {
  StripeConfigurationError,
  StripeSignatureError,
  constructStripeWebhookEvent,
} = require("../services/stripe.service");

const {
  handleStripeEvent,
} = require("../services/stripeWebhook.service");

const handleStripeWebhook = async (req, res) => {
  let event;

  try {
    event = constructStripeWebhookEvent(
      req.body,
      req.headers?.["stripe-signature"]
    );
  } catch (error) {
    if (error instanceof StripeSignatureError) {
      return res.status(400).json({
        success: false,
        received: false,
        message: "Invalid Stripe webhook signature.",
      });
    }

    if (error instanceof StripeConfigurationError) {
      console.error(
        "Stripe webhook configuration error:",
        error.message
      );
    } else {
      console.error(
        "Stripe webhook verification error:",
        error.message
      );
    }

    return res.status(500).json({
      success: false,
      received: false,
      message: "Stripe webhook could not be verified.",
    });
  }

  try {
    const result = await handleStripeEvent(event);

    return res.status(200).json({
      success: true,
      received: true,
      handled: result.handled,
    });
  } catch (error) {
    console.error(
      "Stripe webhook processing error:",
      error.message
    );

    return res.status(500).json({
      success: false,
      received: false,
      message: "Stripe webhook processing failed.",
    });
  }
};

module.exports = { handleStripeWebhook };
