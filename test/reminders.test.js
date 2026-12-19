"use strict";
/**
 * ============================================================
 * FILE: test/reminders.test.js
 * PURPOSE: Tests for Settings "Batch D": reminders, review requests and no-show follow-ups per
 * business (src/services/reminderService.js, src/controllers/reminderController.js, the
 * /api/internal/reminders wiring in src/index.js, and the Settings save of the 6 new fields).
 *
 * WHY THIS FILE EXISTS:
 * These messages go to real customers from a timer, with nobody watching. The tests prove that
 * each business's own choices decide the timing, that a row is never messaged twice, that a
 * switched-off message is never sent, that one business never gets another's texts or links,
 * and that nothing is sent when the business is unknown, paused or not set up.
 *
 * HOW IT CONNECTS:
 * Uses a FAKE in-memory database (no network, no Supabase): it proves the code, not the live
 * table's own checks (the SQL checks are tested separately on local Postgres).
 * Run: node --test test/reminders.test.js
 * ============================================================
 */
process.env.N8N_INTERNAL_API_KEY = process.env.N8N_INTERNAL_API_KEY || "test-internal-key-1234567890";

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const fs = require("node:fs");

const CLINIC_A = "11111111-1111-4111-8111-111111111111";
const CLINIC_B = "22222222-2222-4222-8222-222222222222";
const CLINIC_S = "33333333-3333-4333-8333-333333333333"; // suspended
const CLINIC_N = "44444444-4444-4444-8444-444444444444"; // no settings row

// 2026-12-19 10:30 in India (UTC+05:30).
const NOW = new Date("2026-12-19T05:00:00Z");
const inMin = (m) => new Date(NOW.getTime() + m * 60000).toISOString().replace("Z", "+00:00");
const ist = (ymdhm) => `${ymdhm}:00+05:30`;

const settingsA = {
  clinic_id: CLINIC_A, timezone: "Asia/Kolkata", business_type: "dental_clinic", tone: "friendly",
  booking_url: "https://smile.example.app", review_url: "https://g.page/r/smile/review",
  reminder_first_minutes: 1440, reminder_second_minutes: 60, review_request_on: true, review_delay_hours: 1,
  no_show_followup_on: true, no_show_include_cancelled: true,
};
const settingsB = {
  ...settingsA, clinic_id: CLINIC_B, business_type: "salon_spa", tone: "formal",
  booking_url: "https://glow.example.app", review_url: "https://g.page/r/glow/review",
};

const db = {
  tables: {},
  queries: [],
  reset() {
    this.tables = {
      clinics: [
        { id: CLINIC_A, name: "Smile Dental", phone: "+91 98765 43210", status: "active" },
        { id: CLINIC_B, name: "Glow Salon", phone: null, status: "active" },
        { id: CLINIC_S, name: "Paused", phone: null, status: "suspended" },
        { id: CLINIC_N, name: "New", phone: null, status: "active" },
      ],
      business_settings: [{ ...settingsA }, { ...settingsB }, { ...settingsA, clinic_id: CLINIC_S }],
    };
    this.queries = [];
  },
  from(table) {
    const q = { table, filters: [] };
    db.queries.push(q);
    const chain = {
      select(cols) { q.columns = cols; return chain; },
      eq(col, val) { q.filters.push([col, val]); return chain; },
      async maybeSingle() {
        const rows = (db.tables[table] || []).filter((r) => q.filters.every(([c, v]) => String(r[c]).toLowerCase() === String(v).toLowerCase()));
        if (!rows[0]) return { data: null, error: null };
        const out = {};
        for (const c of q.columns.split(",").map((x) => x.trim())) out[c] = rows[0][c];
        return { data: out, error: null };
      },
    };
    return chain;
  },
};
const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };

const svc = require("../src/services/reminderService");
const settingsSvc = require("../src/services/businessSettingsService");
const ctl = require("../src/controllers/reminderController");

