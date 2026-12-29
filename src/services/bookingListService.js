/**
 * ============================================================
 * FILE: src/services/bookingListService.js
 * PURPOSE: Reads bookings from Supabase in the shape the staff app and the booking form already know
 *          (the old Google Sheet's column names), so those screens didn't have to change.
 *   list(clinicId)            every booking, for Home, Appointments and Insights
 *   find(clinicId, {...})     one booking by Booking ID, or all bookings of a phone number
 *   valuesFor(clinicId)       what a visit is worth, from the business's own Services & prices
 *   rowsFor(clinicId, rows)   the same shape for given rows (the spare Sheet copy uses it)
 *
 * WHAT USED TO BE COLUMNS IN THE SHEET:
 *   reminder_1hr_sent and the others  = a row in booking_messages for this visit time
 *   recovered = a missed or cancelled visit whose customer got the "book again?" message and later came
 *
 * TENANT SAFETY: every query is limited to the clinic id the caller passes (from the login or the link).
 * ============================================================
 */
const { cleanBookingCode } = require("../utils/bookingCode");
const { effectiveRules } = require("./bookingRulesService");

const COLUMNS = "id, clinic_id, booking_code, team_member_id, staff_name, service_id, service_name, services, duration_minutes, starts_at, ends_at, "
  + "customer_name, customer_phone, customer_email, status, check_state, hold_for, calendar_event_id, created_at, updated_at";
const SHOWN = ["booked", "cancelled", "attended", "not_attended"];
const FLAGS = { first_reminder: "reminder_24hr_sent", second_reminder: "reminder_1hr_sent", review: "review_sent", no_show: "no_show_sent" };

const labels = new Map();
/** "21/12/2026" and "10:00 am" in the business's own time zone, as the Sheet had them. */
const dateAndTime = (iso, tz) => {
  if (!labels.has(tz)) {
    labels.set(tz, [new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric" }),
      new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: true })]);
  }
  const [d, t] = labels.get(tz);
  const at = new Date(iso);
  return { date: d.format(at), time: t.format(at).replace(/\s/g, " ").toLowerCase() };
};

/** What one service is worth: its price, its starting price, or the lowest of a range. null = no price. */
const worth = (s) => {
  const n = s.price_type === "range" ? s.price_min : s.price_type === "quote" ? null : s.price;
  return n === null || n === undefined || Number.isNaN(Number(n)) ? null : Number(n);
};

/**
 * valueWith - value(row) = what a visit is worth, from the price list; null when none of its services has a price.
 * value.parts(row) = the same per service of the visit, in order, null where there is no price.
 */
const valueWith = (catalog) => {
  const byId = new Map(catalog.map((s) => [String(s.id).toLowerCase(), worth(s)]));
  const byName = new Map(catalog.map((s) => [String(s.name || "").trim().toLowerCase(), worth(s)]));
  const partsOf = (row) => (Array.isArray(row.services) && row.services.length
    ? row.services.map((s) => byId.get(String(s.id).toLowerCase()) ?? byName.get(String(s.name || "").trim().toLowerCase()))
    : row.service_id && byId.has(String(row.service_id).toLowerCase()) ? [byId.get(String(row.service_id).toLowerCase())]
      : String(row.service_name || "").split(" + ").map((n) => byName.get(n.trim().toLowerCase()))).map((v) => v ?? null);
  const value = (row) => { const known = partsOf(row).filter((v) => v !== null); return known.length ? known.reduce((a, b) => a + b, 0) : null; };
  value.parts = partsOf;
  return value;
};

/** Ids of the missed or cancelled visits that were won back. One visit that took place wins back one of them, the latest. */
const recoveredIds = (rows, wasAsked) => {
  const out = new Set();
  const missed = new Map(); // phone number -> its missed visits so far, oldest first
  for (const r of [...rows].sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))) {
    const phone = String(r.customer_phone || "").replace(/\D/g, "").slice(-10);
    if (phone.length < 10) continue;
    const before = missed.get(phone) || [];
    if (r.status === "attended") { if (before.length) out.add(before.pop()); }
    else if (["not_attended", "cancelled"].includes(r.status) && wasAsked(r)) missed.set(phone, [...before, r.id]);
  }
  return out;
};

