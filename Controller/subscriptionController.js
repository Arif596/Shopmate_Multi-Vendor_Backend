const database = require("../Database/db");
const catchAsyncError = require("../Middlewares/catchAsyncError");
const { ErrorHandler } = require("../Middlewares/errorMiddlewares");
const { PLANS, ensureVendorSchema, getCurrentPlan } = require("../Utils/vendorPlan");

// run queries one after another (a single pg Client can't run them in parallel)
const runInOrder = async (tasks) => {
  const out = [];
  for (const t of tasks) out.push(await t());
  return out;
};

// uses the same secret key as your order payments (test key: sk_test_...)
let stripeClient = null;
const getStripe = () => {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new ErrorHandler("Stripe is not configured on the server", 500);
  if (!stripeClient) stripeClient = require("stripe")(key);
  return stripeClient;
};

const frontendBase = (req) =>
  (req.headers.origin || process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/+$/, "");

/* ============ PUBLIC: plan list ============ */
const getPlans = catchAsyncError(async (req, res) => {
  res.status(200).json({ success: true, plans: Object.values(PLANS) });
});

/* ============ VENDOR: my plan, usage and billing history ============ */
const getMySubscription = catchAsyncError(async (req, res) => {
  const { planId, plan, subscription } = await getCurrentPlan(req.user.id);

  const [countRes, historyRes] = await runInOrder([
    () => database.query("SELECT COUNT(*)::int AS n FROM products WHERE created_by=$1", [req.user.id]),
    () => database.query(
      `SELECT id, plan, amount, status, started_at, expires_at, created_at
       FROM vendor_subscriptions WHERE vendor_id=$1 ORDER BY created_at DESC LIMIT 24`,
      [req.user.id],
    ),
  ]);

  res.status(200).json({
    success: true,
    currentPlan: planId,
    plan,
    subscription,
    usage: { products: countRes.rows[0].n, maxProducts: plan.maxProducts },
    history: historyRes.rows,
    plans: Object.values(PLANS),
  });
});

/* ============ VENDOR: start Stripe checkout for a paid plan ============ */
// POST /subscription/checkout  { plan: "growth" | "pro" }
const createCheckout = catchAsyncError(async (req, res, next) => {
  const plan = PLANS[req.body.plan];
  if (!plan || plan.price === 0)
    return next(new ErrorHandler("Choose a paid plan", 400));

  const { planId, subscription } = await getCurrentPlan(req.user.id);
  if (planId === plan.id && subscription?.status === "active")
    return next(new ErrorHandler(`You are already on the ${plan.name} plan`, 400));

  const stripe = getStripe();
  const base = frontendBase(req);

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer_email: req.user.email,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "pkr",
          unit_amount: plan.price * 100,
          recurring: { interval: "month" },
          product_data: {
            name: `ShopMate ${plan.name} plan`,
            description: plan.features.join(" · "),
          },
        },
      },
    ],
    metadata: { vendorId: req.user.id, plan: plan.id },
    subscription_data: { metadata: { vendorId: req.user.id, plan: plan.id } },
    success_url: `${base}/vendor/billing?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/vendor/billing?canceled=1`,
  });

  res.status(200).json({ success: true, url: session.url });
});

