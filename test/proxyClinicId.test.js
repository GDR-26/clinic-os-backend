"use strict";
/**
 * Tests for Batch 3: every backend -> n8n call carries the trusted clinic_id.
 * Covers src/services/n8nService.js, src/controllers/proxyController.js and
 * src/routes/proxy.js (with the real verifyToken / requirePermission /
 * publicClinic / staffClinic middleware).
 * Run: node --test test/proxyClinicId.test.js
 *
 * IMPORTANT: n8n and Supabase are FAKES here. global fetch is replaced so that
 * calls to the fake n8n address are recorded instead of sent. These tests
 * prove what the backend SENDS. They do NOT prove how the live n8n workflows
 * react; that is checked live after deployment.
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const jwt = require("jsonwebtoken");

// ─────────────────────────────────────────
// Environment (must be set before the modules load)
// ─────────────────────────────────────────
const N8N_BASE = "https://n8n.example.test/webhook";
const EMAIL_URL = "https://n8n.example.test/webhook/send-email";
process.env.N8N_BASE_URL = N8N_BASE;
process.env.N8N_MASTER_API_KEY = "test-master-key-not-real";
process.env.N8N_EMAIL_WEBHOOK_URL = EMAIL_URL;
process.env.N8N_EMAIL_WEBHOOK_TOKEN = "test-email-token-not-real";
process.env.JWT_SECRET = "test-jwt-secret-not-real";

const SMILE = "11111111-1111-4111-8111-111111111111"; // configured clinic
const OTHER = "22222222-2222-4222-8222-222222222222"; // another active clinic
process.env.N8N_CLINIC_ID = SMILE;

const U = {
  adminSmile: { id: "a0000000-0000-4000-8000-000000000001", role: "admin", clinic_id: SMILE },
  doctorSmile: { id: "a0000000-0000-4000-8000-000000000002", role: "doctor", clinic_id: SMILE },
  recepSmile: { id: "a0000000-0000-4000-8000-000000000003", role: "receptionist", clinic_id: SMILE },
  adminOther: { id: "b0000000-0000-4000-8000-000000000001", role: "admin", clinic_id: OTHER },
  recepOther: { id: "b0000000-0000-4000-8000-000000000002", role: "receptionist", clinic_id: OTHER },
  superAdmin: { id: "c0000000-0000-4000-8000-000000000001", role: "super_admin", clinic_id: null },
};

// ─────────────────────────────────────────
// Fake Supabase (users, clinics, audit_logs)
// ─────────────────────────────────────────
// Open every day 00:00-23:30, no minimum notice, a year ahead: these tests are about clinic_id,
// not booking rules (those are in test/bookingRules.test.js).
const ALL_DAY = [["00:00", "23:30"]];
const OPEN_SETTINGS = {
  timezone: "Asia/Kolkata", slot_step_minutes: 30, min_notice_minutes: 0, max_days_ahead: 365,
  weekly_hours: { mon: ALL_DAY, tue: ALL_DAY, wed: ALL_DAY, thu: ALL_DAY, fri: ALL_DAY, sat: ALL_DAY, sun: ALL_DAY },
};
const futureDay = (n) => new Date(Date.now() + n * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
const D1 = futureDay(3);
const D2 = futureDay(4);
const D3 = futureDay(5);

const db = {
  settings: OPEN_SETTINGS,
  clinics: { [SMILE]: "active", [OTHER]: "active" },
  audit: [],
  from(table) {
    const q = { filters: {} };
    const chain = {
      select() { return chain; },
      eq(col, val) { q.filters[col] = val; return chain; },
      async single() {
        if (table !== "users") return { data: null, error: { code: "PGRST116" } };
        const u = Object.values(U).find((x) => x.id === q.filters.id);
        return u
          ? { data: { ...u, email: `${u.role}@example.test`, status: "active", full_name: u.role }, error: null }
          : { data: null, error: { code: "PGRST116" } };
      },
      gte() { return chain; },
      // Multi-staff Part 2 reads (team, services, booking record): all empty here = shared lane, as before.
      neq() { return chain; },
      in() { return chain; },
      lt() { return chain; },
      gt() { return chain; },
      order() { return chain; },
      limit() { return chain; },
      update() { return chain; },
      delete() { return chain; },
      async maybeSingle() {
        // Settings Batch C: every route that offers or accepts a time reads the business's settings.
        if (table === "business_settings") return { data: db.settings, error: null };
        const status = db.clinics[q.filters.id];
        return { data: status ? { id: q.filters.id, status } : null, error: null };
      },
      then(resolve) { resolve({ data: [], error: null }); },      
      insert(row) {
        if (table === "audit_logs") db.audit.push(row);
        const saved = { id: "00000000-0000-4000-8000-00000000000a", ...row };
        return {
          select: () => ({ single: async () => ({ data: saved, error: null }) }),
          then(resolve) { resolve({ data: null, error: null }); },
        };
      },
    };
    return chain;
  },
};
const supabasePath = path.resolve(__dirname, "../src/config/supabase.js");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };

// ─────────────────────────────────────────
// Fake n8n: intercept fetch to the n8n host only
// ─────────────────────────────────────────
const realFetch = global.fetch;
let n8nCalls = [];
let n8nReply = () => ({ ok: true });
global.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.host !== "n8n.example.test") return realFetch(url, options);
  const call = {
    path: u.pathname.replace("/webhook/", ""),
    method: options.method,
    query: Object.fromEntries(u.searchParams),
    rawQuery: u.search,
    headers: options.headers || {},
    body: options.body ? JSON.parse(options.body) : null,
  };
  n8nCalls.push(call);
  const payload = n8nReply(call);
  return {
    ok: true,
    status: 200,
    async json() { return payload; },
    async text() { return JSON.stringify(payload); },
  };
};

const express = require("express");
const proxyRoutes = require("../src/routes/proxy");
const n8nService = require("../src/services/n8nService");
const emailService = require("../src/services/emailService");

// A booking as the n8n form-find workflow returns it
const BOOKING = {
  bookingId: "DENT-TEST-0001",
  eventId: "evt123",
  phone: "919876543210",
  name: "Test Patient",
  email: "patient@example.test",
  service: "Cleaning",
  date: "2026-12-10",
  time: "10:00",
  status: "confirmed",
};

let base;
let server;
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/proxy", proxyRoutes);
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = `http://127.0.0.1:${server.address().port}/api/proxy`;
});
test.after(() => { server.close(); global.fetch = realFetch; });
test.beforeEach(() => {
  n8nCalls = [];
  db.audit = [];
  db.clinics = { [SMILE]: "active", [OTHER]: "active" };
  db.settings = OPEN_SETTINGS;
  process.env.N8N_CLINIC_ID = SMILE;
  n8nReply = (call) => (call.path === "form-find" ? BOOKING : { ok: true, bookingId: "DENT-NEW-1" });
});

const tokenFor = (user) => jwt.sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: "5m" });
const call = async (method, route, { body, user, query = "" } = {}) => {
  const headers = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${tokenFor(user)}`;
  const res = await realFetch(`${base}${route}${query}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* empty */ }
  return { status: res.status, json };
};

