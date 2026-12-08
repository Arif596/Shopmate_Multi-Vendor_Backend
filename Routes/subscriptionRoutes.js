const express = require("express");
const {
  getPlans,
  getMySubscription,
  createCheckout,
  verifyCheckout,
  cancelSubscription,
  adminListSubscriptions,
} = require("../Controller/subscriptionController");
const {
  isAuthenticated,
  authorizedRoles,
} = require("../Middlewares/AuthMiddleware");

const router = express.Router();
const vendorOnly = [isAuthenticated, authorizedRoles("Vendor")];

router.get("/plans", getPlans); // public

router.get("/me", ...vendorOnly, getMySubscription);
router.post("/checkout", ...vendorOnly, createCheckout);
router.post("/verify", ...vendorOnly, verifyCheckout);
router.post("/cancel", ...vendorOnly, cancelSubscription);

router.get("/admin/all", isAuthenticated, authorizedRoles("Admin"), adminListSubscriptions);

module.exports = router;

/*
  In app.js:
    const subscriptionRoutes = require("./Routes/subscriptionRoutes");
    app.use("/api/v1/subscription", subscriptionRoutes);
*/