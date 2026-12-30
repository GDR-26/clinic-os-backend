/**
 * ============================================================
 * FILE: src/services/appointmentService.js
 * PURPOSE: Multi-staff Part 2. The booking record (Supabase table `appointments`) and everything that
 * writes it: free times per person, booking, rescheduling, cancelling, attendance, and the checker
 * that settles bookings whose n8n outcome is unknown.
 *
 * THE ORDER IS ALWAYS: save in Supabase FIRST (the database refuses overlapping times for one person),
 * then ask n8n to make the Calendar event / Sheet row and send the messages.
 *
 * WHEN N8N'S OUTCOME IS UNKNOWN (timeout, error, odd answer):
 *   - the row is marked check_state 'waiting' and keeps holding its time (never freed on a guess)
 *   - the customer is told "we're still confirming" (never "failed": it may have worked)
 *   - checkWaiting() (every 5 min, see startBookingCheckerIfEnabled) reads the Sheet back through n8n
 *     Find and settles the row only on clear evidence; otherwise 'needs_review': admins get one email
 *     and answer in the app ("Bookings to check"). Only an admin's answer frees an uncertain time.
 *   - a reschedule holds the NEW time in a separate "hold" row while the booking keeps its OLD time.
 *     complete_reschedule() (SQL) swaps them in one step once the move is proven.
 *
 * NEW BOOKING FORM (2026-12-28): one visit can have up to 4 services (saved in `services`, lengths added
 * up, one person does them all), the customer can ask for one person, staff can change how long a visit
 * takes (changeLength), and freeing a time calls onFreed so the waiting list is checked.
 *
 * THE NEW WAY (BOOKING_STORE, 2026-12-29): the same order, but Replyo makes the Booking ID and sends the
 * messages, and n8n only makes the Calendar event (see bookingEngine.js). Asking n8n twice is then
 * harmless, so an unknown outcome is settled by asking again after two minutes, not by reading the Sheet.
 *
 * TENANT SAFETY: every query filters by the clinic id the caller passes (decided by middleware or by
 * the row itself in the checker, never by a browser or the AI); the database foreign keys also refuse
 * links to another business's person, service, login or booking.
 * ============================================================
 */
const rules = require("./appointmentRules");
const { daySlots, effectiveRules } = require("./bookingRulesService");
const calendarRules = require("./calendarRules");
const { randomUUID } = require("node:crypto");
const { newBookingCode } = require("../utils/bookingCode");
const { eventIdFor, SORRY } = require("./bookingEngine");
const { addDays, todayIn, isUuid } = require("./businessSettingsService");

const ROW_COLUMNS = "id, clinic_id, booking_code, lane, team_member_id, staff_name, service_id, service_name, duration_minutes, "
  + "starts_at, ends_at, customer_name, customer_phone, customer_email, status, check_state, check_reason, check_attempts, "
  + "checked_at, alerted_at, sent_to_n8n_at, hold_for, source, calendar_id, calendar_event_id, created_by, created_at, updated_at, services";

const CHECK_AFTER_MS = 10 * 60000;  // give n8n 10 minutes to finish before reading the Sheet back
const ASK_AGAIN_AFTER_MS = 2 * 60000; // new way: n8n's part takes seconds, so ask again soon
const RECHECK_GAP_MS = 4 * 60000;   // one look per row per checker round, even with two backends
const MAX_ATTEMPTS = 6;             // n8n Find unreachable this many times -> needs review
const CHECK_BATCH = 20;
const MAX_SERVICES = 4;             // in one visit (the database refuses more)
const MIN_VISIT = 5;                // minutes
const MAX_VISIT = 720;

const MESSAGES = {
  confirming: "We're still confirming this. You'll get a WhatsApp confirmation if it went through. Please don't book again.",
  change_confirming: "We're still confirming your change. You'll get a WhatsApp message if it went through. Please don't try again yet.",
  cancel_confirming: "We're still confirming your cancellation. You'll get a WhatsApp message if it went through. Please don't try again yet.",
  taken: "Sorry, this time was just booked. Please choose another time.",
  taken_person: (name) => `Sorry, ${name} was just booked at this time. Please choose another time.`,
  bad_service: "Please choose the services again. The list has changed.",
  nobody: "Nobody is taking bookings for this service at that time. Please choose another time.",
  calendar_unreadable: "We can't load the free times right now. Please try again in a few minutes.",
  overlap_self: "Pick a time that doesn't overlap the current booking, or cancel it and book again.",
  in_progress: "A change to this booking is still being confirmed. Please try again later.",
};

const isOverlapError = (e) => e && e.code === "23P01";
const isUniqueError = (e) => e && e.code === "23505";

/**
 * Runs one save again when the database cancelled it only because two people saved at the same moment
 * (40P01 "deadlock detected", normal for the no-overlap rule). A cancelled save wrote nothing, so this
 * is safe. Still cancelled after 4 tries = someone else is taking this very time, reported as an overlap.
 */
const saveAgain = async (save) => {
  for (let i = 0; i < 4; i++) {
    const out = await save();
    if (!out.error || out.error.code !== "40P01") return out;
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 80));
  }
  return { data: null, error: { code: "23P01" } };
};

/** "Cleaning + Whitening": the visit's name in Google, the Sheet and messages (the database keeps 120 letters). */
const visitName = (services) => {
  const name = services.map((s) => s.name).join(" + ");
  return name.length > 120 ? `${name.slice(0, 117)}...` : name;
};

