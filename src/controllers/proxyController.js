/**
 * FILE: src/controllers/proxyController.js
 * PURPOSE: Handles proxied requests to n8n
 */

const n8nService = require("../services/n8nService");
const { validateRequired, validateDate, validatePhone, validateEmail } = require("../utils/validators");
const { sendSuccess, sendError, sendServerError } = require("../utils/response");
const { bookingRateLimiter } = require("../config/rateLimit");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const supabase = require("../config/supabase");
const { SETTINGS_COLUMNS, todayIn, cleanLine } = require("../services/businessSettingsService");
const bookingRules = require("../services/bookingRulesService");
// Multi-staff Part 2: the booking record (Supabase first, then n8n). See src/services/appointmentService.js.
const { getAppointmentService, MESSAGES: BOOKING_MESSAGES } = require("../services/appointmentService");
const { calendarsOf } = require("../services/calendarRules");
const { getBookingEngine } = require("../services/bookingEngine"); // reads a booking from the Sheet (old way) or Supabase
const { inSupabase } = require("../config/bookingStore");
const { cleanBookingCode } = require("../utils/bookingCode");

/**
 * clinicForRequest - The ONLY place a controller gets a clinic ID from.
 * - Logged-in staff routes: req.staffClinicId (set by staffClinic middleware)
 * - Public form routes:     req.publicClinicId (set by publicClinic middleware)
 * A logged-in request never falls back to the public clinic. Browser-supplied
 * clinic IDs (body/query) are never used. If neither is set, this returns null
 * and n8nService refuses the call before contacting n8n.
 */
const clinicForRequest = (req) =>
  (req.user ? req.staffClinicId : req.publicClinicId) || null;

/**
 * loadBookingRules - Settings Batch C. The business's settings row and its closed dates from
 * today on, for the clinic the middleware decided (never the browser's). No settings row =
 * null, and callers refuse to offer or accept any time (fail closed).
 */
const loadBookingRules = async (clinicId) => {
  const { data: settings, error } = await supabase
    .from("business_settings").select(SETTINGS_COLUMNS).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  if (!settings) return null;
  const tz = bookingRules.effectiveRules(settings).timezone;
  const { data: closed, error: closedError } = await supabase
    .from("business_closed_dates").select("closed_on, reason").eq("clinic_id", clinicId).gte("closed_on", todayIn(tz));
  if (closedError) throw closedError;
  return { settings, closedDates: closed || [] };
};

// Staff (logged in) may book right up to "now": the minimum notice is for online customers.
const noticeFor = (req) => (req.user ? 0 : undefined);

/**
 * rulesForTime - the booking/reschedule time must be one the business's slot grid could offer.
 * Returns the business rules when the time is fine; otherwise sends the error and returns null.
 */
const rulesForTime = async (req, res, value) => {
  const rules = await loadBookingRules(clinicForRequest(req));
  if (!rules) { sendError(res, bookingRules.MESSAGES.not_set_up, 503); return null; }
  const check = bookingRules.checkBookingTime({ value, ...rules, notice: noticeFor(req) });
  if (!check.ok) { sendError(res, check.error, 400); return null; }
  return rules;
};

// Outcome unknown or a change already waiting: 202 with a status the forms show as a message (not success).
const sendWaiting = (res, out) => sendSuccess(res, out.message, { status: out.kind === "in_progress" ? "in_progress" : "confirming", message: out.message }, 202);

/** Optional ?service= on the slot list: a short plain name, else ignored. */
const serviceParam = (v) => (typeof v === "string" && v.trim().length <= 120 ? v.trim() : "");

/**
 * getSlots - GET /api/proxy/slots?date=YYYY-MM-DD
 * Settings Batch C: a closed day, holiday, past date or a date too far ahead gets no slots and
 * n8n is not called. Open days: n8n checks Google Calendar for taken times, then only the times
 * the business's own hours, slot length and minimum notice allow are returned.
 */