// ─────────────────────────────────────────
// n8nService.callN8n — unit level
// ─────────────────────────────────────────
test("callN8n: POST adds clinic_id to the body and keeps every other field", async () => {
  await n8nService.callN8n("x-post", "POST", { a: 1, nested: { b: 2 }, empty: "" }, {}, SMILE);
  assert.equal(n8nCalls.length, 1);
  assert.deepEqual(n8nCalls[0].body, { a: 1, nested: { b: 2 }, empty: "", clinic_id: SMILE });
  assert.equal(n8nCalls[0].headers["X-API-Key"], process.env.N8N_MASTER_API_KEY);
});

test("callN8n: GET adds clinic_id to the query and keeps other params", async () => {
  await n8nService.callN8n("x-get", "GET", null, { date: "2026-12-10", page: 2, skip: undefined }, SMILE);
  assert.equal(n8nCalls[0].method, "GET");
  assert.equal(n8nCalls[0].body, null);
  assert.deepEqual(n8nCalls[0].query, { date: "2026-12-10", page: "2", clinic_id: SMILE });
});

test("callN8n: trusted clinic overrides any clinic_id / clinicId in caller data", async () => {
  await n8nService.callN8n("x-post", "POST", { clinic_id: OTHER, clinicId: OTHER, keep: "yes" }, {}, SMILE);
  assert.deepEqual(n8nCalls[0].body, { keep: "yes", clinic_id: SMILE });

  await n8nService.callN8n("x-get", "GET", null, { clinic_id: OTHER, clinicId: OTHER, date: "d" }, SMILE);
  assert.deepEqual(n8nCalls[1].query, { date: "d", clinic_id: SMILE });
  assert.equal((n8nCalls[1].rawQuery.match(/clinic/g) || []).length, 1);
});

