"use strict";
/**
 * Multi-staff Part 2: the booking record (src/services/appointmentRules.js + appointmentService.js,
 * bookingCheckController.js). Run: node --test test/appointments.test.js
 *
 * The database and n8n are FAKES. The fake database copies the real rules that matter here:
 * no overlapping 'pending'/'booked' rows in one lane (23P01), one Booking ID per business (23505),
 * one waiting hold per booking (23505) and complete_reschedule (all-or-nothing swap). The real SQL is
 * tested on PostgreSQL in project-files/multi-staff/part2/sql/test-harness.
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const rules = require("../src/services/appointmentRules");
const { createAppointmentService, MESSAGES } = require("../src/services/appointmentService");

const A = "a0000000-0000-4000-8000-000000000001";
const B = "b0000000-0000-4000-8000-000000000002";
const RAO = "11111111-0000-4000-8000-000000000001";
const SEN = "11111111-0000-4000-8000-000000000002";
const CLEAN = "f0000000-0000-4000-8000-00000000000a";
const IMPLANT = "f0000000-0000-4000-8000-00000000000b";
const D = "2026-12-23"; // a Wednesday
const ALL = [["09:00", "18:00"]];
const SETTINGS = {
  timezone: "Asia/Kolkata", slot_step_minutes: 30, min_notice_minutes: 0, max_days_ahead: 60,
  weekly_hours: { mon: ALL, tue: ALL, wed: ALL, thu: ALL, fri: ALL, sat: ALL, sun: [] },
};
const BOOKING = { settings: SETTINGS, closedDates: [] };
const at = (hhmm, date = D) => `${date}T${hhmm}:00+05:30`;
const iso = (hhmm, date = D) => new Date(Date.parse(at(hhmm, date))).toISOString();

// ─────────────────────────────────────────
// Fake database (Supabase-like chains)
// ─────────────────────────────────────────
let nextId = 1;
const uid = () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`;
const ACTIVE = ["pending", "booked"];
const overlaps = (a, b) => Date.parse(a.starts_at) < Date.parse(b.ends_at) && Date.parse(b.starts_at) < Date.parse(a.ends_at);

const db = {
  tables: {},
  rpcCalls: [],
  beforeInsert: null,   // hook to simulate another request winning a race
  failUpdateOnce: false,
  reset() {
    nextId = 100;
    this.rpcCalls = [];
    this.beforeInsert = null;
    this.failUpdateOnce = false;
    this.tables = {
      business_settings: [{ clinic_id: A, timezone: "Asia/Kolkata" }, { clinic_id: B, timezone: "Asia/Kolkata" }],
      business_catalog_items: [
        { id: CLEAN, clinic_id: A, item_type: "service", name: "Cleaning", duration_minutes: null, is_active: true },
        { id: IMPLANT, clinic_id: A, item_type: "service", name: "Implant", duration_minutes: 60, is_active: true },
      ],
      team_members: [],
      team_member_services: [],
      team_member_time_off: [],
      appointments: [],
      users: [{ id: "u-admin", clinic_id: A, role: "admin", status: "active", email: "owner@example.test" }],
    };
  },
  // The database rules that matter for bookings.
  violates(table, row, self = null) {
    if (table !== "appointments") return null;
    const others = this.tables.appointments.filter((r) => r !== self);
    if (ACTIVE.includes(row.status) && others.some((r) => r.clinic_id === row.clinic_id && r.lane === row.lane
      && ACTIVE.includes(r.status) && overlaps(r, row))) return { code: "23P01" };
    if (row.booking_code && others.some((r) => r.clinic_id === row.clinic_id && r.booking_code === row.booking_code)) return { code: "23505" };
    if (row.hold_for && row.status === "pending" && others.some((r) => r.hold_for === row.hold_for && r.status === "pending")) return { code: "23505" };
    return null;
  },
  from(table) {
    const q = { op: "select", filters: [], payload: null, cols: null, order: null, limit: null };
    const test1 = ([k, c, v], r) => (k === "eq" ? r[c] === v : k === "neq" ? r[c] !== v : k === "in" ? v.includes(r[c])
      : k === "gte" ? r[c] >= v : k === "gt" ? r[c] > v : k === "lt" ? r[c] < v : k === "lte" ? r[c] <= v
      : k === "notnull" ? r[c] !== null && r[c] !== undefined : true);
    const matches = () => (db.tables[table] || []).filter((r) => q.filters.every((f) => test1(f, r)));
    const pick = (r) => (q.cols ? Object.fromEntries(q.cols.split(",").map((c) => c.trim()).map((c) => [c, r[c]])) : { ...r });
    const run = () => {
      if (q.op === "insert") {
        if (db.beforeInsert) { const h = db.beforeInsert; db.beforeInsert = null; h(); }
        const row = { id: uid(), check_attempts: 0, check_state: "ok", check_reason: null, booking_code: null, hold_for: null,
          checked_at: null, alerted_at: null, created_at: new Date().toISOString(), ...q.payload };
        const bad = db.violates(table, row);
        if (bad) return { error: bad, rows: [] };
        db.tables[table].push(row);
        return { rows: [row] };
      }
      const rows = matches();
      if (q.op === "update") {
        if (db.failUpdateOnce && table === "appointments") { db.failUpdateOnce = false; return { error: { code: "XX000" }, rows: [] }; }
        for (const r of rows) {
          const bad = db.violates(table, { ...r, ...q.payload }, r);
          if (bad) return { error: bad, rows: [] };
        }
        rows.forEach((r) => Object.assign(r, q.payload));
        return { rows };
      }
      if (q.op === "delete") {
        db.tables[table] = db.tables[table].filter((r) => !rows.includes(r));
        return { rows: [] };
      }
      let out = rows;
      if (q.order) out = [...out].sort((a, b) => (a[q.order] < b[q.order] ? -1 : a[q.order] > b[q.order] ? 1 : 0));
      if (q.limit) out = out.slice(0, q.limit);
      return { rows: out };
    };
    const chain = {
      select(c) { q.cols = c || null; return chain; },
      eq(c, v) { q.filters.push(["eq", c, v]); return chain; },
      neq(c, v) { q.filters.push(["neq", c, v]); return chain; },
      in(c, v) { q.filters.push(["in", c, v]); return chain; },
      gte(c, v) { q.filters.push(["gte", c, v]); return chain; },
      gt(c, v) { q.filters.push(["gt", c, v]); return chain; },
      lt(c, v) { q.filters.push(["lt", c, v]); return chain; },
      not(c, op, v) { if (op === "is" && v === null) q.filters.push(["notnull", c]); return chain; },
      order(c) { q.order = c; return chain; },
      limit(n) { q.limit = n; return chain; },
      insert(p) { q.op = "insert"; q.payload = p; return chain; },
      update(p) { q.op = "update"; q.payload = p; return chain; },
      delete() { q.op = "delete"; return chain; },
      async single() { const { rows, error } = run(); return error ? { data: null, error } : rows.length === 1 ? { data: pick(rows[0]), error: null } : { data: null, error: { code: "PGRST116" } }; },
      async maybeSingle() { const { rows, error } = run(); return error ? { data: null, error } : { data: rows[0] ? pick(rows[0]) : null, error: null }; },
      then(resolve, reject) { try { const { rows, error } = run(); resolve({ data: error ? null : rows.map(pick), error: error || null }); } catch (e) { reject(e); } },
    };
    return chain;
  },
  async rpc(name, args) {
    this.rpcCalls.push({ name, args });
    if (name !== "complete_reschedule") return { data: null, error: { code: "42883" } };
    const hold = this.tables.appointments.find((r) => r.id === args.p_hold_id && r.clinic_id === args.p_clinic_id && r.hold_for && r.status === "pending");
    if (!hold) return { data: null, error: { code: "P0002" } };
    const original = this.tables.appointments.find((r) => r.id === hold.hold_for && r.clinic_id === args.p_clinic_id);
    this.tables.appointments = this.tables.appointments.filter((r) => r !== hold);
    Object.assign(original, { starts_at: hold.starts_at, ends_at: hold.ends_at, duration_minutes: hold.duration_minutes,
      status: original.status === "pending" ? "booked" : original.status, check_state: "ok", check_reason: null, check_attempts: 0 });
    return { data: [{ appointment_id: original.id }], error: null };
  },
};

// ─────────────────────────────────────────
// Fake n8n
// ─────────────────────────────────────────
const calls = [];
const n8n = {
  book: () => ({ status: "booked", bookingId: `DENT-${calls.length}` }),
  reschedule: () => ({ status: "rescheduled" }),
  cancel: () => ({ status: "cancelled" }),
  find: () => ({ status: "not_found" }),
};
const timeout = () => { const e = new Error("n8n did not answer in time"); e.name = "N8nTimeoutError"; throw e; };
const fakeN8n = {
  bookAppointment: async (body, clinicId) => { calls.push({ path: "book", body, clinicId }); return n8n.book(body); },
  rescheduleAppointment: async (body, clinicId) => { calls.push({ path: "reschedule", body, clinicId }); return n8n.reschedule(body); },
  cancelAppointment: async (body, clinicId) => { calls.push({ path: "cancel", body, clinicId }); return n8n.cancel(body); },
  findAppointment: async (code, phone, clinicId) => { calls.push({ path: "find", code, phone, clinicId }); return n8n.find(code, phone); },
};

let clock = Date.parse("2026-12-21T04:00:00Z"); // Mon 21 Dec, 09:30 IST
const alerts = [];
const silent = { error() {}, warn() {}, log() {} };
const svc = createAppointmentService({
  db, n8n: fakeN8n, now: () => new Date(clock), log: silent,
  notifyAdmins: async (clinicId, row) => { alerts.push({ clinicId, id: row.id }); return true; },
  messageFor: async (x) => `${x.kind}|${x.code || ""}|${x.row.service_name}|${x.row.duration_minutes}|${x.row.starts_at}`,
});

const resetN8n = () => {
  calls.length = 0;
  n8n.book = () => ({ status: "booked", bookingId: `DENT-${calls.length}` });
  n8n.reschedule = () => ({ status: "rescheduled" });
  n8n.cancel = () => ({ status: "cancelled" });
  n8n.find = () => ({ status: "not_found" });
};
test.beforeEach(() => { db.reset(); resetN8n(); alerts.length = 0; clock = Date.parse("2026-12-21T04:00:00Z"); });

const addMember = (m) => db.tables.team_members.push({ clinic_id: A, bookable: true, all_services: true, weekly_hours: null, sort_order: 0, calendar_id: null, ...m });
const fields = (hhmm, extra = {}) => ({ name: "Asha", phone: "919900000001", mail: "", service: "Cleaning", booking_time: at(hhmm), ...extra });
const book = (hhmm, extra = {}) => svc.book({ clinicId: A, booking: BOOKING, fields: fields(hhmm, extra) });
const rowsOf = (pred = () => true) => db.tables.appointments.filter(pred);
const later = (min) => { clock += min * 60000; };
const free = async (hhmm, service = "Cleaning", clinicId = A) => {
  const a = await svc.availability({ clinicId, date: D, booking: BOOKING, serviceName: service });
  return a.slots.some((s) => s.value === at(hhmm));
};

// ═════════════════════════════════════════
// Pure rules
// ═════════════════════════════════════════
test("P1 lanes: nobody bookable = one shared lane with business hours; people are cut to business hours, days off and services count", () => {
  const shared = rules.lanesFor({ clinicId: A, date: D, dayRanges: ["09:00-18:00"], team: [{ id: RAO, bookable: false }] });
  assert.deepStrictEqual(shared.map((l) => [l.id, l.memberId]), [[A, null]]);
  const team = [
    { id: RAO, display_name: "Dr Rao", weekly_hours: { wed: [["07:00", "12:00"], ["15:00", "21:00"]] }, all_services: true },
    { id: SEN, display_name: "Dr Sen", all_services: false, service_ids: [IMPLANT] },
  ];
  const lanes = rules.lanesFor({ clinicId: A, date: D, dayRanges: ["09:00-13:00", "14:00-18:00"], team, serviceId: CLEAN });
  assert.deepStrictEqual(lanes.map((l) => l.id), [RAO]);              // Dr Sen doesn't do cleaning
  assert.deepStrictEqual(lanes[0].ranges, [[540, 720], [900, 1080]]); // 09-12 and 15-18 (cut to the business)
  const off = rules.lanesFor({ clinicId: A, date: D, dayRanges: ["09:00-18:00"], team: [{ ...team[0], time_off: [{ starts_on: "2026-12-22", ends_on: "2026-12-24" }] }] });
  assert.deepStrictEqual(off, []);
  const unknownService = rules.lanesFor({ clinicId: A, date: D, dayRanges: ["09:00-18:00"], team, serviceId: null });
  assert.deepStrictEqual(unknownService.map((l) => l.id), [RAO]);     // only "all services" people
});

test("P2 free slots: the whole service must fit; a booking blocks only its own person; end time is free", () => {
  const lanes = [
    { id: RAO, ranges: [[540, 600]] }, // 09:00-10:00
    { id: SEN, ranges: [[540, 600]] },
  ];
  const slots = ["09:00", "09:30"].map((t) => ({ value: at(t), ms: Date.parse(at(t)) }));
  const rows = [{ lane: RAO, status: "booked", starts_at: iso("09:00"), ends_at: iso("09:30") }];
  const f30 = rules.freeSlots({ slots, lanes, rows, duration: 30 });
  assert.deepStrictEqual(f30.map((s) => [s.value.slice(11, 16), s.lanes]), [["09:00", [SEN]], ["09:30", [RAO, SEN]]]);
  const f60 = rules.freeSlots({ slots, lanes, rows, duration: 60 });
  assert.deepStrictEqual(f60.map((s) => [s.value.slice(11, 16), s.lanes]), [["09:00", [SEN]]]); // 09:30+60 > 10:00
  const cancelled = rules.freeSlots({ slots, lanes: [lanes[0]], rows: [{ ...rows[0], status: "cancelled" }], duration: 30 });
  assert.strictEqual(cancelled.length, 2);
});

test("P3 'Anyone' picks the person with the fewest bookings that day, then team order", () => {
  const lanes = [{ id: RAO, order: 0, name: "Dr Rao" }, { id: SEN, order: 1, name: "Dr Sen" }];
  assert.deepStrictEqual(rules.orderLanes(lanes, []).map((l) => l.id), [RAO, SEN]);
  const rows = [{ lane: RAO, status: "booked" }, { lane: SEN, status: "cancelled" }];
  assert.deepStrictEqual(rules.orderLanes(lanes, rows).map((l) => l.id), [SEN, RAO]);
});

test("P4 what n8n answers prove: only pre-Calendar refusals are 'certain'; everything else odd is 'unknown'", () => {
  assert.strictEqual(rules.bookOutcome({ bookingId: "DENT-1" }), "done");
  assert.strictEqual(rules.bookOutcome({ status: "slot_taken" }), "certain_fail");
  for (const odd of [null, undefined, {}, { status: "error" }, { bookingId: "" }, "ok"]) assert.strictEqual(rules.bookOutcome(odd), "unknown");
  assert.strictEqual(rules.rescheduleOutcome({ status: "rescheduled" }), "done");
  assert.strictEqual(rules.rescheduleOutcome({ status: "not_found" }), "certain_fail");
  assert.strictEqual(rules.rescheduleOutcome({ status: "weird" }), "unknown");
  assert.strictEqual(rules.cancelOutcome({ status: "already_cancelled" }), "done");
  assert.strictEqual(rules.cancelOutcome({ status: "failed" }), "certain_fail");
  assert.strictEqual(rules.cancelOutcome(null), "unknown");
});

test("P5 Sheet start times: booking_datetime, or the DD/MM/YYYY + '10:00 am' columns in the business time zone", () => {
  assert.strictEqual(rules.sheetStartMs({ booking_datetime: at("10:00") }, "Asia/Kolkata"), Date.parse(at("10:00")));
  assert.strictEqual(rules.sheetStartMs({ date: "23/12/2026", time: "10:00 am" }, "Asia/Kolkata"), Date.parse(at("10:00")));
  assert.strictEqual(rules.sheetStartMs({ date: "23/12/2026", time: "02:30 PM" }, "Asia/Kolkata"), Date.parse(at("14:30")));
  assert.strictEqual(rules.sheetStartMs({ date: "23/12/2026", time: "12:00 pm" }, "Asia/Kolkata"), Date.parse(at("12:00")));
  assert.strictEqual(rules.sheetStartMs({ date: "23/12/2026", time: "12:15 am" }, "Asia/Kolkata"), Date.parse(at("00:15")));
  assert.strictEqual(rules.sheetStartMs({ date: "2026-12-23", time: "10:00" }, "Asia/Kolkata"), null);
});

test("P6 checking a booking: needs same phone + same start + an unused Booking ID; no match is review, never 'free it'", () => {
  const row = { starts_at: iso("10:00"), customer_phone: "919900000001" };
  const found = { status: "found", bookingId: "dent-9", eventId: "e9", phone: "9900000001", booking_datetime: at("10:00") };
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: found, timezone: "Asia/Kolkata" }), { action: "booked", code: "DENT-9", eventId: "e9" });
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: found, timezone: "Asia/Kolkata", usedCodes: ["DENT-9"] }), { action: "review" });
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: { ...found, booking_datetime: at("10:30") }, timezone: "Asia/Kolkata" }), { action: "review" });
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: { ...found, phone: "918888888888" }, timezone: "Asia/Kolkata" }), { action: "review" });
  const many = { status: "multiple_found", phone: "919900000001", bookings: JSON.stringify([
    { bookingId: "DENT-1", date: "23/12/2026", time: "09:00 am" }, { bookingId: "DENT-2", eventId: "e2", date: "23/12/2026", time: "10:00 am" }]) };
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: many, timezone: "Asia/Kolkata" }), { action: "booked", code: "DENT-2", eventId: "e2" });
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: { status: "not_found" }, timezone: "Asia/Kolkata" }), { action: "review" });
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: null, timezone: "Asia/Kolkata" }), { action: "retry" });
  assert.deepStrictEqual(rules.decideBookCheck({ row, result: { status: "multiple_found", bookings: "{bad" }, timezone: "Asia/Kolkata" }), { action: "retry" });
});

test("P7 checking a reschedule: only the NEW time in the Sheet completes it; old time or missing = review (no revert)", () => {
  const hold = { starts_at: iso("12:00") };
  assert.deepStrictEqual(rules.decideRescheduleCheck({ hold, result: { status: "found", date: "23/12/2026", time: "12:00 pm" }, timezone: "Asia/Kolkata" }), { action: "complete" });
  assert.deepStrictEqual(rules.decideRescheduleCheck({ hold, result: { status: "found", date: "23/12/2026", time: "10:00 am" }, timezone: "Asia/Kolkata" }), { action: "review" });
  assert.deepStrictEqual(rules.decideRescheduleCheck({ hold, result: { status: "not_found" }, timezone: "Asia/Kolkata" }), { action: "review" });
  assert.deepStrictEqual(rules.decideRescheduleCheck({ hold, result: undefined, timezone: "Asia/Kolkata" }), { action: "retry" });
  assert.deepStrictEqual(rules.decideCancelCheck({ result: { status: "found", appointment_status: "cancelled" } }), { action: "cancelled" });
  assert.deepStrictEqual(rules.decideCancelCheck({ result: { status: "found", appointment_status: "booked" } }), { action: "booked" });
  assert.deepStrictEqual(rules.decideCancelCheck({ result: { status: "not_found" } }), { action: "review" });
});

// ═════════════════════════════════════════
// Booking
// ═════════════════════════════════════════
test("S1 booking saves the record FIRST, then n8n gets the real length, person and record id; Booking ID saved", async () => {
  addMember({ id: RAO, display_name: "Dr Rao", calendar_id: "rao@example.test" });
  n8n.book = (body) => {
    // the record already exists and holds the time while n8n works
    assert.strictEqual(rowsOf((r) => r.id === body.appointment_id && r.status === "pending").length, 1);
    return { status: "booked", bookingId: "DENT-77" };
  };
  const out = await book("10:00", { service: "implant" });
  assert.strictEqual(out.kind, "booked");
  const sent = calls[0].body;
  assert.strictEqual(sent.end_time, iso("11:00"));            // Implant = 60 min
  assert.strictEqual(sent.duration_minutes, 60);
  assert.strictEqual(sent.staff_name, "Dr Rao");
  assert.strictEqual(sent.calendar_id, "rao@example.test");
  const [row] = rowsOf();
  assert.strictEqual(row.status, "booked");
  assert.strictEqual(row.check_state, "ok");
  assert.strictEqual(row.booking_code, "DENT-77");
  assert.strictEqual(row.lane, RAO);
  assert.strictEqual(row.service_id, IMPLANT);
});

test("S2 two people: the same time can be booked twice (once each), the third time is refused", async () => {
  addMember({ id: RAO, display_name: "Dr Rao", sort_order: 0 });
  addMember({ id: SEN, display_name: "Dr Sen", sort_order: 1 });
  assert.strictEqual((await book("10:00")).kind, "booked");
  assert.strictEqual((await book("10:00", { phone: "919900000002" })).kind, "booked");
  const third = await book("10:00", { phone: "919900000003" });
  assert.strictEqual(third.kind, "taken");
  assert.deepStrictEqual(rowsOf().map((r) => r.lane).sort(), [RAO, SEN].sort());
  assert.strictEqual(calls.filter((c) => c.path === "book").length, 2);
  assert.strictEqual(await free("10:00"), false);
  assert.strictEqual(await free("10:30"), true);
});

test("S3 race: someone takes Dr Rao between the check and the save -> the booking goes to Dr Sen", async () => {
  addMember({ id: RAO, display_name: "Dr Rao", sort_order: 0 });
  addMember({ id: SEN, display_name: "Dr Sen", sort_order: 1 });
  db.beforeInsert = () => db.tables.appointments.push({ id: "other", clinic_id: A, lane: RAO, status: "booked", starts_at: iso("10:00"), ends_at: iso("10:30") });
  const out = await book("10:00");
  assert.strictEqual(out.kind, "booked");
  assert.strictEqual(rowsOf((r) => r.id !== "other")[0].lane, SEN);
});

test("S4 n8n TIMEOUT: the time stays held, the customer is told 'still confirming', a retry gets the same answer", async () => {
  n8n.book = timeout;
  const out = await book("10:00");
  assert.strictEqual(out.kind, "confirming");
  assert.strictEqual(out.message, MESSAGES.confirming);
  const [row] = rowsOf();
  assert.deepStrictEqual([row.status, row.check_state, row.check_reason], ["pending", "waiting", "book"]);
  assert.strictEqual(await free("10:00"), false);                                   // not offered to anyone else
  const again = await book("10:00");                                                // same customer tries again
  assert.strictEqual(again.kind, "confirming");
  assert.strictEqual(calls.filter((c) => c.path === "book").length, 1);             // no second n8n booking
  assert.strictEqual(rowsOf().length, 1);
  const other = await book("10:00", { phone: "919900000002" });                     // someone else: taken
  assert.strictEqual(other.kind, "taken");
});

test("S5 n8n 'slot_taken' (before any Calendar step) is certain: the record is failed and the time is free again", async () => {
  n8n.book = () => ({ status: "slot_taken", message: "Slot not available" });
  assert.strictEqual((await book("10:00")).kind, "taken");
  assert.deepStrictEqual([rowsOf()[0].status, rowsOf()[0].check_state], ["failed", "ok"]);
  assert.strictEqual(await free("10:00"), true);
});

test("S6 n8n error or odd answer = unknown, never 'failed'", async () => {
  n8n.book = () => { throw new Error("n8n error (500): boom"); };
  assert.strictEqual((await book("10:00")).kind, "confirming");
  n8n.book = () => ({ ok: true });
  assert.strictEqual((await book("11:00", { phone: "919900000002" })).kind, "confirming");
  assert.deepStrictEqual(rowsOf().map((r) => r.check_state), ["waiting", "waiting"]);
});

test("S7 n8n booked it but saving the Booking ID failed: customer still told 'booked'; record stays waiting for the checker", async () => {
  n8n.book = () => { db.failUpdateOnce = true; return { status: "booked", bookingId: "DENT-5" }; };
  const out = await book("10:00");
  assert.strictEqual(out.kind, "booked");
  assert.strictEqual(rowsOf()[0].check_state, "waiting");
});

test("S8 nobody does the service -> 'nobody'; unknown service name -> 30 min with 'all services' people", async () => {
  addMember({ id: SEN, display_name: "Dr Sen", all_services: false });
  db.tables.team_member_services.push({ clinic_id: A, team_member_id: SEN, service_id: IMPLANT });
  assert.strictEqual((await book("10:00")).kind, "nobody");
  addMember({ id: RAO, display_name: "Dr Rao" });
  const out = await book("10:00", { service: "Something new" });
  assert.strictEqual(out.kind, "booked");
  assert.strictEqual(rowsOf()[0].duration_minutes, 30);
  assert.strictEqual(rowsOf()[0].lane, RAO);
});

// ═════════════════════════════════════════
// The checker (unknown outcomes)
// ═════════════════════════════════════════
const timedOutBooking = async (hhmm = "10:00", extra = {}) => {
  n8n.book = timeout;
  await book(hhmm, extra);
  resetN8n();
  return rowsOf().at(-1);
};

test("C1 checker waits 10 minutes, then a matching Sheet row settles the booking (Booking ID saved)", async () => {
  const row = await timedOutBooking();
  n8n.find = () => ({ status: "found", bookingId: "DENT-42", eventId: "ev42", phone: "919900000001", booking_datetime: at("10:00") });
  later(5);
  assert.deepStrictEqual(await svc.checkWaiting(), { settled: 0, needs_review: 0, retry: 0, skipped: 0 });
  assert.strictEqual(calls.length, 0);
  later(6);
  assert.strictEqual((await svc.checkWaiting()).settled, 1);
  assert.deepStrictEqual(calls[0], { path: "find", code: "", phone: "919900000001", clinicId: A });
  assert.deepStrictEqual([row.status, row.check_state, row.booking_code, row.calendar_event_id], ["booked", "ok", "DENT-42", "ev42"]);
  assert.strictEqual(alerts.length, 0);
});

test("C2 no matching Sheet row: NOT freed; needs review, admins emailed once, time still blocked", async () => {
  const row = await timedOutBooking();
  later(11);
  assert.strictEqual((await svc.checkWaiting()).needs_review, 1);
  assert.deepStrictEqual([row.status, row.check_state], ["pending", "needs_review"]);
  assert.deepStrictEqual(alerts, [{ clinicId: A, id: row.id }]);
  assert.ok(row.alerted_at);
  later(30);
  await svc.checkWaiting();                        // review rows are not picked again
  assert.strictEqual(alerts.length, 1);
  assert.strictEqual(await free("10:00"), false);
});

test("C3 Sheet unreadable: tries again each round; after 6 tries it goes to review (still blocked)", async () => {
  const row = await timedOutBooking();
  n8n.find = () => { throw new Error("n8n error (502)"); };
  for (let i = 1; i <= 5; i += 1) {
    later(11);
    assert.strictEqual((await svc.checkWaiting()).retry, 1, `round ${i}`);
    assert.strictEqual(row.check_state, "waiting");
  }
  later(11);
  assert.strictEqual((await svc.checkWaiting()).needs_review, 1);
  assert.deepStrictEqual([row.status, row.check_state, row.check_attempts], ["pending", "needs_review", 6]);
});

test("C4 a Sheet row whose Booking ID is already on another record is not taken: review", async () => {
  db.tables.appointments.push({ id: "old", clinic_id: A, lane: A, status: "booked", booking_code: "DENT-42", starts_at: iso("15:00", "2026-12-22"), ends_at: iso("15:30", "2026-12-22") });
  const row = await timedOutBooking();
  n8n.find = () => ({ status: "found", bookingId: "DENT-42", phone: "919900000001", booking_datetime: at("10:00") });
  later(11);
  await svc.checkWaiting();
  assert.strictEqual(row.check_state, "needs_review");
});

test("C5 two checker runs on the same row at once (two backends): only one reads the Sheet and acts", async () => {
  const row = await timedOutBooking();
  n8n.find = () => ({ status: "found", bookingId: "DENT-42", phone: "919900000001", booking_datetime: at("10:00") });
  later(11);
  const snapshot = { ...row };                 // both runs loaded the row before either claimed it
  const [x, y] = await Promise.all([svc.checkOne(snapshot), svc.checkOne({ ...snapshot })]);
  assert.deepStrictEqual([x, y].sort(), ["settled", "skipped"]);
  assert.strictEqual(calls.filter((c) => c.path === "find").length, 1);
});

test("C6 the checker uses each row's OWN business for n8n and settings (two businesses)", async () => {
  await timedOutBooking();
  db.tables.appointments.push({ id: "b-row", clinic_id: B, lane: B, status: "pending", check_state: "waiting", check_reason: "book", check_attempts: 0,
    starts_at: iso("10:00"), ends_at: iso("10:30"), customer_phone: "917700000000", sent_to_n8n_at: new Date(clock).toISOString() });
  later(11);
  await svc.checkWaiting();
  assert.deepStrictEqual(calls.map((c) => [c.clinicId, c.phone]).sort(), [[A, "919900000001"], [B, "917700000000"]]);
});

// ═════════════════════════════════════════
// Rescheduling (hold row; no blind revert)
// ═════════════════════════════════════════
const booked = async (hhmm = "10:00") => {
  await book(hhmm);
  resetN8n();
  return rowsOf((r) => r.status === "booked").at(-1);
};
const move = (row, hhmm) => svc.reschedule({
  clinicId: A, booking: BOOKING, bookingCode: row.booking_code, newTime: at(hhmm),
  n8nPayload: { bookingId: row.booking_code, eventId: "ev", new_booking_time: at(hhmm), phone: row.customer_phone, email: "" },
});

test("R1 reschedule confirmed: the booking moves, the hold goes, the old time is free", async () => {
  const row = await booked();
  n8n.reschedule = () => {
    // while n8n works, BOTH times are held
    assert.strictEqual(rowsOf((r) => r.hold_for === row.id && r.status === "pending").length, 1);
    assert.strictEqual(row.starts_at, iso("10:00"));
    return { status: "rescheduled" };
  };
  const out = await move(row, "12:00");
  assert.strictEqual(out.kind, "done");
  assert.strictEqual(calls[0].body.end_time, iso("12:30"));
  assert.strictEqual(row.starts_at, iso("12:00"));
  assert.strictEqual(rowsOf((r) => r.hold_for).length, 0);
  assert.strictEqual(await free("10:00"), true);
  assert.strictEqual(await free("12:00"), false);
});

test("R1b reschedule hands n8n the WhatsApp message with the NEW time and the same Booking ID", async () => {
  const row = await booked();
  await move(row, "12:00");
  assert.strictEqual(calls[0].body.confirmation, `moved|${row.booking_code}|Cleaning|30|${iso("12:00")}`);
});

test("R2 reschedule TIMEOUT: no revert. The booking keeps its old time, the new time is held too, customer told 'still confirming'", async () => {
  const row = await booked();
  n8n.reschedule = timeout;
  const out = await move(row, "12:00");
  assert.strictEqual(out.kind, "confirming");
  assert.strictEqual(row.starts_at, iso("10:00"));
  const [hold] = rowsOf((r) => r.hold_for === row.id);
  assert.deepStrictEqual([hold.status, hold.check_state, hold.check_reason, hold.starts_at], ["pending", "waiting", "reschedule", iso("12:00")]);
  assert.strictEqual(await free("10:00"), false);
  assert.strictEqual(await free("12:00"), false);
  // a second change while this one waits is refused
  assert.strictEqual((await move(row, "15:00")).kind, "in_progress");
});

test("R3 checker: the Sheet shows the NEW time (Calendar is updated before the Sheet) -> the move is completed", async () => {
  const row = await booked();
  n8n.reschedule = timeout;
  await move(row, "12:00");
  n8n.find = (code) => (code === row.booking_code ? { status: "found", bookingId: code, date: "23/12/2026", time: "12:00 pm" } : { status: "not_found" });
  later(11);
  assert.strictEqual((await svc.checkWaiting()).settled, 1);
  assert.strictEqual(calls.at(-1).code, row.booking_code);
  assert.strictEqual(row.starts_at, iso("12:00"));
  assert.strictEqual(rowsOf((r) => r.hold_for).length, 0);
  assert.strictEqual(await free("10:00"), true);
});

test("R4 checker: the Sheet still shows the OLD time -> review; nothing is reverted or freed; admin answers", async () => {
  const row = await booked();
  n8n.reschedule = timeout;
  await move(row, "12:00");
  n8n.find = () => ({ status: "found", bookingId: row.booking_code, date: "23/12/2026", time: "10:00 am" });
  later(11);
  assert.strictEqual((await svc.checkWaiting()).needs_review, 1);
  const [hold] = rowsOf((r) => r.hold_for === row.id);
  assert.strictEqual(hold.check_state, "needs_review");
  assert.strictEqual(row.starts_at, iso("10:00"));
  assert.strictEqual(await free("10:00"), false);
  assert.strictEqual(await free("12:00"), false);
  assert.strictEqual(alerts.length, 1);
  // the admin checks Google Calendar: the event is at the new time
  const list = await svc.listToCheck(A);
  assert.deepStrictEqual(list.map((x) => [x.reason, x.booking_code, x.old_starts_at, x.answers]), [["reschedule", row.booking_code, iso("10:00"), ["new_time", "old_time"]]]);
  assert.ok((await svc.resolve({ clinicId: A, id: hold.id, answer: "new_time" })).ok);
  assert.strictEqual(row.starts_at, iso("12:00"));
  assert.strictEqual(await free("10:00"), true);
});

test("R5 n8n says 'slot_taken' / 'not_found' (before the Calendar step): the hold is removed, the booking is unchanged", async () => {
  const row = await booked();
  n8n.reschedule = () => ({ status: "slot_taken", message: "Slot not available" });
  const out = await move(row, "12:00");
  assert.strictEqual(out.kind, "refused");
  assert.strictEqual(out.result.status, "slot_taken");
  assert.strictEqual(rowsOf((r) => r.hold_for).length, 0);
  assert.strictEqual(row.starts_at, iso("10:00"));
  assert.strictEqual(await free("12:00"), true);
});

test("R6 reschedule refused when the new time is taken for that person, or overlaps the booking itself (60 min service)", async () => {
  await book("12:00", { phone: "919900000002" });
  const row = await booked("10:00");
  assert.strictEqual((await move(row, "12:00")).kind, "taken");
  const long = await booked("14:00");
  long.duration_minutes = 60; long.ends_at = iso("15:00");
  assert.strictEqual((await move(long, "14:30")).kind, "overlap_self");
  assert.strictEqual(calls.filter((c) => c.path === "reschedule").length, 0);
});

test("R7 a booking with no saved record (made before Part 2) reschedules and cancels as before", async () => {
  const r = await svc.reschedule({ clinicId: A, booking: BOOKING, bookingCode: "DENT-OLD", newTime: at("12:00"), n8nPayload: { bookingId: "DENT-OLD" } });
  assert.strictEqual(r.kind, "passthrough");
  const c = await svc.cancel({ clinicId: A, bookingCode: "DENT-OLD", n8nPayload: { bookingId: "DENT-OLD" } });
  assert.strictEqual(c.kind, "passthrough");
  assert.deepStrictEqual(calls.map((x) => x.path), ["reschedule", "cancel"]);
});

// ═════════════════════════════════════════
// Cancelling, attendance
// ═════════════════════════════════════════
test("X1 cancel confirmed: record cancelled, time free", async () => {
  const row = await booked();
  const out = await svc.cancel({ clinicId: A, bookingCode: row.booking_code, n8nPayload: { bookingId: row.booking_code } });
  assert.strictEqual(out.kind, "done");
  assert.strictEqual(row.status, "cancelled");
  assert.strictEqual(await free("10:00"), true);
});

test("X2 cancel TIMEOUT: time stays held; checker frees it only when the Sheet says cancelled, else back to booked", async () => {
  const row = await booked();
  n8n.cancel = timeout;
  const out = await svc.cancel({ clinicId: A, bookingCode: row.booking_code, n8nPayload: { bookingId: row.booking_code } });
  assert.strictEqual(out.kind, "confirming");
  assert.deepStrictEqual([row.status, row.check_state, row.check_reason], ["booked", "waiting", "cancel"]);
  assert.strictEqual(await free("10:00"), false);
  n8n.find = () => ({ status: "found", bookingId: row.booking_code, appointment_status: "booked" });
  later(11);
  await svc.checkWaiting();
  assert.deepStrictEqual([row.status, row.check_state], ["booked", "ok"]);   // it was not cancelled

  n8n.cancel = timeout;
  await svc.cancel({ clinicId: A, bookingCode: row.booking_code, n8nPayload: { bookingId: row.booking_code } });
  n8n.find = () => ({ status: "found", bookingId: row.booking_code, appointment_status: "cancelled" });
  later(11);
  await svc.checkWaiting();
  assert.deepStrictEqual([row.status, row.check_state], ["cancelled", "ok"]);
  assert.strictEqual(await free("10:00"), true);
});

test("X3 attendance follows n8n; unknown booking ids are ignored", async () => {
  const row = await booked();
  await svc.markAttendance({ clinicId: A, bookingCode: row.booking_code, action: "attended" });
  assert.strictEqual(row.status, "attended");
  assert.strictEqual(await svc.markAttendance({ clinicId: A, bookingCode: "NOPE", action: "attended" }), null);
  assert.strictEqual(await svc.markAttendance({ clinicId: B, bookingCode: row.booking_code, action: "not_attended" }), null);
  assert.strictEqual(row.status, "attended");
});

// ═════════════════════════════════════════
// Admin answers
// ═════════════════════════════════════════
test("A1 admin answers for a booking: 'made' (with Booking ID) keeps it; 'not_made' frees the time; wrong answer refused", async () => {
  const one = await timedOutBooking("10:00");
  const two = await timedOutBooking("11:00", { phone: "919900000002" });
  later(11);
  await svc.checkWaiting();
  assert.strictEqual((await svc.resolve({ clinicId: A, id: one.id, answer: "new_time" })).status, 400);
  assert.strictEqual((await svc.resolve({ clinicId: A, id: one.id, answer: "made", bookingCode: "bad id!" })).status, 400);
  assert.ok((await svc.resolve({ clinicId: A, id: one.id, answer: "made", bookingCode: "dent-55" })).ok);
  assert.deepStrictEqual([one.status, one.check_state, one.booking_code], ["booked", "ok", "DENT-55"]);
  assert.ok((await svc.resolve({ clinicId: A, id: two.id, answer: "not_made" })).ok);
  assert.strictEqual(two.status, "failed");
  assert.strictEqual(await free("11:00"), true);
  assert.strictEqual(await free("10:00"), false);
  assert.strictEqual((await svc.resolve({ clinicId: A, id: one.id, answer: "made" })).status, 404); // already settled
});

test("A2 another business can't see or answer these rows", async () => {
  const row = await timedOutBooking();
  assert.deepStrictEqual(await svc.listToCheck(B), []);
  assert.strictEqual((await svc.resolve({ clinicId: B, id: row.id, answer: "not_made" })).status, 404);
  assert.strictEqual(row.status, "pending");
  assert.strictEqual((await svc.listToCheck(A)).length, 1);
});

test("A3 'old_time' removes only the hold; the booking keeps its old time", async () => {
  const row = await booked();
  n8n.reschedule = timeout;
  await move(row, "12:00");
  const [hold] = rowsOf((r) => r.hold_for === row.id);
  assert.ok((await svc.resolve({ clinicId: A, id: hold.id, answer: "old_time" })).ok);
  assert.strictEqual(rowsOf((r) => r.hold_for).length, 0);
  assert.strictEqual(row.starts_at, iso("10:00"));
  assert.strictEqual(await free("12:00"), true);
});

// ═════════════════════════════════════════
// Controller (admin routes)
// ═════════════════════════════════════════
test("K1 bookings-to-check routes: admins only, own business, audit-logged", async () => {
  const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };
  const n8nPath = path.join(__dirname, "..", "src", "services", "n8nService.js");
  require.cache[n8nPath] = { id: n8nPath, filename: n8nPath, loaded: true, exports: fakeN8n };
  const auditPath = path.join(__dirname, "..", "src", "middleware", "audit.js");
  const realAudit = require(auditPath);
  const audits = [];
  require.cache[auditPath].exports = { ...realAudit, createAuditLog: async (e) => { audits.push(e); } };
  const ctl = require("../src/controllers/bookingCheckController");
  const { requireAdmin } = require("../src/middleware/role");

  const row = await timedOutBooking();
  const res = () => { const r = { statusCode: null, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
  const req = (role, extra = {}) => ({ user: { id: "u-admin", role }, clinicId: A, params: {}, body: {}, headers: {}, connection: {}, ...extra });

  // requireAdmin refuses a receptionist before the controller runs
  const r0 = res(); let nextCalled = false;
  requireAdmin(req("receptionist"), r0, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(r0.statusCode, 403);

  const r1 = res();
  await ctl.listToCheck(req("admin"), r1);
  assert.strictEqual(r1.statusCode, 200);
  assert.strictEqual(r1.body.data.total, 1);

  const r2 = res();
  await ctl.resolve(req("admin", { clinicId: B, params: { id: row.id }, body: { answer: "not_made" } }), r2);
  assert.strictEqual(r2.statusCode, 404);

  const r3 = res();
  await ctl.resolve(req("admin", { params: { id: row.id }, body: { answer: "not_made" } }), r3);
  assert.strictEqual(r3.statusCode, 200);
  assert.strictEqual(row.status, "failed");
  assert.strictEqual(audits[0].action, "appointment.check_resolved");
  assert.deepStrictEqual(audits[0].details, { answer: "not_made", reason: "book" });
});
