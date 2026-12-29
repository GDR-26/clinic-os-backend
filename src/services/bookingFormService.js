/**
 * ============================================================
 * FILE: src/services/bookingFormService.js
 * PURPOSE: What the new online booking form needs, for any business: its public page details, free
 *          times for the picked services and person, the calendar colours and "next free time".
 *
 * WHY THIS FILE EXISTS:
 * The old form knew one clinic and one service at a time. Here a visit can have several services, the
 * customer can ask for one person or "Anyone", and every answer comes from the business's own settings.
 *
 * HOW IT CONNECTS:
 *  - Controllers: publicBookingController (customers), staffBookingController (the staff app).
 *  - appointmentService decides who is free from Replyo's records; n8n then reads the Google calendars.
 *  - `clinicId` is always decided by the middleware, never by the browser.
 *
 * COST: every call to googleTimes() is one n8n run, so the calendar colours use our own records only and
 * "next free time" reads Google for at most NEXT_FREE_READS days.
 * ============================================================
 */
const bookingRules = require("./bookingRulesService");
const { inSupabase } = require("../config/bookingStore");
const calendarRules = require("./calendarRules");
const { SETTINGS_COLUMNS, todayIn, addDays, isUuid, cleanLine } = require("./businessSettingsService");
const { staffLabel } = require("./teamService");
const { durationOf } = require("./appointmentRules");
const { MAX_SERVICES, MESSAGES } = require("./appointmentService");

const NEXT_FREE_READS = 5;
const MAX_DAYS = 62; // one calendar question

/**
 * checkPick - what the customer ticked: { value: { serviceIds, other, person } } or { error }.
 * services = list of ids (or "id,id" in a web address), other = a service typed by hand ("something else"),
 * person = a team member's id, or empty for anyone.
 */
const checkPick = (input = {}) => {
  const raw = typeof input.services === "string" ? input.services.split(",").filter(Boolean) : input.services;
  const person = input.person === undefined || input.person === null || input.person === "" ? null : input.person;
  if (person !== null && !isUuid(person)) return { error: "Please choose the person again." };
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) return { error: MESSAGES.bad_service };
  const ids = [...new Set((raw || []).map((s) => String(s).toLowerCase()))];
  if (!ids.every(isUuid)) return { error: MESSAGES.bad_service };
  if (ids.length > MAX_SERVICES) return { error: `You can choose up to ${MAX_SERVICES} services for one visit.` };
  if (ids.length) return { value: { serviceIds: ids, other: null, person: person && person.toLowerCase() } };
  const other = cleanLine(input.other === undefined ? null : input.other, "Service", 80, { required: true });
  if (other.error) return { error: "Please choose a service." };
  return { value: { serviceIds: [], other: other.value, person: person && person.toLowerCase() } };
};

