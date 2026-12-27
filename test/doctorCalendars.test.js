"use strict";
/**
 * Doctor calendars: src/services/calendarRules.js, the calendar parts of appointmentService.js, the slot
 * list in proxyController.js and the main calendar setting. Run: node --test test/doctorCalendars.test.js
 * The database and n8n are FAKES. The n8n side runs on a real n8n in project-files/multi-staff/doctor-calendars.
 */
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://localhost";
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "test";
const test = require("node:test");
const assert = require("node:assert");

const cal = require("../src/services/calendarRules");
const rules = require("../src/services/appointmentRules");
const { createAppointmentService } = require("../src/services/appointmentService");
const { buildSettingsUpdates } = require("../src/services/businessSettingsService");
const { checkMember } = require("../src/services/teamService");

const CLINIC = "a0000000-0000-4000-8000-000000000001";
const OTHER = "b0000000-0000-4000-8000-000000000002";
const RAO = "11111111-0000-4000-8000-000000000001";
const SEN = "11111111-0000-4000-8000-000000000002";
const MAIN = "main@clinic.test";
const D = "2026-12-23";
const at = (t, d = D) => `${d}T${t}:00+05:30`;
const iso = (t, d = D) => new Date(Date.parse(at(t, d))).toISOString();
const ALL = [["09:00", "18:00"]];
const BOOKING = {
  settings: { timezone: "Asia/Kolkata", slot_step_minutes: 30, min_notice_minutes: 0, max_days_ahead: 60,
    weekly_hours: { mon: ALL, tue: ALL, wed: ALL, thu: ALL, fri: ALL, sat: ALL, sun: ALL } },
  closedDates: [],
};

// ── small fake database: enough of Supabase's chain for the booking service ──
let db;
const makeDb = () => {
  let n = 1;
  const tables = {
    business_settings: [{ clinic_id: CLINIC, main_calendar_id: MAIN }, { clinic_id: OTHER, main_calendar_id: "main@other.test" }],
    business_catalog_items: [], team_member_services: [], team_member_time_off: [], team_members: [], appointments: [],
  };
  const active = (r) => ["pending", "booked"].includes(r.status);
  const clash = (row, self) => active(row) && tables.appointments.some((r) => r !== self && r.clinic_id === row.clinic_id && r.lane === row.lane
    && active(r) && r.starts_at < row.ends_at && row.starts_at < r.ends_at);
  return {
    tables,
    from(name) {
      const f = []; let op = "select"; let payload = null;
      const run = () => {
        if (op === "insert") {
          const row = { id: `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`, booking_code: null, calendar_event_id: null, hold_for: null, ...payload };
          if (name === "appointments" && clash(row)) return { data: null, error: { code: "23P01" } };
          tables[name].push(row);
          return { data: [{ ...row }], error: null };
        }
        const hit = tables[name].filter((r) => f.every((x) => x(r)));
        if (op === "update") hit.forEach((r) => Object.assign(r, payload));
        if (op === "delete") tables[name] = tables[name].filter((r) => !hit.includes(r));
        return { data: hit.map((r) => ({ ...r })), error: null };
      };
      const one = () => { const { data, error } = run(); return { data: (data && data[0]) || null, error }; };
      const q = {
        select: () => q, order: () => q, limit: () => q,
        eq: (c, v) => { f.push((r) => r[c] === v); return q; }, neq: (c, v) => { f.push((r) => r[c] !== v); return q; },
        in: (c, v) => { f.push((r) => v.includes(r[c])); return q; }, gt: (c, v) => { f.push((r) => r[c] > v); return q; },
        gte: (c, v) => { f.push((r) => r[c] >= v); return q; }, lt: (c, v) => { f.push((r) => r[c] < v); return q; },
        insert: (p) => { op = "insert"; payload = p; return q; }, update: (p) => { op = "update"; payload = p; return q; },
        delete: () => { op = "delete"; return q; },
        single: async () => one(), maybeSingle: async () => one(), then: (ok, no) => Promise.resolve(run()).then(ok, no),
      };
      return q;
    },
    rpc: async () => ({ data: null, error: null }),
  };
};
const calls = [];
let bookReply;
const n8n = {
  bookAppointment: async (body) => { calls.push({ path: "book", ...body }); return bookReply(body); },
  rescheduleAppointment: async (body) => { calls.push({ path: "reschedule", ...body }); return { status: "rescheduled" }; },
  cancelAppointment: async (body) => { calls.push({ path: "cancel", ...body }); return { status: "cancelled" }; },
};
let svc;
test.beforeEach(() => {
  db = makeDb(); calls.length = 0;
  bookReply = () => ({ status: "booked", bookingId: `DENT-${calls.length}` });
  svc = createAppointmentService({ db, n8n, now: () => new Date("2026-12-21T04:00:00Z"), log: { error() {}, warn() {}, log() {} } });
});
const member = (id, name, calendar_id = null, x = {}) => ({ id, clinic_id: CLINIC, display_name: name, bookable: true, weekly_hours: null, all_services: true, sort_order: 0, calendar_id, ...x });
const fields = (t, phone = "9876543210") => ({ name: "P", phone, booking_time: at(t), service: "Cleaning", mail: "" });
const book = (t, phone) => svc.book({ clinicId: CLINIC, booking: BOOKING, fields: fields(t, phone) });
const row = (x) => ({ id: "99999999-0000-4000-8000-000000000001", clinic_id: CLINIC, lane: RAO, team_member_id: RAO, status: "booked", check_state: "ok",
  booking_code: "DENT-1", calendar_event_id: null, hold_for: null, starts_at: iso("10:00"), ends_at: iso("10:30"), duration_minutes: 30, calendar_id: MAIN, ...x });
