const express = require("express");
const {
  getPlatformEarnings,
  setVendorPlan,
  setVendorSuspended,
  getProductSellers,
} = require("../Controller/adminMarketController");
const {
  isAuthenticated,
  authorizedRoles,
} = require("../Middlewares/AuthMiddleware");

const router = express.Router();
const adminOnly = [isAuthenticated, authorizedRoles("Admin")];

router.get("/earnings", ...adminOnly, getPlatformEarnings);
router.patch("/vendors/:id/plan", ...adminOnly, setVendorPlan);
router.patch("/vendors/:id/suspend", ...adminOnly, setVendorSuspended);
router.get("/product-sellers", ...adminOnly, getProductSellers);

module.exports = router;

/*
  In app.js:
    const adminMarketRoutes = require("./Routes/adminMarketRoutes");
    app.use("/api/v1/admin-market", adminMarketRoutes);
*/