const createBookingFormService = ({ db, n8n, appointments, now = () => new Date(), log = console } = {}) => {
  /** The business's booking rules { settings, closedDates }, or null when Settings were never saved. */
  const loadRules = async (clinicId) => {
    const { data: settings, error } = await db.from("business_settings").select(SETTINGS_COLUMNS).eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    if (!settings) return null;
    const { data: closed, error: e2 } = await db.from("business_closed_dates").select("closed_on, reason")
      .eq("clinic_id", clinicId).gte("closed_on", todayIn(bookingRules.effectiveRules(settings).timezone, now()));
    if (e2) throw e2;
    return { settings, closedDates: closed || [] };
  };

  /** The public page: only what the business shows its customers anyway. No prices, emails or calendars. */
  const pageInfo = async (clinic) => {
    const booking = await loadRules(clinic.id);
    if (!booking) return null;
    const { data: items, error } = await db.from("business_catalog_items").select("id, name, category, duration_minutes, is_active")
      .eq("clinic_id", clinic.id).eq("item_type", "service").eq("is_active", true);
    if (error) throw error;
    const team = (await appointments.loadTeam(clinic.id, todayIn(bookingRules.effectiveRules(booking.settings).timezone, now())))
      .filter((m) => m.bookable !== false)
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || String(a.display_name).localeCompare(String(b.display_name)));
    const { settings } = booking;
    const word = staffLabel(settings.business_type);
    const { services: _names, ...hours } = bookingRules.publicBookingInfo({ ...booking, services: [], now: now() });
    return {
      business: {
        name: clinic.name, phone: clinic.phone || settings.handover_phone || null, address: clinic.address || null,
        maps_url: settings.maps_url || null, type: settings.business_type, person_word: word.one, people_word: word.many,
      },
      ...hours,
      max_services: MAX_SERVICES,
      services: (items || []).map((s) => ({ id: s.id, name: s.name, category: s.category || null, minutes: durationOf(s) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      people: team.map((m) => ({ id: m.id, name: m.display_name, all_services: m.all_services !== false, services: m.all_services !== false ? [] : m.service_ids })),
    };
  };

  /**
   * googleTimes - the times of an availability() answer that are also free in the Google calendars.
   * Returns { slots: [{ value, display, ms, lanes }], unreadable }. One n8n run.
   */
  const googleTimes = async (clinicId, date, a) => {
    if (!a.slots.length) return { slots: [], unreadable: false };
    const { day } = a;
    const main = await appointments.mainCalendar(clinicId);
    if (!main && inSupabase()) { // no calendar of its own: never look at another one
      log.error("free times: this business has no main Google calendar");
      return { slots: [], unreadable: true };
    }
    const result = await n8n.getAvailableSlots(date, clinicId, {
      hours: day.ranges.join(","), step: day.step, tz_offset: day.offset, duration: a.duration,
      ...(main ? { main_calendar: main, calendars: calendarRules.calendarsOf(a.lanes, main).join(",") } : {}),
    });
    if (result && Array.isArray(result.calendars)) return appointments.withCalendars({ clinicId, a, calendars: result.calendars, main });
    const free = new Set(bookingRules.keepOffered(result && result.available, { ...day, slots: a.slots }).map((s) => s.value));
    return { slots: a.slots.filter((s) => free.has(s.value)), unreadable: false };
  };

  const plain = (slots) => slots.map(({ value, display }) => ({ value, display }));

  /**
   * times - the free times of one day for a visit. { date, available, state, message }:
   * state = open | full | closed | off (nobody who does this works that day) | unknown (Google unreadable).
   */
  const times = async ({ clinicId, date, booking, pick, notice }) => {
    const a = await appointments.availability({
      clinicId, date, booking, serviceIds: pick.serviceIds, serviceName: pick.other, person: pick.person, notice,
    });
    return answerFor(clinicId, date, booking, a);
  };

  const answerFor = async (clinicId, date, booking, a) => {
    if (a.badService) return { error: MESSAGES.bad_service };
    const { day } = a;
    if (day.reason) {
      const state = day.reason === "too_soon" ? "full" : "closed";
      return { date, available: [], state, message: bookingRules.reasonMessage(day.reason, booking.settings, day.note) };
    }
    if (a.nobody) return { date, available: [], state: "off", message: "Not available on this day. Please pick another date." };
    const g = await googleTimes(clinicId, date, a);
    if (g.unreadable) {
      log.error("booking form: no calendar could be read"); // no addresses in the log
      return { date, available: [], state: "unknown", message: MESSAGES.calendar_unreadable };
    }
    const available = plain(g.slots);
    return { date, available, state: available.length ? "open" : "full", message: available.length ? null : "No free times left on this day." };
  };

  /** Free times for moving one booking (same person, same length). null = no record, use times(). */
  const moveTimes = async ({ clinicId, date, booking, bookingCode, notice }) => {
    const a = await appointments.timesForReschedule({ clinicId, date, booking, bookingCode, notice });
    if (!a) return null;
    return { ...(await answerFor(clinicId, date, booking, a)), staff_name: a.row.staff_name || null, duration_minutes: a.duration };
  };

  /** Calendar colours from `from` to `to` (own records only), cut to what can be booked at all. */
  const calendar = async ({ clinicId, from, to, booking, pick, notice }) => {
    const r = bookingRules.effectiveRules(booking.settings);
    const today = todayIn(r.timezone, now());
    const last = addDays(today, r.ahead);
    const start = from < today ? today : from;
    const end = [to, last, addDays(start, MAX_DAYS)].sort()[0];
    if (start > end) return { days: {} };
    const out = await appointments.dayStates({
      clinicId, from: start, to: end, booking, serviceIds: pick.serviceIds, serviceName: pick.other, person: pick.person, notice,
    });
    return out.badService ? { error: MESSAGES.bad_service } : { days: out.days };
  };

  /**
   * nextFree - the first free time from `from` on. Our own records skip the full and closed days; then
   * Google is read for at most NEXT_FREE_READS days. { found: { date, value, display } } or { found: null, message }.
   */
  const nextFree = async ({ clinicId, from, booking, pick, notice }) => {
    const r = bookingRules.effectiveRules(booking.settings);
    const today = todayIn(r.timezone, now());
    const last = addDays(today, r.ahead);
    const start = from && from > today ? from : today;
    const days = {};
    for (let a = start; a <= last; a = addDays(a, MAX_DAYS + 1)) {
      const part = await calendar({ clinicId, from: a, to: last, booking, pick, notice });
      if (part.error) return part;
      Object.assign(days, part.days);
    }
    const open = Object.keys(days).filter((d) => days[d] === "open").sort();
    for (const date of open.slice(0, NEXT_FREE_READS)) {
      const t = await times({ clinicId, date, booking, pick, notice });
      if (t.error) return t;
      if (t.state === "unknown") return { found: null, message: t.message };
      if (t.available.length) return { found: { date, ...t.available[0] } };
    }
    return {
      found: null,
      message: open.length > NEXT_FREE_READS
        ? "The next days are full. Please pick a later date in the calendar."
        : `No free times in the next ${r.ahead} days.`,
    };
  };

  return { loadRules, pageInfo, googleTimes, times, moveTimes, calendar, nextFree };
};

let real = null;
const getBookingFormService = () => {
  if (!real) {
    real = createBookingFormService({
      db: require("../config/supabase"), n8n: require("./n8nService"), appointments: require("./appointmentService").getAppointmentService(),
    });
  }
  return real;
};

module.exports = { createBookingFormService, getBookingFormService, checkPick, NEXT_FREE_READS, MAX_DAYS };
