const database = require("../Database/db");

/*
  Single source of truth for vendor plans.
  Same plans as the pricing section on the home page.
  maxProducts: null = unlimited. commission = % of each sale.
*/
const PLANS = {
  starter: {
    id: "starter",
    name: "Starter",
    tagline: "Try ShopMate with a small catalogue.",
    price: 0,
    maxProducts: 10,
    commission: 5,
    analytics: false,
    aiAssistant: false,
    aiDescriptions: false,
    features: ["Up to 10 products", "Basic vendor dashboard"],
  },
  growth: {
    id: "growth",
    name: "Growth",
    tagline: "For shops growing their online sales.",
    price: 2999,
    maxProducts: 200,
    commission: 3,
    analytics: true,
    aiAssistant: true,
    aiDescriptions: true,
    popular: true,
    features: ["Up to 200 products", "AI product descriptions", "Order analytics"],
  },
  pro: {
    id: "pro",
    name: "Pro",
    tagline: "For high-volume vendors.",
    price: 7999,
    maxProducts: null,
    commission: 1,
    analytics: true,
    aiAssistant: true,
    aiDescriptions: true,
    features: ["Unlimited products", "AI descriptions and insights", "Priority support"],
  },
};

const FULFILLMENT_STATUSES = ["Processing", "Shipped", "Delivered"];

/*
  Creates what the subscription feature needs, once per server start.
  Safe to run on an existing database: nothing is dropped or changed.
*/
const readyByMode = {};
const ensureVendorSchema = () => {
  // the app can switch between "local" and "live" databases; prepare each one once
  const mode = (typeof database.getMode === "function" && database.getMode()) || "default";
  if (!readyByMode[mode]) {
    readyByMode[mode] = (async () => {
      // store details on vendors (also in UserTable.js; repeated here so it
      // works even if that model isn't run on startup)
      await database.query(`
        ALTER TABLE users
          ADD COLUMN IF NOT EXISTS store_name VARCHAR(60) DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS store_description VARCHAR(300) DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS store_city VARCHAR(60) DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS store_logo JSONB DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN DEFAULT false;
      `);
      await database.query(`
        CREATE TABLE IF NOT EXISTS vendor_subscriptions (
          id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
          vendor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          plan VARCHAR(20) NOT NULL,
          amount DECIMAL(10,2) NOT NULL DEFAULT 0,
          status VARCHAR(20) NOT NULL DEFAULT 'active',
          stripe_session_id TEXT UNIQUE,
          stripe_subscription_id TEXT,
          started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          expires_at TIMESTAMP,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
      // "stripe" = paid by the vendor, "admin" = given by an admin
      await database.query(`
        ALTER TABLE vendor_subscriptions
          ADD COLUMN IF NOT EXISTS source VARCHAR(20) DEFAULT 'stripe';
      `);
      // each vendor tracks shipping of their own items inside a shared order
      await database.query(`
        ALTER TABLE order_items
          ADD COLUMN IF NOT EXISTS fulfillment_status VARCHAR(20) DEFAULT 'Processing',
          ADD COLUMN IF NOT EXISTS commission_rate DECIMAL(5,2) DEFAULT NULL;
      `);
    })().catch((e) => {
      delete readyByMode[mode]; // retry on the next request
      throw e;
    });
  }
  return readyByMode[mode];
};

// Current plan of a vendor. No paid subscription (or expired) = Starter.
const getCurrentPlan = async (vendorId) => {
  await ensureVendorSchema();
  const r = await database.query(
    `SELECT * FROM vendor_subscriptions
     WHERE vendor_id = $1
       AND status IN ('active', 'cancelled')
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY started_at DESC
     LIMIT 1`,
    [vendorId],
  );
  const subscription = r.rows[0] || null;
  const planId = subscription && PLANS[subscription.plan] ? subscription.plan : "starter";
  return { planId, plan: PLANS[planId], subscription };
};

/*
  Route guard for paid features, e.g.
    router.post("/assistant/chat", isAuthenticated, authorizedRoles("Vendor"),
                requirePlanFeature("aiAssistant"), chatHandler);
  Features: "analytics", "aiAssistant"
*/
const requirePlanFeature = (feature) => async (req, res, next) => {
  try {
    const { plan } = await getCurrentPlan(req.user.id);
    if (plan[feature]) {
      req.vendorPlan = plan;
      return next();
    }
    return res.status(403).json({
      success: false,
      upgradeRequired: true,
      message: `This feature is not included in your ${plan.name} plan. Upgrade to Growth or Pro to unlock it.`,
    });
  } catch (e) {
    return next(e);
  }
};

/*
  Save each vendor's commission rate on the order items at the moment the order is placed,
  so later plan changes don't rewrite old earnings.
  Products listed by the Admin (Shop Mate's own) get 0.
  Old orders without a saved rate fall back to the vendor's current plan in reports.
*/
const stampCommissionRates = async (orderId) => {
  await ensureVendorSchema();
  const sellers = await database.query(
    `SELECT DISTINCT p.created_by AS seller_id, u.role
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN users u ON u.id = p.created_by
     WHERE oi.order_id = $1`,
    [orderId],
  );
  for (const s of sellers.rows) {
    const rate = s.role === "Vendor" ? (await getCurrentPlan(s.seller_id)).plan.commission : 0;
    await database.query(
      `UPDATE order_items oi SET commission_rate = $1
       FROM products p
       WHERE p.id = oi.product_id AND p.created_by = $2 AND oi.order_id = $3`,
      [rate, s.seller_id, orderId],
    );
  }
};

module.exports = {
  stampCommissionRates,
  PLANS,
  FULFILLMENT_STATUSES,
  ensureVendorSchema,
  getCurrentPlan,
  requirePlanFeature,
};