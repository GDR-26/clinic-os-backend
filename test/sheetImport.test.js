"use strict";
/**
 * Multi-staff Part 2c: copying the Google Sheet's bookings into Supabase
 * (src/services/sheetImportService.js + src/controllers/sheetImportController.js).
 * Run: node --test test/sheetImport.test.js
 *
 * n8n (the Sheet) and the database are FAKES. The fake database copies the real rules that
 * matter here: one Booking ID per business (23505) and no overlapping active rows in a lane (23P01).
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const imp = require("../src/services/sheetImportService");

const A = "a0000000-0000-4000-8000-000000000001";
const B = "b0000000-0000-4000-8000-000000000002";
const CLEAN = "f0000000-0000-4000-8000-00000000000a";
const TZ = "Asia/Kolkata";

const sheetRow = (over = {}) => ({
  bookingId: "DENT-AAA-0001", eventId: "ev1", name: "Asha", phone: "919876543210", email: "asha@example.com",
  date: "23/12/2026", time: "10:00 am", service: "Teeth Cleaning", status: "booked",
  booking_datetime: "2026-12-23T10:00:00+05:30", ...over,
});

// ---------- a small fake database ----------
const makeDb = ({ rows = [], settings = { timezone: TZ }, services = [{ id: CLEAN, name: "Teeth Cleaning", clinic_id: A }], failCode = null, messages = [] } = {}) => {
  const state = { rows: rows.map((r) => ({ ...r })), messages: messages.map((m) => ({ ...m })), inserts: 0, updates: 0 };
  const active = (r) => ["pending", "booked"].includes(r.status);
  const tables = {
    business_settings: () => (settings ? [{ clinic_id: A, ...settings }] : []),
    appointments: () => state.rows,
    booking_messages: () => state.messages,
    business_catalog_items: () => services.map((s) => ({ item_type: "service", ...s })),
  };
  const from = (table) => {
    const filters = [];
    const q = {
      select: () => q,
      order: () => q,
      range: async (a, b) => ({ data: tables[table]().filter((r) => filters.every((f) => f(r))).slice(a, b + 1), error: null }),
      update: (patch) => { q.patch = patch; return q; },
      eq: (c, v) => { filters.push((r) => String(r[c]).toLowerCase() === String(v).toLowerCase()); return q; },
      maybeSingle: async () => ({ data: tables[table]().filter((r) => filters.every((f) => f(r)))[0] || null, error: null }),
      then: (ok, bad) => {
        if (q.patch) { const hit = tables[table]().filter((r) => filters.every((f) => f(r))); hit.forEach((r) => Object.assign(r, q.patch)); state.updates += hit.length; return Promise.resolve({ error: null }).then(ok, bad); }
        return q.read(ok, bad);
      },
      read: (ok, bad) => Promise.resolve({ data: tables[table]().filter((r) => filters.every((f) => f(r))), error: null }).then(ok, bad),
      insert: async (row) => {
        if (table === "booking_messages") { state.messages.push({ ...row }); return { error: null }; }
        state.inserts += 1;
        if (failCode) return { error: { code: failCode } };
        if (state.rows.some((r) => r.clinic_id === row.clinic_id && r.booking_code && r.booking_code === row.booking_code)) return { error: { code: "23505" } };
        const s = Date.parse(row.starts_at); const e = Date.parse(row.ends_at);
        if (active(row) && state.rows.some((r) => r.clinic_id === row.clinic_id && r.lane === row.lane && active(r)
          && Date.parse(r.starts_at) < e && s < Date.parse(r.ends_at))) return { error: { code: "23P01" } };
        state.rows.push({ ...row });
        return { error: null };
      },
    };
    return q;
  };
  return { from, state };
};

const service = (db, records, configured = true) => imp.createSheetImportService({
  db, fetchSheetRows: async (clinicId) => { assert.strictEqual(clinicId, A); return { configured, records }; },
  log: { error() {} },
});

// ---------- pure rules ----------
test("I1 start time: date+time columns first (both date formats, am/pm and 24 h)", () => {
  const at = (o) => imp.startOf(imp.tidyRow(sheetRow(o)), TZ);
  const ten = Date.parse("2026-12-23T10:00:00+05:30");
  assert.strictEqual(at({}), ten);
  assert.strictEqual(at({ date: "2026-12-23", time: "10:00 AM" }), ten);
  assert.strictEqual(at({ time: "10:00" }), ten);
  assert.strictEqual(at({ time: "12:30 pm" }), Date.parse("2026-12-23T12:30:00+05:30"));
  assert.strictEqual(at({ time: "12:00 am" }), Date.parse("2026-12-23T00:00:00+05:30"));
  assert.strictEqual(at({ time: "07:30 p.m." }), Date.parse("2026-12-23T19:30:00+05:30"));
  assert.strictEqual(at({ time: "13:00 pm" }), null);
  assert.strictEqual(at({ date: "31/13/2026" }), null);
});

test("I2 start time: a cancelled row never uses booking_datetime (the old Cancel Engine overwrote it)", () => {
  const at = (o) => imp.startOf(imp.tidyRow(sheetRow(o)), TZ);
  assert.strictEqual(at({ date: "", time: "" }), Date.parse("2026-12-23T10:00:00+05:30"));
  assert.strictEqual(at({ date: "", time: "", status: "cancelled", booking_datetime: "2026-12-21T18:00:00+05:30" }), null);
  // date+time win over a stale booking_datetime
  assert.strictEqual(at({ status: "cancelled", booking_datetime: "2026-12-21T18:00:00+05:30" }), Date.parse("2026-12-23T10:00:00+05:30"));
});

test("I3 status: Sheet words map to the record's statuses; unknown words are skipped", () => {
  const st = (o) => imp.statusOf(imp.tidyRow(sheetRow(o)));
  assert.strictEqual(st({ status: "booked" }), "booked");
  assert.strictEqual(st({ status: "Rescheduled" }), "booked");
  assert.strictEqual(st({ status: "confirmed" }), "booked");
  assert.strictEqual(st({ status: "cancelled" }), "cancelled");
  assert.strictEqual(st({ status: "not_attended" }), "not_attended");
  assert.strictEqual(st({ status: "Not Attended" }), "not_attended");
  assert.strictEqual(st({ status: "booked", attended: "yes" }), "attended");
  assert.strictEqual(st({ status: "" }), "booked");
  assert.strictEqual(st({ status: "maybe" }), null);
});

test("I4 column names in any spelling ('Booking ID', 'bookingId', 'booking_id')", () => {
  assert.strictEqual(imp.tidyRow({ "Booking ID": "dent-x-1" }).code, "DENT-X-1");
  assert.strictEqual(imp.tidyRow({ booking_id: "DENT-X-2" }).code, "DENT-X-2");
  assert.strictEqual(imp.tidyRow({ bookingId: " DENT-X-3 " }).code, "DENT-X-3");
});

test("I5 plan: shape of an imported row (shared lane, 30 min, import, ok, service matched)", () => {
  const { add, skipped } = imp.planImport({ clinicId: A, sheetRows: [sheetRow()], services: [{ id: CLEAN, name: "teeth cleaning" }], timezone: TZ });
  assert.strictEqual(skipped.length, 0);
  const r = add[0];
  assert.strictEqual(r.lane, A);
  assert.strictEqual(r.team_member_id, null);
  assert.strictEqual(r.service_id, CLEAN);
  assert.strictEqual(r.duration_minutes, 30);
  assert.strictEqual(Date.parse(r.ends_at) - Date.parse(r.starts_at), 30 * 60000);
  assert.strictEqual(r.source, "import");
  assert.strictEqual(r.check_state, "ok");
  assert.strictEqual(r.check_reason, null);
  assert.strictEqual(r.booking_code, "DENT-AAA-0001");
  assert.strictEqual(r.calendar_event_id, "ev1");
});

test("I6 plan: skips no id, repeats, already there, bad time, unknown status, missing phone, overlap", () => {
  const rows = [
    sheetRow({ bookingId: "" }),
    sheetRow({ bookingId: "DENT-1" }),
    sheetRow({ bookingId: "DENT-1", time: "11:00 am" }),           // same id twice in the Sheet
    sheetRow({ bookingId: "DENT-THERE", time: "12:00 pm" }),       // already in Supabase
    sheetRow({ bookingId: "DENT-BADTIME", date: "soon", booking_datetime: "" }),
    sheetRow({ bookingId: "DENT-ODD", status: "maybe", time: "02:00 pm" }),
    sheetRow({ bookingId: "DENT-NOPHONE", phone: "12", time: "03:00 pm" }),
    sheetRow({ bookingId: "DENT-CLASH", time: "10:15 am" }),       // overlaps DENT-1 (10:00-10:30)
    sheetRow({ bookingId: "DENT-OLDCANCEL", time: "10:00 am", status: "cancelled" }), // cancelled may share the time
  ];
  const existing = [{ booking_code: "DENT-THERE", starts_at: "2026-12-23T06:30:00Z", ends_at: "2026-12-23T07:00:00Z", status: "booked" }];
  const { add, skipped } = imp.planImport({ clinicId: A, sheetRows: rows, existing, timezone: TZ });
  assert.deepStrictEqual(add.map((r) => r.booking_code), ["DENT-1", "DENT-OLDCANCEL"]);
  assert.deepStrictEqual(skipped.map((s) => s.reason),
    ["no_booking_id", "duplicate_in_sheet", "already_there", "bad_time", "unknown_status", "missing_details", "overlap"]);
});

test("I7 plan: a new Sheet booking that overlaps a Supabase booking (made since Part 2) is not added", () => {
  const existing = [{ booking_code: "DENT-NEW", starts_at: "2026-12-23T04:30:00Z", ends_at: "2026-12-23T05:00:00Z", status: "booked" }];
  const { add, skipped } = imp.planImport({ clinicId: A, sheetRows: [sheetRow()], existing, timezone: TZ });
  assert.strictEqual(add.length, 0);
  assert.strictEqual(skipped[0].reason, "overlap");
  // a cancelled Supabase row frees the time
  const freed = imp.planImport({ clinicId: A, sheetRows: [sheetRow()], existing: [{ ...existing[0], status: "cancelled" }], timezone: TZ });
  assert.strictEqual(freed.add.length, 1);
});

test("I8 summary: counts and problems carry no names, phones or emails", () => {
  const plan = imp.planImport({ clinicId: A, sheetRows: [sheetRow(), sheetRow({ bookingId: "DENT-2", status: "maybe" })], timezone: TZ });
  const s = imp.summarise({ sheetTotal: 2, ...plan });
  assert.strictEqual(s.to_add, 1);
  assert.deepStrictEqual(s.by_status, { booked: 1 });
  assert.deepStrictEqual(s.skipped, { unknown_status: 1 });
  const text = JSON.stringify(s);
  for (const secret of ["Asha", "919876543210", "asha@example.com"]) assert.ok(!text.includes(secret), secret);
});

// ---------- service ----------
test("I9 preview writes nothing; run adds; running again adds nothing (safe to repeat)", async () => {
  const db = makeDb();
  const records = [sheetRow(), sheetRow({ bookingId: "DENT-2", time: "11:00 am", status: "attended" }), sheetRow({ bookingId: "DENT-3", time: "12:00 pm", status: "cancelled" })];
  const svc = service(db, records);
  const p = await svc.preview(A);
  assert.strictEqual(p.summary.to_add, 3);
  assert.strictEqual(p.summary.added, null);
  assert.strictEqual(db.state.inserts, 0);

  const r1 = await svc.run(A);
  assert.strictEqual(r1.summary.added, 3);
  assert.strictEqual(db.state.rows.length, 3);
  assert.ok(db.state.rows.every((r) => r.clinic_id === A && r.source === "import"));

  const r2 = await svc.run(A);
  assert.strictEqual(r2.summary.to_add, 0);
  assert.strictEqual(r2.summary.added, 0);
  assert.deepStrictEqual(r2.summary.skipped, { already_there: 3 });
  assert.strictEqual(r2.summary.problems_total, 0); // already-there rows are not "problems"
  assert.strictEqual(db.state.rows.length, 3);
});

test("I10 run: the database still refuses an overlap made in the meantime (listed, not forced)", async () => {
  const db = makeDb();
  const svc = service(db, [sheetRow()]);
  // someone books 10:00 on the form between the plan and the insert
  const realFrom = db.from;
  let first = true;
  db.from = (t) => {
    const q = realFrom(t);
    if (t === "appointments" && first) {
      const realInsert = q.insert;
      q.insert = async (row) => {
        first = false;
        db.state.rows.push({ ...row, booking_code: "DENT-FORM", status: "booked" });
        return realInsert(row);
      };
    }
    return q;
  };
  const r = await svc.run(A);
  assert.strictEqual(r.summary.added, 0);
  assert.deepStrictEqual(r.summary.skipped, { overlap: 1 });
  assert.strictEqual(db.state.rows.length, 1); // only the form booking
});

test("I11 refuses when the business has no Sheet, no settings, or a huge Sheet", async () => {
  assert.ok((await service(makeDb(), [], false).preview(A)).notConfigured);
  assert.ok((await service(makeDb({ settings: null }), [sheetRow()]).preview(A)).notSetUp);
  const many = Array.from({ length: imp.MAX_ROWS + 1 }, (_, i) => sheetRow({ bookingId: `D-${i}` }));
  assert.ok((await service(makeDb(), many).preview(A)).tooMany);
});

test("I12 an unexpected database error is counted as not_saved, the rest continue", async () => {
  const db = makeDb({ failCode: "XX000" });
  const r = await service(db, [sheetRow(), sheetRow({ bookingId: "DENT-2", time: "11:00 am" })]).run(A);
  assert.strictEqual(r.summary.added, 0);
  assert.deepStrictEqual(r.summary.skipped, { not_saved: 2 });
});

// ---------- controller ----------
test("I13 route: admins only, own business, preview by default, real run audit-logged", async () => {
  const db = makeDb();
  const records = [sheetRow()];
  const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
  if (!require.cache[supabasePath]) require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };
  const svcPath = path.join(__dirname, "..", "src", "services", "sheetImportService.js");
  const realSvc = require(svcPath);
  const calls = [];
  require.cache[svcPath].exports = {
    ...realSvc,
    getSheetImportService: () => ({
      preview: async (id) => { calls.push(["preview", id]); return service(db, records).preview(A); },
      run: async (id) => { calls.push(["run", id]); return service(db, records).run(A); },
    }),
  };
  const auditPath = path.join(__dirname, "..", "src", "middleware", "audit.js");
  const realAudit = require(auditPath);
  const audits = [];
  require.cache[auditPath].exports = { ...realAudit, createAuditLog: async (e) => { audits.push(e); } };
  const ctlPath = path.join(__dirname, "..", "src", "controllers", "sheetImportController.js");
  delete require.cache[ctlPath];
  const ctl = require(ctlPath);
  const { requireAdmin } = require("../src/middleware/role");

  const res = () => { const r = { statusCode: null, body: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
  const req = (role, extra = {}) => ({ user: { id: "u-admin", role }, clinicId: A, params: {}, body: {}, headers: {}, connection: {}, ...extra });

  const r0 = res(); let nextCalled = false;
  requireAdmin(req("receptionist"), r0, () => { nextCalled = true; });
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(r0.statusCode, 403);

  const r1 = res();
  await ctl.importSheet(req("admin", { body: { clinic_id: B } }), r1); // a clinic_id in the body is ignored
  assert.strictEqual(r1.statusCode, 200);
  assert.strictEqual(r1.body.data.confirmed, false);
  assert.strictEqual(r1.body.data.to_add, 1);
  assert.deepStrictEqual(calls, [["preview", A]]);
  assert.strictEqual(db.state.rows.length, 0);
  assert.strictEqual(audits.length, 0);

  const r2 = res();
  await ctl.importSheet(req("admin", { body: { confirm: "true" } }), r2); // only the boolean true runs it
  assert.strictEqual(r2.body.data.confirmed, false);

  const r3 = res();
  await ctl.importSheet(req("admin", { body: { confirm: true } }), r3);
  assert.strictEqual(r3.statusCode, 200);
  assert.strictEqual(r3.body.data.added, 1);
  assert.strictEqual(audits.length, 1);
  assert.strictEqual(audits[0].action, "appointment.imported_from_sheet");
  assert.strictEqual(audits[0].clinicId, A);

  const r4 = res();
  await ctl.importSheet(req("admin", { clinicId: null }), r4);
  assert.strictEqual(r4.statusCode, 400);

  require.cache[svcPath].exports = {
    ...realSvc, getSheetImportService: () => ({ preview: async () => { throw new Error("n8n down"); } }),
  };
  delete require.cache[ctlPath];
  const r5 = res();
  await require(ctlPath).importSheet(req("admin"), r5);
  assert.strictEqual(r5.statusCode, 502);
  require.cache[svcPath].exports = realSvc;
  require.cache[auditPath].exports = realAudit;
});

// ---------- comparing with the Sheet before the switch to Supabase ----------
const mine = (over = {}) => ({
  id: "r1", clinic_id: A, lane: A, booking_code: "DENT-AAA-0001", status: "booked", check_state: "ok", calendar_event_id: null,
  starts_at: "2026-12-23T04:30:00+00:00", ends_at: "2026-12-23T05:00:00+00:00", ...over,
});
const sync = (sheet, own, messages = []) => imp.planSync({ clinicId: A, sheetRows: sheet, existing: own, messages, timezone: TZ });

test("I14 sync: a missing event id, a visit marked in the Sheet and reminders already sent are brought over", () => {
  const s = sync([sheetRow({ status: "attended", reminder_24hr_sent: "Yes", reminder_1hr_sent: "failed", review_sent: "", no_show_sent: "no" })], [mine()]);
  assert.deepStrictEqual(s.updates, [{ id: "r1", booking_code: "DENT-AAA-0001", patch: { calendar_event_id: "ev1", status: "attended" } }]);
  assert.deepStrictEqual(s.messages.map((m) => [m.appointment_id, m.kind, m.status, m.from_sheet]), [["r1", "first_reminder", "sent", true], ["r1", "second_reminder", "failed", true]]);
  assert.deepStrictEqual(s.differences, []);
  assert.strictEqual(s.matched, 1);
});

test("I15 sync: Replyo's own record is never overwritten; what is different is only listed", () => {
  assert.deepStrictEqual(sync([sheetRow()], [mine({ calendar_event_id: "mine" })]).updates, []);           // has an id already
  assert.deepStrictEqual(sync([sheetRow()], [mine(), mine({ id: "r2", booking_code: "K7M4-Q2XP", calendar_event_id: "ev1" })]).updates, []); // that event is another booking's
  const back = sync([sheetRow({ eventId: "" })], [mine({ status: "cancelled" })]);                            // booked in the Sheet, cancelled here
  assert.deepStrictEqual([back.updates, back.differences.map((d) => [d.what, d.sheet, d.replyo])], [[], [["status", "booked", "cancelled"]]]);
  const waiting = sync([sheetRow({ eventId: "", status: "cancelled" })], [mine({ check_state: "waiting" })]); // still being checked
  assert.deepStrictEqual([waiting.updates.length, waiting.differences.length], [0, 1]);
  const time = sync([sheetRow({ eventId: "", time: "11:00 am" })], [mine()]);
  assert.deepStrictEqual([time.updates.length, time.differences[0].what], [0, "time"]);
});

test("I16 sync: only bookings that are in both are touched; the rest is counted; no names in the answer", async () => {
  const db = makeDb({ rows: [mine(), mine({ id: "r2", booking_code: "K7M4-Q2XP", starts_at: "2026-12-24T04:30:00+00:00", ends_at: "2026-12-24T05:00:00+00:00" })] });
  const sheet = [sheetRow({ reminder_24hr_sent: "Yes" })];
  const s = service(db, sheet);
  const { summary } = await s.preview(A);
  assert.deepStrictEqual(summary.sync, { matched: 1, only_in_replyo: 1, event_ids: 1, statuses: 0, messages: 1, differences: [], differences_total: 0 });
  assert.deepStrictEqual([db.state.updates, db.state.messages.length], [0, 0]); // a preview writes nothing
  const done = (await s.run(A)).summary;
  assert.deepStrictEqual([done.sync.event_ids, done.sync.messages, done.sync.not_saved, db.state.rows[0].calendar_event_id, db.state.messages.length], [1, 1, 0, "ev1", 1]);
  assert.strictEqual((await s.run(A)).summary.sync.messages, 0);                 // again: nothing left to do
  assert.ok(!/Asha|9876543210|example\.com/.test(JSON.stringify(done)));
});

test("I17 after the switch the button does nothing any more", async () => {
  process.env.BOOKING_STORE = "both";
  try {
    const { importSheet } = require("../src/controllers/sheetImportController");
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await importSheet({ clinicId: A, body: { confirm: true }, user: { id: "u" } }, res);
    assert.strictEqual(res.statusCode, 409);
    assert.match(res.body.message, /spare copy/);
  } finally { delete process.env.BOOKING_STORE; }
});
