"use strict";
/**
 * Bookings only in Supabase (BOOKING_STORE=both | supabase): the short Booking ID, one simple n8n request
 * per change, asking again when an answer gets lost, the lists, attendance, messages and the spare copy.
 * Run: node --test test/bookingsInSupabase.test.js
 *
 * The database, n8n and email are FAKES. The fake database copies the rules that matter here (no overlap,
 * one Booking ID per business, one reminder per visit time). The real SQL and the real n8n are tested in
 * project-files/multi-clinic/part2.
 */
const test = require("node:test");
const assert = require("node:assert");

const supabasePath = require.resolve("../src/config/supabase");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from: () => { throw new Error("the real database must not be used"); } } };
const { bookingStore } = require("../src/config/bookingStore");
const { newBookingCode, cleanBookingCode } = require("../src/utils/bookingCode");
const { createAppointmentService } = require("../src/services/appointmentService");
const { createBookingEngine, eventIdFor } = require("../src/services/bookingEngine");
const { createBookingListService, valueWith, recoveredIds } = require("../src/services/bookingListService");
const { createVisitMessageService } = require("../src/services/visitMessageService");
const { createSheetCopyService } = require("../src/services/sheetCopyService");
const n8nService = require("../src/services/n8nService");

const A = "a0000000-0000-4000-8000-000000000001";
const B = "b0000000-0000-4000-8000-000000000002";
const CODE = /^[B-DF-HJKMNP-TV-Z2-9]{4}-[B-DF-HJKMNP-TV-Z2-9]{4}$/;
const DAY = [["09:00", "18:00"]];
const BOOKING = { closedDates: [], settings: { timezone: "Asia/Kolkata", slot_step_minutes: 30, min_notice_minutes: 0, max_days_ahead: 60,
  weekly_hours: { mon: DAY, tue: DAY, wed: DAY, thu: DAY, fri: DAY, sat: DAY, sun: [] } } };
const at = (hhmm, date = "2026-12-23") => `${date}T${hhmm}:00+05:30`;
const iso = (...a) => new Date(Date.parse(at(...a))).toISOString();
const MIN = 60000;

// ── fake database ──
let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const T = {};
const TIMED = ["first_reminder", "second_reminder", "review", "no_show"];
const holds = (r) => ["pending", "booked"].includes(r.status);
const refuse = (table, row, self) => {
  const others = T[table].filter((r) => r !== self);
  if (table === "appointments") {
    if (holds(row) && others.some((r) => holds(r) && r.clinic_id === row.clinic_id && r.lane === row.lane && Date.parse(r.starts_at) < Date.parse(row.ends_at) && Date.parse(row.starts_at) < Date.parse(r.ends_at))) return { code: "23P01" };
    if (row.booking_code && others.some((r) => r.clinic_id === row.clinic_id && r.booking_code === row.booking_code)) return { code: "23505" };
    if (row.hold_for && row.booking_code) return { code: "23514" };
  }
  if (table === "booking_messages" && TIMED.includes(row.kind) && others.some((r) => r.appointment_id === row.appointment_id && r.kind === row.kind && Date.parse(r.starts_at) === Date.parse(row.starts_at))) return { code: "23505" };
  return null;
};
const db = {
  from(table) {
    let op = "select"; let payload; let max = Infinity; let from = 0; let sort = null; const f = [];
    const run = () => {
      if (op === "insert") {
        const row = { id: uid(), check_state: "ok", check_reason: null, check_attempts: 0, booking_code: null, hold_for: null, calendar_event_id: null, created_at: new Date(clock).toISOString(), updated_at: new Date(clock).toISOString(), ...payload };
        const error = refuse(table, row); if (error) return { data: null, error };
        T[table].push(row); return { data: [row], error: null };
      }
      let rows = T[table].filter((r) => f.every((x) => x(r)));
      if (op === "update") { for (const r of rows) { const error = refuse(table, { ...r, ...payload }, r); if (error) return { data: null, error }; } rows.forEach((r) => Object.assign(r, payload)); }
      if (op === "delete") T[table] = T[table].filter((r) => !rows.includes(r));
      if (sort) rows = [...rows].sort((a, b) => (a[sort] < b[sort] ? -1 : 1));
      return { data: rows.slice(from, from + max).map((r) => ({ ...r })), error: null };
    };
    const add = (test1) => { f.push(test1); return q; };
    const q = {
      select: () => q, insert: (p) => { op = "insert"; payload = p; return q; }, update: (p) => { op = "update"; payload = p; return q; }, delete: () => { op = "delete"; return q; },
      eq: (c, v) => add((r) => r[c] === v), neq: (c, v) => add((r) => r[c] !== v), in: (c, v) => add((r) => v.includes(r[c])), is: (c, v) => add((r) => (r[c] ?? null) === v),
      not: (c, _is, v) => add((r) => (r[c] ?? null) !== v), like: (c, v) => add((r) => String(r[c]).endsWith(v.replace("%", ""))),
      gt: (c, v) => add((r) => Date.parse(r[c]) > Date.parse(v)), gte: (c, v) => add((r) => Date.parse(r[c]) >= Date.parse(v)), lt: (c, v) => add((r) => Date.parse(r[c]) < Date.parse(v)),
      order: (c) => { sort = sort || c; return q; }, limit: (x) => { max = x; return q; }, range: (a, b) => { from = a; max = b - a + 1; return q; },
      single: async () => { const r = run(); return r.error ? r : { data: r.data[0], error: null }; },
      maybeSingle: async () => { const r = run(); return r.error ? r : { data: r.data[0] || null, error: null }; },
      then: (ok, bad) => Promise.resolve(run()).then(ok, bad),
    };
    return q;
  },
  async rpc(_name, { p_clinic_id: c, p_hold_id: id }) {
    const hold = T.appointments.find((r) => r.id === id && r.clinic_id === c); const row = T.appointments.find((r) => r.id === hold.hold_for);
    T.appointments = T.appointments.filter((r) => r !== hold);
    Object.assign(row, { starts_at: hold.starts_at, ends_at: hold.ends_at, check_state: "ok", check_reason: null }); return { error: null };
  },
};

