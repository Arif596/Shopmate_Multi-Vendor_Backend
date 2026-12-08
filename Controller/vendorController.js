const database = require("../Database/db");
const catchAsyncError = require("../Middlewares/catchAsyncError");
const { ErrorHandler } = require("../Middlewares/errorMiddlewares");
const cloudinary = require("cloudinary").v2;
const {
  FULFILLMENT_STATUSES,
  ensureVendorSchema,
  getCurrentPlan,
} = require("../Utils/vendorPlan");

// run queries one after another (a single pg Client can't run them in parallel)
const runInOrder = async (tasks) => {
  const out = [];
  for (const t of tasks) out.push(await t());
  return out;
};
const { RANGES, buildAnalytics } = require("../Utils/salesAnalytics");
const generateText = require("../Utils/geminiText");

/*
  Assumed schema (change the names here if yours differ):
    products     -> id, name, description, price, category, stock, images (JSONB), created_by, created_at
    order_items  -> order_id, product_id, quantity, price
    orders       -> id, created_at, order_status (or status)
  The product's owner is products.created_by = vendor's users.id
*/

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_IMAGES = 5;
const MAX_MB = 5;
const LOW_STOCK = 5;
const CLOUD_FOLDER = "Ecommerce_Product_Images";

/* ------------------------- helpers ------------------------- */

const toArray = (f) => (!f ? [] : Array.isArray(f) ? f : [f]);

const parseImages = (images) => {
  if (Array.isArray(images)) return images;
  try {
    const parsed = JSON.parse(images || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const formatProduct = (p) => ({
  ...p,
  price: Number(p.price),
  stock: Number(p.stock),
  sold: Number(p.sold || 0),
  images: parseImages(p.images),
});

const validateProduct = (body) => {
  const name = String(body.name || "").trim();
  const category = String(body.category || "").trim();
  const description = String(body.description || "").trim();
  const price = Number(body.price);
  const stock = Number(body.stock);

  if (name.length < 3 || name.length > 120)
    return { error: "Name must be 3 to 120 characters" };
  if (!category || category.length > 50) return { error: "Choose a category" };
  if (!Number.isFinite(price) || price <= 0)
    return { error: "Price must be greater than 0" };
  if (body.stock === "" || !Number.isInteger(stock) || stock < 0)
    return { error: "Stock must be a whole number, 0 or more" };
  if (description.length < 20)
    return { error: "Description must be at least 20 characters" };

  return { data: { name, category, description, price, stock } };
};

const destroyImages = async (images) => {
  await Promise.all(
    images
      .filter((img) => img?.public_id)
      .map((img) =>
        cloudinary.uploader
          .destroy(img.public_id)
          .catch((e) => console.error("Cloudinary delete failed:", e.message)),
      ),
  );
};

// check every file first, then upload; if one upload fails, remove the ones already uploaded
const uploadImages = async (files) => {
  for (const file of files) {
    if (!file.mimetype?.startsWith("image/"))
      throw new ErrorHandler("Only image files are allowed", 400);
    if (file.size > MAX_MB * 1024 * 1024)
      throw new ErrorHandler(`Each image must be under ${MAX_MB} MB`, 400);
  }

  const uploaded = [];
  try {
    for (const file of files) {
      const r = await cloudinary.uploader.upload(file.tempFilePath, {
        folder: CLOUD_FOLDER,
        width: 1000,
        crop: "limit",
      });
      uploaded.push({ public_id: r.public_id, url: r.secure_url });
    }
    return uploaded;
  } catch (e) {
    await destroyImages(uploaded);
    throw new ErrorHandler("Image upload failed. Please try again.", 500);
  }
};

const getOwnedProduct = async (id, vendorId) => {
  const result = await database.query(
    "SELECT * FROM products WHERE id=$1 AND created_by=$2",
    [id, vendorId],
  );
  return result.rows[0];
};

// overall status of the vendor's part of an order
const combineStatus = (orderStatus, itemStatuses) => {
  if (String(orderStatus || "").toLowerCase().includes("cancel")) return "Cancelled";
  if (itemStatuses.includes("Processing")) return "Processing";
  if (itemStatuses.includes("Shipped")) return "Shipped";
  return "Delivered";
};

const groupOrders = (rows) => {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.id)) {
      map.set(r.id, {
        id: r.id,
        order_status: r.order_status ?? r.status ?? "Processing",
        created_at: r.created_at,
        items: [],
        total: 0,
      });
    }
    const order = map.get(r.id);
    const quantity = Number(r.quantity) || 0;
    const price = Number(r.item_price) || 0;
    order.items.push({
      product_id: r.product_id,
      name: r.product_name,
      quantity,
      price,
      status: r.fulfillment_status || "Processing",
      commission_rate: r.commission_rate === null || r.commission_rate === undefined ? null : Number(r.commission_rate),
      image: parseImages(r.product_images)[0]?.url || null,
    });
    order.total += quantity * price;
  }
  return [...map.values()].map((o) => ({
    ...o,
    status: combineStatus(
      o.order_status,
      o.items.map((i) => i.status),
    ),
  }));
};