/* ============ VENDOR: confirm payment after Stripe redirects back ============ */
// POST /subscription/verify  { session_id }
const verifyCheckout = catchAsyncError(async (req, res, next) => {
  await ensureVendorSchema();
  const sessionId = String(req.body.session_id || "");
  if (!sessionId.startsWith("cs_"))
    return next(new ErrorHandler("Invalid checkout session", 400));

  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId);

  if (session.metadata?.vendorId !== req.user.id)
    return next(new ErrorHandler("This payment does not belong to your account", 403));
  if (session.status !== "complete" || session.payment_status !== "paid")
    return next(new ErrorHandler("Payment was not completed", 400));

  const plan = PLANS[session.metadata.plan];
  if (!plan) return next(new ErrorHandler("Unknown plan", 400));

  // already activated (page refreshed) -> just return it
  const existing = await database.query(
    "SELECT * FROM vendor_subscriptions WHERE stripe_session_id=$1",
    [sessionId],
  );
  if (existing.rows.length > 0) {
    return res
      .status(200)
      .json({ success: true, message: `${plan.name} plan is active`, subscription: existing.rows[0] });
  }

  // stop billing the old Stripe subscription when switching plans
  const previous = await database.query(
    `SELECT stripe_subscription_id FROM vendor_subscriptions
     WHERE vendor_id=$1 AND status IN ('active','cancelled') AND stripe_subscription_id IS NOT NULL`,
    [req.user.id],
  );
  for (const row of previous.rows) {
    if (row.stripe_subscription_id !== session.subscription) {
      stripe.subscriptions
        .cancel(row.stripe_subscription_id)
        .catch((e) => console.error("Old subscription cancel failed:", e.message));
    }
  }
  await database.query(
    "UPDATE vendor_subscriptions SET status='replaced' WHERE vendor_id=$1 AND status IN ('active','cancelled')",
    [req.user.id],
  );

  let inserted;
  try {
    inserted = await database.query(
      `INSERT INTO vendor_subscriptions
         (vendor_id, plan, amount, status, stripe_session_id, stripe_subscription_id, started_at, expires_at)
       VALUES ($1, $2, $3, 'active', $4, $5, NOW(), NOW() + INTERVAL '30 days')
       RETURNING *`,
      [
        req.user.id,
        plan.id,
        (session.amount_total || plan.price * 100) / 100,
        sessionId,
        session.subscription || null,
      ],
    );
  } catch (e) {
    if (e.code === "23505") {
      // two verify calls at once: the other one already saved it
      const again = await database.query(
        "SELECT * FROM vendor_subscriptions WHERE stripe_session_id=$1",
        [sessionId],
      );
      return res
        .status(200)
        .json({ success: true, message: `${plan.name} plan is active`, subscription: again.rows[0] });
    }
    throw e;
  }

  res.status(200).json({
    success: true,
    message: `You're now on the ${plan.name} plan`,
    subscription: inserted.rows[0],
  });
});

/* ============ VENDOR: cancel (stays active until the period ends) ============ */
const cancelSubscription = catchAsyncError(async (req, res, next) => {
  const { subscription, plan } = await getCurrentPlan(req.user.id);
  if (!subscription || subscription.status !== "active")
    return next(new ErrorHandler("You don't have an active paid plan", 400));

  if (subscription.stripe_subscription_id) {
    try {
      await getStripe().subscriptions.update(subscription.stripe_subscription_id, {
        cancel_at_period_end: true,
      });
    } catch (e) {
      console.error("Stripe cancel failed:", e.message);
    }
  }

  await database.query("UPDATE vendor_subscriptions SET status='cancelled' WHERE id=$1", [
    subscription.id,
  ]);

  res.status(200).json({
    success: true,
    message: `${plan.name} plan cancelled. You keep it until ${new Date(
      subscription.expires_at,
    ).toDateString()}, then move to Starter.`,
  });
});

/* ============ ADMIN: every vendor and their plan ============ */
const adminListSubscriptions = catchAsyncError(async (req, res) => {
  await ensureVendorSchema();

  const [vendorsRes, totalsRes] = await runInOrder([
    () => database.query(`
      SELECT
        u.id, u.name, u.email,
        COALESCE(NULLIF(u.store_name, ''), u.name) AS store_name,
        COALESCE(s.plan, 'starter') AS plan,
        s.status, s.amount, s.source, s.started_at, s.expires_at,
        COALESCE(u.is_suspended, false) AS is_suspended,
        (SELECT COUNT(*)::int FROM products p WHERE p.created_by = u.id) AS products
      FROM users u
      LEFT JOIN LATERAL (
        SELECT * FROM vendor_subscriptions vs
        WHERE vs.vendor_id = u.id
          AND vs.status IN ('active', 'cancelled')
          AND (vs.expires_at IS NULL OR vs.expires_at > NOW())
        ORDER BY vs.started_at DESC
        LIMIT 1
      ) s ON true
      WHERE u.role = 'Vendor'
      ORDER BY s.amount DESC NULLS LAST, u.created_at DESC
    `),
    () => database.query(`SELECT COALESCE(SUM(amount), 0)::float AS collected FROM vendor_subscriptions`),
  ]);

  const vendors = vendorsRes.rows.map((v) => ({
    ...v,
    plan_name: PLANS[v.plan]?.name || "Starter",
    amount: Number(v.amount || 0),
  }));

  const byPlan = { starter: 0, growth: 0, pro: 0 };
  vendors.forEach((v) => (byPlan[v.plan] = (byPlan[v.plan] || 0) + 1));

  res.status(200).json({
    success: true,
    vendors,
    summary: {
      totalVendors: vendors.length,
      paidVendors: vendors.filter((v) => v.plan !== "starter").length,
      monthlyRevenue: vendors
        .filter((v) => v.status === "active")
        .reduce((s, v) => s + v.amount, 0),
      totalCollected: totalsRes.rows[0].collected,
      byPlan,
    },
  });
});

module.exports = {
  getPlans,
  getMySubscription,
  createCheckout,
  verifyCheckout,
  cancelSubscription,
  adminListSubscriptions,
};