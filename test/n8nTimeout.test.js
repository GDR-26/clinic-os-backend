"use strict";
/**
 * Multi-staff Part 2: booking/reschedule/cancel calls to n8n stop waiting after a limit and report
 * "timeout" (outcome unknown), instead of hanging. Run: node --test test/n8nTimeout.test.js
 */
const test = require("node:test");
const assert = require("node:assert");

process.env.N8N_BASE_URL = "https://n8n.example.test/webhook";
process.env.N8N_MASTER_API_KEY = "test-key-not-real";
const n8n = require("../src/services/n8nService");
const CLINIC = "11111111-1111-4111-8111-111111111111";

const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; });

test("N1 a call with a time limit is aborted and throws N8nTimeoutError", async () => {
  global.fetch = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  await assert.rejects(n8n.callN8n("form-book", "POST", {}, {}, CLINIC, { timeoutMs: 20 }), (e) => e instanceof n8n.N8nTimeoutError);
});

test("N2 book, reschedule and cancel use the 30 s limit; find and slots don't", async () => {
  const seen = [];
  global.fetch = async (url, options) => { seen.push([new URL(url).pathname.split("/").pop(), Boolean(options.signal)]); return { ok: true, json: async () => ({}) }; };
  await n8n.bookAppointment({}, CLINIC);
  await n8n.rescheduleAppointment({}, CLINIC);
  await n8n.cancelAppointment({}, CLINIC);
  await n8n.findAppointment("X", "", CLINIC);
  await n8n.getAvailableSlots("2026-12-23", CLINIC);
  assert.deepStrictEqual(seen, [["form-book", true], ["form-reschedule", true], ["form-cancel", true], ["form-find", false], ["get-slots", false]]);
  assert.strictEqual(n8n.BOOKING_TIMEOUT_MS, 30000);
});

test("N3 a quick answer clears the timer (no late abort)", async () => {
  let signal;
  global.fetch = async (url, options) => { signal = options.signal; return { ok: true, json: async () => ({ ok: 1 }) }; };
  assert.deepStrictEqual(await n8n.callN8n("form-book", "POST", {}, {}, CLINIC, { timeoutMs: 20 }), { ok: 1 });
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(signal.aborted, false);
});
