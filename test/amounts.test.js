"use strict";
/**
 * ============================================================
 * FILE: test/amounts.test.js
 * PURPOSE: Reading money in a sentence and checking simple sums (src/utils/amounts.js).
 * Run: node --test test/amounts.test.js
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const { amountsIn, countsIn, canBeWorkedOut } = require("../src/utils/amounts");

test("M1. money is read in the ways people write it", () => {
  for (const [text, wanted] of [
    ["A cleaning is ₹1,500.", [1500]], ["Rs. 1500/-", [1500]], ["1,500 rupees", [1500]], ["INR 1500.50", [1500.5]],
    ["₹60k", [60000]], ["1.5 lakh rupees", [150000]], ["₹2 crores", [20000000]], ["$40 or €35", [40, 35]], ["AED 500", [500]],
    ["₹1,00,000", [100000]], ["from ₹4,000 to ₹15,000", [4000, 15000]], ["It costs only 99.", [99]],
  ]) assert.deepStrictEqual(amountsIn(text), wanted, text);
  for (const text of ["Come at 5 PM.", "It costs 2 hours of your time.", "Please pay on 5 January.", "Call +91 98480 00000.", "Room 204", "", null, undefined]) {
    assert.deepStrictEqual(amountsIn(text), [], String(text));
  }
});

test("M2. how many: sessions, people, months, never the money or the time", () => {
  assert.deepStrictEqual(countsIn("6 sessions of ₹800"), [6]);
  assert.deepStrictEqual(countsIn("for both of you"), [2]);
  assert.deepStrictEqual(countsIn("₹12,000 a year is ₹1,000 a month"), [12]);
  assert.deepStrictEqual(countsIn("at 5:30 PM or 6 pm, 20% sure"), []);
});

test("M3. a right sum is found, a wrong one isn't", () => {
  const known = { list: [400, 1200, 800], named: [400, 1200], counts: [6] };
  for (const n of [1600, 4800, 2400, 200]) assert.strictEqual(canBeWorkedOut(n, known), true, String(n)); // together, 6 of ₹800, 6 of ₹400, 1,200 / 6
  for (const n of [1500, 2000, 99, 0, -5]) assert.strictEqual(canBeWorkedOut(n, known), false, String(n)); // 2,000 = 1,200 + 800, but 800 isn't in this answer
  assert.strictEqual(canBeWorkedOut(1416, { named: [1200], taxes: [18] }), true);
  assert.strictEqual(canBeWorkedOut(1080, { named: [1200] }), false, "10% off that nobody gave");
  assert.strictEqual(canBeWorkedOut(1080, { named: [1200], offPercents: [10] }), true);
  assert.strictEqual(canBeWorkedOut(750, { list: [2500], shares: [30] }), true);
  assert.strictEqual(canBeWorkedOut(100, {}), false);
});
