/**
 * ============================================================
 * FILE: src/services/teamService.js
 * PURPOSE: Multi-staff Part 1: the rules for a business's "team members" (the people who take
 *          bookings: a doctor, stylist, trainer...), their own weekly hours, days off and the
 *          services they do. No database access here, so every rule is easy to test.
 *
 * WHY THIS FILE EXISTS:
 * Replyo is for any appointment business, and many have more than one person taking bookings.
 * Part 1 only stores the team; booking starts using it in Part 2 (free times per member).
 *
 * HOW IT CONNECTS:
 * Used by src/controllers/teamController.js (routes in src/routes/clinic.js). Tables:
 * team_members, team_member_time_off, team_member_services (multi-staff/part1/sql/C_create.sql).
 * Weekly hours use the SAME shape and check as the business's opening hours
 * (businessSettingsService.validateWeeklyHours). null hours = "same as the business".
 * A member's hours are NOT forced inside the business hours here: Part 2 uses the overlap of both,
 * so changing the business hours later never makes saved member hours invalid.
 * ============================================================
 */
const { cleanLine, validateWeeklyHours, isUuid, addDays } = require("./businessSettingsService");

const MAX_MEMBERS = 50;          // per business; far more than a clinic or salon needs
const MAX_SERVICES_PER_MEMBER = 200;
const MAX_TIME_OFF = 100;        // upcoming entries per member
const MAX_TIME_OFF_DAYS = 366;

// What the app calls team members, by business type (Settings > Profile > business type).
const STAFF_LABELS = {
  dental_clinic: { one: "Doctor", many: "Doctors" },
  medical_clinic: { one: "Doctor", many: "Doctors" },
  physiotherapy: { one: "Physiotherapist", many: "Physiotherapists" },
  salon_spa: { one: "Stylist", many: "Stylists" },
  fitness_studio: { one: "Trainer", many: "Trainers" },
  coaching_classes: { one: "Teacher", many: "Teachers" },
  other: { one: "Team member", many: "Team members" },
};
const staffLabel = (businessType) => STAFF_LABELS[businessType] || STAFF_LABELS.other;

const MEMBER_COLUMNS = "id, display_name, title, bookable, user_id, weekly_hours, all_services, sort_order, calendar_id, created_at, updated_at";

// Google Calendar id: an address like name@gmail.com or abc123@group.calendar.google.com (same rule as the database).
const CALENDAR_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;

/** List of service ids: unique, valid ids only. */
const cleanServiceIds = (raw) => {
  if (!Array.isArray(raw)) return { error: "Services must be a list." };
  if (raw.length > MAX_SERVICES_PER_MEMBER) return { error: `A team member can have up to ${MAX_SERVICES_PER_MEMBER} services.` };
  const out = [];
  for (const id of raw) {
    if (!isUuid(id)) return { error: "One of the services isn't valid." };
    const v = id.toLowerCase();
    if (!out.includes(v)) out.push(v);
  }
  return { value: out };
};

/**
 * checkMember - the fields an admin sends for one team member. On create (no `existing`) a name is
 * required; on update only the fields sent change. Returns { row, serviceIds } or { error }.
 * serviceIds is undefined when the list wasn't sent (keep the saved one).
 */
