const database = require("../Database/db");

/*
  Marks an order as paid for a Stripe PaymentIntent: payment -> "Paid", orders.paid_at = NOW(),
  and stock goes down for each item.

  Safe to call more than once (webhook + the frontend confirm call can both run):
  only the first call that flips the payment to "Paid" changes anything.

  Returns { updated: boolean, orderId }
*/
const markOrderPaid = async (paymentIntentId) => {
  const flipped = await database.query(
    `UPDATE payments SET payment_status = 'Paid'
     WHERE payment_intent_id = $1 AND payment_status IS DISTINCT FROM 'Paid'
     RETURNING order_id`,
    [paymentIntentId],
  );

  if (flipped.rows.length === 0) {
    const existing = await database.query(
      "SELECT order_id FROM payments WHERE payment_intent_id = $1",
      [paymentIntentId],
    );
    return { updated: false, orderId: existing.rows[0]?.order_id || null };
  }

  const orderId = flipped.rows[0].order_id;

  await database.query("UPDATE orders SET paid_at = NOW() WHERE id = $1 AND paid_at IS NULL", [orderId]);

  const { rows: items } = await database.query(
    "SELECT product_id, quantity FROM order_items WHERE order_id = $1",
    [orderId],
  );
  for (const item of items) {
    await database.query(
      "UPDATE products SET stock = GREATEST(stock - $1, 0) WHERE id = $2",
      [item.quantity, item.product_id],
    );
  }

  return { updated: true, orderId };
};

/*
  For one buyer: ask Stripe about their recent unpaid payments and mark the paid ones.
  Called when the buyer opens "My Orders", so orders show up even when the Stripe
  webhook can't reach the server (localhost). Only looks at the last 3 days, max 5 payments.
*/
const syncBuyerPayments = async (buyerId) => {
  if (!process.env.STRIPE_SECRET_KEY) return 0;
  const { rows } = await database.query(
    `SELECT p.payment_intent_id
     FROM payments p JOIN orders o ON o.id = p.order_id
     WHERE o.buyer_id = $1
       AND o.paid_at IS NULL
       AND p.payment_intent_id IS NOT NULL
       AND o.created_at > NOW() - INTERVAL '3 days'
     ORDER BY o.created_at DESC
     LIMIT 5`,
    [buyerId],
  );
  if (!rows.length) return 0;

  const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
  let fixed = 0;
  for (const { payment_intent_id: id } of rows) {
    try {
      const intent = await stripe.paymentIntents.retrieve(id);
      if (intent.status === "succeeded" && (await markOrderPaid(id)).updated) fixed++;
    } catch (e) {
      console.error("Stripe check skipped for", id, "-", e.message);
    }
  }
  return fixed;
};

module.exports = markOrderPaid;
module.exports.syncBuyerPayments = syncBuyerPayments;