test("callN8n: clinic ID is normalised to lower case", async () => {
  await n8nService.callN8n("x-post", "POST", {}, {}, `  ${SMILE.toUpperCase()} `);
  assert.equal(n8nCalls[0].body.clinic_id, SMILE);
});

test("callN8n: missing or invalid clinic fails BEFORE contacting n8n", async () => {
  for (const bad of [undefined, null, "", "   ", "smile-dental", 123, {}, [SMILE]]) {
    await assert.rejects(
      n8nService.callN8n("x-post", "POST", { a: 1 }, {}, bad),
      (err) => err instanceof n8nService.N8nClinicContextError,
      JSON.stringify(bad)
    );
  }
  for (const helper of [
    () => n8nService.getAvailableSlots("2026-12-10"),
    () => n8nService.bookAppointment({ name: "x" }),
    () => n8nService.findAppointment("DENT-1", ""),
    () => n8nService.rescheduleAppointment({ bookingId: "x" }),
    () => n8nService.cancelAppointment({ bookingId: "x" }),
  ]) {
    await assert.rejects(helper(), n8nService.N8nClinicContextError);
  }
  assert.equal(n8nCalls.length, 0);
});

// ─────────────────────────────────────────
// Public form routes — clinic is always N8N_CLINIC_ID
// ─────────────────────────────────────────
test("public /slots sends clinic_id = N8N_CLINIC_ID in the query", async () => {
  const r = await call("GET", "/slots", { query: `?date=${D1}&clinicId=${OTHER}&clinic_id=${OTHER}` });
  assert.equal(r.status, 200);
  assert.equal(n8nCalls.length, 1);
  assert.equal(n8nCalls[0].path, "get-slots");
  assert.deepEqual(n8nCalls[0].query, { date: D1, hours: "00:00-23:30", step: "30", tz_offset: "+05:30", duration: "30", clinic_id: SMILE });
});

test("public /book sends clinic_id = N8N_CLINIC_ID, ignores browser clinic_id, keeps fields", async () => {
  const r = await call("POST", "/book", {
    body: { name: "Test", phone: "9876543210", booking_time: `${D1}T10:00:00+05:30`, service: "Cleaning", mail: "t@example.test", clinic_id: OTHER, clinicId: OTHER },
  });
  assert.equal(r.status, 201);
  assert.equal(n8nCalls.length, 1);
  assert.equal(n8nCalls[0].path, "form-book");
  // Multi-staff Part 2 adds the real end time, the person (none here = shared lane) and the record id.
  assert.deepEqual(n8nCalls[0].body, {
    name: "Test", phone: "9876543210", booking_time: `${D1}T10:00:00+05:30`, service: "Cleaning", mail: "t@example.test", clinic_id: SMILE,
    end_time: new Date(Date.parse(`${D1}T10:30:00+05:30`)).toISOString(), duration_minutes: 30, staff_name: "", calendar_id: "", main_calendar: "", ignore: "",
    appointment_id: "00000000-0000-4000-8000-00000000000a",
    confirmation: "", // this test's business has no WhatsApp number, so no message is written
  });
  assert.equal(db.audit[0].clinic_id, SMILE);
});

test("public /find, /reschedule, /cancel: every n8n call carries N8N_CLINIC_ID", async () => {
  // The form sends the eventId it got from /find (existing behaviour: the
  // controller requires it in the body, then replaces it with the verified one)
  const own = { bookingId: BOOKING.bookingId, phone: "9876543210", eventId: "from-browser", clinic_id: OTHER };

  let r = await call("POST", "/find", { body: own });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.bookingId, BOOKING.bookingId);

  r = await call("POST", "/reschedule", { body: { ...own, new_booking_time: `${D2}T10:00:00+05:30` } });
  assert.equal(r.status, 200);

  r = await call("POST", "/cancel", { body: own });
  assert.equal(r.status, 200);

  // find (1) + reschedule lookup & reschedule (2) + cancel lookup & cancel (2)
  assert.deepEqual(n8nCalls.map((c) => c.path), ["form-find", "form-find", "form-reschedule", "form-find", "form-cancel"]);
  for (const c of n8nCalls) assert.equal(c.body.clinic_id, SMILE, c.path);
  // reschedule / cancel still send the verified booking data unchanged
  assert.equal(n8nCalls[2].body.eventId, BOOKING.eventId);
  assert.equal(n8nCalls[4].body.eventId, BOOKING.eventId);
  for (const a of db.audit) assert.equal(a.clinic_id, SMILE);
});

