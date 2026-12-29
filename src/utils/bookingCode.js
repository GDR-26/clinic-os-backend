/**
 * ============================================================
 * FILE: src/utils/bookingCode.js
 * PURPOSE: Makes a Booking ID like K7M4-Q2XP: short, easy to read out on the phone, the same for every business.
 *
 * GOOD TO KNOW:
 *  - No 0/O and 1/I/L (they look alike) and no A, E, U (so no word can appear by accident).
 *  - Always at least one letter and one digit, so it never looks like a phone number.
 *  - The ID is not a secret: a customer also needs the phone number of the booking.
 *  - The database refuses the same ID twice in one business; appointmentService then takes a new one.
 * ============================================================
 */
const { randomInt } = require("node:crypto");

const LETTERS = "BCDFGHJKMNPQRSTVWXYZ23456789";

const newBookingCode = () => {
  for (;;) {
    const c = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
    if (/[A-Z]/.test(c) && /\d/.test(c)) return `${c.slice(0, 4)}-${c.slice(4)}`;
  }
};

/** What a person typed, as it is saved: "k7m4 q2xp" and "K7M4Q2XP" are K7M4-Q2XP. Older IDs (DENT-...) only get capitals. */
const cleanBookingCode = (typed) => {
  const code = String(typed || "").trim().toUpperCase();
  const m = /^([A-Z0-9]{4})[\s\-\u2010-\u2015]*([A-Z0-9]{4})$/.exec(code);
  return m ? `${m[1]}-${m[2]}` : code;
};

module.exports = { newBookingCode, cleanBookingCode };