const createBookingListService = ({ db }) => {
  const allRows = async (query) => {
    const out = [];
    for (let i = 0; ; i += 1000) {
      const { data, error } = await query().range(i, i + 999);
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < 1000) return out;
    }
  };

  const timezoneOf = async (clinicId) => {
    const { data, error } = await db.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    return effectiveRules(data || {}).timezone;
  };

  /** Messages of these visits (or of the whole business): Map appointment id -> [{ kind, starts_at, status }]. */
  const messagesOf = async (clinicId, ids = null) => {
    const rows = await allRows(() => {
      const q = db.from("booking_messages").select("id, appointment_id, kind, starts_at, status").eq("clinic_id", clinicId);
      return (ids ? q.in("appointment_id", ids) : q).order("id", { ascending: true });
    });
    const map = new Map();
    for (const m of rows) map.set(m.appointment_id, [...(map.get(m.appointment_id) || []), m]);
    return map;
  };

  const valuesFor = async (clinicId) => {
    const { data, error } = await db.from("business_catalog_items").select("id, name, price, price_type, price_min").eq("clinic_id", clinicId).eq("item_type", "service");
    if (error) throw error;
    return valueWith(data || []);
  };

  /** One booking with the Sheet's column names. `messages` = this visit's rows of booking_messages. */
  const shape = (r, messages, tz) => {
    const now = messages.filter((m) => Date.parse(m.starts_at) === Date.parse(r.starts_at)); // a moved visit starts fresh
    const flags = {};
    for (const [kind, column] of Object.entries(FLAGS)) {
      const m = now.find((x) => x.kind === kind);
      flags[column] = !m ? "" : m.status === "failed" ? "failed" : "yes";
    }
    const moved = r.status === "booked" && now.some((m) => m.kind === "moved");
    return {
      bookingId: r.booking_code || "", eventId: r.calendar_event_id || "", name: r.customer_name, phone: r.customer_phone, email: r.customer_email || "",
      ...dateAndTime(r.starts_at, tz), service: r.service_name, status: moved ? "rescheduled" : r.status, booking_datetime: r.starts_at, ...flags,
    };
  };

  const rowsFor = async (clinicId, rows) => {
    const tz = await timezoneOf(clinicId);
    const messages = rows.length ? await messagesOf(clinicId, rows.map((r) => r.id)) : new Map();
    return rows.map((r) => shape(r, messages.get(r.id) || [], tz));
  };

  const list = async (clinicId) => {
    const [tz, value, messages, rows] = await Promise.all([
      timezoneOf(clinicId), valuesFor(clinicId), messagesOf(clinicId),
      allRows(() => db.from("appointments").select(COLUMNS).eq("clinic_id", clinicId).in("status", SHOWN).order("id", { ascending: true })),
    ]);
    const shaped = new Map(rows.map((r) => [r.id, shape(r, messages.get(r.id) || [], tz)]));
    const won = recoveredIds(rows, (r) => shaped.get(r.id).no_show_sent === "yes");
    return rows.map((r) => ({
      ...shaped.get(r.id), recovered: won.has(r.id) ? "yes" : "", value: value(r), service_values: value.parts(r), staff_id: r.team_member_id, staff_name: r.staff_name,
      starts_at: r.starts_at, ends_at: r.ends_at, duration_minutes: r.duration_minutes,
    }));
  };

  /** Same answers as n8n's old Find workflow: one row, { multiple_found } or { not_found }. Unconfirmed bookings are not found. */
  const find = async (clinicId, { code, phone }) => {
    const c = cleanBookingCode(code);
    const digits = String(phone || "").replace(/\D/g, "");
    if (!c && digits.length < 10) return { status: "not_found" };
    let q = db.from("appointments").select(COLUMNS).eq("clinic_id", clinicId).in("status", SHOWN);
    q = c ? q.eq("booking_code", c) : q.like("customer_phone", `%${digits.slice(-10)}`).order("starts_at", { ascending: false }).limit(20);
    const { data, error } = await q;
    if (error) throw error;
    const rows = await rowsFor(clinicId, data || []);
    if (!rows.length) return { status: "not_found" };
    return rows.length === 1 ? { ...rows[0], appointment_status: rows[0].status } : { status: "multiple_found", phone: rows[0].phone, bookings: JSON.stringify(rows) };
  };

  return { list, find, rowsFor, messagesOf, valuesFor, timezoneOf };
};

let real = null;
const getBookingListService = () => {
  if (!real) real = createBookingListService({ db: require("../config/supabase") });
  return real;
};

module.exports = { createBookingListService, getBookingListService, dateAndTime, worth, valueWith, recoveredIds, COLUMNS, FLAGS };