test("public routes: N8N_CLINIC_ID unset -> 503 and n8n is never called", async () => {
  delete process.env.N8N_CLINIC_ID;
  const results = [
    await call("GET", "/slots", { query: `?date=${D1}` }),
    await call("POST", "/book", { body: { name: "T", phone: "9876543210", booking_time: `${D1}T10:00:00+05:30`, service: "C" } }),
    await call("POST", "/find", { body: { bookingId: "DENT-1", phone: "9876543210" } }),
    await call("POST", "/reschedule", { body: { bookingId: "DENT-1", phone: "9876543210", new_booking_time: "x" } }),
    await call("POST", "/cancel", { body: { bookingId: "DENT-1", phone: "9876543210" } }),
  ];
  for (const r of results) assert.equal(r.status, 503);
  assert.equal(n8nCalls.length, 0);
}); 

test("public routes: suspended clinic -> 403 and n8n is never called", async () => {
  db.clinics[SMILE] = "suspended";
  const r = await call("GET", "/slots", { query: `?date=${D1}` });
  assert.equal(r.status, 403);
  const r2 = await call("POST", "/find", { body: { bookingId: "DENT-1", phone: "9876543210" } });
  assert.equal(r2.status, 403);
  assert.equal(n8nCalls.length, 0);
});

// ─────────────────────────────────────────
// Staff routes — clinic comes from the login
// ─────────────────────────────────────────
test("staff /attendance (admin and doctor of Smile Dental) sends clinic_id from the login", async () => {
  for (const user of [U.adminSmile, U.doctorSmile]) {
    n8nCalls = [];
    db.audit = [];
    const r = await call("POST", "/attendance", { user, body: { bookingId: "DENT-1", action: "attended", clinic_id: OTHER } });
    assert.equal(r.status, 200, user.role);
    assert.equal(n8nCalls.length, 1);
    assert.equal(n8nCalls[0].path, "mark-attendance");
    assert.deepEqual(n8nCalls[0].body, { bookingId: "DENT-1", action: "attended", clinic_id: SMILE });
    assert.equal(db.audit[0].clinic_id, SMILE);
  }
});

