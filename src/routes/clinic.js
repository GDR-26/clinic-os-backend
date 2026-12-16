/**
 * FILE: src/routes/clinic.js
 * BASE PATH: /api/clinic
 */

const express = require("express");
const router = express.Router();
const { enforceClinicIsolation } = require("../middleware/clinic");
const { requireAdmin } = require("../middleware/role");
const clinicController = require("../controllers/clinicController");

router.use(enforceClinicIsolation);

// GET /api/clinic — Get current clinic info (any signed-in staff member)
router.get("/", clinicController.getClinic);

// PUT /api/clinic/settings — Update name, email, phone, address (admin only)
router.put("/settings", requireAdmin, clinicController.updateSettings);

module.exports = router;
