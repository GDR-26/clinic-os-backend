/**
 * ============================================================
 * FILE: src/services/bookingRulesService.js
 * PURPOSE: Settings "Batch C": which appointment times a business really offers on a date,
 *          worked out from its OWN Settings (weekly opening hours, closed dates, slot length,
 *          minimum notice and how far ahead people may book).
 *
 * WHY THIS FILE EXISTS:
 * Free time slots used to come from a fixed Mon-Sat 9 AM - 7 PM grid inside n8n, and nothing
 * checked the time when someone booked or rescheduled. So a holiday set in Settings could
 * still be booked. These rules are now the single source of truth: the slot list, the
 * booking check and the reschedule check all use the same function (daySlots), so they can
 * never disagree.
 *
 * HOW IT CONNECTS:
 * Used by src/controllers/proxyController.js (GET /api/proxy/slots, POST /book, /reschedule,
 * /staff-reschedule and GET /api/proxy/booking-info). Settings come from business_settings
 * and business_closed_dates (Batch A tables), always for the clinic the middleware decided,
 * never from the browser. Nothing here talks to the database, so it is easy to test.
 * Google Calendar stays the source of which times are already taken (n8n checks that).
 * ============================================================
 */

const { DAYS, DEFAULT_SETTINGS, isValidTimezone, todayIn, addDays, formatHours } = require("./businessSettingsService");

const STEPS = [15, 30, 60];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A time the booking form sends: "2026-12-21T09:30:00+05:30" (seconds and offset required).
const BOOKING_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

// Messages people see. Short and never technical.
const MESSAGES = {
  closed_day: "We're closed on that day. Please pick another date.",
  holiday: "We're closed on that date. Please pick another date.",
  past: "That date has already passed. Please pick another date.",
  too_far: (days) => `You can book up to ${days} days ahead. Please pick an earlier date.`,
  too_soon: "That time is too soon to book online. Please pick a later time.",
  not_offered: "Please pick one of the times shown for that day.",
  bad_time: "Please pick a time from the list.",
  none_left: "There are no times left on this day. Please pick another date.",
  not_set_up: "Online booking isn't available right now. Please contact us directly.",
};

// A closed date's reason as customers see it: one short line, or null. (Saved reasons are already
// checked: max 100 characters, no < > {{ }}; this only guards against odd old rows.)
const noteOf = (row) => {
  const text = row && typeof row.reason === "string" ? row.reason.replace(/\s+/g, " ").trim().slice(0, 100) : "";
  return text && !/[<>]|\{\{|\}\}/.test(text) ? text : null;
};

const isRealDate = (ymd) => {
  if (typeof ymd !== "string" || !DATE_RE.test(ymd)) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
};

/** The settings with safe fallbacks for anything missing or out of range. */
const effectiveRules = (settings) => {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  return {
    timezone: isValidTimezone(s.timezone) ? s.timezone : DEFAULT_SETTINGS.timezone,
    weekly: s.weekly_hours && typeof s.weekly_hours === "object" ? s.weekly_hours : {},
    step: STEPS.includes(s.slot_step_minutes) ? s.slot_step_minutes : DEFAULT_SETTINGS.slot_step_minutes,
    notice: Number.isInteger(s.min_notice_minutes) && s.min_notice_minutes >= 0 ? s.min_notice_minutes : DEFAULT_SETTINGS.min_notice_minutes,
    ahead: Number.isInteger(s.max_days_ahead) && s.max_days_ahead >= 1 ? s.max_days_ahead : DEFAULT_SETTINGS.max_days_ahead,
  };
};

/** "mon".."sun" for a YYYY-MM-DD date (the calendar day itself, no time zone involved). */
const dayKey = (ymd) => DAYS[(new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7];

const pad = (n) => String(n).padStart(2, "0");
const hhmm = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
const minutesOf = (t) => {
  const m = /^(\d{2}):(\d{2})$/.exec(String(t || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Minutes the time zone is ahead of UTC at one instant (Asia/Kolkata: 330). */
const offsetMinutes = (tz, instantMs) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(instantMs));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(instantMs / 1000) * 1000) / 60000);
};

const offsetText = (min) => `${min < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(min) / 60))}:${pad(Math.abs(min) % 60)}`;

/** The instant of a wall-clock time (date + minutes after midnight) in the time zone. */
const localToInstant = (ymd, minutes, tz) => {
  const guess = Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)), 0, minutes);
  let off = offsetMinutes(tz, guess);
  const second = offsetMinutes(tz, guess - off * 60000); // corrects the guess once around a clock change
  off = second;
  return { ms: guess - off * 60000, offset: off };
};

const displayTime = (ms, tz) =>
  new Date(ms).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: tz });

/**
 * daySlots - every time the business offers on `date`, before Google Calendar removes taken ones.
 * Returns { slots: [{ value, display, ms }], reason, ranges, step, offset } where reason is null
 * when the day is open, or one of: past, too_far, holiday, closed_day.
 * `notice` (minutes) can be lowered for staff; default = the business's minimum notice.
 */
