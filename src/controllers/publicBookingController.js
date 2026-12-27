/**
 * ============================================================
 * FILE: src/controllers/publicBookingController.js
 * PURPOSE: The new booking form's endpoints (customers, no login). Base path /api/public/:slug
 *   GET  /info                                   the page: name, hours, services, people
 *   GET  /calendar?from&to&services&other&person   colours for the calendar (own records only)
 *   GET  /times?date&services&other&person       free times of one day
 *   GET  /next-free?from&services&other&person   first free time
 *   POST /customer   { link }                    name + partly hidden number behind a WhatsApp link
 *   POST /book       { services | other, person, booking_time, name, phone | link, mail }
 *   POST /waiting-list { date, part_of_day, services | other, person, name, phone | link, mail }
 *   POST /find       { bookingId, phone | link }
 *   POST /move-times { bookingId, phone | link, date }
 *   POST /reschedule, /cancel                    proxyController, as for the old form
 *
 * WHY THIS FILE EXISTS:
 * It checks what customers send and answers in plain sentences. The old form's endpoints
 * (/api/proxy/...) stay as they are until that form is switched off.
 *
 * SECURITY: the business comes from bookingPage.js (never from the body). A phone number sent as a link
 * code is read from our own table; the full number is never sent back. Changing a booking needs its
 * Booking ID and the phone number, checked on the server (getVerifiedAppointment).
 * ============================================================
 */
const { validatePhone, validateEmail } = require("../utils/validators");
const { sendSuccess, sendError, sendServerError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const bookingRules = require("../services/bookingRulesService");
const { cleanLine } = require("../services/businessSettingsService");
const { getAppointmentService } = require("../services/appointmentService");
const { getBookingFormService, checkPick } = require("../services/bookingFormService");
const { getBookingLinkService, hidePhone, isCode } = require("../services/bookingLinkService");
const { getWaitingListService } = require("../services/waitingListService");
const { getVerifiedAppointment, isEligibleAppointment } = require("./proxyController");

const MAX_FUTURE_BOOKINGS = 5; // per phone number, made or held by anyone; only the online form refuses more
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (v) => {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; // no 31 February
};

/** 98765 43210, 09876543210 or 919876543210 -> 919876543210 (as the old form and n8n do). */
const fullPhone = (v) => {
  let d = String(v || "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d.length === 10 ? `91${d}` : d;
};

const open = async (req, res) => {
  const booking = await getBookingFormService().loadRules(req.publicClinicId);
  if (!booking) sendError(res, bookingRules.MESSAGES.not_set_up, 503);
  return booking;
};

/** Name, phone and email of a booking or a waiting-list entry: { value } or { error }. */
const customerFrom = async (req) => {
  const body = req.body || {};
  const name = cleanLine(body.name === undefined ? null : body.name, "Name", 80, { required: true });
  if (name.error) return { error: name.error };
  let phone;
  if (!body.phone && body.link) {
    const known = await getBookingLinkService().customerOf(req.publicClinicId, body.link);
    if (!known) return { error: "Your link has expired. Please type your phone number." };
    phone = known.phone; // proven: WhatsApp gave it to us
  } else {
    phone = fullPhone(body.phone);
    const check = validatePhone(phone);
    if (!check.valid) return { error: check.message };
  }
  const mail = typeof body.mail === "string" ? body.mail.trim() : "";
  if (mail && (mail.length > 254 || !validateEmail(mail).valid)) return { error: "Please check the email address." };
  return { value: { name: name.value, phone, mail } };
};

const getInfo = async (req, res) => {
  try {
    const info = await getBookingFormService().pageInfo(req.bookingClinic);
    if (!info) return sendError(res, bookingRules.MESSAGES.not_set_up, 503);
    return sendSuccess(res, "Booking page", info);
  } catch (error) {
    return sendServerError(res, error);
  }
};

const getCalendar = async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!isDate(from) || !isDate(to) || from > to) return sendError(res, "Use dates like 2026-12-21.");
    const pick = checkPick(req.query);
    if (pick.error) return sendError(res, pick.error);
    const booking = await open(req, res);
    if (!booking) return undefined;
    const out = await getBookingFormService().calendar({ clinicId: req.publicClinicId, from, to, booking, pick: pick.value });
    return out.error ? sendError(res, out.error, 409, { reason: "bad_service" }) : sendSuccess(res, "Calendar", out);
  } catch (error) {
    return sendServerError(res, error);
  }
};

