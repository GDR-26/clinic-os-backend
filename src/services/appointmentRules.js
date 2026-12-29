/**
 * ============================================================
 * FILE: src/services/appointmentRules.js
 * PURPOSE: Multi-staff Part 2. Pure rules (no database, no n8n) for:
 *   - who can do a booking at which time ("lanes": a team member, or the business's shared lane)
 *   - which start times are free for a service of a given length
 *   - what an n8n answer proves (done / certainly not done / unknown)
 *   - what the Sheet (read back through n8n's Find) proves about a booking whose outcome was unknown
 *
 * WHY THIS FILE EXISTS:
 * The appointments table is the one record that decides whether a time is free. These rules sit on
 * top of bookingRulesService.daySlots (the business's own hours, holidays, notice and step), so a
 * time is only offered when the business AND the person are open, and the whole service fits.
 * Kept pure so every case can be tested without a database.
 * ============================================================
 */
const { dayKey, localToInstant } = require("./bookingRulesService");

const DEFAULT_DURATION = 30;          // minutes, when a service has no length set (same as before Part 2)
const ACTIVE = ["pending", "booked"]; // rows that hold a time (the database rule uses the same list)
// When reading free times, a visit already marked "attended" still holds its time until it ends: staff
// often mark it when the customer walks in. A no-show, a cancelled or a failed booking frees its time.
const HOLDS = [...ACTIVE, "attended"];

const toMinutes = (t) => {
  const m = /^(\d{2}):(\d{2})$/.exec(String(t || ""));
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v <= 24 * 60 ? v : null;
};
/** "09:00-13:00" strings (from daySlots) or [["09:00","13:00"]] pairs -> [[540, 780]] */
const rangesOf = (list) => (Array.isArray(list) ? list : [])
  .map((r) => (typeof r === "string" ? r.split("-") : r))
  .map((p) => (Array.isArray(p) ? [toMinutes(p[0]), toMinutes(p[1])] : [null, null]))
  .filter(([a, b]) => a !== null && b !== null && a < b);

/** Parts of the day inside BOTH lists of ranges (a person's hours are cut to the business's). */
const intersect = (a, b) => {
  const out = [];
  for (const [a1, a2] of a) for (const [b1, b2] of b) {
    const s = Math.max(a1, b1);
    const e = Math.min(a2, b2);
    if (s < e) out.push([s, e]);
  }
  return out.sort((x, y) => x[0] - y[0]);
};

const isOffOn = (date, timeOff = []) => timeOff.some((t) => t && t.starts_on <= date && date <= t.ends_on);

/** Minutes since local midnight of a slot value like 2026-12-22T09:30:00+05:30 */
const slotMinute = (value) => toMinutes(String(value).slice(11, 16));

const durationOf = (service) => {
  const d = service && Number(service.duration_minutes);
  return Number.isInteger(d) && d >= 5 && d <= 720 ? d : DEFAULT_DURATION;
};

/**
 * lanesFor - who can take this service on this date.
 *   team: [{ id, display_name, bookable, weekly_hours, all_services, service_ids, time_off, calendar_id, sort_order }]
 * No bookable person at all -> one shared lane (id = the business id) with the business hours: the
 * business books as it did before Part 2. Bookable people exist but none does this service -> [].
 * A service that isn't in Services & prices (serviceId null) can be done by "all services" people.
 * serviceIds = several services in one visit: one person must do ALL of them.
 */
const lanesFor = ({ clinicId, date, dayRanges, team = [], serviceId = null, serviceIds = serviceId ? [serviceId] : [] }) => {
  const business = rangesOf(dayRanges);
  const bookable = team.filter((m) => m && m.bookable !== false);
  if (bookable.length === 0) {
    return [{ id: clinicId, memberId: null, name: null, calendarId: null, order: 0, ranges: business }];
  }
  return bookable
    .filter((m) => m.all_services !== false || (serviceIds.length > 0 && serviceIds.every((id) => (m.service_ids || []).includes(id))))
    .filter((m) => !isOffOn(date, m.time_off))
    .map((m) => {
      const own = m.weekly_hours ? rangesOf(m.weekly_hours[dayKey(date)]) : business;
      return {
        id: m.id, memberId: m.id, name: m.display_name, calendarId: m.calendar_id || null,
        order: Number.isInteger(m.sort_order) ? m.sort_order : 0, ranges: intersect(own, business),
      };
    })
    .filter((l) => l.ranges.length > 0);
};

