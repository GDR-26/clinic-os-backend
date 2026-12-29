/**
 * ============================================================
 * FILE: src/controllers/sheetImportController.js
 * PURPOSE: Multi-staff Part 2c. Admins copy the Google Sheet's bookings into Replyo.
 *   POST /api/clinic/appointments/import-sheet            admin: preview (nothing is written)
 *   POST /api/clinic/appointments/import-sheet {confirm:true}  admin: add them
 *
 * WHY THIS FILE EXISTS:
 * Bookings made before Part 2 are only in the Sheet. A preview first lets the admin see the
 * counts and any problems before anything is written. Logic: src/services/sheetImportService.js.
 *
 * HOW IT CONNECTS: routes in src/routes/clinic.js (verifyToken + enforceClinicIsolation +
 * requireAdmin, so req.clinicId = the admin's own business). The real run is audit-logged.
 * ============================================================
 */
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { isUuid } = require("../services/businessSettingsService");
const { getSheetImportService } = require("../services/sheetImportService");
const { inSupabase } = require("../config/bookingStore");

let running = false; // one import at a time on this server (a second click waits for the first)

const importSheet = async (req, res) => {
  if (!req.clinicId || !isUuid(String(req.clinicId))) return sendError(res, "Choose a business first.", 400);
  // After the switch the Sheet is only a copy of Replyo's bookings: nothing to bring over any more.
  if (inSupabase()) return sendError(res, "Replyo keeps all bookings itself now. The Google Sheet is only a spare copy.", 409);
  const clinicId = String(req.clinicId).toLowerCase();
  const confirm = Boolean(req.body && req.body.confirm === true);
  if (confirm && running) return sendError(res, "An import is already running. Please wait a moment.", 409);
  if (confirm) running = true;
  try {
    const service = getSheetImportService();
    const out = confirm ? await service.run(clinicId) : await service.preview(clinicId);
    if (out.notConfigured) return sendError(res, "This business has no Google Sheet connected.", 409);
    if (out.notSetUp) return sendError(res, "Set up your business hours in Settings first.", 409);
    if (out.tooMany) return sendError(res, "The Sheet has too many rows to copy in one go.", 413);
    if (confirm) {
      await createAuditLog({
        action: AUDIT_ACTIONS.APPOINTMENTS_IMPORTED,
        userId: req.user.id,
        clinicId,
        entityType: "appointment",
        entityId: null,
        details: { added: out.summary.added, to_add: out.summary.to_add, skipped: out.summary.skipped, matched: out.summary.sync.matched, messages: out.summary.sync.messages },
        ipAddress: getClientIp(req),
      });
    }
    return sendSuccess(res, confirm ? "Bookings copied." : "Preview", { confirmed: confirm, ...out.summary });
  } catch (error) {
    console.error("sheet import:", (error && (error.code || error.name)) || "unknown");
    return sendError(res, "Could not read the Google Sheet right now. Please try again.", 502);
  } finally {
    if (confirm) running = false;
  }
};

module.exports = { importSheet };
