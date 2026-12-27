"use strict";
/**
 * ============================================================
 * FILE: test/bookingAddress.test.js
 * PURPOSE: Tests for the links to the booking form (src/utils/bookingAddress.js) and for the two places
 *          that send them: the WhatsApp answers and the reminders.
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const { bookingAddress } = require("../src/utils/bookingAddress");
const { buildBusinessContext, DEFAULT_SETTINGS } = require("../src/services/businessSettingsService");
const { planMessages } = require("../src/services/reminderService");

const NEW = "https://form.example.app/smile-dental";
const OLD = "https://old.example.app";
const clinic = { id: "11111111-1111-4111-8111-111111111111", name: "Smile Dental", phone: null };

test("address: the new form gets /name/page, an address without a name keeps ?action=", () => {
  for (const base of [NEW, `${NEW}/`]) assert.strictEqual(bookingAddress(base, "cancel").toString(), `${NEW}/cancel`);
  assert.strictEqual(bookingAddress(OLD, "cancel").toString(), `${OLD}/?action=cancel`);
  assert.strictEqual(bookingAddress(`${OLD}/book.html`, "book").toString(), `${OLD}/book.html?action=book`);
  assert.throws(() => bookingAddress("not an address", "book"));
});

test("WhatsApp answers: short links, the personal code is added to them", () => {
  const { replies } = buildBusinessContext({ clinic, settings: { ...DEFAULT_SETTINGS, booking_url: NEW }, linkCode: "abcdefghij123456" });
  assert.ok(replies.book.endsWith(`\n${NEW}/book?c=abcdefghij123456`));
  assert.ok(replies.reschedule.endsWith(`\n${NEW}/reschedule?c=abcdefghij123456`));
  assert.ok(replies.cancel.endsWith(`\n${NEW}/cancel?c=abcdefghij123456`));
  assert.ok(replies.lookup.includes(`\n${NEW}/reschedule?c=abcdefghij123456\n`));
  const plain = buildBusinessContext({ clinic, settings: { ...DEFAULT_SETTINGS, booking_url: NEW } });
  assert.ok(plain.replies.book.endsWith(`\n${NEW}/book`));
});

test("reminders and follow-ups: short links, and only https", () => {
  const now = new Date("2026-12-19T05:00:00Z");
  const send = (job, row, booking_url) => planMessages({ job, clinic, settings: { ...DEFAULT_SETTINGS, booking_url }, now,
    rows: [{ bookingId: "BK-1", name: "Asha", phone: "919876543210", email: "", service: "Cleaning", status: "confirmed", ...row }] }).send[0];
  const soon = { booking_datetime: "2026-12-20T10:00:00+05:30" };
  assert.match(send("reminder", soon, NEW).message, /Need to change it\? https:\/\/form\.example\.app\/smile-dental\/reschedule\n/);
  assert.ok(!send("reminder", soon, "http://form.example.app/smile-dental").message.includes("http://"));
  const missed = { booking_datetime: "2026-12-18T10:00:00+05:30", status: "not_attended" };
  assert.match(send("no_show", missed, NEW).message, /https:\/\/form\.example\.app\/smile-dental\/book(\s|$)/);
});