// last N days of revenue, one entry per day (YYYY-MM-DD)
// local-date key (so days match Pakistan time, not UTC)
const dayKey = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const salesByDay = (orders, days = 30) => {
  const out = [];
  const index = new Map();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const key = dayKey(d);
    const entry = { date: key, revenue: 0, orders: 0 };
    index.set(key, entry);
    out.push(entry);
  }
  for (const o of orders) {
    if (!o.created_at) continue;
    const d = new Date(o.created_at);
    d.setHours(0, 0, 0, 0);
    const entry = index.get(dayKey(d));
    if (entry) {
      entry.revenue += o.total;
      entry.orders += 1;
    }
  }
  return out;
};

/* ----------------------- controllers ----------------------- */

// GET /vendor/dashboard -> stats + products + orders in one call
const getVendorDashboard = catchAsyncError(async (req, res) => {
  const vendorId = req.user.id;
  await ensureVendorSchema();
  const { plan, subscription } = await getCurrentPlan(vendorId);
  const susRes = await database.query("SELECT is_suspended FROM users WHERE id=$1", [vendorId]);
  const suspended = Boolean(susRes.rows[0]?.is_suspended);

  const [productsRes, itemsRes] = await runInOrder([
    () => database.query(
      `SELECT p.*, COALESCE(s.sold, 0) AS sold
       FROM products p
       LEFT JOIN (
         SELECT product_id, SUM(quantity) AS sold
         FROM order_items GROUP BY product_id
       ) s ON s.product_id = p.id
       WHERE p.created_by = $1
       ORDER BY p.created_at DESC`,
      [vendorId],
    ),
    () => database.query(
      `SELECT o.*, oi.product_id, oi.quantity, oi.price AS item_price,
              oi.fulfillment_status, oi.commission_rate,
              p.name AS product_name, p.images AS product_images
       FROM order_items oi
       JOIN products p ON p.id = oi.product_id
       JOIN orders o ON o.id = oi.order_id
       WHERE p.created_by = $1
       ORDER BY o.created_at DESC`,
      [vendorId],
    ),
  ]);

  const products = productsRes.rows.map(formatProduct);
  const orders = groupOrders(itemsRes.rows);
  const activeOrders = orders.filter(
    (o) => !String(o.status).toLowerCase().includes("cancel"),
  );

  const stats = {
    totalProducts: products.length,
    lowStock: products.filter((p) => p.stock > 0 && p.stock <= LOW_STOCK).length,
    outOfStock: products.filter((p) => p.stock === 0).length,
    totalOrders: orders.length,
    unitsSold: activeOrders.reduce(
      (s, o) => s + o.items.reduce((n, i) => n + i.quantity, 0),
      0,
    ),
    revenue: activeOrders.reduce((s, o) => s + o.total, 0),
  };
  stats.commissionRate = plan.commission;
  stats.commission =
    Math.round(
      activeOrders.reduce(
        (sum, o) =>
          sum +
          o.items.reduce(
            (s2, i) => s2 + (i.quantity * i.price * (i.commission_rate ?? plan.commission)) / 100,
            0,
          ),
        0,
      ) * 100,
    ) / 100;
  stats.netEarnings = Math.round((stats.revenue - stats.commission) * 100) / 100;

  // analytics are a Growth/Pro feature
  const analytics = plan.analytics
    ? {
        salesByDay: salesByDay(activeOrders, 30),
        topProducts: [...products]
          .filter((p) => p.sold > 0)
          .sort((a, b) => b.sold - a.sold)
          .slice(0, 5)
          .map((p) => ({
            id: p.id,
            name: p.name,
            sold: p.sold,
            image: p.images[0]?.url || null,
          })),
      }
    : null;

  res.status(200).json({
    success: true,
    stats,
    products,
    orders,
    analytics,
    suspended,
    plan: {
      ...plan,
      status: subscription?.status || "free",
      expires_at: subscription?.expires_at || null,
      used: products.length,
    },
  });
});