const createAppointmentService = ({
  db, n8n, now = () => new Date(), notifyAdmins = async () => false, log = console,
  onFreed = async () => {}, onBooked = async () => {}, // the waiting list listens here
  messageFor = async () => "", // the customer's WhatsApp confirmation (bookingMessageService)
  onChanged = async () => {}, // new way: { row, kind } after a change is saved: the customer's message, the spare Sheet copy
} = {}) => {
  /** The new way: Supabase leads and n8n only touches Google. */
  const leads = () => Boolean(n8n.isNew && n8n.isNew());

  /** kind = booked | moved | cancelled | attended | not_attended. Nobody waits for this and it can't break a booking. */
  const changed = (row, kind) => { if (leads() && row) tell(onChanged, { row, kind }); };

  /** Tell the waiting list or the message sender. Never lets their trouble reach the booking that caused it. */
  const tell = async (listener, ...args) => {
    try { await listener(...args); } catch (e) { log.error("after a booking change: a follow-up step failed", (e && (e.code || e.name)) || "unknown"); }
  };

  /** The WhatsApp confirmation n8n sends. Its trouble never stops a booking: n8n then sends its own short text. */
  const confirmationOf = async (clinicId, row, kind, code) => {
    try { return await messageFor({ clinicId, row, kind, code }); } catch (e) { log.error("booking: no confirmation text", (e && (e.code || e.name)) || "unknown"); return ""; }
  };

  /** Every row of a query, in pages: Supabase returns at most 1,000 rows at a time. */
  const allRows = async (query) => {
    const out = [];
    for (let i = 0; ; i += 1000) {
      const { data, error } = await query().range(i, i + 999);
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < 1000) return out;
    }
  };

  // ─────────────────────────────────────────
  // Reading
  // ─────────────────────────────────────────
  const loadTeam = async (clinicId, fromDate) => {
    const { data: members, error } = await db.from("team_members")
      .select("id, display_name, bookable, weekly_hours, all_services, sort_order, calendar_id").eq("clinic_id", clinicId);
    if (error) throw error;
    if (!members || members.length === 0) return [];
    const { data: links, error: e2 } = await db.from("team_member_services").select("team_member_id, service_id").eq("clinic_id", clinicId);
    if (e2) throw e2;
    const { data: off, error: e3 } = await db.from("team_member_time_off")
      .select("team_member_id, starts_on, ends_on").eq("clinic_id", clinicId).gte("ends_on", fromDate);
    if (e3) throw e3;
    return members.map((m) => ({
      ...m,
      service_ids: (links || []).filter((l) => l.team_member_id === m.id).map((l) => String(l.service_id).toLowerCase()),
      time_off: (off || []).filter((t) => t.team_member_id === m.id),
    }));
  };

  /** The service by name from Services & prices (active ones), or null (then 30 min, "all services" people). */
  const findService = async (clinicId, name) => {
    const wanted = String(name || "").trim().toLowerCase();
    if (!wanted) return null;
    const { data, error } = await db.from("business_catalog_items")
      .select("id, name, duration_minutes, is_active").eq("clinic_id", clinicId).eq("item_type", "service");
    if (error) throw error;
    const hit = (data || []).find((s) => s.is_active !== false && String(s.name || "").trim().toLowerCase() === wanted);
    return hit ? { id: String(hit.id).toLowerCase(), name: hit.name, duration_minutes: hit.duration_minutes } : null;
  };

  /**
   * visitFor - what the customer picked, from this business's own active services.
   * serviceIds = the new form's ticks; without them, `serviceName` as before (old form, staff, "something else").
   * Returns { services: [{ id, name, minutes }], service, duration, name } or { bad: true }.
   */
  const visitFor = async (clinicId, { serviceIds, serviceName }) => {
    if (!serviceIds || !serviceIds.length) {
      const service = await findService(clinicId, serviceName);
      return { services: null, service, duration: rules.durationOf(service), name: String(serviceName || "").trim() };
    }
    const wanted = [...new Set(serviceIds.map((id) => String(id).toLowerCase()))];
    if (wanted.length > MAX_SERVICES || !wanted.every(isUuid)) return { bad: true };
    const { data, error } = await db.from("business_catalog_items")
      .select("id, name, duration_minutes, is_active").eq("clinic_id", clinicId).eq("item_type", "service").in("id", wanted);
    if (error) throw error;
    const services = wanted.map((id) => (data || []).find((s) => String(s.id).toLowerCase() === id && s.is_active !== false))
      .filter(Boolean).map((s) => ({ id: String(s.id).toLowerCase(), name: s.name, minutes: rules.durationOf(s) }));
    const duration = services.reduce((sum, s) => sum + s.minutes, 0);
    if (services.length !== wanted.length || duration > MAX_VISIT) return { bad: true };
    return { services, service: { id: services[0].id, name: services[0].name }, duration, name: visitName(services) };
  };

  /** Rows that hold a time around this date (a day either side covers every time zone). */
  const rowsAround = async (clinicId, date) => {
    const { data, error } = await db.from("appointments").select(ROW_COLUMNS)
      .eq("clinic_id", clinicId).in("status", rules.HOLDS)
      .gte("starts_at", `${addDays(date, -1)}T00:00:00Z`).lt("starts_at", `${addDays(date, 2)}T00:00:00Z`);
    if (error) throw error;
    return data || [];
  };

  const findByCode = async (clinicId, code) => {
    const c = String(code || "").trim().toUpperCase();
    if (!c) return null;
    const { data, error } = await db.from("appointments").select(ROW_COLUMNS)
      .eq("clinic_id", clinicId).eq("booking_code", c).maybeSingle();
    if (error) throw error;
    return data || null;
  };

  const waitingHoldOf = async (clinicId, appointmentId) => {
    const { data, error } = await db.from("appointments").select(ROW_COLUMNS)
      .eq("clinic_id", clinicId).eq("hold_for", appointmentId).eq("status", "pending").maybeSingle();
    if (error) throw error;
    return data || null;
  };

  const setRow = async (clinicId, id, patch, extra = {}) => {
    const { data, error } = await saveAgain(() => {
      let q = db.from("appointments").update({ ...patch, updated_at: now().toISOString() }).eq("id", id).eq("clinic_id", clinicId);
      for (const [k, v] of Object.entries(extra)) q = q.eq(k, v);
      return q.select(ROW_COLUMNS);
    });
    if (error) throw error;
    return (data && data[0]) || null;
  };

  // ─────────────────────────────────────────
  // Google calendars (which ones to use, which events to skip)
  // ─────────────────────────────────────────
  /** The business's main Google Calendar address, or "" while it isn't set (n8n then uses its old fixed one). */
  const mainCalendar = async (clinicId) => {
    const { data, error } = await db.from("business_settings").select("main_calendar_id").eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    return (data && data.main_calendar_id) || "";
  };

  /** Saved bookings (any status) behind the events n8n read: by our record id, Booking ID or Google's event id. */
  const rowsBehind = async (clinicId, calendars) => {
    const keys = calendars.flatMap((c) => (c && Array.isArray(c.events) ? c.events : [])).map(calendarRules.eventKeys);
    const found = new Map();
    for (const [column, name] of [["id", "ref"], ["booking_code", "code"], ["calendar_event_id", "eventId"]]) {
      const values = [...new Set(keys.map((k) => k[name]).filter(Boolean))].filter((v) => column !== "id" || isUuid(v));
      for (let i = 0; i < values.length; i += 50) {
        const { data, error } = await db.from("appointments").select(ROW_COLUMNS).eq("clinic_id", clinicId).in(column, values.slice(i, i + 50));
        if (error) throw error;
        for (const r of data || []) found.set(r.id, r);
      }
    }
    return [...found.values()];
  };

  /**
   * withCalendars - the free times of availability() cut down by the calendars n8n read.
   * Returns { slots, unreadable }.
   */
  const withCalendars = async ({ clinicId, a, calendars, main }) => calendarRules.keepCalendarFree({
    slots: a.slots, lanes: a.lanes, duration: a.duration, calendars, main, sharedLane: clinicId, offset: a.day.offset,
    rows: await rowsBehind(clinicId, calendars),
  });

  /**
   * ignoreFor - events at this time that n8n must NOT treat as "taken" when it checks the calendars one
   * last time: other people's bookings (the database keeps those apart) and cancelled bookings whose
   * event was left behind. Sent as text: "id,DENT-..,google-id,...". A booking without a person is
   * never ignored for someone else, and nothing but cancelled ones is ignored for it.
   */
  const ignoreFor = async (clinicId, row) => {
    const { data, error } = await db.from("appointments").select(ROW_COLUMNS)
      .eq("clinic_id", clinicId).in("status", [...rules.HOLDS, "cancelled"]).lt("starts_at", row.ends_at).gt("ends_at", row.starts_at);
    if (error) throw error;
    return (data || [])
      .filter((r) => r.id !== row.id && (r.status === "cancelled" || (row.team_member_id && r.team_member_id && r.lane !== row.lane)))
      .flatMap((r) => [r.id, r.booking_code, r.calendar_event_id]).filter(Boolean).join(",");
  };

  /**
   * askCalendar - the new way's question to Google. When many people book in the same second, somebody
   * else's event can reach the main calendar after our list of "not mine" events was made, and a free
   * person then looks taken. So after "slot_taken" the list is made again; only if it changed, ask again.
   * Safe to repeat: "slot_taken" means nothing was written.
   */
  const askCalendar = async (clinicId, row, ask) => {
    let ignore = await ignoreFor(clinicId, row);
    let result = await ask(ignore);
    for (let i = 0; i < 2 && result && result.status === "slot_taken"; i++) {
      const known = new Set(ignore.split(","));
      ignore = await ignoreFor(clinicId, row);
      if (!ignore.split(",").some((id) => !known.has(id))) break;
      result = await ask(ignore);
    }
    return result;
  };

  // ─────────────────────────────────────────
  // Free times
  // ─────────────────────────────────────────
  /**
   * availability - free start times on a date for a service (name, may be empty), from the business
   * rules (`booking` = { settings, closedDates }) plus people, their days off and saved bookings.
   * serviceIds = several services in one visit; person = only this team member's times.
   * Returns { day, service, services, visit, duration, lanes, slots } where slots carry the free lane ids,
   * or the same with badService: true when a picked service isn't in this business's list (any more).
   */
  const availability = async ({ clinicId, date, booking, serviceName, serviceIds, person = null, notice }) => {
    const day = daySlots({ date, ...booking, now: now(), notice });
    const visit = await visitFor(clinicId, { serviceIds, serviceName });
    if (visit.bad) return { day, slots: [], lanes: [], service: null, duration: rules.DEFAULT_DURATION, badService: true };
    const { service, services, duration } = visit;
    if (day.reason) return { day, slots: [], lanes: [], service, services, visit: visit.name, duration };
    const team = await loadTeam(clinicId, date);
    const lanes = lanesOf({ clinicId, date, day, team, visit, person });
    const rows = lanes.length ? await rowsAround(clinicId, date) : [];
    const slots = rules.freeSlots({ slots: day.slots, lanes, rows, duration, sharedLane: clinicId });
    return { day, service, services, visit: visit.name, duration, lanes, rows, slots, nobody: lanes.length === 0 };
  };

  /** Who can do this visit on this date. A chosen person narrows it to them (never swapped for someone else). */
  const lanesOf = ({ clinicId, date, day, team, visit, person }) => rules.lanesFor({
    clinicId, date, dayRanges: day.ranges, team,
    serviceIds: visit.services ? visit.services.map((s) => s.id) : visit.service ? [visit.service.id] : [],
  }).filter((l) => !person || l.memberId === person);

  /**
   * dayStates - for the form's calendar: { "2026-12-29": "open" | "full" | "off" | "closed" } from `from` to `to`,
   * from Replyo's own records only (no n8n, no Google), so it is cheap. "off" = nobody who does this visit
   * works that day. A day that looks open here can still turn out full once Google Calendar is read.
   */
  const dayStates = async ({ clinicId, from, to, booking, serviceName, serviceIds, person = null, notice }) => {
    const visit = await visitFor(clinicId, { serviceIds, serviceName });
    if (visit.bad) return { badService: true, days: {} };
    const team = await loadTeam(clinicId, from);
    const rows = await allRows(() => db.from("appointments").select("id, lane, status, starts_at, ends_at, hold_for")
      .eq("clinic_id", clinicId).in("status", rules.HOLDS)
      .gte("starts_at", `${addDays(from, -1)}T00:00:00Z`).lt("starts_at", `${addDays(to, 2)}T00:00:00Z`)
      .order("starts_at", { ascending: true }).order("id", { ascending: true }));
    const days = {};
    for (let date = from; date <= to; date = addDays(date, 1)) {
      const day = daySlots({ date, ...booking, now: now(), notice });
      if (day.reason) { days[date] = day.reason === "too_soon" ? "full" : "closed"; continue; }
      const lanes = lanesOf({ clinicId, date, day, team, visit, person });
      if (!lanes.length) { days[date] = "off"; continue; }
      days[date] = rules.freeSlots({ slots: day.slots, lanes, rows, duration: visit.duration, sharedLane: clinicId }).length ? "open" : "full";
    }
    return { days };
  };

  // ─────────────────────────────────────────
  // Booking
  // ─────────────────────────────────────────
  /**
   * book - fields { name, phone, mail, service, booking_time }; `booking` = business rules.
   * fields.services = ids of the picked services (then `service` isn't needed); person = the chosen team member.
   * Returns { kind: 'booked', result, appointment } | { kind: 'taken' | 'nobody' | 'confirming' | 'bad_service', message }.
   */
  const book = async ({ clinicId, booking, fields, notice, source = "form", userId = null }) => {
    const ms = Date.parse(fields.booking_time);
    const tz = effectiveRules(booking.settings).timezone;
    const date = todayIn(tz, new Date(ms));
    const phone = String(fields.phone);

    // The same customer trying the same time again while we wait for n8n: same answer, no second booking.
    const { data: same, error: sameError } = await db.from("appointments").select("id")
      .eq("clinic_id", clinicId).eq("customer_phone", phone).eq("starts_at", new Date(ms).toISOString())
      .eq("status", "pending").neq("check_state", "ok");
    if (sameError) throw sameError;
    if (same && same.length) return { kind: "confirming", message: MESSAGES.confirming };

    const person = fields.person || null;
    const a = await availability({ clinicId, date, booking, serviceName: fields.service, serviceIds: fields.services, person, notice });
    if (a.badService) return { kind: "bad_service", message: MESSAGES.bad_service };
    const visit = a.services ? a.visit : fields.service;
    const takenMessage = person && a.lanes[0] && a.lanes[0].name ? MESSAGES.taken_person(a.lanes[0].name) : MESSAGES.taken;
    if (a.nobody) return { kind: "nobody", message: MESSAGES.nobody };
    const slot = a.slots.find((s) => s.ms === ms);
    if (!slot) return { kind: "taken", message: takenMessage };

    const lanes = rules.orderLanes(a.lanes.filter((l) => slot.lanes.includes(l.id)), a.rows);
    const startIso = new Date(ms).toISOString();
    const endIso = new Date(ms + a.duration * 60000).toISOString();
    const main = await mainCalendar(clinicId);
    if (leads() && !main) {
      log.error("booking: this business has no main Google calendar");
      return { kind: "calendar", message: MESSAGES.calendar_unreadable };
    }

    // "Anyone": if n8n finds something in the first person's Google Calendar, the next free person is tried.
    for (const l of lanes) {
      const { data, error } = await addBooking({
        clinic_id: clinicId, lane: l.id, team_member_id: l.memberId, staff_name: l.name,
        service_id: a.service ? a.service.id : null, service_name: String(visit).slice(0, 120),
        ...(a.services ? { services: a.services } : {}),
        duration_minutes: a.duration, starts_at: startIso, ends_at: endIso,
        customer_name: String(fields.name).slice(0, 120), customer_phone: phone, customer_email: fields.mail || null,
        status: "pending", check_state: "waiting", check_reason: "book", sent_to_n8n_at: now().toISOString(),
        // The calendar really used is saved, so a later reschedule or cancel finds the event even if
        // the person's (or the business's) calendar address was changed in between.
        source, calendar_id: l.calendarId || main || null, created_by: userId,
      });
      if (isOverlapError(error)) continue; // someone took this person a moment ago: try the next one
      if (error) throw error;
      const out = await sendBooking({ clinicId, row: data, fields: { ...fields, service: visit }, phone, main });
      if (out.kind === "booked") await tell(onBooked, clinicId, phone, date);
      if (out.kind !== "taken") return out;
    }
    return { kind: "taken", message: takenMessage };
  };

  /** Saves a new booking. The new way gives it its Booking ID here (another one in the rare case it exists already). */
  const addBooking = async (values) => {
    for (let i = 0; ; i++) {
      const id = randomUUID();
      const own = leads() ? { id, booking_code: newBookingCode(), calendar_event_id: eventIdFor(id) } : {};
      const out = await saveAgain(() => db.from("appointments").insert({ ...values, ...own }).select(ROW_COLUMNS).single());
      if (!leads() || !isUniqueError(out.error) || i === 4) return out;
    }
  };

  /** The n8n half of one booking attempt: `row` is already saved and holds the time. */
  const sendBooking = async ({ clinicId, row, fields, phone, main }) => {
    let result;
    let outcome;
    try {
      result = leads() ? await askCalendar(clinicId, row, (ignore) => n8n.makeEvent({ clinicId, row, main, ignore })) : await n8n.bookAppointment({
        name: fields.name, phone, booking_time: fields.booking_time, service: fields.service, mail: fields.mail || "",
        // Real length, the person, and the calendars: calendar_id = where the event goes (empty = main).
        end_time: row.ends_at, duration_minutes: row.duration_minutes, staff_name: row.staff_name || "",
        calendar_id: row.calendar_id || "", main_calendar: main, ignore: await ignoreFor(clinicId, row),
        appointment_id: row.id, confirmation: await confirmationOf(clinicId, row, "booked"),
      }, clinicId);
      outcome = rules.bookOutcome(result);
    } catch (error) {
      log.error("booking: n8n outcome unknown", (error && error.name) || "unknown");
      outcome = "unknown";
    }

    if (outcome === "certain_fail") {
      await setRow(clinicId, row.id, { status: "failed", check_state: "ok", check_reason: null });
      if (result.status === "not_done") return { kind: "calendar", message: SORRY.not_done };
      return { kind: "taken", message: MESSAGES.taken };
    }
    if (outcome === "unknown") return { kind: "confirming", message: MESSAGES.confirming };

    try {
      const saved = await setRow(clinicId, row.id, {
        status: "booked", check_state: "ok", check_reason: null,
        booking_code: String(result.bookingId).trim().toUpperCase(), calendar_event_id: result.eventId || null,
      });
      changed(saved, "booked");
      return { kind: "booked", result, appointment: saved || row };
    } catch (error) {
      // n8n DID book it: the customer is told so. The row stays 'waiting' and the checker fills it in.
      log.error("booking: saved in n8n but the record update failed", (error && error.code) || "unknown");
      return { kind: "booked", result, appointment: row };
    }
  };

  // ─────────────────────────────────────────
  // Rescheduling
  // ─────────────────────────────────────────
  /** The lane (person or shared) of an existing booking, with that person's hours on `date`. */
  const laneOf = async (clinicId, row, date, dayRanges) => {
    if (!row.team_member_id) {
      return { id: row.lane, memberId: null, name: row.staff_name, calendarId: row.calendar_id, order: 0, ranges: rules.rangesOf(dayRanges) };
    }
    const team = await loadTeam(clinicId, date);
    const m = team.find((t) => t.id === row.team_member_id);
    if (!m) return { id: row.lane, memberId: null, name: row.staff_name, calendarId: row.calendar_id, order: 0, ranges: rules.rangesOf(dayRanges) };
    const [l] = rules.lanesFor({ clinicId, date, dayRanges, team: [{ ...m, bookable: true, all_services: true }] });
    return l || { ...m, id: row.lane, ranges: [] };
  };

  /**
   * reschedule - `n8nPayload` is what n8n gets today (bookingId, eventId, new_booking_time, phone, email).
   * Returns { kind: 'done', result } | { kind: 'passthrough', result } (no record: as before Part 2)
   *       | { kind: 'refused', result } (n8n's own certain refusal, passed on as before)
   *       | { kind: 'taken' | 'confirming' | 'in_progress' | 'overlap_self', message }.
   */
  const reschedule = async ({ clinicId, booking, bookingCode, newTime, notice, n8nPayload }) => {
    const row = await findByCode(clinicId, bookingCode);
    if (!row || !["booked", "pending"].includes(row.status)) {
      if (leads()) return { kind: "refused", result: { status: "not_found", message: SORRY.not_found } };
      if (!row) log.warn("reschedule: no saved record for this booking (made before Part 2?)");
      return { kind: "passthrough", result: await n8n.rescheduleAppointment({ ...n8nPayload, main_calendar: await mainCalendar(clinicId) }, clinicId) };
    }
    if (row.check_state !== "ok" || await waitingHoldOf(clinicId, row.id)) return { kind: "in_progress", message: MESSAGES.in_progress };

    const ms = Date.parse(newTime);
    const tz = effectiveRules(booking.settings).timezone;
    const date = todayIn(tz, new Date(ms));
    const day = daySlots({ date, ...booking, now: now(), notice });
    const lane = await laneOf(clinicId, row, date, day.ranges);
    const rows = (await rowsAround(clinicId, date)).filter((r) => r.id !== row.id);
    const free = rules.freeSlots({ slots: day.slots.filter((s) => s.ms === ms), lanes: [lane], rows, duration: row.duration_minutes, sharedLane: clinicId });
    if (!free.length) return { kind: "taken", message: MESSAGES.taken };
    const endMs = ms + row.duration_minutes * 60000;
    if (Date.parse(row.starts_at) < endMs && ms < Date.parse(row.ends_at)) return { kind: "overlap_self", message: MESSAGES.overlap_self };

    const { data: hold, error } = await saveAgain(() => db.from("appointments").insert({
      clinic_id: clinicId, lane: row.lane, team_member_id: row.team_member_id, staff_name: row.staff_name,
      service_id: row.service_id, service_name: row.service_name, duration_minutes: row.duration_minutes, services: row.services || null,
      starts_at: new Date(ms).toISOString(), ends_at: new Date(endMs).toISOString(),
      customer_name: row.customer_name, customer_phone: row.customer_phone, customer_email: row.customer_email,
      status: "pending", check_state: "waiting", check_reason: "reschedule", sent_to_n8n_at: now().toISOString(),
      hold_for: row.id, source: row.source, calendar_id: row.calendar_id,
    }).select(ROW_COLUMNS).single());
    if (isOverlapError(error)) return { kind: "taken", message: MESSAGES.taken };
    if (isUniqueError(error)) return { kind: "in_progress", message: MESSAGES.in_progress };
    if (error) throw error;

    let result;
    let outcome;
    try {
      result = leads() ? await askCalendar(clinicId, hold, async (ignore) => n8n.moveEvent({
        clinicId, row, startsAt: hold.starts_at, endsAt: hold.ends_at, main: await mainCalendar(clinicId), ignore,
      })) : await n8n.rescheduleAppointment({
        ...n8nPayload, end_time: hold.ends_at, calendar_id: row.calendar_id || "", appointment_id: row.id,
        main_calendar: await mainCalendar(clinicId), ignore: await ignoreFor(clinicId, hold),
        confirmation: await confirmationOf(clinicId, hold, "moved", row.booking_code),
      }, clinicId);
      outcome = rules.rescheduleOutcome(result);
    } catch (e) {
      log.error("reschedule: n8n outcome unknown", (e && e.name) || "unknown");
      outcome = "unknown";
    }
    if (outcome === "certain_fail") {
      await db.from("appointments").delete().eq("id", hold.id).eq("clinic_id", clinicId).eq("status", "pending");
      return { kind: "refused", result };
    }
    if (outcome === "unknown") return { kind: "confirming", message: MESSAGES.change_confirming };
    const { error: rpcError } = await db.rpc("complete_reschedule", { p_clinic_id: clinicId, p_hold_id: hold.id });
    // n8n DID move it. If the swap failed, the hold stays 'waiting' and the checker completes it.
    if (rpcError) log.error("reschedule: moved in n8n but the record swap failed", rpcError.code || "unknown");
    else {
      await tell(onFreed, clinicId, row.starts_at);
      await wasMoved(row, hold, result);
    }
    return { kind: "done", result };
  };

  /** After a finished move (new way): Google's id when the event had to be made again, then the customer's message. */
  const wasMoved = async (row, to, result) => {
    if (!leads()) return;
    const eventId = (result && result.eventId) || row.calendar_event_id;
    if (eventId !== row.calendar_event_id) {
      try { await setRow(row.clinic_id, row.id, { calendar_event_id: eventId }); } catch (e) { log.error("reschedule: Google's event id not saved", (e && e.code) || "unknown"); }
    }
    changed({ ...row, starts_at: to.starts_at, ends_at: to.ends_at, calendar_event_id: eventId }, "moved");
  };

  // ─────────────────────────────────────────
  // Cancelling and attendance
  // ─────────────────────────────────────────
  /**
   * cancel - n8n first (the time stays held until the cancel is certain).
   * Returns { kind: 'done' | 'passthrough' | 'refused', result } | { kind: 'confirming', message }.
   */
  const cancel = async ({ clinicId, bookingCode, n8nPayload }) => {
    const row = await findByCode(clinicId, bookingCode);
    if (!row || !["booked", "pending"].includes(row.status)) {
      if (leads()) return { kind: "refused", result: { status: row && row.status === "cancelled" ? "already_cancelled" : "not_found", message: SORRY.not_found } };
      return { kind: "passthrough", result: await n8n.cancelAppointment({ ...n8nPayload, main_calendar: await mainCalendar(clinicId) }, clinicId) };
    }
    if (row.check_state !== "ok" || await waitingHoldOf(clinicId, row.id)) return { kind: "in_progress", message: MESSAGES.in_progress };
    let result;
    let outcome;
    try {
      result = leads() ? await n8n.removeEvent({ clinicId, row, main: await mainCalendar(clinicId) })
        : await n8n.cancelAppointment({ ...n8nPayload, calendar_id: row.calendar_id || "", appointment_id: row.id, main_calendar: await mainCalendar(clinicId) }, clinicId);
      outcome = rules.cancelOutcome(result);
    } catch (e) {
      log.error("cancel: n8n outcome unknown", (e && e.name) || "unknown");
      outcome = "unknown";
    }
    if (outcome === "certain_fail") return { kind: "refused", result };
    if (outcome === "unknown") {
      await setRow(clinicId, row.id, { check_state: "waiting", check_reason: "cancel", check_attempts: 0, sent_to_n8n_at: now().toISOString() });
      return { kind: "confirming", message: MESSAGES.cancel_confirming };
    }
    // Several cancels at the same moment: only the one that really changed the booking tells the customer.
    const patch = { status: "cancelled", check_state: "ok", check_reason: null };
    let saved = await setRow(clinicId, row.id, patch, { status: row.status });
    if (!saved) {
      const current = await findByCode(clinicId, bookingCode);
      if (current && current.status === "cancelled") return { kind: "done", result };
      saved = await setRow(clinicId, row.id, patch);
    }
    changed(saved, "cancelled");
    await tell(onFreed, clinicId, row.starts_at);
    return { kind: "done", result };
  };

  // ─────────────────────────────────────────
  // How long a visit takes (staff)
  // ─────────────────────────────────────────
  /**
   * changeLength - staff make a visit longer or shorter; the start stays the same and the customer gets
   * no message. `endsAt` = the new end (ISO). Returns { kind: 'done', row, calendar_updated }
   *   | { kind: 'overlap', message, next } (next = the booking in the way: never moved or shortened here)
   *   | { kind: 'calendar_failed' | 'in_progress' | 'not_found' | 'bad_time', message }.
   *
   * ORDER, so a time is never offered while Google may still show the visit there:
   *   longer:  Supabase first (it refuses an overlap), then Google. Google failing is harmless for booking:
   *            the time is held here, staff are told to correct the calendar by hand.
   *   shorter: Google first, then Supabase. Google unknown = nothing is freed, staff try again.
   */
  const changeLength = async ({ clinicId, bookingCode, endsAt }) => {
    const row = await findByCode(clinicId, bookingCode);
    if (!row) return { kind: "not_found", message: "This booking isn't in Replyo's records, so its length can't be changed here." };
    if (!["booked", "attended"].includes(row.status)) return { kind: "not_found", message: "Only a booked or attended visit can be made longer or shorter." };
    if (row.check_state !== "ok" || await waitingHoldOf(clinicId, row.id)) return { kind: "in_progress", message: MESSAGES.in_progress };
    const start = Date.parse(row.starts_at);
    const oldEnd = Date.parse(row.ends_at);
    const end = Math.round(Date.parse(endsAt) / 60000) * 60000;
    const minutes = Math.round((end - start) / 60000);
    if (!Number.isFinite(end) || minutes < MIN_VISIT || minutes > MAX_VISIT) {
      return { kind: "bad_time", message: `A visit must be between ${MIN_VISIT} minutes and ${MAX_VISIT / 60} hours long.` };
    }
    if (end === oldEnd) return { kind: "done", row, calendar_updated: true };
    const patch = { ends_at: new Date(end).toISOString(), duration_minutes: minutes };
    const asBefore = { status: row.status, check_state: "ok", ends_at: row.ends_at }; // someone else changed it meanwhile = no change
    const changed = { kind: "in_progress", message: "This booking changed meanwhile. Refresh and try again." };

    if (end > oldEnd) {
      const inTheWay = await nextInTheWay(clinicId, row, oldEnd, end);
      if (inTheWay) return inTheWay;
      let saved;
      try {
        saved = await setRow(clinicId, row.id, patch, asBefore);
      } catch (e) {
        if (!isOverlapError(e)) throw e; // booked in this very moment
        return await nextInTheWay(clinicId, row, oldEnd, end) || changed;
      }
      if (!saved) return changed;
      return { kind: "done", row: saved, calendar_updated: await moveEventEnd(clinicId, row, patch.ends_at) };
    }

    if (!await moveEventEnd(clinicId, row, patch.ends_at)) {
      return { kind: "calendar_failed", message: "Google Calendar didn't confirm the change, so nothing was freed. Please try again." };
    }
    const saved = await setRow(clinicId, row.id, patch, asBefore);
    if (!saved) return changed;
    await tell(onFreed, clinicId, row.starts_at);
    return { kind: "done", row: saved, calendar_updated: true };
  };

  /** The first booking of the same person (or of nobody in particular) that a longer visit would run into, or null. */
  const nextInTheWay = async (clinicId, row, fromMs, toMs) => {
    const rows = await rowsAround(clinicId, new Date(fromMs).toISOString().slice(0, 10));
    const next = rows
      .filter((r) => r.id !== row.id && r.hold_for !== row.id && (r.lane === row.lane || r.lane === clinicId || row.lane === clinicId))
      .filter((r) => Date.parse(r.starts_at) < toMs && Date.parse(r.ends_at) > fromMs)
      .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))[0];
    if (!next) return null;
    const minutes = Math.round((toMs - Date.parse(next.starts_at)) / 60000);
    return {
      kind: "overlap", message: `This runs ${minutes} minutes into the next booking.`,
      next: { booking_code: next.booking_code, customer_name: next.customer_name, customer_phone: next.customer_phone,
        service_name: next.service_name, starts_at: next.starts_at, ends_at: next.ends_at, overlap_minutes: minutes },
    };
  };

  /** Google's event gets the new end. true only when n8n says it did. */
  const moveEventEnd = async (clinicId, row, endIso) => {
    try {
      if (leads()) {
        const moved = await n8n.moveEvent({ clinicId, row, startsAt: row.starts_at, endsAt: endIso, main: await mainCalendar(clinicId), check: false });
        return moved.status === "rescheduled";
      }
      let eventId = row.calendar_event_id;
      if (!eventId) {
        const found = rules.findRows(await n8n.findAppointment(row.booking_code, "", clinicId)) || [];
        const hit = found.find((r) => String(r.bookingId || "").trim().toUpperCase() === row.booking_code);
        eventId = hit ? hit.eventId : null;
      }
      if (!eventId) return false;
      const result = await n8n.changeAppointmentLength({
        eventId, end_time: endIso, calendar_id: row.calendar_id || "", main_calendar: await mainCalendar(clinicId), appointment_id: row.id,
      }, clinicId);
      return Boolean(result && result.status === "changed");
    } catch (e) {
      log.error("visit length: calendar not updated", (e && e.name) || "unknown");
      return false;
    }
  };

  /**
   * timesForReschedule - free times on `date` for moving one booking: same person, same length, and not
   * overlapping the current time (that change is refused, see reschedule). Returns the availability()
   * shape plus `row`, or null when the booking has no record here (then the plain slot list is used).
   */
  const timesForReschedule = async ({ clinicId, date, booking, bookingCode, notice }) => {
    const row = await findByCode(clinicId, bookingCode);
    if (!row) return null;
    const day = daySlots({ date, ...booking, now: now(), notice });
    if (day.reason) return { row, day, slots: [], lanes: [], duration: row.duration_minutes };
    const lane = await laneOf(clinicId, row, date, day.ranges);
    const rows = (await rowsAround(clinicId, date)).filter((r) => r.id !== row.id && r.hold_for !== row.id);
    const length = row.duration_minutes * 60000;
    const slots = rules.freeSlots({ slots: day.slots, lanes: [lane], rows, duration: row.duration_minutes, sharedLane: clinicId })
      .filter((s) => !(Date.parse(row.starts_at) < s.ms + length && s.ms < Date.parse(row.ends_at)));
    return { row, day, slots, lanes: [lane], duration: row.duration_minutes, nobody: !lane.ranges.length };
  };

  /** Who each booking is with and how long it takes, by Booking ID (the staff app's list comes from the Sheet). `codes` = only these. */
  const detailsByCode = async (clinicId, codes = null) => {
    const rows = await allRows(() => {
      const q = db.from("appointments")
        .select("id, booking_code, team_member_id, staff_name, starts_at, ends_at, duration_minutes, status, service_id, services")
        .eq("clinic_id", clinicId);
      return (codes ? q.in("booking_code", codes) : q.not("booking_code", "is", null)).order("id", { ascending: true });
    });
    return new Map(rows.map((r) => [r.booking_code, r]));
  };

  /** How many future bookings one phone number holds (the online form has a limit). */
  const futureBookingsOf = async (clinicId, phone) => {
    const { data, error } = await db.from("appointments").select("id, customer_phone")
      .eq("clinic_id", clinicId).in("status", rules.ACTIVE).gt("starts_at", now().toISOString()).like("customer_phone", `%${String(phone).slice(-10)}`)
      .is("hold_for", null).limit(50);
    if (error) throw error;
    return (data || []).length;
  };

  /** Came or didn't come. Old way: after n8n marked the Sheet (no record = nothing to do). New way: this is the only place. */
  const markAttendance = async ({ clinicId, bookingCode, action }) => {
    const row = await findByCode(clinicId, bookingCode);
    if (!row || !["booked", "attended", "not_attended"].includes(row.status)) return null;
    const status = action === "attended" ? "attended" : "not_attended";
    const saved = await setRow(clinicId, row.id, { status });
    changed(saved, status);
    return saved;
  };

  /** Upcoming bookings that still hold a person's time (a person with these can't be removed). */
  const upcomingForMember = async (clinicId, memberId) => {
    const { data, error } = await db.from("appointments").select("id")
      .eq("clinic_id", clinicId).eq("lane", memberId).in("status", rules.ACTIVE).gt("ends_at", now().toISOString()).limit(1);
    if (error) throw error;
    return (data || []).length;
  };

  // ─────────────────────────────────────────
  // The checker (outcome unknown -> evidence -> settle, or ask an admin)
  // ─────────────────────────────────────────
  const timezoneOf = async (clinicId) => {
    const { data } = await db.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle();
    return effectiveRules(data || {}).timezone;
  };

  const toReview = async (row) => {
    const saved = await setRow(row.clinic_id, row.id, { check_state: "needs_review" }, { check_state: "waiting" });
    if (saved && !saved.alerted_at) {
      let sent = false;
      try { sent = await notifyAdmins(row.clinic_id, saved); } catch (e) { sent = false; }
      if (sent) await setRow(row.clinic_id, row.id, { alerted_at: now().toISOString() });
    }
    return "needs_review";
  };

  const originalOf = async (hold) => {
    const { data, error } = await db.from("appointments").select(ROW_COLUMNS).eq("id", hold.hold_for).eq("clinic_id", hold.clinic_id).maybeSingle();
    if (error) throw error;
    return data || null;
  };

  /**
   * askAgain (new way) - the same request once more. "Done" settles it. "Taken" means the first try never
   * made it and somebody else is in Google at that time, so an admin decides. Anything else: next round.
   */
  const askAgain = async (row) => {
    const clinicId = row.clinic_id;
    const main = await mainCalendar(clinicId);
    const from = (r, done, action) => (r.status === done ? { action, eventId: r.eventId } : { action: r.status === "slot_taken" ? "review" : "retry" });
    if (row.check_reason === "book" && row.booking_code) {
      const r = await askCalendar(clinicId, row, (ignore) => n8n.makeEvent({ clinicId, row, main, ignore }));
      return { decision: { ...from(r, "booked", "booked"), code: row.booking_code }, original: null };
    }
    if (row.check_reason === "reschedule") {
      const original = await originalOf(row);
      if (!original || !original.booking_code) return { decision: { action: "review" }, original };
      const r = await askCalendar(clinicId, row, (ignore) => n8n.moveEvent({ clinicId, row: original, startsAt: row.starts_at, endsAt: row.ends_at, main, ignore }));
      return { decision: from(r, "rescheduled", "complete"), original };
    }
    if (row.check_reason === "cancel" && row.booking_code) {
      return { decision: from(await n8n.removeEvent({ clinicId, row, main }), "cancelled", "cancelled"), original: null };
    }
    return { decision: { action: "review" }, original: null }; // started the old way, before the switch: n8n may have made it
  };

  /** One row: claim it (compare-and-set on check_attempts, so two backends never act on it twice), then decide. */
  const checkOne = async (row) => {
    const clinicId = row.clinic_id;
    const t = now().getTime();
    if (row.checked_at && t - Date.parse(row.checked_at) < RECHECK_GAP_MS) return "skipped";
    const claimed = await setRow(clinicId, row.id,
      { checked_at: new Date(t).toISOString(), check_attempts: (row.check_attempts || 0) + 1 },
      { check_state: "waiting", check_attempts: row.check_attempts || 0 });
    if (!claimed) return "skipped";
    const tz = await timezoneOf(clinicId);

    let decision;
    let oldStart = null; // a finished reschedule frees this time
    let original = null; // the booking behind a waiting reschedule
    try {
      if (leads()) {
        ({ decision, original } = await askAgain(row));
        oldStart = original ? original.starts_at : null;
      } else if (row.check_reason === "book") {
        const result = await n8n.findAppointment("", row.customer_phone, clinicId);
        const codes = (rules.findRows(result) || []).map((r) => String(r.bookingId || "").trim().toUpperCase()).filter(Boolean);
        let used = [];
        if (codes.length) {
          const { data, error } = await db.from("appointments").select("booking_code").eq("clinic_id", clinicId).in("booking_code", codes);
          if (error) throw error;
          used = (data || []).map((r) => r.booking_code);
        }
        decision = rules.decideBookCheck({ row, result, timezone: tz, usedCodes: used });
      } else if (row.check_reason === "reschedule") {
        original = await originalOf(row);
        oldStart = original ? original.starts_at : null;
        decision = original && original.booking_code
          ? rules.decideRescheduleCheck({ hold: row, result: await n8n.findAppointment(original.booking_code, "", clinicId), timezone: tz })
          : { action: "review" };
      } else if (row.check_reason === "cancel") {
        decision = row.booking_code
          ? rules.decideCancelCheck({ result: await n8n.findAppointment(row.booking_code, "", clinicId) })
          : { action: "review" };
      } else {
        decision = { action: "review" };
      }
    } catch (e) {
      log.error("booking check: no answer yet", (e && (e.code || e.name)) || "unknown");
      decision = { action: "retry" };
    }

    const guard = { check_state: "waiting" };
    switch (decision.action) {
      case "booked":
        if (row.check_reason === "book") {
          try {
            changed(await setRow(clinicId, row.id, { status: "booked", check_state: "ok", check_reason: null, booking_code: decision.code, calendar_event_id: decision.eventId }, guard), "booked");
          } catch (e) {
            if (isUniqueError(e)) return toReview(row); // that Booking ID is already on another row
            throw e;
          }
        } else {
          await setRow(clinicId, row.id, { check_state: "ok", check_reason: null }, guard); // cancel did not happen
        }
        return "settled";
      case "complete": {
        const { error } = await db.rpc("complete_reschedule", { p_clinic_id: clinicId, p_hold_id: row.id });
        if (error) { log.error("booking check: swap failed", error.code || "unknown"); return "retry"; }
        if (oldStart) await tell(onFreed, clinicId, oldStart);
        if (original) await wasMoved(original, row, decision);
        return "settled";
      }
      case "cancelled":
        changed(await setRow(clinicId, row.id, { status: "cancelled", check_state: "ok", check_reason: null }, guard), "cancelled");
        await tell(onFreed, clinicId, row.starts_at);
        return "settled";
      case "retry":
        if ((row.check_attempts || 0) + 1 >= MAX_ATTEMPTS) return toReview(row);
        return "retry";
      default:
        return toReview(row);
    }
  };

  /** One checker round over all businesses. Each row is handled with ITS OWN clinic id. */
  const checkWaiting = async ({ limit = CHECK_BATCH } = {}) => {
    const before = new Date(now().getTime() - (leads() ? ASK_AGAIN_AFTER_MS : CHECK_AFTER_MS)).toISOString();
    const { data, error } = await db.from("appointments").select(ROW_COLUMNS)
      .eq("check_state", "waiting").lt("sent_to_n8n_at", before).order("sent_to_n8n_at", { ascending: true }).limit(limit);
    if (error) throw error;
    const counts = { settled: 0, needs_review: 0, retry: 0, skipped: 0 };
    for (const row of data || []) {
      try {
        const r = await checkOne(row);
        counts[r] = (counts[r] || 0) + 1;
      } catch (e) {
        log.error("booking check: row failed", (e && (e.code || e.name)) || "unknown");
        counts.retry += 1;
      }
    }
    return counts;
  };

  // ─────────────────────────────────────────
  // Admin: bookings to check
  // ─────────────────────────────────────────
  const ANSWERS = { book: ["made", "not_made"], reschedule: ["new_time", "old_time"], cancel: ["cancelled", "still_booked"] };

  const listToCheck = async (clinicId) => {
    const { data, error } = await db.from("appointments").select(ROW_COLUMNS)
      .eq("clinic_id", clinicId).neq("check_state", "ok").order("starts_at", { ascending: true }).limit(100);
    if (error) throw error;
    const rows = data || [];
    const originalIds = rows.filter((r) => r.hold_for).map((r) => r.hold_for);
    let originals = [];
    if (originalIds.length) {
      const { data: o, error: e2 } = await db.from("appointments").select("id, booking_code, starts_at, ends_at")
        .eq("clinic_id", clinicId).in("id", originalIds);
      if (e2) throw e2;
      originals = o || [];
    }
    return rows.map((r) => {
      const o = r.hold_for ? originals.find((x) => x.id === r.hold_for) : null;
      return {
        id: r.id, state: r.check_state, reason: r.check_reason, answers: ANSWERS[r.check_reason] || [],
        booking_code: o ? o.booking_code : r.booking_code, starts_at: r.starts_at, ends_at: r.ends_at,
        old_starts_at: o ? o.starts_at : null, service_name: r.service_name, staff_name: r.staff_name,
        customer_name: r.customer_name, customer_phone: r.customer_phone, sent_at: r.sent_to_n8n_at,
      };
    });
  };

  /**
   * resolve - an admin's answer after checking Google Calendar. Returns { ok } or { error, status }.
   * Allowed while the row is 'waiting' too (the admin may know before the checker does).
   */
  const resolve = async ({ clinicId, id, answer, bookingCode }) => {
    const { data: row, error } = await db.from("appointments").select(ROW_COLUMNS).eq("id", id).eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    if (!row || row.check_state === "ok") return { error: "This booking doesn't need checking any more.", status: 404 };
    if (!(ANSWERS[row.check_reason] || []).includes(answer)) return { error: "Choose one of the answers shown.", status: 400 };
    const guard = { check_state: row.check_state };
    const CHANGED = { error: "This booking changed meanwhile. Refresh the list.", status: 409 };
    let original = null; // the booking behind a waiting reschedule, with its old time
    if (answer === "new_time" && row.hold_for) original = await originalOf(row);
    if (answer === "made") {
      const patch = { status: "booked", check_state: "ok", check_reason: null };
      if (bookingCode !== undefined && bookingCode !== null && bookingCode !== "") {
        const c = String(bookingCode).trim().toUpperCase();
        if (!/^[A-Z0-9-]{3,60}$/.test(c)) return { error: "The Booking ID can only have letters, numbers and dashes.", status: 400 };
        patch.booking_code = c;
      }
      try {
        const saved = await setRow(clinicId, id, patch, guard);
        if (!saved) return CHANGED;
        changed(saved, "booked");
      } catch (e) {
        if (isUniqueError(e)) return { error: "Another booking already has that Booking ID.", status: 409 };
        throw e;
      }
    } else if (answer === "not_made") {
      if (!await setRow(clinicId, id, { status: "failed", check_state: "ok", check_reason: null }, guard)) return CHANGED;
    } else if (answer === "new_time") {
      const { error: e2 } = await db.rpc("complete_reschedule", { p_clinic_id: clinicId, p_hold_id: id });
      if (e2 && e2.code === "P0002") return CHANGED;
      if (e2) throw e2;
    } else if (answer === "old_time") {
      const { error: e2 } = await db.from("appointments").delete().eq("id", id).eq("clinic_id", clinicId).not("hold_for", "is", null);
      if (e2) throw e2;
    } else if (answer === "cancelled") {
      const saved = await setRow(clinicId, id, { status: "cancelled", check_state: "ok", check_reason: null }, guard);
      if (!saved) return CHANGED;
      changed(saved, "cancelled");
    } else if (!await setRow(clinicId, id, { check_state: "ok", check_reason: null }, guard)) {
      return CHANGED;
    }
    // An answer can free a time: the row's own one, or the old one after a move.
    if (["not_made", "old_time", "cancelled"].includes(answer)) await tell(onFreed, clinicId, row.starts_at);
    if (answer === "new_time" && original) {
      await tell(onFreed, clinicId, original.starts_at);
      await wasMoved(original, row, null);
    }
    return { ok: true, row };
  };

  return {
    availability, mainCalendar, withCalendars, book, reschedule, cancel, markAttendance, upcomingForMember,
    checkWaiting, checkOne, listToCheck, resolve, loadTeam, findService,
    dayStates, changeLength, timesForReschedule, detailsByCode, futureBookingsOf, rowsAround, visitFor,
  };
};

