/*
  Pure functions that turn a vendor's order-item rows into analytics.
  No database here, so it is easy to test.

  Each row: { order_id, created_at, quantity, price, product_id, product_name,
              product_images, category, order_status, fulfillment_status }
*/

const RANGES = {
  "7d": { days: 7, groups: ["day"], defaultGroup: "day" },
  "30d": { days: 30, groups: ["day", "week"], defaultGroup: "day" },
  "90d": { days: 90, groups: ["day", "week", "month"], defaultGroup: "week" },
  "12m": { days: 365, groups: ["week", "month"], defaultGroup: "month" },
};

const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const startOfDay = (d) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

// Monday of that week
const startOfWeek = (d) => {
  const x = startOfDay(d);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
};

const startOfMonth = (d) => new Date(d.getFullYear(), d.getMonth(), 1);

const bucketStart = (d, group) =>
  group === "month" ? startOfMonth(d) : group === "week" ? startOfWeek(d) : startOfDay(d);

const nextBucket = (d, group) => {
  const x = new Date(d);
  if (group === "month") x.setMonth(x.getMonth() + 1);
  else x.setDate(x.getDate() + (group === "week" ? 7 : 1));
  return x;
};

const parseImages = (images) => {
  if (Array.isArray(images)) return images;
  try {
    const p = JSON.parse(images || "[]");
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
};

const isCancelled = (s) => String(s || "").toLowerCase().includes("cancel");

const combineStatus = (orderStatus, itemStatuses) => {
  if (isCancelled(orderStatus)) return "Cancelled";
  if (itemStatuses.includes("Processing")) return "Processing";
  if (itemStatuses.includes("Shipped")) return "Shipped";
  return "Delivered";
};

const pctChange = (now, before) => {
  if (!before) return now ? null : 0; // null = "new" (no previous data)
  return Math.round(((now - before) / before) * 1000) / 10;
};

const summarize = (rows) => {
  const orders = new Set();
  let revenue = 0;
  let units = 0;
  for (const r of rows) {
    if (isCancelled(r.order_status)) continue;
    const q = Number(r.quantity) || 0;
    revenue += q * (Number(r.price) || 0);
    units += q;
    orders.add(r.order_id);
  }
  const orderCount = orders.size;
  return {
    revenue: Math.round(revenue * 100) / 100,
    orders: orderCount,
    units,
    avgOrderValue: orderCount ? Math.round((revenue / orderCount) * 100) / 100 : 0,
  };
};

/**
 * @param rows   order-item rows from (now - 2 * range) until now
 * @param range  "7d" | "30d" | "90d" | "12m"
 * @param group  "day" | "week" | "month" (falls back to the range default)
 * @param now    Date (for tests)
 */
const buildAnalytics = (rows, range = "30d", group, now = new Date()) => {
  const cfg = RANGES[range] || RANGES["30d"];
  const grp = cfg.groups.includes(group) ? group : cfg.defaultGroup;
  const rangeKey = RANGES[range] ? range : "30d";

  const end = now;
  const start = startOfDay(new Date(end.getTime() - (cfg.days - 1) * 86400000));
  const prevStart = new Date(start.getTime() - cfg.days * 86400000);

  const current = [];
  const previous = [];
  for (const r of rows) {
    const t = new Date(r.created_at);
    if (t >= start && t <= end) current.push(r);
    else if (t >= prevStart && t < start) previous.push(r);
  }

  // time series: every bucket from start to now, even empty ones
  const series = [];
  const byKey = new Map();
  for (let b = bucketStart(start, grp); b <= end; b = nextBucket(b, grp)) {
    const entry = { key: dayKey(b), start: dayKey(b), revenue: 0, orders: 0, units: 0, _orders: new Set() };
    series.push(entry);
    byKey.set(entry.key, entry);
  }
  for (const r of current) {
    if (isCancelled(r.order_status)) continue;
    const entry = byKey.get(dayKey(bucketStart(new Date(r.created_at), grp)));
    if (!entry) continue;
    const q = Number(r.quantity) || 0;
    entry.revenue += q * (Number(r.price) || 0);
    entry.units += q;
    entry._orders.add(r.order_id);
  }
  for (const e of series) {
    e.orders = e._orders.size;
    e.revenue = Math.round(e.revenue * 100) / 100;
    delete e._orders;
  }

  // KPIs vs the previous period of the same length
  const now_ = summarize(current);
  const before = summarize(previous);
  const kpis = {};
  for (const k of Object.keys(now_)) {
    kpis[k] = { value: now_[k], previous: before[k], change: pctChange(now_[k], before[k]) };
  }

  // categories and products (current period, not cancelled)
  const cats = new Map();
  const prods = new Map();
  for (const r of current) {
    if (isCancelled(r.order_status)) continue;
    const q = Number(r.quantity) || 0;
    const amount = q * (Number(r.price) || 0);
    const c = r.category || "Other";
    cats.set(c, (cats.get(c) || 0) + amount);
    if (!prods.has(r.product_id)) {
      prods.set(r.product_id, {
        id: r.product_id,
        name: r.product_name,
        image: parseImages(r.product_images)[0]?.url || null,
        units: 0,
        revenue: 0,
      });
    }
    const p = prods.get(r.product_id);
    p.units += q;
    p.revenue += amount;
  }
  const categories = [...cats.entries()]
    .map(([name, revenue]) => ({ name, revenue: Math.round(revenue * 100) / 100 }))
    .sort((a, b) => b.revenue - a.revenue);
  const topProducts = [...prods.values()]
    .map((p) => ({ ...p, revenue: Math.round(p.revenue * 100) / 100 }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 8);

  // order status of the vendor's part of each order
  const orderItems = new Map();
  for (const r of current) {
    if (!orderItems.has(r.order_id)) orderItems.set(r.order_id, { status: r.order_status, items: [] });
    orderItems.get(r.order_id).items.push(r.fulfillment_status || "Processing");
  }
  const statusBreakdown = { Processing: 0, Shipped: 0, Delivered: 0, Cancelled: 0 };
  for (const o of orderItems.values()) statusBreakdown[combineStatus(o.status, o.items)] += 1;

  return {
    range: rangeKey,
    group: grp,
    groups: cfg.groups,
    from: dayKey(start),
    to: dayKey(end),
    series,
    kpis,
    categories,
    topProducts,
    statusBreakdown,
  };
};

module.exports = { RANGES, buildAnalytics };