const overlapsBusy = (startMs, endMs, busy = []) => busy.some((b) => b.start < endMs && startMs < b.end);

/** Busy times per lane from saved rows: { laneId: [{ start, end }] } (only rows that hold a time). */
const busyByLane = (rows = []) => {
  const out = {};
  for (const r of rows) {
    if (!r || !HOLDS.includes(r.status)) continue;
    (out[r.lane] = out[r.lane] || []).push({ start: Date.parse(r.starts_at), end: Date.parse(r.ends_at) });
  }
  return out;
};

/**
 * Busy times that count for a lane. A booking in the shared lane (made before people were set up, so
 * we don't know whose it is) blocks everyone, and everyone's bookings block the shared lane.
 */
const busyFor = (lane, busy, sharedLane) => {
  if (!sharedLane) return busy[lane.id] || [];
  if (lane.id === sharedLane) return Object.values(busy).flat();
  return [...(busy[lane.id] || []), ...(busy[sharedLane] || [])];
};

/** Is this lane free for [startMs, startMs + duration) at local minute `minute`? */
const laneFree = (lane, minute, startMs, duration, busy, sharedLane = null) =>
  lane.ranges.some(([a, b]) => a <= minute && minute + duration <= b)
  && !overlapsBusy(startMs, startMs + duration * 60000, busyFor(lane, busy, sharedLane));

/**
 * freeSlots - the business grid (daySlots().slots, already cut by notice) kept only where at least
 * one lane can fit the whole service. Each slot gets the ids of the free lanes.
 * sharedLane = the business id, so bookings without a person block everyone (see busyFor).
 */
const freeSlots = ({ slots = [], lanes = [], rows = [], duration = DEFAULT_DURATION, sharedLane = null }) => {
  const busy = busyByLane(rows);
  const out = [];
  for (const s of slots) {
    const minute = slotMinute(s.value);
    if (minute === null) continue;
    const free = lanes.filter((l) => laneFree(l, minute, s.ms, duration, busy, sharedLane)).map((l) => l.id);
    if (free.length) out.push({ ...s, lanes: free });
  }
  return out;
};

/**
 * orderLanes - "Anyone": the free lanes, fewest bookings that day first, then the team order, then name.
 */
const orderLanes = (lanes, rows = []) => {
  const count = {};
  for (const r of rows) if (r && HOLDS.includes(r.status) && !r.hold_for) count[r.lane] = (count[r.lane] || 0) + 1;
  return [...lanes].sort((a, b) => (count[a.id] || 0) - (count[b.id] || 0) || a.order - b.order
    || String(a.name || "").localeCompare(String(b.name || "")));
};

// ─────────────────────────────────────────
// What an n8n answer proves
// ─────────────────────────────────────────
// "certain_fail" ONLY for answers that n8n gives BEFORE any Calendar step. Everything else that is not
// a clear success (errors, timeouts, odd answers) is "unknown": the time stays held until checked.
const bookOutcome = (result) => {
  if (result && typeof result === "object") {
    if (typeof result.bookingId === "string" && result.bookingId.trim()) return "done";
    if (result.status === "slot_taken" || result.status === "not_done") return "certain_fail";
  }
  return "unknown";
};
const rescheduleOutcome = (result) => {
  if (result && typeof result === "object") {
    if (result.status === "rescheduled") return "done";
    if (["slot_taken", "not_found", "not_done"].includes(result.status)) return "certain_fail";
  }
  return "unknown";
};
const cancelOutcome = (result) => {
  if (result && typeof result === "object") {
    if (result.status === "cancelled" || result.status === "already_cancelled") return "done";
    if (result.status === "not_found" || result.status === "failed") return "certain_fail";
  }
  return "unknown";
};

// ─────────────────────────────────────────
// Reading a Sheet row back (n8n Find)
// ─────────────────────────────────────────
const digits = (v) => String(v || "").replace(/\D/g, "");
const samePhone = (a, b) => digits(a).length >= 10 && digits(a).slice(-10) === digits(b).slice(-10);

