"use strict";
/**
 * ============================================================
 * FILE: test/bookingMessage.test.js
 * PURPOSE: Tests for the WhatsApp message after booking or moving a visit (src/services/bookingMessageService.js)
 *          and for how appointmentService hands it to n8n. FAKE database and n8n: nothing is sent.
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const { CODE_PLACE, confirmationCard, createBookingMessageService } = require("../src/services/bookingMessageService");
const { createAppointmentService } = require("../src/services/appointmentService");

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const clinic = { id: A, name: "Smile Dental Clinic", address: "12 Test Road, Hyderabad", phone: "+91 40 1234 5678", whatsapp_phone_number_id: "111" };
const settings = { clinic_id: A, timezone: "Asia/Kolkata", business_type: "dental_clinic", tone: "friendly", maps_url: "https://maps.app.goo.gl/x1" };
const visit = { service_name: "Check-Up", duration_minutes: 30, staff_name: "Dr.Reddy", starts_at: "2026-12-29T04:00:00.000Z" };
const card = (over = {}) => confirmationCard({ clinic: { ...clinic, ...over.clinic }, settings: { ...settings, ...over.settings }, row: { ...visit, ...over.row }, kind: over.kind || "booked", ...(over.code ? { code: over.code } : {}) });
const textOf = (c) => (c.interactive ? c.interactive.body.text : c.text.body);

test("M1 the message: what, who, when in the business's own time, where, phone, Booking ID, one Directions button", () => {
  const c = card();
  assert.strictEqual(textOf(c), ["✅ *You're booked*", "", "🦷 For: *Check-Up* (30 min)", "👤 With: Dr.Reddy", "📅 When: *Tue 29 Dec, 9:30 AM*",
    "📍 Where: Smile Dental Clinic, 12 Test Road, Hyderabad", "📞 Call: +91 40 1234 5678", "", `🆔 Booking ID: ${CODE_PLACE}`,
    "You need it to change or cancel. To copy it, press and hold the next message."].join("\n"));
  assert.deepStrictEqual(c.interactive.action, { name: "cta_url", parameters: { display_text: "Directions", url: "https://maps.app.goo.gl/x1" } });
  assert.ok(!/book (a |an)?(new|another)/i.test(textOf(c)));
  assert.match(textOf(card({ settings: { timezone: "Asia/Dubai" } })), /When: \*Tue 29 Dec, 8:00 AM\*/);
});