const row = (over = {}) => ({
  bookingId: "BK-1", name: "Asha", phone: "919876543210", email: "asha@example.com", date: "20 Dec", time: "10:30",
  service: "Cleaning", status: "confirmed", booking_datetime: inMin(1440), reminder_24hr_sent: "", reminder_1hr_sent: "",
  review_sent: "", no_show_sent: "", row_number: 2, ...over,
});
const plan = (job, rows, over = {}) => svc.planMessages({
  job, rows, now: NOW,
  clinic: over.clinic || { name: "Smile Dental", phone: "+91 98765 43210" },
  settings: { ...settingsA, ...(over.settings || {}) },
});

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const call = async (body) => { const res = fakeRes(); await ctl.reminderPlan({ body }, res); return res; };

test.beforeEach(() => db.reset());

// ── settings ──

test("R1 settings save: choices, both reminder times together, order, switches must be true/false", () => {
  assert.deepStrictEqual(svc.checkReminderUpdates({ reminder_first_minutes: 120, reminder_second_minutes: 0, review_request_on: false, review_delay_hours: 24, no_show_followup_on: true, no_show_include_cancelled: false }).updates,
    { reminder_first_minutes: 120, reminder_second_minutes: 0, review_request_on: false, review_delay_hours: 24, no_show_followup_on: true, no_show_include_cancelled: false });
  assert.deepStrictEqual(svc.checkReminderUpdates({ reminder_first_minutes: 0, reminder_second_minutes: 0 }).updates, { reminder_first_minutes: 0, reminder_second_minutes: 0 });
  assert.deepStrictEqual(svc.checkReminderUpdates({ greeting: "x" }), {});
  for (const bad of [
    { reminder_first_minutes: 1440 }, { reminder_second_minutes: 60 },
    { reminder_first_minutes: 30, reminder_second_minutes: 0 }, { reminder_first_minutes: 1440, reminder_second_minutes: 1440 },
    { reminder_first_minutes: 60, reminder_second_minutes: 60 }, { reminder_first_minutes: 60, reminder_second_minutes: 120 },
    { reminder_first_minutes: "1440", reminder_second_minutes: 60 }, { review_request_on: "yes" }, { no_show_followup_on: 1 },
    { no_show_include_cancelled: null }, { review_delay_hours: 5 }, { review_delay_hours: "1" },
  ]) assert.ok(svc.checkReminderUpdates(bad).error, JSON.stringify(bad));
  // Wired into the normal Settings save, which still ignores clinic_id in the body.
  const ok = settingsSvc.buildSettingsUpdates({ review_request_on: false, clinic_id: CLINIC_B });
  assert.deepStrictEqual(ok.updates, { review_request_on: false });
  assert.strictEqual(settingsSvc.buildSettingsUpdates({ reminder_first_minutes: 1440 }).status, 400);
  // The app sees the defaults before anything is saved, and WhatsApp/booking selects stay unchanged.
  assert.strictEqual(settingsSvc.toPublicSettings(null).reminder_first_minutes, 1440);
  assert.ok(!settingsSvc.SETTINGS_COLUMNS.includes("reminder_"), "booking + WhatsApp must not need the Batch D columns");
  assert.ok(settingsSvc.ALL_SETTINGS_COLUMNS.includes("no_show_include_cancelled"));
});

test("R2 strange saved values fall back safely and a broken order keeps only the nearer reminder", () => {
  assert.deepStrictEqual(svc.reminderRules({}), { first: 1440, second: 60, reviewOn: true, reviewDelay: 1, noShowOn: true, noShowCancelled: true });
  const odd = svc.reminderRules({ reminder_first_minutes: 7, reminder_second_minutes: 999, review_request_on: "true", review_delay_hours: 0, no_show_followup_on: null });
  assert.deepStrictEqual(odd, { first: 1440, second: 60, reviewOn: false, reviewDelay: 1, noShowOn: false, noShowCancelled: true });
  assert.deepStrictEqual([svc.reminderRules({ reminder_first_minutes: 60, reminder_second_minutes: 120 }).first, svc.reminderRules({ reminder_first_minutes: 60, reminder_second_minutes: 120 }).second], [0, 120]);
});