// ── fake Google behind n8n "Replyo Calendar", fake WhatsApp, fake email ──
const G = { events: new Map(), mode: null, asked: [] }; const wa = { sent: [], answer: null }; const mails = []; let clock;
const lost = () => { throw Object.assign(new Error("n8n did not answer in time"), { name: "N8nTimeoutError" }); };
const off = () => { throw Object.assign(new Error("n8n error (404)"), { status: 404 }); };
const n8n = {
  certainlyNotDone: n8nService.certainlyNotDone,
  calendarEvent: async (b, clinicId) => {
    G.asked.push({ ...b, clinicId }); const mode = G.mode;
    if (mode === "off") off(); if (mode === "lost before") lost(); if (mode === "refused") return { status: "not_done" };
    const own = [...G.events.values()].find((e) => b.own && b.own.includes(e.id));
    const other = [...G.events.values()].some((e) => b.calendars && b.calendars.includes(e.cal) && !(b.own || []).includes(e.id) && !b.ignore.includes(e.id) && Date.parse(e.start) < Date.parse(b.to) && Date.parse(b.from) < Date.parse(e.end));
    if (b.action !== "cancel" && other) return { status: "slot_taken" };
    let id = b.event_id;
    if (b.action === "cancel") { if (!G.events.delete(id)) return { status: "missing" }; }
    else if (b.action === "move") { if (!G.events.has(id)) return { status: "missing" }; Object.assign(G.events.get(id), { start: b.from, end: b.to }); }
    else { id = own ? own.id : b.event.id || `google${G.asked.length}`; G.events.set(id, { id, cal: b.calendar_id, start: b.from, end: b.to, text: b.event }); }
    if (mode === "lost after") lost();
    return { status: "done", event_id: id };
  },
  getAvailableSlots: async (_d, _c, g) => ({ calendars: [g.main_calendar, ...g.calendars.split(",")].filter(Boolean).map((id) => ({ id, ok: G.mode !== "unreadable", events: [...G.events.values()].filter((e) => e.cal === id).map((e) => ({ id: e.id, code: e.code, ref: e.ref })) })) }),
  sendWhatsApp: async (m, clinicId) => { if (wa.answer === "off") off(); if (wa.answer === "lost") lost(); wa.sent.push({ ...m, clinicId }); return wa.answer || { status: "sent", wa_message_id: "x" }; },
  bookAppointment: async () => { throw new Error("the old workflow must not be used"); },
};
n8n.rescheduleAppointment = n8n.cancelAppointment = n8n.findAppointment = n8n.bookAppointment;
const errors = []; const quiet = { log() {}, warn() {}, error: (...x) => { errors.push(x); } };
const list = createBookingListService({ db });
const engine = createBookingEngine({ db, n8n, isNew: () => true, list: () => list, log: quiet });
const messages = createVisitMessageService({ db, n8n, sendEmail: async (m) => { mails.push(m); }, isNew: () => true, now: () => new Date(clock), log: quiet });
const events = []; let settled = Promise.resolve();
const svc = createAppointmentService({
  db, n8n: engine, now: () => new Date(clock), log: quiet,
  onChanged: ({ row, kind }) => { events.push(kind); settled = settled.then(() => messages.announce({ row, kind })); return settled; },
});
test.beforeEach(() => {
  clock = Date.parse(at("09:30", "2026-12-21")); G.events.clear(); G.mode = null; G.asked = []; wa.sent = []; wa.answer = null; mails.length = 0; events.length = 0; errors.length = 0;
  Object.assign(T, {
    clinics: [{ id: A, name: "Glow Salon", phone: "+91 40 1234 5678", address: "12 Test Road", status: "active", whatsapp_phone_number_id: "111" }, { id: B, name: "Other", status: "active", whatsapp_phone_number_id: "222" }],
    business_settings: [{ clinic_id: A, timezone: "Asia/Kolkata", main_calendar_id: "main@glow.test", business_type: "salon_spa", booking_url: "https://book.test/glow" }, { clinic_id: B, timezone: "Asia/Kolkata", main_calendar_id: "main@other.test" }],
    business_catalog_items: [{ id: "f0000000-0000-4000-8000-00000000000a", clinic_id: A, item_type: "service", name: "Hair Cut", duration_minutes: 30, is_active: true, price_type: "fixed", price: 500 }],
    team_members: [], team_member_services: [], team_member_time_off: [], appointments: [], booking_messages: [],
  });
});
const book = (hhmm, extra = {}) => svc.book({ clinicId: A, booking: BOOKING, fields: { name: "Asha", phone: "919811122210", mail: "asha@example.test", service: "Hair Cut", booking_time: at(hhmm), ...extra } });
const move = (code, to) => svc.reschedule({ clinicId: A, booking: BOOKING, bookingCode: code, newTime: to, n8nPayload: {} });
const cancel = (code, clinicId = A) => svc.cancel({ clinicId, bookingCode: code, n8nPayload: {} });
const later = (minutes) => { clock += minutes * MIN; };
const row = (id = null) => T.appointments.find((r) => (id ? r.id === id : !r.hold_for));