const daySlots = ({ date, settings, closedDates = [], now = new Date(), notice } = {}) => {
  const r = effectiveRules(settings);
  const today = todayIn(r.timezone, now);
  const result = { date, slots: [], reason: null, ranges: [], step: r.step, offset: "+00:00", timezone: r.timezone };
  if (!isRealDate(date)) return { ...result, reason: "past" };
  if (date < today) return { ...result, reason: "past" };
  if (date > addDays(today, r.ahead)) return { ...result, reason: "too_far" };
  const holiday = closedDates.find((d) => d && d.closed_on === date);
  if (holiday) return { ...result, reason: "holiday", note: noteOf(holiday) };
  const ranges = (Array.isArray(r.weekly[dayKey(date)]) ? r.weekly[dayKey(date)] : [])
    .map(([a, b]) => [minutesOf(a), minutesOf(b)])
    .filter(([a, b]) => a !== null && b !== null && a < b);
  if (!ranges.length) return { ...result, reason: "closed_day" };

  const earliest = now.getTime() + (Number.isInteger(notice) && notice >= 0 ? notice : r.notice) * 60000;
  const slots = [];
  for (const [open, close] of ranges) {
    for (let t = open; t + r.step <= close; t += r.step) {
      const { ms, offset } = localToInstant(date, t, r.timezone);
      if (ms < earliest) continue;
      slots.push({ value: `${date}T${hhmm(t)}:00${offsetText(offset)}`, display: displayTime(ms, r.timezone), ms });
    }
  }
  const noon = localToInstant(date, 12 * 60, r.timezone).offset;
  return {
    ...result,
    slots,
    reason: slots.length ? null : "too_soon",
    ranges: ranges.map(([a, b]) => `${hhmm(a)}-${hhmm(b)}`),
    offset: offsetText(noon),
  };
};

/**
 * Text for a reason code (null when the day is fine). A closed date's reason is shown to customers
 * (Dhruv's choice, 2026-12-18): Settings labels it "customers see this".
 */
const reasonMessage = (reason, settings, note = null) => {
  if (!reason) return null;
  if (reason === "holiday" && note) return `We're closed on that date (${note}). Please pick another date.`;
  if (reason === "too_far") return MESSAGES.too_far(effectiveRules(settings).ahead);
  if (reason === "too_soon") return MESSAGES.none_left;
  return MESSAGES[reason] || MESSAGES.not_offered;
};

/**
 * checkBookingTime - is `value` one of the times the business offers? Used for book and
 * reschedule, so a booking can only land on a time the slot list could have shown.
 * Returns { ok: true, value } or { ok: false, error }.
 */
const checkBookingTime = ({ value, settings, closedDates = [], now = new Date(), notice } = {}) => {
  if (typeof value !== "string" || !BOOKING_TIME_RE.test(value.trim())) return { ok: false, error: MESSAGES.bad_time };
  const ms = Date.parse(value.trim());
  if (Number.isNaN(ms)) return { ok: false, error: MESSAGES.bad_time };
  const r = effectiveRules(settings);
  // The business's own calendar date for this instant (the browser's offset doesn't matter).
  const date = todayIn(r.timezone, new Date(ms));
  const day = daySlots({ date, settings, closedDates, now, notice });
  if (day.reason && day.reason !== "too_soon") return { ok: false, error: reasonMessage(day.reason, settings, day.note) };
  if (day.slots.some((s) => s.ms === ms)) return { ok: true, value: value.trim() };
  if (ms < now.getTime() + (Number.isInteger(notice) ? notice : r.notice) * 60000) {
    return { ok: false, error: ms < now.getTime() ? MESSAGES.past : MESSAGES.too_soon };
  }
  return { ok: false, error: MESSAGES.not_offered };
};

/**
 * keepOffered - n8n's free list (Calendar already checked) narrowed to the times daySlots allows.
 * Uses n8n's entries only to know which times are free; value and display come from the rules.
 */
const keepOffered = (n8nAvailable, day) => {
  const free = new Set(
    (Array.isArray(n8nAvailable) ? n8nAvailable : [])
      .map((s) => (s && typeof s.value === "string" ? Date.parse(s.value) : NaN))
      .filter((ms) => !Number.isNaN(ms)),
  );
  return day.slots.filter((s) => free.has(s.ms)).map(({ value, display }) => ({ value, display }));
};

/**
 * publicBookingInfo - what the public booking form may know (no private data): opening hours
 * text, which weekdays are open, closed dates in the bookable window (no reasons), limits and the
 * names of active services.
 */
const publicBookingInfo = ({ settings, closedDates = [], services = [], now = new Date() }) => {
  const r = effectiveRules(settings);
  const today = todayIn(r.timezone, now);
  const last = addDays(today, r.ahead);
  const inWindow = closedDates.filter((d) => d && isRealDate(d.closed_on) && d.closed_on >= today && d.closed_on <= last);
  const openDays = {};
  for (const d of DAYS) openDays[d] = Array.isArray(r.weekly[d]) && r.weekly[d].length > 0;
  return {
    timezone: r.timezone,
    today,
    last_bookable_date: last,
    hours_text: formatHours(r.weekly),
    open_days: openDays,
    closed_dates: [...new Set(inWindow.map((d) => d.closed_on))].sort(),
    // Same dates with the reason customers see (null = no reason given). Added 2026-12-18.
    closed_notes: inWindow
      .filter((d, i) => inWindow.findIndex((x) => x.closed_on === d.closed_on) === i)
      .map((d) => ({ date: d.closed_on, reason: noteOf(d) }))
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
    max_days_ahead: r.ahead,
    min_notice_minutes: r.notice,
    slot_minutes: r.step,
    services: [...new Set(services.filter((s) => s && s.is_active !== false && typeof s.name === "string").map((s) => s.name))]
      .sort((a, b) => a.localeCompare(b)),
  };
};

module.exports = {
  MESSAGES,
  STEPS,
  effectiveRules,
  dayKey,
  offsetMinutes,
  offsetText,
  localToInstant,
  daySlots,
  reasonMessage,
  checkBookingTime,
  keepOffered,
  publicBookingInfo,
};