module.exports = { createAppointmentService, MESSAGES, CHECK_AFTER_MS, ASK_AGAIN_AFTER_MS, MAX_ATTEMPTS, MAX_SERVICES, ROW_COLUMNS };

// ─────────────────────────────────────────
// The real service (Supabase + n8n + admin emails), made on first use
// ─────────────────────────────────────────
const REASON_TEXT = { book: "a new booking", reschedule: "a change of time", cancel: "a cancellation" };

/** One email per active admin of THIS business. No customer name or phone in the email: the app shows them. */
const emailAdmins = async (db, clinicId, row) => {
  const { sendEmail, escapeHtml } = require("./emailService");
  const { data: admins, error } = await db.from("users").select("email, role, status").eq("clinic_id", clinicId).eq("role", "admin");
  if (error) throw error;
  const to = (admins || []).filter((u) => u.status === "active" && typeof u.email === "string" && u.email.includes("@")).map((u) => u.email);
  if (!to.length) return false;
  const tz = effectiveRules((await db.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle()).data || {}).timezone;
  const when = new Date(row.starts_at).toLocaleString("en-IN", { timeZone: tz, dateStyle: "medium", timeStyle: "short" });
  const subject = "A booking needs checking";
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1a1a2e;">A booking needs checking</h2>
      <p>We couldn't confirm ${escapeHtml(REASON_TEXT[row.check_reason] || "a booking change")} automatically:
         <strong>${escapeHtml(row.service_name)}</strong> at <strong>${escapeHtml(when)}</strong>${row.staff_name ? ` with ${escapeHtml(row.staff_name)}` : ""}.</p>
      <p>The time stays blocked until someone checks it. Open the Replyo app, go to <strong>Appointments</strong>,
         look at <strong>Bookings to check</strong>, compare with Google Calendar and choose the answer.</p>
    </div>`;
  let delivered = 0;
  for (const address of to) {
    try { await sendEmail({ to: address, subject, html }); delivered += 1; } catch (e) { console.error("booking check: one email failed", (e && e.name) || "unknown"); }
  }
  return delivered > 0;
};

let realService = null;
const getAppointmentService = () => {
  if (!realService) {
    const db = require("../config/supabase");
    realService = createAppointmentService({
      db, n8n: require("./bookingEngine").getBookingEngine(), messageFor: require("./bookingMessageService").createBookingMessageService({ db }).messageFor, notifyAdmins: (clinicId, row) => emailAdmins(db, clinicId, row),
      // Asked for when needed, not at the top: the waiting list itself uses this service.
      onFreed: (clinicId, startsAt) => require("./waitingListService").getWaitingListService().timeFreed(clinicId, startsAt),
      onBooked: (clinicId, phone, date) => require("./waitingListService").getWaitingListService().customerBooked(clinicId, phone, date),
      onChanged: async ({ row, kind }) => {
        // The message first: the Sheet's row also shows what was sent. A failed message never stops the copy.
        try { await require("./visitMessageService").getVisitMessageService().announce({ row, kind }); }
        finally { await require("./sheetCopyService").getSheetCopyService().copy(row.clinic_id, row.id); }
      },
    });
  }
  return realService;
};

/**
 * startBookingCheckerIfEnabled - runs checkWaiting() every 5 minutes inside the backend.
 * On by default; RUN_BOOKING_CHECKER=false turns it off. Safe with more than one backend copy
 * (each row is claimed with a compare-and-set before anything is done).
 * alsoRun = other small jobs for the same clock (the waiting list); one failing never stops the rest.
 */
const startBookingCheckerIfEnabled = (env = process.env, { service, intervalMs = 5 * 60000, log = console, alsoRun = [] } = {}) => {
  if (String(env.RUN_BOOKING_CHECKER || "").toLowerCase() === "false") return null;
  const s = service || getAppointmentService();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const c = await s.checkWaiting();
      if (c.settled || c.needs_review) log.log(`booking check: settled ${c.settled}, needs review ${c.needs_review}`);
    } catch (e) {
      log.error("booking check: round failed", (e && (e.code || e.name)) || "unknown");
    }
    try {
      for (const job of alsoRun) {
        try { await job(); } catch (e) { log.error("booking clock: a job failed", (e && (e.code || e.name)) || "unknown"); }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  return { stop: () => clearInterval(timer), tick };
};

module.exports.getAppointmentService = getAppointmentService;
module.exports.startBookingCheckerIfEnabled = startBookingCheckerIfEnabled;
module.exports.emailAdmins = emailAdmins;
