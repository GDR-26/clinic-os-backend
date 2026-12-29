/**
 * ============================================================
 * FILE: src/services/bookingEngine.js
 * PURPOSE: Everything appointmentService asks from outside: the Google Calendar event of a booking, and
 *          reading a booking back by its ID or phone number.
 *
 * TWO WAYS, ONE SWITCH (src/config/bookingStore.js):
 *   old way  n8n's Form Book / Reschedule / Cancel / Find workflows, which also use the Google Sheet.
 *            Passed on to n8nService exactly as before.
 *   new way  n8n's one workflow "Replyo Calendar" only touches Google. It has no business inside: which
 *            calendar, which times and which words all come from here. Bookings are read from Supabase.
 *
 * WHY ASKING TWICE IS SAFE (new way):
 *  - An event's Google id is made from our own record id, so Google refuses a second copy.
 *  - A move or a cancel that already happened answers "done" again.
 *  So when an answer gets lost, the checker in appointmentService simply asks again.
 *
 * ANSWERS (new way):  makeEvent   { status: "booked", bookingId, eventId } | slot_taken | not_done | unknown
 *                     moveEvent   { status: "rescheduled", eventId }       | slot_taken | not_done | unknown
 *                     removeEvent { status: "cancelled" }                  | failed | unknown
 * not_done / failed = certain that nothing was changed. A thrown error = unknown.
 * ============================================================
 */
const { inSupabase } = require("../config/bookingStore");
const { calendarsOf } = require("./calendarRules");
const { todayIn } = require("./businessSettingsService");
const { localToInstant, offsetText, effectiveRules } = require("./bookingRulesService");

const SORRY = {
  not_done: "We couldn't reach the calendar, so nothing was changed. Please try again in a few minutes.",
  not_found: "We couldn't find this booking. Please check the Booking ID.",
};

/** Google allows our own event ids: 5 to 1024 letters a-v and digits. A record id without its dashes fits. */
const eventIdFor = (rowId) => String(rowId).toLowerCase().replace(/[^0-9a-f]/g, "");

/** What the team sees in Google Calendar. "Ref" is how a booking is recognised again. */
const eventOf = (row, startsAt, endsAt) => ({
  summary: `Service: ${row.service_name} - Name: ${row.customer_name}`,
  description: [
    `Booking ID: ${row.booking_code}`, `Name: ${row.customer_name}`, `Phone number: ${row.customer_phone}`, `Service: ${row.service_name}`,
    row.staff_name ? `With: ${row.staff_name}` : "", `Ref: ${row.id}`,
  ].filter(Boolean).join("\n"),
  start: { dateTime: startsAt }, end: { dateTime: endsAt }, status: "confirmed",
});

