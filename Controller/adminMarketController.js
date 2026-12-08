const database = require("../Database/db");
const catchAsyncError = require("../Middlewares/catchAsyncError");
const { ErrorHandler } = require("../Middlewares/errorMiddlewares");
const { PLANS, ensureVendorSchema } = require("../Utils/vendorPlan");

/*
  Admin-only marketplace endpoints (mounted at /api/v1/admin-market):
    GET   /earnings                 platform earnings + monthly series + per-vendor report
    PATCH /vendors/:id/plan         give a vendor a plan (e.g. 1 month Pro free) or move to Starter
    PATCH /vendors/:id/suspend      suspend / unsuspend a vendor
    GET   /product-sellers          product_id -> store name (for the admin Orders page)

  Commission: uses the rate saved on each order item when the order was placed
  (order_items.commission_rate). Orders from before that column existed fall back
  to the vendor's current plan rate.
*/

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;

// current plan for every vendor in one query
const CURRENT_PLANS_SQL = `
  SELECT u.id AS vendor_id, s.plan, s.status, s.source, s.amount, s.expires_at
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
`;

/* ============ GET /earnings ============ */
const getPlatformEarnings = catchAsyncError(async (req, res) => {
  await ensureVendorSchema();

  const vendorsRes = await database.query(
    `SELECT id, name, email, COALESCE(NULLIF(store_name, ''), name) AS store_name,
            COALESCE(is_suspended, false) AS is_suspended, created_at
     FROM users WHERE role = 'Vendor' ORDER BY created_at DESC`,
  );
  const plansRes = await database.query(CURRENT_PLANS_SQL);
  const salesRes = await database.query(
    `SELECT p.created_by AS vendor_id,
            to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS month,
            SUM(oi.quantity * oi.price)::float AS sales,
            SUM(CASE WHEN oi.commission_rate IS NOT NULL
                     THEN oi.quantity * oi.price * oi.commission_rate / 100 ELSE 0 END)::float AS saved_commission,
            SUM(CASE WHEN oi.commission_rate IS NULL
                     THEN oi.quantity * oi.price ELSE 0 END)::float AS unrated_sales,
            COUNT(DISTINCT o.id)::int AS orders
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN orders o ON o.id = oi.order_id
     JOIN users u ON u.id = p.created_by AND u.role = 'Vendor'
     WHERE o.order_status <> 'Cancelled'
     GROUP BY 1, 2`,
  );
  const subsRes = await database.query(
    `SELECT vendor_id,
            to_char(date_trunc('month', created_at), 'YYYY-MM') AS month,
            SUM(amount)::float AS amount
     FROM vendor_subscriptions
     WHERE amount > 0
     GROUP BY 1, 2`,
  );

  const planOf = new Map(
    plansRes.rows.map((r) => [r.vendor_id, PLANS[r.plan] ? r : { ...r, plan: "starter" }]),
  );
  const rateOf = (vendorId) => PLANS[planOf.get(vendorId)?.plan || "starter"].commission;

  // last 12 months, oldest first
  const now = new Date();
  const months = [];
  for (let i = 11; i >= 0; i--) {
    months.push({
      month: monthKey(new Date(now.getFullYear(), now.getMonth() - i, 1)),
      subscriptions: 0,
      commission: 0,
      sales: 0,
    });
  }
  const monthIndex = new Map(months.map((m) => [m.month, m]));

  // per-vendor totals
  const report = new Map(
    vendorsRes.rows.map((v) => [
      v.id,
      {
        id: v.id,
        name: v.name,
        email: v.email,
        store_name: v.store_name,
        is_suspended: v.is_suspended,
        plan: planOf.get(v.id)?.plan || "starter",
        plan_status: planOf.get(v.id)?.status || "free",
        plan_source: planOf.get(v.id)?.source || null,
        plan_expires_at: planOf.get(v.id)?.expires_at || null,
        commission_rate: rateOf(v.id),
        orders: 0,
        sales: 0,
        commission: 0,
        net: 0,
        subscription_paid: 0,
      },
    ]),
  );

  let allSales = 0;
  let allCommission = 0;
  for (const r of salesRes.rows) {
    // rate saved on the order when it was placed; older orders use the current plan rate
    const commission = r.saved_commission + (r.unrated_sales * rateOf(r.vendor_id)) / 100;
    allSales += r.sales;
    allCommission += commission;
    const m = monthIndex.get(r.month);
    if (m) {
      m.sales += r.sales;
      m.commission += commission;
    }
    const v = report.get(r.vendor_id);
    if (v) {
      v.orders += r.orders;
      v.sales += r.sales;
      v.commission += commission;
    }
  }

  let allSubscriptions = 0;
  for (const r of subsRes.rows) {
    allSubscriptions += r.amount;
    const m = monthIndex.get(r.month);
    if (m) m.subscriptions += r.amount;
    const v = report.get(r.vendor_id);
    if (v) v.subscription_paid += r.amount;
  }

  for (const m of months) {
    m.subscriptions = round2(m.subscriptions);
    m.commission = round2(m.commission);
    m.sales = round2(m.sales);
    m.total = round2(m.subscriptions + m.commission);
  }

  const vendors = [...report.values()]
    .map((v) => ({
      ...v,
      sales: round2(v.sales),
      commission: round2(v.commission),
      net: round2(v.sales - v.commission),
      subscription_paid: round2(v.subscription_paid),
      platform_earned: round2(v.commission + v.subscription_paid),
    }))
    .sort((a, b) => b.platform_earned - a.platform_earned || b.sales - a.sales);

  const thisMonth = months[months.length - 1];
  const lastMonth = months[months.length - 2];
  const change = lastMonth.total
    ? Math.round(((thisMonth.total - lastMonth.total) / lastMonth.total) * 1000) / 10
    : null;

  res.status(200).json({
    success: true,
    summary: {
      thisMonth: {
        subscriptions: thisMonth.subscriptions,
        commission: thisMonth.commission,
        total: thisMonth.total,
        change, // % vs last month, null = no data last month
      },
      allTime: {
        subscriptions: round2(allSubscriptions),
        commission: round2(allCommission),
        total: round2(allSubscriptions + allCommission),
        vendorSales: round2(allSales),
      },
      vendors: vendors.length,
      paidVendors: vendors.filter((v) => v.plan !== "starter").length,
      suspendedVendors: vendors.filter((v) => v.is_suspended).length,
    },
    months,
    vendors,
    plans: Object.values(PLANS).map(({ id, name, price, commission }) => ({ id, name, price, commission })),
  });
});

