/**
 * ============================================================
 * FILE: src/controllers/staffBookingController.js
 * PURPOSE: What staff can do with bookings in the app besides the basics in proxyController:
 *   POST   /api/proxy/staff-move-times   { bookingId, date }      free times for moving a booking
 *   POST   /api/proxy/staff-length       { bookingId, ends_at }   make a visit longer or shorter
 *   GET    /api/waiting-list                                      who is waiting
 *   POST   /api/waiting-list/check                                look at every waiting day again
 *   GET    /api/waiting-list/:id/times                            free times for one waiting customer
 *   POST   /api/waiting-list/:id/book    { booking_time }         book it for them
 *   DELETE /api/waiting-list/:id                                  off the list
 *
 * WHO: admins and receptionists (RESCHEDULE_APPOINTMENT), for their own business only: the clinic comes
 * from staffClinic (the login), never from the request. Every change is audit-logged.
 * ============================================================
 */
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const bookingRules = require("../services/bookingRulesService");
const { getAppointmentService } = require("../services/appointmentService");
const { getBookingFormService } = require("../services/bookingFormService");
const { getWaitingListService } = require("../services/waitingListService");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (res, where, error) => {
  console.error(`staff booking ${where}:`, (error && (error.code || error.name)) || "unknown");
  return sendError(res, "Something went wrong. Please try again.", 500);
};
const audit = (req, action, entityId, details) => createAuditLog({
  action, userId: req.user.id, clinicId: req.staffClinicId, entityType: "appointment", entityId, details, ipAddress: getClientIp(req),
});
const codeOf = (req) => (req.body && typeof req.body.bookingId === "string" ? req.body.bookingId.trim().toUpperCase() : "");

const moveTimes = async (req, res) => {
  const { date, service } = req.body || {};
  if (!codeOf(req) || typeof date !== "string" || !DATE_RE.test(date)) return sendError(res, "Please pick a date.");
  try {
    const clinicId = req.staffClinicId;
    const form = getBookingFormService();
    const booking = await form.loadRules(clinicId);
    if (!booking) return sendError(res, bookingRules.MESSAGES.not_set_up, 503);
    const out = await form.moveTimes({ clinicId, date, booking, bookingCode: codeOf(req), notice: 0 })
      || await form.times({ clinicId, date, booking, pick: { serviceIds: [], other: typeof service === "string" ? service.slice(0, 120) : "", person: null }, notice: 0 });
    return out.error ? sendError(res, out.error, 409) : sendSuccess(res, "Times", out);
  } catch (error) {
    return fail(res, "times", error);
  }
};

const STATUS = { overlap: 409, calendar_failed: 502, in_progress: 409, not_found: 404, bad_time: 400 };
const changeLength = async (req, res) => {
  const endsAt = req.body && req.body.ends_at;
  if (!codeOf(req)) return sendError(res, "Booking not found.", 404);
  if (typeof endsAt !== "string" || Number.isNaN(Date.parse(endsAt)) || !/(Z|[+-]\d{2}:\d{2})$/.test(endsAt)) return sendError(res, "Please choose when the visit ends.");
  try {
    const out = await getAppointmentService().changeLength({ clinicId: req.staffClinicId, bookingCode: codeOf(req), endsAt });
    if (out.kind !== "done") return sendError(res, out.message, STATUS[out.kind] || 409, out.next ? { next: out.next } : null);
    await audit(req, AUDIT_ACTIONS.APPOINTMENT_LENGTH_CHANGED, codeOf(req), { ends_at: out.row.ends_at, minutes: out.row.duration_minutes, calendar_updated: out.calendar_updated });
    return sendSuccess(res, "Visit length changed.", {
      bookingId: codeOf(req), starts_at: out.row.starts_at, ends_at: out.row.ends_at, duration_minutes: out.row.duration_minutes, calendar_updated: out.calendar_updated,
    });
  } catch (error) {
    return fail(res, "length", error);
  }
};

const listWaiting = async (req, res) => {
  try {
    const items = await getWaitingListService().list(req.staffClinicId);
    return sendSuccess(res, "Waiting list", { items, total: items.length, open: items.filter((i) => i.state === "time_open").length });
  } catch (error) {
    return fail(res, "waiting list", error);
  }
};

const checkWaiting = async (req, res) => {
  try {
    const s = getWaitingListService();
    const days = [...new Set((await s.list(req.staffClinicId)).filter((i) => i.state === "waiting").map((i) => i.wanted_on))];
    for (const d of days.slice(0, 10)) { await s.lookAgain(req.staffClinicId, d); await s.settled(); }
    return listWaiting(req, res);
  } catch (error) {
    return fail(res, "waiting list check", error);
  }
};

const waitingTimes = async (req, res) => {
  try {
    const out = await getWaitingListService().timesFor(req.staffClinicId, req.params.id);
    return out.error ? sendError(res, out.error, out.status) : sendSuccess(res, "Times", out);
  } catch (error) {
    return fail(res, "waiting times", error);
  }
};

const bookWaiting = async (req, res) => {
  try {
    const clinicId = req.staffClinicId;
    const booking = await getBookingFormService().loadRules(clinicId);
    if (!booking) return sendError(res, bookingRules.MESSAGES.not_set_up, 503);
    const time = bookingRules.checkBookingTime({ value: req.body && req.body.booking_time, ...booking, notice: 0 });
    if (!time.ok) return sendError(res, time.error);
    const out = await getWaitingListService().bookFor({ clinicId, id: req.params.id, bookingTime: time.value, userId: req.user.id });
    if (out.kind === "gone") return sendError(res, out.message, 404);
    if (out.kind === "confirming") return sendSuccess(res, out.message, { status: "confirming", message: out.message }, 202);
    if (out.kind !== "booked") return sendError(res, out.message, 409);
    await audit(req, AUDIT_ACTIONS.APPOINTMENT_BOOKED, out.result.bookingId || null, { from: "waiting_list", service: out.appointment.service_name, booking_time: time.value });
    return sendSuccess(res, "Booked.", {
      status: "booked", bookingId: out.result.bookingId, staff_name: out.appointment.staff_name || null, starts_at: out.appointment.starts_at,
    }, 201);
  } catch (error) {
    return fail(res, "waiting book", error);
  }
};

const removeWaiting = async (req, res) => {
  try {
    if (!await getWaitingListService().remove(req.staffClinicId, req.params.id)) return sendError(res, "This person is no longer on the waiting list. Refresh the list.", 404);
    return sendSuccess(res, "Removed from the waiting list.", { id: req.params.id });
  } catch (error) {
    return fail(res, "waiting remove", error);
  }
};

module.exports = { moveTimes, changeLength, listWaiting, checkWaiting, waitingTimes, bookWaiting, removeWaiting };