test("M2 moved visit, formal tone, another kind of business, long visits", () => {
  const moved = textOf(card({ kind: "moved", code: "DENT-7" }));
  assert.ok(moved.startsWith("✅ *Your new time is set*") && moved.includes("Booking ID: DENT-7") && !moved.includes(CODE_PLACE));
  assert.match(textOf(card({ settings: { tone: "formal" } })), /^\*You're booked\*\n\nFor: \*Check-Up\*/);
  const salon = textOf(card({ settings: { business_type: "salon_spa" }, row: { service_name: "Hair cut and Beard", duration_minutes: 90 } }));
  assert.ok(salon.includes("📋 For: *Hair cut and Beard* (1 hr 30 min)") && !/dental|🦷/i.test(salon.replace("Smile Dental Clinic", "")));
});

test("M3 missing details leave no empty lines; no map and no address = a plain text without a button", () => {
  const search = card({ settings: { maps_url: null } });
  assert.strictEqual(search.interactive.action.parameters.url, "https://www.google.com/maps/search/?api=1&query=Smile%20Dental%20Clinic%2C%2012%20Test%20Road%2C%20Hyderabad");
  const bare = card({ clinic: { address: null, phone: null }, settings: { maps_url: "javascript:alert(1)" }, row: { staff_name: null } });
  assert.strictEqual(bare.type, "text");
  assert.ok(!/With:|Call:|null|undefined|alert/.test(textOf(bare)));
  assert.match(textOf(card({ clinic: { phone: null }, settings: { handover_phone: "+91 90000 00000" } })), /Call: \+91 90000 00000/);
});

test("M4 odd texts can't break the format, and the longest message fits WhatsApp's limit", () => {
  const odd = textOf(card({ row: { service_name: "Clean*ing_\n\nBooking", staff_name: "`Dr`\r\nX" } }));
  assert.ok(odd.includes("For: *Clean ing Booking*") && odd.includes("With: Dr X"));
  const long = "x".repeat(900);
  assert.ok(textOf(card({ clinic: { name: long, address: long, phone: long }, row: { service_name: long, staff_name: long } })).length <= 1024);
});

const fakeDb = (tables, asked = []) => ({ from: (name) => {
  const q = { select: () => q, eq: (c, v) => { asked.push([name, c, v]); q.id = v; q.c = c; return q; }, maybeSingle: async () => (tables[name] instanceof Error ? { data: null, error: tables[name] } : { data: tables[name].find((r) => r[q.c] === q.id) || null, error: null }) };
  return q;
} });

test("M5 each business sends from its own WhatsApp number with its own details; not connected = nothing", async () => {
  const asked = [];
  const db = fakeDb({ clinics: [clinic, { id: B, name: "Glow Salon", address: "Pune", phone: "+91 20", whatsapp_phone_number_id: null }], business_settings: [settings, { clinic_id: B, business_type: "salon_spa" }] }, asked);
  const svc = createBookingMessageService({ db });
  const out = JSON.parse(await svc.messageFor({ clinicId: A, row: visit, kind: "booked" }));
  assert.strictEqual(out.phone_number_id, "111");
  assert.ok(textOf(out.card).includes("Smile Dental Clinic") && !JSON.stringify(out).includes("Glow"));
  assert.strictEqual(await svc.messageFor({ clinicId: B, row: visit, kind: "booked" }), "");
  assert.deepStrictEqual(asked, [["clinics", "id", A], ["business_settings", "clinic_id", A], ["clinics", "id", B], ["business_settings", "clinic_id", B]]);
});

const ALL = [["09:00", "18:00"]];
const booking = { settings: { timezone: "Asia/Kolkata", slot_step_minutes: 30, min_notice_minutes: 0, max_days_ahead: 60, weekly_hours: { wed: ALL } }, closedDates: [] };
const run = async (messageFor) => {
  const sent = []; const saved = [];
  const db = { from: (table) => {
    let op = "select"; let payload;
    const answer = () => {
      if (table !== "appointments" || op === "select") return { data: table === "business_settings" ? null : [], error: null };
      if (op === "insert") { saved.push({ id: "row-1", ...payload }); return { data: saved[0], error: null }; }
      return { data: [Object.assign(saved[0], payload)], error: null };
    };
    const chain = new Proxy({}, { get: (_, k) => {
      if (k === "then") return (ok) => ok(answer());
      if (k === "single" || k === "maybeSingle") return async () => { const a = answer(); return Array.isArray(a.data) ? { ...a, data: a.data[0] || null } : a; };
      return (p) => { if (k === "insert" || k === "update") { op = k; payload = p; } return chain; };
    } });
    return chain;
  } };
  const svc = createAppointmentService({ db, now: () => new Date("2026-12-21T04:00:00Z"), log: { error() {}, warn() {} }, ...(messageFor ? { messageFor } : {}),
    n8n: { bookAppointment: async (body) => { sent.push(body); return { status: "booked", bookingId: "DENT-1" }; } } });
  const out = await svc.book({ clinicId: A, booking, fields: { name: "Asha", phone: "919900000001", service: "Cleaning", booking_time: "2026-12-23T10:00:00+05:30" } });
  return { kind: out.kind, sent };
};

test("M6 booking hands the message to n8n, and trouble with the message never stops the booking", async () => {
  const seen = [];
  const good = await run(async (x) => { seen.push(x); return "the message"; });
  assert.strictEqual(good.kind, "booked");
  assert.strictEqual(good.sent[0].confirmation, "the message");
  assert.deepStrictEqual([seen[0].clinicId, seen[0].kind, seen[0].row.starts_at], [A, "booked", "2026-12-23T04:30:00.000Z"]);
  const bad = await run(async () => { throw new Error("database away"); });
  assert.strictEqual(bad.kind, "booked");
  assert.strictEqual(bad.sent[0].confirmation, "");
});