test("S1 the switch: only 'both' and 'supabase' turn the new way on; anything else is the old way", () => {
  assert.deepStrictEqual(["", undefined, "sheet", "suparbase", "true"].map((v) => bookingStore({ BOOKING_STORE: v })), Array(5).fill("sheet"));
  assert.deepStrictEqual([" Both ", "supabase"].map((v) => bookingStore({ BOOKING_STORE: v })), ["both", "supabase"]);
});

test("S2 Booking IDs: 4 + 4, no look-alike letters, always a letter and a digit, never the same in 20,000", () => {
  const all = Array.from({ length: 20000 }, newBookingCode);
  assert.ok(all.every((c) => CODE.test(c) && /[A-Z]/.test(c) && /\d/.test(c)));
  assert.strictEqual(new Set(all).size, all.length);
});

test("S3 booking: the ID is made here, Google's event id comes from our record, the customer gets one card and one email", async () => {
  const out = await book("10:00"); await settled;
  assert.strictEqual(out.kind, "booked");
  assert.match(out.result.bookingId, CODE);
  const r = row();
  assert.deepStrictEqual([r.status, r.booking_code, r.calendar_event_id], ["booked", out.result.bookingId, eventIdFor(r.id)]);
  const q = G.asked[0];
  assert.deepStrictEqual([q.action, q.clinicId, q.calendar_id, q.calendars, q.event.id], ["create", A, "main@glow.test", ["main@glow.test"], eventIdFor(r.id)]);
  assert.match(eventIdFor(r.id), /^[0-9a-v]{5,1024}$/); // Google's rule for own event ids
  assert.ok(q.event.description.includes(`Booking ID: ${r.booking_code}`) && q.event.description.includes(`Ref: ${r.id}`));
  assert.strictEqual(wa.sent.length, 1);
  assert.deepStrictEqual([wa.sent[0].to, wa.sent[0].phone_number_id], ["919811122210", "111"]);
  const text = wa.sent[0].message.interactive.body.text;
  assert.ok(text.includes(r.booking_code) && text.includes("Glow Salon") && !text.includes("BOOKING_ID") && !/dental|🦷/i.test(text));
  assert.strictEqual(mails.length, 1);
  assert.ok(mails[0].to === "asha@example.test" && mails[0].html.includes(r.booking_code) && !/dental/i.test(mails[0].html));
  assert.deepStrictEqual(T.booking_messages.map((m) => [m.kind, m.status, m.whatsapp, m.email]), [["booked", "sent", "sent", "sent"]]);
});

