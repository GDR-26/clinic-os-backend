/**
 * FILE: src/routes/clinic.js
 * BASE PATH: /api/clinic
 */

const express = require("express");
const router = express.Router();
const { enforceClinicIsolation } = require("../middleware/clinic");
const { requireAdmin } = require("../middleware/role");
const clinicController = require("../controllers/clinicController");
const businessSettingsController = require("../controllers/businessSettingsController");
const catalogController = require("../controllers/catalogController");
const teamController = require("../controllers/teamController");
const bookingCheckController = require("../controllers/bookingCheckController");
const sheetImportController = require("../controllers/sheetImportController");

router.use(enforceClinicIsolation);

// GET /api/clinic — Get current clinic info (any signed-in staff member)
router.get("/", clinicController.getClinic);

// PUT /api/clinic/settings — Update name, email, phone, address (admin only)
router.put("/settings", requireAdmin, clinicController.updateSettings);

// Business setup: profile, hours, AI receptionist texts, booking rules (view: any staff, edit: admin)
router.get("/business-settings", businessSettingsController.getSettings);
router.put("/business-settings", requireAdmin, businessSettingsController.updateSettings);

// Closed dates (holidays). Delete only matches a date of the caller's own business.
router.get("/closed-dates", businessSettingsController.listClosedDates);
router.post("/closed-dates", requireAdmin, businessSettingsController.addClosedDate);
router.delete("/closed-dates/:id", requireAdmin, businessSettingsController.deleteClosedDate);

// Services and prices (view: any staff, change: admin). Every query is limited to the caller's own business.
router.get("/services", catalogController.listServices);
router.post("/services", requireAdmin, catalogController.addService);
router.put("/services/:id", requireAdmin, catalogController.updateService);
router.delete("/services/:id", requireAdmin, catalogController.deleteService);
router.put("/services/:id/offer", requireAdmin, catalogController.setOffer);
router.delete("/services/:id/offer", requireAdmin, catalogController.removeOffer);

// Team members (multi-staff Part 1): who takes bookings, their hours, days off and services
router.get("/team", teamController.listTeam);
router.post("/team", requireAdmin, teamController.addMember);
router.put("/team/:id", requireAdmin, teamController.updateMember);
router.delete("/team/:id", requireAdmin, teamController.deleteMember);
router.post("/team/:id/time-off", requireAdmin, teamController.addTimeOff);
router.delete("/team/:id/time-off/:offId", requireAdmin, teamController.deleteTimeOff);

// Bookings to check (multi-staff Part 2): bookings whose n8n outcome was unknown. Admins only:
// only an admin's answer can free a time whose outcome was uncertain.
router.get("/bookings-to-check", requireAdmin, bookingCheckController.listToCheck);
router.post("/bookings-to-check/:id/resolve", requireAdmin, bookingCheckController.resolve);
router.post("/appointments/import-sheet", requireAdmin, sheetImportController.importSheet);

module.exports = router;
