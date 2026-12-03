/**
 * ============================================================
 * FILE: src/middleware/staffClinic.js
 * PURPOSE: Decides WHICH clinic a logged-in staff action (attendance,
 *          staff cancel, staff reschedule) is allowed to touch.
 *
 * WHY THIS FILE EXISTS:
 * verifyToken + requirePermission check WHO the user is and WHAT role they
 * have, but not WHICH clinic's bookings they act on. The n8n workflows behind
 * these routes use one Google Sheet and Calendar (Smile Dental). Without this
 * check, staff of any other clinic could change Smile Dental's bookings.
 *
 * WHAT THIS FILE DOES:
 * staffClinic() returns an Express middleware that:
 *  1. requires a logged-in user (req.user, set earlier by verifyToken)
 *  2. requires N8N_CLINIC_ID to be configured and valid
 *  3. resolves the clinic ID:
 *       - normal staff -> ALWAYS their own req.user.clinicId
 *       - super admin  -> must explicitly pass ?clinicId=<uuid> (query only)
 *  4. requires that clinic to equal N8N_CLINIC_ID (single-clinic integrations)
 *  5. confirms that clinic exists and is 'active' in the database
 *  6. sets req.staffClinicId (read-only) for the controller to use
 *
 * HOW IT WORKS:
 * Route order must be:
 *   verifyToken -> requirePermission(...) -> staffClinic() -> controller
 *
 * IMPORTANT SECURITY NOTES:
 *  - Normal staff: any clinic ID in query/body/params is IGNORED.
 *  - Super admins: no clinic ID = 400. Never a default, never "all clinics".
 *    A clinic ID in the request BODY is never read.
 *  - Fails closed: unset config, unknown clinic or lookup error -> refused.
 *  - Copies the pattern of knowledgeClinic.js but does NOT modify it, so the
 *    paused knowledge (RAG) work is untouched.
 * ============================================================
 */

const { ROLES } = require("./role");
const { validateUUID } = require("../utils/validators");
const { sendError } = require("../utils/response");
const { getConfiguredClinicId, checkClinicActive } = require("./publicClinic");

const GENERIC_ERROR = "Something went wrong. Please try again.";

/**
 * staffClinic - Middleware factory for the logged-in staff proxy routes.
 *
 * @param {Object} [options]
 * @param {Object} [options.db] - Supabase client. Defaults to the shared
 *                                service-role client. Tests pass a fake.
 */
const staffClinic = ({ db } = {}) => {
  return async (req, res, next) => {
    try {
      // ── 1. Must be logged in (verifyToken should already have run) ──
      if (!req.user || !req.user.id || !req.user.role) {
        return sendError(res, "Authentication required.", 401);
      }

      // ── 2. The single-clinic integration must be configured ──
      const configured = getConfiguredClinicId();
      if (!configured) {
        console.error("staffClinic: N8N_CLINIC_ID is missing or invalid");
        return sendError(res, GENERIC_ERROR, 500);
      }

      // ── 3. Decide the clinic ID ──
      let clinicId;
      if (req.user.role === ROLES.SUPER_ADMIN) {
        // Query string only. A repeated parameter becomes an array: rejected.
        const supplied = req.query ? req.query.clinicId : undefined;
        if (supplied === undefined || supplied === "") {
          return sendError(
            res,
            "Super admins must specify a clinic using ?clinicId=<clinic id>.",
            400
          );
        }
        if (typeof supplied !== "string" || !validateUUID(supplied.trim()).valid) {
          return sendError(res, "Invalid clinicId.", 400);
        }
        clinicId = supplied.trim().toLowerCase();
      } else {
        // Normal staff: ONLY the clinic on their authenticated account.
        if (!req.user.clinicId) {
          return sendError(res, "Your account is not associated with any clinic.", 403);
        }
        clinicId = String(req.user.clinicId).toLowerCase();
      }

      // ── 4. Only the configured clinic is served by the current integrations ──
      if (clinicId !== configured) {
        return sendError(res, "This action is not available for your clinic.", 403);
      }

      // ── 5. The clinic must exist and be active ──
      const client = db || require("../config/supabase");
      const check = await checkClinicActive(client, clinicId);
      if (!check.ok) {
        if (check.reason === "not_found") return sendError(res, "Clinic not found.", 404);
        if (check.reason === "inactive") return sendError(res, "This clinic is not active.", 403);
        return sendError(res, GENERIC_ERROR, 500);
      }

      // ── 6. Publish the trusted clinic ID (read-only) ──
      Object.defineProperty(req, "staffClinicId", {
        value: check.clinicId,
        writable: false,
        enumerable: true,
        configurable: false,
      });

      return next();
    } catch (err) {
      console.error("staffClinic: unexpected error", err && err.name);
      return sendError(res, GENERIC_ERROR, 500);
    }
  };
};

module.exports = { staffClinic };
