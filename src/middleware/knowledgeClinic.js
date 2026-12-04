/**
 * ============================================================
 * FILE: src/middleware/knowledgeClinic.js
 * PURPOSE: Decides WHICH clinic a knowledge request is allowed to touch,
 *          and whether the logged-in user may do this kind of action at all.
 *
 * WHY THIS FILE EXISTS:
 * The older middleware `enforceClinicIsolation` is NOT safe for knowledge:
 *  - for a super admin it accepts ANY ?clinicId= value, unchecked, and
 *    "no value" (null) can end up meaning "all clinics";
 *  - it never checks that the clinic is active.
 * Our Supabase client uses the service-role key, which BYPASSES database
 * row-level security. So the backend itself must guarantee tenant isolation.
 * This middleware is the single place where the clinic is decided.
 *
 * WHAT THIS FILE DOES:
 * knowledgeClinic("VIEW_KNOWLEDGE" | "MANAGE_KNOWLEDGE") returns an Express
 * middleware that:
 *  1. requires a logged-in user (req.user, set earlier by verifyToken)
 *  2. checks the user's role against the PERMISSIONS map in role.js
 *  3. resolves the clinic ID:
 *       - normal user  -> ALWAYS their own req.user.clinicId
 *       - super admin  -> must explicitly pass ?clinicId=<uuid> (query only)
 *  4. confirms that clinic exists and is 'active' in the database
 *  5. sets req.knowledgeClinicId (read-only) for the controller to use
 *
 * HOW IT WORKS:
 * Route order must be:  verifyToken  ->  knowledgeClinic(...)  ->  controller
 * Controllers and services must use ONLY req.knowledgeClinicId for every
 * knowledge query (documents, chunks, jobs, storage paths). They must never
 * read a clinic ID from req.body, req.query, req.params or the AI.
 *
 * CONNECTS TO:
 *  - src/middleware/auth.js     (verifyToken supplies req.user)
 *  - src/middleware/role.js     (PERMISSIONS: VIEW_KNOWLEDGE / MANAGE_KNOWLEDGE)
 *  - src/config/supabase.js     (clinic lookup)
 *  - src/utils/validators.js    (validateUUID)
 *  - src/utils/response.js      (sendError)
 *
 * IMPORTANT SECURITY NOTES:
 *  - Normal users: query/body/params clinic IDs are IGNORED, not trusted.
 *  - Super admins: no clinic ID = 400, never "all clinics".
 *  - req.knowledgeClinicId is defined as read-only so later code cannot
 *    overwrite it by accident.
 *  - This middleware decides the clinic; it does NOT replace the clinic_id
 *    filter that every database query must still include.
 *  - Errors never include database details.
 * ============================================================
 */

const { PERMISSIONS, ROLES } = require("./role");
const { validateUUID } = require("../utils/validators");
const { sendError } = require("../utils/response");

/**
 * knowledgeClinic - Middleware factory.
 *
 * @param {string} permission - Key from PERMISSIONS in role.js
 *                              ("VIEW_KNOWLEDGE" or "MANAGE_KNOWLEDGE")
 * @param {Object} [options]
 * @param {Object} [options.db] - Supabase client. Defaults to the shared
 *                                service-role client. Tests pass a fake.
 * @returns {Function} Express middleware (req, res, next)
 *
 * Example:
 *   router.get("/", knowledgeClinic("VIEW_KNOWLEDGE"), controller.list);
 */
const knowledgeClinic = (permission, { db } = {}) => {
  // Fail at startup (not at request time) if a route uses a wrong permission name
  const allowedRoles = PERMISSIONS[permission];
  if (!Array.isArray(allowedRoles)) {
    throw new Error(`knowledgeClinic: unknown permission "${permission}"`);
  }

  return async (req, res, next) => {
    try {
      // ── 1. Must be logged in (verifyToken should already have run) ──
      if (!req.user || !req.user.id || !req.user.role) {
        return sendError(res, "Authentication required.", 401);
      }

      // ── 2. Role must have this permission ──
      if (!allowedRoles.includes(req.user.role)) {
        return sendError(res, "You don't have permission to do this.", 403);
      }

      // ── 3. Decide the clinic ID ──
      let clinicId;

      if (req.user.role === ROLES.SUPER_ADMIN) {
        // Super admin must choose a clinic explicitly, in the QUERY STRING only.
        // We never read the body, and never fall back to their own clinic.
        const supplied = req.query ? req.query.clinicId : undefined;

        // A repeated parameter (?clinicId=a&clinicId=b) becomes an array: reject it
        if (supplied === undefined || supplied === "") {
          return sendError(
            res,
            "Super admins must specify a clinic using ?clinicId=<clinic id>.",
            400
          );
        }
        if (typeof supplied !== "string" || !validateUUID(supplied).valid) {
          return sendError(res, "Invalid clinicId.", 400);
        }
        clinicId = supplied.toLowerCase();
      } else {
        // Normal user: ONLY the clinic on their authenticated account.
        // Anything in req.query / req.body / req.params is deliberately ignored.
        if (!req.user.clinicId) {
          return sendError(res, "Your account is not associated with any clinic.", 403);
        }
        clinicId = String(req.user.clinicId).toLowerCase();
      }

      // ── 4. The clinic must exist and be active ──
      const client = db || require("../config/supabase");
      const { data: clinic, error } = await client
        .from("clinics")
        .select("id, status")
        .eq("id", clinicId)
        .maybeSingle();

      if (error) {
        // Log only the error code, never the full error object
        console.error("knowledgeClinic: clinic lookup failed", error.code || "unknown");
        return sendError(res, "Something went wrong. Please try again.", 500);
      }
      if (!clinic) {
        return sendError(res, "Clinic not found.", 404);
      }
      if (clinic.status !== "active") {
        return sendError(res, "This clinic is not active.", 403);
      }

      // ── 5. Publish the trusted clinic ID (read-only) ──
      Object.defineProperty(req, "knowledgeClinicId", {
        value: clinic.id,
        writable: false,
        enumerable: true,
        configurable: false,
      });

      return next();
    } catch (err) {
      console.error("knowledgeClinic: unexpected error", err && err.name);
      return sendError(res, "Something went wrong. Please try again.", 500);
    }
  };
};

module.exports = { knowledgeClinic };