test("S4 taken in Google, calendar unreachable, no calendar set: nothing is booked and no message goes out", async () => {
  G.events.set("lunch", { id: "lunch", cal: "main@glow.test", start: iso("10:00"), end: iso("11:00") });
  assert.strictEqual((await book("10:00")).kind, "taken");
  G.events.clear(); G.mode = "off";
  const down = await book("10:00");
  assert.strictEqual(down.kind, "calendar"); assert.match(down.message, /nothing was changed/);
  G.mode = "refused"; assert.strictEqual((await book("10:00")).kind, "calendar");
  G.mode = null; T.business_settings[0].main_calendar_id = null; const before = G.asked.length;
  assert.strictEqual((await book("10:00")).kind, "calendar");
  assert.strictEqual(G.asked.length, before);
  await settled;
  assert.ok(T.appointments.every((r) => r.status === "failed") && !wa.sent.length && !events.length);
  T.business_settings[0].main_calendar_id = "main@glow.test";
  assert.strictEqual((await book("10:00")).kind, "booked"); // the time was free again at once
});

test("S5 a lost answer: the time stays held, two minutes later n8n is asked again; one event, one message", async () => {
  for (const mode of ["lost after", "lost before"]) {
    T.appointments = []; G.events.clear(); wa.sent = []; G.mode = mode;
    const out = await book("10:00");
    assert.strictEqual(out.kind, "confirming");
    assert.strictEqual((await book("10:00", { phone: "919800000009" })).kind, "taken"); // held for Asha
    G.mode = null; later(1); assert.strictEqual((await svc.checkWaiting()).settled, 0);  // too early
    later(2); assert.strictEqual((await svc.checkWaiting()).settled, 1);
    await settled;
    assert.deepStrictEqual([G.events.size, row().status, wa.sent.length], [1, "booked", 1], mode);
    assert.strictEqual((await svc.checkWaiting()).settled, 0);
  }
});

test("S6 asked again but somebody took the time in Google: an admin decides, the customer isn't told 'booked'", async () => {
  G.mode = "lost before"; await book("10:00"); G.mode = null;
  G.events.set("x", { id: "x", cal: "main@glow.test", start: iso("10:00"), end: iso("10:30") });
  later(3); assert.strictEqual((await svc.checkWaiting()).needs_review, 1);
  assert.strictEqual(wa.sent.length, 0);
  assert.deepStrictEqual(await svc.resolve({ clinicId: A, id: row().id, answer: "made" }).then((r) => r.ok), true); await settled;
  assert.deepStrictEqual([row().status, wa.sent.length], ["booked", 1]);
});

test("S7 a booking that was still waiting from before the switch is never sent a second time", async () => {
  T.appointments.push({ id: uid(), clinic_id: A, lane: A, booking_code: null, status: "pending", check_state: "waiting", check_reason: "book", check_attempts: 0, starts_at: iso("10:00"), ends_at: iso("10:30"), sent_to_n8n_at: new Date(clock - 60 * MIN).toISOString(), customer_phone: "919811122210", hold_for: null });
  assert.strictEqual((await svc.checkWaiting()).needs_review, 1);
  assert.strictEqual(G.asked.length, 0);
});

test("S8 moving: Google first, then our record, one message with the new time; the same event stays", async () => {
  const id = (await book("10:00")).result.bookingId; await settled; wa.sent = [];
  assert.strictEqual((await move(id, at("15:00"))).kind, "done"); await settled;
  const r = row(); const e = [...G.events.values()];
  assert.deepStrictEqual([r.starts_at, r.booking_code, e.length, e[0].start, T.appointments.length], [iso("15:00"), id, 1, iso("15:00"), 1]);
  assert.match(wa.sent[0].message.interactive.body.text, /Your new time is set[\s\S]*3:00 PM/);
});