// POST /vendor/products
const createVendorProduct = catchAsyncError(async (req, res, next) => {
  const { error, data } = validateProduct(req.body);
  if (error) return next(new ErrorHandler(error, 400));

  const sus = await database.query("SELECT is_suspended FROM users WHERE id=$1", [req.user.id]);
  if (sus.rows[0]?.is_suspended) {
    return next(
      new ErrorHandler("Your store is suspended. Contact the Shop Mate team to reactivate it.", 403),
    );
  }

  const { plan } = await getCurrentPlan(req.user.id);
  if (plan.maxProducts !== null) {
    const count = await database.query(
      "SELECT COUNT(*)::int AS n FROM products WHERE created_by=$1",
      [req.user.id],
    );
    if (count.rows[0].n >= plan.maxProducts) {
      return next(
        new ErrorHandler(
          `Your ${plan.name} plan allows ${plan.maxProducts} products. Upgrade your plan to add more.`,
          403,
        ),
      );
    }
  }

  const files = toArray(req.files?.images);
  if (files.length === 0)
    return next(new ErrorHandler("Add at least one product image", 400));
  if (files.length > MAX_IMAGES)
    return next(new ErrorHandler(`You can upload up to ${MAX_IMAGES} images`, 400));

  const images = await uploadImages(files);

  try {
    const result = await database.query(
      `INSERT INTO products (name, description, price, category, stock, images, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        data.name,
        data.description,
        data.price,
        data.category,
        data.stock,
        JSON.stringify(images),
        req.user.id,
      ],
    );
    res.status(201).json({
      success: true,
      message: "Product created",
      product: formatProduct(result.rows[0]),
    });
  } catch (e) {
    await destroyImages(images); // don't leave orphan images on Cloudinary
    throw e;
  }
});

// PUT /vendor/products/:id
// body: product fields + keepImages (JSON array of public_ids to keep) + new files in "images"
const updateVendorProduct = catchAsyncError(async (req, res, next) => {
  const { id } = req.params;
  if (!uuidPattern.test(id)) return next(new ErrorHandler("Invalid ID", 400));

  const product = await getOwnedProduct(id, req.user.id);
  if (!product) return next(new ErrorHandler("Product not found", 404));

  const { error, data } = validateProduct(req.body);
  if (error) return next(new ErrorHandler(error, 400));

  const current = parseImages(product.images);
  let keepIds = current.map((img) => img.public_id);
  if (req.body.keepImages !== undefined) {
    try {
      const parsed = JSON.parse(req.body.keepImages);
      keepIds = Array.isArray(parsed) ? parsed : [];
    } catch {
      return next(new ErrorHandler("Invalid image list", 400));
    }
  }

  const kept = keepIds
    .map((pid) => current.find((img) => img.public_id === pid))
    .filter(Boolean);
  const removed = current.filter((img) => !keepIds.includes(img.public_id));
  const files = toArray(req.files?.images);

  // optional final order from the client: existing public_ids + "new:0", "new:1"...
  let order = null;
  if (req.body.imageOrder !== undefined) {
    try {
      const parsed = JSON.parse(req.body.imageOrder);
      if (Array.isArray(parsed)) order = parsed;
    } catch {
      order = null;
    }
  }

  if (kept.length + files.length === 0)
    return next(new ErrorHandler("Add at least one product image", 400));
  if (kept.length + files.length > MAX_IMAGES)
    return next(new ErrorHandler(`You can upload up to ${MAX_IMAGES} images`, 400));

  const uploaded = await uploadImages(files);
  let images = [...kept, ...uploaded];

  if (order) {
    const byToken = new Map([
      ...kept.map((img) => [img.public_id, img]),
      ...uploaded.map((img, i) => [`new:${i}`, img]),
    ]);
    const ordered = order.map((t) => byToken.get(t)).filter(Boolean);
    if (ordered.length === images.length) images = ordered; // ignore a bad order
  }

  let result;
  try {
    result = await database.query(
      `UPDATE products
       SET name=$1, description=$2, price=$3, category=$4, stock=$5, images=$6
       WHERE id=$7 AND created_by=$8
       RETURNING *`,
      [
        data.name,
        data.description,
        data.price,
        data.category,
        data.stock,
        JSON.stringify(images),
        id,
        req.user.id,
      ],
    );
  } catch (e) {
    await destroyImages(uploaded);
    throw e;
  }

  await destroyImages(removed); // only after the DB update succeeded

  res.status(200).json({
    success: true,
    message: "Product updated",
    product: formatProduct(result.rows[0]),
  });
});

// DELETE /vendor/products/:id
const deleteVendorProduct = catchAsyncError(async (req, res, next) => {
  const { id } = req.params;
  if (!uuidPattern.test(id)) return next(new ErrorHandler("Invalid ID", 400));

  const product = await getOwnedProduct(id, req.user.id);
  if (!product) return next(new ErrorHandler("Product not found", 404));

  try {
    await database.query("DELETE FROM products WHERE id=$1 AND created_by=$2", [
      id,
      req.user.id,
    ]);
  } catch (e) {
    if (e.code === "23503") {
      return next(
        new ErrorHandler(
          "This product is part of existing orders and can't be deleted. Set its stock to 0 instead.",
          400,
        ),
      );
    }
    throw e;
  }

  await destroyImages(parseImages(product.images));

  res.status(200).json({ success: true, message: "Product deleted" });
});

// PATCH /vendor/orders/:orderId/status  { status: "Processing" | "Shipped" | "Delivered" }
// updates only this vendor's items inside the order
const updateVendorOrderStatus = catchAsyncError(async (req, res, next) => {
  await ensureVendorSchema();
  const { orderId } = req.params;
  if (!uuidPattern.test(orderId)) return next(new ErrorHandler("Invalid ID", 400));

  const status = req.body?.status;
  if (!FULFILLMENT_STATUSES.includes(status))
    return next(new ErrorHandler("Status must be Processing, Shipped or Delivered", 400));

  const order = await database.query("SELECT * FROM orders WHERE id=$1", [orderId]);
  if (order.rows.length === 0) return next(new ErrorHandler("Order not found", 404));
  const current = order.rows[0].order_status ?? order.rows[0].status;
  if (String(current || "").toLowerCase().includes("cancel"))
    return next(new ErrorHandler("This order was cancelled", 400));

  const updated = await database.query(
    `UPDATE order_items oi
     SET fulfillment_status = $1
     FROM products p
     WHERE p.id = oi.product_id AND p.created_by = $2 AND oi.order_id = $3
     RETURNING oi.order_id`,
    [status, req.user.id, orderId],
  );
  if (updated.rowCount === 0) return next(new ErrorHandler("Order not found", 404));

  // when every item in the order (all vendors) has the same status, update the order too
  try {
    const all = await database.query(
      "SELECT DISTINCT COALESCE(fulfillment_status, 'Processing') AS s FROM order_items WHERE order_id=$1",
      [orderId],
    );
    if (all.rows.length === 1 && "order_status" in order.rows[0]) {
      await database.query("UPDATE orders SET order_status=$1 WHERE id=$2", [status, orderId]);
    }
  } catch (e) {
    console.error("Order status sync skipped:", e.message);
  }

  res.status(200).json({ success: true, message: `Order marked as ${status}` });
});

// GET /vendor/analytics?range=7d|30d|90d|12m&group=day|week|month   (Growth / Pro)
const getVendorAnalytics = catchAsyncError(async (req, res, next) => {
  await ensureVendorSchema();
  const { plan } = await getCurrentPlan(req.user.id);
  if (!plan.analytics) {
    return res.status(403).json({
      success: false,
      upgradeRequired: true,
      message: `Sales analytics is not included in your ${plan.name} plan. Upgrade to Growth or Pro.`,
    });
  }

  const range = RANGES[req.query.range] ? req.query.range : "30d";
  const days = RANGES[range].days;

  // current period + the previous one (for the % change)
  const rows = await database.query(
    `SELECT oi.order_id, o.created_at, oi.quantity, oi.price,
            oi.product_id, oi.fulfillment_status,
            p.name AS product_name, p.images AS product_images, p.category,
            o.order_status
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN orders o ON o.id = oi.order_id
     WHERE p.created_by = $1
       AND o.created_at >= NOW() - ($2::int * INTERVAL '1 day')`,
    [req.user.id, days * 2 + 1],
  );

  res.status(200).json({
    success: true,
    analytics: buildAnalytics(rows.rows, range, req.query.group),
  });
});

// POST /vendor/ai/description  { name, category, notes? }   (Growth / Pro)
const writeProductDescription = catchAsyncError(async (req, res, next) => {
  const name = String(req.body?.name || "").trim().slice(0, 120);
  const category = String(req.body?.category || "").trim().slice(0, 50);
  const notes = String(req.body?.notes || "").trim().slice(0, 500);
  if (name.length < 3) return next(new ErrorHandler("Enter the product name first", 400));

  const prompt = `You write product descriptions for Shop Mate, an online marketplace in Pakistan.
Write a description for this product.

Product name: ${name}
Category: ${category || "General"}
${notes ? `Seller's notes (use these facts, don't invent others): ${notes}` : ""}

Rules:
- 60 to 110 words, plain text, no markdown, no headings, no emojis.
- First sentence says what it is and who it's for.
- Then 3 short sentences about key features and benefits.
- End with what's in the box or care/warranty info ONLY if the notes mention it.
- Don't invent specs, prices, brand claims or warranty terms that aren't in the notes.
- Simple, clear English.`;

  try {
    let text = await generateText(prompt, { maxTokens: 300 });
    text = text.replace(/[*#_`]/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 2000);
    res.status(200).json({ success: true, description: text });
  } catch (e) {
    return next(new ErrorHandler(e.message, e.statusCode || 500));
  }
});

module.exports = {
  writeProductDescription,
  getVendorAnalytics,
  updateVendorOrderStatus,
  getVendorDashboard,
  createVendorProduct,
  updateVendorProduct,
  deleteVendorProduct,
};