const createBookingEngine = ({ db, n8n, isNew = inSupabase, list, log = console }) => {
  /** The calendars that must be free: the business's main one and, if they have one, the person's own. */
  const toRead = (row, main) => [main, ...calendarsOf([{ calendarId: row.calendar_id }], main)].filter(Boolean);

  /** One question to n8n "Replyo Calendar". An answer that proves nothing was done never becomes "unknown". */
  const ask = async (clinicId, body) => {
    if (!body.calendar_id) { log.error("calendar: this business has no main Google calendar"); return { status: "not_done" }; }
    try {
      const r = await n8n.calendarEvent(body, clinicId);
      return r && typeof r === "object" && r.status ? r : { status: "unknown" };
    } catch (e) {
      if (!n8n.certainlyNotDone(e)) throw e;
      log.error("calendar: n8n 'Replyo Calendar' did not take the request", e.status || (e.cause && e.cause.code) || "");
      return { status: "not_done" };
    }
  };

  const requestFor = ({ row, startsAt, endsAt, main, ignore = "", check = true }) => ({
    appointment_id: row.id, calendar_id: row.calendar_id || main, from: startsAt, to: endsAt,
    calendars: check ? toRead(row, main) : [], ignore: String(ignore).toLowerCase().split(",").filter(Boolean),
    own: [row.id, row.booking_code, row.calendar_event_id].filter(Boolean).map((v) => String(v).toLowerCase()),
    event: eventOf(row, startsAt, endsAt),
  });

  const notDone = (status) => ({ status, message: status === "slot_taken" ? "Slot not available" : SORRY.not_done });

  const makeEvent = async ({ clinicId, row, main, ignore }) => {
    const q = requestFor({ row, startsAt: row.starts_at, endsAt: row.ends_at, main, ignore });
    const r = await ask(clinicId, { action: "create", ...q, event: { id: eventIdFor(row.id), ...q.event } });
    if (r.status === "done") return { status: "booked", bookingId: row.booking_code, eventId: r.event_id || eventIdFor(row.id), Email: row.customer_email || "" };
    return ["slot_taken", "not_done"].includes(r.status) ? notDone(r.status) : { status: "unknown" };
  };

  /** Google's id of a booking made before ids were saved: looked up in the calendars of its day. null = no event there. */
  const findEvent = async (clinicId, row, main) => {
    if (row.calendar_event_id) return row.calendar_event_id;
    const { data, error } = await db.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    const tz = effectiveRules(data || {}).timezone;
    const date = todayIn(tz, new Date(row.starts_at));
    const r = await n8n.getAvailableSlots(date, clinicId, {
      hours: "00:00-23:30", step: 30, tz_offset: offsetText(localToInstant(date, 720, tz).offset), duration: 30,
      main_calendar: main, calendars: calendarsOf([{ calendarId: row.calendar_id }], main).join(","),
    });
    const calendars = r && Array.isArray(r.calendars) ? r.calendars : null;
    if (!calendars || !calendars.length || calendars.some((c) => !c.ok)) throw new Error("calendar could not be read");
    const hit = calendars.flatMap((c) => c.events || []).find((e) => String(e.ref || "").toLowerCase() === row.id
      || (row.booking_code && String(e.code || "").toUpperCase() === row.booking_code));
    return hit ? hit.id : null;
  };

  /** New start and end of an event. An event that somebody deleted in Google is made again. */
  const moveEvent = async ({ clinicId, row, startsAt, endsAt, main, ignore, check = true }) => {
    if (!(row.calendar_id || main)) return notDone("not_done");
    const q = requestFor({ row, startsAt, endsAt, main, ignore, check });
    const eventId = await findEvent(clinicId, row, main);
    let r = eventId ? await ask(clinicId, { action: "move", ...q, event_id: eventId }) : { status: "missing" };
    if (r.status === "missing") r = await ask(clinicId, { action: "create", ...q }); // Google picks a new id
    if (r.status === "done") return { status: "rescheduled", bookingId: row.booking_code, eventId: r.event_id || eventId };
    return ["slot_taken", "not_done"].includes(r.status) ? notDone(r.status) : { status: "unknown" };
  };

  const removeEvent = async ({ clinicId, row, main }) => {
    if (!(row.calendar_id || main)) return { status: "failed", message: SORRY.not_done };
    const eventId = await findEvent(clinicId, row, main);
    if (!eventId) return { status: "cancelled", bookingId: row.booking_code };
    const r = await ask(clinicId, { action: "cancel", calendar_id: row.calendar_id || main, event_id: eventId, appointment_id: row.id });
    if (r.status === "done" || r.status === "missing") return { status: "cancelled", bookingId: row.booking_code };
    return r.status === "not_done" ? { status: "failed", message: SORRY.not_done } : { status: "unknown" };
  };

  return {
    isNew, makeEvent, moveEvent, removeEvent,
    // The old way, unchanged. Only findAppointment has a new way behind the same name.
    bookAppointment: (...a) => n8n.bookAppointment(...a),
    rescheduleAppointment: (...a) => n8n.rescheduleAppointment(...a),
    cancelAppointment: (...a) => n8n.cancelAppointment(...a),
    changeAppointmentLength: (...a) => n8n.changeAppointmentLength(...a),
    findAppointment: (code, phone, clinicId) => (isNew() ? list().find(clinicId, { code, phone }) : n8n.findAppointment(code, phone, clinicId)),
  };
};

let real = null;
const getBookingEngine = () => {
  if (!real) {
    real = createBookingEngine({
      db: require("../config/supabase"), n8n: require("./n8nService"), list: () => require("./bookingListService").getBookingListService(),
    });
  }
  return real;
};

module.exports = { createBookingEngine, getBookingEngine, eventIdFor, eventOf, SORRY };
