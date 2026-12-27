/**
 * New booking form (2026-12-28): the rules that need no database. The full flows (several services,
 * waiting list, personal links, change length, 10 people at once) run against a real Postgres in the
 * project files: multi-staff/booking-form/test-stack/.
 */
const test = require("node:test");
const assert = require("node:assert");

const rules = require("../src/services/appointmentRules");
const { createAppointmentService } = require("../src/services/appointmentService");
const { createBookingLinkService, hidePhone, isCode } = require("../src/services/bookingLinkService");
const { validateRequired } = require("../src/utils/validators");

const A = "a0000000-0000-0000-0000-000000000001";
const RAO = "11111111-0000-4000-8000-000000000002";
const [CLEAN, ROOT] = ["f0000000-0000-4000-8000-000000000001", "f0000000-0000-4000-8000-000000000003"];

test("F1 several services: only a person who does ALL of them is offered", () => {
  const team = [{ id: RAO, display_name: "Dr Rao", all_services: false, service_ids: [CLEAN] }];
  const lanes = (serviceIds) => rules.lanesFor({ clinicId: A, date: "2026-12-23", dayRanges: ["09:00-18:00"], team, serviceIds }).length;
  assert.strictEqual(lanes([CLEAN]), 1);
  assert.strictEqual(lanes([CLEAN, ROOT]), 0);
});

test("F2 a visit marked attended still holds its time; cancelled and no-show don't", () => {
  const slots = [{ value: "2026-12-23T10:00:00+05:30", ms: Date.parse("2026-12-23T10:00:00+05:30") }];
  const lanes = [{ id: RAO, ranges: [[540, 1080]] }];
  const free = (status) => rules.freeSlots({ slots, lanes, duration: 30, sharedLane: A,
    rows: [{ lane: RAO, status, starts_at: "2026-12-23T04:30:00Z", ends_at: "2026-12-23T05:00:00Z" }] }).length;
  assert.deepStrictEqual(["pending", "booked", "attended", "cancelled", "not_attended", "failed"].map(free), [0, 0, 0, 1, 1, 1]);
});

test("F3 personal links: the number is hidden and only real codes are looked up", async () => {
  assert.ok(!hidePhone("919811122210").includes("9811122210"));
  for (const bad of ["", null, "x", "../../etc", "a".repeat(200), { $ne: 1 }]) assert.strictEqual(isCode(bad), false);
  const links = createBookingLinkService({ db: { from: () => { throw new Error("must not be asked"); } }, now: () => new Date() });
  assert.strictEqual(await links.customerOf(A, "not a code"), null);
});

test("F4 a save cancelled by a database deadlock is tried again, and gives up as 'taken'", async () => {
  const booking = { settings: { weekly_hours: { wed: [["09:00", "18:00"]] }, timezone: "Asia/Kolkata", slot_step_minutes: 30, min_notice_minutes: 0, max_days_ahead: 60 }, closedDates: [] };
  const run = async (deadlocks) => {
    let inserts = 0;
    const saved = [];
    const db = { from: (table) => {
      let op = "select"; let payload;
      const answer = () => {
        if (table !== "appointments" || op === "select") return { data: table === "business_settings" ? null : [], error: null };
        if (op === "insert") {
          inserts++;
          if (inserts <= deadlocks) return { data: null, error: { code: "40P01", message: "deadlock detected" } };
          saved.push({ id: "row-1", ...payload });
          return { data: saved[0], error: null };
        }
        return { data: [Object.assign(saved[0], payload)], error: null };
      };
      const chain = new Proxy({}, { get: (_, k) => {
        if (k === "then") return (ok) => ok(answer());
        if (k === "single" || k === "maybeSingle") return async () => { const a = answer(); return Array.isArray(a.data) ? { ...a, data: a.data[0] || null } : a; };
        return (p) => { if (k === "insert" || k === "update") { op = k; payload = p; } return chain; };
      } });
      return chain;
    } };
    const svc = createAppointmentService({ db, now: () => new Date("2026-12-21T04:00:00Z"), log: { error() {}, warn() {} },
      n8n: { bookAppointment: async () => ({ status: "booked", bookingId: "DENT-1" }) } });
    const out = await svc.book({ clinicId: A, booking, fields: { name: "Asha", phone: "919900000001", service: "Cleaning", booking_time: "2026-12-23T10:00:00+05:30" } });
    return { kind: out.kind, inserts };
  };
  assert.deepStrictEqual(await run(2), { kind: "booked", inserts: 3 });
  assert.deepStrictEqual(await run(99), { kind: "taken", inserts: 4 });
});

test("F5 the checks run on the trusted values, so a form that doesn't send eventId still works", () => {
  assert.strictEqual(validateRequired({ bookingId: "DENT-1", eventId: "from-the-record" }, ["bookingId", "eventId"]).valid, true);
  assert.strictEqual(validateRequired({ bookingId: "DENT-1", eventId: undefined }, ["bookingId", "eventId"]).valid, false);
});
