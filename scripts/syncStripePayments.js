/*
  Checks every unpaid order with Stripe and marks it paid if Stripe says the payment succeeded.
  Useful on localhost (Stripe webhooks can't reach your laptop) or after a missed webhook.

  Run from the backend folder:
    node scripts/syncStripePayments.js
*/
const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
for (const f of [".env", "config/config.env", "config.env"]) {
  const p = path.join(__dirname, "..", f);
  if (fs.existsSync(p)) dotenv.config({ path: p });
}

const database = require("../Database/db");
const markOrderPaid = require("../Utils/markOrderPaid");

const connect = async () => {
  if (typeof database.connect !== "function") return;
  try {
    const c = await database.connect();
    if (c && typeof c.release === "function") c.release();
  } catch (e) {
    if (!/already/i.test(e.message)) throw e;
  }
};

(async () => {
  try {
    if (!process.env.STRIPE_SECRET_KEY) throw new Error("STRIPE_SECRET_KEY missing in .env");
    const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
    await connect();

    const { rows } = await database.query(
      `SELECT p.payment_intent_id
       FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.payment_intent_id IS NOT NULL
         AND (p.payment_status IS DISTINCT FROM 'Paid' OR o.paid_at IS NULL)`,
    );
    console.log(`Checking ${rows.length} unpaid payment(s) with Stripe...`);

    let fixed = 0;
    for (const { payment_intent_id: id } of rows) {
      try {
        const intent = await stripe.paymentIntents.retrieve(id);
        if (intent.status === "succeeded") {
          const { updated } = await markOrderPaid(id);
          if (updated) fixed++;
          console.log(`  ${id}: paid ${updated ? "→ order marked paid" : "(already done)"}`);
        } else {
          console.log(`  ${id}: ${intent.status} (left unpaid)`);
        }
      } catch (e) {
        // e.g. a PaymentIntent from another Stripe account / old key
        console.log(`  ${id}: skipped (${e.message})`);
      }
    }
    console.log(`✅ Done. ${fixed} order(s) marked paid.`);
  } catch (e) {
    console.error("❌", e.message);
    process.exitCode = 1;
  } finally {
    if (typeof database.end === "function") await database.end().catch(() => {});
  }
})();