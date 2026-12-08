const database = require("../Database/db");
const catchAsyncError = require("../Middlewares/catchAsyncError");
const { ErrorHandler } = require("../Middlewares/errorMiddlewares");
const cloudinary = require("cloudinary").v2;
const { ensureVendorSchema } = require("../Utils/vendorPlan");

// run queries one after another (a single pg Client can't run them in parallel)
const runInOrder = async (tasks) => {
  const out = [];
  for (const t of tasks) out.push(await t());
  return out;
};

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PAGE_SIZE = 24;

// shared SELECT for a store card (public info only — never email/password)
const STORE_SELECT = `
  SELECT
    u.id,
    COALESCE(NULLIF(u.store_name, ''), u.name) AS shop_name,
    u.store_description AS description,
    u.store_city AS city,
    u.store_logo AS logo,
    u.avatar,
    u.created_at,
    COUNT(p.id)::int AS products,
    COALESCE(ROUND(AVG(NULLIF(p.ratings, 0)), 1), 0)::float AS rating,
    (
      SELECT COUNT(*)::int FROM reviews r
      JOIN products p2 ON p2.id = r.product_id
      WHERE p2.created_by = u.id
    ) AS reviews,
    MODE() WITHIN GROUP (ORDER BY p.category) AS category
  FROM users u
  LEFT JOIN products p ON p.created_by = u.id
`;

/* ============ PUBLIC: list all stores ============ */
// GET /stores?search=&limit=
const getStores = catchAsyncError(async (req, res) => {
  await ensureVendorSchema();
  const search = String(req.query.search || "").trim();
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);

  const values = [];
  let where = "WHERE u.role = 'Vendor' AND u.is_suspended IS NOT TRUE";
  if (search) {
    values.push(`%${search}%`);
    where += ` AND (u.store_name ILIKE $1 OR u.name ILIKE $1 OR u.store_city ILIKE $1)`;
  }
  values.push(limit);

  const result = await database.query(
    `${STORE_SELECT}
     ${where}
     GROUP BY u.id
     HAVING COUNT(p.id) > 0
     ORDER BY rating DESC, products DESC, u.created_at ASC
     LIMIT $${values.length}`,
    values,
  );

  res.status(200).json({ success: true, stores: result.rows });
});

/* ============ PUBLIC: one store + its products ============ */
// GET /stores/:vendorId?search=&category=&sort=newest|price_asc|price_desc|rating&page=
const getStoreById = catchAsyncError(async (req, res, next) => {
  await ensureVendorSchema();
  const { vendorId } = req.params;
  if (!uuidPattern.test(vendorId))
    return next(new ErrorHandler("Store not found", 404));

  const storeRes = await database.query(
    `${STORE_SELECT}
     WHERE u.id = $1 AND u.role = 'Vendor' AND u.is_suspended IS NOT TRUE
     GROUP BY u.id`,
    [vendorId],
  );
  if (storeRes.rows.length === 0)
    return next(new ErrorHandler("Store not found", 404));

  const search = String(req.query.search || "").trim();
  const category = String(req.query.category || "").trim();
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const sorts = {
    newest: "p.created_at DESC",
    price_asc: "p.price ASC",
    price_desc: "p.price DESC",
    rating: "p.ratings DESC, p.created_at DESC",
  };
  const orderBy = sorts[req.query.sort] || sorts.newest;

  const values = [vendorId];
  const conditions = ["p.created_by = $1"];
  if (category && category !== "All") {
    values.push(category);
    conditions.push(`p.category = $${values.length}`);
  }
  if (search) {
    values.push(`%${search}%`);
    conditions.push(
      `(p.name ILIKE $${values.length} OR p.description ILIKE $${values.length})`,
    );
  }
  const where = `WHERE ${conditions.join(" AND ")}`;

  const [countRes, productsRes, categoriesRes] = await runInOrder([
    () => database.query(`SELECT COUNT(*)::int AS total FROM products p ${where}`, values),
    () => database.query(
      `SELECT p.*, COUNT(r.id)::int AS review_count
       FROM products p
       LEFT JOIN reviews r ON r.product_id = p.id
       ${where}
       GROUP BY p.id
       ORDER BY ${orderBy}
       LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      values,
    ),
    () => database.query(
      `SELECT DISTINCT category FROM products WHERE created_by = $1 ORDER BY category`,
      [vendorId],
    ),
  ]);

  const total = countRes.rows[0].total;

  res.status(200).json({
    success: true,
    store: storeRes.rows[0],
    products: productsRes.rows,
    categories: categoriesRes.rows.map((r) => r.category),
    total,
    page,
    totalPages: Math.max(Math.ceil(total / PAGE_SIZE), 1),
  });
});

/* ============ VENDOR: update own store settings ============ */
// PUT /stores/me  (multipart: store_name, store_city, store_description, logo?)
const updateMyStore = catchAsyncError(async (req, res, next) => {
  await ensureVendorSchema();
  const storeName = String(req.body.store_name || "").trim();
  const city = String(req.body.store_city || "").trim();
  const description = String(req.body.store_description || "").trim();

  if (storeName.length < 3 || storeName.length > 60)
    return next(new ErrorHandler("Store name must be 3 to 60 characters", 400));
  if (city.length > 60)
    return next(new ErrorHandler("City must be under 60 characters", 400));
  if (description.length > 300)
    return next(new ErrorHandler("Description must be under 300 characters", 400));

  const taken = await database.query(
    "SELECT id FROM users WHERE LOWER(store_name) = LOWER($1) AND id <> $2",
    [storeName, req.user.id],
  );
  if (taken.rows.length > 0)
    return next(new ErrorHandler("This store name is already taken", 400));

  let logo = req.user.store_logo || null;
  const file = req.files?.logo;
  if (file) {
    if (Array.isArray(file))
      return next(new ErrorHandler("Upload a single logo image", 400));
    if (!file.mimetype?.startsWith("image/"))
      return next(new ErrorHandler("Logo must be an image", 400));
    if (file.size > 2 * 1024 * 1024)
      return next(new ErrorHandler("Logo must be under 2 MB", 400));

    const up = await cloudinary.uploader.upload(file.tempFilePath, {
      folder: "Ecommerce_Store_Logos",
      width: 300,
      height: 300,
      crop: "fill",
    });
    if (logo?.public_id) {
      cloudinary.uploader
        .destroy(logo.public_id)
        .catch((e) => console.error("Old logo delete failed:", e.message));
    }
    logo = { public_id: up.public_id, url: up.secure_url };
  }

  const result = await database.query(
    `UPDATE users
     SET store_name=$1, store_city=$2, store_description=$3, store_logo=$4
     WHERE id=$5
     RETURNING id, store_name, store_city, store_description, store_logo`,
    [storeName, city || null, description || null, logo, req.user.id],
  );

  res.status(200).json({
    success: true,
    message: "Store updated",
    store: result.rows[0],
  });
});

module.exports = { getStores, getStoreById, updateMyStore };