test("S9 moving: refused when taken; a lost answer is settled by asking again; a deleted event is made again", async () => {
  const id = (await book("10:00")).result.bookingId;
  G.events.set("x", { id: "x", cal: "main@glow.test", start: iso("15:00"), end: iso("15:30") });
  assert.deepStrictEqual([(await move(id, at("15:00"))).result.status, row().starts_at], ["slot_taken", iso("10:00")]);
  G.mode = "lost after"; assert.strictEqual((await move(id, at("16:00"))).kind, "confirming"); G.mode = null; await settled; wa.sent = [];
  assert.strictEqual((await move(id, at("17:00"))).kind, "in_progress");
  later(3); assert.strictEqual((await svc.checkWaiting()).settled, 1); await settled;
  assert.deepStrictEqual([row().starts_at, wa.sent.length, T.appointments.length], [iso("16:00"), 1, 1]);
  G.events.delete(row().calendar_event_id); const old = row().calendar_event_id;
  assert.strictEqual((await move(id, at("12:00"))).kind, "done"); await settled;
  assert.ok(G.events.has(row().calendar_event_id) && row().calendar_event_id !== old);
});

test("S10 cancelling: event gone, time free, one message; already gone in Google is fine; calendar down = still booked", async () => {
  const id = (await book("10:00")).result.bookingId; await settled; wa.sent = [];
  G.mode = "off"; const no = await cancel(id);
  assert.deepStrictEqual([no.kind, no.result.status, row().status], ["refused", "failed", "booked"]);
  G.mode = null; assert.strictEqual((await cancel(id, B)).result.status, "not_found"); // another business can't
  assert.strictEqual((await cancel(id)).kind, "done"); await settled;
  assert.deepStrictEqual([row().status, G.events.size, wa.sent.length], ["cancelled", 0, 1]);
  assert.match(wa.sent[0].message.text.body, /Your booking is cancelled[\s\S]*https:\/\/book\.test\/glow\/book/);
  assert.strictEqual((await cancel(id)).result.status, "already_cancelled");
  const two = (await book("10:00")).result.bookingId; G.events.clear();
  assert.strictEqual((await cancel(two)).kind, "done");
});

test("S10b the same visit cancelled five times in one moment: the customer gets one message", async () => {
  const id = (await book("10:00")).result.bookingId; await settled; wa.sent = []; events.length = 0;
  const out = await Promise.all(Array.from({ length: 5 }, () => cancel(id))); await settled;
  assert.ok(out.every((o) => o.kind === "done"), JSON.stringify(out));
  assert.deepStrictEqual([events, wa.sent.length, row().status], [["cancelled"], 1, "cancelled"]);
});

test("S11 a booking from before the ids were saved: its event is found by the record id or the old Booking ID", async () => {
  T.appointments.push({ id: uid(), clinic_id: A, lane: A, booking_code: "DENT-MY6FZDHF-0488-REP8", status: "booked", check_state: "ok", starts_at: iso("10:00"), ends_at: iso("10:30"), duration_minutes: 30, service_name: "Hair Cut", customer_name: "Asha", customer_phone: "919811122210", hold_for: null, calendar_event_id: null });
  G.events.set("old1", { id: "old1", code: "DENT-MY6FZDHF-0488-REP8", cal: "main@glow.test", start: iso("10:00"), end: iso("10:30") });
  assert.strictEqual((await move("DENT-MY6FZDHF-0488-REP8", at("11:00"))).kind, "done");
  assert.deepStrictEqual([G.events.get("old1").start, row().calendar_event_id], [iso("11:00"), "old1"]);
  row().calendar_event_id = null; G.mode = "unreadable";
  assert.strictEqual((await cancel("DENT-MY6FZDHF-0488-REP8")).kind, "confirming"); // can't look = never "cancelled"
});

test("S12 an error only counts as 'certainly nothing happened' when n8n never took the request", () => {
  const e = (x) => n8nService.certainlyNotDone(Object.assign(new Error("x"), x));
  assert.deepStrictEqual([e({ status: 404 }), e({ status: 403 }), e({ cause: { code: "ECONNREFUSED" } })], [true, true, true]);
  assert.deepStrictEqual([e({ status: 500 }), e({ status: 524 }), e({ name: "N8nTimeoutError" }), e({ cause: { code: "ECONNRESET" } }), n8nService.certainlyNotDone(null)], [false, false, false, false, false]);
});

// ── lists ──
const visit = (over) => { const r = { id: uid(), clinic_id: A, lane: over.lane || uid(), booking_code: newBookingCode(), status: "booked", check_state: "ok", service_name: "Hair Cut", services: null, service_id: null, customer_name: "Asha", customer_phone: "919811122210", customer_email: null, hold_for: null, starts_at: iso("10:00"), ends_at: iso("10:30"), created_at: iso("10:00", "2026-12-01"), updated_at: iso("10:00", "2026-12-01"), ...over }; T.appointments.push(r); return r; };
const said = (r, kind, status = "sent") => T.booking_messages.push({ id: uid(), clinic_id: r.clinic_id, appointment_id: r.id, kind, starts_at: r.starts_at, status });

