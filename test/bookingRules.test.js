"use strict";
/**
 * ============================================================
 * FILE: test/bookingRules.test.js
 * PURPOSE: Tests for Settings "Batch C": online booking follows each business's own Settings
 * (opening hours, closed dates, slot length, minimum notice, how far ahead).
 *
 * WHY THIS FILE EXISTS:
 * Proves the slot list, the booking check and the reschedule check agree; that closed days,
 * holidays, breaks, too-soon and too-far times are never offered or accepted; that a missing
 * settings row fails closed; that n8n is not even called for a closed day; and that the public
 * booking-info endpoint shares nothing private.
 *
 * HOW IT CONNECTS:
 * Covers src/services/bookingRulesService.js and the Batch C parts of
 * src/controllers/proxyController.js. The database and n8n are FAKES: these tests prove what
 * the backend decides and sends, not how the live n8n workflow or Google Calendar react.
 * Run: node --test test/bookingRules.test.js
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const CLINIC_A = "11111111-1111-4111-8111-111111111111";
const CLINIC_B = "22222222-2222-4222-8222-222222222222";

// Smile-like week: Mon-Sat with a lunch break, Sunday closed.
const SPLIT = [["09:00", "13:00"], ["14:00", "19:00"]];
const SETTINGS_A = {
  clinic_id: CLINIC_A, timezone: "Asia/Kolkata", slot_step_minutes: 30, min_notice_minutes: 60, max_days_ahead: 30,
  weekly_hours: { mon: SPLIT, tue: SPLIT, wed: SPLIT, thu: SPLIT, fri: SPLIT, sat: [["09:00", "14:00"]], sun: [] },
};
// Monday 2027-01-04, 10:10 in India (04:40 UTC).
const NOW = new Date("2027-01-04T04:40:00Z");
const MON = "2027-01-04";
const TUE = "2027-01-05";
const SAT = "2027-01-09";
const SUN = "2027-01-10";

// ── fake database (only what these controllers use) ──
const db = {
  tables: {},
  reset() {
    this.tables = {
      business_settings: [{ ...SETTINGS_A }, { ...SETTINGS_A, clinic_id: CLINIC_B, weekly_hours: { sun: [["10:00", "12:00"]] } }],
      business_closed_dates: [
        { clinic_id: CLINIC_A, closed_on: TUE, reason: "Doctor's family function" },
        { clinic_id: CLINIC_A, closed_on: "2026-12-01", reason: "old" },
        { clinic_id: CLINIC_B, closed_on: "2027-01-06", reason: "B only" },
      ],
      business_catalog_items: [
        { clinic_id: CLINIC_A, item_type: "service", name: "Root Canal", is_active: true },
        { clinic_id: CLINIC_A, item_type: "service", name: "Cleaning", is_active: true },
        { clinic_id: CLINIC_A, item_type: "service", name: "Old offer", is_active: false },
        { clinic_id: CLINIC_A, item_type: "product", name: "Toothbrush", is_active: true },
        { clinic_id: CLINIC_B, item_type: "service", name: "Hair spa", is_active: true },
      ],
    };
  },
  from(table) {
    const filters = [];
    let cols = null; // like Supabase: only the selected columns come back
    const pick = (r) => (cols ? Object.fromEntries(cols.map((c) => [c, r[c]])) : { ...r });
    const test1 = ([k, c, v], r) => (k === "eq" ? r[c] === v : k === "neq" ? r[c] !== v : k === "in" ? v.includes(r[c])
      : k === "lt" ? r[c] < v : k === "gt" ? r[c] > v : r[c] >= v);
    const rows = () => (db.tables[table] || []).filter((r) => filters.every((f) => test1(f, r)));
    let patch = null;
    const chain = {
      select(c) { cols = c ? c.split(",").map((x) => x.trim()) : null; return chain; },
      eq(c, v) { filters.push(["eq", c, v]); return chain; },
      neq(c, v) { filters.push(["neq", c, v]); return chain; },
      in(c, v) { filters.push(["in", c, v]); return chain; },
      gte(c, v) { filters.push(["gte", c, v]); return chain; },
      lt(c, v) { filters.push(["lt", c, v]); return chain; },
      gt(c, v) { filters.push(["gt", c, v]); return chain; },
      order() { return chain; },
      limit() { return chain; },
      // Multi-staff Part 2: the booking record (no overlap rule here: see test/appointments.test.js)
      insert(row) {
        const saved = { id: `row-${(db.tables[table] || []).length + 1}`, ...row };
        (db.tables[table] = db.tables[table] || []).push(saved);
        return { select: () => ({ single: async () => ({ data: saved, error: null }) }) };
      },
      update(p) { patch = p; return chain; },
      async maybeSingle() { const r = rows(); return { data: r[0] ? pick(r[0]) : null, error: null }; },
      then(resolve) {
        if (patch) { const hit = rows(); hit.forEach((r) => Object.assign(r, patch)); resolve({ data: hit, error: null }); return; }
        resolve({ data: rows().map(pick), error: null });
      },
    };
    return chain;
  },
};
const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };

// ── fake n8n ──
const n8nCalls = [];
let slotsReply = () => ({ available: [] });
const n8nPath = path.join(__dirname, "..", "src", "services", "n8nService.js");
require.cache[n8nPath] = {
  id: n8nPath, filename: n8nPath, loaded: true,
  exports: {
    getAvailableSlots: async (date, clinicId, grid) => { n8nCalls.push({ path: "get-slots", date, clinicId, grid }); return slotsReply(date, grid); },
    bookAppointment: async (body, clinicId) => { n8nCalls.push({ path: "form-book", body, clinicId }); return { status: "booked", bookingId: "DENT-1" }; },
    rescheduleAppointment: async (body, clinicId) => { n8nCalls.push({ path: "form-reschedule", body, clinicId }); return { status: "rescheduled" }; },
    findAppointment: async () => ({ bookingId: "DENT-1", eventId: "evt1", phone: "919876543210", status: "booked" }),
    cancelAppointment: async () => ({}),
  },
};
const auditPath = path.join(__dirname, "..", "src", "middleware", "audit.js");
const realAudit = require(auditPath);
require.cache[auditPath].exports = { ...realAudit, createAuditLog: async () => {} };

const rules = require("../src/services/bookingRulesService");
const ctl = require("../src/controllers/proxyController");

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const publicReq = (extra = {}) => ({ publicClinicId: CLINIC_A, query: {}, body: {}, headers: {}, connection: {}, ...extra });
const staffReq = (extra = {}) => ({ user: { id: "u1", role: "receptionist" }, staffClinicId: CLINIC_A, query: {}, body: {}, headers: {}, connection: {}, ...extra });
const call = async (fn, req) => { const res = fakeRes(); await fn(req, res); return res; };
const values = (day) => day.slots.map((s) => s.value.slice(11, 16));

// Controllers read the real clock; pin it for the controller tests.
const RealDate = Date;
const pinClock = (iso) => {
  const fixed = new RealDate(iso).getTime();
  global.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [fixed])); }
    static now() { return fixed; }
  };
};
test.beforeEach(() => { db.reset(); n8nCalls.length = 0; slotsReply = () => ({ available: [] }); pinClock(NOW.toISOString()); });
test.afterEach(() => { global.Date = RealDate; });

// ── rules (no database) ──

test("B1 open day: hours and the lunch break make the grid; last slot ends at closing time", () => {
  const day = rules.daySlots({ date: TUE, settings: SETTINGS_A, now: NOW });
  assert.strictEqual(day.reason, null);
  assert.deepStrictEqual(values(day), [
    "09:00", "09:30", "10:00", "10:30", "11:00", "11:30", "12:00", "12:30",
    "14:00", "14:30", "15:00", "15:30", "16:00", "16:30", "17:00", "17:30", "18:00", "18:30",
  ]);
  assert.strictEqual(day.slots[0].value, `${TUE}T09:00:00+05:30`);
  assert.match(day.slots[0].display, /^9:00\s?am$/i);
  assert.deepStrictEqual(day.ranges, ["09:00-13:00", "14:00-19:00"]);
  assert.strictEqual(day.offset, "+05:30");
  assert.deepStrictEqual(values(rules.daySlots({ date: SAT, settings: SETTINGS_A, now: NOW })).slice(-1), ["13:30"]);
});

test("B2 closed weekday, holiday, past and too far ahead give no slots and a reason", () => {
  const closed = [{ closed_on: TUE }];
  assert.strictEqual(rules.daySlots({ date: SUN, settings: SETTINGS_A, now: NOW }).reason, "closed_day");
  assert.strictEqual(rules.daySlots({ date: TUE, settings: SETTINGS_A, closedDates: closed, now: NOW }).reason, "holiday");
  assert.strictEqual(rules.daySlots({ date: "2027-01-03", settings: SETTINGS_A, now: NOW }).reason, "past");
  assert.strictEqual(rules.daySlots({ date: "2027-02-03", settings: SETTINGS_A, now: NOW }).reason, null, "today + 30 days is still bookable");
  assert.strictEqual(rules.daySlots({ date: "2027-02-04", settings: SETTINGS_A, now: NOW }).reason, "too_far");
  for (const bad of ["2027-02-30", "04-01-2027", "", null, "2027-1-5"]) assert.strictEqual(rules.daySlots({ date: bad, settings: SETTINGS_A, now: NOW }).reason, "past");
  assert.strictEqual(rules.daySlots({ date: TUE, settings: { ...SETTINGS_A, weekly_hours: {} }, now: NOW }).reason, "closed_day", "no hours saved = closed");
  assert.strictEqual(rules.reasonMessage("too_far", SETTINGS_A), "You can book up to 30 days ahead. Please pick an earlier date.");
});

test("B3 minimum notice hides times that are too soon today; staff may book right away", () => {
  // 10:10 now, 60 min notice -> earliest 11:10 -> first slot 11:30
  assert.deepStrictEqual(values(rules.daySlots({ date: MON, settings: SETTINGS_A, now: NOW })).slice(0, 2), ["11:30", "12:00"]);
  assert.deepStrictEqual(values(rules.daySlots({ date: MON, settings: SETTINGS_A, now: NOW, notice: 0 })).slice(0, 1), ["10:30"]);
  const late = new Date("2027-01-04T13:20:00Z"); // 18:50 in India
  assert.strictEqual(rules.daySlots({ date: MON, settings: SETTINGS_A, now: late }).reason, "too_soon");
  assert.strictEqual(rules.reasonMessage("too_soon"), rules.MESSAGES.none_left);
});

test("B4 slot length 15 or 60 minutes; anything else falls back to 30", () => {
  const one = { ...SETTINGS_A, weekly_hours: { tue: [["09:00", "10:00"]] } };
  assert.deepStrictEqual(values(rules.daySlots({ date: TUE, settings: { ...one, slot_step_minutes: 15 }, now: NOW })), ["09:00", "09:15", "09:30", "09:45"]);
  assert.deepStrictEqual(values(rules.daySlots({ date: TUE, settings: { ...one, slot_step_minutes: 60 }, now: NOW })), ["09:00"]);
  assert.deepStrictEqual(values(rules.daySlots({ date: TUE, settings: { ...one, slot_step_minutes: 7 }, now: NOW })), ["09:00", "09:30"]);
  const short = { ...SETTINGS_A, weekly_hours: { tue: [["09:00", "10:15"]] } };
  assert.deepStrictEqual(values(rules.daySlots({ date: TUE, settings: short, now: NOW })), ["09:00", "09:30"], "a slot must END by closing time");
  const odd = { ...SETTINGS_A, weekly_hours: { tue: [["09:00", "20:30"]] } }; // Thursday-late style hours beyond 7 PM
  assert.deepStrictEqual(values(rules.daySlots({ date: TUE, settings: odd, now: NOW })).slice(-2), ["19:30", "20:00"]);
});

test("B5 book/reschedule time must be a time the slot list could show", () => {
  const ok = (v, extra = {}) => rules.checkBookingTime({ value: v, settings: SETTINGS_A, closedDates: [{ closed_on: TUE }], now: NOW, ...extra });
  assert.deepStrictEqual(ok("2027-01-06T09:30:00+05:30"), { ok: true, value: "2027-01-06T09:30:00+05:30" });
  assert.strictEqual(ok("2027-01-06T04:00:00Z").ok, true, "same instant written in UTC");
  assert.strictEqual(ok("2027-01-06T09:30:00.000+05:30").ok, true);
  assert.strictEqual(ok("2027-01-06T09:10:00+05:30").error, rules.MESSAGES.not_offered);
  assert.strictEqual(ok("2027-01-06T13:30:00+05:30").error, rules.MESSAGES.not_offered, "lunch break");
  assert.strictEqual(ok("2027-01-06T19:00:00+05:30").error, rules.MESSAGES.not_offered, "closing time itself");
  assert.strictEqual(ok("2027-01-05T10:00:00+05:30").error, rules.MESSAGES.holiday);
  assert.strictEqual(ok("2027-01-10T10:00:00+05:30").error, rules.MESSAGES.closed_day);
  assert.strictEqual(ok("2027-01-04T10:30:00+05:30").error, rules.MESSAGES.too_soon);
  assert.strictEqual(ok("2027-01-04T10:30:00+05:30", { notice: 0 }).ok, true, "staff");
  assert.strictEqual(ok("2027-01-04T09:30:00+05:30", { notice: 0 }).error, rules.MESSAGES.past);
  assert.strictEqual(ok("2027-03-01T10:00:00+05:30").error, rules.reasonMessage("too_far", SETTINGS_A));
  // A late-evening UTC time that is already the NEXT day in India (Sunday) is judged by India's calendar.
  assert.strictEqual(ok("2027-01-09T19:00:00Z").error, rules.MESSAGES.closed_day);
  for (const bad of ["", "x", "2027-01-06", "2027-01-06 09:30", "2027-01-06T09:30:00", 1700000000000, null, undefined, {}, "2027-13-06T09:30:00+05:30"]) {
    assert.strictEqual(ok(bad).ok, false, JSON.stringify(bad));
  }
});

test("B6 n8n's free list is narrowed to allowed times; values and labels come from the rules", () => {
  const day = rules.daySlots({ date: TUE, settings: SETTINGS_A, now: NOW });
  const fromN8n = [
    { value: `${TUE}T08:30:00+05:30`, display: "8:30 am" }, // before opening
    { value: `${TUE}T09:00:00+05:30`, display: "<b>x</b>" }, // allowed (label replaced)
    { value: `${TUE}T13:00:00+05:30`, display: "1:00 pm" }, // lunch break
    { value: `${TUE}T04:00:00Z` }, // = 09:30 India, allowed
    { value: `${TUE}T19:00:00+05:30` }, // closing time
    { value: "garbage" }, null, 5,
  ];
  const kept = rules.keepOffered(fromN8n, day);
  assert.deepStrictEqual(kept.map((s) => s.value), [`${TUE}T09:00:00+05:30`, `${TUE}T09:30:00+05:30`]);
  assert.match(kept[0].display, /^9:00\s?am$/i);
  assert.deepStrictEqual(rules.keepOffered(undefined, day), []);
});

test("B7 other time zones and clock changes keep the right offset", () => {
  const dubai = { ...SETTINGS_A, timezone: "Asia/Dubai", weekly_hours: { tue: [["09:00", "10:00"]] } };
  assert.strictEqual(rules.daySlots({ date: TUE, settings: dubai, now: NOW }).slots[0].value, `${TUE}T09:00:00+04:00`);
  const london = { ...SETTINGS_A, timezone: "Europe/London", weekly_hours: { mon: [["09:00", "10:00"]], tue: [["09:00", "10:00"]] } };
  const spring = new Date("2027-03-20T00:00:00Z");
  assert.strictEqual(rules.daySlots({ date: "2027-03-29", settings: london, now: spring }).slots[0].value, "2027-03-29T09:00:00+01:00");
  assert.strictEqual(rules.daySlots({ date: "2027-03-23", settings: london, now: spring }).slots[0].value, "2027-03-23T09:00:00+00:00");
  assert.strictEqual(rules.daySlots({ date: TUE, settings: { ...dubai, timezone: "Not/AZone" }, now: NOW }).slots[0].value, `${TUE}T09:00:00+05:30`, "bad zone -> Asia/Kolkata");
});

test("B8 public booking info: hours, open days, closed dates in the window with reasons, active service names", () => {
  const info = rules.publicBookingInfo({
    settings: SETTINGS_A,
    closedDates: [{ closed_on: TUE, reason: "private" }, { closed_on: TUE }, { closed_on: "2026-12-01" }, { closed_on: "2027-06-01" }],
    services: [{ name: "Root Canal", is_active: true }, { name: "Cleaning" }, { name: "Old", is_active: false }, { name: "Cleaning" }],
    now: NOW,
  });
  assert.deepStrictEqual(info.closed_dates, [TUE]);
  assert.deepStrictEqual(info.closed_notes, [{ date: TUE, reason: "private" }], "reason shown to customers; one entry per date");
  assert.deepStrictEqual(info.services, ["Cleaning", "Root Canal"]);
  assert.strictEqual(info.hours_text, "Mon-Fri 09:00-13:00 and 14:00-19:00; Sat 09:00-14:00; Sun closed");
  assert.deepStrictEqual(info.open_days, { mon: true, tue: true, wed: true, thu: true, fri: true, sat: true, sun: false });
  assert.deepStrictEqual([info.today, info.last_bookable_date, info.max_days_ahead, info.min_notice_minutes, info.slot_minutes], [MON, "2027-02-03", 30, 60, 30]);
  const odd = rules.publicBookingInfo({ settings: SETTINGS_A, closedDates: [{ closed_on: TUE, reason: "<b>x</b>" }, { closed_on: "2027-01-06", reason: "  Pongal \n holiday " }, { closed_on: "2027-01-07", reason: "" }], now: NOW });
  assert.deepStrictEqual(odd.closed_notes, [{ date: TUE, reason: null }, { date: "2027-01-06", reason: "Pongal holiday" }, { date: "2027-01-07", reason: null }]);
});

// ── controllers (fake database + fake n8n) ──

test("B9 /slots: closed day or holiday -> no slots and n8n is NOT called", async () => {
  const tue = await call(ctl.getSlots, publicReq({ query: { date: TUE } }));
  assert.strictEqual(tue.body.data.message, "We're closed on that date (Doctor's family function). Please pick another date.");
  for (const date of [SUN, TUE, "2027-01-01", "2027-03-01"]) {
    const res = await call(ctl.getSlots, publicReq({ query: { date } }));
    assert.strictEqual(res.statusCode, 200, date);
    assert.deepStrictEqual([res.body.data.available, res.body.data.total], [[], 0]);
    assert.ok(res.body.data.message, date);
  }
  assert.strictEqual(n8nCalls.length, 0);
  assert.strictEqual((await call(ctl.getSlots, publicReq({ query: { date: "2027-01-06T10:00" } }))).statusCode, 400);
});

test("B10 /slots: open day sends the hours to n8n and returns only allowed free times", async () => {
  slotsReply = (date) => ({ date, available: [
    { value: `${date}T08:00:00+05:30`, display: "8:00 am" },
    { value: `${date}T09:00:00+05:30`, display: "9:00 am" },
    { value: `${date}T13:30:00+05:30`, display: "1:30 pm" },
    { value: `${date}T18:30:00+05:30`, display: "6:30 pm" },
  ], total: 4 });
  const res = await call(ctl.getSlots, publicReq({ query: { date: "2027-01-06", clinic_id: CLINIC_B } }));
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(n8nCalls[0], { path: "get-slots", date: "2027-01-06", clinicId: CLINIC_A, grid: { hours: "09:00-13:00,14:00-19:00", step: 30, tz_offset: "+05:30", duration: 30 } });
  assert.deepStrictEqual(res.body.data.available.map((s) => s.value.slice(11, 16)), ["09:00", "18:30"]);
  assert.strictEqual(res.body.data.total, 2);
});

test("B10b /slots with a main calendar: n8n gets the calendars, its events decide, nothing private comes back", async () => {
  db.tables.business_settings.find((r) => r.clinic_id === CLINIC_A).main_calendar_id = "main@clinic.test";
  const date = "2027-01-06";
  const event = (s, e, x = {}) => ({ id: "g1", start: { dateTime: `${date}T${s}:00+05:30` }, end: { dateTime: `${date}T${e}:00+05:30` }, ...x });
  slotsReply = () => ({ calendars: [{ id: "main@clinic.test", ok: true, events: [event("09:00", "10:00")] }] });
  let res = await call(ctl.getSlots, publicReq({ query: { date } }));
  assert.deepStrictEqual([n8nCalls[0].grid.main_calendar, n8nCalls[0].grid.calendars], ["main@clinic.test", ""], "nobody has their own calendar here");
  const times = res.body.data.available.map((s) => s.value.slice(11, 16));
  assert.ok(!times.includes("09:00") && !times.includes("09:30") && times.includes("10:00"), times.join());
  assert.strictEqual(res.body.data.total, times.length);
  assert.ok(!JSON.stringify(res.body).includes("clinic.test"), "a calendar address must never reach the public form");
  // Google can't be read: no times, and the form says to try again instead of "fully booked".
  for (const calendars of [[{ id: "main@clinic.test", ok: false, events: [] }], []]) {
    slotsReply = () => ({ calendars });
    res = await call(ctl.getSlots, publicReq({ query: { date } }));
    assert.deepStrictEqual([res.statusCode, res.body.data.available, res.body.data.closed], [200, [], false]);
    assert.match(res.body.data.message, /try again/);
  }
});

test("B11 no settings row = fail closed: no slots, no booking, n8n never called", async () => {
  db.tables.business_settings = db.tables.business_settings.filter((r) => r.clinic_id !== CLINIC_A);
  assert.strictEqual((await call(ctl.getSlots, publicReq({ query: { date: "2027-01-06" } }))).statusCode, 503);
  const book = await call(ctl.bookAppointment, publicReq({ body: { name: "T", phone: "9876543210", service: "Cleaning", booking_time: "2027-01-06T09:30:00+05:30" } }));
  assert.strictEqual(book.statusCode, 503);
  assert.strictEqual((await call(ctl.getBookingInfo, publicReq())).statusCode, 503);
  assert.strictEqual(n8nCalls.length, 0);
});

test("B12 /book: bad times refused before n8n; a good time is booked", async () => {
  const body = { name: "T", phone: "9876543210", service: "Cleaning" };
  for (const t of ["2027-01-05T10:00:00+05:30", "2027-01-10T10:00:00+05:30", "2027-01-06T13:00:00+05:30", "2027-01-04T10:30:00+05:30", "2027-01-06T09:10:00+05:30", "tomorrow"]) {
    const res = await call(ctl.bookAppointment, publicReq({ body: { ...body, booking_time: t } }));
    assert.strictEqual(res.statusCode, 400, t);
    assert.strictEqual(res.body.success, false);
  }
  assert.strictEqual(n8nCalls.length, 0);
  const holiday = await call(ctl.bookAppointment, publicReq({ body: { ...body, booking_time: "2027-01-05T10:00:00+05:30" } }));
  assert.match(holiday.body.message, /\(Doctor's family function\)/);
  assert.strictEqual(n8nCalls.length, 0);
  const ok = await call(ctl.bookAppointment, publicReq({ body: { ...body, booking_time: "2027-01-06T09:30:00+05:30" } }));
  assert.strictEqual(ok.statusCode, 201);
  assert.deepStrictEqual(n8nCalls.map((c) => c.path), ["form-book"]);
});

test("B13 /reschedule: public needs notice; staff may move to soon, never to a closed day; clinic B's hours never used", async () => {
  const pub = await call(ctl.rescheduleAppointment, publicReq({ body: { bookingId: "DENT-1", eventId: "e", phone: "9876543210", new_booking_time: "2027-01-04T10:30:00+05:30" } }));
  assert.strictEqual(pub.statusCode, 400);
  const staffSoon = await call(ctl.rescheduleAppointment, staffReq({ body: { bookingId: "DENT-1", eventId: "e", new_booking_time: "2027-01-04T10:30:00+05:30" } }));
  assert.strictEqual(staffSoon.statusCode, 200);
  // Sunday is open for clinic B only; clinic A's staff can't use it even if they send clinic_id B.
  const staffSun = await call(ctl.rescheduleAppointment, staffReq({ body: { bookingId: "DENT-1", eventId: "e", new_booking_time: "2027-01-10T10:00:00+05:30", clinic_id: CLINIC_B } }));
  assert.strictEqual(staffSun.statusCode, 400);
  assert.deepStrictEqual(n8nCalls.map((c) => c.path), ["form-reschedule"]);
});

test("B14 /booking-info: own business only, active services only, own closed dates with reasons", async () => {
  const res = await call(ctl.getBookingInfo, publicReq({ query: { clinic_id: CLINIC_B } }));
  assert.strictEqual(res.statusCode, 200);
  const d = res.body.data;
  assert.deepStrictEqual(d.services, ["Cleaning", "Root Canal"]);
  assert.deepStrictEqual(d.closed_dates, [TUE]);
  assert.deepStrictEqual(d.closed_notes, [{ date: TUE, reason: "Doctor's family function" }]);
  const text = JSON.stringify(d);
  for (const leak of ["Hair spa", "Toothbrush", "Old offer", "B only", CLINIC_A, CLINIC_B]) assert.ok(!text.includes(leak), leak);
});
