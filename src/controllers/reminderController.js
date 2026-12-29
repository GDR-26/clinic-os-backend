/**
 * ============================================================
 * FILE: src/controllers/reminderController.js
 * PURPOSE: POST /api/internal/reminders/plan  (n8n only, internal key)
 *   { clinic_id, job: "reminder" | "review" | "no_show", rows: [Sheet rows] }
 *   -> { send: [ { ...row fields, reminder_type, message, email_subject?, email_html? } ], skipped }
 *
 * WHY THIS FILE EXISTS:
 * The 3 scheduled n8n jobs (Appointment Reminder, Google appointment review reminder, No-show
 * Recovery) ask this endpoint who should get a message now. Timing, on/off switches and texts
 * come from the business's own Settings > Reminders.
 *
 * HOW IT CONNECTS:
 * Rules: src/services/reminderService.js. Route: src/routes/reminders.js, mounted in src/index.js
 * with internalAuth BEFORE its own larger body limit (a Sheet has many rows). clinic_id is fixed
 * in each n8n job (the business that owns that Sheet); it never comes from a customer or the AI.
 * Unknown, inactive or not-set-up business = an error, so n8n sends NOTHING (fail closed).
 * Rows are never logged.
 * ============================================================
 */

const supabase = require("../config/supabase");
const { sendSuccess, sendError } = require("../utils/response");
const { inSupabase } = require("../config/bookingStore");
const { isUuid } = require("../services/businessSettingsService");
const { JOBS, MAX_ROWS, REMINDER_COLUMNS, planMessages } = require("../services/reminderService");

const SETTINGS_FOR_MESSAGES = ["timezone", "business_type", "tone", "booking_url", "review_url", ...REMINDER_COLUMNS].join(", ");

const reminderPlan = async (req, res) => {
  const body = req.body || {};
  if (!isUuid(body.clinic_id)) return sendError(res, "A valid clinic_id is required.", 400);
  if (!JOBS.includes(body.job)) return sendError(res, `job must be one of ${JOBS.join(", ")}.`, 400);
  if (!Array.isArray(body.rows)) return sendError(res, "rows must be a list.", 400);
  if (body.rows.length > MAX_ROWS) return sendError(res, `Send at most ${MAX_ROWS} rows.`, 400);

  // The new way: Replyo's own clock sends these (visitMessageService), so the old n8n timers get nothing to send.
  if (inSupabase()) return sendSuccess(res, "Reminder plan", { clinic_id: body.clinic_id.toLowerCase(), job: body.job, rows: body.rows.length, send: [], skipped: { sent_by_replyo: body.rows.length } });

  try {
    const id = body.clinic_id.toLowerCase();
    const { data: clinic, error } = await supabase.from("clinics").select("id, name, phone, status").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!clinic) return sendError(res, "Clinic not found.", 404);
    if (clinic.status !== "active") return sendError(res, "Clinic is not active.", 403);

    const { data: settings, error: settingsError } = await supabase
      .from("business_settings").select(SETTINGS_FOR_MESSAGES).eq("clinic_id", id).maybeSingle();
    if (settingsError) throw settingsError;
    if (!settings) return sendError(res, "Business settings are not set up.", 404);

    const { send, skipped } = planMessages({ job: body.job, rows: body.rows, clinic, settings });
    return sendSuccess(res, "Reminder plan", { clinic_id: id, job: body.job, rows: body.rows.length, send, skipped });
  } catch (error) {
    console.error("reminders plan:", (error && (error.code || error.name)) || "unknown");
    return sendError(res, "Something went wrong. Please try again.", 500);
  }
};

module.exports = { reminderPlan };
