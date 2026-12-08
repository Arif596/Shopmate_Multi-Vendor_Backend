/*
  Demo orders for the vendor analytics charts.

  Add demo orders (run from the backend folder):
    node scripts/seedDemoOrders.js arifjamal11@gmail.com
    node scripts/seedDemoOrders.js arifjamal11@gmail.com --orders 60 --days 120

  Remove ALL demo orders again:
    node scripts/seedDemoOrders.js --remove

  How it stays separate from real data:
    every demo order belongs to one special buyer account (demo.buyer@shopmate.demo).
    --remove deletes that account, and its demo orders go with it (ON DELETE CASCADE).
    Real customers' orders are never touched.
*/

const fs = require("fs");
const path = require("path");

// load env the same way your server does (.env or config/config.env)
const dotenv = require("dotenv");
for (const f of [".env", "config/config.env", "config.env"]) {
  const p = path.join(__dirname, "..", f);
  if (fs.existsSync(p)) dotenv.config({ path: p });
}

const database = require("../Database/db");
const { ensureVendorSchema, stampCommissionRates } = require("../Utils/vendorPlan");

const DEMO_EMAIL = "demo.buyer@shopmate.demo";

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def;
};
const REMOVE = args.includes("--remove");
const VENDOR_EMAIL = args.find((a) => a.includes("@"));
const ORDERS = flag("--orders", 45);
const DAYS = flag("--days", 90);

const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = (arr) => arr[rand(0, arr.length - 1)];

// works with both pg.Client and pg.Pool exports
const connect = async () => {
  if (typeof database.connect !== "function") return;
  try {
    const c = await database.connect();
    if (c && typeof c.release === "function") c.release(); // Pool
  } catch (e) {
    if (!/already/i.test(e.message)) throw e; // Client already connected is fine
  }
};

const removeDemo = async () => {
  const r = await database.query("DELETE FROM users WHERE email=$1 RETURNING id", [DEMO_EMAIL]);
  console.log(
    r.rowCount ? "✅ Demo buyer and all demo orders removed." : "Nothing to remove (no demo orders found).",
  );
};

const getDemoBuyer = async () => {
  const found = await database.query("SELECT id FROM users WHERE email=$1", [DEMO_EMAIL]);
  if (found.rows.length) return found.rows[0].id;
  // password is not a valid bcrypt hash, so nobody can log in as this account
  const created = await database.query(
    `INSERT INTO users (name, email, password, role) VALUES ('Demo Buyer', $1, '!demo-account-no-login', 'User')
     RETURNING id`,
    [DEMO_EMAIL],
  );
  return created.rows[0].id;
};

const statusFor = (daysAgo) => {
  if (Math.random() < 0.07) return "Cancelled";
  if (daysAgo > 10) return Math.random() < 0.9 ? "Delivered" : "Shipped";
  if (daysAgo > 3) return pick(["Shipped", "Delivered", "Shipped"]);
  return pick(["Processing", "Processing", "Shipped"]);
};

const seed = async () => {
  if (!VENDOR_EMAIL) {
    console.log("Usage: node scripts/seedDemoOrders.js <vendor-email> [--orders 45] [--days 90]");
    console.log("       node scripts/seedDemoOrders.js --remove");
    return;
  }

  const vendor = await database.query(
    "SELECT id, name, role FROM users WHERE LOWER(email)=LOWER($1)",
    [VENDOR_EMAIL],
  );
  if (!vendor.rows.length) throw new Error(`No user found with email ${VENDOR_EMAIL}`);
  if (vendor.rows[0].role !== "Vendor") throw new Error(`${VENDOR_EMAIL} is not a Vendor`);

  const products = await database.query(
    "SELECT id, name, price, images FROM products WHERE created_by=$1",
    [vendor.rows[0].id],
  );
  if (!products.rows.length) throw new Error("This vendor has no products yet. Add a product first.");

  await ensureVendorSchema();
  const buyerId = await getDemoBuyer();

  let made = 0;
  let revenue = 0;
  for (let n = 0; n < ORDERS; n++) {
    // more orders in recent days, like a growing shop
    const daysAgo = Math.floor(Math.pow(Math.random(), 1.6) * DAYS);
    const createdAt = new Date(Date.now() - daysAgo * 86400000 - rand(0, 20) * 3600000 - 60000);
    const status = statusFor(daysAgo);

    const items = [];
    const count = Math.min(rand(1, 2), products.rows.length);
    const shuffled = [...products.rows].sort(() => Math.random() - 0.5).slice(0, count);
    for (const p of shuffled) {
      const imgs = Array.isArray(p.images) ? p.images : JSON.parse(p.images || "[]");
      items.push({
        product_id: p.id,
        quantity: rand(1, 3),
        price: Number(p.price),
        image: imgs[0]?.url || "",
        title: p.name,
      });
    }
    const subtotal = items.reduce((s, i) => s + i.quantity * i.price, 0);
    const tax = Math.round(subtotal * 0.05 * 100) / 100;
    const shipping = subtotal > 5000 ? 0 : 250;

    const order = await database.query(
      `INSERT INTO orders (buyer_id, total_price, tax_price, shipping_price, order_status, paid_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
      [buyerId, subtotal + tax + shipping, tax, shipping, status, createdAt],
    );

    for (const it of items) {
      await database.query(
        `INSERT INTO order_items (order_id, product_id, quantity, price, image, title, created_at, fulfillment_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          order.rows[0].id,
          it.product_id,
          it.quantity,
          it.price,
          it.image,
          it.title,
          createdAt,
          status === "Cancelled" ? "Processing" : status,
        ],
      );
    }
    await stampCommissionRates(order.rows[0].id); // same as a real order
    made++;
    if (status !== "Cancelled") revenue += subtotal;
  }

  console.log(
    `✅ Added ${made} demo orders over the last ${DAYS} days for ${vendor.rows[0].name} ` +
      `(about Rs ${Math.round(revenue).toLocaleString("en-PK")} in sales).`,
  );
  console.log("   Open Vendor → Analytics to see the charts.");
  console.log("   Remove later with: node scripts/seedDemoOrders.js --remove");
};

(async () => {
  try {
    await connect();
    if (REMOVE) await removeDemo();
    else await seed();
  } catch (e) {
    console.error("❌", e.message);
    process.exitCode = 1;
  } finally {
    if (typeof database.end === "function") await database.end().catch(() => {});
  }
})();