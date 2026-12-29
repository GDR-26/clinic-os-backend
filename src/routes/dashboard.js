/**
 * ============================================================
 * FILE: src/routes/dashboard.js
 * PURPOSE: Every booking of the business, for Home, Appointments and Insights.
 *   New way (BOOKING_STORE): straight from Supabase, see bookingListService.js.
 *   Old way: from the Google Sheet through n8n, keeping the n8n webhook URL and secret token server-side.
 *
 * WHY THIS FILE EXISTS:
 * Previously, the dashboard frontend called the n8n webhook
 * directly from the browser, using a token that came from
 * /api/clinic. That meant the secret token (and the webhook
 * URL) were visible to anyone with DevTools open — no login
 * required to reuse them.
 *
 * This route fixes that: the frontend now calls THIS backend
 * route (which DOES require a valid JWT), and the backend
 * fetches from n8n on the frontend's behalf. The token never
 * reaches the browser.
 *
 * BASE PATH: /api/dashboard-data
 * ============================================================
 */

const express = require("express");
const router = express.Router();
const supabase = require("../config/supabase");
const { verifyToken } = require("../middleware/auth");
const { enforceClinicIsolation } = require("../middleware/clinic");
const { sendSuccess, sendError, sendServerError } = require("../utils/response");
const { getAppointmentService } = require("../services/appointmentService");
const { getBookingListService } = require("../services/bookingListService");
const { inSupabase } = require("../config/bookingStore");

/**
 * The Sheet doesn't know who a booking is with or how long it takes; our own records do. Adds staff_name,
 * staff_id, starts_at, ends_at and duration_minutes to each row that has a record, and `value` + `service_values` (what the
 * visit is worth in the business's own price list). If that fails, the list is still shown without them.
 */
const withPeople = async (clinicId, records) => {
  if (!Array.isArray(records)) return records;
  try {
    const [details, value] = await Promise.all([getAppointmentService().detailsByCode(clinicId), getBookingListService().valuesFor(clinicId)]);
    return records.map((raw) => {
      const d = raw && raw.bookingId ? details.get(String(raw.bookingId).trim().toUpperCase()) : null;
      const visit = { ...d, service_name: raw && raw.service };
      const r = { ...raw, value: value(visit), service_values: value.parts(visit) };
      return d ? { ...r, staff_id: d.team_member_id, staff_name: d.staff_name, starts_at: d.starts_at, ends_at: d.ends_at, duration_minutes: d.duration_minutes } : r;
    });
  } catch (error) {
    console.error("dashboard data: no names added", (error && (error.code || error.name)) || "unknown");
    return records;
  }
};

// GET /api/dashboard-data — fetch this clinic's live booking data via n8n
router.get("/", verifyToken, enforceClinicIsolation, async (req, res) => {
  try {
    if (!req.clinicId) {
      return sendError(res, "No clinic selected.", 400);
    }

    if (inSupabase()) {
      return sendSuccess(res, "Dashboard data retrieved", { records: await getBookingListService().list(req.clinicId), configured: true });
    }

    // Look up this clinic's webhook URL + token — server-side only,
    // using the service role key, never sent to the browser.
    const { data: clinic, error } = await supabase
      .from("clinics")
      .select("dashboard_webhook_url, dashboard_token")
      .eq("id", req.clinicId)
      .single();

    if (error || !clinic) {
      return sendError(res, "Clinic not found.", 404);
    }

    const { dashboard_webhook_url: webhookUrl, dashboard_token: token } = clinic;

    if (!webhookUrl || !token) {
      // No webhook configured yet for this clinic — let the frontend
      // fall back to sample data instead of erroring.
      return sendSuccess(res, "No dashboard webhook configured", { records: [], configured: false });
    }

    const n8nResponse = await fetch(webhookUrl, {
      headers: { "X-Dashboard-Token": token },
    });

    if (!n8nResponse.ok) {
      const errorText = await n8nResponse.text();
      throw new Error(`n8n error (${n8nResponse.status}): ${errorText}`);
    }

    const records = await withPeople(req.clinicId, await n8nResponse.json());

    sendSuccess(res, "Dashboard data retrieved", { records, configured: true });
  } catch (error) {
    sendServerError(res, error);
  }
});

module.exports = router;  