const getSlots = async (req, res) => {
  try {
    const { date } = req.query;

    const dateCheck = validateDate(date);
    if (!dateCheck.valid) return sendError(res, dateCheck.message);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return sendError(res, "Use a date like 2026-12-21.");

    const clinicId = clinicForRequest(req);
    const rules = clinicId ? await loadBookingRules(clinicId) : null;
    if (!rules) return sendError(res, bookingRules.MESSAGES.not_set_up, 503);

    // Multi-staff Part 2: the grid is kept only where a person (or the shared lane) can fit the whole service.
    const service = getAppointmentService();
    const a = await service.availability({
      clinicId, date, booking: rules, serviceName: serviceParam(req.query.service), notice: noticeFor(req),
    });
    const { day } = a;
    if (day.reason) {
      return sendSuccess(res, "Slots retrieved", {
        date, available: [], total: 0, closed: day.reason !== "too_soon",
        message: bookingRules.reasonMessage(day.reason, rules.settings, day.note),
      });
    }

    if (a.nobody || !a.slots.length) {
      return sendSuccess(res, "Slots retrieved", {
        date, available: [], total: 0, closed: false,
        message: a.nobody ? "Nobody is taking bookings for this service on this day." : "No free times left on this day.",
      });
    }

    const main = await service.mainCalendar(clinicId);
    if (!main && inSupabase()) { // no calendar of its own: never look at another one
      console.error("getSlots: this business has no main Google calendar");
      return sendSuccess(res, "Slots retrieved", { date, available: [], total: 0, closed: false, message: BOOKING_MESSAGES.calendar_unreadable });
    }
    const result = await n8nService.getAvailableSlots(date, clinicId, {
      hours: day.ranges.join(","), step: day.step, tz_offset: day.offset, duration: a.duration,
      ...(main ? { main_calendar: main, calendars: calendarsOf(a.lanes, main).join(",") } : {}),
    });

    // Newer n8n workflow: it returns the events of every calendar, and we decide who is free.
    if (result && Array.isArray(result.calendars)) {
      const { slots, unreadable } = await service.withCalendars({ clinicId, a, calendars: result.calendars, main });
      const open = slots.map(({ value, display }) => ({ value, display }));
      if (unreadable) console.error("getSlots: no calendar could be read"); // no addresses in the log
      return sendSuccess(res, "Slots retrieved", {
        date, available: open, total: open.length,
        ...(unreadable ? { closed: false, message: BOOKING_MESSAGES.calendar_unreadable }
          : open.length ? {} : { closed: false, message: "No free times left on this day." }),
      });
    }

    // Older n8n workflow (one fixed calendar): it already removed the taken times itself.
    // n8n still removes times taken in Google Calendar (manual events, older bookings).
    const available = bookingRules.keepOffered(result && result.available, { ...day, slots: a.slots });
    sendSuccess(res, "Slots retrieved", { date, available, total: available.length });
  } catch (error) {
    sendServerError(res, error);
  }
};

/**
 * getBookingInfo - GET /api/proxy/booking-info (public)
 * What the booking form shows before a date is picked: opening hours, open weekdays, closed
 * dates (no reasons), limits and active service names. Nothing private.
 */
const getBookingInfo = async (req, res) => {
  try {
    const clinicId = clinicForRequest(req);
    const rules = clinicId ? await loadBookingRules(clinicId) : null;
    if (!rules) return sendError(res, bookingRules.MESSAGES.not_set_up, 503);
    const { data: services, error } = await supabase
      .from("business_catalog_items").select("name, is_active")
      .eq("clinic_id", clinicId).eq("item_type", "service").eq("is_active", true);
    if (error) throw error;
    sendSuccess(res, "Booking info", bookingRules.publicBookingInfo({ ...rules, services: services || [] }));
  } catch (error) {
    sendServerError(res, error);
  }
};

/**
 * bookAppointment - POST /api/proxy/book
 */
const bookAppointment = async (req, res) => {
  try {
    const { phone, booking_time, mail } = req.body;

    const requiredCheck = validateRequired(req.body, ["name", "phone", "booking_time", "service"]);
    if (!requiredCheck.valid) return sendError(res, requiredCheck.message);

    const phoneCheck = validatePhone(phone);
    if (!phoneCheck.valid) return sendError(res, phoneCheck.message);

    // Anyone on the internet can fill these in, and staff read them: plain text only, no HTML
    const cleanName = cleanLine(req.body.name, "Name", 80, { required: true });
    if (cleanName.error) return sendError(res, cleanName.error);
    const cleanService = cleanLine(req.body.service, "Service", 120, { required: true });
    if (cleanService.error) return sendError(res, cleanService.error);
    if (mail) {
      const mailCheck = validateEmail(mail);
      if (!mailCheck.valid) return sendError(res, mailCheck.message);
    }
    const name = cleanName.value;
    const service = cleanService.value;

    const rules = await rulesForTime(req, res, booking_time);
    if (!rules) return undefined;

    const out = await getAppointmentService().book({
      clinicId: clinicForRequest(req), booking: rules, notice: noticeFor(req),
      fields: { name, phone, booking_time, service, mail: mail ? mail.trim() : "" },
      source: req.user ? "staff" : "form", userId: req.user ? req.user.id : null,
    });
    if (out.kind === "confirming") return sendWaiting(res, out);
    if (out.kind !== "booked") return sendError(res, out.message, 409);
    const { result } = out;

    // Log booking
    await createAuditLog({
      action: AUDIT_ACTIONS.APPOINTMENT_BOOKED,
      userId: req.user?.id || null,
      clinicId: clinicForRequest(req),
      entityType: "appointment",
      entityId: result.bookingId || null,
      details: { name, phone, service, booking_time },
      ipAddress: getClientIp(req),
    });

    sendSuccess(res, "Appointment booked successfully", result, 201);
  } catch (error) {
    sendServerError(res, error);
  }
};