// ── reminders ──

test("R3 reminder windows: 24h and 1h by default, each row at most one message per run", () => {
  const rows = [
    row({ bookingId: "A", booking_datetime: inMin(1440) }), // first due
    row({ bookingId: "B", booking_datetime: inMin(1470) }), // edge: 30 min early still due
    row({ bookingId: "C", booking_datetime: inMin(1471) }), // too early
    row({ bookingId: "D", booking_datetime: inMin(1380) }), // edge: 60 min late = no longer
    row({ bookingId: "E", booking_datetime: inMin(1381) }), // catch-up after a missed run
    row({ bookingId: "F", booking_datetime: inMin(60) }), // second due
    row({ bookingId: "G", booking_datetime: inMin(16) }), // second, nearly the time
    row({ bookingId: "H", booking_datetime: inMin(15) }), // too close to bother
    row({ bookingId: "I", booking_datetime: inMin(300) }), // between: nothing
    row({ bookingId: "J", booking_datetime: inMin(-5) }), // past
  ];
  const { send, skipped } = plan("reminder", rows);
  assert.deepStrictEqual(send.map((s) => `${s.bookingId}:${s.reminder_type}`), ["A:24hr", "B:24hr", "E:24hr", "F:1hr", "G:1hr"]);
  assert.deepStrictEqual(skipped, { not_due: 4, past: 1 });
});

test("R4 reminders: sent or failed flags, statuses, bad rows and duplicate ids are never messaged", () => {
  const rows = [
    row({ bookingId: "A", reminder_24hr_sent: "yes" }), row({ bookingId: "B", reminder_24hr_sent: " Yes " }),
    row({ bookingId: "C", reminder_24hr_sent: "failed" }), row({ bookingId: "D", reminder_24hr_sent: "no" }), // reschedule resets to 'no'
    row({ bookingId: "E", booking_datetime: inMin(60), reminder_1hr_sent: "yes", reminder_24hr_sent: "" }), // 1h done: no 24h text an hour before
    row({ bookingId: "F", status: "Cancelled" }), row({ bookingId: "G", status: "not_attended" }), row({ bookingId: "H", status: "attended" }),
    row({ bookingId: "I", phone: "" }), row({ bookingId: "J", phone: "12" }), row({ bookingId: "" }),
    row({ bookingId: "K", booking_datetime: "2026-12-20 10:30" }), row({ bookingId: "L", booking_datetime: "tomorrow" }),
    row({ bookingId: "D" }), null, "x", [],
  ];
  const { send, skipped } = plan("reminder", rows);
  assert.deepStrictEqual(send.map((s) => s.bookingId), ["D"]);
  assert.deepStrictEqual(skipped, { already_sent: 4, status: 3, missing_phone_or_id: 6, bad_time: 2, duplicate_booking_id: 1 });
});

test("R5 each business's own timing: 2h only, 30 min only, both off", () => {
  const rows = [row({ bookingId: "A", booking_datetime: inMin(120) }), row({ bookingId: "B", booking_datetime: inMin(30) }), row({ bookingId: "C", booking_datetime: inMin(1440) })];
  const twoHours = plan("reminder", rows, { settings: { reminder_first_minutes: 120, reminder_second_minutes: 0 } });
  assert.deepStrictEqual(twoHours.send.map((s) => `${s.bookingId}:${s.reminder_type}`), ["A:24hr"]);
  const halfHour = plan("reminder", rows, { settings: { reminder_first_minutes: 0, reminder_second_minutes: 30 } });
  assert.deepStrictEqual(halfHour.send.map((s) => `${s.bookingId}:${s.reminder_type}`), ["B:1hr"]);
  const off = plan("reminder", rows, { settings: { reminder_first_minutes: 0, reminder_second_minutes: 0 } });
  assert.deepStrictEqual(off, { send: [], skipped: { switched_off: 3 } });
  // 1 hour + 30 min: the two windows never overlap, so each is reachable on its own run.
  const close = { settings: { reminder_first_minutes: 60, reminder_second_minutes: 30 } };
  assert.strictEqual(plan("reminder", [row({ booking_datetime: inMin(75) })], close).send[0].reminder_type, "24hr");
  assert.strictEqual(plan("reminder", [row({ booking_datetime: inMin(45) })], close).send[0].reminder_type, "1hr");
});

