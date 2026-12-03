/**
 * ============================================================
 * FILE: src/middleware/publicClinic.js
 * PURPOSE: Decides WHICH clinic a public (no login) booking-form request
 *          belongs to, before anything is sent to n8n.
 *
 * WHY THIS FILE EXISTS:
 * The public booking form serves one clinic. Its clinic must never come from
 * the browser (body, query, params or headers). It comes ONLY from the
 * server setting N8N_CLINIC_ID, which is Smile Dental's clinic ID while the
 * Google Sheet and Calendar integrations serve a single clinic.
 *
 * WHAT THIS FILE DOES:
 * publicClinic() returns an Express middleware that:
 *  1. reads N8N_CLINIC_ID and checks it is a valid clinic ID (UUID)
 *  2. confirms that clinic exists and is 'active' in the database
 *  3. sets req.publicClinicId (read-only) for the controller to use
 * If any step fails, the request stops here and n8n is never called.
 *
 * It also exports two small helpers that staffClinic.js reuses:
 *  - getConfiguredClinicId()  -> the validated N8N_CLINIC_ID, or null
 *  - checkClinicActive()      -> looks the clinic up and checks its status
 *
 * CONNECTS TO:
 *  - src/routes/proxy.js         (used on the 5 public routes)
 *  - src/middleware/staffClinic.js (reuses the helpers)
 *  - src/config/supabase.js      (clinic lookup)
 *
 * IMPORTANT SECURITY NOTES:
 *  - Any clinic_id / clinicId sent by the browser is ignored here.
 *  - Missing or invalid N8N_CLINIC_ID fails CLOSED (no fallback clinic).
 *  - Errors never include database details or the configured value.
 *  - This file does not touch the knowledge (RAG) middleware.
 * ============================================================
 */

const { sendError } = require("../utils/response");

/**
 * CLINIC_ID_PATTERN - the shape of a Postgres/Supabase uuid: 32 hex digits in
 * 8-4-4-4-12 groups. Deliberately NOT the stricter RFC 4122 check used by
 * validators.validateUUID (which also requires a version digit 1-8 and a
 * variant digit 8/9/a/b): Postgres accepts any hex uuid, and clinic rows
 * created by hand or by seed scripts may not carry RFC version/variant bits.
 * A stricter check here would wrongly reject a real clinic (Batch 3 hotfix).
 */
const CLINIC_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * normalizeClinicId - trims and lower-cases a clinic ID.
 * Returns null unless it is a string with the uuid shape above.
 */
const normalizeClinicId = (clinicId) => {
  if (typeof clinicId !== "string") return null;
  const value = clinicId.trim().toLowerCase();
  if (!CLINIC_ID_PATTERN.test(value)) return null;
  return value;
};

const UNAVAILABLE_MESSAGE =
  "Online booking is temporarily unavailable. Please contact the clinic.";

/**
 * getConfiguredClinicId - Returns the validated N8N_CLINIC_ID (lower case),
 * or null if it is missing or not uuid-shaped (see CLINIC_ID_PATTERN).
 * Read at call time, so a Railway change takes effect after the redeploy.
 */
const getConfiguredClinicId = () => {
  return normalizeClinicId(process.env.N8N_CLINIC_ID);
};

/**
 * checkClinicActive - Looks the clinic up and checks it is active.
 *
 * @param {Object} client - Supabase client (real or fake in tests)
 * @param {string} clinicId - Already-validated clinic UUID
 * @returns {Promise<{ok: true, clinicId: string} |
 *                   {ok: false, reason: "lookup_failed"|"not_found"|"inactive"}>}
 */
const checkClinicActive = async (client, clinicId) => {
  const { data: clinic, error } = await client
    .from("clinics")
    .select("id, status")
    .eq("id", clinicId)
    .maybeSingle();

  if (error) {
    // Log only the error code, never the full error object
    console.error("clinic lookup failed", error.code || "unknown");
    return { ok: false, reason: "lookup_failed" };
  }
  if (!clinic) return { ok: false, reason: "not_found" };
  if (clinic.status !== "active") return { ok: false, reason: "inactive" };
  return { ok: true, clinicId: String(clinic.id).toLowerCase() };
};

/**
 * publicClinic - Middleware factory for the public booking-form routes.
 *
 * @param {Object} [options]
 * @param {Object} [options.db] - Supabase client. Defaults to the shared
 *                                service-role client. Tests pass a fake.
 */
const publicClinic = ({ db } = {}) => {
  return async (req, res, next) => {
    try {
      // ── 1. The configured clinic must be set and valid ──
      const configured = getConfiguredClinicId();
      if (!configured) {
        console.error("publicClinic: N8N_CLINIC_ID is missing or invalid");
        return sendError(res, UNAVAILABLE_MESSAGE, 503);
      }

      // ── 2. It must exist and be active ──
      const client = db || require("../config/supabase");
      const check = await checkClinicActive(client, configured);
      if (!check.ok) {
        if (check.reason === "inactive") {
          return sendError(res, "This clinic is not accepting online bookings right now.", 403);
        }
        if (check.reason === "not_found") {
          console.error("publicClinic: N8N_CLINIC_ID does not match any clinic");
        }
        return sendError(res, UNAVAILABLE_MESSAGE, 503);
      }

      // ── 3. Publish the trusted clinic ID (read-only) ──
      Object.defineProperty(req, "publicClinicId", {
        value: check.clinicId,
        writable: false,
        enumerable: true,
        configurable: false,
      });

      return next();
    } catch (err) {
      console.error("publicClinic: unexpected error", err && err.name);
      return sendError(res, UNAVAILABLE_MESSAGE, 503);
    }
  };
};

module.exports = { publicClinic, getConfiguredClinicId, checkClinicActive, normalizeClinicId };