/**
 * getVerifiedAppointment - PUBLIC routes only.
 * Looks up by Booking ID alone (phone sent empty so form-find cannot echo it),
 * then checks the STORED phone against the supplied phone.
 * Returns the trusted record, or null if it cannot be verified.
 */
const digitsOnly = (v) => String(v || "").replace(/\D/g, "");
const INELIGIBLE_STATUSES = ["cancelled", "attended", "not_attended"];

const getVerifiedAppointment = async (bookingId, phone, clinicId) => {
  const id = cleanBookingCode(bookingId);
  const phoneDigits = digitsOnly(phone);
  if (!id || phoneDigits.length < 10) return null;

  let result;
  try {
    result = await getBookingEngine().findAppointment(id, "", clinicId);
  } catch (err) {
    console.error("getVerifiedAppointment lookup failed:", err.message);
    return null;
  }

  let candidates = [];
  if (result && result.status === "multiple_found") {
    try {
      candidates = typeof result.bookings === "string" ? JSON.parse(result.bookings) : (result.bookings || []);
    } catch (e) {
      candidates = [];
    }
  } else if (result && result.status !== "not_found") {
    candidates = [result];
  }

  const match = candidates.find((r) => {
    if (!r) return false;
    const storedDigits = digitsOnly(r.phone);
    return (
      String(r.bookingId || "").trim().toUpperCase() === id &&
      storedDigits.length >= 10 &&
      storedDigits.slice(-10) === phoneDigits.slice(-10)
    );
  });
  return match || null;
};

const isEligibleAppointment = (record) =>
  !INELIGIBLE_STATUSES.includes(String(record.status || "").toLowerCase());


/**
 * findAppointment - POST /api/proxy/find
 */
const findAppointment = async (req, res) => {
  try {
        const { bookingId, phone } = req.body;

    // PUBLIC request (no logged-in user): require Booking ID + phone, verified server-side
    if (!req.user) {
      const verified = bookingId && phone ? await getVerifiedAppointment(bookingId, phone, clinicForRequest(req)) : null;
            if (!verified || !isEligibleAppointment(verified)) return sendSuccess(res, "Appointment found", { status: "not_found" });
      return sendSuccess(res, "Appointment found", verified);
    }

    if (!bookingId && !phone) {
      return sendError(res, "Please provide either a Booking ID or phone number.");
    }

    const result = await getBookingEngine().findAppointment(bookingId || "", phone || "", clinicForRequest(req));
    sendSuccess(res, "Appointment found", result);
  } catch (error) {
    sendServerError(res, error);
  }
};

/**
 * rescheduleAppointment - POST /api/proxy/reschedule
 */
const rescheduleAppointment = async (req, res) => {
  try {
    let { bookingId, eventId, new_booking_time, phone, email } = req.body;

    // PUBLIC request (no logged-in user): verify ownership, then use trusted values only
    if (!req.user) {
      if (!new_booking_time) return sendError(res, "new_booking_time is required.");
      const verified = await getVerifiedAppointment(bookingId, phone, clinicForRequest(req));
      if (!verified) return sendError(res, "Unable to verify this appointment. Please check your Booking ID and phone number.");
      if (!isEligibleAppointment(verified)) return sendError(res, "This appointment can no longer be changed.");
      bookingId = verified.bookingId;
      eventId = verified.eventId;
      phone = verified.phone;
      email = verified.email;
    }

    // The new way knows Google's event id itself.
    const requiredCheck = validateRequired({ bookingId, eventId, new_booking_time }, ["bookingId", ...(inSupabase() ? [] : ["eventId"]), "new_booking_time"]);
    if (!requiredCheck.valid) return sendError(res, requiredCheck.message);

    const rules = await rulesForTime(req, res, new_booking_time);
    if (!rules) return undefined;

    const out = await getAppointmentService().reschedule({
      clinicId: clinicForRequest(req), booking: rules, notice: noticeFor(req),
      bookingCode: bookingId, newTime: new_booking_time,
      n8nPayload: { bookingId, eventId, new_booking_time, phone, email: email || "" },
    });
    if (out.kind === "confirming" || out.kind === "in_progress") return sendWaiting(res, out);
    if (out.kind === "taken" || out.kind === "overlap_self") return sendError(res, out.message, 409);
    const { result } = out;

    // Refused = nothing was changed: the caller reads why in data.status, and the log stays true.
    if (out.kind === "refused") return sendSuccess(res, result.message || "Nothing was changed.", result);
    await createAuditLog({
      action: AUDIT_ACTIONS.APPOINTMENT_RESCHEDULED,
      userId: req.user?.id || null,
      clinicId: clinicForRequest(req),
      entityType: "appointment",
      entityId: bookingId,
      details: { bookingId, new_booking_time },
      ipAddress: getClientIp(req),
    });

    sendSuccess(res, "Appointment rescheduled successfully", result);
  } catch (error) {
    sendServerError(res, error);
  }
};