test("R6 reminder text: business name, real day and time in its time zone, reschedule link, safe email", () => {
  const tomorrow = plan("reminder", [row({ booking_datetime: ist("2026-12-20T10:30"), name: "<b>Asha</b>", service: "Root canal" })]).send[0];
  assert.match(tomorrow.message, /^⏰ Reminder: your appointment at Smile Dental is tomorrow at 10:30 AM\./);
  assert.match(tomorrow.message, /🦷 Service: Root canal\n📅 Date: Sun 20 Dec\n⏰ Time: 10:30 AM\n🆔 Booking ID: BK-1/);
  assert.match(tomorrow.message, /Need to change it\? https:\/\/smile\.example\.app\/\?action=reschedule/);
  assert.match(tomorrow.message, /See you soon! 😊\nSmile Dental$/);
  assert.ok(!/Dental Clinic Team/.test(tomorrow.message));
  assert.strictEqual(tomorrow.email_subject, "Appointment reminder: tomorrow at 10:30 AM - Smile Dental");
  assert.match(tomorrow.email_html, /Dear &lt;b&gt;Asha&lt;\/b&gt;,/);
  assert.ok(!tomorrow.email_html.includes("<b>Asha"));
  assert.deepStrictEqual([tomorrow.phone, tomorrow.email, tomorrow.row_number, tomorrow.status], ["919876543210", "asha@example.com", 2, "confirmed"]);
  assert.strictEqual(tomorrow.flags, undefined);
  const today = plan("reminder", [row({ booking_datetime: ist("2026-12-19T11:30") })]).send[0];
  assert.match(today.message, /is today at 11:30 AM\./);
  // Just after midnight in India it is still "tomorrow" for a visit the next day (not UTC's date).
  const late = svc.planMessages({ job: "reminder", now: new Date("2026-12-19T18:45:00Z"), clinic: { name: "S" }, settings: settingsA, rows: [row({ booking_datetime: ist("2026-12-21T00:30") })] }).send[0];
  assert.match(late.message, /is tomorrow at 12:30 AM\./);
  // A cell with line breaks or a bad email can't add lines or a recipient.
  const odd = plan("reminder", [row({ name: "A\nB", service: "X\r\nFake line", email: "a@b.com, evil@x.com" })]).send[0];
  assert.match(odd.message, /Service: X Fake line\n/);
  assert.strictEqual(odd.email, "");
});

test("R7 formal tone has no emoji; no booking link falls back to the phone, else no line", () => {
  const formal = plan("reminder", [row()], { settings: { tone: "formal", business_type: "salon_spa", booking_url: null } }).send[0];
  assert.ok(!/[⏰🦷📅🆔😊📋]/u.test(formal.message), formal.message);
  assert.match(formal.message, /Need to change it\? Call us on \+91 98765 43210\./);
  assert.match(formal.message, /Kind regards,\nSmile Dental$/);
  const none = plan("reminder", [row()], { settings: { booking_url: null }, clinic: { name: "Smile Dental", phone: null } }).send[0];
  assert.ok(!/Need to change it/.test(none.message));
});

// ── review requests ──