test("S13 the staff app's list has the Sheet's column names, real prices, and nothing of another business", async () => {
  const r = visit({ staff_name: "Rao", duration_minutes: 30 }); said(r, "second_reminder"); said(r, "first_reminder", "failed"); said(r, "moved");
  visit({ clinic_id: B, customer_name: "Secret" }); visit({ status: "failed" }); visit({ status: "pending", check_state: "waiting" });
  const rows = await list.list(A);
  assert.strictEqual(rows.length, 1);
  const { bookingId, date, time, status, reminder_1hr_sent: one, reminder_24hr_sent: day, value, staff_name: who } = rows[0];
  assert.deepStrictEqual([bookingId, date, time, status, one, day, value, who], [r.booking_code, "23/12/2026", "10:00 am", "rescheduled", "yes", "failed", 500, "Rao"]);
  r.starts_at = iso("10:00", "2026-12-24");
  assert.deepStrictEqual((await list.list(A)).map((x) => [x.reminder_1hr_sent, x.status]), [["", "booked"]]); // a new time starts fresh
});

test("S14 finding: by ID or phone, own business only, unconfirmed bookings are not found", async () => {
  const r = visit({}); visit({ status: "pending", booking_code: "PPPP-2222", check_state: "waiting" });
  assert.strictEqual((await list.find(A, { code: r.booking_code.toLowerCase() })).phone, "919811122210");
  assert.strictEqual((await list.find(B, { code: r.booking_code })).status, "not_found");
  assert.strictEqual((await list.find(A, { code: "PPPP-2222" })).status, "not_found");
  assert.strictEqual((await list.find(A, { phone: "98111 22210" })).bookingId, r.booking_code);
  visit({ status: "cancelled" });
  assert.strictEqual(JSON.parse((await list.find(A, { phone: "9811122210" })).bookings).length, 2);
  assert.strictEqual((await list.find(A, { phone: "210" })).status, "not_found"); // too short to be a phone number
});

test("S15 a visit's value: by id, by name, several services, lowest of a range, none for 'after consultation'", () => {
  const v = valueWith([{ id: "a", name: "Cut", price_type: "fixed", price: 500 }, { id: "b", name: "Colour", price_type: "range", price_min: 2000 }, { id: "c", name: "Bridal", price_type: "quote", price: null }]);
  assert.strictEqual(v({ services: [{ id: "a" }, { id: "b" }] }), 2500);
  assert.strictEqual(v({ service_name: "cut + colour" }), 2500);
  assert.strictEqual(v({ service_id: "A" }), 500);
  assert.strictEqual(v({ service_name: "Bridal" }), null);
  assert.strictEqual(v({ service_name: "Cut + Bridal" }), 500);
  assert.strictEqual(v({ service_name: "Something else" }), null);
  assert.deepStrictEqual(v.parts({ service_name: "Cut + Bridal + Colour" }), [500, null, 2000]); // per service, for the Insights page
});

test("S16 won back: missed + asked to book again + came later = one visit each, same phone only", () => {
  const r = (id, day, status, phone = "9811122210") => ({ id, status, starts_at: `2026-12-${day}T05:00:00Z`, customer_phone: phone });
  const ids = (rows, asked = () => true) => [...recoveredIds(rows, asked)];
  assert.deepStrictEqual(ids([r("m1", "01", "not_attended"), r("m2", "05", "cancelled"), r("v", "09", "attended", "+91 98111 22210")]), ["m2"]);
  assert.deepStrictEqual(ids([r("m1", "01", "not_attended"), r("v", "09", "attended")], () => false), []);
  assert.deepStrictEqual(ids([r("v", "01", "attended"), r("m1", "09", "not_attended")]), []);
  assert.deepStrictEqual(ids([r("m1", "01", "not_attended"), r("v", "09", "attended", "9800000009")]), []);
});

test("S17 attendance is kept here only; a cancelled booking can't be marked", async () => {
  const r = visit({});
  assert.strictEqual((await svc.markAttendance({ clinicId: A, bookingCode: r.booking_code, action: "attended" })).status, "attended");
  assert.strictEqual(await svc.markAttendance({ clinicId: B, bookingCode: r.booking_code, action: "attended" }), null);
  const c = visit({ status: "cancelled" });
  assert.strictEqual(await svc.markAttendance({ clinicId: A, bookingCode: c.booking_code, action: "attended" }), null);
  assert.deepStrictEqual(events, ["attended"]);
});