const ev = (s, e, x = {}) => ({ id: "g1", start: { dateTime: at(s) }, end: { dateTime: at(e) }, ...x });

// ── pure rules ──
const lanes = [{ id: RAO, calendarId: "rao@c.test" }, { id: SEN, calendarId: null }];
const slots = ["10:00", "10:30", "11:00"].map((t) => ({ value: at(t), ms: Date.parse(at(t)), display: t, lanes: [RAO, SEN] }));
const free = (calendars, rows = [], x = {}) => {
  const r = cal.keepCalendarFree({ slots, lanes, duration: 30, calendars, rows, main: MAIN, sharedLane: CLINIC, ...x });
  return { ...r, by: Object.fromEntries(r.slots.map((s) => [s.display, s.lanes.map((l) => (l === RAO ? "R" : l === SEN ? "S" : "*")).join("")])) };
};
const cals = (main, rao) => [{ id: MAIN, ok: true, events: main }, { id: "rao@c.test", ok: true, events: rao }];

test("C1 an event in a person's own calendar blocks only them; one in the main calendar blocks everyone", () => {
  assert.deepStrictEqual(free(cals([], [ev("10:00", "10:30")])).by, { "10:00": "S", "10:30": "RS", "11:00": "RS" });
  assert.deepStrictEqual(free(cals([ev("10:00", "10:30")], [])).by, { "10:30": "RS", "11:00": "RS" });
});
test("C2 Replyo's own event is skipped by record id, Booking ID or Google id; an unknown one still blocks", () => {
  for (const x of [{ ref: row().id }, { code: "dent-1" }, { id: "gX" }]) {
    assert.deepStrictEqual(free(cals([ev("10:00", "10:30", x)], []), [row({ calendar_event_id: "gX" })]).by["10:00"], "RS", JSON.stringify(x));
  }
  assert.strictEqual(free(cals([ev("10:00", "10:30", { code: "DENT-9" })], []), [row()]).by["10:00"], undefined);
});
test("C3 an event moved or made longer by hand blocks its person at the new time, nobody else", () => {
  assert.deepStrictEqual(free(cals([ev("11:00", "11:30", { code: "DENT-1" })], []), [row()]).by["11:00"], "S");
  assert.deepStrictEqual(free(cals([ev("10:00", "11:00", { code: "DENT-1" })], []), [row()]).by["10:30"], "S");
  // A booking without a person that was moved blocks everyone.
  assert.strictEqual(free(cals([ev("11:00", "11:30", { code: "DENT-1" })], []), [row({ lane: CLINIC, team_member_id: null })]).by["11:00"], undefined);
});
test("C4 a cancelled booking's leftover event doesn't block; a failed one's does", () => {
  assert.strictEqual(free(cals([ev("10:00", "10:30", { code: "DENT-1" })], []), [row({ status: "cancelled" })]).by["10:00"], "RS");
  assert.strictEqual(free(cals([ev("10:00", "10:30", { code: "DENT-1" })], []), [row({ status: "failed" })]).by["10:00"], undefined);
});
test("C5 a calendar that can't be read: its people aren't offered; main unreadable or missing = nobody", () => {
  const r = free([{ id: MAIN, ok: true, events: [] }, { id: "rao@c.test", ok: false, events: [] }]);
  assert.strictEqual(r.by["10:00"], "S");
  assert.strictEqual(r.unreadable, false);
  for (const c of [[{ id: MAIN, ok: false, events: [] }, { id: "rao@c.test", ok: true, events: [] }], [{ id: "rao@c.test", ok: true, events: [] }], []]) {
    const x = free(c);
    assert.deepStrictEqual(x.slots, []);
    assert.strictEqual(x.unreadable, true);
  }
});
test("C6 all-day, birthday, declined, cancelled and broken events", () => {
  const day = { id: "d", start: { date: D }, end: { date: "2026-12-24" } };
  assert.deepStrictEqual(free(cals([], [day])).by["10:00"], "S");
  assert.deepStrictEqual(free(cals([{ ...day, eventType: "birthday" }, { ...day, eventType: "workingLocation" }, ev("10:00", "11:00", { declined: true }),
    ev("10:00", "11:00", { status: "cancelled" }), {}, { start: {} }, null], [])).by["10:00"], "RS");
});
test("C7 a 60-minute visit needs the whole hour free", () => {
  assert.deepStrictEqual(free(cals([], [ev("10:30", "11:00")]), [], { duration: 60 }).by, { "10:00": "S", "10:30": "S", "11:00": "RS" });
});
test("C8 calendarsOf: own calendars once each, never the main one again", () => {
  assert.deepStrictEqual(cal.calendarsOf([{ calendarId: "a@c.test" }, { calendarId: " A@c.test " }, { calendarId: MAIN }, { calendarId: null }], MAIN), ["a@c.test"]);
});
test("C9 a booking without a person blocks everyone, and everyone blocks it", () => {
  const ls = [{ id: RAO, ranges: [[540, 1080]] }, { id: CLINIC, ranges: [[540, 1080]] }];
  const s = [{ value: at("10:00"), ms: Date.parse(at("10:00")) }];
  const f = (l, r) => rules.freeSlots({ slots: s, lanes: [l], rows: [r], duration: 30, sharedLane: CLINIC }).length;
  assert.strictEqual(f(ls[0], row({ lane: CLINIC })), 0);
  assert.strictEqual(f(ls[1], row()), 0);
  assert.strictEqual(f(ls[0], row({ lane: SEN })), 1);
});

