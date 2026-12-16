/**
 * ============================================================
 * FILE: src/controllers/clinicController.js
 * PURPOSE: Handlers for GET /api/clinic and PUT /api/clinic/settings.
 *
 * WHY THIS FILE EXISTS:
 * These used to be written inside src/routes/clinic.js. Moving them here lets the tests
 * call them directly, and keeps the checks in clinicSettingsService.js.
 *
 * HOW IT CONNECTS:
 * Routes: src/routes/clinic.js (verifyToken + enforceClinicIsolation run first, so
 * req.clinicId is the logged-in user's clinic; PUT also needs requireAdmin).
 * A super admin has no clinic of their own: without ?clinicId= they get 400, never an
 * update of "every clinic" or a crash.
 * ============================================================
 */

const supabase = require("../config/supabase");
const { sendSuccess, sendError, sendServerError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { CLINIC_COLUMNS, toPublicClinic, buildClinicUpdates } = require("../services/clinicSettingsService");

/** getClinic - GET /api/clinic: the signed-in user's clinic */
const getClinic = async (req, res) => {
  try {
    if (!req.clinicId) return sendError(res, "Choose a clinic first.", 400);
    const { data: clinic, error } = await supabase
      .from("clinics")
      .select(CLINIC_COLUMNS)
      .eq("id", req.clinicId)
      .single();

    if (error || !clinic) return sendError(res, "Clinic not found.", 404);
    sendSuccess(res, "Clinic retrieved", { clinic: toPublicClinic(clinic) });
  } catch (error) {
    sendServerError(res, error);
  }
};

/** updateSettings - PUT /api/clinic/settings (admin only): name, email, phone, address */
const updateSettings = async (req, res) => {
  try {
    if (!req.clinicId) return sendError(res, "Choose a clinic first.", 400);

    const { updates, error: problem } = buildClinicUpdates(req.body);
    if (problem) return sendError(res, problem, 400);
    updates.updated_at = new Date().toISOString();

    const { data: clinic, error } = await supabase
      .from("clinics")
      .update(updates)
      .eq("id", req.clinicId)
      .select(CLINIC_COLUMNS)
      .single();

    if (error || !clinic) throw error || new Error("Clinic not found.");

    await createAuditLog({
      action: AUDIT_ACTIONS.CLINIC_SETTINGS_CHANGED,
      userId: req.user.id,
      clinicId: req.clinicId,
      details: { changes: updates },
      ipAddress: getClientIp(req),
    });

    sendSuccess(res, "Settings saved.", { clinic: toPublicClinic(clinic) });
  } catch (error) {
    sendServerError(res, error);
  }
};

module.exports = { getClinic, updateSettings };