test("staff /staff-cancel and /staff-reschedule (receptionist of Smile Dental) send clinic_id", async () => {
  let r = await call("POST", "/staff-cancel", {
    user: U.recepSmile,
    body: { bookingId: "DENT-1", eventId: "evt9", name: "N", clinicId: OTHER },
  });
  assert.equal(r.status, 200);
  r = await call("POST", "/staff-reschedule", {
    user: U.recepSmile,
    body: { bookingId: "DENT-1", eventId: "evt9", new_booking_time: `${D3}T10:00:00+05:30`, clinic_id: OTHER },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(n8nCalls.map((c) => c.path), ["form-cancel", "form-reschedule"]);
  for (const c of n8nCalls) assert.equal(c.body.clinic_id, SMILE, c.path);
  assert.equal(n8nCalls[0].body.eventId, "evt9");
  assert.equal(n8nCalls[1].body.new_booking_time, `${D3}T10:00:00+05:30`);
  for (const a of db.audit) assert.equal(a.clinic_id, SMILE);
});

test("staff of another clinic -> 403 on all 3 staff routes; n8n never called", async () => {
  const r1 = await call("POST", "/attendance", { user: U.adminOther, body: { bookingId: "DENT-1", action: "attended" } });
  const r2 = await call("POST", "/staff-cancel", { user: U.recepOther, body: { bookingId: "DENT-1", eventId: "e" } });
  const r3 = await call("POST", "/staff-reschedule", { user: U.recepOther, body: { bookingId: "DENT-1", eventId: "e", new_booking_time: "t" } });
  // Naming Smile Dental in the request does not help
  const r4 = await call("POST", "/attendance", { user: U.adminOther, query: `?clinicId=${SMILE}`, body: { bookingId: "DENT-1", action: "attended", clinic_id: SMILE } });
  for (const r of [r1, r2, r3, r4]) assert.equal(r.status, 403);
  assert.equal(n8nCalls.length, 0);
});

test("staff: suspended clinic -> 403; N8N_CLINIC_ID unset -> 500; n8n never called", async () => {
  db.clinics[SMILE] = "suspended";
  const r1 = await call("POST", "/attendance", { user: U.adminSmile, body: { bookingId: "DENT-1", action: "attended" } });
  assert.equal(r1.status, 403);
  db.clinics[SMILE] = "active";
  delete process.env.N8N_CLINIC_ID;
  const r2 = await call("POST", "/attendance", { user: U.adminSmile, body: { bookingId: "DENT-1", action: "attended" } });
  assert.equal(r2.status, 500);
  assert.equal(n8nCalls.length, 0);
});

test("super admin: no ?clinicId -> 400; ?clinicId=Smile -> allowed; other -> 403", async () => {
  const r1 = await call("POST", "/attendance", { user: U.superAdmin, body: { bookingId: "DENT-1", action: "attended", clinic_id: SMILE } });
  assert.equal(r1.status, 400);
  assert.equal(n8nCalls.length, 0);

  const r2 = await call("POST", "/attendance", { user: U.superAdmin, query: `?clinicId=${OTHER}`, body: { bookingId: "DENT-1", action: "attended" } });
  assert.equal(r2.status, 403);
  assert.equal(n8nCalls.length, 0);

  const r3 = await call("POST", "/attendance", { user: U.superAdmin, query: `?clinicId=${SMILE}`, body: { bookingId: "DENT-1", action: "attended" } });
  assert.equal(r3.status, 200);
  assert.equal(n8nCalls.length, 1);
  assert.equal(n8nCalls[0].body.clinic_id, SMILE);
  assert.equal(db.audit[0].clinic_id, SMILE);
});

test("existing role rules unchanged: doctor cannot staff-cancel (403); no login -> 401", async () => {
  const r1 = await call("POST", "/staff-cancel", { user: U.doctorSmile, body: { bookingId: "DENT-1", eventId: "e" } });
  assert.equal(r1.status, 403);
  const r2 = await call("POST", "/attendance", { body: { bookingId: "DENT-1", action: "attended" } });
  assert.equal(r2.status, 401);
  assert.equal(n8nCalls.length, 0);
});

test("existing validation unchanged: bad attendance action -> 400 before n8n", async () => {
  const r = await call("POST", "/attendance", { user: U.adminSmile, body: { bookingId: "DENT-1", action: "foo" } });
  assert.equal(r.status, 400);
  assert.equal(n8nCalls.length, 0);
});

// ─────────────────────────────────────────
// Unrelated n8n workflows keep working unchanged
// ─────────────────────────────────────────
test("email service (send-email) is unchanged: no clinic_id, own token header", async () => {
  await emailService.sendEmail({ to: "user@example.test", subject: "S", html: "<p>h</p>" });
  assert.equal(n8nCalls.length, 1);
  assert.equal(n8nCalls[0].path, "send-email");
  assert.deepEqual(n8nCalls[0].body, { to: "user@example.test", subject: "S", html: "<p>h</p>" });
  assert.equal(n8nCalls[0].headers["X-Webhook-Token"], process.env.N8N_EMAIL_WEBHOOK_TOKEN);
  assert.equal(n8nCalls[0].headers["X-API-Key"], undefined);
});

// ─────────────────────────────────────────
// Hotfix: a valid Postgres uuid that is not strict RFC 4122 (like the live
// Smile Dental ID) must work end to end.
// ─────────────────────────────────────────
const HANDMADE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

test("hotfix: callN8n accepts a non-RFC uuid-shaped clinic ID", async () => {
  await n8nService.callN8n("x-post", "POST", { a: 1 }, {}, HANDMADE.toUpperCase());
  assert.deepEqual(n8nCalls[0].body, { a: 1, clinic_id: HANDMADE });
});

test("hotfix: /slots and /attendance work when N8N_CLINIC_ID is non-RFC", async () => {
  process.env.N8N_CLINIC_ID = HANDMADE;
  db.clinics[HANDMADE] = "active";
  const prev = U.adminSmile.clinic_id;
  U.adminSmile.clinic_id = HANDMADE;
  try {
    const r1 = await call("GET", "/slots", { query: `?date=${D1}` });
    assert.equal(r1.status, 200);
    const r2 = await call("POST", "/attendance", { user: U.adminSmile, body: { bookingId: "DENT-1", action: "attended" } });
    assert.equal(r2.status, 200);
    assert.deepEqual(n8nCalls.map((c) => c.path), ["get-slots", "mark-attendance"]);
    assert.equal(n8nCalls[0].query.clinic_id, HANDMADE);
    assert.equal(n8nCalls[1].body.clinic_id, HANDMADE);
  } finally {
    U.adminSmile.clinic_id = prev;
  }
});