// ── booking service ──
test("C10 booking sends the person's calendar, the main one and saves which was used", async () => {
  db.tables.team_members = [member(RAO, "Dr Rao", "rao@c.test")];
  assert.strictEqual((await book("10:00")).kind, "booked");
  assert.strictEqual(calls[0].calendar_id, "rao@c.test");
  assert.strictEqual(calls[0].main_calendar, MAIN);
  assert.strictEqual(db.tables.appointments[0].calendar_id, "rao@c.test");
  db.tables.team_members = [];
  await book("12:00", "9876500000");
  assert.strictEqual(calls[1].calendar_id, MAIN);
});
test("C11 Anyone: the first person's Google Calendar is busy -> the next free person gets the booking", async () => {
  db.tables.team_members = [member(RAO, "Dr Rao", "rao@c.test"), member(SEN, "Dr Sen", "sen@c.test", { sort_order: 1 })];
  bookReply = (b) => (b.calendar_id === "rao@c.test" ? { status: "slot_taken" } : { status: "booked", bookingId: "DENT-7" });
  const out = await book("10:00");
  assert.strictEqual(out.kind, "booked");
  assert.strictEqual(out.appointment.staff_name, "Dr Sen");
  assert.deepStrictEqual(db.tables.appointments.map((r) => r.status), ["failed", "booked"]);
  bookReply = () => ({ status: "slot_taken" });
  assert.strictEqual((await book("11:00", "9876500000")).kind, "taken");
});
test("C12 Anyone: an UNKNOWN outcome never goes on to the next person (no double booking)", async () => {
  db.tables.team_members = [member(RAO, "Dr Rao", "rao@c.test"), member(SEN, "Dr Sen", "sen@c.test")];
  bookReply = () => { throw new Error("timeout"); };
  assert.strictEqual((await book("10:00")).kind, "confirming");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(db.tables.appointments[0].status, "pending");
});
test("C13 the ignore list: other people's and cancelled bookings, never one without a person, never another business's", async () => {
  db.tables.team_members = [member(RAO, "Dr Rao"), member(SEN, "Dr Sen", null, { sort_order: 1 })];
  const id = (n) => `99999999-0000-4000-8000-00000000000${n}`;
  db.tables.appointments = [
    row({ id: id(1), booking_code: "DENT-A", calendar_event_id: "gA" }),
    row({ id: id(2), booking_code: "DENT-C", status: "cancelled", lane: SEN, team_member_id: SEN }),
    row({ id: id(3), booking_code: "DENT-LATER", starts_at: iso("11:00"), ends_at: iso("11:30") }),
    row({ id: id(4), booking_code: "DENT-OTHER", clinic_id: OTHER }),
  ];
  await book("10:00");
  assert.strictEqual(calls[0].staff_name, "Dr Sen");
  assert.deepStrictEqual(calls[0].ignore.split(","), [id(1), "DENT-A", "gA", id(2), "DENT-C"]);
});
test("C14 a booking made without a person is moved: other people's bookings are NOT ignored and do block", async () => {
  db.tables.team_members = [member(RAO, "Dr Rao")];
  db.tables.appointments = [row({ id: "99999999-0000-4000-8000-000000000005", booking_code: "DENT-OLD", lane: CLINIC, team_member_id: null, starts_at: iso("15:00"), ends_at: iso("15:30") }), row()];
  const move = (t) => svc.reschedule({ clinicId: CLINIC, booking: BOOKING, bookingCode: "DENT-OLD", newTime: at(t), n8nPayload: { new_booking_time: at(t) } });
  assert.strictEqual((await move("10:00")).kind, "taken");
  assert.strictEqual((await move("16:00")).kind, "done");
  assert.strictEqual(calls[0].main_calendar, MAIN);
});
test("C15 reschedule and cancel use the calendar saved with the booking, even after the person's address changed", async () => {
  db.tables.team_members = [member(RAO, "Dr Rao", "new@c.test")];
  db.tables.appointments = [row({ calendar_id: "old@c.test" })];
  await svc.reschedule({ clinicId: CLINIC, booking: BOOKING, bookingCode: "DENT-1", newTime: at("15:00"), n8nPayload: {} });
  db.tables.appointments = [row({ calendar_id: "old@c.test" })];
  await svc.cancel({ clinicId: CLINIC, bookingCode: "DENT-1", n8nPayload: {} });
  assert.deepStrictEqual(calls.map((c) => [c.path, c.calendar_id, c.main_calendar]), [["reschedule", "old@c.test", MAIN], ["cancel", "old@c.test", MAIN]]);
});
test("C16 bookings with no saved record still get the main calendar", async () => {
  await svc.cancel({ clinicId: CLINIC, bookingCode: "DENT-NOPE", n8nPayload: { eventId: "g" } });
  await svc.reschedule({ clinicId: CLINIC, booking: BOOKING, bookingCode: "DENT-NOPE", newTime: at("15:00"), n8nPayload: { eventId: "g" } });
  assert.deepStrictEqual(calls.map((c) => c.main_calendar), [MAIN, MAIN]);
});
test("C17 withCalendars only looks up this business's bookings", async () => {
  db.tables.team_members = [member(RAO, "Dr Rao")];
  db.tables.appointments = [row({ clinic_id: OTHER })];
  const a = await svc.availability({ clinicId: CLINIC, date: D, booking: BOOKING, serviceName: "" });
  const out = await svc.withCalendars({ clinicId: CLINIC, a, main: MAIN, calendars: [{ id: MAIN, ok: true, events: [ev("10:00", "10:30", { code: "DENT-1" })] }] });
  assert.ok(!out.slots.some((s) => s.value === at("10:00")), "another business's Booking ID must not unlock the time");
});

