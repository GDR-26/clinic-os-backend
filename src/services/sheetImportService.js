/**
 * ============================================================
 * FILE: src/services/sheetImportService.js
 * PURPOSE: Multi-staff Part 2c. Copies the bookings that are still only in the Google Sheet
 * (everything made before Part 2 went live) into the Supabase appointments table.
 *
 * WHY THIS FILE EXISTS:
 * From Part 2 on, Supabase is the booking record. Older bookings live only in the Sheet, so
 * Replyo can't see them for free times, history or (later) per-person calendars. This reads the
 * Sheet through the SAME n8n "dashboard" webhook the Appointments page uses (no n8n change),
 * and adds each Sheet booking once.
 *
 * SAFE BY DESIGN:
 * - Preview first: plan() changes nothing and says what would happen.
 * - Each Booking ID is added at most once (already there -> skipped), so running it twice is safe.
 * - Never forced: a booking that overlaps one already held is NOT added; it is listed instead.
 * - Imported rows are status as in the Sheet, check_state 'ok', source 'import', shared lane
 *   (no person), 30 minutes (the Booking Engine always made 30-minute Calendar events).
 * - Nothing private in the answer: booking code, date/time and the reason only (no names, phones).
 *
 * BEFORE THE SWITCH TO SUPABASE (2026-12-29): the same button also compares every Sheet row with
 * Replyo's record and brings over what only the Sheet knows (planSync): Google's event id, a visit marked
 * attended / missed / cancelled there, and which reminders already went out, so nobody gets them twice.
 * Other differences are only listed; Replyo's record is never overwritten with an older time.
 *
 * HOW IT CONNECTS: src/controllers/sheetImportController.js (admin only). Tested in
 * test/sheetImport.test.js with fake n8n + fake database.
 * ============================================================
 */
const { localToInstant, effectiveRules } = require("./bookingRulesService");

const DURATION = 30;
const MAX_ROWS = 5000;
const MAX_LISTED = 50; // problem rows shown in the answer

// Sheet status -> appointments status. Anything else is skipped (and listed).
const STATUS_MAP = {
  booked: "booked", confirmed: "booked", rescheduled: "booked",
  cancelled: "cancelled", canceled: "cancelled",
  attended: "attended", not_attended: "not_attended", "no-show": "not_attended", no_show: "not_attended",
};
const ACTIVE = ["pending", "booked"];

const clean = (v) => (v == null ? "" : String(v).trim());

/** The Sheet's columns arrive as 'bookingId', 'Booking ID', 'booking_id'...: one tidy key each. */
const tidyRow = (raw) => {
  const r = {};
  for (const k of Object.keys(raw || {})) r[String(k).toLowerCase().trim().replace(/[\s_]+/g, "")] = raw[k];
  return {
    code: clean(r.bookingid).toUpperCase(),
    eventId: clean(r.eventid),
    name: clean(r.name),
    phone: clean(r.phone),
    email: clean(r.email),
    service: clean(r.service),
    date: clean(r.date),
    time: clean(r.time),
    bookingDatetime: clean(r.bookingdatetime),
    status: clean(r.status).toLowerCase().replace(/\s+/g, "_"),
    attended: clean(r.attended).toLowerCase(),
    sent: { first_reminder: clean(r.reminder24hrsent), second_reminder: clean(r.reminder1hrsent), review: clean(r.reviewsent), no_show: clean(r.noshowsent) },
  };
};

/**
 * startOf - when the booking starts. The date + time columns first: n8n updates them on every
 * reschedule, and the old Cancel Engine overwrote booking_datetime with the cancel time.
 * Dates: 21/12/2026 or 2026-12-21. Times: 10:30 am, 10:30 AM, 10:30 (24 h).
 * Falls back to booking_datetime (ISO) only for rows that are not cancelled.
 */