const getTimes = async (req, res) => {
  try {
    if (!isDate(req.query.date)) return sendError(res, "Use a date like 2026-12-21.");
    const pick = checkPick(req.query);
    if (pick.error) return sendError(res, pick.error);
    const booking = await open(req, res);
    if (!booking) return undefined;
    const out = await getBookingFormService().times({ clinicId: req.publicClinicId, date: req.query.date, booking, pick: pick.value });
    return out.error ? sendError(res, out.error, 409, { reason: "bad_service" }) : sendSuccess(res, "Times", out);
  } catch (error) {
    return sendServerError(res, error);
  }
};

const getNextFree = async (req, res) => {
  try {
    const { from } = req.query;
    if (from && !isDate(from)) return sendError(res, "Use a date like 2026-12-21.");
    const pick = checkPick(req.query);
    if (pick.error) return sendError(res, pick.error);
    const booking = await open(req, res);
    if (!booking) return undefined;
    const out = await getBookingFormService().nextFree({ clinicId: req.publicClinicId, from, booking, pick: pick.value });
    return out.error ? sendError(res, out.error, 409, { reason: "bad_service" }) : sendSuccess(res, "Next free time", out);
  } catch (error) {
    return sendServerError(res, error);
  }
};

/** An unknown or expired code is not an error for the customer: the form just stays empty. */
const getCustomer = async (req, res) => {
  try {
    const link = req.body && req.body.link;
    const known = isCode(link) ? await getBookingLinkService().customerOf(req.publicClinicId, link) : null;
    return sendSuccess(res, "Customer", known ? { known: true, name: known.name, phone_hint: hidePhone(known.phone) } : { known: false });
  } catch (error) {
    return sendServerError(res, error);
  }
};

const book = async (req, res) => {
  try {
    const body = req.body || {};
    const pick = checkPick(body);
    if (pick.error) return sendError(res, pick.error);
    const customer = await customerFrom(req);
    if (customer.error) return sendError(res, customer.error);
    const booking = await open(req, res);
    if (!booking) return undefined;
    const time = bookingRules.checkBookingTime({ value: body.booking_time, ...booking });
    if (!time.ok) return sendError(res, time.error);

    const clinicId = req.publicClinicId;
    const { name, phone, mail } = customer.value;
    const service = getAppointmentService();
    if (await service.futureBookingsOf(clinicId, phone) >= MAX_FUTURE_BOOKINGS) {
      return sendError(res, `This phone number already has ${MAX_FUTURE_BOOKINGS} upcoming bookings. Please contact us to book more.`, 409, { reason: "limit" });
    }
    const out = await service.book({
      clinicId, booking, source: "form", userId: null,
      fields: { name, phone, mail, booking_time: time.value, service: pick.value.other, services: pick.value.serviceIds, person: pick.value.person },
    });
    if (out.kind === "confirming") return sendSuccess(res, out.message, { status: "confirming", message: out.message }, 202);
    if (out.kind !== "booked") return sendError(res, out.message, 409, { reason: out.kind });

    const a = out.appointment;
    const bookingId = out.result.bookingId;
    await createAuditLog({
      action: AUDIT_ACTIONS.APPOINTMENT_BOOKED, userId: null, clinicId, entityType: "appointment", entityId: bookingId || null,
      details: { name, phone, service: a.service_name, booking_time: time.value }, ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "Appointment booked", {
      status: "booked", bookingId, service_name: a.service_name, staff_name: a.staff_name || null,
      starts_at: a.starts_at, ends_at: a.ends_at, duration_minutes: a.duration_minutes, name,
    }, 201);
  } catch (error) {
    return sendServerError(res, error);
  }
};

const joinWaitingList = async (req, res) => {
  try {
    const body = req.body || {};
    if (!isDate(body.date)) return sendError(res, "Please pick a date.");
    const pick = checkPick(body);
    if (pick.error) return sendError(res, pick.error);
    const customer = await customerFrom(req);
    if (customer.error) return sendError(res, customer.error);
    const booking = await open(req, res);
    if (!booking) return undefined;
    const { name, phone, mail } = customer.value;
    const out = await getWaitingListService().join({
      clinicId: req.publicClinicId, date: body.date, booking, pick: pick.value, part: body.part_of_day, name, phone, email: mail || null,
    });
    if (out.error) return sendError(res, out.error, out.status);
    return sendSuccess(res, "You're on the waiting list.", { status: "waiting", date: body.date }, 201);
  } catch (error) {
    return sendServerError(res, error);
  }
};

/** The phone number of a WhatsApp link stands in for a typed one (find, reschedule, cancel). */
const phoneFromLink = async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.phone && body.link) {
      const known = await getBookingLinkService().customerOf(req.publicClinicId, body.link);
      if (!known) return sendError(res, "Your link has expired. Please type your phone number.");
      req.body = { ...body, phone: known.phone };
    }
    return next();
  } catch (error) {
    return sendServerError(res, error);
  }
};