const checkMember = (body, existing = null) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the team member as an object." };
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const row = {};
  let serviceIds;

  if (has("display_name") || !existing) {
    const c = cleanLine(has("display_name") ? body.display_name : null, "Name", 80, { required: true });
    if (c.error) return { error: c.error };
    row.display_name = c.value;
  }
  if (has("title")) {
    const c = cleanLine(body.title, "Title", 80);
    if (c.error) return { error: c.error };
    row.title = c.value;
  }
  for (const [k, label] of [["bookable", "Takes bookings"], ["all_services", "Does all services"]]) {
    if (!has(k)) continue;
    if (typeof body[k] !== "boolean") return { error: `${label} must be true or false.` };
    row[k] = body[k];
  }
  if (has("user_id")) {
    if (body.user_id !== null && !isUuid(body.user_id)) return { error: "Choose a staff login from the list." };
    row.user_id = body.user_id === null ? null : body.user_id.toLowerCase();
  }
  if (has("weekly_hours")) {
    if (body.weekly_hours === null) row.weekly_hours = null;
    else {
      const h = validateWeeklyHours(body.weekly_hours);
      if (h.error) return { error: h.error };
      row.weekly_hours = h.value;
    }
  }
  if (has("calendar_id")) {
    const v = body.calendar_id === null ? "" : body.calendar_id;
    if (typeof v !== "string") return { error: "Calendar must be a calendar address." };
    const c = v.trim();
    if (c && (c.length < 3 || c.length > 200 || !CALENDAR_RE.test(c))) {
      return { error: "Calendar must look like name@gmail.com or ...@group.calendar.google.com." };
    }
    row.calendar_id = c || null;
  }
  if (has("sort_order")) {
    if (!Number.isInteger(body.sort_order) || body.sort_order < 0 || body.sort_order > 999) return { error: "Order must be a whole number from 0 to 999." };
    row.sort_order = body.sort_order;
  }
  if (has("service_ids")) {
    const s = cleanServiceIds(body.service_ids);
    if (s.error) return { error: s.error };
    serviceIds = s.value;
  }
  if (existing && !Object.keys(row).length && serviceIds === undefined) return { error: "Nothing to change." };
  return { row, serviceIds };
};

/**
 * checkTimeOff - { starts_on, ends_on?, reason? } whole days, today or later, at most a year long.
 * ends_on defaults to starts_on (one day). Returns { row } or { error }.
 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isRealDate = (ymd) => {
  if (typeof ymd !== "string" || !DATE_RE.test(ymd)) return false;
  const d = new Date(`${ymd}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
};
const checkTimeOff = (body, today) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the days off as an object." };
  const start = body.starts_on;
  const end = body.ends_on === undefined || body.ends_on === null || body.ends_on === "" ? start : body.ends_on;
  if (!isRealDate(start)) return { error: "Choose the first day off." };
  if (!isRealDate(end)) return { error: "Choose the last day off." };
  if (end < start) return { error: "The last day off can't be before the first." };
  if (end < today) return { error: "Those days have already passed." };
  if (end > addDays(start, MAX_TIME_OFF_DAYS)) return { error: "Days off can be at most one year long." };
  const reason = cleanLine(body.reason === undefined ? null : body.reason, "Reason", 100);
  if (reason.error) return { error: reason.error };
  return { row: { starts_on: start, ends_on: end, reason: reason.value } };
};

/** Two whole-day ranges share at least one day. */
const overlaps = (a, b) => a.starts_on <= b.ends_on && b.starts_on <= a.ends_on;

/** What the app gets for one member. `login` (name of the linked staff login) is for admins only. */
const toPublicMember = (m, { serviceIds = [], timeOff = [], login } = {}) => ({
  id: m.id,
  display_name: m.display_name,
  title: m.title || null,
  bookable: m.bookable !== false,
  weekly_hours: m.weekly_hours || null,
  all_services: m.all_services !== false,
  service_ids: m.all_services === false ? serviceIds : [],
  sort_order: Number.isInteger(m.sort_order) ? m.sort_order : 0,
  calendar_id: m.calendar_id || null,
  time_off: timeOff.map((t) => ({ id: t.id, starts_on: t.starts_on, ends_on: t.ends_on, reason: t.reason || null })),
  ...(login !== undefined ? { login } : {}),
});

module.exports = {
  MAX_MEMBERS, MAX_TIME_OFF, STAFF_LABELS, MEMBER_COLUMNS,
  staffLabel, checkMember, checkTimeOff, overlaps, toPublicMember,
};
