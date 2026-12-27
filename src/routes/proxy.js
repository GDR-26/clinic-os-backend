/**
 * ============================================================
 * FILE: src/routes/proxy.js
 * PURPOSE: Routes for n8n webhook proxy
 * BASE PATH: /api/proxy
 *
 * TWO TYPES OF ROUTES:
 *
 * PUBLIC (no login needed):
 * → Used by patients on appointments form
 * → Anyone can access
 * → Rate limited to prevent abuse
 *
 * PROTECTED (login required):
 * → Used by staff on dashboard
 * → Requires valid JWT token
 * → Role-based permissions
 * ============================================================
 */

const express = require("express");
const router = express.Router();
const proxyController = require("../controllers/proxyController");
const staffBookingController = require("../controllers/staffBookingController");
const { verifyToken } = require("../middleware/auth");
const { requirePermission } = require("../middleware/role");
const { bookingRateLimiter } = require("../config/rateLimit");
const { publicClinic } = require("../middleware/publicClinic");
const { staffClinic } = require("../middleware/staffClinic");

// Clinic context (Batch 3):
// - Public routes: the clinic is ALWAYS the configured N8N_CLINIC_ID, checked
//   to exist and be active. Browser-supplied clinic IDs are ignored.
// - Staff routes: the clinic is the logged-in user's own clinic (super admin:
//   explicit ?clinicId=), and must be the configured, active clinic.
const forPublicClinic = publicClinic();
const forStaffClinic = staffClinic();

// ─────────────────────────────────────────
// PUBLIC ROUTES — No login required
// Used by patients on appointments form
// ─────────────────────────────────────────

// GET /api/proxy/slots?date=YYYY-MM-DD
router.get("/slots", forPublicClinic, proxyController.getSlots);

// GET /api/proxy/booking-info — opening hours, closed days, service names for the form (Settings Batch C)
router.get("/booking-info", forPublicClinic, proxyController.getBookingInfo);

// POST /api/proxy/book
router.post("/book", bookingRateLimiter, forPublicClinic, proxyController.bookAppointment);

// POST /api/proxy/find
router.post("/find", forPublicClinic, proxyController.findAppointment);

// POST /api/proxy/reschedule
router.post("/reschedule", forPublicClinic, proxyController.rescheduleAppointment);

// POST /api/proxy/cancel
router.post("/cancel", bookingRateLimiter, forPublicClinic, proxyController.cancelAppointment);

// ─────────────────────────────────────────
// PROTECTED ROUTES — Login required
// Used by staff on dashboard
// ─────────────────────────────────────────

// POST /api/proxy/attendance
// Mark appointment attended/not_attended
// Can cancel or reschedule appointments
router.post(
  "/attendance",
  verifyToken,
  requirePermission("MARK_ATTENDANCE"),
  forStaffClinic,
  proxyController.markAttendance
);

router.post(
  "/staff-cancel",
  verifyToken,
  requirePermission("CANCEL_APPOINTMENT"),
  forStaffClinic,
  proxyController.cancelAppointment
);

router.post(
  "/staff-reschedule",
  verifyToken,
  requirePermission("RESCHEDULE_APPOINTMENT"),
  forStaffClinic,
  proxyController.rescheduleAppointment
);

// Free times for moving one booking: same person, same length
router.post(
  "/staff-move-times",
  verifyToken,
  requirePermission("RESCHEDULE_APPOINTMENT"),
  forStaffClinic,
  staffBookingController.moveTimes
);

// Make a visit longer or shorter (the start and the customer's messages stay as they are)
router.post(
  "/staff-length",
  verifyToken,
  requirePermission("RESCHEDULE_APPOINTMENT"),
  forStaffClinic,
  staffBookingController.changeLength
);

module.exports = router;

