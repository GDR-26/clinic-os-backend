/**
 * ============================================================
 * FILE: src/middleware/bookingPage.js
 * PURPOSE: Decides WHICH business a request of the new booking form belongs to: the one whose public
 *          link name is in the address (/api/public/smile-dental/...).
 *
 * WHY THIS IS SAFE:
 * The link name is public, like a shop's web address: it only says whose public page to open. The
 * backend looks it up and uses its OWN clinic id from then on. Any clinic_id the browser sends is
 * ignored, exactly as for the old form (publicClinic.js).
 *
 * FAILS CLOSED: unknown name = 404, inactive business = 403, a business whose Google Sheet and n8n
 * workflows aren't connected yet = 503. Today only N8N_CLINIC_ID is connected; that check goes away
 * when every business has its own Sheet (clinic readiness work).
 *
 * SETS: req.publicClinicId (read-only, used by proxyController too) and req.bookingClinic.
 * ============================================================
 */
const { sendError } = require("../utils/response");
const { getConfiguredClinicId } = require("./publicClinic");

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const NOT_FOUND = "This booking page doesn't exist. Please check the link.";
const UNAVAILABLE = "Online booking is temporarily unavailable. Please contact the business directly.";

const bookingPage = ({ db } = {}) => async (req, res, next) => {
  try {
    const slug = String(req.params.slug || "").toLowerCase();
    if (!SLUG_RE.test(slug)) return sendError(res, NOT_FOUND, 404);
    const client = db || require("../config/supabase");
    const { data: clinic, error } = await client.from("clinics").select("id, name, phone, address, status").eq("booking_slug", slug).maybeSingle();
    if (error) {
      console.error("bookingPage: lookup failed", error.code || "unknown");
      return sendError(res, UNAVAILABLE, 503);
    }
    if (!clinic) return sendError(res, NOT_FOUND, 404);
    if (clinic.status !== "active") return sendError(res, "This business is not accepting online bookings right now.", 403);
    const id = String(clinic.id).toLowerCase();
    if (id !== getConfiguredClinicId()) return sendError(res, UNAVAILABLE, 503);
    for (const [key, value] of [["publicClinicId", id], ["bookingClinic", Object.freeze({ ...clinic, id })]]) {
      Object.defineProperty(req, key, { value, writable: false, enumerable: true, configurable: false });
    }
    return next();
  } catch (err) {
    console.error("bookingPage: unexpected error", err && err.name);
    return sendError(res, UNAVAILABLE, 503);
  }
};

module.exports = { bookingPage, SLUG_RE };