/**
 * cancelAppointment - POST /api/proxy/cancel
 * Cancels an existing appointment (delete calendar + update sheet + send email)
 */
const cancelAppointment = async (req, res) => {
  try {
    let { bookingId, eventId, name, email, service, date, time, phone } = req.body;

    // PUBLIC request (no logged-in user): verify ownership, then use trusted values only
    if (!req.user) {
      const verified = await getVerifiedAppointment(bookingId, phone, clinicForRequest(req));
      if (!verified) return sendError(res, "Unable to verify this appointment. Please check your Booking ID and phone number.");
      if (!isEligibleAppointment(verified)) return sendError(res, "This appointment can no longer be changed.");
      bookingId = verified.bookingId;
      eventId = verified.eventId;
      name = verified.name;
      email = verified.email;
      service = verified.service;
      date = verified.date;
      time = verified.time;
      phone = verified.phone;
    }

    // Required: bookingId + eventId (matches Cancel Engine WF validation)
    const requiredCheck = validateRequired({ bookingId, eventId }, ["bookingId", ...(inSupabase() ? [] : ["eventId"])]);
    if (!requiredCheck.valid) return sendError(res, requiredCheck.message);

    const out = await getAppointmentService().cancel({
      clinicId: clinicForRequest(req),
      bookingCode: bookingId,
      n8nPayload: {
        bookingId,
        eventId,
        name: name || "",
        email: email || "",
        service: service || "",
        date: date || "",
        time: time || "",
        phone: phone || "",
      },
    });
    if (out.kind === "confirming" || out.kind === "in_progress") return sendWaiting(res, out);
    const { result } = out;

    // Refused = nothing was changed: the caller reads why in data.status, and the log stays true.
    if (out.kind === "refused") return sendSuccess(res, result.message || "Nothing was changed.", result);

    // Log cancellation in audit table
    await createAuditLog({
      action: AUDIT_ACTIONS.APPOINTMENT_CANCELLED,
      userId: req.user?.id || null,
      clinicId: clinicForRequest(req),
      entityType: "appointment",
      entityId: bookingId,
      details: { bookingId, name, service, date, time },
      ipAddress: getClientIp(req),
    });

    sendSuccess(res, "Appointment cancelled successfully", result);
  } catch (error) {
    sendServerError(res, error);
  }
};

/**
 * markAttendance - POST /api/proxy/attendance
 * Called by dashboard to mark attended/not_attended
 * Requires JWT login
 */
const markAttendance = async (req, res) => {
  try {
    const { bookingId, action } = req.body;

    // Validate required fields
    const requiredCheck = validateRequired(req.body, ["bookingId", "action"]);
    if (!requiredCheck.valid) return sendError(res, requiredCheck.message);

    // Only allow valid actions
    if (!["attended", "not_attended"].includes(action)) {
      return sendError(res, "Action must be 'attended' or 'not_attended'");
    }

    let result = { success: true };
    if (inSupabase()) {
      if (!clinicForRequest(req)) return sendError(res, "Choose a business first.", 400);
      const row = await getAppointmentService().markAttendance({ clinicId: clinicForRequest(req), bookingCode: bookingId, action });
      if (!row) return sendError(res, "This booking can't be marked. Refresh the page and look at its status.", 409);
    } else {
      // Old way: n8n marks the Sheet, then the booking record follows. A failure of the second step must
      // not hide that n8n already marked it.
      result = await n8nService.callN8n("mark-attendance", "POST", { bookingId, action }, {}, clinicForRequest(req));
      try {
        await getAppointmentService().markAttendance({ clinicId: clinicForRequest(req), bookingCode: bookingId, action });
      } catch (e) {
        console.error("attendance: record update failed", (e && e.code) || "unknown");
      }
    }

    // Log the action
    await createAuditLog({
      action: action === "attended"
        ? AUDIT_ACTIONS.ATTENDANCE_MARKED
        : AUDIT_ACTIONS.NO_SHOW_MARKED,
      userId: req.user.id,
      clinicId: clinicForRequest(req),
      entityType: "appointment",
      entityId: bookingId,
      details: { bookingId, action },
      ipAddress: getClientIp(req),
    });

    sendSuccess(res, `Appointment marked as ${action}`, result);
  } catch (error) {
    sendServerError(res, error);
  }
};

module.exports = {
  getSlots,
  getBookingInfo,
  bookAppointment,
  findAppointment,
  rescheduleAppointment,
  cancelAppointment,
  markAttendance,
  getVerifiedAppointment,
  isEligibleAppointment,
};
