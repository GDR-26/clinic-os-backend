/**
 * ============================================================
 * FILE: src/controllers/bookingCheckController.js
 * PURPOSE: Multi-staff Part 2. "Bookings to check" for admins.
 *   GET  /api/clinic/bookings-to-check                 admin: bookings whose n8n outcome is unknown
 *   POST /api/clinic/bookings-to-check/:id/resolve     admin: { answer, booking_code? }
 *        answers: new booking  -> made | not_made
 *                 reschedule   -> new_time | old_time
 *                 cancel       -> cancelled | still_booked
 *
 * WHY THIS FILE EXISTS:
 * When n8n doesn't answer, the backend never frees the time on a guess (it may have worked). The
 * checker settles what it can from the Sheet; the rest waits here for an admin, who looks at Google
 * Calendar and answers. Every answer is audit-logged.
 *
 * HOW IT CONNECTS: routes in src/routes/clinic.js (verifyToken + enforceClinicIsolation + requireAdmin,
 * so req.clinicId = the admin's own business). Logic: src/services/appointmentService.js.
 * ============================================================
 */
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { isUuid } = require("../services/businessSettingsService");
const { getAppointmentService } = require("../services/appointmentService");

const businessId = (req, res) => {
  if (!req.clinicId || !isUuid(String(req.clinicId))) { sendError(res, "Choose a business first.", 400); return null; }
  return String(req.clinicId).toLowerCase();
};
const fail = (res, where, error) => {
  console.error(`booking check ${where}:`, (error && (error.code || error.name)) || "unknown");
  return sendError(res, "Something went wrong. Please try again.", 500);
};

const listToCheck = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const items = await getAppointmentService().listToCheck(clinicId);
    return sendSuccess(res, "Bookings to check", { items, total: items.length });
  } catch (error) {
    return fail(res, "list", error);
  }
};

const resolve = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  if (!isUuid(String(req.params.id || ""))) return sendError(res, "Booking not found.", 404);
  const answer = req.body && typeof req.body.answer === "string" ? req.body.answer : "";
  try {
    const out = await getAppointmentService().resolve({
      clinicId, id: String(req.params.id).toLowerCase(), answer, bookingCode: req.body ? req.body.booking_code : undefined,
    });
    if (out.error) return sendError(res, out.error, out.status || 400);
    await createAuditLog({
      action: AUDIT_ACTIONS.APPOINTMENT_CHECK_RESOLVED,
      userId: req.user.id,
      clinicId,
      entityType: "appointment",
      entityId: out.row.booking_code || out.row.id,
      details: { answer, reason: out.row.check_reason },
      ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "Saved.", { id: out.row.id, answer });
  } catch (error) {
    return fail(res, "resolve", error);
  }
};

module.exports = { listToCheck, resolve };