// ── the clock ──
const kinds = () => T.booking_messages.map((m) => m.kind);
const fresh = (over = {}) => createVisitMessageService({ db, n8n, sendEmail: async (m) => { mails.push(m); }, isNew: () => true, now: () => new Date(clock), log: quiet, ...over });

test("S18 reminders: on time, once each, with two servers and restarts, and again after a move", async () => {
  clock = Date.parse(at("09:55", "2026-12-22")); const r = visit({}); const one = fresh(); const two = fresh();
  await one.sendDue(); assert.strictEqual(wa.sent.length, 0);         // 24 h and 5 minutes before: not yet
  later(6); await Promise.all([one.sendDue(), two.sendDue()]); later(5); await one.sendDue(); await fresh().sendDue();
  assert.deepStrictEqual([wa.sent.length, kinds(), errors.length], [1, ["first_reminder"], 0]); // "somebody else sends it" is not an error
  assert.match(wa.sent[0].message.text.body, /your appointment at Glow Salon is tomorrow at 10:00 AM/);
  clock = Date.parse(at("09:02")); await one.sendDue(); await two.sendDue();
  assert.deepStrictEqual([wa.sent.length, kinds()], [2, ["first_reminder", "second_reminder"]]);
  r.starts_at = iso("10:00", "2026-12-24"); r.ends_at = iso("10:30", "2026-12-24"); clock = Date.parse(at("10:01")); await one.sendDue();
  assert.strictEqual(kinds().filter((k) => k === "first_reminder").length, 2);
});

test("S19 no reminder right after booking, for other states, or while a change is being confirmed", async () => {
  clock = Date.parse(at("09:05")); const now = new Date(clock).toISOString();
  visit({ updated_at: now }); visit({ status: "cancelled", updated_at: now }); visit({ status: "attended" }); visit({ check_state: "waiting" });
  await fresh().sendDue();
  assert.strictEqual(wa.sent.length, 0);
  later(31); await fresh().sendDue();
  assert.deepStrictEqual(kinds(), ["second_reminder"]);
});

test("S20 'book again?': an hour after a cancel, never when the customer already has a later visit", async () => {
  clock = Date.parse(at("12:00")); const c = visit({ status: "cancelled", updated_at: new Date(clock).toISOString(), starts_at: iso("10:00", "2026-12-26") });
  visit({ status: "not_attended", customer_phone: "919800000009" }); visit({ customer_phone: "919800000009", starts_at: iso("10:00", "2026-12-30") });
  await fresh().sendDue(); assert.strictEqual(wa.sent.length, 0);
  later(61); await fresh().sendDue();
  assert.deepStrictEqual(T.booking_messages.map((m) => [m.kind, m.appointment_id]), [["no_show", c.id]]);
  assert.match(wa.sent[0].message.text.body, /Would you like to book again\?/);
});

test("S21 n8n switched off: the reminder is tried again; a refused or unsure one never is", async () => {
  clock = Date.parse(at("09:05")); visit({}); const s = fresh();
  wa.answer = "off"; await s.sendDue(); assert.strictEqual(T.booking_messages.length, 0);
  wa.answer = { status: "refused", code: 131047 }; await s.sendDue(); wa.answer = null; await s.sendDue();
  assert.deepStrictEqual(T.booking_messages.map((m) => [m.status, m.whatsapp, m.error_code]), [["failed", "refused", 131047]]);
  T.booking_messages = []; wa.answer = "lost"; await s.sendDue(); wa.answer = null; await s.sendDue();
  assert.deepStrictEqual(T.booking_messages.map((m) => m.whatsapp), ["unsure"]);
});

test("S22 each business gets its own name and number; a paused business and the old way send nothing", async () => {
  clock = Date.parse(at("09:05")); visit({}); visit({ clinic_id: B, customer_phone: "919800000001" });
  assert.strictEqual((await fresh({ isNew: () => false }).sendDue()).sent, 0);
  T.clinics[1].status = "suspended"; await fresh().sendDue();
  assert.deepStrictEqual(wa.sent.map((m) => [m.clinicId, m.phone_number_id]), [[A, "111"]]);
  T.clinics[1].status = "active"; await fresh().sendDue();
  assert.deepStrictEqual([wa.sent[1].clinicId, wa.sent[1].phone_number_id, wa.sent[1].message.text.body.includes("Glow")], [B, "222", false]);
});

