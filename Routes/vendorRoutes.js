const express = require("express");
const {
  getVendorDashboard,
  createVendorProduct,
  updateVendorProduct,
  deleteVendorProduct,
  updateVendorOrderStatus,
  getVendorAnalytics,
  writeProductDescription,
} = require("../Controller/vendorController");

// use the same middleware names your other route files use
const {
  isAuthenticated,
  authorizedRoles,
} = require("../Middlewares/AuthMiddleware");

const { requirePlanFeature } = require("../Utils/vendorPlan");

const router = express.Router();

// middleware is added per route (not router.use) so it never blocks
// other routers mounted on the same /vendor path (e.g. vendor requests)
const vendorOnly = [isAuthenticated, authorizedRoles("Vendor")];

router.get("/dashboard", ...vendorOnly, getVendorDashboard);
router.post("/products", ...vendorOnly, createVendorProduct);
router.put("/products/:id", ...vendorOnly, updateVendorProduct);
router.delete("/products/:id", ...vendorOnly, deleteVendorProduct);
router.patch("/orders/:orderId/status", ...vendorOnly, updateVendorOrderStatus);
router.get("/analytics", ...vendorOnly, getVendorAnalytics);
router.post(
  "/ai/description",
  ...vendorOnly,
  requirePlanFeature("aiDescriptions"),
  writeProductDescription,
);

module.exports = router;

/*
  In app.js:
    const vendorRoutes = require("./Routes/vendorRoutes");
    app.use("/api/v1/vendor", vendorRoutes);
*/