/**
 * sheetStartMs - the start time of a Sheet row: booking_datetime when present, else the
 * "21/12/2026" + "10:00 am" columns the Booking Engine writes (local time of the business).
 */
const sheetStartMs = (row, timezone) => {
  if (!row) return null;
  if (row.booking_datetime) {
    const ms = Date.parse(row.booking_datetime);
    if (!Number.isNaN(ms)) return ms;
  }
  const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(row.date || "").trim());
  const t = /^(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\.?$/i.exec(String(row.time || "").replace(/\s+/g, " ").trim());
  if (!d || !t) return null;
  let h = Number(t[1]) % 12;
  if (t[3].toLowerCase() === "p") h += 12;
  const ymd = `${d[3]}-${d[2].padStart(2, "0")}-${d[1].padStart(2, "0")}`;
  return localToInstant(ymd, h * 60 + Number(t[2]), timezone).ms;
};

/** n8n Find answers: one row (status found), a list (multiple_found, bookings as JSON text), or not_found. */
const findRows = (result) => {
  if (!result || typeof result !== "object") return null; // could not read
  if (result.status === "not_found") return [];
  if (result.status === "multiple_found") {
    try {
      const list = typeof result.bookings === "string" ? JSON.parse(result.bookings) : result.bookings;
      return Array.isArray(list) ? list.map((b) => ({ ...b, phone: b.phone || result.phone })) : null;
    } catch (e) {
      return null;
    }
  }
  if (result.status === "found" || result.bookingId) return [result];
  return null;
};

/**
 * decideBookCheck - a booking whose n8n outcome was unknown. Evidence = a Sheet row for the same
 * phone, same start time, with a Booking ID that no other saved row uses.
 *   -> { action: "booked", code, eventId } | { action: "review" } | { action: "retry" } (could not read)
 * No match is NOT proof that nothing was made (the Sheet is written after the Calendar), so it goes to
 * review, never straight to "free the time".
 */
const decideBookCheck = ({ row, result, timezone, usedCodes = [] }) => {
  const rows = findRows(result);
  if (rows === null) return { action: "retry" };
  const start = Date.parse(row.starts_at);
  const hit = rows.find((r) => r && r.bookingId && !usedCodes.includes(String(r.bookingId).trim().toUpperCase())
    && samePhone(r.phone || row.customer_phone, row.customer_phone) && sheetStartMs(r, timezone) === start);
  if (hit) return { action: "booked", code: String(hit.bookingId).trim().toUpperCase(), eventId: hit.eventId || null };
  return { action: "review" };
};

/**
 * decideRescheduleCheck - a reschedule whose n8n outcome was unknown. n8n updates the Calendar BEFORE
 * the Sheet, so the Sheet showing the NEW time proves both were changed. Anything else (old time,
 * missing row) is not proof either way -> review, never a blind revert.
 */
const decideRescheduleCheck = ({ hold, result, timezone }) => {
  const rows = findRows(result);
  if (rows === null) return { action: "retry" };
  const r = rows[0];
  if (r && sheetStartMs(r, timezone) === Date.parse(hold.starts_at)) return { action: "complete" };
  return { action: "review" };
};

/**
 * decideCancelCheck - a cancel whose n8n outcome was unknown. The Sheet saying cancelled = done.
 * Still active in the Sheet = back to booked (the time was never freed, so nothing is lost).
 */
const decideCancelCheck = ({ result }) => {
  if (!result || typeof result !== "object") return { action: "retry" };
  if (result.status === "not_found") return { action: "review" };
  const status = String(result.appointment_status || "").trim().toLowerCase();
  if (status === "cancelled") return { action: "cancelled" };
  if (["booked", "confirmed", "rescheduled"].includes(status)) return { action: "booked" };
  return { action: "review" };
};

module.exports = {
  DEFAULT_DURATION, ACTIVE, HOLDS,
  rangesOf, intersect, isOffOn, durationOf, lanesFor, busyByLane, busyFor, laneFree, freeSlots, orderLanes, slotMinute,
  bookOutcome, rescheduleOutcome, cancelOutcome,
  sheetStartMs, findRows, decideBookCheck, decideRescheduleCheck, decideCancelCheck, samePhone,
};