/* ============ PATCH /vendors/:id/plan  { plan, months } ============ */
const setVendorPlan = catchAsyncError(async (req, res, next) => {
  await ensureVendorSchema();
  const { id } = req.params;
  if (!uuidPattern.test(id)) return next(new ErrorHandler("Invalid ID", 400));

  const plan = PLANS[req.body?.plan];
  if (!plan) return next(new ErrorHandler("Choose starter, growth or pro", 400));
  const months = Math.min(Math.max(parseInt(req.body?.months) || 1, 1), 12);

  const vendor = await database.query("SELECT id, name FROM users WHERE id=$1 AND role='Vendor'", [id]);
  if (!vendor.rows.length) return next(new ErrorHandler("Vendor not found", 404));

  // stop any paid Stripe subscription so the vendor isn't billed twice
  const previous = await database.query(
    `SELECT stripe_subscription_id FROM vendor_subscriptions
     WHERE vendor_id=$1 AND status IN ('active','cancelled') AND stripe_subscription_id IS NOT NULL`,
    [id],
  );
  if (previous.rows.length && process.env.STRIPE_SECRET_KEY) {
    const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
    for (const r of previous.rows) {
      stripe.subscriptions
        .cancel(r.stripe_subscription_id)
        .catch((e) => console.error("Stripe cancel failed:", e.message));
    }
  }

  await database.query(
    "UPDATE vendor_subscriptions SET status='replaced' WHERE vendor_id=$1 AND status IN ('active','cancelled')",
    [id],
  );

  if (plan.id !== "starter") {
    await database.query(
      `INSERT INTO vendor_subscriptions (vendor_id, plan, amount, status, source, started_at, expires_at)
       VALUES ($1, $2, 0, 'active', 'admin', NOW(), NOW() + ($3::int * INTERVAL '30 days'))`,
      [id, plan.id, months],
    );
  }

  res.status(200).json({
    success: true,
    message:
      plan.id === "starter"
        ? `${vendor.rows[0].name} moved to Starter`
        : `${vendor.rows[0].name} now has ${plan.name} for ${months} month${months > 1 ? "s" : ""} (free)`,
  });
});

/* ============ PATCH /vendors/:id/suspend  { suspended: true|false } ============ */
const setVendorSuspended = catchAsyncError(async (req, res, next) => {
  await ensureVendorSchema();
  const { id } = req.params;
  if (!uuidPattern.test(id)) return next(new ErrorHandler("Invalid ID", 400));
  const suspended = Boolean(req.body?.suspended);

  const r = await database.query(
    "UPDATE users SET is_suspended=$1 WHERE id=$2 AND role='Vendor' RETURNING name",
    [suspended, id],
  );
  if (!r.rows.length) return next(new ErrorHandler("Vendor not found", 404));

  res.status(200).json({
    success: true,
    message: suspended
      ? `${r.rows[0].name} is suspended. Their store and products are hidden.`
      : `${r.rows[0].name} is active again.`,
  });
});

/* ============ GET /product-sellers ============ */
const getProductSellers = catchAsyncError(async (req, res) => {
  await ensureVendorSchema();
  const r = await database.query(
    `SELECT p.id AS product_id, u.id AS vendor_id, u.role,
            COALESCE(NULLIF(u.store_name, ''), u.name) AS store_name
     FROM products p JOIN users u ON u.id = p.created_by`,
  );
  res.status(200).json({ success: true, sellers: r.rows });
});

module.exports = {
  getPlatformEarnings,
  setVendorPlan,
  setVendorSuspended,
  getProductSellers,
};