/** One booking, for its owner only. Says nothing about WHY it wasn't found. */
const find = async (req, res) => {
  try {
    const { bookingId, phone } = req.body || {};
    const clinicId = req.publicClinicId;
    const v = bookingId && phone ? await getVerifiedAppointment(bookingId, phone, clinicId) : null;
    if (!v || !isEligibleAppointment(v)) return sendSuccess(res, "Not found", { status: "not_found" });
    const code = String(v.bookingId).trim().toUpperCase();
    const row = (await getAppointmentService().detailsByCode(clinicId, [code])).get(code);
    return sendSuccess(res, "Found", {
      status: "found", bookingId: code, name: v.name || "", service_name: v.service || "", date: v.date || "", time: v.time || "",
      starts_at: row ? row.starts_at : null, staff_name: row ? row.staff_name : null, person: row ? row.team_member_id : null,
      duration_minutes: row ? row.duration_minutes : null,
      services: row && Array.isArray(row.services) ? row.services.map((s) => s.id) : row && row.service_id ? [row.service_id] : [],
    });
  } catch (error) {
    return sendServerError(res, error);
  }
};

const getMoveTimes = async (req, res) => {
  try {
    const { bookingId, phone, date } = req.body || {};
    if (!isDate(date)) return sendError(res, "Please pick a date.");
    const clinicId = req.publicClinicId;
    const v = bookingId && phone ? await getVerifiedAppointment(bookingId, phone, clinicId) : null;
    if (!v || !isEligibleAppointment(v)) return sendError(res, "Unable to verify this appointment. Please check your Booking ID and phone number.");
    const booking = await open(req, res);
    if (!booking) return undefined;
    const form = getBookingFormService();
    const out = await form.moveTimes({ clinicId, date, booking, bookingCode: v.bookingId })
      || await form.times({ clinicId, date, booking, pick: { serviceIds: [], other: v.service || "", person: null } }); // older booking without a record
    return out.error ? sendError(res, out.error, 409, { reason: "bad_service" }) : sendSuccess(res, "Times", out);
  } catch (error) {
    return sendServerError(res, error);
  }
};

module.exports = {
  getInfo, getCalendar, getTimes, getNextFree, getCustomer, book, joinWaitingList, phoneFromLink, find, getMoveTimes, fullPhone, MAX_FUTURE_BOOKINGS,
};