test("R8 review: only after Attended, after the delay, within 3 days, once, and only with a real link", () => {
  const rows = [
    row({ bookingId: "A", status: "attended", booking_datetime: inMin(-60) }),
    row({ bookingId: "B", status: "Attended", booking_datetime: inMin(-59) }), // not yet
    row({ bookingId: "C", status: "attended", booking_datetime: inMin(-60 * 73) }), // exactly 1h + 72h
    row({ bookingId: "D", status: "attended", booking_datetime: inMin(-60 * 74) }), // too old
    row({ bookingId: "E", status: "attended", booking_datetime: inMin(-120), review_sent: "Yes" }),
    row({ bookingId: "F", status: "attended", booking_datetime: inMin(-120), review_sent: "failed" }),
    row({ bookingId: "G", status: "confirmed", booking_datetime: inMin(-120) }),
  ];
  const { send, skipped } = plan("review", rows);
  assert.deepStrictEqual(send.map((s) => s.bookingId), ["A", "C"]);
  assert.deepStrictEqual(skipped, { not_due: 1, too_old: 1, already_sent: 2, status: 1 });
  assert.match(send[0].message, /Thank you for visiting Smile Dental for your \*Cleaning\* appointment\./);
  assert.match(send[0].message, /\nhttps:\/\/g\.page\/r\/smile\/review\n/);
  assert.ok(!/DUMMY|Dental Clinic Team/.test(send[0].message));
  assert.strictEqual(send[0].reminder_type, "review");
  assert.deepStrictEqual(plan("review", rows, { settings: { review_request_on: false } }), { send: [], skipped: { switched_off: 7 } });
  assert.deepStrictEqual(plan("review", rows, { settings: { review_url: null } }), { send: [], skipped: { no_review_link: 7 } });
  assert.deepStrictEqual(plan("review", rows, { settings: { review_url: "http://g.page/x" } }).send, []);
  assert.deepStrictEqual(plan("review", rows, { settings: { review_delay_hours: 24 } }).send.map((s) => s.bookingId), ["C", "D"]); // 24h + 72h window
});

// ── no-show follow-up ──