// ── settings ──
test("C18 main calendar: checked, trimmed, can't be emptied; same rule for a person's own", () => {
  assert.deepStrictEqual(buildSettingsUpdates({ main_calendar_id: ` ${MAIN} ` }).updates, { main_calendar_id: MAIN });
  for (const bad of ["", null, "CALENDAR_ID", "a b@c.test", "x@c.test,y@c.test", 5, "'a'@c.test"]) assert.ok(buildSettingsUpdates({ main_calendar_id: bad }).error, String(bad));
  assert.strictEqual(checkMember({ display_name: "A", calendar_id: " A@C.test " }).row.calendar_id, "a@c.test", "saved in small letters");
  assert.strictEqual(checkMember({ display_name: "A", calendar_id: "" }).row.calendar_id, null);
  assert.ok(checkMember({ display_name: "A", calendar_id: "CALENDAR_ID" }).error);
});
test("C19 a calendar another business uses is refused, as main or own; a database error is never read as free", async () => {
  db.tables.team_members.push({ ...member(RAO, "Other", "own@other.test"), clinic_id: OTHER }, member(SEN, "Dr Sen", "sen@clinic.test"));
  for (const [id, want] of [["main@other.test", true], ["own@other.test", true], ["sen@clinic.test", false], [MAIN, false], ["new@clinic.test", false]]) {
    assert.strictEqual(await cal.usedByOtherBusiness(db, CLINIC, id), want, id);
  }
  const broken = { from: () => ({ select: () => ({ eq: async () => ({ data: null, error: { code: "08006" } }) }) }) };
  await assert.rejects(cal.usedByOtherBusiness(broken, CLINIC, MAIN));
});