test("S23 the spare Sheet copy: only with 'both', only the Sheet's own business, in order, never breaks anything", async () => {
  const written = []; let mode = "both"; let fail = false; const r = visit({}); const other = visit({ clinic_id: B });
  const s = createSheetCopyService({ db, list, store: () => mode, sheetClinic: () => A, log: quiet, n8n: { copyToSheet: async (x) => { await new Promise((ok) => setTimeout(ok, written.length ? 0 : 20)); if (fail) throw new Error("x"); written.push([x.bookingId, x.status, x.eventId !== undefined]); } } });
  const first = s.copy(A, r.id); await new Promise((ok) => setTimeout(ok, 5)); r.status = "cancelled"; await s.copy(A, r.id); await first;
  assert.deepStrictEqual(written, [[r.booking_code, "booked", true], [r.booking_code, "cancelled", true]]);
  assert.strictEqual(await s.copy(B, other.id), false);
  mode = "supabase"; assert.strictEqual(await s.copy(A, r.id), false);
  mode = "both"; fail = true; assert.strictEqual(await s.copy(A, r.id), false);
  assert.strictEqual(written.length, 2);
});

test("S24 the old n8n timers get nothing to send once Replyo's own clock does it", async () => {
  process.env.BOOKING_STORE = "both";
  try {
    const { reminderPlan } = require("../src/controllers/reminderController");
    const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await reminderPlan({ body: { clinic_id: A, job: "reminder", rows: [{ bookingId: "X", booking_datetime: iso("10:00") }] } }, res);
    assert.deepStrictEqual([res.code, res.body.data.send, res.body.data.skipped], [200, [], { sent_by_replyo: 1 }]);
  } finally { delete process.env.BOOKING_STORE; }
});

test("S25 a Booking ID typed without the dash or in small letters is still found; old IDs stay as they are", () => {
  for (const t of ["k7m4-q2xp", " K7M4 Q2XP ", "k7m4q2xp", "K7M4\u2013Q2XP", "K7M4 - Q2XP"]) assert.equal(cleanBookingCode(t), "K7M4-Q2XP");
  assert.equal(cleanBookingCode("dent-lx2abc-9f3"), "DENT-LX2ABC-9F3"); assert.equal(cleanBookingCode("K7M4-Q2XPZ"), "K7M4-Q2XPZ"); assert.equal(cleanBookingCode(null), "");
});

test("S26 a rush: someone else's event reaches the main calendar after our list was made: asked again, a free person isn't refused", async () => {
  const [ANU, RAVI] = [uid(), uid()];
  const person = (id, display_name, calendar_id) => ({ id, clinic_id: A, display_name, is_active: true, bookable: true, all_services: true, weekly_hours: null, calendar_id, sort_order: 1, created_at: iso("09:00") });
  T.team_members.push(person(ANU, "Anu", "anu@glow.test"), person(RAVI, "Ravi", null));
  const code = (await book("11:00", { team_member_id: ANU, person: ANU })).appointment.booking_code; await settled; G.asked = [];
  // While n8n is busy with Anu's move, Ravi gets a booking at the same time (his event is in the main calendar).
  const real = n8n.calendarEvent; let first = true;
  const rush = (what) => { n8n.calendarEvent = async (b, c) => { if (first) { first = false; what(); } return real(b, c); }; };
  const ravis = uid();
  rush(() => {
    T.appointments.push({ id: ravis, clinic_id: A, lane: RAVI, team_member_id: RAVI, staff_name: "Ravi", service_name: "Hair Cut", starts_at: iso("15:00"), ends_at: iso("15:30"), status: "pending", check_state: "waiting", hold_for: null, booking_code: null, calendar_event_id: null });
    G.events.set(ravis, { id: ravis, cal: "main@glow.test", start: iso("15:00"), end: iso("15:30") });
  });
  assert.strictEqual((await move(code, at("15:00"))).result.status, "rescheduled");
  assert.strictEqual(G.asked.length, 2); // refused once, asked again with Ravi's booking on the list
  // A private event is not a booking: still refused, and asked only once.
  G.asked = []; first = true; rush(() => G.events.set("private", { id: "private", cal: "main@glow.test", start: iso("16:00"), end: iso("17:00") }));
  assert.strictEqual((await move(code, at("16:00"))).result.status, "slot_taken");
  assert.strictEqual(G.asked.length, 1);
  n8n.calendarEvent = real; await settled;
});
