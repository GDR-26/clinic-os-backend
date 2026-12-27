/**
 * ============================================================
 * FILE: src/services/calendarRules.js
 * PURPOSE: Decides which free times survive the Google calendars that n8n read. Pure rules:
 *          no database, no network.
 *
 * WHY THIS FILE EXISTS:
 * A business has one main calendar, and a team member can have their own. n8n only opens the
 * calendars it is told to open and hands back the events. WHO an event blocks is decided here:
 *   - an event added by hand in the main calendar ("Clinic closed") blocks everyone
 *   - an event added by hand in a person's own calendar blocks only that person
 *   - an event Replyo made is skipped, because the saved booking already blocks the right person
 *   - ...unless someone moved it by hand in Google: then it blocks its person at the new time too
 *   - a calendar that could not be read = nobody using it is offered (never guess "free")
 *
 * HOW IT CONNECTS:
 *  - appointmentService.withCalendars loads the saved bookings behind the events and calls this file.
 *  - n8n "Get Available Slots" answers { calendars: [{ id, ok, events: [...] }] }.
 * ============================================================
 */
const IGNORED_TYPES = ["birthday", "workingLocation"]; // Google adds these by itself; they are not appointments

const sameCalendar = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

/** The person's own calendar, or null when they have none (or typed the main one: then it is the main one). */
const ownCalendar = (lane, main) => {
  const c = String((lane && lane.calendarId) || "").trim();
  return c && !sameCalendar(c, main) ? c : null;
};

/** Every calendar to read for these people, without repeats. The main calendar is sent separately. */
const calendarsOf = (lanes = [], main) => {
  const out = [];
  for (const l of lanes) {
    const c = ownCalendar(l, main);
    if (c && !out.some((x) => sameCalendar(x, c))) out.push(c);
  }
  return out;
};

/** [startMs, endMs] of an event. All-day events run from midnight to midnight in the business's offset. */
const eventSpan = (e, offset = "+05:30") => {
  const s = e && e.start;
  const n = e && e.end;
  if (s && s.dateTime) {
    const a = Date.parse(s.dateTime);
    const b = n && n.dateTime ? Date.parse(n.dateTime) : NaN;
    return Number.isNaN(a) ? null : [a, b > a ? b : a + 30 * 60000];
  }
  if (s && s.date) {
    const a = Date.parse(`${s.date}T00:00:00${offset}`);
    const b = n && n.date ? Date.parse(`${n.date}T00:00:00${offset}`) : NaN;
    return Number.isNaN(a) ? null : [a, b > a ? b : a + 24 * 3600000];
  }
  return null;
};

/** What an event says about the booking behind it: Google's id, our Booking ID, our record id. */
const eventKeys = (e) => ({
  eventId: e && e.id ? String(e.id) : null,
  code: e && e.code ? String(e.code).trim().toUpperCase() : null,
  ref: e && e.ref ? String(e.ref).trim().toLowerCase() : null,
});

/** The saved booking behind an event, or null. */
const rowOf = (e, rows) => {
  const k = eventKeys(e);
  return rows.find((r) => (k.ref && r.id === k.ref) || (k.code && r.booking_code === k.code)
    || (k.eventId && r.calendar_event_id === k.eventId)) || null;
};

/**
 * calendarBlocks - the busy periods that the saved bookings do NOT already cover.
 * [{ start, end, lane }] blocks one person, [{ start, end, calendar }] blocks everyone using it.
 */
const calendarBlocks = ({ calendars = [], rows = [], sharedLane = null, offset }) => {
  const out = [];
  for (const c of calendars) {
    for (const e of (c && c.events) || []) {
      if (!e || e.status === "cancelled" || e.declined || IGNORED_TYPES.includes(e.eventType)) continue;
      const span = eventSpan(e, offset);
      if (!span) continue;
      const [start, end] = span;
      const row = rowOf(e, rows);
      if (row && row.status === "cancelled") continue;                       // cancelled in Replyo, left behind in Google
      if (row && row.status !== "failed") {
        if (start >= Date.parse(row.starts_at) && end <= Date.parse(row.ends_at)) continue; // already held by the saved booking
        if (row.lane !== sharedLane) { out.push({ start, end, lane: row.lane }); continue; } // moved or made longer by hand
      }
      out.push({ start, end, calendar: c.id });
    }
  }
  return out;
};

/**
 * keepCalendarFree - `slots` (each with the ids of its free lanes) cut down to the people whose
 * calendars are free. Returns { slots, unreadable } where unreadable = nobody's calendars could be read.
 */
const keepCalendarFree = ({ slots = [], lanes = [], duration, calendars = [], rows = [], main, sharedLane = null, offset }) => {
  const ok = (id) => calendars.some((c) => c && c.ok === true && sameCalendar(c.id, id));
  const readable = lanes.filter((l) => ok(main) && (!ownCalendar(l, main) || ok(ownCalendar(l, main))));
  const blocks = calendarBlocks({ calendars, rows, sharedLane, offset });
  const uses = (l, id) => sameCalendar(id, main) || sameCalendar(id, ownCalendar(l, main));
  const free = (l, s) => !blocks.some((b) => b.start < s.ms + duration * 60000 && s.ms < b.end
    && (b.lane ? b.lane === l.id : uses(l, b.calendar)));
  const out = [];
  for (const s of slots) {
    const ids = readable.filter((l) => s.lanes.includes(l.id) && free(l, s)).map((l) => l.id);
    if (ids.length) out.push({ ...s, lanes: ids });
  }
  return { slots: out, unreadable: lanes.length > 0 && readable.length === 0 };
};

/**
 * True when another business already uses this calendar (as its main one or for a person).
 * All businesses share one Google login in n8n, so without this an admin could type another
 * business's address and see its busy times or write into it. A database error throws (fail closed).
 */
const usedByOtherBusiness = async (db, clinicId, calendarId) => {
  for (const [table, column] of [["business_settings", "main_calendar_id"], ["team_members", "calendar_id"]]) {
    const { data, error } = await db.from(table).select("clinic_id").eq(column, calendarId);
    if (error) throw error;
    if ((data || []).some((r) => String(r.clinic_id) !== String(clinicId))) return true;
  }
  return false;
};
const NOT_YOURS = "This calendar can't be used here. Use one of your own calendars.";

module.exports = { ownCalendar, calendarsOf, eventSpan, eventKeys, rowOf, calendarBlocks, keepCalendarFree, sameCalendar, usedByOtherBusiness, NOT_YOURS };