const startOf = (row, timezone) => {
  let ymd = null;
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(row.date);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(row.date);
  if (dmy) ymd = `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  else if (iso) ymd = `${iso[1]}-${iso[2]}-${iso[3]}`;
  const t = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?\s*m?\.?$/i.exec(row.time.replace(/\s+/g, " "));
  if (ymd && t) {
    let h = Number(t[1]);
    const m = Number(t[2]);
    if (t[3]) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (t[3].toLowerCase() === "p" ? 12 : 0);
    }
    const mo = Number(ymd.slice(5, 7));
    const d = Number(ymd.slice(8, 10));
    if (h > 23 || m > 59 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return localToInstant(ymd, h * 60 + m, timezone).ms;
  }
  if (row.bookingDatetime && row.status !== "cancelled" && /^\d{4}-\d{2}-\d{2}T/.test(row.bookingDatetime)) {
    const ms = Date.parse(row.bookingDatetime);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
};

const statusOf = (row) => {
  if (row.attended === "yes") return "attended";
  return STATUS_MAP[row.status] || (row.status === "" ? "booked" : null);
};

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

/**
 * planImport - pure. Decides for every Sheet row: add, or skip with a reason.
 *   reasons: no_booking_id, duplicate_in_sheet, already_there, bad_time, unknown_status,
 *            missing_details, overlap
 * `existing` = this business's appointments rows { booking_code, starts_at, ends_at, status }.
 */
const planImport = ({ clinicId, sheetRows, existing = [], services = [], timezone }) => {
  const codesThere = new Set(existing.filter((e) => e.booking_code).map((e) => String(e.booking_code).toUpperCase()));
  const held = existing.filter((e) => ACTIVE.includes(e.status))
    .map((e) => ({ start: Date.parse(e.starts_at), end: Date.parse(e.ends_at) }));
  const serviceByName = new Map(services.filter((s) => s && s.name)
    .map((s) => [String(s.name).trim().toLowerCase(), String(s.id).toLowerCase()]));

  const add = [];
  const skipped = [];
  const seen = new Set();
  const skip = (row, reason, start) => skipped.push({
    booking_code: row.code || null, starts_at: start ? new Date(start).toISOString() : null, reason,
  });

  for (const raw of sheetRows) {
    const row = tidyRow(raw);
    if (!row.code) { skip(row, "no_booking_id"); continue; }
    if (seen.has(row.code)) { skip(row, "duplicate_in_sheet"); continue; }
    seen.add(row.code);
    if (codesThere.has(row.code)) { skip(row, "already_there"); continue; }
    const start = startOf(row, timezone);
    if (start === null) { skip(row, "bad_time"); continue; }
    const status = statusOf(row);
    if (!status) { skip(row, "unknown_status", start); continue; }
    if (row.name.length < 1 || row.phone.length < 6 || row.phone.length > 20 || row.code.length < 3 || row.code.length > 60) {
      skip(row, "missing_details", start); continue;
    }
    const end = start + DURATION * 60000;
    if (ACTIVE.includes(status)) {
      if (held.some((h) => overlaps(h, { start, end }))) { skip(row, "overlap", start); continue; }
      held.push({ start, end });
    }
    const serviceName = (row.service || "Appointment").slice(0, 120);
    add.push({
      clinic_id: clinicId, booking_code: row.code, lane: clinicId, team_member_id: null, staff_name: null,
      service_id: serviceByName.get(serviceName.toLowerCase()) || null, service_name: serviceName,
      duration_minutes: DURATION, starts_at: new Date(start).toISOString(), ends_at: new Date(end).toISOString(),
      customer_name: row.name.slice(0, 120), customer_phone: row.phone,
      customer_email: row.email && row.email.length <= 254 && row.email.includes("@") ? row.email : null,
      status, check_state: "ok", check_reason: null, source: "import",
      calendar_event_id: row.eventId ? row.eventId.slice(0, 200) : null,
    });
  }
  return { add, skipped };
};

/**
 * planSync - pure. For Sheet rows that Replyo already has: what to copy, and what is different.
 * `existing` = this business's appointments, `messages` = its rows of booking_messages.
 */
const planSync = ({ clinicId, sheetRows, existing = [], messages = [], timezone }) => {
  const byCode = new Map(existing.filter((e) => e.booking_code).map((e) => [String(e.booking_code).toUpperCase(), e]));
  const key = (id, kind, at) => `${id}|${kind}|${Date.parse(at)}`;
  const there = new Set(messages.map((m) => key(m.appointment_id, m.kind, m.starts_at)));
  const eventIds = new Set(existing.map((e) => e.calendar_event_id).filter(Boolean));
  const out = { matched: 0, updates: [], messages: [], differences: [], only_in_replyo: 0 };
  const seen = new Set();
  for (const raw of sheetRows) {
    const row = tidyRow(raw);
    const mine = row.code && !seen.has(row.code) ? byCode.get(row.code) : null;
    if (!mine) continue;
    seen.add(row.code);
    out.matched += 1;
    const patch = {};
    if (row.eventId && !mine.calendar_event_id && !eventIds.has(row.eventId)) { patch.calendar_event_id = row.eventId.slice(0, 200); eventIds.add(row.eventId); }
    const status = statusOf(row);
    if (status && status !== mine.status) {
      if (mine.status === "booked" && mine.check_state === "ok" && ["cancelled", "attended", "not_attended"].includes(status)) patch.status = status;
      else out.differences.push({ booking_code: row.code, what: "status", sheet: status, replyo: mine.status });
    }
    const start = startOf(row, timezone);
    if (start !== null && start !== Date.parse(mine.starts_at)) {
      out.differences.push({ booking_code: row.code, what: "time", sheet: new Date(start).toISOString(), replyo: mine.starts_at });
    }
    if (Object.keys(patch).length) out.updates.push({ id: mine.id, booking_code: row.code, patch });
    for (const [kind, value] of Object.entries(row.sent)) {
      if (/^(|no|false|0)$/i.test(value) || there.has(key(mine.id, kind, mine.starts_at))) continue;
      out.messages.push({ clinic_id: clinicId, appointment_id: mine.id, kind, starts_at: mine.starts_at, status: /^yes$/i.test(value) ? "sent" : "failed", from_sheet: true });
    }
  }
  out.only_in_replyo = existing.filter((e) => e.booking_code && !["failed", "pending"].includes(e.status) && !seen.has(String(e.booking_code).toUpperCase())).length;
  return out;
};

const summariseSync = (s) => ({
  matched: s.matched, only_in_replyo: s.only_in_replyo,
  event_ids: s.updates.filter((u) => u.patch.calendar_event_id).length,
  statuses: s.updates.filter((u) => u.patch.status).length,
  messages: s.messages.length,
  differences: s.differences.slice(0, MAX_LISTED), differences_total: s.differences.length,
});

/** Counts per reason and per status, plus up to MAX_LISTED problem rows (no names or phones). */
const summarise = ({ sheetTotal, add, skipped, added = null, failed = [] }) => {
  const byStatus = {};
  for (const r of add) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  const byReason = {};
  for (const s of [...skipped, ...failed]) byReason[s.reason] = (byReason[s.reason] || 0) + 1;
  const problems = [...skipped, ...failed].filter((s) => s.reason !== "already_there");
  return {
    sheet_rows: sheetTotal,
    to_add: add.length,
    added,
    by_status: byStatus,
    skipped: byReason,
    problems: problems.slice(0, MAX_LISTED),
    problems_total: problems.length,
  };
};

const createSheetImportService = ({ db, fetchSheetRows, log = console }) => {
  const load = async (clinicId) => {
    const sheet = await fetchSheetRows(clinicId);
    if (!sheet.configured) return { notConfigured: true };
    const rows = Array.isArray(sheet.records) ? sheet.records : [];
    if (rows.length > MAX_ROWS) return { tooMany: true };

    const { data: settings, error: e1 } = await db.from("business_settings")
      .select("timezone").eq("clinic_id", clinicId).maybeSingle();
    if (e1) throw e1;
    if (!settings) return { notSetUp: true };
    const timezone = effectiveRules(settings).timezone;

    const all = async (table, columns) => { // Supabase returns at most 1,000 rows at a time
      const out = [];
      for (let i = 0; ; i += 1000) {
        const { data, error } = await db.from(table).select(columns).eq("clinic_id", clinicId).order("id", { ascending: true }).range(i, i + 999);
        if (error) throw error;
        out.push(...(data || []));
        if (!data || data.length < 1000) return out;
      }
    };
    const existing = await all("appointments", "id, booking_code, starts_at, ends_at, status, check_state, calendar_event_id");
    const messages = await all("booking_messages", "id, appointment_id, kind, starts_at");
    const { data: services, error: e3 } = await db.from("business_catalog_items")
      .select("id, name").eq("clinic_id", clinicId).eq("item_type", "service");
    if (e3) throw e3;

    return {
      rows, plan: planImport({ clinicId, sheetRows: rows, existing, services: services || [], timezone }),
      sync: planSync({ clinicId, sheetRows: rows, existing, messages, timezone }),
    };
  };

  /** preview - nothing is written. */
  const preview = async (clinicId) => {
    const l = await load(clinicId);
    if (!l.plan) return l;
    return { summary: { ...summarise({ sheetTotal: l.rows.length, ...l.plan }), sync: summariseSync(l.sync) } };
  };

  /** run - adds the planned rows one by one; the database still refuses overlaps and repeated codes. */
  const run = async (clinicId) => {
    let l = await load(clinicId);
    if (!l.plan) return l;
    let added = 0;
    const failed = [];
    for (const row of l.plan.add) {
      const { error } = await db.from("appointments").insert(row);
      if (!error) { added += 1; continue; }
      const reason = error.code === "23P01" ? "overlap" : error.code === "23505" ? "already_there" : "not_saved";
      if (reason === "not_saved") log.error("sheet import: row not saved", error.code || "unknown");
      failed.push({ booking_code: row.booking_code, starts_at: row.starts_at, reason });
    }
    const summary = summarise({ sheetTotal: l.rows.length, add: l.plan.add, skipped: l.plan.skipped, added, failed });
    if (added) l = await load(clinicId); // the rows just added also get their event id and messages
    let notSaved = 0;
    const save = async (query) => { const { error } = await query; if (error && error.code !== "23505") { notSaved += 1; log.error("sheet sync: not saved", error.code || "unknown"); } };
    for (const u of l.sync.updates) {
      await save(db.from("appointments").update({ ...u.patch, updated_at: new Date().toISOString() }).eq("id", u.id).eq("clinic_id", clinicId));
    }
    for (const m of l.sync.messages) await save(db.from("booking_messages").insert(m));
    return { summary: { ...summary, sync: { ...summariseSync(l.sync), not_saved: notSaved } } };
  };

  return { preview, run };
};

/** Same source as GET /api/dashboard-data: the clinic's own n8n dashboard webhook (server-side token). */
const fetchSheetRowsFor = (db) => async (clinicId) => {
  const { data: clinic, error } = await db.from("clinics")
    .select("dashboard_webhook_url, dashboard_token").eq("id", clinicId).single();
  if (error || !clinic) throw error || new Error("clinic not found");
  if (!clinic.dashboard_webhook_url || !clinic.dashboard_token) return { configured: false, records: [] };
  const res = await fetch(clinic.dashboard_webhook_url, {
    headers: { "X-Dashboard-Token": clinic.dashboard_token }, signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`sheet read failed (${res.status})`);
  const records = await res.json();
  return { configured: true, records: Array.isArray(records) ? records : [] };
};

let shared = null;
const getSheetImportService = () => {
  if (!shared) {
    const db = require("../config/supabase");
    shared = createSheetImportService({ db, fetchSheetRows: fetchSheetRowsFor(db) });
  }
  return shared;
};

module.exports = {
  createSheetImportService, getSheetImportService, planImport, planSync, tidyRow, startOf, statusOf, summarise,
  fetchSheetRowsFor, DURATION, MAX_ROWS,
};