test("R9 no-show: missed visits, cancelled only when chosen, within 7 days, once, with the book link", () => {
  const rows = [
    row({ bookingId: "A", status: "not_attended", booking_datetime: inMin(-120) }),
    row({ bookingId: "B", status: "cancelled", booking_datetime: inMin(2000) }), // cancelled a future visit
    row({ bookingId: "C", status: "not_attended", booking_datetime: inMin(-60 * 24 * 8) }), // too old
    row({ bookingId: "D", status: "not_attended", booking_datetime: inMin(-120), no_show_sent: "Yes" }),
    row({ bookingId: "E", status: "attended", booking_datetime: inMin(-120) }),
  ];
  const all = plan("no_show", rows);
  assert.deepStrictEqual(all.send.map((s) => s.bookingId), ["A", "B"]);
  assert.deepStrictEqual(all.skipped, { too_old: 1, already_sent: 1, status: 1 });
  assert.match(all.send[0].message, /appointment on Sat 19 Dec at 8:30 AM was missed\./);
  assert.match(all.send[1].message, /was cancelled\./);
  assert.match(all.send[0].message, /https:\/\/smile\.example\.app\/\?action=book/);
  assert.match(all.send[0].message, /\*Smile Dental\*$/);
  assert.deepStrictEqual(plan("no_show", rows, { settings: { no_show_include_cancelled: false } }).send.map((s) => s.bookingId), ["A"]);
  assert.deepStrictEqual(plan("no_show", rows, { settings: { no_show_followup_on: false } }).send, []);
  const noLink = plan("no_show", rows, { settings: { booking_url: null } }).send[0];
  assert.match(noLink.message, /Just reply \*"Book appointment"\* and we'll help you\./);
});

// ── the endpoint ──

test("R10 endpoint: bad input 400; unknown 404; paused 403; not set up 404 (n8n sends nothing)", async () => {
  const rows = [row()];
  for (const body of [{}, { clinic_id: "x", job: "reminder", rows }, { clinic_id: CLINIC_A, job: "all", rows }, { clinic_id: CLINIC_A, job: "reminder", rows: "x" }, { clinic_id: CLINIC_A, job: "reminder", rows: Array(3001).fill({}) }]) {
    assert.strictEqual((await call(body)).statusCode, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.strictEqual((await call({ clinic_id: "55555555-5555-4555-8555-555555555555", job: "reminder", rows })).statusCode, 404);
  assert.strictEqual((await call({ clinic_id: CLINIC_S, job: "reminder", rows })).statusCode, 403);
  assert.strictEqual((await call({ clinic_id: CLINIC_N, job: "reminder", rows })).statusCode, 404);
});

test("R11 endpoint: each business gets only its own name, links and switches", async () => {
  const rows = [row({ status: "attended", booking_datetime: inMin(-90) })];
  const a = await call({ clinic_id: CLINIC_A.toUpperCase(), job: "review", rows });
  assert.strictEqual(a.statusCode, 200);
  assert.strictEqual(a.body.data.clinic_id, CLINIC_A);
  // NOW is fixed only in unit tests; here the real clock runs, so just check whose texts came back.
  const b = await call({ clinic_id: CLINIC_B, job: "review", rows: [row({ status: "attended", booking_datetime: new Date(Date.now() - 90 * 60000).toISOString() })] });
  assert.strictEqual(b.statusCode, 200);
  assert.strictEqual(b.body.data.send.length, 1);
  assert.match(b.body.data.send[0].message, /Glow Salon/);
  assert.match(b.body.data.send[0].message, /g\.page\/r\/glow\/review/);
  assert.ok(!/Smile|smile/.test(b.body.data.send[0].message));
  db.tables.business_settings.find((s) => s.clinic_id === CLINIC_B).review_request_on = false;
  const off = await call({ clinic_id: CLINIC_B, job: "review", rows: [row({ status: "attended", booking_datetime: new Date(Date.now() - 90 * 60000).toISOString() })] });
  assert.deepStrictEqual(off.body.data.send, []);
  // Only these two tables are read, each filtered by the one business id.
  for (const q of db.queries) assert.deepStrictEqual(q.filters.map(([c]) => c), [q.table === "clinics" ? "id" : "clinic_id"]);
});

test("R12 wiring: the key is checked BEFORE the bigger body limit, and the route needs the key", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "index.js"), "utf8");
  const big = src.indexOf('app.use("/api/internal/reminders", internalAuth, express.json({ limit: "512kb" }))');
  const normal = src.indexOf('app.use(express.json({ limit: "10kb" }))');
  assert.ok(big > 0 && normal > big, "reminder body parser must come first and start with internalAuth");
  assert.ok(src.includes('app.use("/api/internal/reminders", reminderInternalRoutes)'));

  const express = require("express");
  const { internalAuth } = require("../src/middleware/internalAuth");
  const app = express();
  app.use("/api/internal/reminders", internalAuth, express.json({ limit: "512kb" }));
  app.use(express.json({ limit: "10kb" }));
  app.use("/api/internal/reminders", require("../src/routes/reminders"));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}/api/internal/reminders/plan`;
  const bigRows = Array.from({ length: 400 }, (_, i) => row({ bookingId: `BK-${i}`, booking_datetime: new Date(Date.now() + 3 * 86400000).toISOString() }));
  const body = JSON.stringify({ clinic_id: CLINIC_A, job: "reminder", rows: bigRows });
  try {
    assert.ok(body.length > 10 * 1024);
    const noKey = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.strictEqual(noKey.status, 401);
    const wrong = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-replyo-internal-key": "nope" }, body });
    assert.strictEqual(wrong.status, 401);
    const ok = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-replyo-internal-key": process.env.N8N_INTERNAL_API_KEY }, body });
    assert.strictEqual(ok.status, 200);
    const json = await ok.json();
    assert.strictEqual(json.data.rows, 400);
    assert.deepStrictEqual(json.data.send, []);
  } finally {
    server.close();
  }
});
