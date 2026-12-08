const express = require("express");
const {
  getStores,
  getStoreById,
  updateMyStore,
} = require("../Controller/storeController");
const {
  isAuthenticated,
  authorizedRoles,
} = require("../Middlewares/AuthMiddleware");

const router = express.Router();

// public
router.get("/", getStores);

// vendor only ("/me" must stay above "/:vendorId")
router.put("/me", isAuthenticated, authorizedRoles("Vendor"), updateMyStore);

// public
router.get("/:vendorId", getStoreById);

module.exports = router;

/*
  In app.js:
    const storeRoutes = require("./Routes/storeRoutes");
    app.use("/api/v1/stores", storeRoutes);
*/