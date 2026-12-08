const express = require("express");
const database = require("../Database/db");
const catchAsyncError = require("../Middlewares/catchAsyncError");
const { ErrorHandler } = require("../Middlewares/errorMiddlewares");
const { isAuthenticated } = require("../Middlewares/AuthMiddleware");
const markOrderPaid = require("../Utils/markOrderPaid");

/*
  POST /api/v1/payments/confirm   { paymentIntentId }

  Called by the checkout page right after Stripe says the card payment succeeded.
  We don't trust the browser: the server asks Stripe for the PaymentIntent and only marks
  the order paid if Stripe says "succeeded" and the order belongs to the logged-in user.
  Works on localhost, where Stripe webhooks can't reach the server.
*/
const router = express.Router();

router.post(
  "/confirm",
  isAuthenticated,
  catchAsyncError(async (req, res, next) => {
    const paymentIntentId = String(req.body?.paymentIntentId || "");
    if (!paymentIntentId.startsWith("pi_")) {
      return next(new ErrorHandler("Invalid payment", 400));
    }

    const own = await database.query(
      `SELECT o.id FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.payment_intent_id = $1 AND o.buyer_id = $2`,
      [paymentIntentId, req.user.id],
    );
    if (own.rows.length === 0) return next(new ErrorHandler("Order not found", 404));

    const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (intent.status !== "succeeded") {
      return next(new ErrorHandler(`Payment is ${intent.status}, not completed`, 400));
    }

    const { updated, orderId } = await markOrderPaid(paymentIntentId);
    res.status(200).json({
      success: true,
      message: updated ? "Payment confirmed" : "Payment was already confirmed",
      orderId,
    });
  }),
);

module.exports = router;